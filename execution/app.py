"""FastAPI server for the Sikaman Hospital ED simulation webapp."""

import os
from dataclasses import asdict
from pathlib import Path
from typing import Dict, Optional

from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse
from pydantic import BaseModel

from execution.simulation_engine import (
    SimConfig, STAFFING_PRESETS,
    run_simulation, run_simulation_visual,
    _get_mean_arrival_rate, _get_triage_time_mean,
)

STATIC_DIR = Path(__file__).resolve().parent.parent / "static"

app = FastAPI(title="Sikaman Hospital ED Simulation")


# ---------------------------------------------------------------------------
# Request / response models
# ---------------------------------------------------------------------------

class SimRequest(BaseModel):
    triage_nurses: int = 3
    treatment_bays: int = 12
    policy: str = "base"
    staffing: str = "weekday"  # weekday | weekend | custom

    lwbs_patience_triage: Dict[str, int] = {
        "Red": 2, "Orange": 10, "Yellow": 30, "Green": 60, "Blue": 999,
    }
    lwbs_patience_bay: Dict[str, int] = {
        "Red": 15, "Orange": 60, "Yellow": 120, "Green": 240, "Blue": 999,
    }
    admit_prob: Dict[str, float] = {
        "Red": 0.70, "Orange": 0.45, "Yellow": 0.20, "Green": 0.05,
    }

    sim_duration_hours: int = 24
    replications: int = 5
    random_seed: int = 42

    triage_time_mean: float = None
    peak_hour: int = 17
    arrival_spread: float = 4.0
    mean_patients_per_hour: float = None


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _build_config(req: SimRequest) -> SimConfig:
    return SimConfig(
        triage_nurses=req.triage_nurses,
        treatment_bays=req.treatment_bays,
        policy=req.policy,
        staffing=req.staffing,
        lwbs_patience_triage=req.lwbs_patience_triage,
        lwbs_patience_bay=req.lwbs_patience_bay,
        admit_prob=req.admit_prob,
        sim_duration_hours=req.sim_duration_hours,
        replications=req.replications,
        random_seed=req.random_seed,
        triage_time_mean=req.triage_time_mean if req.triage_time_mean is not None else _get_triage_time_mean(),
        peak_hour=req.peak_hour,
        arrival_spread=req.arrival_spread,
        mean_patients_per_hour=req.mean_patients_per_hour if req.mean_patients_per_hour is not None else _get_mean_arrival_rate(),
    )


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------

@app.get("/api/defaults")
def get_defaults():
    return {
        **asdict(SimConfig()),
        "staffing_presets": STAFFING_PRESETS,
    }


@app.post("/api/simulate")
def simulate(req: SimRequest):
    config = _build_config(req)
    return run_simulation(config)


@app.post("/api/simulate_visual")
def simulate_visual(req: SimRequest):
    config = _build_config(req)
    return run_simulation_visual(config)


# ---------------------------------------------------------------------------
# Static files + SPA fallback
# ---------------------------------------------------------------------------

app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


@app.get("/{full_path:path}")
def serve_spa(full_path: str = ""):
    file_path = STATIC_DIR / full_path
    if full_path and file_path.is_file():
        return FileResponse(file_path)
    return FileResponse(STATIC_DIR / "index.html")
