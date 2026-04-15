"""Fit simulation parameters from the Kaggle ED triage dataset (data.csv).

Reads data.csv, maps KTAS → SATS acuity levels, fits service-time
distributions via MLE + KS goodness-of-fit, and writes results to
execution/fitted_params.json for the simulation engine to load.

Data source: https://www.kaggle.com/datasets/ilkeryildiz/emergency-service-triage-application
"""

import json
import logging
import os
from pathlib import Path

import numpy as np
import pandas as pd
from scipy import stats as scipy_stats

logging.basicConfig(level=logging.INFO, format="%(message)s")
logger = logging.getLogger(__name__)

TREATMENT_FRACTION = 0.20
DISTRIBUTIONS_TO_TEST = [scipy_stats.expon, scipy_stats.gamma, scipy_stats.lognorm]
KTAS_TO_SATS = {1: "Red", 2: "Orange", 3: "Yellow", 4: "Green", 5: "Green"}
SATS_ORDER = ["Red", "Orange", "Yellow", "Green", "Blue"]


def load_and_clean(csv_path: str) -> pd.DataFrame:
    """Load data.csv and apply the same cleaning as project.py."""
    df = pd.read_csv(csv_path, sep=";", encoding="latin1")
    logger.info(f"Loaded {len(df)} rows from {csv_path}")

    df.rename(columns={
        "Group": "ed_type", "Sex": "sex", "Age": "age",
        "Patients number per hour": "patients_per_hour",
        "Arrival mode": "arrival_mode", "Injury": "injury",
        "Chief_complain": "chief_complaint", "Mental": "mental",
        "Pain": "pain", "NRS_pain": "nrs_pain",
        "SBP": "sbp", "DBP": "dbp", "HR": "hr", "RR": "rr",
        "BT": "bt", "Saturation": "spo2",
        "KTAS_RN": "ktas_nurse", "Diagnosis in ED": "diagnosis",
        "Disposition": "disposition", "KTAS_expert": "ktas",
        "Error_group": "error_group", "Length of stay_min": "los_min",
        "KTAS duration_min": "triage_duration_min", "mistriage": "mistriage",
    }, inplace=True)

    df["triage_duration_min"] = (
        df["triage_duration_min"].astype(str)
        .str.replace(",", ".", regex=False)
        .astype(float)
    )
    df["los_min"] = pd.to_numeric(df["los_min"], errors="coerce")
    df["patients_per_hour"] = pd.to_numeric(df["patients_per_hour"], errors="coerce")
    for col in ["ktas", "disposition"]:
        df[col] = pd.to_numeric(df[col], errors="coerce")

    before = len(df)
    df = df[(df["los_min"] > 0) & (df["los_min"] <= 1440)].copy()
    logger.info(f"LOS filter: {before} -> {len(df)} rows")

    # KTAS -> SATS, with Blue for disposition=6 (death)
    df["sats"] = df["ktas"].map(KTAS_TO_SATS)
    df.loc[df["disposition"] == 6, "sats"] = "Blue"

    return df


def fit_acuity_mix(df: pd.DataFrame) -> dict:
    """Compute acuity proportions from data."""
    mix = {}
    for sats in SATS_ORDER:
        mix[sats] = float((df["sats"] == sats).mean())
    total = sum(mix.values())
    mix = {k: round(v / total, 4) for k, v in mix.items()}
    logger.info(f"Acuity mix: {mix}")
    return mix


def fit_arrival_rate(df: pd.DataFrame) -> float:
    """Get mean patients per hour from the dataset."""
    rate = float(df["patients_per_hour"].mean())
    logger.info(f"Mean arrival rate from data: {rate:.2f} pts/hr")
    return round(rate, 2)


def fit_triage_time(df: pd.DataFrame) -> float:
    """Get mean triage duration from data."""
    mean_t = float(df["triage_duration_min"].mean())
    logger.info(f"Mean triage duration from data: {mean_t:.2f} min")
    return round(mean_t, 2)


def fit_service_distributions(df: pd.DataFrame) -> dict:
    """Fit service-time distributions per SATS level using MLE + KS test."""
    fitted = {}
    logger.info("\n--- Service Time Distribution Fitting (MLE + KS) ---")

    for sats in SATS_ORDER:
        if sats == "Blue":
            data = df[df["disposition"] == 6]["los_min"].dropna().values
        else:
            data = df[df["sats"] == sats]["los_min"].dropna().values * TREATMENT_FRACTION

        if len(data) < 5:
            fitted[sats] = {"dist": "expon", "params": [0.0, 5.0]}
            logger.info(f"  {sats:<6} | Not enough data ({len(data)}), defaulting to Exponential")
            continue

        best_dist = "lognorm"
        best_p = -1
        best_params = None

        for dist in DISTRIBUTIONS_TO_TEST:
            params = dist.fit(data)
            _, p_val = scipy_stats.kstest(data, dist.name, args=params)
            if p_val > best_p:
                best_p = p_val
                best_dist = dist.name
                best_params = params

        if best_params is None:
            best_params = scipy_stats.lognorm.fit(data)
            best_dist = "lognorm"

        fitted[sats] = {
            "dist": best_dist,
            "params": [round(float(x), 6) for x in best_params],
        }
        logger.info(f"  {sats:<6} | Best: {best_dist:<8} | KS p={best_p:.4f} | params={best_params}")

    return fitted


def main():
    project_root = Path(__file__).resolve().parent.parent
    csv_path = project_root / "data.csv"

    if not csv_path.exists():
        logger.error(f"data.csv not found at {csv_path}")
        logger.error("Download from: https://www.kaggle.com/datasets/ilkeryildiz/emergency-service-triage-application")
        return

    df = load_and_clean(str(csv_path))

    params = {
        "data_source": "Kaggle ED Triage Application (data.csv)",
        "data_rows": len(df),
        "treatment_fraction": TREATMENT_FRACTION,
        "acuity_mix": fit_acuity_mix(df),
        "mean_patients_per_hour": fit_arrival_rate(df),
        "triage_time_mean": fit_triage_time(df),
        "service_distributions": fit_service_distributions(df),
        "weekday_staffing": {"triage_nurses": 3, "treatment_bays": 12},
        "weekend_staffing": {"triage_nurses": 2, "treatment_bays": 8},
    }

    out_path = Path(__file__).resolve().parent / "fitted_params.json"
    with open(out_path, "w") as f:
        json.dump(params, f, indent=2)

    logger.info(f"\nFitted parameters saved to {out_path}")


if __name__ == "__main__":
    main()
