"""Sikaman Hospital ED simulation engine (SimPy discrete-event).

Model overview:
  - Inhomogeneous Poisson arrivals: time-varying rate λ(t) from a Gaussian
    hourly curve, with exponential inter-arrival times conditioned on the
    current hour's rate. This produces a realistic daily surge pattern.
  - Acuity-dependent service times: fitted from the Kaggle ED triage dataset
    via MLE + KS goodness-of-fit (see execution/fit_data.py).
  - Pre-emptive priority triage: higher-acuity patients interrupt lower-acuity
    triage via SimPy PreemptiveResource.
  - Priority bay allocation: PriorityResource queues by SATS level.
  - Three policies: base (single queue), fast_track (Green separate),
    split_flow (Yellow+Green separate). For fast_track/split_flow the
    treatment_bays parameter is the total physical bays, split into main
    (roughly two-thirds) and fast-track (one-third, at least one bay each).
  - Weekday vs weekend staffing presets from the original analysis.
"""

import json
import math
import logging
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, List, Tuple

import numpy as np
import pandas as pd
import simpy
from scipy import stats as scipy_stats

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Load data-fitted parameters if available, else use hardcoded defaults
# that match the Kaggle dataset (1,055 records after cleaning).
# Run `python -m execution.fit_data` to regenerate from data.csv.
# ---------------------------------------------------------------------------

_PARAMS_PATH = Path(__file__).resolve().parent / "fitted_params.json"
_DATA_PARAMS = None

if _PARAMS_PATH.exists():
    with open(_PARAMS_PATH) as _f:
        _DATA_PARAMS = json.load(_f)
    logger.info(f"Loaded fitted parameters from {_PARAMS_PATH}")


def _get_fitted_distributions() -> Dict[str, Tuple[str, tuple]]:
    """Service-time distributions fitted from data.csv via MLE + KS test.
    Treatment fraction = 0.20 of LOS for Red/Orange/Yellow/Green;
    Blue uses raw LOS for DOA patients.
    """
    if _DATA_PARAMS and "service_distributions" in _DATA_PARAMS:
        return {
            k: (v["dist"], tuple(v["params"]))
            for k, v in _DATA_PARAMS["service_distributions"].items()
        }
    # Fallback: hardcoded from the fitted results
    return {
        "Red":    ("expon",   (11.2, 51.25)),
        "Orange": ("lognorm", (0.4506, -37.306, 109.047)),
        "Yellow": ("lognorm", (0.7064, -4.502, 58.726)),
        "Green":  ("lognorm", (0.9296, -0.785, 31.725)),
        "Blue":   ("expon",   (35.0, 222.286)),
    }


def _get_acuity_mix() -> Dict[str, float]:
    """Patient acuity proportions derived from KTAS->SATS mapping on the dataset."""
    if _DATA_PARAMS and "acuity_mix" in _DATA_PARAMS:
        return _DATA_PARAMS["acuity_mix"]
    return {"Red": 0.0152, "Orange": 0.1488, "Yellow": 0.3763, "Green": 0.4531, "Blue": 0.0066}


def _get_mean_arrival_rate() -> float:
    """Mean patients per hour from the dataset's patients_per_hour column."""
    if _DATA_PARAMS and "mean_patients_per_hour" in _DATA_PARAMS:
        return _DATA_PARAMS["mean_patients_per_hour"]
    return 7.59


def _get_triage_time_mean() -> float:
    """Mean triage duration (min) from the dataset's triage_duration_min column."""
    if _DATA_PARAMS and "triage_time_mean" in _DATA_PARAMS:
        return _DATA_PARAMS["triage_time_mean"]
    return 5.88


FITTED_DISTRIBUTIONS = _get_fitted_distributions()
ACUITY_MIX = _get_acuity_mix()

SATS_PRIORITY: Dict[str, int] = {
    "Red": 1, "Orange": 2, "Yellow": 3, "Green": 4, "Blue": 5,
}


