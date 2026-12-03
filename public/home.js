// Car Repair Helper - Home (K2 "Real-world stages")
// "Pick up where you left off" on top, then the jobs as a board:
//   Figure out → Get parts → Ready to wrench → Fixed
// Cards move on their own: picking a fix (or Replace a part) moves a job to Get parts, having every
// part moves it to Ready, finishing the last Workbench step (or ✅ Mark fixed) moves it to Fixed.
// Phone: stage pills, one stage at a time. Wider screens (iPad): four columns.
// Loaded before app.js; only defines functions (app.js owns state and calls these).

const STAGES = [
  ["figure", "Figure out"],
  ["parts", "Get parts"],
  ["ready", "Ready to wrench"],
  ["fixed", "Fixed"],
];
const stageName = (k) => (STAGES.find((x) => x[0] === k) || [])[1] || "";
const homeView = Object.assign({ car: "all", stage: "" }, (() => { try { return JSON.parse(localStorage.getItem("homeView") || "{}"); } catch { return {}; } })());
const saveHomeView = () => { try { localStorage.setItem("homeView", JSON.stringify(homeView)); } catch {} };
const homeMore = {}; // stage -> show every card

// Job steps a job has: the synced list if there is one, else the longest single video's steps.
function jobStepCount(s = {}) {
  if (s.jobSteps?.steps?.length) return s.jobSteps.steps.length;
  return Math.max(0, ...Object.values(s.breakdowns || {}).map((b) => b.data?.steps?.length || 0));
}

// Which stage a saved job is in. Rules (no manual dragging needed):
//   fixed  = marked fixed (or the last Workbench step was finished)
//   figure = no fix picked yet (diagnosis only, or nothing yet)
//   parts  = a part/fix is picked but not every part is in hand
//   ready  = every listed part is ticked "Got it" (or "I have all the parts")
function jobStage(p) {
  const s = p.snapshot || {};
  if (p.status === "fixed") return "fixed";
  if (!s.part) return "figure";
  return partsReady(s) ? "ready" : "parts";
}
function partsReady(s = {}) {
  if (s.partsDone) return true;
  const parts = s.parts || [];
  return !!parts.length && !pendingParts(s).length && parts.every((x) => x.got);
}

// One short line under a card's title: what's true about the job right now.
function stageLine(p) {
  const s = p.snapshot || {};
  const st = jobStage(p);
  const parts = s.parts || [];
  const n = jobStepCount(s);
  const at = s.bench && n ? `step ${Math.min(n, (s.bench.i || 0) + 1)} of ${n}` : "";
  if (st === "fixed") {
    const paid = paidTotal(parts);
    return [paid ? money(paid) : "", `fixed ${ago(p.fixedAt || p.updated)}`].filter(Boolean).join(" · ");
  }
  if (st === "figure") {
    const probs = s.diagnosis?.problems || [];
    return probs.length ? `${probs.length} likely cause${probs.length === 1 ? "" : "s"} · top: ${probs[0].name}` : "not started";
  }
  if (st === "parts") {
    const got = parts.filter((x) => x.got);
    const left = parts.filter((x) => !x.got && x.low != null);
    const pend = pendingParts(s).length;
    const bits = parts.length ? [`${got.length} of ${parts.length} parts bought`] : [pend ? `${pend} part${pend === 1 ? "" : "s"} to price` : "list the parts"];
    if (left.length) bits.push(`≈ ${range({ low: left.reduce((a, x) => a + x.low, 0), high: left.reduce((a, x) => a + x.high, 0) })} left`);
    if (at) bits.push(at);
    return bits.join(" · ");
  }
  return ["All parts ✓", at || (n ? `${n} steps` : "no video steps yet"), s.problem?.time ? `~${s.problem.time}` : ""].filter(Boolean).join(" · ");
}

function homeJobs() {
  const all = state.library || [];
  const car = homeView.car !== "all" && (state.cars || []).find((c) => c.id === homeView.car);
  if (homeView.car !== "all" && !car) homeView.car = "all";
  return car ? all.filter((p) => p.carId === car.id) : all;
}
const lastTouched = (p) => Math.max(p.updated || 0, p.created || 0, p.snapshot?.bench?.at || 0);

// The job to resume: the most recently worked on one that isn't fixed.
const resumeJob = (jobs) => jobs.filter((p) => p.status !== "fixed").sort((a, b) => lastTouched(b) - lastTouched(a))[0];
const hasSteps = (p) => jobStepCount(p.snapshot) > 0;

