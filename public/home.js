// Car Repair Helper - Home (K2 "Real-world stages")
// "Pick up where you left off" on top, then the jobs as a board:
//   Figure out → Get parts → Ready to wrench → Fixed
// Cards move on their own: picking a fix (or Replace a part) moves a job to Get parts, having every
// part moves it to Ready, finishing the last step in the player (or ✅ Mark fixed) moves it to Fixed.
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
function autoStage(p) {
  const s = p.snapshot || {};
  if (p.status === "fixed") return "fixed";
  if (!s.part) return "figure";
  return partsReady(s) ? "ready" : "parts";
}
// A stage you set by hand (drag, or Status ▾) sticks until the job moves on by itself.
function jobStage(p) {
  const auto = autoStage(p);
  return p.stage && p.stage !== "fixed" && auto !== "fixed" && p.stageAuto === auto ? p.stage : auto;
}
// Move a job to a stage by hand. Fixed sets it fixed; anything else un-fixes it.
function setStage(p, k) {
  if (!p || !stageName(k) || jobStage(p) === k) return;
  delete p.stage; delete p.stageAuto;
  if (k === "fixed") { setStatus(p, "fixed"); return renderHome(); }
  if (p.status === "fixed") { p.status = "in_progress"; p.fixedAt = null; }
  const auto = autoStage(p);
  if (auto !== k) { p.stage = k; p.stageAuto = auto; }
  p.updated = Date.now();
  save();
  renderProject(); renderLibrary(); renderHome();
  toast(`Moved to ${stageName(k)}`);
}
// "Move to" sheet: the same as dragging, for when dragging is awkward.
function openMoveSheet(p) {
  const cur = jobStage(p);
  openSheet(`<div class="sheet-h"><h2 class="grow">Status · ${esc(p.title)}</h2><button data-close aria-label="Close">✕</button></div>
    <div class="sheet-body bn-menu">${STAGES.map(([k, l]) => `<button data-to="${k}"${k === cur ? ' aria-current="true" disabled' : ""}>${k === cur ? "● " : ""}${l}</button>`).join("")}</div>`,
    (e) => { const k = e.target.closest("[data-to]")?.dataset.to; if (k) { closeSheet(); setStage(p, k); } });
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

// The video a job shows on its card: the one you play it with, your ♥ favorite, or its first video.
function jobVid(s = {}) {
  const bds = Object.keys(s.breakdowns || {});
  return [s.bench?.vid, s.fav].find((v) => v && bds.includes(v)) || bds[0] || s.videoSets?.[0]?.videos?.[0]?.id || "";
}
function resumeStepTitle(s, k) {
  const st = s.jobSteps?.steps?.[k] || Object.values(s.breakdowns || {}).map((b) => b.data?.steps?.[k]).find(Boolean);
  return st?.title || "";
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

  // Video cards (like Practice Vault / Trick Lab): the job's video thumbnail on top, title and one line
  // under it, square buttons on the right. Fixed jobs are short rows without the picture.
  const card = (p) => {
    const s = p.snapshot || {};
    const st = jobStage(p);
    const cur = p.id === state.currentId;
    const vid = jobVid(s);
    const n = jobStepCount(s);
    const tag = st === "figure" ? "Diagnose" : s.bench && n ? `Step ${Math.min(n, (s.bench.i || 0) + 1)} / ${n}` : n ? `${n} steps` : "";
    const play = st !== "fixed" && hasSteps(p);
    return `<li class="kcard ${st}${cur ? " on" : ""}" data-drag="${esc(p.id)}">
      ${st !== "fixed" ? `<div class="kthumb" data-open="${esc(p.id)}" aria-hidden="true">${vid ? `<img src="https://i.ytimg.com/vi/${esc(vid)}/mqdefault.jpg" alt="" loading="lazy" onerror="this.remove()" />` : `<span class="muted">No video yet</span>`}${tag ? `<span class="ktag">${esc(tag)}</span>` : ""}</div>` : ""}
      <div class="kcard-body">
        <div class="kcard-main" role="button" tabindex="0" data-open="${esc(p.id)}" aria-label="Open ${esc(p.title)}">
          <b class="kcard-t">${esc(p.title)}</b>
          <span class="muted">${homeView.car === "all" && cars.length > 1 ? `${esc(carLabel(s.car))} · ` : ""}${esc(stageLine(p))}</span>
        </div>
        <button class="sq kmove" data-move="${esc(p.id)}" aria-label="Change status of ${esc(p.title)}" title="Status">▾</button>
        ${play ? `<button class="sq primary" data-bench="${esc(p.id)}" aria-label="Play the steps of ${esc(p.title)}" title="Play the steps">▶</button>` : ""}
      </div></li>`;
  };
  const col = ([k, label]) => {
    const list = by[k];
    const cap = k === "fixed" ? 4 : 8;
    const shown = homeMore[k] || list.length <= cap + 1 ? list : list.slice(0, cap);
    return `<section data-drop="${k}" class="stage-col ${k}${homeView.stage === k ? " sel" : ""}" aria-label="${label}">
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
    ${res ? (() => { const rv = jobVid(rs), at = rs.bench && rn ? Math.min(rn, (rs.bench.i || 0) + 1) : 0; return `<div class="resume">
      <div class="kthumb resume-pic" data-resume="${esc(res.id)}" aria-hidden="true">${rv ? `<img src="https://i.ytimg.com/vi/${esc(rv)}/mqdefault.jpg" alt="" onerror="this.remove()" />` : ""}${at ? `<span class="ktag">Step ${at} / ${rn}</span>` : ""}</div>
      <div class="resume-txt">
        <div class="muted resume-k">Pick up where you left off</div>
        <h2>${esc(res.title)}</h2>
        <div class="muted">${esc(carLabel(rs.car))} · ${esc(at ? `step ${at}: ${resumeStepTitle(rs, at - 1)}` : stageName(jobStage(res)))}</div>
        ${rn ? `<div class="resume-bar" aria-hidden="true"><i style="width:${Math.round(((rs.bench?.done || []).length / rn) * 100)}%"></i></div>` : ""}
        <div class="row resume-act">
          <button class="primary" data-resume="${esc(res.id)}">▶ ${at ? `Resume at step ${at}` : hasSteps(res) ? "Play the steps" : "Open the job"}</button>
          <button data-open="${esc(res.id)}">Job page</button>
          <button data-rparts="${esc(res.id)}">🔩 Parts</button>
        </div>
      </div></div>`; })() : ""}
    ${jobs.length ? `
      <div class="stage-pills" role="tablist" aria-label="Stage">${STAGES.map(([k, l]) =>
        `<button class="chip" role="tab" data-drop="${k}" data-stage="${k}" aria-selected="${homeView.stage === k}">${l} <span class="count">${by[k].length}</span></button>`).join("")}</div>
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
  el.querySelectorAll("[data-move]").forEach((b) => (b.onclick = (e) => { e.stopPropagation(); openMoveSheet(find(b.dataset.move)); }));
  el.querySelectorAll("[data-drag]").forEach((n) => wireDrag(n, el, find));
  el.querySelectorAll("[data-resume]").forEach((b) => (b.onclick = () => { const p = find(b.dataset.resume); openProject(p, hasSteps(p) ? "bench" : "job"); }));
  el.querySelectorAll("[data-rparts]").forEach((b) => (b.onclick = () => { const p = find(b.dataset.rparts); openProject(p, hasSteps(p) ? "bench" : "job"); openPartsSheet(false); }));
}

// Drag a card to another stage (mouse, pen or finger). Touch: hold the card a moment, then drag,
// so scrolling still works. Drop on a column (iPad/PC) or on a stage pill (phone).
let dragging = null;
function wireDrag(card, root, find) {
  let hold = null, start = null, ghost = null;
  const target = (x, y) => document.elementFromPoint(x, y)?.closest("#home [data-drop]");
  const mark = (t) => root.querySelectorAll("[data-drop]").forEach((d) => d.classList.toggle("drop-on", d === t));
  const begin = (e) => {
    dragging = card.dataset.drag;
    const r = card.getBoundingClientRect();
    ghost = card.cloneNode(true);
    ghost.className += " ghost";
    Object.assign(ghost.style, { width: r.width + "px", left: r.left + "px", top: r.top + "px" });
    ghost.dataset.dx = e.clientX - r.left; ghost.dataset.dy = e.clientY - r.top;
    document.body.appendChild(ghost);
    card.classList.add("dragging");
    try { card.setPointerCapture(e.pointerId); } catch {}
    navigator.vibrate?.(15);
  };
  const end = () => { clearTimeout(hold); hold = null; start = null; ghost?.remove(); ghost = null; card.classList.remove("dragging"); mark(null); setTimeout(() => (dragging = null)); };
  card.addEventListener("pointerdown", (e) => {
    if (e.button > 0 || e.target.closest("button")) return;
    start = { x: e.clientX, y: e.clientY, id: e.pointerId };
    if (e.pointerType === "mouse") return; // mouse: drag starts after moving a few px
    hold = setTimeout(() => start && begin(e), 350);
  });
  card.addEventListener("pointermove", (e) => {
    if (!start) return;
    if (!ghost) {
      const far = Math.hypot(e.clientX - start.x, e.clientY - start.y) > 8;
      if (e.pointerType === "mouse" ? far : far && hold) { if (e.pointerType !== "mouse") return end(); begin(e); } // touch moved before the hold: it's a scroll
      if (!ghost) return;
    }
    e.preventDefault();
    ghost.style.left = e.clientX - ghost.dataset.dx + "px";
    ghost.style.top = e.clientY - ghost.dataset.dy + "px";
    mark(target(e.clientX, e.clientY));
  });
  card.addEventListener("pointerup", (e) => {
    if (!ghost) return end();
    const t = target(e.clientX, e.clientY), id = dragging;
    end();
    if (t) setStage(find(id), t.dataset.drop);
  });
  card.addEventListener("pointercancel", end);
  card.addEventListener("touchmove", (e) => ghost && e.preventDefault(), { passive: false });
  card.addEventListener("contextmenu", (e) => hold !== null && e.preventDefault());
  // a drag shouldn't also open the job
  card.addEventListener("click", (e) => { if (dragging) { e.stopPropagation(); e.preventDefault(); } }, true);
}

// The job the player would show: the open job if it has video steps, else the one you worked on
// last that has them.
function benchJob() {
  const lib = state.library || [];
  const cur = lib.find((p) => p.id === state.currentId);
  if (cur && Object.keys(state.breakdowns || {}).length && cur.status !== "fixed") return cur;
  return lib.filter((p) => p.status !== "fixed" && hasSteps(p)).sort((a, b) => lastTouched(b) - lastTouched(a))[0] || (cur && Object.keys(state.breakdowns || {}).length ? cur : null);
}

/* ---------------- Job menu (top right): switch jobs from any screen ----------------
   The header button names the job you're in (or would resume). Tapping it lists every job by
   stage, Ready to wrench first, with step progress. Picking one opens its player at the step you
   stopped on (its job page if it has no steps yet). */
const MENU_STAGES = ["ready", "parts", "figure", "fixed"];
let jobMenuQ = "";
function menuJob() {
  const lib = state.library || [];
  return lib.find((p) => p.id === state.currentId) || benchJob() || resumeJob(lib);
}
function jobCar(p) {
  const c = (state.cars || []).find((x) => x.id === p.carId);
  return c ? carLabel(c) : "";
}
function paintJobMenuBtn() {
  const b = document.getElementById("jobMenuBtn");
  if (!b) return;
  const p = SHARE ? null : menuJob();
  b.classList.toggle("hidden", SHARE || !(state.library || []).length);
  const title = p ? p.title : "Pick a job";
  const sub = p ? [jobCar(p), stageName(jobStage(p))].filter(Boolean).join(" · ") : `${(state.library || []).length} jobs`;
  b.innerHTML = `<span class="jmb-t"><b>${esc(title)}</b><small>${esc(sub)}</small></span><span aria-hidden="true">▾</span>`;
  b.setAttribute("aria-label", `Jobs. Current: ${title}`);
}
function jobMenuRows() {
  const q = jobMenuQ.trim().toLowerCase();
  const cur = menuJob();
  const jobs = (state.library || []).filter((p) => !q || `${p.title} ${jobCar(p)}`.toLowerCase().includes(q));
  if (!jobs.length) return `<p class="muted jm-empty">No jobs match “${esc(jobMenuQ)}”.</p>`;
  return MENU_STAGES.map((k) => {
    const list = jobs.filter((p) => jobStage(p) === k).sort((a, b) => lastTouched(b) - lastTouched(a));
    if (!list.length) return "";
    return `<div class="jm-grp">${stageName(k)} <span class="count">${list.length}</span></div>` + list.map((p) => {
      const s = p.snapshot || {};
      const n = jobStepCount(s);
      const at = Math.min(n, s.bench?.done?.length || 0);
      const vid = jobVid(s);
      const meta = k === "fixed" ? "Fixed" : n ? `Step ${Math.min(n, (s.bench?.i || 0) + 1)} of ${n}` : "No steps yet";
      const on = cur && p.id === cur.id;
      return `<button class="jm-row" data-jm="${esc(p.id)}"${on ? ' aria-current="true"' : ""}>
        ${vid ? `<img class="jm-thumb" src="https://i.ytimg.com/vi/${esc(vid)}/mqdefault.jpg" alt="" loading="lazy">` : `<span class="jm-thumb jm-none">🔧</span>`}
        <span class="jm-txt"><b>${esc(p.title)}</b><small>${esc([jobCar(p), meta].filter(Boolean).join(" · "))}</small>
          ${n && k !== "fixed" ? `<span class="jm-bar"><i style="width:${Math.round((at / n) * 100)}%"></i></span>` : ""}</span>
        <span class="jm-on" aria-hidden="true">${on ? "✓" : ""}</span></button>`;
    }).join("");
  }).join("");
}
function openJobMenu() {
  const m = document.getElementById("jobMenu");
  if (!m.classList.contains("hidden")) return closeJobMenu();
  const lib = state.library || [];
  m.innerHTML = `<div class="jm-scrim" data-jm-close></div>
    <div class="jm-pop" role="dialog" aria-label="Your jobs">
      <div class="jm-h"><h2 class="grow">Your jobs</h2><span class="muted">${lib.length} job${lib.length === 1 ? "" : "s"}</span><button class="ghost" data-jm-close aria-label="Close">✕</button></div>
      ${lib.length > 4 ? `<input id="jmQ" type="search" placeholder="🔍 Find a job or car" value="${esc(jobMenuQ)}" aria-label="Find a job" />` : ""}
      <div class="jm-list">${jobMenuRows()}</div>
      <div class="jm-foot"><button class="primary" data-jm-new>＋ New job</button><button data-jm-go="home">See the board</button></div>
      <button class="quiet jm-all" data-jm-go="jobs">Full list: sort, share, delete</button>
    </div>`;
  m.classList.remove("hidden");
  document.getElementById("jobMenuBtn").setAttribute("aria-expanded", "true");
  const qi = document.getElementById("jmQ");
  if (qi) qi.oninput = () => { jobMenuQ = qi.value; m.querySelector(".jm-list").innerHTML = jobMenuRows(); };
  m.onclick = (e) => {
    if (e.target.closest("[data-jm-close]")) return closeJobMenu();
    if (e.target.closest("[data-jm-new]")) { closeJobMenu(); return newRepair(); }
    const g = e.target.closest("[data-jm-go]");
    if (g) { closeJobMenu(); return go(g.dataset.jmGo); }
    const r = e.target.closest("[data-jm]");
    if (r) { closeJobMenu(); openJob(lib.find((p) => p.id === r.dataset.jm)); }
  };
}
function closeJobMenu() {
  const m = document.getElementById("jobMenu");
  if (!m || m.classList.contains("hidden")) return;
  m.classList.add("hidden");
  m.innerHTML = "";
  document.getElementById("jobMenuBtn")?.setAttribute("aria-expanded", "false");
}
// Open a job where you'd work on it: the player if it has steps, else its job page.
function openJob(p) {
  if (!p) return;
  openProject(p, hasSteps(p) ? "bench" : "job");
}
addEventListener("keydown", (e) => { if (e.key === "Escape") closeJobMenu(); });
