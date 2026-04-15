/* ── ED Visual Simulation ─────────────────────────────── */

const COLORS = {
  Red:    "#e5524a",
  Orange: "#f59e42",
  Yellow: "#f5d442",
  Green:  "#42c97a",
  Blue:   "#5b8def",
};
const ZONE_BG   = "rgba(226, 232, 240, 0.4)";
const ZONE_LINE  = "rgba(148, 163, 184, 0.6)";
const LABEL_CLR  = "rgba(71, 85, 105, 0.9)";

// ── DOM ──────────────────────────────────────────────────
const $ = (s) => document.querySelector(s);
const runBtn    = $("#runBtn");
const playBtn   = $("#playBtn");
const resetBtn  = $("#resetBtn");
const welcomeEl = $("#welcome");
const loadingEl = $("#loading");
const simViewEl = $("#simView");
const canvas    = $("#simCanvas");
const ctx       = canvas.getContext("2d");
const sidebarEl = $("#sidebar");

// ── Slider hookups ───────────────────────────────────────
function hookRange(id, fmt) {
  const inp = document.getElementById(id);
  const out = document.getElementById(id + "_v");
  if (!inp || !out) return;
  const upd = () => { out.textContent = fmt ? fmt(inp.value) : inp.value; };
  inp.addEventListener("input", upd);
  upd();
}
hookRange("triage_nurses");
hookRange("treatment_bays");
hookRange("mean_rate");
hookRange("peak_hour", (v) => v + ":00");
hookRange("sim_hours");

$("#sidebarToggle").addEventListener("click", () => sidebarEl.classList.toggle("open"));

// ── Staffing preset ─────────────────────────────────────
const PRESETS = {
  weekday: { triage_nurses: 3, treatment_bays: 12 },
  weekend: { triage_nurses: 2, treatment_bays: 8 },
};

const staffingSelect = $("#staffing_select");

function applyPreset(name) {
  const p = PRESETS[name];
  if (!p) return;
  $("#triage_nurses").value = p.triage_nurses;
  $("#treatment_bays").value = p.treatment_bays;
  $("#triage_nurses_v").textContent = p.triage_nurses;
  $("#treatment_bays_v").textContent = p.treatment_bays;
}

staffingSelect.addEventListener("change", () => {
  applyPreset(staffingSelect.value);
});

// ── Simulation state ─────────────────────────────────────
let patients = [];
let simDuration = 1440;
let numNurses = 3;
let numBays = 12;
let numFtBays = 0;       // fast-track bay count (0 when policy=base)
let totalTreatmentBays = 12; // main + FT; matches slider "treatment bays"
let runRandomSeed = 42;
let currentPolicy = "base";
let simTime = 0;
let speed = 6;         // sim-minutes per real-second
let playing = false;
let lastFrameTs = 0;
let animId = null;

// Pre-computed slot assignments
const assignments = new Map(); // pid -> {nurse, bay, pool:"main"|"ft"}

// ── Speed buttons ────────────────────────────────────────
document.querySelectorAll(".spd").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".spd").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    speed = parseFloat(btn.dataset.speed);
  });
});

// ── Playback controls ────────────────────────────────────
playBtn.addEventListener("click", () => {
  if (patients.length === 0) return;
  playing = !playing;
  playBtn.textContent = playing ? "\u23F8" : "\u25B6";
  if (playing) {
    lastFrameTs = performance.now();
    animLoop(lastFrameTs);
  }
});

resetBtn.addEventListener("click", () => {
  simTime = 0;
  playing = false;
  kpiShown = false;
  playBtn.textContent = "\u25B6";
  assignments.clear();
  $("#kpiPanel").classList.add("hidden");
  render();
  updateStats();
  updateClock();
});