function renderHome() {
  const el = $("#home");
  if (!el || SHARE) return;
  const cars = state.cars || [];
  const jobs = homeJobs();
  const all = state.library || [];
  const by = Object.fromEntries(STAGES.map(([k]) => [k, []]));
  jobs.forEach((p) => by[jobStage(p)].push(p));
  for (const k in by) by[k].sort((a, b) => lastTouched(b) - lastTouched(a));
  const res = resumeJob(jobs);
  if (!homeView.stage || !by[homeView.stage]) homeView.stage = res ? jobStage(res) : (STAGES.find(([k]) => by[k].length) || ["ready"])[0];

  if (!cars.length && !all.length) {
    el.innerHTML = `<div class="card welcome"><h2>Start with your car</h2>
      <p class="muted">Save your car once. Then pick 🔧 Replace a part or 🩺 Diagnose a problem. Every job lands on this board and moves along on its own.</p>
      <button class="primary" data-go="cars">🚗 Add your car</button></div>`;
    return wireHome(el, by);
  }

  const card = (p) => {
    const s = p.snapshot || {};
    const st = jobStage(p);
    const cur = p.id === state.currentId;
    const action = st === "ready" ? (hasSteps(p) ? `<button class="primary" data-bench="${esc(p.id)}">Start in Workbench</button>` : `<button data-open="${esc(p.id)}">Find videos</button>`)
      : st !== "fixed" && s.bench && hasSteps(p) ? `<button data-bench="${esc(p.id)}">Workbench ▶</button>` : "";
    return `<li class="kcard ${st}${cur ? " on" : ""}">
      <div class="kcard-main" role="button" tabindex="0" data-open="${esc(p.id)}" aria-label="Open ${esc(p.title)}">
        <div class="kcard-title"><b>${esc(p.title)}</b>${homeView.car === "all" && cars.length > 1 ? `<span class="tag">${esc(carLabel(s.car))}</span>` : ""}</div>
        <div class="muted">${esc(stageLine(p))}</div>
      </div>${action ? `<div class="kcard-act">${action}</div>` : ""}</li>`;
  };
  const col = ([k, label]) => {
    const list = by[k];
    const cap = k === "fixed" ? 4 : 8;
    const shown = homeMore[k] || list.length <= cap + 1 ? list : list.slice(0, cap);
    return `<section class="stage-col ${k}${homeView.stage === k ? " sel" : ""}" aria-label="${label}">
      <h3 class="stage-h">${label} <span class="count">${list.length}</span></h3>
      ${list.length ? `<ul class="kcards">${shown.map(card).join("")}</ul>` : `<p class="muted stage-empty">${{ figure: "Nothing to figure out.", parts: "No parts to get.", ready: "Nothing ready yet.", fixed: "Nothing fixed yet." }[k]}</p>`}
      ${shown.length < list.length ? `<button class="quiet" data-more="${k}">Show ${list.length - shown.length} more</button>` : ""}
    </section>`;
  };

  const rs = res?.snapshot || {};
  const rn = jobStepCount(rs);
  el.innerHTML = `
    ${cars.length > 1 ? `<div class="car-filter" role="tablist" aria-label="Which car">
      <button class="chip" role="tab" data-hcar="all" aria-pressed="${homeView.car === "all"}">All cars</button>
      ${cars.map((c) => `<button class="chip" role="tab" data-hcar="${esc(c.id)}" aria-pressed="${homeView.car === c.id}">${esc(carLabel(c))}</button>`).join("")}</div>` : ""}
    ${res ? `<div class="resume">
      <div class="grow"><div class="muted">Pick up where you left off</div>
        <h2>${esc(res.title)}</h2>
        <div class="muted">${esc(carLabel(rs.car))} · ${esc(rs.bench && rn ? `step ${Math.min(rn, (rs.bench.i || 0) + 1)} of ${rn}` : stageName(jobStage(res)))}</div></div>
      <button class="primary big" data-resume="${esc(res.id)}">Resume ▶</button></div>` : ""}
    ${jobs.length ? `
      <div class="stage-pills" role="tablist" aria-label="Stage">${STAGES.map(([k, l]) =>
        `<button class="chip" role="tab" data-stage="${k}" aria-selected="${homeView.stage === k}">${l} <span class="count">${by[k].length}</span></button>`).join("")}</div>
      <div class="board">${STAGES.map(col).join("")}</div>`
    : `<div class="empty"><b>No jobs${homeView.car !== "all" ? " for this car" : ""} yet.</b><span class="muted">Tap <b>＋ New</b> to replace a part or diagnose a problem.</span><button class="primary" data-go="new">＋ New repair</button></div>`}`;
  wireHome(el, by);
}

function wireHome(el, by) {
  const find = (id) => (state.library || []).find((p) => p.id === id);
  el.querySelectorAll("[data-go]").forEach((b) => (b.onclick = () => (b.dataset.go === "new" ? newRepair() : go(b.dataset.go))));
  el.querySelectorAll("[data-hcar]").forEach((b) => (b.onclick = () => { homeView.car = b.dataset.hcar; homeView.stage = ""; saveHomeView(); renderHome(); }));
  el.querySelectorAll("[data-stage]").forEach((b) => (b.onclick = () => { homeView.stage = b.dataset.stage; saveHomeView(); renderHome(); }));
  el.querySelectorAll("[data-more]").forEach((b) => (b.onclick = () => { homeMore[b.dataset.more] = true; renderHome(); }));
  el.querySelectorAll("[data-open]").forEach((n) => {
    const open = (e) => { e.stopPropagation(); openProject(find(n.dataset.open)); };
    n.onclick = open;
    if (n.getAttribute("role") === "button") n.onkeydown = (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), open(e));
  });
  el.querySelectorAll("[data-bench]").forEach((b) => (b.onclick = () => openProject(find(b.dataset.bench), "bench")));
  el.querySelectorAll("[data-resume]").forEach((b) => (b.onclick = () => { const p = find(b.dataset.resume); openProject(p, hasSteps(p) ? "bench" : "job"); }));
}