def _bay_capacities(config: "SimConfig") -> Tuple[int, int]:
    """Split total treatment_bays between main and fast-track pools.

    treatment_bays is the total ED bay count. Fast track gets one-third
    (rounded down, at least 1 when splitting); main gets the remainder.
    Base policy (or a single bay) uses one pool only.
    """
    n = config.treatment_bays
    if config.policy == "base" or n < 2:
        return n, 0
    ft = max(1, n // 3)
    main = n - ft
    return main, ft

# Staffing presets from the original project analysis
STAFFING_PRESETS = {
    "weekday": {"triage_nurses": 3, "treatment_bays": 12},
    "weekend": {"triage_nurses": 2, "treatment_bays": 8},
}
if _DATA_PARAMS:
    STAFFING_PRESETS["weekday"] = _DATA_PARAMS.get("weekday_staffing", STAFFING_PRESETS["weekday"])
    STAFFING_PRESETS["weekend"] = _DATA_PARAMS.get("weekend_staffing", STAFFING_PRESETS["weekend"])


@dataclass
class SimConfig:
    triage_nurses: int = 3
    treatment_bays: int = 12
    policy: str = "base"  # base | fast_track | split_flow
    staffing: str = "custom"  # weekday | weekend | custom

    lwbs_patience_triage: Dict[str, int] = field(default_factory=lambda: {
        "Red": 2, "Orange": 10, "Yellow": 30, "Green": 60, "Blue": 999,
    })
    lwbs_patience_bay: Dict[str, int] = field(default_factory=lambda: {
        "Red": 15, "Orange": 60, "Yellow": 120, "Green": 240, "Blue": 999,
    })
    admit_prob: Dict[str, float] = field(default_factory=lambda: {
        "Red": 0.70, "Orange": 0.45, "Yellow": 0.20, "Green": 0.05,
    })

    sim_duration_hours: int = 24
    replications: int = 5
    random_seed: int = 42

    triage_time_mean: float = field(default_factory=_get_triage_time_mean)
    peak_hour: int = 17
    arrival_spread: float = 4.0
    mean_patients_per_hour: float = field(default_factory=_get_mean_arrival_rate)


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------

def _build_hourly_rates(config: SimConfig) -> np.ndarray:
    """Build 24-hour inhomogeneous arrival rate curve.

    Uses a Gaussian pdf centered at peak_hour with arrival_spread std dev,
    scaled so the mean across all 24 hours equals mean_patients_per_hour.
    Each hour's rate drives exponential inter-arrival times (Poisson process).
    """
    hours = np.arange(24)
    pdf = scipy_stats.norm.pdf(hours, loc=config.peak_hour, scale=config.arrival_spread)
    scale = config.mean_patients_per_hour / pdf.mean()
    rates = np.clip(pdf * scale, 0.5, None).round(2)
    return rates


def _sample_service_time(acuity: str, rng: np.random.Generator) -> float:
    dist_name, params = FITTED_DISTRIBUTIONS[acuity]
    dist = getattr(scipy_stats, dist_name)
    return max(1.0, float(dist.rvs(*params, random_state=int(rng.integers(0, 1e9)))))


class _Patient:
    _ctr = 0

    def __init__(self, acuity: str, t: float):
        _Patient._ctr += 1
        self.id = _Patient._ctr
        self.acuity = acuity
        self.priority = SATS_PRIORITY[acuity]
        self.arrival = t
        self.triage_start = None
        self.triage_end = None
        self.doctor_start = None
        self.doctor_end = None
        self.departure = None
        self.lwbs = False
        self.outcome = None


# ---------------------------------------------------------------------------
# Single-replication simulation
# ---------------------------------------------------------------------------

def _run_single(config: SimConfig, seed: int) -> Tuple[pd.DataFrame, pd.DataFrame]:
    _Patient._ctr = 0
    rng = np.random.default_rng(seed)
    env = simpy.Environment()

    nurses = simpy.PreemptiveResource(env, capacity=config.triage_nurses)
    main_cap, ft_cap = _bay_capacities(config)
    bays = simpy.PriorityResource(env, capacity=main_cap)
    ft_pool = (
        simpy.PriorityResource(env, capacity=ft_cap) if ft_cap > 0 else None
    )

    hourly_rates = _build_hourly_rates(config)
    acuity_keys = list(ACUITY_MIX.keys())
    acuity_probs = list(ACUITY_MIX.values())
    sim_duration = config.sim_duration_hours * 60

    patient_log: List[dict] = []
    monitor_log: List[dict] = []

    def select_bay(p: _Patient):
        if ft_pool is not None:
            if config.policy == "fast_track" and p.acuity == "Green":
                return ft_pool
            if config.policy == "split_flow" and p.acuity in ("Yellow", "Green"):
                return ft_pool
        return bays

    def monitor():
        while True:
            q_counts = {1: 0, 2: 0, 3: 0, 4: 0, 5: 0}
            for pool in (bays, ft_pool) if ft_pool is not None else (bays,):
                for req in pool.queue:
                    q_counts[req.priority] += 1
            if ft_pool is not None:
                total_cap = bays.capacity + ft_pool.capacity
                total_use = bays.count + ft_pool.count
                bay_queue_len = len(bays.queue) + len(ft_pool.queue)
                bay_util = total_use / total_cap if total_cap else 0.0
            else:
                bay_queue_len = len(bays.queue)
                bay_util = bays.count / bays.capacity if bays.capacity else 0.0
            monitor_log.append({
                "time": env.now,
                "nurse_queue_len": len(nurses.queue),
                "bay_queue_len": bay_queue_len,
                "nurse_utilization": nurses.count / nurses.capacity,
                "bay_utilization": bay_util,
                "q_Red": q_counts[1],
                "q_Orange": q_counts[2],
                "q_Yellow": q_counts[3],
                "q_Green": q_counts[4],
            })
            yield env.timeout(5)

    def patient_journey(p: _Patient):
        triage_patience = config.lwbs_patience_triage[p.acuity]
        bay_patience = config.lwbs_patience_bay[p.acuity]

        # Stage 1: Pre-emptive triage (higher acuity interrupts lower)
        triage_done = False
        while not triage_done:
            with nurses.request(priority=p.priority, preempt=True) as req:
                result = yield req | env.timeout(triage_patience)
                if req not in result:
                    p.lwbs = True
                    p.departure = env.now
                    patient_log.append(vars(p).copy())
                    return
                p.triage_start = env.now
                try:
                    yield env.timeout(rng.exponential(config.triage_time_mean))
                    triage_done = True
                except simpy.Interrupt:
                    pass  # Bumped by higher-acuity patient, re-queue

        p.triage_end = env.now

        if p.acuity == "Blue":
            p.departure, p.outcome = env.now, "DOA"
            patient_log.append(vars(p).copy())
            return

        # Stage 2: Treatment bay (priority queue by acuity)
        pool = select_bay(p)
        with pool.request(priority=p.priority) as req:
            result = yield req | env.timeout(bay_patience)
            if req not in result:
                p.lwbs = True
                p.departure = env.now
                patient_log.append(vars(p).copy())
                return
            p.doctor_start = env.now
            yield env.timeout(_sample_service_time(p.acuity, rng))
            p.doctor_end = env.now

        p.departure = env.now
        p.outcome = (
            "admitted"
            if rng.random() < config.admit_prob.get(p.acuity, 0.05)
            else "discharged"
        )
        patient_log.append(vars(p).copy())

    def arrivals():
        """Inhomogeneous Poisson process: exponential inter-arrivals
        with rate that changes each hour according to _build_hourly_rates."""
        while True:
            h = int(env.now // 60) % 24
            rate_per_min = hourly_rates[h] / 60.0
            inter = rng.exponential(1.0 / rate_per_min)
            yield env.timeout(inter)
            acuity = rng.choice(acuity_keys, p=acuity_probs)
            env.process(patient_journey(_Patient(acuity, env.now)))

    env.process(arrivals())
    env.process(monitor())
    env.run(until=sim_duration)

    return pd.DataFrame(patient_log), pd.DataFrame(monitor_log)


# ---------------------------------------------------------------------------
# Public API -- run N replications and compute KPIs
# ---------------------------------------------------------------------------

def run_simulation(config: SimConfig) -> dict:
    all_patients = []
    all_monitor = []

    for rep in range(config.replications):
        df_p, df_m = _run_single(config, config.random_seed + rep)
        df_p["rep"] = rep
        df_m["rep"] = rep
        all_patients.append(df_p)
        all_monitor.append(df_m)

    patient_df = pd.concat(all_patients, ignore_index=True)
    monitor_df = pd.concat(all_monitor, ignore_index=True)

    return compute_kpis(patient_df, monitor_df)


def compute_kpis(patient_df: pd.DataFrame, monitor_df: pd.DataFrame) -> dict:
    total = len(patient_df)
    if total == 0:
        return _empty_kpis()

    lwbs_rate = float(patient_df["lwbs"].mean())

    seen = patient_df[patient_df["doctor_start"].notna()].copy()
    if len(seen) > 0:
        seen["dtd"] = seen["doctor_start"] - seen["arrival"]
        dtd_mean = float(seen["dtd"].mean())
        prob_over_30 = float((seen["dtd"] > 30).mean())
    else:
        dtd_mean = 0.0
        prob_over_30 = 0.0

    nurse_util = float(monitor_df["nurse_utilization"].mean()) if len(monitor_df) else 0.0
    bay_util = float(monitor_df["bay_utilization"].mean()) if len(monitor_df) else 0.0

    acuity_kpis = []
    for acuity in ["Red", "Orange", "Yellow", "Green", "Blue"]:
        ac_all = patient_df[patient_df["acuity"] == acuity]
        ac_seen = seen[seen["acuity"] == acuity] if len(seen) > 0 else pd.DataFrame()
        entry = {
            "acuity": acuity,
            "n_patients": int(len(ac_all)),
            "lwbs_rate": float(ac_all["lwbs"].mean()) if len(ac_all) > 0 else 0.0,
        }
        if len(ac_seen) > 0:
            entry["dtd_mean"] = float(ac_seen["dtd"].mean())
            entry["dtd_p90"] = float(ac_seen["dtd"].quantile(0.90))
            entry["prob_over_30"] = float((ac_seen["dtd"] > 30).mean())
        else:
            entry["dtd_mean"] = None
            entry["dtd_p90"] = None
            entry["prob_over_30"] = None
        acuity_kpis.append(entry)

    ts = _build_timeseries(monitor_df)

    dtd_by_acuity = {}
    if len(seen) > 0:
        for acuity in ["Red", "Orange", "Yellow", "Green"]:
            vals = seen[seen["acuity"] == acuity]["dtd"].tolist()
            dtd_by_acuity[acuity] = vals

    outcomes = {}
    if "outcome" in patient_df.columns:
        vc = patient_df["outcome"].value_counts()
        for k, v in vc.items():
            if k is not None:
                outcomes[str(k)] = int(v)
    outcomes["lwbs"] = int(patient_df["lwbs"].sum())

    return {
        "total_patients": total,
        "lwbs_rate": lwbs_rate,
        "dtd_mean": dtd_mean,
        "prob_over_30": prob_over_30,
        "nurse_utilization": nurse_util,
        "bay_utilization": bay_util,
        "acuity_kpis": acuity_kpis,
        "timeseries": ts,
        "dtd_by_acuity": dtd_by_acuity,
        "outcomes": outcomes,
    }


def _build_timeseries(monitor_df: pd.DataFrame) -> dict:
    if len(monitor_df) == 0:
        return {"time": [], "nurse_queue": [], "bay_queue": [], "nurse_util": [], "bay_util": []}

    df = monitor_df.copy()
    df["bucket"] = (df["time"] // 15) * 15
    grouped = df.groupby("bucket").agg(
        nurse_queue=("nurse_queue_len", "mean"),
        bay_queue=("bay_queue_len", "mean"),
        nurse_util=("nurse_utilization", "mean"),
        bay_util=("bay_utilization", "mean"),
    ).reset_index()

    return {
        "time": grouped["bucket"].tolist(),
        "nurse_queue": grouped["nurse_queue"].round(2).tolist(),
        "bay_queue": grouped["bay_queue"].round(2).tolist(),
        "nurse_util": grouped["nurse_util"].round(4).tolist(),
        "bay_util": grouped["bay_util"].round(4).tolist(),
    }


def _empty_kpis() -> dict:
    return {
        "total_patients": 0,
        "lwbs_rate": 0.0,
        "dtd_mean": 0.0,
        "prob_over_30": 0.0,
        "nurse_utilization": 0.0,
        "bay_utilization": 0.0,
        "acuity_kpis": [],
        "timeseries": {"time": [], "nurse_queue": [], "bay_queue": [], "nurse_util": [], "bay_util": []},
        "dtd_by_acuity": {},
        "outcomes": {},
    }


# ---------------------------------------------------------------------------
# Visual replay -- single replication with full patient event list
# ---------------------------------------------------------------------------

def _clean_nan(val):
    if isinstance(val, float) and (math.isnan(val) or math.isinf(val)):
        return None
    return val


def run_simulation_visual(config: SimConfig) -> dict:
    """Run one replication and return the full patient timeline for animation."""
    df_p, df_m = _run_single(config, config.random_seed)
    records = df_p.to_dict("records")
    patients = []
    for r in records:
        patients.append({k: _clean_nan(v) for k, v in r.items()})

    main_bays, fast_track_bays = _bay_capacities(config)
    return {
        "patients": patients,
        "sim_duration": config.sim_duration_hours * 60,
        "config": {
            "triage_nurses": config.triage_nurses,
            "treatment_bays": config.treatment_bays,
            "main_bays": main_bays,
            "fast_track_bays": fast_track_bays,
            "policy": config.policy,
            "staffing": config.staffing,
            "random_seed": config.random_seed,
        },
    }