// ── Run simulation ───────────────────────────────────────
runBtn.addEventListener("click", async () => {
  const staffing = staffingSelect.value;
  const body = {
    triage_nurses:          parseInt($("#triage_nurses").value),
    treatment_bays:         parseInt($("#treatment_bays").value),
    policy:                 $("#policy_select").value,
    staffing:               staffing,
    mean_patients_per_hour: parseFloat($("#mean_rate").value),
    peak_hour:              parseInt($("#peak_hour").value),
    sim_duration_hours:     parseInt($("#sim_hours").value),
    replications:           1,
    random_seed:            (() => {
      const v = parseInt($("#random_seed").value, 10);
      return Number.isFinite(v) ? v : 42;
    })(),
  };

  runBtn.disabled = true;
  welcomeEl.classList.add("hidden");
  simViewEl.classList.add("hidden");
  loadingEl.classList.remove("hidden");
  sidebarEl.classList.remove("open");

  try {
    const resp = await fetch("/api/simulate_visual", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!resp.ok) throw new Error(resp.status);
    const data = await resp.json();

    patients = data.patients;
    simDuration = data.sim_duration;
    numNurses = data.config.triage_nurses;
    totalTreatmentBays = data.config.treatment_bays;
    runRandomSeed = data.config.random_seed != null ? data.config.random_seed : 42;
    currentPolicy = data.config.policy;
    if (data.config.main_bays != null && data.config.fast_track_bays != null) {
      numBays = data.config.main_bays;
      numFtBays = data.config.fast_track_bays;
    } else {
      const tb = totalTreatmentBays;
      numFtBays = currentPolicy !== "base" ? Math.max(1, Math.floor(tb / 3)) : 0;
      numBays = numFtBays > 0 ? tb - numFtBays : tb;
    }
    simTime = 0;
    playing = false;
    kpiShown = false;
    assignments.clear();
    playBtn.textContent = "\u25B6";
    $("#kpiPanel").classList.add("hidden");

    loadingEl.classList.add("hidden");
    simViewEl.classList.remove("hidden");
    resizeCanvas();
    precomputeSlots();
    render();
    updateStats();
    updateClock();

    // Auto-play after short delay
    setTimeout(() => {
      playing = true;
      playBtn.textContent = "\u23F8";
      lastFrameTs = performance.now();
      animLoop(lastFrameTs);
    }, 400);
  } catch (e) {
    alert("Simulation failed: " + e.message);
    loadingEl.classList.add("hidden");
    welcomeEl.classList.remove("hidden");
  } finally {
    runBtn.disabled = false;
  }
});

// ── Canvas sizing ────────────────────────────────────────
function resizeCanvas() {
  const wrap = $("#canvasWrap");
  const dpr = window.devicePixelRatio || 1;
  canvas.width = wrap.clientWidth * dpr;
  canvas.height = wrap.clientHeight * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
window.addEventListener("resize", () => { resizeCanvas(); render(); });

// ── Which bay pool does this patient use? ────────────────
function getBayPool(acuity) {
  if (currentPolicy === "fast_track" && acuity === "Green") return "ft";
  if (currentPolicy === "split_flow" && (acuity === "Yellow" || acuity === "Green")) return "ft";
  return "main";
}

// ── Pre-compute nurse/bay slot assignments ───────────────
function precomputeSlots() {
  assignments.clear();
  const events = [];
  const patientMap = new Map();

  for (const p of patients) {
    patientMap.set(p.id, p);
    assignments.set(p.id, { nurse: -1, bay: -1, pool: getBayPool(p.acuity) });
    if (p.triage_start != null && p.triage_end != null) {
      events.push({ t: p.triage_start, type: 1, pid: p.id });
      events.push({ t: p.triage_end,   type: -1, pid: p.id });
    }
    if (p.doctor_start != null && p.doctor_end != null) {
      events.push({ t: p.doctor_start, type: 2, pid: p.id });
      events.push({ t: p.doctor_end,   type: -2, pid: p.id });
    }
  }
  events.sort((a, b) => a.t - b.t || a.type - b.type);

  const nurses  = new Array(numNurses).fill(null);
  const mainBays = new Array(numBays).fill(null);
  const ftBays   = new Array(numFtBays).fill(null);

  for (const ev of events) {
    const a = assignments.get(ev.pid);
    if (ev.type === 1) {
      const s = nurses.indexOf(null);
      if (s >= 0) { nurses[s] = ev.pid; a.nurse = s; }
    } else if (ev.type === -1) {
      if (a.nurse >= 0) nurses[a.nurse] = null;
    } else if (ev.type === 2) {
      const arr = a.pool === "ft" ? ftBays : mainBays;
      const s = arr.indexOf(null);
      if (s >= 0) { arr[s] = ev.pid; a.bay = s; }
    } else if (ev.type === -2) {
      const arr = a.pool === "ft" ? ftBays : mainBays;
      if (a.bay >= 0) arr[a.bay] = null;
    }
  }
}

// ── Patient state at current sim time ────────────────────
function getState(p) {
  const t = simTime;
  if (t < p.arrival) return "hidden";

  // LWBS before triage
  if (p.lwbs && p.triage_start == null) {
    if (p.departure != null && t >= p.departure + 10) return "gone";
    if (p.departure != null && t >= p.departure) return "lwbs_exit";
    return "triage_queue";
  }
  // Pre-triage queue
  if (p.triage_start == null || t < p.triage_start) return "triage_queue";
  // In triage
  if (p.triage_end == null || t < p.triage_end) return "in_triage";
  // DOA exits immediately
  if (p.outcome === "DOA") {
    return (p.departure != null && t >= p.departure + 8) ? "gone" : "departing";
  }
  // LWBS while waiting for bay
  if (p.lwbs && p.doctor_start == null) {
    if (p.departure != null && t >= p.departure + 10) return "gone";
    if (p.departure != null && t >= p.departure) return "lwbs_exit";
    return "bay_queue";
  }
  // Bay queue
  if (p.doctor_start == null || t < p.doctor_start) return "bay_queue";
  // In treatment
  if (p.doctor_end == null || t < p.doctor_end) return "in_bay";
  // Departing -- visible at exit briefly
  if (p.departure != null && t < p.departure + 8) return "departing";
  return "gone";
}

// ── Layout geometry (computed from canvas size) ──────────
function layout() {
  const w = canvas.width / (window.devicePixelRatio || 1);
  const h = canvas.height / (window.devicePixelRatio || 1);
  const margin = 16;
  const usableW = w - margin * 2;
  const usableH = h - margin * 2;
  const top = margin + 28;
  const zoneH = usableH - 28;

  const x0 = margin;
  const hasFt = numFtBays > 0;
  const bayAreaX = x0 + usableW * 0.46;
  const bayAreaW = usableW * 0.36;

  let mainBays, ftBaysZone;
  if (hasFt) {
    const split = 0.58; // main gets 58% of bay area width
    const gap = 6;
    mainBays = { x: bayAreaX, y: top, w: bayAreaW * split - gap / 2, h: zoneH };
    ftBaysZone = { x: bayAreaX + bayAreaW * split + gap / 2, y: top, w: bayAreaW * (1 - split) - gap / 2, h: zoneH };
  } else {
    mainBays = { x: bayAreaX, y: top, w: bayAreaW, h: zoneH };
    ftBaysZone = null;
  }

  return {
    w, h, margin, top,
    entrance:   { x: x0 + usableW * 0.00, y: top, w: usableW * 0.06 },
    triageQ:    { x: x0 + usableW * 0.08, y: top, w: usableW * 0.10 },
    nurses:     { x: x0 + usableW * 0.20, y: top, w: usableW * 0.12, h: zoneH },
    bayQ:       { x: x0 + usableW * 0.34, y: top, w: usableW * 0.10 },
    bays:       mainBays,
    ftBays:     ftBaysZone,
    exit:       { x: x0 + usableW * 0.85, y: top, w: usableW * 0.14 },
    queueH:     zoneH,
  };
}

// ── Rendering ────────────────────────────────────────────
function render() {
  const L = layout();
  const w = L.w, h = L.h;
  ctx.clearRect(0, 0, w, h);

  drawZones(L);
  drawNurseStations(L);
  drawBaySlots(L);
  drawArrows(L);
  drawPatients(L);
}

function drawZones(L) {
  ctx.font = "600 10px 'DM Sans', sans-serif";
  ctx.textAlign = "center";

  const mainLabel = L.ftBays ? "MAIN BAYS" : "TREATMENT BAYS";
  const zones = [
    { label: "ENTRANCE",     z: L.entrance },
    { label: "TRIAGE QUEUE", z: L.triageQ },
    { label: "TRIAGE",       z: L.nurses },
    { label: "BAY QUEUE",    z: L.bayQ },
    { label: mainLabel,      z: L.bays },
    { label: "EXIT",         z: L.exit },
  ];

  for (const { label, z } of zones) {
    ctx.fillStyle = LABEL_CLR;
    ctx.fillText(label, z.x + z.w / 2, z.y - 6);

    ctx.fillStyle = ZONE_BG;
    ctx.strokeStyle = ZONE_LINE;
    ctx.lineWidth = 1;
    roundRect(ctx, z.x, z.y, z.w, z.h || L.queueH, 6);
    ctx.fill();
    ctx.stroke();
  }

  // Draw fast-track zone with distinct border color
  if (L.ftBays) {
    const ftLabel = currentPolicy === "fast_track" ? "FAST TRACK" : "SPLIT FLOW";
    ctx.fillStyle = "#10b981";
    ctx.font = "800 10px 'DM Sans', sans-serif";
    ctx.fillText(ftLabel, L.ftBays.x + L.ftBays.w / 2, L.ftBays.y - 6);

    ctx.fillStyle = "rgba(16, 185, 129, 0.08)";
    ctx.strokeStyle = "rgba(16, 185, 129, 0.4)";
    ctx.lineWidth = 1.5;
    roundRect(ctx, L.ftBays.x, L.ftBays.y, L.ftBays.w, L.ftBays.h, 6);
    ctx.fill();
    ctx.stroke();
    ctx.lineWidth = 1;
  }
}

function drawNurseStations(L) {
  const z = L.nurses;
  const slotH = Math.min(40, (z.h - 10) / numNurses - 6);
  const slotW = z.w - 16;
  const startY = z.y + 8;

  for (let i = 0; i < numNurses; i++) {
    const y = startY + i * (slotH + 6);
    ctx.fillStyle = "rgba(255, 255, 255, 0.9)";
    ctx.strokeStyle = "rgba(203, 213, 225, 0.8)";
    roundRect(ctx, z.x + 8, y, slotW, slotH, 4);
    ctx.fill(); ctx.stroke();

    ctx.fillStyle = "rgba(100, 116, 139, 0.8)";
    ctx.font = "600 9px 'JetBrains Mono', monospace";
    ctx.textAlign = "center";
    ctx.fillText("N" + (i + 1), z.x + 8 + slotW / 2, y + slotH / 2 + 3);
  }
}

function _drawBayGrid(z, count, prefix, accentColor) {
  const cols = Math.min(6, Math.ceil(Math.sqrt(count * 1.5)));
  const rows = Math.ceil(count / cols);
  const pad = 6;
  const slotW = (z.w - pad * (cols + 1)) / cols;
  const slotH = Math.min(36, (z.h - pad * (rows + 1)) / rows);
  const startY = z.y + pad;

  for (let i = 0; i < count; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const x = z.x + pad + col * (slotW + pad);
    const y = startY + row * (slotH + pad);

    ctx.fillStyle = accentColor || "rgba(255, 255, 255, 0.9)";
    ctx.strokeStyle = "rgba(203, 213, 225, 0.8)";
    roundRect(ctx, x, y, slotW, slotH, 4);
    ctx.fill(); ctx.stroke();

    ctx.fillStyle = "rgba(100, 116, 139, 0.7)";
    ctx.font = "600 8px 'JetBrains Mono', monospace";
    ctx.textAlign = "center";
    ctx.fillText(prefix + (i + 1), x + slotW / 2, y + slotH / 2 + 3);
  }
}

function drawBaySlots(L) {
  _drawBayGrid(L.bays, numBays, "B", "rgba(255, 255, 255, 0.9)");
  if (L.ftBays) {
    _drawBayGrid(L.ftBays, numFtBays, "F", "rgba(236, 253, 245, 0.8)");
  }
}

function drawArrows(L) {
  ctx.strokeStyle = "rgba(99, 102, 241, 0.25)";
  ctx.lineWidth = 2;
  ctx.setLineDash([4, 4]);

  const midY = L.top + L.queueH / 2;
  const bayEnd = L.ftBays ? L.ftBays.x + L.ftBays.w : L.bays.x + L.bays.w;
  const pts = [
    L.entrance.x + L.entrance.w,
    L.triageQ.x + L.triageQ.w,
    L.nurses.x + L.nurses.w,
    L.bayQ.x + L.bayQ.w,
    bayEnd,
  ];
  const targets = [
    L.triageQ.x,
    L.nurses.x,
    L.bayQ.x,
    L.bays.x,
    L.exit.x,
  ];

  for (let i = 0; i < pts.length; i++) {
    ctx.beginPath();
    ctx.moveTo(pts[i] + 4, midY);
    ctx.lineTo(targets[i] - 4, midY);
    ctx.stroke();
  }

  // Arrow from bay queue splitting to ft zone
  if (L.ftBays) {
    const ftMidY = L.ftBays.y + L.ftBays.h / 2;
    ctx.strokeStyle = "rgba(16, 185, 129, 0.35)";
    ctx.beginPath();
    ctx.moveTo(L.bayQ.x + L.bayQ.w + 4, midY);
    ctx.quadraticCurveTo(L.bays.x - 8, ftMidY, L.ftBays.x - 4, ftMidY);
    ctx.stroke();
  }

  ctx.setLineDash([]);
}

function drawPatients(L) {
  const size = 14;
  const gap = 3;

  // Collect patients by state for queue ordering
  const queues = { triage_queue: [], bay_queue: [] };
  const inTriage = [];
  const inBay = [];
  const departing = [];
  const lwbsExit = [];

  for (const p of patients) {
    const state = getState(p);
    if (state === "hidden" || state === "gone") continue;
    if (state === "triage_queue") queues.triage_queue.push(p);
    else if (state === "bay_queue") queues.bay_queue.push(p);
    else if (state === "in_triage") inTriage.push(p);
    else if (state === "in_bay") inBay.push(p);
    else if (state === "departing") departing.push(p);
    else if (state === "lwbs_exit") lwbsExit.push(p);
  }

  // Draw queue patients (grid arrangement)
  drawQueue(queues.triage_queue, L.triageQ, L, size, gap);
  drawQueue(queues.bay_queue, L.bayQ, L, size, gap);

  // Draw patients at nurse stations
  for (const p of inTriage) {
    const a = assignments.get(p.id);
    if (!a || a.nurse < 0) continue;
    const z = L.nurses;
    const slotH = Math.min(40, (z.h - 10) / numNurses - 6);
    const y = z.y + 8 + a.nurse * (slotH + 6) + slotH / 2 - size / 2;
    const x = z.x + z.w - 12 - size;
    drawDot(x, y, size, p.acuity, 1.0);
  }

  // Draw patients in treatment bays (main + fast-track)
  for (const p of inBay) {
    const a = assignments.get(p.id);
    if (!a || a.bay < 0) continue;
    const isFt = a.pool === "ft" && L.ftBays;
    const z = isFt ? L.ftBays : L.bays;
    const count = isFt ? numFtBays : numBays;
    const cols = Math.min(6, Math.ceil(Math.sqrt(count * 1.5)));
    const pad = 6;
    const slotW = (z.w - pad * (cols + 1)) / cols;
    const rows = Math.ceil(count / cols);
    const slotH = Math.min(36, (z.h - pad * (rows + 1)) / rows);
    const col = a.bay % cols;
    const row = Math.floor(a.bay / cols);
    const x = z.x + pad + col * (slotW + pad) + slotW / 2 - size / 2;
    const y = z.y + pad + row * (slotH + pad) + slotH / 2 - size / 2;
    drawDot(x, y, size, p.acuity, 1.0);
  }

  // Draw departing patients near exit (treated patients)
  const exitCols = 3;
  const exitX = L.exit.x + L.exit.w / 2 - size / 2;
  departing.forEach((p, i) => {
    const dx = (i % exitCols) * (size + gap);
    const dy = Math.floor(i / exitCols) * (size + gap);
    const age = p.departure != null ? simTime - p.departure : 0;
    const alpha = Math.max(0.15, 1 - age / 8);
    drawDot(exitX - (exitCols * (size + gap)) / 2 + dx, L.exit.y + 10 + dy, size, p.acuity, alpha);
  });

  // Draw LWBS patients leaving -- with X marker
  const lwbsStartY = L.exit.y + 10 + Math.ceil(departing.length / exitCols) * (size + gap) + 8;
  if (lwbsExit.length > 0) {
    ctx.fillStyle = "rgba(229,82,74,0.7)";
    ctx.font = "600 9px 'JetBrains Mono', monospace";
    ctx.textAlign = "center";
    ctx.fillText("LWBS", L.exit.x + L.exit.w / 2, lwbsStartY - 2);
  }
  lwbsExit.forEach((p, i) => {
    const dx = (i % exitCols) * (size + gap);
    const dy = Math.floor(i / exitCols) * (size + gap);
    const x = exitX - (exitCols * (size + gap)) / 2 + dx;
    const y = lwbsStartY + 4 + dy;
    const age = p.departure != null ? simTime - p.departure : 0;
    const alpha = Math.max(0.2, 1 - age / 10);
    drawDot(x, y, size, p.acuity, alpha);
    drawX(x, y, size, alpha);
  });
}

function drawQueue(list, zone, L, size, gap) {
  const cols = Math.max(1, Math.floor(zone.w / (size + gap)));
  list.sort((a, b) => a.arrival - b.arrival);

  for (let i = 0; i < list.length; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const x = zone.x + 4 + col * (size + gap);
    const y = zone.y + 6 + row * (size + gap);
    if (y + size > zone.y + L.queueH) break; // overflow
    const p = list[i];
    const isLwbs = p.lwbs && p.departure != null && simTime >= p.departure - 2;
    drawDot(x, y, size, p.acuity, isLwbs ? 0.4 : 1.0);
  }

  // Overflow count
  const maxVisible = cols * Math.floor(L.queueH / (size + gap));
  if (list.length > maxVisible) {
    ctx.fillStyle = "rgba(71, 85, 105, 0.7)";
    ctx.font = "700 10px 'JetBrains Mono', monospace";
    ctx.textAlign = "center";
    ctx.fillText("+" + (list.length - maxVisible), zone.x + zone.w / 2, zone.y + L.queueH - 4);
  }
}

function drawDot(x, y, size, acuity, alpha) {
  const color = COLORS[acuity] || "#888";
  ctx.globalAlpha = alpha;

  // Subtle Glow for light background
  ctx.shadowColor = color;
  ctx.shadowBlur = 4;
  ctx.fillStyle = color;
  roundRect(ctx, x, y, size, size, 3);
  ctx.fill();

  ctx.shadowBlur = 0;
  ctx.globalAlpha = 1;
}

function drawX(x, y, size, alpha) {
  const inset = 3;
  ctx.globalAlpha = alpha;
  ctx.strokeStyle = "#ffffff";
  ctx.lineWidth = 2;
  ctx.shadowColor = "rgba(0,0,0,0.2)";
  ctx.shadowBlur = 2;
  ctx.beginPath();
  ctx.moveTo(x + inset, y + inset);
  ctx.lineTo(x + size - inset, y + size - inset);
  ctx.moveTo(x + size - inset, y + inset);
  ctx.lineTo(x + inset, y + size - inset);
  ctx.stroke();
  ctx.shadowBlur = 0;
  ctx.globalAlpha = 1;
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.arcTo(x + w, y, x + w, y + r, r);
  ctx.lineTo(x + w, y + h - r);
  ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
  ctx.lineTo(x + r, y + h);
  ctx.arcTo(x, y + h, x, y + h - r, r);
  ctx.lineTo(x, y + r);
  ctx.arcTo(x, y, x + r, y, r);
  ctx.closePath();
}

// ── Animation loop ───────────────────────────────────────
let kpiShown = false;

function animLoop(ts) {
  if (!playing) return;
  const dt = (ts - lastFrameTs) / 1000; // real seconds
  lastFrameTs = ts;

  simTime += dt * speed;
  if (simTime >= simDuration) {
    simTime = simDuration;
    playing = false;
    playBtn.textContent = "\u25B6";
    if (!kpiShown) showKpiPanel();
  }

  render();
  updateStats();
  updateClock();

  if (playing) animId = requestAnimationFrame(animLoop);
}

// ── Stats + clock updates ────────────────────────────────
function updateStats() {
  let arrived = 0, triageQ = 0, inTriage = 0, bayQ = 0, inTreat = 0;
  let discharged = 0, admitted = 0, lwbs = 0, doa = 0;

  for (const p of patients) {
    const s = getState(p);
    if (s === "hidden") continue;
    arrived++;
    if (s === "triage_queue") triageQ++;
    else if (s === "in_triage") inTriage++;
    else if (s === "bay_queue") bayQ++;
    else if (s === "in_bay") inTreat++;
    else if (s === "lwbs_exit") {
      lwbs++;
    } else if (s === "departing" || s === "gone") {
      if (p.lwbs) lwbs++;
      else if (p.outcome === "DOA") doa++;
      else if (p.outcome === "admitted") admitted++;
      else discharged++;
    }
  }

  $("#s_arrived").textContent = arrived;
  $("#s_triageq").textContent = triageQ;
  $("#s_intriage").textContent = inTriage;
  $("#s_bayq").textContent = bayQ;
  $("#s_intreat").textContent = inTreat;
  $("#s_discharged").textContent = discharged;
  $("#s_admitted").textContent = admitted;
  $("#s_lwbs").textContent = lwbs;
  $("#s_doa").textContent = doa;
}

function updateClock() {
  const totalMin = Math.floor(simTime);
  const hrs = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  $("#simClock").textContent =
    String(hrs).padStart(2, "0") + ":" + String(mins).padStart(2, "0");
  const pct = simDuration > 0 ? (simTime / simDuration) * 100 : 0;
  $("#pbFill").style.width = pct + "%";
}

// ── KPI computation and display ─────────────────────────
function computeKpis() {
  const total = patients.length;
  if (total === 0) return null;

  let lwbsCount = 0;
  let seenCount = 0;
  let dtdSum = 0;
  let dtdOver30 = 0;
  let totalTriageTime = 0;
  let totalBayTime = 0;

  const acuityData = {};
  const order = ["Red", "Orange", "Yellow", "Green", "Blue"];
  for (const a of order) {
    acuityData[a] = { count: 0, lwbs: 0, dtdSum: 0, dtdN: 0, admitted: 0, discharged: 0 };
  }

  for (const p of patients) {
    const a = p.acuity;
    if (!acuityData[a]) continue;
    acuityData[a].count++;

    if (p.lwbs) {
      lwbsCount++;
      acuityData[a].lwbs++;
      continue;
    }
    if (p.outcome === "DOA") continue;

    if (p.doctor_start != null && p.arrival != null) {
      const dtd = p.doctor_start - p.arrival;
      seenCount++;
      dtdSum += dtd;
      if (dtd > 30) dtdOver30++;
      acuityData[a].dtdN++;
      acuityData[a].dtdSum += dtd;
    }

    if (p.outcome === "admitted") acuityData[a].admitted++;
    else acuityData[a].discharged++;

    if (p.triage_start != null && p.triage_end != null) {
      totalTriageTime += p.triage_end - p.triage_start;
    }
    if (p.doctor_start != null && p.doctor_end != null) {
      totalBayTime += p.doctor_end - p.doctor_start;
    }
  }

  const nurseUtil = simDuration > 0 ? totalTriageTime / (simDuration * numNurses) : 0;
  const bayCap = numBays + numFtBays;
  const bayUtil = simDuration > 0 && bayCap > 0 ? totalBayTime / (simDuration * bayCap) : 0;

  return {
    total,
    lwbsRate: total > 0 ? lwbsCount / total : 0,
    dtdMean: seenCount > 0 ? dtdSum / seenCount : 0,
    pOver30: seenCount > 0 ? dtdOver30 / seenCount : 0,
    nurseUtil,
    bayUtil,
    acuityData,
    lwbsCount,
  };
}

function showKpiPanel() {
  kpiShown = true;
  const kpis = computeKpis();
  if (!kpis) return;

  $("#kpi_total").textContent = kpis.total;
  $("#kpi_lwbs").textContent = (kpis.lwbsRate * 100).toFixed(1) + "%";
  $("#kpi_dtd").textContent = kpis.dtdMean.toFixed(1);
  $("#kpi_p30").textContent = (kpis.pOver30 * 100).toFixed(1) + "%";
  $("#kpi_nurse_util").textContent = (kpis.nurseUtil * 100).toFixed(1) + "%";
  $("#kpi_bay_util").textContent = (kpis.bayUtil * 100).toFixed(1) + "%";

  // Highlight LWBS card if rate > 10%
  const lwbsCard = $("#kpi_lwbs").closest(".kpi-card");
  if (kpis.lwbsRate > 0.1) lwbsCard.classList.add("kpi-bad");
  else lwbsCard.classList.remove("kpi-bad");

  // Per-acuity table
  const tbody = document.querySelector("#kpiAcuityTable tbody");
  tbody.innerHTML = "";
  const order = ["Red", "Orange", "Yellow", "Green", "Blue"];
  for (const a of order) {
    const d = kpis.acuityData[a];
    if (d.count === 0) continue;
    const meanDtd = d.dtdN > 0 ? (d.dtdSum / d.dtdN).toFixed(1) : "—";
    const color = COLORS[a] || "#888";
    const row = document.createElement("tr");
    row.innerHTML =
      `<td><span class="acuity-dot" style="background:${color}"></span>${a}</td>` +
      `<td>${d.count}</td>` +
      `<td>${d.lwbs}</td>` +
      `<td>${meanDtd}</td>` +
      `<td>${d.admitted}</td>` +
      `<td>${d.discharged}</td>`;
    tbody.appendChild(row);
  }

  // Config summary
  const policyLabel = {
    base: "Base (single queue)",
    fast_track: "Fast Track (Green separate)",
    split_flow: "Split Flow (Yellow+Green separate)",
  };
  const staffingLabel = {
    weekday: "Weekday",
    weekend: "Weekend",
    custom: "Custom",
  };
  const policy = $("#policy_select").value;
  const stf = staffingSelect.value;
  $("#kpiConfigSummary").innerHTML =
    `<strong>Configuration:</strong> ` +
    `Staffing: ${staffingLabel[stf] || stf} ` +
    `(${numNurses} nurse${numNurses > 1 ? "s" : ""}, ` +
    (numFtBays > 0
      ? `${totalTreatmentBays} treatment bays (${numBays} main + ${numFtBays} fast track)`
      : `${totalTreatmentBays} treatment bay${totalTreatmentBays > 1 ? "s" : ""}`) +
    `), ` +
    `Policy: ${policyLabel[policy] || policy}, ` +
    `Arrival rate: ${$("#mean_rate").value} pts/hr, ` +
    `Peak hour: ${$("#peak_hour").value}:00, ` +
    `Duration: ${$("#sim_hours").value}h, ` +
    `Seed: ${runRandomSeed}`;

  const panel = $("#kpiPanel");
  panel.classList.remove("hidden");
  panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
}
