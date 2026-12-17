// Car Repair Helper - frontend
const $ = (s) => document.querySelector(s);
const state = JSON.parse(localStorage.getItem("repairState") || "{}");
// state: { car, symptoms, history, diagnosis, problem, videos, breakdowns: {videoId: {video, data, problem}}, active, notes,
//          currentId (library id of the current repair), library: [...], saved: [], updatedAt }
// Photos live in IndexedDB (see photo storage below) and, with sync on, in the cloud.
const SHARE = new URLSearchParams(location.search).get("share"); // read-only share link mode
let SYNC = false;
let SYNC_ON = false; // the server has cloud sync (SYNC = this device is syncing now)
const PROJECT_FIELDS = ["car", "symptoms", "part", "history", "diagnosis", "problem", "videoSets", "breakdowns", "active", "notes", "parts", "partsSeen", "partsDone", "jobSteps", "bench", "rate", "fav", "skipVids"];

const save = () => {
  if (SHARE) return;
  state.updatedAt = Date.now();
  const item = state.currentId && state.library?.find((p) => p.id === state.currentId);
  if (item) { // keep the library copy of the current repair up to date
    item.snapshot = snapshot();
    item.notes = state.notes || "";
    item.updated = Date.now();
  }
  try {
    localStorage.setItem("repairState", JSON.stringify(state));
  } catch {
    toast("Storage full");
  }
  pushSoon();
};

const snapshot = () => JSON.parse(JSON.stringify(Object.fromEntries(PROJECT_FIELDS.map((k) => [k, state[k]]))));
const projectTitle = () =>
  state.library?.find((p) => p.id === state.currentId)?.title || (state.part && !state.diagnosis ? `Replace ${state.part}` : "") || state.problem?.name || state.diagnosis?.problems?.[0]?.name || (state.symptoms || "Repair").slice(0, 60);

/* ---------------- cloud sync ---------------- */
async function req(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { "content-type": "application/json", "x-app-password": pwHeader() },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || res.statusText), { status: res.status });
  return data;
}

let pushTimer, pushWaiting = false; // pushWaiting: a local change not uploaded yet
function pushSoon() {
  if (!SYNC) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(pushState, 1500);
  pushWaiting = true;
}
async function pushState() {
  try {
    const r = await req("PUT", "/api/sync", { state });
    pushWaiting = false;
    setSyncBadge("☁️ Synced");
    // the cloud had photos from another device this copy lacked: take them too
    if (r?.state && mergePhotoRefs(state, r.state)) { keepMerged(); renderAll(); syncPhotos(); }
  } catch (e) {
    setSyncBadge("⚠️ Not synced");
    if (e.status === 401) notSyncing();
    else if (!pushState.warned) { pushState.warned = true; toast("⚠️ Couldn't sync to your other devices – will retry", 5000); }
  }
}
// After a merge: store locally (and in the open job's library copy) without counting it as a new change.
function keepMerged() {
  const item = state.currentId && state.library?.find((p) => p.id === state.currentId);
  if (item) item.snapshot = snapshot();
  try { localStorage.setItem("repairState", JSON.stringify(state)); } catch {}
}
// Take the cloud copy (newer, from another device), keeping photos only this device has. Pushes back if it kept any.
function takeRemote(remote) {
  const mine = JSON.parse(JSON.stringify(state));
  for (const k of Object.keys(state)) delete state[k];
  Object.assign(state, remote);
  state.breakdowns ||= {};
  const kept = mergePhotoRefs(state, mine);
  keepMerged();
  if (kept) pushState();
}
// Sync is on for this app but this device isn't logged in: say so instead of quietly keeping photos here.
function notSyncing() {
  SYNC = false; LOGGED_IN = false;
  updateLoginBtn();
  setSyncBadge("⚠️ Not syncing – tap 🔑 Log in");
  if (!notSyncing.told) { notSyncing.told = true; toast("⚠️ Not syncing: this device isn't logged in, so new photos stay here. Tap 🔑 Log in to send them to your other devices.", 8000); }
}
function setSyncBadge(t) {
  const b = $("#syncBadge");
  if (b) b.textContent = t;
}

// Photo uploads: retried on next load if they fail (e.g. no signal in the garage).
const pending = new Set(JSON.parse(localStorage.getItem("pendingUploads") || "[]"));
const savePending = () => localStorage.setItem("pendingUploads", JSON.stringify([...pending]));
async function uploadPhoto(k) {
  if (!photos[k]) return;
  if (!SYNC) { pending.add(k); return savePending(); } // sent once this device syncs again
  try {
    await req("PUT", "/api/photo?k=" + encodeURIComponent(k), { data: photos[k] });
    pending.delete(k);
  } catch (e) {
    pending.add(k);
    if (e.status === 401) notSyncing();
  }
  savePending();
}

// Download photos this device doesn't have yet (from sync, or from a share link).
const fetching = new Set();
fetchMissing.tried = new Set();
async function fetchMissing(keys, rerender) {
  const missing = keys.filter((k) => !goodShot(k) && !fetching.has(k) && !fetchMissing.tried.has(k));
  if (!missing.length || !(SYNC || SHARE)) return;
  missing.forEach((k) => fetching.add(k));
  let got = 0;
  await Promise.all(
    missing.map(async (k) => {
      try {
        const url = SHARE ? `/api/shared/${SHARE}/photo?k=${encodeURIComponent(k)}` : "/api/photo?k=" + encodeURIComponent(k);
        fetchMissing.tried.add(k); // once per page load, so a photo the cloud doesn't have isn't asked for on every redraw
        const { data } = await req("GET", url);
        if ((photos[k] || "").length >= (data || "").length) return;
        if (SHARE) photos[k] = data;
        else await photoPut(k, data, false);
        got++;
      } catch {} finally { fetching.delete(k); }
    })
  );
  if (got) rerender();
}

const esc = (s = "") => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmtTime = (t) => { t = Math.max(0, Math.floor(t || 0)); const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60; return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(s).padStart(2, "0"); };
/* ---------------- collapsible sections (open/closed is remembered) ---------------- */
const secOpen = JSON.parse(localStorage.getItem("secOpen") || "{}");
const isOpen = (k, def) => ((k in secOpen ? secOpen[k] : def) ? "open" : "");
document.addEventListener("toggle", (e) => {
  const k = e.target.dataset?.sec;
  if (!k) return;
  secOpen[k] = e.target.open;
  localStorage.setItem("secOpen", JSON.stringify(secOpen));
}, true);
// Whole section as a collapsible card.
function sec(el, key, title, meta, body, def = true) {
  el.className = "";
  el.innerHTML = `<details class="card sec" data-sec="${esc(key)}" ${isOpen(key, def)}>
    <summary><h2 class="grow">${title}</h2>${meta ? `<span class="meta">${meta}</span>` : ""}</summary>
    <div class="sec-body">${body}</div></details>`;
}
// Collapsible block inside a section.
const sub = (key, head, body, def = false) =>
  `<details class="sub" data-sec="${esc(key)}" ${isOpen(key, def)}><summary><span class="grow">${head}</span></summary><div class="sub-body">${body}</div></details>`;
const openSec = (id) => { const d = $(`#${id} > details.sec`); if (d) d.open = true; };


const md = (s = "") =>
  esc(s)
    .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
    .replace(/^#+ (.*)$/gm, "<b>$1</b>")
    .replace(/^\s*[-*] (.*)$/gm, "• $1")
    .replace(/\n/g, "<br>");

function toast(msg, ms = 3500) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.add("hidden"), ms);
}

// Log in once per device. The server answers with a long-lived cookie, so the password isn't asked
// again until you log out (or use a new device). Only the AI features and cloud sync need it.
// One login box at a time: calls that fail together (e.g. 8 photo checks at once) all wait for it.
let LOGGED_IN = false;
let loginOpen = null;
const pwHeader = () => (localStorage.getItem("appPassword") || "").trim(); // older versions kept the password here

async function tryLogin(password) {
  const res = await fetch("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: String(password || "").trim() }) });
  if (!res.ok) return false;
  LOGGED_IN = true;
  localStorage.removeItem("appPassword");
  updateLoginBtn();
  return true;
}
function login(why = "") {
  return (loginOpen ||= new Promise((done) => {
    const box = document.createElement("div");
    box.className = "login-wrap";
    box.innerHTML = `<form class="login card" role="dialog" aria-modal="true" aria-labelledby="loginH">
      <h2 id="loginH">🔑 Log in</h2>
      <p class="muted">${esc(why || "The AI features and cloud sync need the app password.")} You stay logged in on this device.</p>
      <input type="password" name="pw" autocomplete="current-password" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="Password" aria-label="Password" required />
      <div class="login-err" role="alert"></div>
      <div class="row"><button class="primary" type="submit">Log in</button><button type="button" data-cancel>Not now</button></div></form>`;
    document.body.appendChild(box);
    const f = box.querySelector("form"), inp = f.pw, err = box.querySelector(".login-err");
    const finish = (ok) => { box.remove(); loginOpen = null; done(ok); };
    f.onsubmit = async (e) => {
      e.preventDefault();
      err.textContent = "";
      const btn = f.querySelector("[type=submit]");
      btn.disabled = true;
      try {
        if (await tryLogin(inp.value)) return finish(true);
        err.textContent = "That password didn't work. Check caps and try again.";
        inp.select();
      } catch { err.textContent = "Couldn't reach the server – check your connection."; }
      finally { btn.disabled = false; }
    };
    box.querySelector("[data-cancel]").onclick = () => finish(false);
    setTimeout(() => inp.focus(), 50);
  }));
}
async function logout() {
  await fetch("/api/logout", { method: "POST" }).catch(() => {});
  localStorage.removeItem("appPassword");
  LOGGED_IN = false; SYNC = false;
  updateLoginBtn();
  toast("Logged out on this device. Your jobs stay here; log in again to sync and use the AI.", 6000);
}
let PW_REQUIRED = false;
function updateLoginBtn() {
  const b = $("#loginBtn");
  if (!b) return;
  spendSoon(0);
  b.classList.toggle("hidden", !PW_REQUIRED || SHARE);
  b.innerHTML = LOGGED_IN ? "🔓" : `🔑<span class="lbl"> Log in</span>`;
  b.title = LOGGED_IN ? "Logged in – tap to log out" : "Log in to use the AI and sync";
}

// Which Settings > AI models job each AI call belongs to (settings.js). Its mode rides along as body.mode.
const AI_JOB_OF = { "/api/diagnose": "chat", "/api/ask": "chat", "/api/videos": "search", "/api/breakdown": "video", "/api/stepinfo": "video", "/api/pickframe": "photo", "/api/namestep": "photo", "/api/prices": "parts", "/api/jobsteps": "steps" };
async function api(path, body, { timeout = 120000, tries = 0 } = {}) {
  const mode = state.modes?.[AI_JOB_OF[path]];
  if (mode && body && !body.mode) body = { ...body, mode };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  let res;
  try {
    res = await fetch(path, {
      method: "POST",
      signal: ctl.signal,
      headers: { "content-type": "application/json", "x-app-password": pwHeader() },
      body: JSON.stringify(body),
    });
  } catch (e) {
    throw new Error(e.name === "AbortError" ? "That took too long – tap it again to retry." : "Couldn't reach the server – check your connection.");
  } finally {
    clearTimeout(timer);
  }
  const data = await res.json().catch(() => ({ error: `Server error (${res.status}) – try again.` }));
  if (res.status === 401 && tries < 2) {
    LOGGED_IN = false;
    if (await login("This uses the AI, which needs the app password.")) {
      if (!SYNC) bootSync(); // logged in now: start syncing too
      return api(path, body, { timeout, tries: tries + 1 });
    }
    throw new Error("Log in to use the AI (🔑 at the top).");
  }
  if (!res.ok || data.error) throw new Error(data.error || res.statusText);
  spendSoon();
  return data;
}

// OpenRouter money spent (today · this week · this month, UTC days; weeks start Monday), top left
// beside the title. Shown only when logged in. Refreshes after AI calls, every 5 min, and on tap.
let spendTimer = null;
function spendSoon(ms = 4000) { clearTimeout(spendTimer); spendTimer = setTimeout(loadSpend, ms); }
async function loadSpend() {
  const b = $("#spendBtn");
  if (!b) return;
  if (SHARE || !LOGGED_IN) return b.classList.add("hidden");
  const r = await fetch("/api/spend").then((x) => x.json()).catch(() => ({ error: "offline" }));
  const money = (v) => (typeof v !== "number" ? "—" : "$" + v.toFixed(2));
  b.classList.remove("hidden");
  if (r.error) {
    b.dataset.state = "err";
    b.textContent = "$ —";
    b.title = "Couldn't read OpenRouter spend: " + r.error + " (tap to retry)";
    return;
  }
  delete b.dataset.state;
  b.innerHTML = `<span class="sp-dw"><b>${money(r.day)}</b><i>day</i></span><span class="sp-dw"><b>${money(r.week)}</b><i>wk</i></span><span><b>${money(r.month)}</b><i>mo</i></span>`;
  b.title = `OpenRouter spent – today ${money(r.day)}, this week ${money(r.week)}, this month ${money(r.month)}` +
    (typeof r.total === "number" ? `, all time ${money(r.total)}` : "") +
    (typeof r.left === "number" ? `, ${money(r.left)} left on the key limit` : "") + " (UTC days, weeks start Monday). Tap to refresh.";
}
setInterval(() => { if (!document.hidden) loadSpend(); }, 5 * 60 * 1000);

// Spinner on a button while fn runs. With timer, shows elapsed seconds so a slow call doesn't look stuck.
// With task, it's an AI job: it shows in the activity meter (top right), and if it fails it stays
// there with a Retry (retry() if given, else the same call again). fn gets the meter task.
// Resolves to fn's result, or undefined if it failed (the error is shown, not thrown).
async function busy(btn, label, fn, opts = {}) {
  const { timer = false, task, retry } = opts;
  btn ||= document.createElement("button"); // retried from the meter after the button was redrawn
  const old = btn.innerHTML;
  btn.disabled = true;
  btn.classList.add("is-busy");
  const t0 = Date.now();
  const paint = () => (btn.innerHTML = `<span class="spinner"></span>${label}${timer ? ` ${Math.round((Date.now() - t0) / 1000)}s` : ""}`);
  paint();
  const tick = timer && setInterval(paint, 1000);
  const again = retry || (() => busy(btn.isConnected ? btn : null, label, fn, opts));
  try { return await (task ? track(task, fn, { retry: again }) : fn()); }
  catch (e) { toast(`Error: ${e.message}${task ? " · tap ⚠ top right to retry" : ""}`, 7000); }
  finally { clearInterval(tick); btn.disabled = false; btn.classList.remove("is-busy"); btn.innerHTML = old; }
}

/* ---------------- intake ---------------- */
/* ---------------- my cars ---------------- */
const carFields = ["year", "make", "model", "engine", "mileage", "nick"];
const carLabel = (c = {}) => c.nick || [c.year, c.make, c.model].filter(Boolean).join(" ") || "Car";
const selectedCar = () => (state.cars || []).find((c) => c.id === state.carId);
const sameCar = (a = {}, b = {}) => ["year", "make", "model"].every((k) => String(a[k] || "").trim().toLowerCase() === String(b[k] || "").trim().toLowerCase());
let editingCar = null; // car id being edited, "new", or null

function renderGarage() {
  const cars = state.cars || [];
  const sel = selectedCar();
  $("#intakeMeta").textContent = sel ? carLabel(sel) : "";
  $("#carChips").innerHTML =
    cars.map((c) => `<button class="chip" data-car="${c.id}" aria-pressed="${c.id === state.carId}">${esc(carLabel(c))}</button>`).join("") +
    (editingCar || !cars.length ? "" : `<button class="chip" data-car-new>+ Add car</button>`) +
    (sel ? `<button class="quiet" data-car-edit>Edit</button>` : "") +
    (view === "cars" && cars.length && !editingCar ? `<div class="muted" style="flex-basis:100%">Tap a car to start a repair on it.</div>` : "");
  $("#carChips").querySelectorAll("[data-car]").forEach((b) => (b.onclick = () => selectCar(b.dataset.car)));
  if ($("[data-car-new]")) $("[data-car-new]").onclick = () => openCarForm("new");
  if ($("[data-car-edit]")) $("[data-car-edit]").onclick = () => openCarForm(state.carId);
  const showForm = !!editingCar || !cars.length;
  $("#carForm").classList.toggle("hidden", !showForm);
  $("#carDelete").classList.toggle("hidden", !editingCar || editingCar === "new");
  $("#carCancel").classList.toggle("hidden", !cars.length);
  $("#modeBox").classList.toggle("hidden", !sel || showForm);
  // tabs
  const tab = state.tab || "replace";
  document.querySelectorAll("[data-tab-mode]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tabMode === tab)));
  $("#replacePane").classList.toggle("hidden", tab !== "replace");
  $("#diagPane").classList.toggle("hidden", tab !== "diagnose");
}

function openCarForm(id) {
  editingCar = id;
  const c = id === "new" ? {} : (state.cars || []).find((x) => x.id === id) || {};
  carFields.forEach((f) => ($("#" + f).value = c[f] || ""));
  renderGarage();
  $("#year").focus();
}

$("#carSave").onclick = () => {
  const c = {};
  carFields.forEach((f) => (c[f] = $("#" + f).value.trim()));
  if (!c.make || !c.model) return toast("Add at least make and model");
  state.cars ||= [];
  if (editingCar && editingCar !== "new") Object.assign(state.cars.find((x) => x.id === editingCar), c);
  else { c.id = "car" + Date.now().toString(36); state.cars.push(c); editingCar = null; return selectCar(c.id); }
  editingCar = null;
  if (state.carId) state.car = { ...selectedCar() };
  save();
  renderAll();
};
$("#carCancel").onclick = () => { editingCar = null; renderGarage(); };
$("#carDelete").onclick = () => {
  const c = (state.cars || []).find((x) => x.id === editingCar);
  if (!c || !confirm(`Delete ${carLabel(c)}? Its jobs stay in Saved jobs.`)) return;
  state.cars = state.cars.filter((x) => x !== c);
  if (state.carId === c.id) delete state.carId;
  editingCar = null;
  save();
  renderAll();
};

function selectCar(id) {
  // On the 🚗 Cars page, tapping a car starts a repair on it (Replace a part / Diagnose).
  // Before, tapping the car that was already selected did nothing there.
  if (view === "cars") {
    if (id !== state.carId) { state.carId = id; state.car = { ...selectedCar() }; }
    if ((state.cars || []).length > 1) { homeView.car = id; homeView.stage = ""; saveHomeView(); }
    return newRepair();
  }
  if (id === state.carId) return;
  ensureInLibrary(); // the current job is kept
  if (state.diagnosis || state.part) clearCurrent();
  state.carId = id;
  state.car = { ...selectedCar() };
  if (view === "cars" && (state.cars || []).length > 1) { homeView.car = id; homeView.stage = ""; saveHomeView(); }
  save();
  renderAll();
}

document.querySelectorAll("[data-tab-mode]").forEach((b) => (b.onclick = () => { state.tab = b.dataset.tabMode; save(); renderGarage(); }));

// Older saves had one car per repair: turn those into saved cars and link the jobs.
function migrateCars() {
  state.cars ||= [];
  const add = (car) => {
    if (!car?.make || !car?.model) return null;
    let c = state.cars.find((x) => sameCar(x, car));
    if (!c) { c = { id: "car" + Math.random().toString(36).slice(2, 9), ...Object.fromEntries(carFields.map((f) => [f, car[f] || ""])) }; state.cars.push(c); }
    return c.id;
  };
  (state.library || []).forEach((p) => { if (!p.carId) p.carId = add(p.snapshot?.car); });
  if (!state.carId) state.carId = add(state.car) || state.cars[0]?.id;
  if (state.carId && !state.car?.make) state.car = { ...selectedCar() };
}

function loadIntake() {
  $("#symptoms").value = state.symptoms || "";
  $("#part").value = state.part || "";
  $("#intake").open = !(state.diagnosis || state.videoSets?.length); // collapse once a job is underway
  renderGarage();
}
const intakeMeta = () => renderGarage();

/* ---------------- start a job ---------------- */
// Replace a part: straight to videos, no diagnosis.
$("#replaceBtn").onclick = (e) => {
  const part = $("#part").value.trim();
  if (!state.carId) return toast("Pick a car first");
  if (!part) return toast("Type the part you're replacing");
  if (view !== "job") go("job");
  if ((state.diagnosis || state.part) && state.part !== part) { ensureInLibrary(); clearCurrent(); } // new job, old one stays in the Library
  state.part = part;
  state.car = { ...selectedCar() };
  ensureInLibrary();
  $("#intake").open = false;
  getVideos({ name: `Replace ${part}`, search_hint: `${carLabel(state.car)} ${part} replacement`, part }, e.currentTarget);
};

$("#diagnoseBtn").onclick = (e) => {
  const symptoms = $("#symptoms").value.trim();
  if (!state.carId) return toast("Pick a car first");
  if (!symptoms) return toast("Describe what it's doing");
  if (view !== "job") go("job");
  const car = { ...selectedCar() };
  busy(e.currentTarget, "Thinking like a mechanic…", async () => {
    if (state.part && !state.diagnosis) { ensureInLibrary(); clearCurrent(); } // was a replace-a-part job
    Object.assign(state, { car, symptoms, history: [], problem: null });
    state.diagnosis = await api("/api/diagnose", { car, symptoms, history: [] });
    ensureInLibrary();
    save();
    $("#intake").open = false;
    renderAll();
    $("#diagnosis").scrollIntoView({ behavior: "smooth" });
  }, { task: "🩺 Finding likely problems" });
};

// ＋ New: the current job is already saved on the board, so just start fresh on the job page.
function newRepair() {
  ensureInLibrary();
  clearCurrent();
  save();
  renderAll();
  go("job");
  $("#intake").open = true;
  if (!(state.cars || []).length) openCarForm("new");
}
$("#newBtn").onclick = newRepair;

function clearCurrent() {
  const car = state.car;
  for (const k of [...PROJECT_FIELDS, "currentId"]) delete state[k];
  state.car = car;
  state.breakdowns = {};
  loadIntake();
}

/* ---------------- diagnosis ---------------- */
function renderDiagnosis() {
  const d = state.diagnosis;
  const el = $("#diagnosis");
  if (!d) return el.classList.add("hidden");
  const probs = d.problems || [];
  sec(el, "diagnosis", "Likely problems", `${probs.length} found`, `
    <div class="summary">${esc(d.summary)}</div>
    ${d.safety_warning ? `<div class="alert" role="alert"><b>⚠ Warning</b><span>${esc(d.safety_warning)}</span></div>` : ""}
    ${probs.map((p, i) => sub(`prob:${p.name}`, `
        <span class="row" style="justify-content:space-between;width:100%">
          <b>${i + 1}. ${esc(p.name)}</b>
          <span class="row"><span class="bar"><div style="width:${Math.min(100, p.likelihood)}%"></div></span><span class="pct">${p.likelihood}%</span></span>
        </span>`, `
        <div>${esc(p.why)}</div>
        <div class="tags">
          <span class="tag">🛠 ${esc(p.difficulty)}</span><span class="tag">⏱ ${esc(p.time)}</span>
          <span class="tag">🔩 Parts ${esc(p.parts_cost)}</span><span class="tag">🏪 Shop ${esc(p.shop_cost)}</span>
        </div>
        ${p.how_to_confirm?.length ? `<div><b>How to confirm</b><ol>${p.how_to_confirm.map((x) => `<li>${esc(x)}</li>`).join("")}</ol></div>` : ""}
        <div class="row">
          <button class="primary" data-videos="${i}">🔧 Fix it${p.part ? `: replace ${esc(p.part)}` : ""}</button>
          ${p.needs_video ? `<button data-check="${i}">🎥 Show me how to check</button>` : ""}
          <button data-ask="${i}">Ask about this</button>
        </div>
        <div id="ask-${i}"></div>`, i === 0)).join("")}
    ${sub("refine", `<b>Narrow it down</b> <span class="muted">${d.questions?.length ? `· ${d.questions.length} questions` : ""}</span>`, `
      ${d.questions?.length ? `<ul>${d.questions.map((q) => `<li>${esc(q)}</li>`).join("")}</ul>` : ""}
      <div class="qa">
        <input id="refineInput" placeholder="Answer a question or add info – e.g. battery tested fine…" />
        <button id="refineBtn">Update</button>
      </div>`, false)}`);

  el.querySelectorAll("[data-videos]").forEach((b) => (b.onclick = () => {
    const p = probs[b.dataset.videos];
    state.part = p.part || p.name; // continue as a replace-a-part job
    getVideos(p, b);
  }));
  el.querySelectorAll("[data-check]").forEach((b) => (b.onclick = () => {
    const p = probs[b.dataset.check];
    getVideos({ ...p, name: `How to check: ${p.name}` }, b, "check");
  }));
  el.querySelectorAll("[data-ask]").forEach((b) => (b.onclick = () => askBox($("#ask-" + b.dataset.ask), probs[b.dataset.ask].name)));
  $("#refineBtn").onclick = (e) => {
    const info = $("#refineInput").value.trim();
    if (!info) return;
    const prev = JSON.stringify(state.diagnosis);
    busy(e.currentTarget, "Re-ranking…", async () => {
      const history = [...state.history, { role: "assistant", content: prev }, { role: "user", content: info }];
      state.diagnosis = await api("/api/diagnose", { car: state.car, symptoms: state.symptoms, history });
      state.history = history;
      save();
      renderDiagnosis();
    }, { task: "🩺 Re-ranking problems" });
  };
}

function askBox(container, problem, context = "") {
  if (container.dataset.open) return container.querySelector("input").focus();
  container.dataset.open = 1;
  container.innerHTML = `<div class="qa"><input placeholder="Ask anything – torque specs, part numbers, which side is the bolt on…" /><button>Ask</button></div><div class="answers"></div>`;
  const input = container.querySelector("input");
  const btn = container.querySelector("button");
  const go = () => {
    const q = input.value.trim();
    if (!q) return;
    busy(btn, "…", async () => {
      const { answer } = await api("/api/ask", { car: state.car, problem, question: q, context });
      container.querySelector(".answers").insertAdjacentHTML("afterbegin", `<div class="answer"><b>Q: ${esc(q)}</b><br>${md(answer)}</div>`);
      input.value = "";
    }, { task: `💬 Answering: ${q.slice(0, 60)}` });
  };
  btn.onclick = go;
  input.onkeydown = (e) => e.key === "Enter" && go();
  input.focus();
}

/* ---------------- videos (one list per problem – older lists are kept) ---------------- */
const videoSetFor = (name) => (state.videoSets || []).find((x) => x.problem === name);

// Your ⭐ ratings and ♥ favorites from this job and every saved job, so the search ranks videos
// you already liked higher (and ones you rated low, lower). {videoId: {r: avg stars, fav: true}}
function videoPrefs() {
  const acc = {};
  const add = (snap) => {
    if (!snap) return;
    for (const [vid, r] of Object.entries(snap.rate || {})) {
      const xs = [r?.video, r?.shots].filter(Boolean);
      if (xs.length) ((acc[vid] ||= { n: [] }).n).push(xs.reduce((a, b) => a + b, 0) / xs.length);
    }
    if (snap.fav) (acc[snap.fav] ||= { n: [] }).fav = true;
  };
  add(state); (state.library || []).forEach((p) => p.id !== state.currentId && add(p.snapshot));
  return Object.fromEntries(Object.entries(acc).slice(0, 200).map(([vid, x]) =>
    [vid, { ...(x.n.length ? { r: Math.round(x.n.reduce((a, b) => a + b, 0) / x.n.length * 10) / 10 } : {}), ...(x.fav ? { fav: true } : {}) }]));
}

// Every video id this job already lists or you removed (✕): never suggested again.
const knownVids = () => [...new Set([...(state.skipVids || []), ...(state.videoSets || []).flatMap((x) => x.videos.map((v) => v.id))])];

async function getVideos(problem, btn, mode = "fix") {
  await busy(btn, "Running several YouTube searches & ranking…", async () => {
    // kind (fix/check) is separate from mode, which Settings uses for the AI tier.
    const data = await api("/api/videos", { car: state.car, problem, kind: mode, prefs: videoPrefs(), exclude: state.skipVids || [] });
    if (mode === "fix") state.problem = problem;
    state.videoSets = (state.videoSets || []).filter((x) => x.problem !== problem.name);
    state.videoSets.unshift({ problem: problem.name, kind: mode, hint: problem.search_hint || "", videos: data.videos, searched: data.searched || [], at: Date.now() });
    secOpen["vids:" + problem.name] = true; // newest list opens
    secOpen.videos = true;
    save();
    if (data.note) toast(data.note, 6000);
    renderAll();
    $("#videos").scrollIntoView({ behavior: "smooth" });
  }, { timer: true, task: `🎥 Finding videos: ${problem.name}` });
}

// ➕ Find more: new searches (not the ones already run), skipping every video this job has or removed;
// the new picks go at the end of the list, marked "new".
async function moreVideos(si, btn) {
  const set = state.videoSets[si];
  const problem = (state.diagnosis?.problems || []).find((p) => p.name === set.problem) || { name: set.problem, search_hint: set.hint || "" };
  await busy(btn, "Searching for more…", async () => {
    const data = await api("/api/videos", { car: state.car, problem, kind: "more", testing: set.kind === "check" || /^How to check:/.test(set.problem), prefs: videoPrefs(), exclude: knownVids(),
      have: set.videos.map((v) => ({ id: v.id, title: v.title })), searched: set.searched || [] });
    const add = (data.videos || []).filter((v) => !set.videos.some((x) => x.id === v.id)).map((v) => ({ ...v, added: Date.now() }));
    set.videos.push(...add);
    set.searched = [...(set.searched || []), ...(data.searched || [])];
    save();
    renderVideos();
    toast(add.length ? `➕ Added ${add.length} more video${add.length === 1 ? "" : "s"}` : data.note || "No new videos this time", 5000);
  }, { timer: true, task: `🎥 More videos: ${set.problem}` });
}

// ✕ on a video: off this list, and this job won't suggest it again. Its steps (if opened) stay in their own tab.
function dropVideo(si, i) {
  const set = state.videoSets[si], v = set?.videos[i];
  if (!v || !confirm(`Remove “${v.title}” from this list? It won't be suggested again for this job.`)) return;
  set.videos.splice(i, 1);
  state.skipVids = [...new Set([...(state.skipVids || []), v.id])].slice(-400);
  save();
  renderVideos();
  toast("Video removed");
}

// The button on each video. One tap: the AI reads the video's steps. On a computer a second tap
// takes the screenshots (the browser needs a fresh tap to share the tab). Says what's next, and
// "Retry" when the last try failed.
function videoBtn(v, si, i) {
  const b = state.breakdowns?.[v.id];
  const at = `data-break="${si}:${i}"`;
  if (!b) return breakFail[v.id]
    ? `<button class="primary" ${at} title="${esc(breakFail[v.id])}">↻ Retry: fetch screenshots</button>`
    : `<button class="primary" ${at}>📸 Fetch screenshots</button>`;
  const steps = b.data.steps || [];
  const got = steps.filter((_, k) => photos[shotKey(v.id, k)]).length;
  if (!SHARE && steps.length && got < steps.length && !steps.every((s, k) => photos[shotKey(v.id, k)] || s.miss))
    return `<button class="primary" ${at} data-shots>${capFail[v.id] ? "↻ Retry screenshots" : got ? `📸 Fetch ${steps.length - got} more screenshots` : "📸 Take the screenshots"}</button><button ${at}>📋 Steps</button>`;
  return `<button ${at}>📋 Open steps ✔${got ? ` · ${got} 📸` : ""}</button>${steps.length && !SHARE ? `<button ${at} data-shots>↻ Re-fetch screenshots</button>` : ""}`;
}

function renderVideos() {
  const el = $("#videos");
  const sets = state.videoSets || [];
  if (!sets.length) return el.classList.add("hidden");
  const total = sets.reduce((n, x) => n + x.videos.length, 0);
  sec(el, "videos", "Repair videos", `${total} videos · ${sets.length} list${sets.length === 1 ? "" : "s"}`,
    sets.map((set, si) => sub(`vids:${set.problem}`, `<b>${esc(set.problem)}</b> <span class="muted">· ${set.videos.length} videos, watch in order</span>`, `
      ${!set.videos.length ? `<p>No videos found. Try again or tweak the car details.</p>` : ""}
      ${set.searched?.length ? `<details class="searched"><summary class="muted">🔎 Ranked across ${set.searched.length} searches</summary><div class="muted">${set.searched.map(esc).join(" · ")}</div></details>` : ""}
      ${set.videos.map((v, i) => `
        <div class="video">
          <a href="https://www.youtube.com/watch?v=${v.id}" target="_blank" rel="noopener"><img loading="lazy" src="https://i.ytimg.com/vi/${v.id}/mqdefault.jpg" alt="" /></a>
          <div>
            <div class="stage"><span class="num">${i + 1}</span>${esc(v.stage)}</div>
            <h3>${esc(v.title)}</h3>
            <div class="muted">${esc(v.channel)} · ${esc(v.length)} · ${esc(v.views)}${rateBadge(v.id) ? ` · <b class="rated">${rateBadge(v.id)}</b>` : ""}</div>
            ${v.added ? `<span class="new-vid">➕ new</span> ` : ""}${v.of ? `<div class="found" title="How many of the different searches turned this video up. More = more likely the right one.">🔎 Found in ${v.found} of ${v.of} searches</div>` : ""}
            <div class="muted why">${esc(v.why)}</div>
            <div class="row" style="margin-top:var(--space-2)">
              ${videoBtn(v, si, i)}
              <a href="https://www.youtube.com/watch?v=${v.id}" target="_blank" rel="noopener">YouTube ↗</a>
              ${SHARE ? "" : `<button class="quiet drop-vid" data-dropvid="${si}:${i}" aria-label="Remove this video">✕ Remove</button>`}
            </div>
          </div>
        </div>`).join("")}
      <div class="row">${SHARE ? "" : `<button data-morevids="${si}">➕ Find more videos</button>`}<button class="quiet" data-delset="${si}">Remove this list</button></div>`, si === 0)).join(""));
  el.querySelectorAll("[data-break]").forEach((b) => (b.onclick = () => {
    const [si, i] = b.dataset.break.split(":").map(Number);
    const v = sets[si].videos[i];
    if (b.dataset.shots !== undefined) return reshoot(v.id, null, b); // steps are ready: take the screenshots
    state.problem = (state.diagnosis?.problems || []).find((p) => p.name === sets[si].problem) || { name: sets[si].problem };
    getBreakdown(v, b);
  }));
  el.querySelectorAll("[data-morevids]").forEach((b) => (b.onclick = () => moreVideos(+b.dataset.morevids, b)));
  el.querySelectorAll("[data-dropvid]").forEach((b) => (b.onclick = () => { const [si, i] = b.dataset.dropvid.split(":").map(Number); dropVideo(si, i); }));
  el.querySelectorAll("[data-delset]").forEach((b) => (b.onclick = () => {
    if (!confirm("Remove this video list? (Videos you opened steps for stay.)")) return;
    sets.splice(+b.dataset.delset, 1);
    save();
    renderVideos();
    renderDiagnosis();
  }));
}

/* ---------------- parts + prices ----------------
   state.parts: [{id, name, qty, low, high, note, search, paid, where}]   (low/high = AI estimate, USD)
   state.partsSeen: raw part names already priced or removed, so they don't come back.
   No free API has live prices for RockAuto/AutoZone/etc., so each part gets an AI price range
   plus search links that open the real stores for this car. "I paid" is what the user enters. */
const money = (n) => {
  const cents = Number(n) % 1 !== 0;
  return "$" + Number(n).toLocaleString(undefined, { minimumFractionDigits: cents ? 2 : 0, maximumFractionDigits: cents ? 2 : 0 });
};
const range = (x) => (x.low == null ? "—" : x.low === x.high ? money(x.low) : `${money(x.low)}–${money(x.high)}`);
const paidTotal = (parts = []) => (parts || []).reduce((n, x) => n + (Number(x.paid) || 0), 0);
const normPart = (s) => String(s || "").trim().toLowerCase();

// Part names this job mentions that haven't been priced or removed yet.
function pendingParts(s = state) {
  const seen = new Set((s.partsSeen || []).map(normPart));
  const have = new Set((s.parts || []).map((x) => normPart(x.name)));
  const raw = [s.part, s.problem?.part, ...Object.values(s.breakdowns || {}).flatMap((b) => b.data?.parts || [])];
  const out = [];
  for (const r of raw) {
    const k = normPart(r);
    if (k && !seen.has(k) && !have.has(k) && !out.some((x) => normPart(x) === k)) out.push(String(r).trim());
  }
  return out;
}

function storeLinks(part) {
  const c = state.car || {};
  const q = encodeURIComponent([c.year, c.make, c.model, c.engine, part.search || part.name].filter(Boolean).join(" "));
  const slug = (x) => encodeURIComponent(String(x || "").trim().toLowerCase()).replace(/%20/g, "+");
  const rock = c.make && c.year && c.model ? `https://www.rockauto.com/en/catalog/${slug(c.make)},${slug(c.year)},${slug(c.model)}` : "https://www.rockauto.com/";
  return [
    ["🔎 Compare", `https://www.google.com/search?tbm=shop&q=${q}`],
    ["RockAuto", rock],
    ["AutoZone", `https://www.autozone.com/searchresult?searchText=${q}`],
    ["O'Reilly", `https://www.oreillyauto.com/search?q=${q}`],
    ["Advance", `https://shop.advanceautoparts.com/web/SearchResults?searchTerm=${q}`],
    ["Amazon", `https://www.amazon.com/s?k=${q}&i=automotive`],
    ["eBay", `https://www.ebay.com/sch/i.html?_nkw=${q}&_sacat=6030`],
  ].map(([l, u]) => `<a class="store" href="${esc(u)}" target="_blank" rel="noopener">${l}</a>`).join("");
}

function partsTotals() {
  const parts = state.parts || [];
  const priced = parts.filter((x) => x.low != null);
  const low = priced.reduce((n, x) => n + x.low, 0), high = priced.reduce((n, x) => n + x.high, 0);
  const paid = paidTotal(parts), nPaid = parts.filter((x) => x.paid != null).length;
  return {
    meta: [priced.length && `≈ ${range({ low, high })}`, nPaid && `paid ${money(paid)}`].filter(Boolean).join(" · ") || `${parts.length} parts`,
    line: `${priced.length ? `<span>Estimated: <b>${range({ low, high })}</b></span>` : ""}${nPaid ? `<span>You paid: <b>${money(paid)}</b> <span class="muted">(${nPaid} of ${parts.length} parts)</span></span>` : ""}`,
  };
}

async function priceParts(add, btn) {
  await busy(btn, "Pricing…", async () => {
    const { parts } = await api("/api/prices", { car: state.car, job: projectTitle(), have: (state.parts || []).map((x) => x.name), add });
    state.parts ||= [];
    for (const x of parts) if (!state.parts.some((y) => normPart(y.name) === normPart(x.name))) state.parts.push({ id: Math.random().toString(36).slice(2, 9), ...x, paid: null, where: "" });
    state.partsSeen = [...(state.partsSeen || []), ...add];
    save();
    renderParts();
    if (!parts.length) toast("Already on the list");
  }, { task: "💲 Pricing parts" });
}

function renderParts() {
  const el = $("#parts");
  const parts = state.parts || [];
  const pend = pendingParts();
  if (!parts.length && !pend.length && !state.part) return el.classList.add("hidden");
  const t = partsTotals();
  sec(el, "parts2", "🔩 Parts &amp; prices", `<span id="partsMeta">${esc(t.meta)}</span>`, `
    ${pend.length ? `<div class="banner">
      <div><b>${pend.length} part${pend.length === 1 ? "" : "s"} to price</b><br><span class="muted">${pend.map(esc).join(" · ")}</span></div>
      <button class="primary" id="pricePend">💲 Price ${pend.length === 1 ? "it" : "them"}</button></div>` : ""}
    ${parts.length ? `<ul class="parts">${parts.map((x) => `
      <li class="part">
        <div class="part-head">
          <label class="got"><input type="checkbox" data-got="${esc(x.id)}" ${x.got ? "checked" : ""} aria-label="Got ${esc(x.name)}" /> Got it</label>
          <b class="grow">${esc(x.name)}${x.qty > 1 ? ` <span class="muted">×${x.qty}</span>` : ""}</b>
          ${x.low != null ? `<span class="tag" title="AI estimate">≈ ${esc(range(x))}</span>` : ""}
          <button class="quiet" data-rm="${esc(x.id)}" aria-label="Remove ${esc(x.name)}">✕</button>
        </div>
        ${x.note ? `<div class="muted">${esc(x.note)}</div>` : ""}
        <div class="stores">${storeLinks(x)}</div>
        <div class="paid-row">
          <label class="paid">I paid $<input inputmode="decimal" data-paid="${esc(x.id)}" value="${x.paid ?? ""}" placeholder="0.00" aria-label="What you paid for ${esc(x.name)}" /></label>
          <input data-where="${esc(x.id)}" value="${esc(x.where || "")}" placeholder="Where (optional)" aria-label="Where you bought ${esc(x.name)}" />
        </div>
      </li>`).join("")}</ul>` : ""}
    <div class="qa"><input id="addPart" placeholder="Add a part, e.g. coolant, drain plug gasket" aria-label="Add a part" /><button id="addPartBtn">Add</button></div>
    <div class="totals" id="partsTotals">${t.line}</div>
    <label class="chk"><input type="checkbox" id="partsDone" ${state.partsDone ? "checked" : ""} /> I have all the parts <span class="muted">(moves the job to Ready to wrench)</span></label>
    <p class="muted">≈ prices are AI estimates for typical US stores, not live prices. Tap a store to see today's price for your car. 🔎 Compare searches many stores at once.</p>`, false);

  if ($("#pricePend")) $("#pricePend").onclick = (e) => priceParts(pend, e.currentTarget);
  const add = () => {
    const v = $("#addPart").value.trim();
    if (v) priceParts([v], $("#addPartBtn"));
  };
  $("#addPartBtn").onclick = add;
  $("#addPart").onkeydown = (e) => e.key === "Enter" && add();
  const find = (id) => parts.find((x) => x.id === id);
  const refreshTotals = () => {
    const t2 = partsTotals();
    $("#partsMeta").textContent = t2.meta;
    $("#partsTotals").innerHTML = t2.line;
  };
  el.querySelectorAll("[data-paid]").forEach((n) => (n.oninput = () => {
    const v = parseFloat(n.value.replace(/[^\d.]/g, ""));
    const x = find(n.dataset.paid);
    x.paid = Number.isFinite(v) ? v : null;
    if (x.paid != null && !x.got) { x.got = true; const c = el.querySelector(`[data-got="${x.id}"]`); if (c) c.checked = true; }
    save();
    refreshTotals();
  }));
  el.querySelectorAll("[data-got]").forEach((n) => (n.onchange = () => { find(n.dataset.got).got = n.checked; save(); }));
  $("#partsDone").onchange = (e) => { state.partsDone = e.target.checked; save(); };
  el.querySelectorAll("[data-where]").forEach((n) => (n.oninput = () => { find(n.dataset.where).where = n.value; save(); }));
  el.querySelectorAll("[data-rm]").forEach((b) => (b.onclick = () => {
    const x = find(b.dataset.rm);
    if (x.paid != null && !confirm(`Remove ${x.name}? You entered what you paid for it.`)) return;
    state.parts = parts.filter((y) => y !== x);
    state.partsSeen = [...(state.partsSeen || []), x.name];
    save();
    renderParts();
  }));
}

/* ---------------- photo storage (IndexedDB – much bigger than localStorage) ---------------- */
const photos = {}; // in-memory cache: key -> dataURL
const db = new Promise((res, rej) => {
  const r = indexedDB.open("repairPhotos", 1);
  r.onupgradeneeded = () => r.result.createObjectStore("p");
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});
async function idb(mode, fn) {
  const d = await db;
  return new Promise((res, rej) => {
    const tx = d.transaction("p", mode);
    const req = fn(tx.objectStore("p"));
    tx.oncomplete = () => res(req?.result);
    tx.onerror = () => rej(tx.error);
  });
}
async function photoPut(k, v, upload = true) {
  photos[k] = v;
  if (state.gone?.[k] > 0) state.gone[k] = -Date.now(); // brought back (↶ Undo)
  await idb("readwrite", (st) => st.put(v, k));
  if (upload) uploadPhoto(k);
}
// Removes a photo from this device. Only a deliberate removal (a video or a saved ⭐ photo you
// deleted) also removes the cloud copy: another device may hold the only good one.
async function photoDel(k, { cloud = false } = {}) {
  delete photos[k];
  await idb("readwrite", (st) => st.delete(k));
  if (cloud && /^shot:/.test(k)) (state.gone ||= {})[k] = Date.now(); // so other devices drop it too
  if (cloud && SYNC) req("DELETE", "/api/photo?k=" + encodeURIComponent(k)).catch(() => {});
}
// A real photo, not a blank/failed capture (a black frame is ~1-2 KB as text; YouTube's small
// preview frames are ~4-8 KB and count).
const GOOD_SHOT = 2500;
const goodShot = (k) => (photos[k] || "").length > GOOD_SHOT;
// Save a new screenshot, unless the photo already there is clearly better (bigger). keepBetter=false
// for a single-step retake: you asked for that one.
async function shotPut(k, img, keepBetter = true) {
  if (keepBetter && goodShot(k) && photos[k].length > img.length * 1.5) return false;
  await photoPut(k, img);
  return true;
}
async function loadPhotos() {
  const keys = (await idb("readonly", (st) => st.getAllKeys())) || [];
  const vals = (await idb("readonly", (st) => st.getAll())) || [];
  keys.forEach((k, i) => (photos[k] = vals[i]));
}
// A step's photo key. Steps you add or remove would shift the numbers, so once a video's steps are
// edited each step carries pid: its number when the photo was made (or n<id> for a step you added).
const keyOf = (vid, s, i) => `shot:${vid}:${s?.pid ?? i}`;
const shotKey = (vid, i) => keyOf(vid, state.breakdowns?.[vid]?.data?.steps?.[i], i);
// Extra photos of a step (📸 Snap frame adds, never replaces): ids in step.extra, each its own synced photo.
const extraKey = (vid, i, id) => `${shotKey(vid, i)}:x${id}`;
const extraKeys = (vid, s, i) => (s?.extra || []).map((id) => `${keyOf(vid, s, i)}:x${id}`);
const stepKeys = (vid, s, i) => [keyOf(vid, s, i), ...extraKeys(vid, s, i)];
// Every photo of a step remembers where in the video it was taken (main: s.mt, extras: s.xt[id];
// older photos: the step's start). A step's photos always show in video order, earliest first.
// A step time as seconds; also reads "m:ss" / "h:mm:ss" in case a model wrote a clock time.
const secs = (t) => { if (typeof t === "string" && t.includes(":")) return t.split(":").reduce((a, x) => a * 60 + (+x || 0), 0); return Math.max(0, +t || 0); };
const photoT = (s, id = null) => +(id == null ? s?.mt : s?.xt?.[id]) || +s?.t || 0;
function orderedPhotos(vid, s, i) {
  const main = keyOf(vid, s, i);
  return [{ key: main, id: null, t: photoT(s), main: true }, ...(s?.extra || []).map((id) => ({ key: `${main}:x${id}`, id, t: photoT(s, id), main: false }))]
    .filter((x) => photos[x.key] && (!x.main || goodShot(x.key)))
    .map((x, n) => ({ ...x, n }))
    .sort((a, b) => a.t - b.t || a.n - b.n);
}
const stepsKeys = (vid, steps) => (steps || []).flatMap((s, i) => stepKeys(vid, s, i));
// Ask the browser not to clear stored photos when space is short (iPad Safari can otherwise).
try { navigator.storage?.persist?.(); } catch {}

// Best copy wins, both ways: upload photos the cloud is missing (or only has a blank/smaller copy of),
// and download cloud copies that are missing here or clearly better than this device's.
async function syncPhotos() {
  if (!SYNC) return;
  let sizes;
  try { ({ sizes } = await req("GET", "/api/photosizes")); } catch { return; }
  const known = new Set();
  const add = (snap) => Object.entries(snap?.breakdowns || {}).forEach(([vid, b]) => stepsKeys(vid, b?.data?.steps).forEach((k) => known.add(k)));
  add(state); (state.library || []).forEach((p) => add(p.snapshot));
  let up = 0, down = 0;
  for (const k of Object.keys(photos)) {
    const mine = photos[k].length, theirs = sizes[k];
    if (mine > GOOD_SHOT && (theirs == null || (theirs >= 0 && (theirs <= GOOD_SHOT || mine > theirs * 1.5)))) { await uploadPhoto(k); up++; }
  }
  await Promise.all([...known].filter((k) => sizes[k] > GOOD_SHOT && (!goodShot(k) || sizes[k] > photos[k].length * 1.5)).map(async (k) => {
    try { const { data } = await req("GET", "/api/photo?k=" + encodeURIComponent(k)); await photoPut(k, data, false); down++; } catch {}
  }));
  if (down) renderAll();
  if (up || down) console.log(`photos: ${up} uploaded, ${down} downloaded`);
}


/* ---------------- ↶ Undo (photos: snap, retake, re-fetch, remove, ⭐ save) ----------------
   Before a change we keep a copy of the steps it touches and their photos; Undo puts them back
   (here and in the cloud). Last 20 changes, until the page is reloaded. Ctrl/⌘+Z works too. */
const undoStack = [];
function undoMark(label, vid, idxs = [], { whole = false } = {}) {
  const b = state.breakdowns?.[vid]?.data;
  if (!b) return;
  if (whole) idxs = (b.steps || []).map((_, i) => i);
  const steps = idxs.filter((i) => b.steps?.[i]).map((i) => ({ i, s: JSON.parse(JSON.stringify(b.steps[i])) }));
  const keys = {};
  steps.forEach(({ i, s }) => stepKeys(vid, s, i).forEach((k) => (keys[k] = photos[k] ?? null)));
  undoStack.push({ label, vid, steps, keys, saved: (state.saved || []).map((x) => x.id),
    whole: whole ? { steps: JSON.parse(JSON.stringify(b.steps || [])), jobSteps: JSON.parse(JSON.stringify(state.jobSteps ?? null)), fr: JSON.parse(JSON.stringify(state.bench?.fr ?? null)) } : null });
  if (undoStack.length > 20) undoStack.shift();
  updateUndoBtn();
}
function updateUndoBtn() {
  const btn = $("#undoBtn");
  if (!btn) return;
  const u = undoStack[undoStack.length - 1];
  btn.classList.toggle("hidden", !u);
  btn.title = u ? `Undo: ${u.label}` : "Nothing to undo";
}
async function undo() {
  const u = undoStack.pop();
  updateUndoBtn();
  if (!u) return toast("Nothing to undo");
  const b = state.breakdowns?.[u.vid]?.data;
  if (b && u.whole) {
    for (const k of stepsKeys(u.vid, b.steps)) if (!(k in u.keys)) await photoDel(k, { cloud: true });
    b.steps = u.whole.steps;
    state.jobSteps = u.whole.jobSteps;
    if (state.bench) state.bench.fr = u.whole.fr || {};
    snapStep = null;
  } else if (b) for (const { i, s } of u.steps) {
    // photos added since (e.g. a snapped extra) go; the old ones come back
    for (const k of stepKeys(u.vid, b.steps[i], i)) if (!(k in u.keys)) await photoDel(k, { cloud: true });
    b.steps[i] = s;
  }
  for (const [k, v] of Object.entries(u.keys)) {
    if (v == null) { if (photos[k]) await photoDel(k, { cloud: true }); }
    else if (photos[k] !== v) await photoPut(k, v);
  }
  const keep = new Set(u.saved);
  for (const x of (state.saved || []).filter((x) => !keep.has(x.id))) await photoDel("saved:" + x.id, { cloud: true });
  state.saved = (state.saved || []).filter((x) => keep.has(x.id));
  save();
  renderAll();
  toast(`↶ Undone: ${u.label}`);
}
document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "z" && !/INPUT|TEXTAREA|SELECT/.test(e.target.tagName) && !e.target.isContentEditable) {
    e.preventDefault(); undo();
  }
});

/* ---------------- your ratings ★ and favorite ♥ ----------------
   state.rate = {videoId: {video: 1-5, shots: 1-5}}   (0 or missing = not rated). Saved with the job.
   state.fav  = the video you prefer using: the Workbench opens on it, and it leads "Same step, other videos".
   Ratings order the rest (unrated sits between 2 and 3 stars). */
const rateOf = (vid) => state.rate?.[vid] || {};
const isFav = (vid) => !!vid && state.fav === vid;
function rateScore(vid) {
  const r = rateOf(vid);
  const xs = [r.video, r.shots].filter(Boolean);
  return (isFav(vid) ? 10 : 0) + (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 2.5);
}
const byRating = (ids) => ids.map((id, k) => [id, k]).sort((a, b) => rateScore(b[0]) - rateScore(a[0]) || a[1] - b[1]).map((x) => x[0]);
// Short label, e.g. "♥ 🎬★4 📸★3", or "" when nothing is set.
function rateBadge(vid) {
  const r = rateOf(vid);
  return [isFav(vid) ? "♥" : "", r.video ? `🎬★${r.video}` : "", r.shots ? `📸★${r.shots}` : ""].filter(Boolean).join(" ");
}
function starsHtml(vid, kind, label) {
  const n = rateOf(vid)[kind] || 0;
  return `<div class="rate" role="group" aria-label="${label}: ${n ? `${n} of 5 stars` : "not rated"}"><span class="rate-l">${label}</span><span class="stars">${[1, 2, 3, 4, 5].map((k) =>
    `<button class="star${k <= n ? " on" : ""}" data-rate="${vid}:${kind}:${k}" aria-label="${k} star${k > 1 ? "s" : ""}" aria-pressed="${k === n}">${k <= n ? "★" : "☆"}</button>`).join("")}</span></div>`;
}
function rateHtml(vid) {
  if (SHARE) return rateBadge(vid) ? `<div class="muted">${rateBadge(vid)}</div>` : "";
  return `<div class="rates" data-rates="${vid}">${starsHtml(vid, "video", "🎬 Video")}${starsHtml(vid, "shots", "📸 Screenshots")}
    <button class="fav${isFav(vid) ? " on" : ""}" data-fav="${vid}" aria-pressed="${isFav(vid)}">${isFav(vid) ? "♥ Your favorite" : "♡ Make favorite"}</button></div>`;
}
// Wire every rating row under root. Rows redraw in place (the video player keeps playing); then after().
function wireRate(root, after = () => {}) {
  root.querySelectorAll("[data-rates]").forEach((row) => {
    row.onclick = (e) => {
      const b = e.target.closest("[data-rate],[data-fav]");
      if (!b) return;
      e.stopPropagation();
      if (b.dataset.rate) { const [vid, kind, k] = b.dataset.rate.split(":"); setRate(vid, kind, +k); }
      else toggleFav(b.dataset.fav);
      root.querySelectorAll("[data-rates]").forEach((r) => { r.outerHTML = rateHtml(r.dataset.rates); });
      wireRate(root, after);
      after();
    };
  });
}
function setRate(vid, kind, k) {
  const r = ((state.rate ||= {})[vid] ||= {});
  r[kind] = r[kind] === k ? 0 : k; // tap the same star again to clear it
  save();
}
function toggleFav(vid) {
  state.fav = isFav(vid) ? null : vid;
  if (state.fav) (state.bench ||= { i: 0, done: [] }).vid = vid; // the Workbench switches to it now
  save();
  toast(state.fav ? "♥ Favorite – the player opens on this video" : "Favorite cleared");
}

/* ---------------- breakdown (one tab per video) ---------------- */
const breakFail = {}; // video id -> why reading its steps failed (button turns into Retry)
const capFail = {}; // video id -> why its screenshots failed
// Blurry photos: YouTube's preview frames (what 📸 Fetch gets without a computer) are only 160-320 px wide,
// its thumbnails 480 px, so they look soft when shown big. 🖥 Sharper / 🎯 Pick myself record the real
// player (about 1000-1920 px). Anything under LOWRES px wide is flagged so it can be re-taken sharp.
const LOWRES = 640;
const photoW = {}; // photo key -> [data length, pixel width]
async function widthOf(k) {
  const d = photos[k];
  if (!d) return 0;
  if (photoW[k]?.[0] === d.length) return photoW[k][1];
  const w = await loadImg(d).then((im) => im.naturalWidth).catch(() => 0);
  photoW[k] = [d.length, w];
  return w;
}
// Steps of a video whose main photo is a small preview frame.
async function lowResSteps(vid) {
  const steps = state.breakdowns?.[vid]?.data?.steps || [];
  const ws = await Promise.all(steps.map((s, i) => (goodShot(keyOf(vid, s, i)) ? widthOf(keyOf(vid, s, i)) : 0)));
  return ws.map((w, i) => (w && w < LOWRES ? i : -1)).filter((i) => i >= 0);
}
// Every saved step photo shows a "low-res" tag when it's that small (works for old photos too).
document.addEventListener("load", (e) => {
  const im = e.target;
  if (im?.tagName !== "IMG" || !im.src.startsWith("data:") || !im.closest(".shot, .ss-item")) return;
  const tag = im.parentElement.querySelector(":scope > .lowres");
  if (im.naturalWidth && im.naturalWidth < LOWRES) { if (!tag) im.insertAdjacentHTML("afterend", `<span class="lowres" title="A small YouTube preview frame (${im.naturalWidth} px wide), so it looks blurry. 🖥 Sharper on a computer re-takes it full size.">low-res</span>`); }
  else tag?.remove();
}, true);
let capturing = false; // screenshots running (the player is full screen)
const canCapture = () => !!navigator.mediaDevices?.getDisplayMedia && !/Mobi|Android|iPhone|iPad/i.test(navigator.userAgent);
const active = () => state.breakdowns?.[state.active];

async function getBreakdown(video, btn) {
  if (state.breakdowns?.[video.id]) { // already done – just open it, no extra cost
    state.active = video.id; save(); renderBreakdown();
    return $("#breakdown").scrollIntoView({ behavior: "smooth" });
  }
  const problem = state.problem;
  await busy(btn, "AI is reading the video…", async () => {
    let data;
    try {
      data = await api("/api/breakdown", { videoId: video.id, car: state.car, problem, length: video.length }, { timeout: 240000 });
    } catch (e) {
      breakFail[video.id] = e.message;
      throw e;
    } finally { setTimeout(renderVideos); } // the button says "Retry" or what's next
    delete breakFail[video.id];
    state.breakdowns[video.id] = { video, data, problem: problem?.name };
    state.active = video.id;
    save();
    secOpen.breakdown = true;
    renderVideos();
    renderParts();
    renderBreakdown();
    ($(".banner") || $("#breakdown")).scrollIntoView({ behavior: "smooth", block: "center" });
    setTimeout(() => cloudShots(video.id)); // straight on to the screenshots: nothing to tap
    if (/failed|estimates/i.test(data.source || "")) toast("The AI couldn't watch this video, so steps and times are estimates from its description.", 8000);
    else if (data.cut || data.raw?.dropped) toast(`⚠️ ${stepListWarn(data)}`, 10000);
  }, { timer: true, task: `🤖 Reading steps: ${video.title}`, retry: () => { state.problem = problem; getBreakdown(video, null); } });
}

// The AI's answer was cut off, or it put steps past the end of the video: the last steps may be missing.
function stepListWarn(b) {
  if (!b) return "";
  const late = b.raw?.dropped || 0;
  if (b.cut) return "This video's step list may be incomplete: the AI's answer was cut off. Remove the tab and read it again, or add the missing steps.";
  if (late) return `The AI put ${late} step${late === 1 ? "" : "s"} after the end of the video, so ${late === 1 ? "it was" : "they were"} left out. The last steps may be missing.`;
  return "";
}

let player, playerReady = false, playerVid = null;
function renderBreakdown() {
  if (capturing) return; // the player is busy full screen; it redraws when the screenshots finish
  const el = $("#breakdown");
  const ids = Object.keys(state.breakdowns || {});
  if (!ids.length) return el.classList.add("hidden");
  if (!active()) state.active = ids[ids.length - 1];
  const { video: v, data: b } = active();
  const cap = canCapture();
  const list = (title, arr) => (arr?.length ? `<div><b>${title}</b><ul>${arr.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>` : "");
  const extras = (b.tools?.length || 0) + (b.parts?.length || 0) + (b.specs?.length || 0);
  const nPhotos = (b.steps || []).filter((_, i) => photos[shotKey(v.id, i)]).length;
  const missing = (b.steps || []).map((_, i) => i).filter((i) => !photos[shotKey(v.id, i)]);
  const failNote = capFail[v.id] ? `<br><span class="gotcha">⚠️ Last try failed: ${esc(capFail[v.id])}</span>` : "";

  sec(el, "breakdown", "Step-by-step", `${ids.length} video${ids.length === 1 ? "" : "s"}`, `
    <div class="tabs">${ids.map((id) => {
      const x = state.breakdowns[id].video;
      return `<div class="tab ${id === state.active ? "on" : ""}" data-tab="${id}"><img src="https://i.ytimg.com/vi/${id}/default.jpg" alt=""><span>${isFav(id) ? `<i class="tab-fav">♥ </i>` : ""}${esc(x.title)}</span><b data-close-tab="${id}" title="Remove">✕</b></div>`;
    }).join("")}</div>
    <div><h3>${esc(v.title)}</h3><div class="muted">${esc(b.overview)} (${esc(b.source)}${b.captions?.lines ? ` · 📝 ${b.captions.lines} caption lines` : ""})</div>${stepListWarn(b) ? `<div class="gotcha">⚠️ ${esc(stepListWarn(b))}</div>` : ""}</div>
    ${rateHtml(v.id)}
    <div class="banner">
        <div><b>📸 ${!nPhotos ? "This video has no screenshots yet" : missing.length ? `${missing.length} of ${(b.steps || []).length} steps have no screenshot` : `All ${nPhotos} steps have a screenshot`}</b><br><span class="muted">${nPhotos
          ? "Bad or missing ones? Fetch them again here, or tap <b>↻ Retake</b> on one step below."
          : "Pulls a frame for each step from YouTube and lets the AI pick the clearest one. Works on any device."}${cap ? " <b>🖥 Sharper</b> records this tab instead: bigger photos, takes a few minutes. <b>🎯 Pick photos myself</b>: the video plays with the step's name on top; press S (or click) for as many photos as you like, then D for the next step." : ""}</span>${failNote}<span id="lowNote" class="muted"></span>
          ${SHARE ? "" : `<div class="pick-model"><span>AI that picks the photos</span><div id="photoMode" data-modes="photo"></div></div>`}</div>
        <div class="row">
          ${missing.length && nPhotos ? `<button class="primary" id="cloudMissing">↻ Fetch the ${missing.length} missing</button>` : ""}
          <button class="${missing.length && nPhotos ? "" : "primary"}" id="cloudAll">${capFail[v.id] && !nPhotos ? "↻ Retry screenshots" : nPhotos ? "↻ Re-fetch all screenshots" : "📸 Fetch screenshots"}</button>
          ${cap && !SHARE ? `<button class="primary hidden" id="sharpenLow" title="Re-takes only the blurry ones from the real player: pick this tab in the share popup"></button>` : ""}
          ${cap ? `<button class="quiet" id="captureAll" title="Records this tab: pick it in the share popup">🖥 Sharper${THOROUGH_ON && state.thorough ? " 🔍 thorough" : ""} (this computer)</button><button class="quiet" id="captureManual" title="The video plays full screen; you press Space or click to take each photo">🎯 Pick photos myself</button>` : ""}
          ${nPhotos && !SHARE ? `<button class="quiet" id="delAllPhotos" title="Delete every photo of this video's steps">🗑 Delete all photos</button>` : ""}
        </div>
      </div>
    <div class="player-wrap"><div class="player"><div id="yt"></div></div>
      <div class="muted" style="text-align:right;margin-top:var(--space-1)">Video not loading? <a href="https://www.youtube.com/watch?v=${v.id}" target="_blank" rel="noopener">Open on YouTube ↗</a></div></div>
    <div id="nowStep" class="now-step" aria-live="polite"></div>
    <div class="row">
      ${cap ? `<button id="snapNow" title="Adds the frame to the step you're on">📸 Snap frame</button><button id="snapNew" title="Starts a new step at this moment, with this frame">➕📸 Snap as new step</button>` : ""}
      ${SHARE ? "" : `<button id="addStepHere" title="Add a step at the video's current time">➕ Add step</button>`}
      <button id="askVideo">Ask about this video</button>
    </div>
    <div id="askVideoBox"></div>
    ${extras ? sub("extras", `<b>🧰 Tools, parts &amp; specs</b> <span class="muted">· ${extras}</span>`, `<div class="cols">${list("🧰 Tools", b.tools)}${list("🔩 Parts", b.parts)}${list("📏 Specs", b.specs)}</div>`, false) : ""}
    ${sub("steps", `<b>Steps</b> <span class="muted">· ${(b.steps || []).length} steps, ${nPhotos} photos</span>`, `<div>
    ${(b.steps || []).map((s, i) => `
      <div class="step" id="step-${i}">
        <div class="shot" data-i="${i}">${stepShot(v.id, s, i)}</div>
        <div class="step-text">
          ${!SHARE && (stepEditing === `${v.id}:${s.pid ?? i}` || !s.title) ? stepEditHtml(s, i) : `
          <div><span class="ts" data-seek="${s.t}" data-si="${i}">▶ ${fmtTime(s.t)}</span> &nbsp;<b>${i + 1}. ${esc(s.title)}</b>${s.custom ? ` <span class="muted">(yours)</span>` : ""}</div>
          <div>${esc(s.detail)}</div>`}
          ${s.look_at ? `<div class="look">👀 ${esc(s.look_at)}</div>` : ""}
          ${s.warning ? `<div class="gotcha">⚠️ ${esc(s.warning)}</div>` : ""}
          <div class="row" style="margin-top:var(--space-2)">
            <button data-seek="${s.t}" data-si="${i}">▶ Play from here</button>
            ${cap ? `<button data-snap="${i}" title="Add the frame showing in the player to this step">📸 Snap to this step</button>` : ""}
            <button data-save="${i}">⭐ Save</button>
            ${SHARE ? "" : `<button data-retake="${i}" title="Get this step's screenshot again">↻ Retake</button>`}
            ${!SHARE && orderedPhotos(v.id, s, i).length > 1 ? `<button class="quiet" data-split="${i}" title="One step per photo, in video order (the AI names them)">✂ Split into steps</button>` : ""}
            ${cap && !SHARE ? `<button data-redo="${i}" title="Play this step and pick its photo yourself (replaces the main photo)">🎯 Redo myself</button>` : ""}
            ${photos[shotKey(v.id, i)] ? `<button data-dl="${i}">⬇ Download</button>` : ""}
            ${SHARE ? "" : `<button class="quiet" data-edit="${i}">✏️ Edit</button><button class="quiet" data-addafter="${i}">➕ Step after</button><button class="quiet" data-rmstep="${i}">🗑 Remove step</button>`}
          </div>
        </div>
      </div>`).join("")}</div>`, true)}`);

  el.querySelectorAll("[data-tab]").forEach((n) => (n.onclick = (e) => {
    if (e.target.dataset.closeTab) return;
    state.active = n.dataset.tab; save(); renderBreakdown();
  }));
  el.querySelectorAll("[data-close-tab]").forEach((n) => (n.onclick = () => removeVideo(n.dataset.closeTab)));
  wireRate(el, refreshJobRates);
  el.querySelectorAll("[data-seek]").forEach((n) => (n.onclick = () => {
    seek(+n.dataset.seek);
    if (n.dataset.si != null) snapStep = { vid: v.id, i: +n.dataset.si };
  }));
  el.querySelectorAll("[data-snap]").forEach((n) => (n.onclick = () => snapNow(+n.dataset.snap)));
  el.querySelectorAll(".shot").forEach((n) => (n.onclick = (e) => {
    const x = e.target.closest("[data-del]");
    if (x) { e.stopPropagation(); return quickDelete(v.id, +n.dataset.i, x.dataset.del || null); }
    openStep(+n.dataset.i, e.target.dataset?.pk);
  }));
  el.querySelectorAll("[data-save]").forEach((n) => (n.onclick = () => saveStep(v.id, +n.dataset.save)));
  el.querySelectorAll("[data-dl]").forEach((n) => (n.onclick = () => download(photos[shotKey(v.id, +n.dataset.dl)], `${v.title} - step ${+n.dataset.dl + 1}`)));
  $("#askVideo").onclick = () => askBox($("#askVideoBox"), active().problem, `Watching video "${v.title}". Steps: ${(b.steps || []).map((s) => s.title).join("; ")}`);
  if ($("#captureAll")) $("#captureAll").onclick = (e) => captureVideo(v.id, { btn: e.currentTarget });
  if ($("#captureManual")) $("#captureManual").onclick = () => manualCapture(v.id);
  if (!SHARE) lowResSteps(v.id).then((low) => {
    if (state.active !== v.id || !low.length) return;
    const n = low.length, btn = $("#sharpenLow"), note = $("#lowNote");
    if (note) note.innerHTML = `<br>🔍 ${n} photo${n === 1 ? " is a" : "s are"} small YouTube preview frame${n === 1 ? "" : "s"} (marked low-res), so ${n === 1 ? "it looks" : "they look"} blurry. ${cap ? "<b>🖥 Sharpen</b> re-takes just those from the real video." : "Open this job on a computer and tap <b>🖥 Sharpen</b> to re-take them full size; a phone or iPad can only get YouTube's small frames."}`;
    if (btn) { btn.textContent = `🖥 Sharpen ${n} blurry photo${n === 1 ? "" : "s"}`; btn.classList.remove("hidden"); btn.onclick = (e) => captureVideo(v.id, { btn: e.currentTarget, only: low }); }
  });
  el.querySelectorAll("[data-retake]").forEach((n) => (n.onclick = () => reshoot(v.id, [+n.dataset.retake], n)));
  el.querySelectorAll("[data-split]").forEach((n) => (n.onclick = () => splitStep(v.id, +n.dataset.split)));
  el.querySelectorAll("[data-redo]").forEach((n) => (n.onclick = () => manualCapture(v.id, { redo: +n.dataset.redo })));
  if ($("#photoMode")) {
    fillModePickers();
    if (!MODELS && LOGGED_IN) loadModels();
  }
  if ($("#cloudAll")) $("#cloudAll").onclick = (e) => cloudShots(v.id, { btn: e.currentTarget });
  if ($("#cloudMissing")) $("#cloudMissing").onclick = (e) => cloudShots(v.id, { btn: e.currentTarget, only: missing });
  if ($("#snapNow")) $("#snapNow").onclick = () => snapNow();
  if ($("#delAllPhotos")) $("#delAllPhotos").onclick = () => deleteAllPhotos(v.id);
  if ($("#snapNew")) $("#snapNew").onclick = () => snapNow(null, { asNew: true });
  if ($("#addStepHere")) $("#addStepHere").onclick = () => addStep(v.id, null);
  el.querySelectorAll("[data-addafter]").forEach((n) => (n.onclick = () => addStep(v.id, +n.dataset.addafter + 1)));
  el.querySelectorAll("[data-rmstep]").forEach((n) => (n.onclick = () => removeStep(v.id, +n.dataset.rmstep)));
  el.querySelectorAll("[data-edit]").forEach((n) => (n.onclick = () => { const s = b.steps[+n.dataset.edit]; stepEditing = `${v.id}:${s.pid ?? +n.dataset.edit}`; renderBreakdown(); }));
  el.querySelectorAll("[data-stepsave]").forEach((n) => (n.onclick = () => saveStepEdit(v.id, +n.dataset.stepsave)));
  el.querySelectorAll("[data-stepcancel]").forEach((n) => (n.onclick = () => { stepEditing = null; renderBreakdown(); }));
  el.querySelectorAll("[data-stepai]").forEach((n) => (n.onclick = () => fillStepAi(v.id, +n.dataset.stepai, n)));
  makePlayer(v.id);
  // photos made on another device: download them, then just swap the pictures in (keeps the player running)
  fetchMissing(stepsKeys(v.id, b.steps), () => {
    if (state.active !== v.id) return;
    (b.steps || []).forEach((s, i) => { const n = $(`#step-${i} .shot`); if (n) n.innerHTML = stepShot(v.id, s, i); });
  });
}

// Ratings changed (here or in the Workbench): redraw just the stars, tab hearts and video list (the player keeps playing).
function refreshJobRates() {
  const el = $("#breakdown");
  el.querySelectorAll("[data-rates]").forEach((r) => { r.outerHTML = rateHtml(r.dataset.rates); });
  wireRate(el, refreshJobRates);
  el.querySelectorAll("[data-tab]").forEach((n) => {
    const sp = n.querySelector("span");
    sp.querySelector(".tab-fav")?.remove();
    if (isFav(n.dataset.tab)) sp.insertAdjacentHTML("afterbegin", `<i class="tab-fav">♥ </i>`);
  });
  renderVideos();
}

async function removeVideo(id) {
  if (!confirm("Remove this video and its step photos? (Saved ⭐ photos stay.)")) return;
  const n = state.breakdowns[id].data.steps?.length || 0;
  for (const k of stepsKeys(id, state.breakdowns[id].data.steps)) await photoDel(k, { cloud: true });
  delete state.breakdowns[id];
  if (state.rate) delete state.rate[id];
  if (state.fav === id) state.fav = null;
  if (state.active === id) state.active = null;
  save();
  renderVideos();
  renderParts();
  renderBreakdown();
}

// Orange box over the part the step is about (position comes from the video model; approximate).
function boxHtml(box) {
  if (!Array.isArray(box) || box.length !== 4) return "";
  let [y1, x1, y2, x2] = box.map((n) => Math.max(0, Math.min(1000, +n)) / 10);
  const pad = 3;
  y1 = Math.max(0, y1 - pad); x1 = Math.max(0, x1 - pad); y2 = Math.min(100, y2 + pad); x2 = Math.min(100, x2 + pad);
  return `<div class="hl" style="top:${y1}%;left:${x1}%;height:${y2 - y1}%;width:${x2 - x1}%"></div>`;
}

// A step's photo. With extra photos (📸 Snap frame) and no img given: a strip you scroll left/right.
// del: each photo gets a ✕ (top right) that deletes it at once (↶ Undo brings it back).
const stepShot = (vid, s, i) => shotHtml(vid, s, i, undefined, { del: !SHARE });
function shotHtml(vid, s, i, img, { del = false } = {}) {
  const own = img === undefined;
  if (own) img = photos[keyOf(vid, s, i)];
  const x_ = (pk) => del && own ? `<button class="ph-del" data-del="${pk}" aria-label="Delete this photo" title="Delete this photo">✕</button>` : "";
  const main = img ? `<img src="${img}" alt="" />${boxHtml(s.box)}${s.unsure ? `<span class="unsure" title="The AI wasn't sure this shows the part. ↻ Retake tries again.">may be unclear</span>` : ""}${x_("")}` : "";
  const all = own ? orderedPhotos(vid, s, i) : [];
  if (all.length > 1 || (all.length === 1 && !all[0].main)) {
    return `<div class="shot-strip">${all.map((x) => x.main ? `<div class="ss-item">${main}</div>` : `<div class="ss-item"><img src="${photos[x.key]}" alt="" data-pk="${x.key}" />${x_(x.key)}</div>`).join("")}</div><span class="ss-count">📷 ${all.length} · swipe ↔</span>`;
  }
  if (img) return main;
  const desktop = !/Mobi|Android|iPhone|iPad/i.test(navigator.userAgent);
  return `<img src="https://i.ytimg.com/vi/${vid}/hqdefault.jpg" alt="" class="dim" /><span class="play">${s.miss ? "▶ Not clear in a photo – watch " : desktop ? "📸 No photo yet · " : "▶ "}${fmtTime(s.t)}</span>`;
}

// Plays from just before the frame and keeps going (pause/scrub with YouTube's own controls).
// enablejsapi: the embed reports its time, so a 📸 Snap in the pop-out knows where in the video it is.
const clipHtml = (vid, t) =>
  `<iframe src="https://www.youtube.com/embed/${vid}?start=${Math.max(0, Math.floor(t) - 1)}&autoplay=1&rel=0&playsinline=1&enablejsapi=1&origin=${encodeURIComponent(location.origin)}" allow="autoplay; encrypted-media; fullscreen" allowfullscreen onload="this.contentWindow.postMessage(JSON.stringify({event:'listening',id:'clip'}),'*')"></iframe>`;
let clipTime = null; // seconds into the pop-out clip, from the embed's messages
addEventListener("message", (e) => {
  if (!/(^|\.)youtube(-nocookie)?\.com$/.test(new URL(e.origin || "http://x").hostname)) return;
  try { const d = typeof e.data === "string" ? JSON.parse(e.data) : e.data; const ct = d?.info?.currentTime; if (Number.isFinite(ct)) clipTime = ct; } catch {}
});

// Full-screen viewer. item = {vid, s, img, label, note}; actions = extra buttons html; onAction(e) handles them.
function viewer(item, { nav, actions = "", onAction } = {}) {
  const { vid, s, img } = item;
  const box = $("#lightbox");
  box.innerHTML = `
    <div class="lb-inner">
      <div class="lb-media">${img ? `<img src="${img}" alt="" data-clip title="Tap to play from here" />${boxHtml(s.box)}<span class="lb-play" data-clip>▶ Play from here</span>` : clipHtml(vid, s.t)}</div>
      <div class="lb-text"><b>${esc(item.label)}</b> <span class="ts">${fmtTime(s.t)}</span><br>${esc(s.detail || "")}
        ${s.look_at ? `<div class="look">👀 ${esc(s.look_at)}</div>` : ""}
        ${s.warning ? `<div class="gotcha">⚠️ ${esc(s.warning)}</div>` : ""}
        ${item.note ? `<div class="note">📝 ${esc(item.note)}</div>` : ""}
      </div>
      <div class="row">
        ${nav ? `<button data-nav="-1">◀ Prev</button><button data-nav="1">Next ▶</button>` : ""}
        ${img ? `<button data-clip>▶ Play from here</button><button data-show>🖼 Photo</button><button data-dl>⬇ Download</button>` : ""}
        ${actions}
        <button data-close>Close</button>
      </div>
    </div>`;
  box.classList.remove("hidden");
  box.onclick = (e) => {
    const d = e.target.dataset;
    if (e.target === box || d.close !== undefined) { box.classList.add("hidden"); box.innerHTML = ""; }
    else if (d.nav) nav(+d.nav);
    else if (d.clip !== undefined) box.querySelector(".lb-media").innerHTML = clipHtml(vid, s.t);
    else if (d.show !== undefined) box.querySelector(".lb-media").innerHTML = `<img src="${img}" alt="" data-clip />${boxHtml(s.box)}<span class="lb-play" data-clip>▶ Play from here</span>`;
    else if (d.dl !== undefined) download(img, item.label);
    else if (onAction) onAction(e);
  };
}

// pk = one of the step's extra photos (tapped in its strip); else the main one.
function openStep(i, pk) {
  const { video: v, data: b } = active();
  stepViewer(v.id, i, { pk, nav: (d) => { const n = i + d; if (n >= 0 && n < b.steps.length) openStep(n); } });
}
// The pop-out for one photo of a step (job page and Workbench). ⭐ Save, 🗑 Remove, and on a computer
// 📸 Snap: while the clip plays in the pop-out, adds the frame on screen to this step.
function stepViewer(vid, i, { pk = null, label = null, nav = null } = {}) {
  const s = state.breakdowns?.[vid]?.data?.steps?.[i];
  if (!s) return;
  const extra = pk && photos[pk];
  const img = extra || photos[shotKey(vid, i)];
  const can = !SHARE && canCapture();
  const all = orderedPhotos(vid, s, i), pos = all.findIndex((x) => (extra ? x.key === pk : x.main));
  const photoNav = all.length > 1 && pos >= 0 ? `<button data-ph="-1" ${pos ? "" : "disabled"}>◀ Photo</button><span class="muted">${pos + 1} of ${all.length}</span><button data-ph="1" ${pos < all.length - 1 ? "" : "disabled"}>Photo ▶</button>${
    SHARE ? "" : `<button class="quiet" data-mv="-1" ${pos ? "" : "disabled"} title="Move this photo earlier">⇠ Move</button><button class="quiet" data-mv="1" ${pos < all.length - 1 ? "" : "disabled"} title="Move this photo later">Move ⇢</button>`}` : "";
  viewer({ vid, s: extra ? { ...s, box: null } : s, img, label: label || `${i + 1}. ${s.title}` }, {
    nav,
    actions: `${photoNav}${can ? `<button data-lbsnap title="Play the clip here, then snap the frame you want">📸 Snap</button>` : ""}<button data-star>⭐ Save</button>${img && !SHARE ? `<button data-rmx>🗑 Remove this photo</button>` : ""}`,
    onAction: async (e) => {
      const d = e.target.dataset;
      if (d.ph) { const x = all[pos + +d.ph]; if (x) stepViewer(vid, i, { pk: x.main ? null : x.key, label, nav }); return; }
      if (d.mv) { movePhoto(vid, i, all[pos].key, +d.mv); return stepViewer(vid, i, { pk: extra ? pk : null, label, nav }); }
      if (d.star !== undefined) saveStep(vid, i, extra || undefined);
      if (d.rmx !== undefined) {
        // stay in the pop-out on the next photo (or the one before), so you can keep deleting
        const after = all[pos + 1] || all[pos - 1];
        await removePhoto(vid, i, extra ? pk : null, { keepOpen: true });
        const left = orderedPhotos(vid, state.breakdowns[vid].data.steps[i], i);
        const go = after && left.find((x) => x.key === after.key) || left[Math.min(pos, left.length - 1)];
        if (!go) { $("#lightbox").classList.add("hidden"); $("#lightbox").innerHTML = ""; return; }
        return stepViewer(vid, i, { pk: go.main ? null : go.key, label, nav });
      }
      if (d.lbsnap !== undefined) {
        const box = $("#lightbox .lb-media");
        if (!box.querySelector("iframe")) { box.innerHTML = clipHtml(vid, s.t); return toast("Playing here – pause on the frame you want, then 📸 Snap", 5000); }
        await snapNow(i, { vid, el: box });
      }
    },
  });
}
/* ---------------- add / remove / edit steps by hand ----------------
   Steps keep their photos through edits: before the first change every step gets pid = its number
   (its photo key), so inserting or removing a step never moves a photo to the wrong one. The
   Workbench's matched steps and remembered frames are shifted to match. ↶ Undo restores all of it. */
let stepEditing = null; // "vid:pid" of the step being edited
const newPid = () => "n" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
// Where a step starting at t goes: after the last step that starts at or before t (list order).
function stepSlot(steps, t) {
  let at = 0;
  steps.forEach((s, k) => { if ((+s.t || 0) <= t) at = k + 1; });
  return at;
}
// change(steps) edits the list in place and returns, for each old index, its new one (-1 = removed).
function editSteps(vid, label, change) {
  const b = state.breakdowns?.[vid]?.data;
  if (!b) return;
  undoMark(label, vid, [], { whole: true });
  const wasSynced = typeof benchSynced === "function" && benchSynced();
  (b.steps ||= []).forEach((s, k) => { if (s.pid == null) s.pid = String(k); });
  const map = change(b.steps);
  const js = state.jobSteps;
  if (js?.steps) {
    js.steps.forEach((st) => (st.refs = (st.refs || []).flatMap((r) => (r.vid !== vid ? [r] : map[r.s] >= 0 ? [{ ...r, s: map[r.s] }] : []))));
    if (wasSynced) js.sig = benchSig(benchVideos());
  }
  const fr = state.bench?.fr;
  if (fr) for (const [k, f] of Object.entries(fr)) if (k.startsWith(vid + "|")) { if (map[f] >= 0) fr[k] = map[f]; else delete fr[k]; }
  if (state.bench?.last?.[vid] != null && map[state.bench.last[vid]] >= 0) state.bench.last[vid] = map[state.bench.last[vid]];
  snapStep = null;
  save();
}
// Add a step at index at (null = at the player's current time). opts: t, img (its first photo).
async function addStep(vid, at, { t = null, img = null, quiet = false } = {}) {
  const b = state.breakdowns?.[vid]?.data;
  if (!b) return;
  if (t == null) t = vid === state.active && playerReady ? Math.floor(player.getCurrentTime()) : at != null && at > 0 ? (+b.steps[at - 1]?.t || 0) + 1 : 0;
  if (at == null) at = stepSlot(b.steps || [], t);
  const s = { t, title: "", detail: "", custom: true, pid: newPid(), ...(img ? { mt: t } : {}) };
  editSteps(vid, `step ${at + 1} added`, (steps) => {
    const map = steps.map((_, k) => (k >= at ? k + 1 : k));
    steps.splice(at, 0, s);
    return map;
  });
  if (img) await photoPut(keyOf(vid, s, at), img);
  stepEditing = `${vid}:${s.pid}`;
  save();
  renderAll();
  setTimeout(() => { $(`#step-${at} input[name=st-title]`)?.focus({ preventScroll: true }); }, 50);
  if (!quiet) toast(`➕ Step ${at + 1} added at ${fmtTime(t)} – type what it is`, 5000);
}
async function removeStep(vid, i) {
  const b = state.breakdowns?.[vid]?.data, s = b?.steps?.[i];
  if (!s) return;
  if (!confirm(`Remove step ${i + 1}${s.title ? ` "${s.title}"` : ""} and its photos? (↶ Undo brings it back)`)) return;
  const keys = stepKeys(vid, s, i);
  editSteps(vid, `step ${i + 1} removed`, (steps) => {
    const map = steps.map((_, k) => (k === i ? -1 : k > i ? k - 1 : k));
    steps.splice(i, 1);
    return map;
  });
  for (const k of keys) await photoDel(k, { cloud: true });
  renderAll();
  toast(`🗑 Step ${i + 1} removed – ↶ Undo brings it back`);
}
function stepEditHtml(s, i) {
  return `<div class="step-edit">
    <div><span class="ts" data-seek="${s.t}" data-si="${i}">▶ ${fmtTime(s.t)}</span> &nbsp;<b>Step ${i + 1}</b></div>
    <input name="st-title" placeholder="What is this step? e.g. Spray down the brake assembly" value="${esc(s.title || "")}" />
    <textarea name="st-detail" rows="2" placeholder="Details (optional – ✨ can fill these in)">${esc(s.detail || "")}</textarea>
    <label class="muted">Starts at <input name="st-t" inputmode="numeric" value="${fmtTime(s.t)}" style="width:6em" /></label>
    <div class="row">
      <button class="primary" data-stepai="${i}" title="The AI watches the video for this step: when it happens and how">✨ Fill in with AI</button>
      <button data-stepsave="${i}">✔ Save</button>
      ${s.title ? `<button class="quiet" data-stepcancel>Cancel</button>` : ""}
    </div></div>`;
}
const parseTime = (x) => { const p = String(x || "").trim().split(":").map(Number); return p.some(isNaN) ? null : p.reduce((a, n) => a * 60 + n, 0); };
function readStepEdit(i) {
  const box = $(`#step-${i} .step-edit`);
  if (!box) return null;
  return { title: box.querySelector("[name=st-title]").value.trim(), detail: box.querySelector("[name=st-detail]").value.trim(), t: parseTime(box.querySelector("[name=st-t]").value) };
}
function saveStepEdit(vid, i) {
  const s = state.breakdowns?.[vid]?.data?.steps?.[i], e = readStepEdit(i);
  if (!s || !e) return;
  if (!e.title) return toast("Type what the step is first");
  undoMark(`edit of step ${i + 1}`, vid, [i]);
  s.title = e.title; s.detail = e.detail;
  if (e.t != null) s.t = e.t;
  stepEditing = null;
  save();
  renderAll();
}
// ✨ The AI watches the video for the step you typed: when it starts, what to do, what to look at.
// Then, if the step has no photo yet, it fetches one at that moment.
async function fillStepAi(vid, i, btn) {
  const { video: v, data: b } = state.breakdowns[vid];
  const s = b.steps[i], e = readStepEdit(i) || {};
  const title = e.title || s.title;
  if (!title) return toast("Type what the step is first, then ✨");
  await busy(btn, "Watching the video…", async (task) => {
    task.set("AI watching the video for this step");
    const r = await api("/api/stepinfo", {
      videoId: vid, car: state.car, problem: state.problem, title, t: e.t ?? s.t,
      before: b.steps[i - 1]?.title || "", after: b.steps[i + 1]?.title || "",
    }, { timeout: 130000 });
    const cur = b.steps.indexOf(s);
    if (cur < 0) return; // removed meanwhile
    undoMark(`✨ fill of step ${cur + 1}`, vid, [cur]);
    Object.assign(s, { title: r.title || title, detail: r.detail || e.detail || s.detail, look_at: r.look_at || "", warning: r.warning || "" });
    if (r.t != null) s.t = r.t;
    stepEditing = null;
    save();
    renderAll();
    toast(r.t != null ? `✨ Step ${cur + 1}: found at ${fmtTime(r.t)} (${r.source})` : `✨ The video doesn't seem to show "${title}" – check the details`, 7000);
    if (r.t != null && !goodShot(keyOf(vid, s, cur))) cloudShots(vid, { only: [cur] }).catch(() => {});
  }, { task: `✨ Step: ${title}` });
}

// 🗑 Delete all photos of one video's steps. Asked twice (the second time you type DELETE); ↶ Undo restores them.
async function deleteAllPhotos(vid) {
  const { video: v, data: b } = state.breakdowns[vid] || {};
  if (!b) return;
  const keys = stepsKeys(vid, b.steps).filter((k) => photos[k]);
  if (!keys.length) return toast("This video has no photos");
  if (!confirm(`Delete all ${keys.length} photos of "${v.title}"? This removes them from every device.`)) return;
  const typed = prompt(`Really delete all ${keys.length} photos? Type DELETE to confirm.`);
  if ((typed || "").trim().toUpperCase() !== "DELETE") return toast("Nothing deleted");
  undoMark(`delete of all ${keys.length} photos`, vid, [], { whole: true });
  for (const k of keys) await photoDel(k, { cloud: true });
  (b.steps || []).forEach((s) => { delete s.extra; delete s.xt; delete s.mt; delete s.box; delete s.unsure; });
  save();
  renderAll();
  toast(`🗑 Deleted ${keys.length} photos – ↶ Undo brings them back (until you reload)`, 7000);
}
// Move a photo one place left/right among its step's photos (by giving it a time just past its neighbour).
function movePhoto(vid, i, key, d) {
  const s = state.breakdowns?.[vid]?.data?.steps?.[i];
  const all = orderedPhotos(vid, s, i), p = all.findIndex((x) => x.key === key), q = p + d;
  if (!s || p < 0 || q < 0 || q >= all.length) return;
  undoMark(`photo moved in step ${i + 1}`, vid, [i]);
  const set = (x, t) => { if (x.main) s.mt = t; else (s.xt ||= {})[x.id] = t; };
  // give every photo its current place as a time, then swap the two
  all.forEach((x, n) => set(x, +(x.t + n * 0.01).toFixed(2)));
  const tp = photoT(s, all[p].id), tq = photoT(s, all[q].id);
  set(all[p], tq); set(all[q], tp);
  save();
  const sh = $(`#step-${i} .shot`);
  if (sh && state.active === vid) sh.innerHTML = stepShot(vid, s, i);
  if (view === "bench") renderBench();
}

// A one-step ↻ Retake keeps the photo it replaces, as one more photo of the step (🗑 removes it).
async function keepAsExtra(vid, i) {
  const s = state.breakdowns[vid]?.data?.steps?.[i], k = shotKey(vid, i);
  if (!s || !goodShot(k)) return;
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  (s.extra ||= []).push(id);
  (s.xt ||= {})[id] = photoT(s);
  await photoPut(extraKey(vid, i, id), photos[k]);
}
// Remove one photo of a step: an extra one (pk), or the main one (pk = null). A removed main photo
// is replaced by the step's next photo, if it has one.
async function removePhoto(vid, i, pk, { keepOpen = false } = {}) {
  undoMark(`photo removed from step ${i + 1}`, vid, [i]);
  const s = state.breakdowns[vid]?.data?.steps?.[i];
  if (!s) return;
  if (pk) {
    const gone = (s.extra || []).find((id) => extraKey(vid, i, id) === pk);
    s.extra = (s.extra || []).filter((id) => id !== gone);
    if (s.xt) delete s.xt[gone];
    await photoDel(pk, { cloud: true });
  } else {
    delete s.box; delete s.unsure; delete s.mt;
    const next = orderedPhotos(vid, s, i).find((x) => !x.main)?.id;
    if (next) {
      if (s.xt?.[next] != null) { s.mt = s.xt[next]; delete s.xt[next]; }
      await photoPut(shotKey(vid, i), photos[extraKey(vid, i, next)]);
      await photoDel(extraKey(vid, i, next), { cloud: true });
      s.extra = s.extra.filter((id) => id !== next);
    } else await photoDel(shotKey(vid, i), { cloud: true });
  }
  save();
  if (!keepOpen) { $("#lightbox").classList.add("hidden"); $("#lightbox").innerHTML = ""; }
  renderAll();
  toast("🗑 Photo removed – ↶ Undo brings it back");
}

// ✕ on a step photo: delete it right away and keep the strip on the same spot (the next photo slides in).
async function quickDelete(vid, i, pk) {
  const strip = $(`#step-${i} .shot-strip`), at = strip ? Math.round(strip.scrollLeft / (strip.clientWidth || 1)) : 0;
  const top = $(`#step-${i}`)?.getBoundingClientRect().top;
  await removePhoto(vid, i, pk, { keepOpen: true });
  const step = $(`#step-${i}`);
  if (step && top != null) scrollBy(0, step.getBoundingClientRect().top - top); // the step stays put under your finger
  const now = $(`#step-${i} .shot-strip`);
  if (now) now.scrollLeft = Math.min(at, now.children.length - 1) * now.clientWidth;
}

function download(dataUrl, name) {
  if (!dataUrl) return;
  const a = document.createElement("a");
  a.href = dataUrl;
  a.download = name.replace(/[^\w\- .]/g, "") + ".jpg";
  a.click();
}

/* ---------------- saved photos ⭐ ---------------- */
async function saveStep(vid, i, pic) {
  const { video, data } = state.breakdowns[vid];
  const s = data.steps[i];
  const note = prompt(`Save "${s.title}"\nAdd a note (optional), e.g. "this bolt is a pain, use extension":`, "");
  if (note === null) return;
  undoMark(`⭐ save of step ${i + 1}`, vid);
  const id = Date.now().toString(36);
  const img = pic || photos[shotKey(vid, i)];
  if (img) await photoPut("saved:" + id, img); // own copy, so redoing photos doesn't change it
  (state.saved ||= []).unshift({ id, vid, videoTitle: video.title, step: { ...s }, stepNo: i + 1, note, hasImg: !!img, at: Date.now() });
  save();
  renderSaved();
  toast("⭐ Saved – see “Saved photos” at the bottom");
}

function renderSaved() {
  const el = $("#saved");
  const items = state.saved || [];
  if (!items.length) return el.classList.add("hidden");
  sec(el, "saved", "⭐ Saved photos", `${items.length}`, `
    <div class="saved-grid">${items.map((x, k) => `
      <div class="saved-item" data-k="${k}">
        <div class="shot">${shotHtml(x.vid, x.step, 0, x.hasImg ? photos["saved:" + x.id] : null)}</div>
        <div class="muted">${esc(x.videoTitle)}</div>
        <b>${x.stepNo}. ${esc(x.step.title)}</b>
        ${x.note ? `<div class="note">📝 ${esc(x.note)}</div>` : ""}
      </div>`).join("")}</div>`, true);
  el.querySelectorAll(".saved-item").forEach((n) => (n.onclick = () => openSaved(+n.dataset.k)));
  fetchMissing(items.filter((x) => x.hasImg).map((x) => "saved:" + x.id), renderSaved);
}

/* ---------------- current repair bar + library ---------------- */
function renderProject() {
  const el = $("#project");
  if (!state.diagnosis && !state.part) return el.classList.add("hidden");
  const item = state.library?.find((p) => p.id === state.currentId);
  el.className = "card project";
  el.innerHTML = `
    <div class="project-head">
      <div><span class="muted">Current repair</span><h2>${esc(projectTitle())}</h2>
        ${item ? `<button class="quiet" id="jobStatus" aria-label="Change status">${item.status === "fixed" ? "✅" : "🔧"} ${esc(stageName(jobStage(item)))} ▾</button> <span class="muted">· auto-saved to Saved jobs</span>` : ""}
      </div>
      <div class="row">
        ${Object.keys(state.breakdowns || {}).length ? `<button class="primary" id="openBench">▶ Play the steps</button>` : ""}
        ${item?.status === "fixed" ? `<button id="markOpen">Reopen</button>` : `<button id="markFixed">✅ Mark fixed</button>`}
      </div>
    </div>
    <textarea id="notes" rows="2" placeholder="Notes – what you did, parts used, part numbers, cost, what was a pain…">${esc(state.notes || "")}</textarea>`;
  $("#notes").oninput = (e) => { state.notes = e.target.value; save(); };
  if ($("#markFixed")) $("#markFixed").onclick = () => { if (!item) addToLibrary("fixed"); else setStatus(item, "fixed"); };
  if ($("#markOpen")) $("#markOpen").onclick = () => setStatus(item, "in_progress");
  if ($("#openBench")) $("#openBench").onclick = () => go("bench");
  if ($("#jobStatus")) $("#jobStatus").onclick = () => openMoveSheet(item);
  paintJobMenuBtn();
}

// Every repair lives in the Library from its first diagnosis, so nothing can be lost.
function ensureInLibrary() {
  if ((state.diagnosis || state.part) && !state.library?.some((p) => p.id === state.currentId)) addToLibrary("in_progress", true);
}

function addToLibrary(status, quiet = false) {
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  (state.library ||= []).unshift({ id, carId: state.carId, title: projectTitle(), status, created: Date.now(), updated: Date.now(), fixedAt: status === "fixed" ? Date.now() : null, notes: state.notes || "", snapshot: snapshot() });
  state.currentId = id;
  save();
  renderProject();
  renderLibrary();
  if (!quiet) toast(status === "fixed" ? "✅ Marked fixed and saved to Saved jobs" : "📚 Saved to your jobs");
}

function setStatus(item, status) {
  item.status = status;
  item.fixedAt = status === "fixed" ? Date.now() : null;
  save();
  renderProject();
  renderLibrary();
  if (status === "fixed") toast("✅ Nice work! Saved as fixed");
}

const carName = (c = {}) => [c.year, c.make, c.model].filter(Boolean).join(" ");
const fmtDate = (t) => (t ? new Date(t).toLocaleDateString() : "");
// "today", "yesterday", "3 days ago", then a plain date
const ago = (t) => {
  if (!t) return "";
  const d = Math.floor((new Date().setHours(0, 0, 0, 0) - new Date(t).setHours(0, 0, 0, 0)) / 86400000);
  return d <= 0 ? "today" : d === 1 ? "yesterday" : d < 7 ? `${d} days ago` : fmtDate(t);
};

/* Saved jobs: search, filter by status, sort, grouped In progress → Fixed. View choices stay on this device. */
const libView = Object.assign({ q: "", status: "all", sort: "updated" }, JSON.parse(localStorage.getItem("libView") || "{}"));
const saveLibView = () => localStorage.setItem("libView", JSON.stringify({ status: libView.status, sort: libView.sort }));
const libMore = {}; // group -> showing everything
const LIB_PAGE = 5;
const jobKind = (p) => (p.snapshot?.diagnosis ? "🩺 Diagnosed" : "🔧 Replace");
const jobText = (p) => {
  const s = p.snapshot || {};
  return [p.title, p.notes, s.part, s.symptoms, ...(s.parts || []).map((x) => x.name), carLabel(s.car), carName(s.car), s.problem?.name, ...(s.diagnosis?.problems || []).map((x) => x.name)].filter(Boolean).join(" ").toLowerCase();
};
const libScope = () => {
  const all = state.library || [];
  const car = selectedCar();
  return { all, car, items: car && !state.libAll ? all.filter((p) => p.carId === car.id) : all };
};

function renderLibrary() {
  const el = $("#library");
  const { all, car, items } = libScope();
  if (!all.length) { renderHome(); return el.classList.add("hidden"); }
  const n = (st) => items.filter((p) => p.status === st).length;
  const scoped = car && !state.libAll;
  sec(el, "library", `📚 All jobs · search <span class="muted">(${items.length})</span>`, `<span id="syncBadge">${SYNC ? "☁️ Synced" : SYNC_ON ? "⚠️ Not syncing – tap 🔑 Log in" : "This device only"}</span>`, `
    ${car && (all.length !== items.length || state.libAll) ? `<div class="seg seg-sm" role="tablist" aria-label="Which car">
      <button role="tab" data-scope="car" aria-selected="${!!scoped}">${esc(carLabel(car))} (${all.filter((p) => p.carId === car.id).length})</button>
      <button role="tab" data-scope="all" aria-selected="${!scoped}">All cars (${all.length})</button></div>` : ""}
    ${items.length ? `<div class="lib-tools">
      <input id="libQ" type="search" placeholder="🔍 Search jobs, parts, notes…" value="${esc(libView.q)}" aria-label="Search jobs" />
      <div class="seg seg-sm" role="tablist" aria-label="Status">
        ${[["all", "All", items.length], ["in_progress", "🔧 In progress", n("in_progress")], ["fixed", "✅ Fixed", n("fixed")]].map(([k, l, c]) =>
          `<button role="tab" data-status="${k}" aria-selected="${libView.status === k}">${l} <span class="count">${c}</span></button>`).join("")}
      </div>
      <label class="sort">Sort
        <select id="libSort">${[["updated", "Last worked on"], ["created", "Newest first"], ["oldest", "Oldest first"], ["title", "A–Z"]].map(([k, l]) =>
          `<option value="${k}" ${libView.sort === k ? "selected" : ""}>${l}</option>`).join("")}</select>
      </label>
    </div>` : ""}
    <div id="libList"></div>`, false);
  el.querySelectorAll("[data-scope]").forEach((b) => (b.onclick = () => { state.libAll = b.dataset.scope === "all"; save(); renderLibrary(); }));
  el.querySelectorAll("[data-status]").forEach((b) => (b.onclick = () => { libView.status = b.dataset.status; saveLibView(); renderLibrary(); }));
  if ($("#libQ")) $("#libQ").oninput = (e) => { libView.q = e.target.value; renderLibList(); };
  if ($("#libSort")) $("#libSort").onchange = (e) => { libView.sort = e.target.value; saveLibView(); renderLibList(); };
  renderLibList();
  renderHome();
}

function renderLibList() {
  const box = $("#libList");
  if (!box) return;
  const { all, car, items } = libScope();
  const q = libView.q.trim().toLowerCase();
  let list = items.filter((p) => (libView.status === "all" || p.status === libView.status) && (!q || q.split(/\s+/).every((w) => jobText(p).includes(w))));
  const by = {
    updated: (a, b) => (b.updated || b.created || 0) - (a.updated || a.created || 0),
    created: (a, b) => (b.created || 0) - (a.created || 0),
    oldest: (a, b) => (a.created || 0) - (b.created || 0),
    title: (a, b) => String(a.title).localeCompare(String(b.title)),
  }[libView.sort] || (() => 0);
  list = [...list].sort(by);

  if (!items.length) {
    box.innerHTML = `<div class="empty"><b>No jobs for ${esc(carLabel(car))} yet.</b><span class="muted">Open <b>My cars</b> above and pick 🔧 Replace a part or 🩺 Diagnose a problem. Every job saves here automatically.</span></div>`;
    return;
  }
  if (!list.length) {
    box.innerHTML = `<div class="empty"><b>No jobs match${q ? ` “${esc(libView.q.trim())}”` : ""}${libView.status !== "all" ? ` in ${libView.status === "fixed" ? "Fixed" : "In progress"}` : ""}.</b><button id="libClear">Show all jobs</button></div>`;
    $("#libClear").onclick = () => { libView.q = ""; libView.status = "all"; saveLibView(); renderLibrary(); };
    return;
  }
  const showCar = !car || state.libAll;
  const row = (p) => {
    const s = p.snapshot || {};
    const vids = Object.keys(s.breakdowns || {});
    const cur = p.id === state.currentId;
    const cost = s.problem?.parts_cost || s.problem?.shop_cost;
    const paid = paidTotal(s.parts);
    const thumb = vids.length ? `<img src="${photos[shotKey(vids[0], 0)] || `https://i.ytimg.com/vi/${vids[0]}/mqdefault.jpg`}" alt="" loading="lazy">` : `<span>${s.diagnosis ? "🩺" : "🔧"}</span>`;
    return `
      <li class="job ${cur ? "on" : ""} ${p.status}">
        <div class="job-main" role="button" tabindex="0" data-open="${esc(p.id)}" aria-label="Open ${esc(p.title)}">
          <div class="lib-thumb">${thumb}</div>
          <div class="job-body">
            <div class="job-title"><b>${esc(p.title)}</b>${cur ? `<span class="now">Open now</span>` : ""}</div>
            <div class="job-meta">
              <span class="badge ${p.status}">${p.status === "fixed" ? "✅ Fixed" : "🔧 In progress"}</span>
              <span class="tag">${jobKind(p)}</span>
              ${showCar ? `<span class="tag">🚗 ${esc(carLabel(s.car))}</span>` : ""}
            </div>
            <div class="muted">${p.status === "fixed" ? `Fixed ${ago(p.fixedAt)}` : `Last worked on ${ago(p.updated || p.created)}`} · ${vids.length} video${vids.length === 1 ? "" : "s"}${cost ? ` · ${[s.problem.parts_cost && `<span class="nw">🔩 Parts ${esc(s.problem.parts_cost)}</span>`, s.problem.shop_cost && `<span class="nw">🏪 Shop ${esc(s.problem.shop_cost)}</span>`].filter(Boolean).join(" · ")}` : ""}${paid ? ` · <span class="nw">💵 Paid ${money(paid)}</span>` : ""}</div>
            ${p.notes ? `<div class="job-note">📝 ${esc(p.notes)}</div>` : ""}
          </div>
        </div>
        <div class="job-actions">
          ${SYNC ? `<button data-share="${esc(p.id)}" title="Share link" aria-label="Share link">🔗</button>` : ""}
          <button data-del="${esc(p.id)}" title="Delete job" aria-label="Delete job">🗑</button>
        </div>
      </li>`;
  };
  const group = (key, title, arr) => {
    if (!arr.length) return "";
    const shown = libMore[key] || arr.length <= LIB_PAGE + 1 ? arr : arr.slice(0, LIB_PAGE);
    return `<div class="job-group">
      ${title ? `<h3 class="group-h">${title} <span class="muted">${arr.length}</span></h3>` : ""}
      <ul class="jobs">${shown.map(row).join("")}</ul>
      ${shown.length < arr.length ? `<button class="quiet" data-more="${key}">Show ${arr.length - shown.length} more</button>` : ""}
    </div>`;
  };
  // "All" + a date sort: in-progress jobs first, finished ones below
  box.innerHTML = libView.status === "all" && libView.sort !== "title"
    ? group("in_progress", "🔧 In progress", list.filter((p) => p.status !== "fixed")) + group("fixed", "✅ Fixed", list.filter((p) => p.status === "fixed"))
    : group(libView.status, "", list);

  const find = (id) => all.find((p) => p.id === id);
  box.querySelectorAll("[data-open]").forEach((n) => {
    n.onclick = () => openProject(find(n.dataset.open));
    n.onkeydown = (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), openProject(find(n.dataset.open)));
  });
  box.querySelectorAll("[data-more]").forEach((b) => (b.onclick = () => { libMore[b.dataset.more] = true; renderLibList(); }));
  box.querySelectorAll("[data-share]").forEach((b) => (b.onclick = () => shareProject(find(b.dataset.share), b)));
  box.querySelectorAll("[data-del]").forEach((b) => (b.onclick = () => {
    const p = find(b.dataset.del);
    if (!confirm(`Delete “${p.title}” from your saved jobs?`)) return;
    state.library = all.filter((x) => x !== p);
    if (state.currentId === p.id) delete state.currentId;
    save();
    renderLibrary();
    renderProject();
  }));
}

// Open a saved job, on its job page (default) or straight in the Workbench.
function openProject(p, where = "job") {
  if (!p) return;
  if (p.id === state.currentId) return go(where);
  ensureInLibrary();
  clearCurrent();
  Object.assign(state, JSON.parse(JSON.stringify(p.snapshot || {})));
  state.breakdowns ||= {};
  if (state.videos && !state.videoSets) state.videoSets = [{ problem: state.problem?.name || "Videos", videos: state.videos, at: Date.now() }];
  delete state.videos;
  state.currentId = p.id;
  if (p.carId) state.carId = p.carId;
  save();
  loadIntake();
  renderAll();
  go(where);
}

async function shareProject(p, btn) {
  await busy(btn, "…", async () => {
    await pushState(); // make sure the cloud copy is current
    p.shareToken ||= (await req("POST", "/api/share", { projectId: p.id })).token;
    save();
    const link = `${location.origin}/?share=${p.shareToken}`;
    try { await navigator.clipboard.writeText(link); toast("🔗 Link copied – anyone with it can view (not edit) this repair", 6000); }
    catch { prompt("Copy this link:", link); }
  });
}

/* ---------------- read-only share page ---------------- */
async function renderShare() {
  document.body.classList.add("readonly");
  $("main").innerHTML = `<section class="card"><span class="spinner"></span>Loading…</section>`;
  let data;
  try { data = await req("GET", "/api/shared/" + SHARE); }
  catch (e) { $("main").innerHTML = `<section class="card">${esc(e.message)}</section>`; return; }
  const { project: p, saved } = data;
  const snap = p.snapshot || {};
  const bds = Object.values(snap.breakdowns || {});
  const list = (title, arr) => (arr?.length ? `<div><b>${title}</b><ul>${arr.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>` : "");
  const keys = [];
  $("main").innerHTML = `
    <section class="card">
      <span class="badge ${p.status}">${p.status === "fixed" ? "✅ Fixed" : "🔧 In progress"}</span>
      <h2>${esc(p.title)}</h2>
      <div class="muted">${esc(carName(snap.car))} ${snap.car?.engine ? "· " + esc(snap.car.engine) : ""}</div>
      ${snap.symptoms ? `<p><b>Symptoms:</b> ${esc(snap.symptoms)}</p>` : ""}
      ${p.notes ? `<div class="note">📝 ${esc(p.notes)}</div>` : ""}
    </section>
    ${snap.parts?.length ? `<section class="card"><h2>🔩 Parts</h2><ul>${snap.parts.map((x) => `<li>${esc(x.name)}${x.qty > 1 ? ` ×${x.qty}` : ""}: ${x.paid != null ? `paid <b>${money(x.paid)}</b>${x.where ? ` at ${esc(x.where)}` : ""}` : `<span class="muted">about ${esc(range(x))}</span>`}</li>`).join("")}</ul>
      ${paidTotal(snap.parts) ? `<b>Total paid: ${money(paidTotal(snap.parts))}</b>` : ""}</section>` : ""}
    ${saved.length ? `<section class="card"><h2>⭐ Key photos</h2><div class="saved-grid">${saved.map((x) => { keys.push("saved:" + x.id); return `
      <div class="saved-item" data-sk="saved:${x.id}"><div class="shot" data-key="saved:${x.id}">${shotHtml(x.vid, x.step, 0, photos["saved:" + x.id])}</div>
      <b>${x.stepNo}. ${esc(x.step.title)}</b>${x.note ? `<div class="note">📝 ${esc(x.note)}</div>` : ""}</div>`; }).join("")}</div></section>` : ""}
    ${bds.map(({ video: v, data: b }) => `
      <section class="card">
        <h2>${esc(v.title)}</h2>
        <a href="https://www.youtube.com/watch?v=${v.id}" target="_blank" rel="noopener">Watch on YouTube</a>
        <div class="cols">${list("🧰 Tools", b.tools)}${list("🔩 Parts", b.parts)}${list("📏 Specs", b.specs)}</div>
        ${(b.steps || []).map((s, i) => { keys.push(...stepKeys(v.id, s, i)); return `
          <div class="step">
            <div class="shot" data-key="${keyOf(v.id, s, i)}" data-vid="${v.id}" data-i="${i}">${shotHtml(v.id, s, i)}</div>
            <div class="step-text"><div><span class="ts">${fmtTime(s.t)}</span> &nbsp;<b>${i + 1}. ${esc(s.title)}</b></div><div>${esc(s.detail)}</div>
              ${s.look_at ? `<div class="look">👀 ${esc(s.look_at)}</div>` : ""}${s.warning ? `<div class="gotcha">⚠️ ${esc(s.warning)}</div>` : ""}</div>
          </div>`; }).join("")}
      </section>`).join("")}`;
  const stepOf = (vid, i) => snap.breakdowns[vid].data.steps[i];
  const refresh = () => document.querySelectorAll(".shot[data-vid]").forEach((n) => (n.innerHTML = shotHtml(n.dataset.vid, stepOf(n.dataset.vid, +n.dataset.i), +n.dataset.i)));
  document.querySelectorAll(".shot[data-vid]").forEach((n) => (n.onclick = (e) => {
    const s = stepOf(n.dataset.vid, +n.dataset.i), pk = e.target.dataset?.pk;
    viewer({ vid: n.dataset.vid, s: pk ? { ...s, box: null } : s, img: photos[pk || n.dataset.key], label: `${+n.dataset.i + 1}. ${s.title}` });
  }));
  document.querySelectorAll(".saved-item[data-sk]").forEach((n) => (n.onclick = () => {
    const x = saved.find((y) => "saved:" + y.id === n.dataset.sk);
    viewer({ vid: x.vid, s: x.step, img: photos[n.dataset.sk], label: `${x.stepNo}. ${x.step.title}`, note: x.note });
  }));
  fetchMissing(keys, () => {
    refresh();
    document.querySelectorAll(".saved-item[data-sk] .shot").forEach((n) => {
      const x = saved.find((y) => "saved:" + y.id === n.dataset.key);
      n.innerHTML = shotHtml(x.vid, x.step, 0, photos[n.dataset.key]);
    });
  });
}

function openSaved(k) {
  const items = state.saved;
  const x = items[k];
  viewer(
    { vid: x.vid, s: x.step, img: x.hasImg ? photos["saved:" + x.id] : null, label: `${x.stepNo}. ${x.step.title} — ${x.videoTitle}`, note: x.note },
    {
      nav: (d) => { const n = k + d; if (n >= 0 && n < items.length) openSaved(n); },
      actions: `<button data-note>📝 Edit note</button><button data-del>🗑 Delete</button>`,
      onAction: async (e) => {
        if (e.target.dataset.note !== undefined) {
          const n = prompt("Note:", x.note || "");
          if (n === null) return;
          x.note = n; save(); renderSaved(); openSaved(k);
        } else if (e.target.dataset.del !== undefined && confirm("Delete this saved photo?")) {
          items.splice(k, 1); await photoDel("saved:" + x.id, { cloud: true }); save(); renderSaved();
          $("#lightbox").classList.add("hidden");
        }
      },
    }
  );
}

// clean = no controls/overlays at all (used while taking step photos). Resolves when the player is ready.
function makePlayer(id, { force = false, clean = false } = {}) {
  if (!force && playerVid === id && document.querySelector("#yt")?.tagName === "IFRAME") return Promise.resolve();
  if (force) $(".player").innerHTML = `<div id="yt"></div>`;
  playerReady = false;
  playerVid = id;
  return new Promise((resolve) => {
    const create = () => {
      player = new YT.Player("yt", {
        videoId: id,
        playerVars: clean
          ? { controls: 0, disablekb: 1, fs: 0, rel: 0, iv_load_policy: 3, playsinline: 1, mute: 1, cc_load_policy: 0 }
          : { rel: 0, modestbranding: 1, playsinline: 1, iv_load_policy: 3 },
        events: {
          onReady: () => { playerReady = true; resolve(); },
          // 100 = removed/private, 101/150 = uploader blocked playing it outside YouTube
          onError: (e) => {
            const why = e.data === 100 ? "This video was removed or made private." : [101, 150].includes(e.data) ? "The uploader doesn't allow this video to play outside YouTube." : "This video won't play here.";
            const box = $(".player");
            if (box && !box.querySelector(".player-err")) box.insertAdjacentHTML("beforeend", `<div class="player-err"><p>${why}</p><a href="https://www.youtube.com/watch?v=${id}" target="_blank" rel="noopener">Open on YouTube ↗</a><p class="muted">The steps below still work.</p></div>`);
          },
        },
      });
    };
    if (window.YT?.Player) create();
    else window.onYouTubeIframeAPIReady = create;
  });
}

function seek(t) {
  if (!playerReady) return toast("Player still loading…");
  openSec("breakdown");
  player.seekTo(t, true);
  player.playVideo();
  $(".player-wrap").scrollIntoView({ behavior: "smooth", block: "start" });
}

/* ---------------- screenshots (browser tab capture) ---------------- */
let capStream, capVideo;
async function ensureCapture() {
  if (capStream?.active) return true;
  toast("Pick THIS tab in the share popup so I can grab frames from the video", 6000);
  capStream = await navigator.mediaDevices.getDisplayMedia({
    video: { displaySurface: "browser", frameRate: 30, width: { ideal: 3840 }, height: { ideal: 2160 } },
    audio: false,
    preferCurrentTab: true,
    selfBrowserSurface: "include",
  });
  capVideo = document.createElement("video");
  capVideo.muted = true;
  capVideo.srcObject = capStream;
  await capVideo.play();
  await sleep(500);
  return true;
}

function grabPlayerFrame(el = $(".player")) {
  const rect = el.getBoundingClientRect();
  // The browser may fit the tab into the capture size with black bars (when the window's shape isn't
  // 16:9), so find where the page sits inside the frame instead of stretching it to the frame's edges.
  const vw = capVideo.videoWidth, vh = capVideo.videoHeight, W = window.innerWidth, H = window.innerHeight;
  const k = Math.min(vw / W, vh / H);
  const ox = (vw - W * k) / 2, oy = (vh - H * k) / 2;
  const c = document.createElement("canvas");
  c.width = Math.min(1920, Math.round(rect.width * k));
  c.height = Math.round((c.width * rect.height) / rect.width);
  c.getContext("2d").drawImage(capVideo, ox + rect.left * k, oy + rect.top * k, rect.width * k, rect.height * k, 0, 0, c.width, c.height);
  return c;
}

// True if the frame is (almost) all black – video still loading after a jump.
function isBlank(c) {
  const t = document.createElement("canvas");
  t.width = 32; t.height = 18;
  const x = t.getContext("2d");
  x.drawImage(c, 0, 0, 32, 18);
  const d = x.getImageData(0, 0, 32, 18).data;
  let sum = 0, bright = 0;
  for (let i = 0; i < d.length; i += 4) {
    const l = 0.3 * d[i] + 0.59 * d[i + 1] + 0.11 * d[i + 2];
    sum += l;
    if (l > 40) bright++;
  }
  return sum / (d.length / 4) < 18 || bright < 20;
}

// ---- careful step photos ----
// A single frame grabbed at the model's timestamp is often the wrong one to work from: blurred by
// motion, a hand over the bolt, or a second late. So for every step we
//   1. watch ~6 seconds around the timestamp and grab a frame every 0.75s (the video keeps playing –
//      pausing/resuming makes YouTube flash its icons – and we jump back after any wait so the
//      frames are on time),
//   2. score them here for sharpness and stillness and keep the best from before, at and after
//      the timestamp,
//   3. let the vision model pick the one that really shows the part and box it on that exact photo.
// One slow, careful look and one check per step – never a second round. If the part isn't visible
// in any of them the step gets no photo (it keeps its ▶ button) rather than a misleading one.
let lastMouseMove = 0;
const MOUSE_QUIET_MS = 3000; // YouTube hides its hover controls after the mouse rests
const SETTLE_MS = 2000; // after a jump, play this long before grabbing: YouTube's ⏸/▶ flash takes ~1s to fade
const LOOK = [-3, -2.25, -1.5, -0.75, 0, 0.75, 1.5, 2.25, 3]; // seconds around the step's timestamp
const RUN_ON = 30; // next step starts within this many seconds: keep playing to it instead of jumping
let smooth = false; // the player has been playing cleanly since our last jump (no icons on screen)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Small grayscale copy of a frame, for scoring.
const GW = 320, GH = 180;
function gray(c) {
  const t = document.createElement("canvas");
  t.width = GW; t.height = GH;
  const x = t.getContext("2d", { willReadFrequently: true });
  x.drawImage(c, 0, 0, GW, GH);
  const d = x.getImageData(0, 0, GW, GH).data;
  const g = new Float32Array(GW * GH);
  for (let i = 0; i < g.length; i++) g[i] = 0.3 * d[i * 4] + 0.59 * d[i * 4 + 1] + 0.11 * d[i * 4 + 2];
  return g;
}
// How much fine detail the frame has (variance of the Laplacian): low = blurry.
function sharpness(g) {
  let sum = 0, sq = 0, n = 0;
  for (let y = 1; y < GH - 1; y++) for (let x = 1; x < GW - 1; x++) {
    const i = y * GW + x;
    const l = 4 * g[i] - g[i - 1] - g[i + 1] - g[i - GW] - g[i + GW];
    sum += l; sq += l * l; n++;
  }
  return sq / n - (sum / n) ** 2;
}
// How much the picture changed between two grabs: high = camera/hands moving, or a cut.
function motion(a, b) {
  let d = 0;
  for (let i = 0; i < a.length; i++) d += Math.abs(a[i] - b[i]);
  return d / a.length;
}

const mouseQuiet = () => Date.now() - lastMouseMove >= MOUSE_QUIET_MS;

// After a jump: wait until the video has really been playing for SETTLE_MS (time moving, no
// loading/play icons left). False = the mouse moved (controls may be showing) or it never settled,
// and the caller must jump back and try again.
async function settle(deadline, label) {
  let since = 0;
  while (Date.now() < deadline) {
    if (!mouseQuiet()) {
      const was = label?.textContent;
      if (label) label.textContent = "🖱️ Keep your mouse still for a moment…";
      while (!mouseQuiet() && Date.now() < deadline) await sleep(100);
      if (label) label.textContent = was;
      return false;
    }
    const st = player.getPlayerState();
    if (st !== YT.PlayerState.PLAYING) {
      if (st !== YT.PlayerState.BUFFERING) player.playVideo();
      since = 0;
      await sleep(100);
      continue;
    }
    const a = player.getCurrentTime();
    await sleep(200);
    if (player.getCurrentTime() > a) {
      since ||= Date.now() - 200;
      if (Date.now() - since >= SETTLE_MS) return true;
    } else since = 0;
  }
  return false;
}

// Grab one frame at each of t+offsets. Returns [{at, c (canvas), sharp, motion}], possibly empty.
// keep = "jpeg": store each frame as JPEGs right away (full, 768 px, 384 px) instead of the canvas, so a
// long 🔍 Thorough window (~35 frames) doesn't hold hundreds of MB of canvases.
async function burst(t, offsets, label, { keep = "canvas" } = {}) {
  const dur = player.getDuration?.() || 0;
  const targets = [...new Set(offsets.map((o) => Math.max(0.3, t + o)))].filter((x) => !dur || x < dur - 2).sort((a, b) => a - b);
  const shots = [];
  if (!targets.length) return shots;
  const steady = () => player.getPlayerState() === YT.PlayerState.PLAYING && mouseQuiet();
  const ahead = targets[0] - (player.getCurrentTime?.() || 0);
  const deadline = Date.now() + 15000 + (targets[targets.length - 1] - targets[0]) * 1000 + (smooth && ahead > 0 && ahead < RUN_ON ? ahead * 1000 : 0);
  let k = 0;
  while (k < targets.length && Date.now() < deadline) {
    // Already playing smoothly and the next frame is just ahead: let it play on to it. No jump means
    // no loading/⏸ flash and no settle wait (steps are taken in time order, so this is most of them).
    const gap = targets[k] - player.getCurrentTime();
    if (!(smooth && steady() && gap > 0.2 && gap < RUN_ON)) {
      smooth = false;
      player.seekTo(Math.max(0, targets[k] - 1.5), true); // a little early: the jump needs a moment to settle
      if (!(await settle(deadline, label))) continue;
      smooth = true;
    }
    for (; k < targets.length && Date.now() < deadline; k++) {
      while (player.getCurrentTime() < targets[k] && steady() && Date.now() < deadline) await sleep(40);
      if (!steady()) { smooth = false; break; } // stalled or mouse moved: jump back for this frame
      const before = gray(grabPlayerFrame());
      await sleep(120);
      const c = grabPlayerFrame();
      const at = player.getCurrentTime();
      if (!steady()) { smooth = false; break; }
      if (isBlank(c)) continue;
      const g = gray(c);
      const shot = { at, sharp: sharpness(g), motion: motion(before, g) };
      if (keep === "jpeg") Object.assign(shot, { full: c.toDataURL("image/jpeg", 0.9), small: shrink(c, 768, 0.7), tiny: shrink(c, 384, 0.6) });
      else shot.c = c;
      shots.push(shot);
    }
  }
  return shots;
}

const shrink = (c, w, q) => {
  const sm = document.createElement("canvas");
  sm.width = Math.min(w, c.width);
  sm.height = Math.round((sm.width * c.height) / c.width);
  sm.getContext("2d").drawImage(c, 0, 0, sm.width, sm.height);
  return sm.toDataURL("image/jpeg", q);
};

// 🔍 Thorough photos (Settings): a frame every second over the whole stretch where the step happens,
// from its start (📍 or the AI's) to well past its time, about 35 frames, capped at 40.
function thoroughOffsets(step) {
  const t = +step.t || 0, st = step.start != null && +step.start <= t ? +step.start : null;
  const lo = st != null ? st - 2 : t - 15, hi = Math.max(t + 10, lo + 35);
  const out = [];
  for (let x = Math.max(0, lo); x <= hi && out.length < 40; x += 1) out.push(+(x - t).toFixed(2));
  return out;
}
// A cheap vision model looks at every small frame and shortlists the 5 best; the stronger one (your
// photo mode) then picks from those 5 as usual. Falls back to the sharpness score if the shortlist fails.
async function shortlist(step, shots, t) {
  let picks = [];
  try {
    const r = await api("/api/shortlist", { car: state.car, problem: state.problem, step: { title: step.title, detail: step.detail, look_at: step.look_at }, frames: shots.map((x) => x.tiny) }, { timeout: 150000 });
    picks = [...new Set((r.picks || []).filter((n) => Number.isInteger(n) && n >= 1 && n <= shots.length))].slice(0, 5).map((n) => shots[n - 1]);
  } catch {}
  if (!picks.length) {
    const top = Math.max(...shots.map((x) => x.sharp)) || 1;
    picks = [...shots].sort((a, b) => (b.sharp / top - 0.6 * Math.min(1, b.motion / 20)) - (a.sharp / top - 0.6 * Math.min(1, a.motion / 20))).slice(0, 5);
  }
  return picks.sort((a, b) => a.at - b.at).map((x) => ({ at: x.at, score: x.sharp / (Math.max(...shots.map((y) => y.sharp)) || 1), full: x.full, small: x.small }));
}

// Up to four candidates in time order: the best frame before the moment, the two best at it, the best after.
function bestShots(shots, t) {
  const top = Math.max(...shots.map((s) => s.sharp)) || 1;
  shots.forEach((s) => (s.score = s.sharp / top - 0.6 * Math.min(1, s.motion / 20) - 0.04 * Math.abs(s.at - t)));
  const best = (lo, hi, n) => shots.filter((s) => s.at - t >= lo && s.at - t < hi).sort((a, b) => b.score - a.score).slice(0, n);
  return [...best(-Infinity, -1.1, 1), ...best(-1.1, 1.3, 2), ...best(1.3, Infinity, 1)].sort((a, b) => a.at - b.at).map((s) => {
    const sm = document.createElement("canvas"); // small copy for the AI check
    sm.width = Math.min(768, s.c.width);
    sm.height = Math.round((sm.width * s.c.height) / s.c.width);
    sm.getContext("2d").drawImage(s.c, 0, 0, sm.width, sm.height);
    return { at: s.at, score: s.score, full: s.c.toDataURL("image/jpeg", 0.9), small: sm.toDataURL("image/jpeg", 0.7) };
  });
}

// Ask the vision model which candidate shows the step's part. null = the check itself failed.
async function pickFrame(step, top) {
  try {
    return await api("/api/pickframe", {
      car: state.car, problem: state.problem,
      step: { title: step.title, detail: step.detail, look_at: step.look_at },
      frames: top.map((s) => s.small),
      ...(photoOnce ? { mode: photoOnce } : {}), // one-off pick in the 📸 banner beats Settings
    }, { timeout: 150000 });
  } catch { return null; }
}

// Screenshots without a computer (the default, any device): the server sends YouTube's own preview
// frames around each step's time, the AI picks the one that shows the part best. Smaller than a
// screen capture (about 320 px wide) but needs nothing from you. 🖥 Sharper uses captureVideo below.
const loadImg = (src) => new Promise((ok, bad) => { const im = new Image(); im.onload = () => ok(im); im.onerror = () => bad(new Error("bad image")); im.src = src; });
async function cloudShots(vid, { btn = null, only = null } = {}) {
  const entry = state.breakdowns?.[vid];
  if (!entry) return toast("Open that video's steps first");
  const { video: v, data: b } = entry;
  const steps = b.steps || [];
  const todo = (only?.length ? only : steps.map((_, i) => i)).filter((i) => steps[i]);
  if (!todo.length) return;
  await busy(btn, "Getting screenshots…", async (task) => {
   try {
    task.set("Getting frames from YouTube");
    const sb = await api("/api/storyboard", { video: vid, times: todo.map((i) => secs(steps[i].t)) }, { timeout: 60000 });
    const sheets = {};
    await Promise.all(Object.entries(sb.sheets || {}).map(async ([n, src]) => { try { sheets[n] = await loadImg(src); } catch {} }));
    const cut = (f) => {
      const im = sheets[f.sheet];
      if (!im) return null;
      const w = f.w || sb.w, h = f.h || sb.h;
      const c = document.createElement("canvas");
      c.width = w; c.height = h;
      c.getContext("2d").drawImage(im, f.col * w, f.row * h, w, h, 0, 0, w, h);
      return isBlank(c) ? null : { at: f.at, full: c.toDataURL("image/jpeg", 0.92), small: c.toDataURL("image/jpeg", 0.85) };
    };
    const jobs = todo.map((i, n) => {
      const top = (sb.frames?.[n] || []).map(cut).filter(Boolean);
      return { i, top, pick: top.length ? pickFrame(steps[i], top) : null };
    });
    undoMark(todo.length === 1 ? `retake of step ${todo[0] + 1}` : "screenshots fetched", vid, todo);
    let made = 0, unclear = 0, skipped = 0;
    const usedThumb = new Set(); // YouTube's 3 thumbnails: each may go to one step at most, never copied across steps
    for (const [n, { i, top, pick }] of jobs.entries()) {
      task.set(`AI picking photos · ${n + 1} of ${jobs.length}`);
      const s = steps[i], key = shotKey(vid, i);
      const sbBox = s.box, wasUnsure = s.unsure;
      delete s.miss; delete s.unsure;
      if (!top.length) continue;
      const r = await pick;
      let img = null;
      if (sb.approx) {
        // YouTube's 3 thumbnails (no preview frames): only one the AI says shows this step, and only once
        const f = r?.best && top[r.best - 1];
        if (!f || usedThumb.has(f.at)) { skipped++; continue; }
        usedThumb.add(f.at);
        img = f.full; s.unsure = true; delete s.box; unclear++;
      }
      else if (r?.best && top[r.best - 1]) {
        img = top[r.best - 1].full; s.box = r.box;
      }
      else {
        // AI unsure (or unavailable): keep the frame at the step's time anyway; ↻ Retake tries again
        img = top[Math.floor(top.length / 2)].full;
        if (r) { s.unsure = true; delete s.box; unclear++; }
      }
      const at = top?.find((x) => x.full === img)?.at;
      if (img && only?.length === 1 && goodShot(key) && (await widthOf(key)) > (await loadImg(img).then((im) => im.naturalWidth).catch(() => 0))) {
        // ↻ Retake on a step that already has a sharper photo: keep that one on top, add the new frame behind it
        if (sbBox !== undefined) s.box = sbBox; else delete s.box;
        if (!wasUnsure) delete s.unsure; else s.unsure = true;
        await addSnap(vid, i, img, Number.isFinite(at) ? at : photoT(s)); made++;
      }
      else if (img) { if (only?.length === 1) await keepAsExtra(vid, i); if (await shotPut(key, img, only?.length !== 1) && Number.isFinite(at)) s.mt = +(+at).toFixed(1); made++; }
      // no clear view: keep whatever photo the step already has (it may be the only good copy)
    }
    save();
    delete capFail[vid];
    if (sb.approx) toast(`YouTube didn't share this video's preview frames this time, only its 3 thumbnails. ${made ? `${made} step${made === 1 ? "" : "s"} got the thumbnail that shows ${made === 1 ? "it" : "them"} (marked "may be unclear")` : "None of them showed a step"}; ${skipped} kept ${skipped === 1 ? "its" : "their"} old photo. Try again later, or 🖥 Sharper on a computer.`, 10000);
    else if (!made && !unclear) throw new Error("YouTube sent no usable frames for this video");
    else toast(`${made} screenshot${made === 1 ? "" : "s"} saved ✔${unclear ? ` – ${unclear} may be unclear; tap ↻ Retake on one to try again` : ""}${sb.w && sb.w < LOWRES ? ` · These are YouTube's small preview frames (${sb.w} px wide).${canCapture() ? " 🖥 Sharpen re-takes them full size." : " Sharp ones need 🖥 Sharpen on a computer."}` : ""}`, 8000);
   } catch (e) {
    capFail[vid] = e.message;
    throw e;
   } finally {
    if (state.breakdowns?.[vid]) { renderBreakdown(); renderVideos(); }
    if (view === "bench") renderBench();
   }
  }, { task: `📸 Screenshots: ${v.title}${only?.length === 1 ? ` (step ${only[0] + 1})` : ""}`, retry: () => cloudShots(vid, { only }) });
}

// Take the screenshots for one video (only = just those step numbers, e.g. a retry of the ones
// that failed). One video at a time: it needs this tab's player full screen.
async function captureVideo(vid, { btn = null, only = null } = {}) {
  if (capturing) return toast("Already taking screenshots for another video. One at a time: it uses this tab's player. See the list top right.", 7000);
  const entry = state.breakdowns?.[vid];
  if (!entry) return toast("Open that video's steps first");
  const { video: v, data: b } = entry;
  const steps = b.steps || [];
  const todo = (only?.length ? only : steps.map((_, i) => i)).filter((i) => steps[i]);
  let retryOnly = only;
  capturing = true;
  await busy(btn, "Taking screenshots…", async (task) => {
   try {
    task.set("Pick this tab in the share popup, then Share");
    await ensureCapture(); // first, while the tap still counts (the browser asks for one)
    if (view !== "job") go("job");
    if (state.active !== vid) { state.active = vid; save(); }
    renderBreakdown();
    openSec("breakdown");
    // fill the screen with the video: bigger player = YouTube sends HD = sharper photos
    const wrap = $(".player-wrap");
    wrap.classList.add("capturing");
    const label = document.createElement("div");
    label.className = "cap-label";
    label.textContent = "📸 Getting the video ready… keep your mouse still";
    wrap.appendChild(label);
    const say = (msg) => (label.textContent = msg + " · keep your mouse still");
    // Cover the whole screen BEFORE the player loads, so YouTube never sees the mouse
    // (a hovered player shows its ⏸ button). Mouse moves are tracked so we can wait them out.
    const shield = document.createElement("div");
    shield.className = "shield";
    lastMouseMove = Date.now();
    shield.addEventListener("pointermove", () => (lastMouseMove = Date.now()));
    document.body.appendChild(shield);
    // swap in a bare player (no controls, title or icons) just for the photos
    task.set("Loading the video");
    await makePlayer(v.id, { force: true, clean: true });
    player.mute();
    const order = [...todo].sort((a, b) => (+steps[a].t || 0) - (+steps[b].t || 0)); // time order: the video plays straight through
    const thorough = THOROUGH_ON && !!state.thorough; // parked: see THOROUGH_ON in settings.js
    smooth = false;
    player.seekTo(Math.max(0, (+steps[order[0]]?.t || 0) + (thorough ? thoroughOffsets(steps[order[0]])[0] : LOOK[0]) - 1.5), true);
    player.playVideo();
    await waitPlaying(10000);

    // Look at every step; its AI check runs in the background while we move on to the next.
    const jobs = [];
    for (const [n, i] of order.entries()) {
      say(`📸 Taking step photos${thorough ? " (🔍 thorough: every second)" : ""}… ${n + 1}/${todo.length}`);
      task.set(`Grabbing frames · step ${n + 1} of ${todo.length}`);
      if (thorough) {
        const shots = await burst(steps[i].t, thoroughOffsets(steps[i]), label, { keep: "jpeg" });
        if (!shots.length) continue;
        jobs[i] = { ready: shortlist(steps[i], shots, steps[i].t).then(async (top) => ({ top, r: await pickFrame(steps[i], top) })) };
      } else {
        const shots = await burst(steps[i].t, LOOK, label);
        if (!shots.length) continue;
        const top = bestShots(shots, steps[i].t);
        jobs[i] = { ready: pickFrame(steps[i], top).then((r) => ({ top, r })) };
      }
    }

    // Keep the frame the AI chose for each step.
    undoMark(todo.length === 1 ? `retake of step ${todo[0] + 1}` : "screenshots taken", v.id, todo);
    let made = 0, unclear = 0, unchecked = 0, withUi = 0;
    const failed = [];
    for (const [n, i] of todo.entries()) {
      const s = steps[i], key = shotKey(v.id, i);
      delete s.miss; delete s.unsure;
      let img = null;
      if (jobs[i]) {
        say(`🔎 Checking each photo shows the right part… ${n + 1}/${todo.length}`);
        task.set(`AI checking photos · ${n + 1} of ${todo.length}`);
        const { top, r } = await jobs[i].ready;
        jobs[i].top = top;
        if (!r) { img = [...top].sort((a, b) => b.score - a.score)[0].full; unchecked++; } // check unavailable: sharpest frame, original box
        else if (r.best) { img = top[r.best - 1].full; s.box = r.box; if (r.ui) withUi++; }
        else { img = [...top].sort((a, b) => b.score - a.score)[0].full; s.unsure = true; delete s.box; unclear++; } // AI unsure: keep the sharpest anyway
      } else failed.push(i);
      if (img) { if (only?.length === 1 && (await widthOf(key)) >= LOWRES) await keepAsExtra(v.id, i); /* a blurry old photo isn't worth keeping */ const at = jobs[i]?.top?.find((x) => x.full === img)?.at; if (await shotPut(key, img, only?.length !== 1) && Number.isFinite(at)) s.mt = +(+at).toFixed(1); made++; }
      // no new photo (unclear or the video didn't play): keep the old one
    }
    save();

    shield.remove();
    label.remove();
    wrap.classList.remove("capturing");
    await makePlayer(v.id, { force: true }); // back to the normal player
    if (failed.length === todo.length) throw new Error("the video wouldn't play for any step (or the share stopped)");
    delete capFail[vid];
    const notes = [
      unclear && `${unclear} photo(s) may not show the part clearly – tap ↻ Retake on one to try again`,
      unchecked && `${unchecked} couldn't be double-checked`,
      withUi && `${withUi} may still show a player icon (tap ↻ Retake on that step)`,
    ].filter(Boolean);
    if (failed.length) { // some steps got nothing: keep this in the meter with a Retry for just those
      retryOnly = failed;
      throw new Error(`${made} saved, but ${failed.length} step(s) couldn't be captured${notes.length ? "; " + notes.join("; ") : ""}`);
    }
    toast(`${made} screenshots saved ✔${notes.length ? " – " + notes.join("; ") + ". Use ↻ Retry to try those again." : " – tap any photo to see it big"}`, notes.length ? 9000 : 6000);
   } catch (e) {
    capFail[vid] = e.message;
    throw e;
   } finally {
    capturing = false;
    if (capStream?.active) capStream.getTracks().forEach((t) => t.stop());
    document.querySelector(".player-wrap.capturing")?.classList.remove("capturing");
    document.querySelectorAll(".cap-label, .shield").forEach((n) => n.remove());
    if (state.breakdowns?.[vid]) { renderBreakdown(); renderVideos(); }
   }
  }, { task: `📸 Screenshots: ${v.title}${only?.length ? (todo.length === 1 ? ` (step ${todo[0] + 1})` : ` (${todo.length} steps)`) : ""}`, retry: () => captureVideo(vid, { only: retryOnly }) });
}

async function waitPlaying(timeout = 6000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (player.getPlayerState() === YT.PlayerState.PLAYING) return;
    await sleep(150);
  }
}

// ---- 🎯 Pick photos yourself (computer) ----
// The video plays full screen with no YouTube controls or icons; the step it's on shows at the top.
// Guided (default, Jeremy's design 2026-12-05): you're on one step until you move on. S or a click =
// a photo for it (as many as you like; the video keeps playing). The FIRST photo of a step also marks
// where the step is (step.start, sync), and the later steps shift by the same amount. D / Next ▶ and
// A / ◀ Prev (top left) change step; with Auto-jump on, the video jumps to the next step's (guessed)
// spot, off = it keeps playing from where it is. Free play (G): photos go to the step the video is on.
// Space pause/play · ←/→ 5 s (paused 1 s, Shift ¼ s) · −/+ speed · M sound · Z undo last · Esc done.
let manual = null;

// New steps made from photos (➕ in the snap screen, ✂ Split): list [{t, img}] -> the new step objects.
// Each starts at its photo's time (synced) with that photo; titles stay blank for nameStepsAi.
async function insertSteps(vid, list, label) {
  const made = list.map(({ t }) => ({ t: Math.round(+t || 0), start: +(+t || 0).toFixed(1), sync: true, title: "", detail: "", custom: true, pid: newPid(), mt: +(+t || 0).toFixed(1) }));
  editSteps(vid, label, (steps) => {
    const old = [...steps];
    made.forEach((x) => steps.splice(stepSlot(steps, x.t), 0, x));
    return old.map((o) => steps.indexOf(o));
  });
  const steps = state.breakdowns[vid].data.steps;
  for (const [k, x] of made.entries()) await photoPut(keyOf(vid, x, steps.indexOf(x)), list[k].img);
  save();
  return made;
}
// The photo AI names steps you made from photos (title, what to do, what's in the photo), one at a time.
async function nameStepsAi(vid, made) {
  const b = state.breakdowns?.[vid]?.data;
  if (!b || !LOGGED_IN) return;
  let n = 0;
  for (const x of made) {
    const i = b.steps.indexOf(x), img = i >= 0 && photos[keyOf(vid, x, i)];
    if (!img || x.title) continue;
    try {
      const r = await api("/api/namestep", { car: state.car, problem: state.problem, frame: shrink(await loadImg(img), 768, 0.7),
        before: b.steps[i - 1]?.title || "", after: b.steps[i + 1]?.title || "" }, { timeout: 90000 });
      if (!x.title && r.title) {
        Object.assign(x, { title: r.title, detail: r.detail || "", ...(r.look_at ? { look_at: r.look_at } : {}) });
        if (stepEditing === `${vid}:${x.pid}`) stepEditing = null;
        n++; save();
        if (!capturing) renderAll();
      }
    } catch {}
  }
  if (n && !capturing) toast(`✨ The AI named ${n} new step${n === 1 ? "" : "s"} from ${n === 1 ? "its photo" : "their photos"} – ✏️ Edit to change`, 6000);
}
// ✂ Split: a step that got many photos becomes one step per photo (in video order); the first stays here.
async function splitStep(vid, i) {
  const b = state.breakdowns?.[vid]?.data, s = b?.steps?.[i];
  const all = s ? orderedPhotos(vid, s, i) : [];
  if (all.length < 2) return toast("This step has only one photo");
  if (!confirm(`Make ${all.length - 1} new step${all.length === 2 ? "" : "s"} from this step's photos (one per photo, in video order)? The AI names them. ↶ Undo puts it back.`)) return;
  const imgs = all.map((x) => ({ t: x.t, img: photos[x.key] }));
  const extras = (s.extra || []).map((id) => extraKey(vid, i, id));
  const made = await insertSteps(vid, imgs.slice(1), `step ${i + 1} split into ${all.length} steps`);
  const k = b.steps.indexOf(s), mk = keyOf(vid, s, k);
  for (const key of extras) await photoDel(key, { cloud: true });
  delete s.extra; delete s.xt; delete s.box; delete s.unsure;
  if (photos[mk] !== imgs[0].img) await photoPut(mk, imgs[0].img);
  if (Number.isFinite(+imgs[0].t)) s.mt = +imgs[0].t;
  save();
  renderAll();
  toast(`✂ ${made.length} new step${made.length === 1 ? "" : "s"} made – the AI is naming them…`, 6000);
  nameStepsAi(vid, made);
}
// redo = one step's index: open on that step; its first photo replaces the step's main one.
async function manualCapture(vid, { redo = null } = {}) {
  if (capturing) return toast("Already taking screenshots. One at a time: it uses this tab's player.", 6000);
  const entry = state.breakdowns?.[vid];
  if (!entry) return toast("Open that video's steps first");
  const { video: v, data: b } = entry;
  const steps = b.steps || [];
  if (!steps.length) return toast("This video has no steps yet");
  const redoS = redo != null ? steps[redo] : null; // the step object: its index moves if steps are added
  try { await ensureCapture(); } catch (e) { return toast("Capture cancelled: " + e.message); }
  capturing = true;
  if (view !== "job") go("job");
  if (state.active !== vid) { state.active = vid; save(); }
  renderBreakdown();
  openSec("breakdown");
  const wrap = $(".player-wrap");
  wrap.classList.add("capturing", "manual");
  const shield = document.createElement("div"); // the iframe never sees the mouse, so YouTube never shows its ⏸ button
  shield.className = "shield manual";
  shield.title = "Click to take a photo";
  const bar = document.createElement("div");
  bar.className = "man-bar";
  bar.innerHTML = `
    <div class="man-nav">
      <button data-m="prev" title="Step before (A)">◀ Prev <kbd>A</kbd></button>
      <button data-m="next" class="primary" title="Next step (D)">Next <kbd>D</kbd> ▶</button>
    </div>
    <div class="man-step" aria-live="polite"><b>Loading the video…</b></div>
    <div class="man-msg" aria-live="assertive"></div>
    <img class="man-last hidden" alt="Last photo">
    <div class="man-btns">
      <button data-m="back" title="Back (←: 1 s when paused, 5 s when playing)">◀ 5s</button>
      <button data-m="play" title="Pause / play (Space)">⏸ Pause</button>
      <button data-m="fwd" title="Forward (→: 1 s when paused, 5 s when playing)">5s ▶</button>
      <button data-m="mode" title="Guided (jumps step to step) or free play (G)">🧭 Guided</button>
      <button data-m="newstep" title="Photo as a NEW step starting now, for moments the list is missing (N)">➕📸 New step <kbd>N</kbd></button>
      <button data-m="newmode" title="On: every photo makes a new step (X)">Every photo = new step: off</button>
      <button data-m="auto" title="On: Next jumps to the next step's guessed spot. Off: the video keeps playing from where it is (J)">Auto-jump: on</button>
      <button data-m="ptback" title="Back to the previous jump point, same step ([)">⤺ Jump pt</button>
      <button data-m="ptfwd" title="On to the next jump point, same step (])">Jump pt ⤻</button>
      <button data-m="lead" title="How many seconds before each step's time to land (it also learns this from your rewinds)">⏪ 3s early</button>
      <button data-m="speed" title="Speed: 1× → ½× → ¼× (− / +)">1×</button>
      <button data-m="mute" title="Sound on/off (M)">🔇</button>
      <button data-m="undo" title="Undo the last photo (Z)" disabled>↶ Undo</button>
      <button data-m="snap" class="snapbtn" title="Photo for this step (S, or click the video)">📸 Snap (S)</button>
      <button data-m="done" title="Finish (Esc)">✓ Done</button>
    </div>
    <div class="man-keys"></div>`;
  document.body.append(shield, bar);
  const fit = () => wrap.style.setProperty("--barh", bar.offsetHeight + "px");
  const ro = new ResizeObserver(fit); ro.observe(bar); fit();

  const taken = []; // [{i, key, id, mark}] this session, for Z
  const per = new Map(); // step object -> photos taken of it here (objects: new steps shift the indexes)
  const perStep = new Proxy({}, { get: (_, k) => per.get(steps[k]) || 0, set: (_, k, n) => (per.set(steps[k], n), true) });
  let newMode = false;
  const order = steps.map((x, i) => ({ i, t: +x.t || 0 })).sort((a, b) => a.t - b.t || a.i - b.i);
  // Step times mark the clearest moment and often run late, so guided jumps land `lead` seconds early
  // (or on the step's own start time, when the AI gave one). Each first photo of a step you take after
  // rewinding teaches it how early this video needs (kept per video on this device).
  const LEADS = [0, 3, 6, 10, 15];
  const leadKey = "manLead:" + v.id;
  let lead = Number.isFinite(+localStorage.getItem(leadKey)) && localStorage.getItem(leadKey) != null ? +localStorage.getItem(leadKey) : 3;
  const offs = []; // seconds you went back from a step's time before its first photo, this session
  const landAt = (i) => { const x = steps[i], st = Number.isFinite(+x.start) && x.start != null && +x.start <= +x.t ? +x.start : null; return Math.max(0, st != null ? st - (x.sync ? 0 : 1) : (+x.t || 0) - lead); };
  // 📍 Start here: you set where a step really starts. Saved on the step (step.start, step.sync), its time
  // moves with it, and the steps after it (up to the next one you set) move by the same amount, since
  // the AI's times usually drift by about the same amount for a stretch of the video.
  const setStart = (i, t) => {
    const x = steps[i];
    t = +(+t).toFixed(1);
    const was = x.start != null && +x.start <= +x.t ? +x.start : +x.t || 0;
    const d = +(t - was).toFixed(1);
    const pos = order.findIndex((o) => o.i === i);
    let moved = 0;
    for (const o of order.slice(pos + 1)) {
      const y = steps[o.i];
      if (y.sync) break; // you already set that one: it and the ones after stay
      y.t = Math.max(0, Math.round((+y.t || 0) + d));
      if (y.start != null) y.start = Math.max(0, +(+y.start + d).toFixed(1));
      moved++;
    }
    x.start = t; x.sync = true;
    x.t = Math.max(Math.round(t), Math.round((+x.t || 0) + d));
    order.forEach((o) => (o.t = +steps[o.i].t || 0));
    order.sort((a, b) => a.t - b.t || a.i - b.i);
    gi = Math.max(0, order.findIndex((o) => o.i === i));
    save();
    return moved && Math.abs(d) >= 1 ? ` · ${moved} later step${moved === 1 ? "" : "s"} moved ${d > 0 ? "+" : ""}${d}s` : "";
  };
  let autoJump = localStorage.getItem("manAutoJump") !== "0";
  const setLead = (n, why) => { lead = Math.max(0, Math.min(30, Math.round(n))); localStorage.setItem(leadKey, lead); btn("lead").textContent = `⏪ ${lead}s early`; if (why) msg(why); };
  let cur = 0, muted = true, busySnap = false, sp = 0;
  let guided = true, gi = 0, jumpedAt = 0, jumpT = 0; // guided: order[gi] is the step on screen; when/where we last jumped
  const SPEEDS = [1, 0.5, 0.25]; // slow motion makes the right moment easier to hit
  const setSpeed = (k) => { sp = Math.max(0, Math.min(SPEEDS.length - 1, k)); player.setPlaybackRate?.(SPEEDS[sp]); btn("speed").textContent = ["1×", "½×", "¼×"][sp]; msg(`Speed ${["normal", "half", "quarter"][sp]}`); };
  const now = () => { try { return player.getCurrentTime() || 0; } catch { return 0; } };
  const btn = (m) => bar.querySelector(`[data-m="${m}"]`);
  let msgT;
  const msg = (text) => { const el = bar.querySelector(".man-msg"); el.textContent = text; clearTimeout(msgT); msgT = setTimeout(() => (el.textContent = ""), 3500); };
  const paint = () => {
    if (!playerReady) return;
    const t = now();
    cur = guided ? order[gi].i : snapTarget(v.id, steps, t);
    const s = steps[cur], pos = order.findIndex((x) => x.i === cur), nx = order[pos + 1];
    const have = orderedPhotos(v.id, s, cur).length;
    const html = `<span class="man-n">Step ${cur + 1} of ${steps.length}</span> <b>${esc(s?.title || "(untitled)")}</b>
      <span class="muted">· ${fmtTime(t)}${nx ? ` · next step at ${fmtTime(nx.t)}` : ""} · 📸 ${have}${perStep[cur] ? ` (${perStep[cur]} new)` : ""}</span>`;
    const el = bar.querySelector(".man-step");
    if (el.innerHTML !== html) el.innerHTML = html;
    const p = paused();
    btn("play").textContent = p ? "▶ Play" : "⏸ Pause";
    btn("back").textContent = p ? "◀ 1s" : "◀ 5s";
    btn("fwd").textContent = p ? "1s ▶" : "5s ▶";
  };
  const jump = (t) => { jumpT = Math.max(0, t); jumpedAt = Date.now(); player.seekTo(jumpT, true); setTimeout(paint, 150); };
  const keysHint = () => (bar.querySelector(".man-keys").textContent = guided
    ? "S or click = 📸 for this step (take as many as you like; the first one marks where the step is) · N = 📸 as a new step · X every photo = new step · D next step · A previous · Space pause · ←/→ 5 s (paused 1 s) · J auto-jump on/off · −/+ speed · G free play · Z undo · Esc done"
    : "S or click = 📸 for the step it's on · Space pause · ←/→ 5 s (paused 1 s) · A/D step · −/+ speed · G guided · Z undo · Esc done");
  const paused = () => player.getPlayerState?.() !== YT.PlayerState.PLAYING && player.getPlayerState?.() !== YT.PlayerState.BUFFERING;
  const goStep = (p, { go = autoJump } = {}) => {
    gi = Math.max(0, Math.min(order.length - 1, p));
    snapStep = { vid: v.id, i: order[gi].i };
    if (go) {
      jump(landAt(order[gi].i));
      hist.push(landAt(order[gi].i));
      if (player.getPlayerState() !== YT.PlayerState.PLAYING) player.playVideo();
    } else paint();
  };
  const toStep = (d) => goStep(order.findIndex((x) => x.i === cur) + d);
  // after steps were added/removed: indexes moved, so rebuild the order and stay on the same step
  const reorder = (keep) => {
    order.length = 0;
    steps.forEach((x, i) => order.push({ i, t: +x.t || 0 }));
    order.sort((a, b) => a.t - b.t || a.i - b.i);
    gi = Math.max(0, order.findIndex((o) => steps[o.i] === keep));
    cur = order[gi]?.i ?? 0;
    snapStep = { vid: v.id, i: cur };
  };
  // Every spot it jumped to (and every step's landing spot): ⤺/⤻ move the video between them without
  // changing the step, for when a late step's jump lands on the wrong part.
  const hist = [];
  const toPoint = (d) => {
    const t = now(), pts = [...new Set([...hist, ...order.map((x) => landAt(x.i))].map((x) => +x.toFixed(1)))].sort((a, b) => a - b);
    const p = d < 0 ? pts.filter((x) => x < t - 1.5).pop() : pts.find((x) => x > t + 0.5);
    if (p == null) return msg(d < 0 ? "No jump point before this" : "No jump point after this");
    const keep = guided ? null : cur;
    if (keep != null) snapStep = { vid: v.id, i: keep };
    jump(p);
    msg(`${d < 0 ? "⤺" : "⤻"} ${fmtTime(p)}${guided ? ` · photos still go to step ${cur + 1}` : ""}`);
  };
  const snap = async (asNew = false) => {
    if (busySnap || !playerReady) return;
    busySnap = true;
    try {
      if (!capStream?.active) await ensureCapture(); // the share was stopped: ask again (this key/click counts)
      // Just jumped? Wait (up to 1.5 s) for the new spot to be on screen, so a fast click doesn't grab the old frame.
      // (Paused: a short wait so a frame you just stepped to is the one on screen.)
      const still = paused();
      while (Date.now() - jumpedAt < (still ? 400 : 1500) && (still || !(player.getPlayerState() === YT.PlayerState.PLAYING && now() > jumpT + 0.15))) await sleep(50);
      const t = now(), i = guided ? order[gi].i : snapTarget(v.id, steps, t);
      const c = grabPlayerFrame();
      if (isBlank(c)) return msg("That frame is black – let the video play a moment and try again");
      if (asNew || newMode) { // ➕ a new step starting now, with this photo
        const img = c.toDataURL("image/jpeg", 0.9);
        const [ns] = await insertSteps(v.id, [{ t, img }], `step added at ${fmtTime(t)}`);
        const mark = undoStack[undoStack.length - 1];
        reorder(ns);
        per.set(ns, 1);
        taken.push({ s: ns, key: keyOf(v.id, ns, steps.indexOf(ns)), id: null, mark, made: true });
        const im = bar.querySelector(".man-last");
        im.src = img; im.classList.remove("hidden");
        im.classList.remove("go"); void im.offsetWidth; im.classList.add("go");
        msg(`➕ New step ${steps.indexOf(ns) + 1} at ${fmtTime(t)} · the AI will name it from the photo`);
        btn("undo").disabled = false;
        nameStepsAi(v.id, [ns]);
        paint();
        return;
      }
      const first = guided && !perStep[i]; // first photo of this step here: it also marks where the step is
      undoMark(first ? `step ${i + 1} photo + its place` : `photo snapped to step ${i + 1}`, v.id, [i], { whole: first });
      const mark = undoStack[undoStack.length - 1];
      const img = c.toDataURL("image/jpeg", 0.9);
      let r, old = null;
      const mk = shotKey(v.id, i);
      if (redoS === steps[i] && !perStep[i] && goodShot(mk)) { // redo: replace this step's main photo (Z puts it back)
        old = { img: photos[mk], mt: steps[i].mt };
        steps[i].mt = +(+t).toFixed(1);
        delete steps[i].unsure; delete steps[i].box;
        await photoPut(mk, img);
        save();
        r = { n: orderedPhotos(v.id, steps[i], i).length, key: mk, id: null };
      } else r = await addSnap(v.id, i, img, t);
      const timing = first ? steps.map((x) => [x, x.t, x.start, x.sync]) : null; // Z puts the step times back too
      const shifted = first ? setStart(i, t) : "";
      taken.push({ s: steps[i], ...r, mark, old, timing });
      perStep[i] = (perStep[i] || 0) + 1;
      // feedback stays in the bar: anything drawn over the video would end up in the next photo
      const im = bar.querySelector(".man-last");
      im.src = img; im.classList.remove("hidden");
      im.classList.remove("go"); void im.offsetWidth; im.classList.add("go");
      msg(`📸 ${old ? "Redone" : "Saved to"} step ${i + 1}${r.n > 1 ? ` (${r.n} photos now)` : ""}${first ? ` · step marked at ${fmtTime(t)}${shifted}` : ""}${first && gi === order.length - 1 ? " · last step: ✓ Done when you're finished" : first ? " · D for the next step" : ""}`);
      btn("undo").disabled = false;
      paint();
    } catch (e) {
      msg(`Couldn't take that one: ${e.message}`);
    } finally { busySnap = false; }
  };
  const unsnap = async () => {
    const x = taken.pop();
    if (!x) return;
    const s = x.s;
    let n = steps.indexOf(s);
    if (x.made) { // a step made from this photo: take the step away again
      const keep = steps[cur] === s ? null : steps[cur];
      editSteps(v.id, "new step removed", (list) => { const old = [...list]; list.splice(list.indexOf(s), 1); return old.map((o) => list.indexOf(o)); });
      undoStack.pop(); // editSteps' own mark
      await photoDel(x.key, { cloud: true });
      per.delete(s);
      reorder(keep || steps[Math.max(0, n - 1)]); // back to the step before it
    } else {
      if (x.old) { // a redo: put the old photo back
        if (x.old.mt != null) s.mt = x.old.mt; else delete s.mt;
        await photoPut(x.key, x.old.img);
      } else {
        if (x.id) {
          s.extra = (s.extra || []).filter((id) => id !== x.id);
          if (s.xt) delete s.xt[x.id];
        } else delete s.mt;
        await photoDel(x.key, { cloud: true });
      }
      per.set(s, (per.get(s) || 1) - 1);
      if (x.timing) { // it was the photo that marked the step: put every step's time back
        x.timing.forEach(([y, t0, st, sy]) => { y.t = t0; if (st == null) delete y.start; else y.start = st; if (sy) y.sync = sy; else delete y.sync; });
        reorder(guided ? s : steps[cur]);
      }
    }
    if (undoStack[undoStack.length - 1] === x.mark) { undoStack.pop(); updateUndoBtn(); }
    save();
    const im = bar.querySelector(".man-last"), prev = taken[taken.length - 1];
    if (prev) im.src = photos[prev.key]; else im.classList.add("hidden");
    btn("undo").disabled = !taken.length;
    msg(x.made ? `↶ Removed the new step` : `↶ Removed the last photo from step ${n + 1}`);
    paint();
  };
  let finish;
  const done = new Promise((r) => (finish = r));
  const act = {
    snap: () => snap(), newstep: () => snap(true), done: () => finish(), undo: unsnap,
    newmode: () => { newMode = !newMode; btn("newmode").textContent = `Every photo = new step: ${newMode ? "on" : "off"}`; btn("newmode").classList.toggle("primary", newMode); msg(newMode ? "➕ Every photo now makes a new step (the AI names each)" : "Photos go to the step shown again"); },
    auto: () => { autoJump = !autoJump; localStorage.setItem("manAutoJump", autoJump ? "1" : "0"); btn("auto").textContent = `Auto-jump: ${autoJump ? "on" : "off"}`; msg(autoJump ? "Next jumps to the next step's guessed spot" : "Next keeps the video playing from here"); },
    play: () => (player.getPlayerState() === YT.PlayerState.PLAYING ? player.pauseVideo() : player.playVideo(), setTimeout(paint, 150)),
    back: (k) => jump(now() - (k ?? (paused() ? 1 : 5))), fwd: (k) => jump(now() + (k ?? (paused() ? 1 : 5))),
    prev: () => toStep(-1), next: () => toStep(1),
    speed: () => setSpeed((sp + 1) % SPEEDS.length),
    ptback: () => toPoint(-1), ptfwd: () => toPoint(1),
    lead: () => { setLead(LEADS.find((x) => x > lead) ?? 0, null); msg(`Jumps land ${lead}s before each step's time`); if (guided) goStep(gi); },
    mode: () => {
      guided = !guided;
      if (guided) gi = Math.max(0, order.findIndex((x) => x.i === cur)); else snapStep = { vid: v.id, i: cur };
      btn("mode").textContent = guided ? "🧭 Guided" : "▶ Free play";
      msg(guided ? "Guided: photos go to the step shown until you press Next" : "Free play: photos go to the step the video is on");
      keysHint(); paint();
    },
    mute: () => { muted = !muted; muted ? player.mute() : player.unMute(); btn("mute").textContent = muted ? "🔇" : "🔊"; },
  };
  bar.querySelectorAll("[data-m]").forEach((n) => (n.onclick = (e) => { e.currentTarget.blur(); act[n.dataset.m](); }));
  shield.addEventListener("click", () => snap());
  keysHint();
  btn("auto").textContent = `Auto-jump: ${autoJump ? "on" : "off"}`;
  btn("lead").textContent = `⏪ ${lead}s early`;
  const keys = (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) { if (e.key.toLowerCase() === "z") { e.preventDefault(); e.stopImmediatePropagation(); unsnap(); } return; }
    const k = e.key.toLowerCase();
    const step = () => (paused() ? (e.shiftKey ? 0.25 : 1) : e.shiftKey ? 1 : 5);
    const f = { " ": act.play, enter: snap, s: snap, d: act.next, a: act.prev, j: act.auto, n: () => snap(true), x: act.newmode, g: act.mode, p: act.play, k: act.play, arrowleft: () => act.back(step()), arrowright: () => act.fwd(step()),
      arrowup: act.prev, arrowdown: act.next, "[": () => toPoint(-1), "]": () => toPoint(1), m: act.mute, "-": () => setSpeed(sp + 1), _: () => setSpeed(sp + 1), "=": () => setSpeed(sp - 1), "+": () => setSpeed(sp - 1), z: unsnap, u: unsnap, escape: act.done }[k];
    if (!f) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (!e.repeat || k.startsWith("arrow")) f();
  };
  document.addEventListener("keydown", keys, true);
  manual = { vid: v.id };
  let tick;
  try {
    await makePlayer(v.id, { force: true, clean: true });
    smooth = false;
    const a = redoS ? steps.indexOf(redoS) : snapStep?.vid === v.id && steps[snapStep.i] ? snapStep.i : order[0].i; // start where you last pressed ▶, else the first step
    goStep(order.findIndex((x) => x.i === a), { go: true }); // the first step always jumps
    player.playVideo();
    tick = setInterval(paint, 250);
    await done;
  } finally {
    clearInterval(tick);
    document.removeEventListener("keydown", keys, true);
    manual = null;
    capturing = false;
    clearTimeout(msgT);
    ro.disconnect(); wrap.style.removeProperty("--barh");
    shield.remove(); bar.remove();
    wrap.classList.remove("capturing", "manual");
    if (capStream?.active) capStream.getTracks().forEach((t) => t.stop());
    await makePlayer(v.id, { force: true }); // back to the normal player
    renderBreakdown(); renderVideos();
    const nSteps = [...per.values()].filter((n) => n > 0).length, nNew = taken.filter((x) => x.made).length;
    toast(redoS && taken.length ? `📸 Step ${steps.indexOf(redoS) + 1} redone ✔ (↶ Undo puts the old photo back)` : taken.length ? `📸 ${taken.length} photo${taken.length === 1 ? "" : "s"} added to ${nSteps} step${nSteps === 1 ? "" : "s"}${nNew ? ` (${nNew} new, the AI is naming them)` : ""} ✔` : "No photos taken", 5000);
  }
}

// Which step a 📸 Snap frame belongs to. The step you pressed ▶ Play on wins until the video
// reaches the next step's start; otherwise the step whose start is the latest one before now
// (by time, not list order: steps aren't always listed in time order).
let snapStep = null; // {vid, i}: the step whose ▶ Play you last pressed
function snapTarget(vid, steps, t) {
  const starts = steps.map((s, i) => ({ i, t: +s.t || 0 }));
  const byTime = starts.filter((x) => x.t <= t + 1).sort((a, b) => b.t - a.t || b.i - a.i)[0]?.i ?? 0;
  if (snapStep?.vid !== vid || !steps[snapStep.i]) return byTime;
  const mine = +steps[snapStep.i].t || 0;
  const next = Math.min(...starts.filter((x) => x.t > mine + 1).map((x) => x.t));
  return t >= mine - 5 && t < next ? snapStep.i : byTime;
}

// While the video plays: which step it's on (the one a 📸 Snap frame goes to), under the player.
setInterval(() => {
  const el = $("#nowStep");
  if (!el || view !== "job" || !playerReady || !player?.getCurrentTime) return;
  const a = active();
  if (!a) return;
  const steps = a.data.steps || [];
  let t;
  try { t = player.getCurrentTime(); } catch { return; }
  if (!steps.length || !Number.isFinite(t)) return (el.innerHTML = "");
  const k = snapTarget(a.video.id, steps, t), s = steps[k];
  const html = `<span class="muted">${fmtTime(t)} · on</span> <b>step ${k + 1}: ${esc(s?.title || "(untitled)")}</b> <span class="muted">· 📸 goes here. Missed step? ➕📸 / ➕ Add step</span>`;
  if (el.innerHTML !== html) el.innerHTML = html;
}, 500);

// Adds a photo to step idx, taken at video time at: the step's main one if it has none yet, otherwise
// one more in its strip. Returns {n: the step's photo count, key, id (extra id, null = main)}.
async function addSnap(vid, idx, img, at) {
  const s = state.breakdowns[vid].data.steps[idx];
  let n = 1, key = shotKey(vid, idx), id = null;
  if (!goodShot(key)) { s.mt = +(+at).toFixed(1); await photoPut(key, img); }
  else {
    id = Date.now().toString(36) + Math.random().toString(36).slice(2, 4);
    (s.extra ||= []).push(id);
    (s.xt ||= {})[id] = +(+at).toFixed(1);
    key = extraKey(vid, idx, id);
    await photoPut(key, img);
    n = s.extra.length + 1;
  }
  delete s.miss;
  save();
  return { n, key, id };
}

// i = the step you pressed 📸 on (exact); none = the big 📸 Snap frame button (works it out).
// vid + el: snap from somewhere else, e.g. the clip playing in a pop-out (el = what to grab).
async function snapNow(i = null, { vid = null, el = null, asNew = false } = {}) {
  try {
    await ensureCapture();
    const { video: v, data: b } = vid ? state.breakdowns[vid] : active();
    if (asNew) {
      // ➕📸: a new step starting now, with this frame as its photo; you type what it is
      const c0 = grabPlayerFrame(el || undefined);
      if (isBlank(c0)) return toast("That frame is black – let the video play a second and try again");
      const now = Math.floor(el && clipTime != null ? clipTime : player.getCurrentTime());
      const at = stepSlot(b.steps || [], now);
      await addStep(v.id, at, { t: now, img: c0.toDataURL("image/jpeg", 0.9), quiet: true });
      return toast(`➕ New step ${at + 1} at ${fmtTime(now)} – type what it is`, 5000);
    }
    const idx = Number.isInteger(i) && b.steps?.[i] ? i : snapTarget(v.id, b.steps || [], player.getCurrentTime());
    // where in the video this frame is: the pop-out clip's time, else the main player's
    const at = +(el ? clipTime ?? b.steps[idx]?.t : player.getCurrentTime()) || 0;
    undoMark(`photo snapped to step ${idx + 1}`, v.id, [idx]);
    const c = grabPlayerFrame(el || undefined);
    if (isBlank(c)) return toast("That frame is black – let the video play a second and try again");
    const s = b.steps[idx];
    const { n } = await addSnap(v.id, idx, c.toDataURL("image/jpeg", 0.9), at);
    // Stay where you are (on the video), so you can snap again and again to build up a step.
    const y = scrollY;
    if (view === "bench") renderBench();
    else {
      const sh = $(`#step-${idx} .shot`);
      if (sh && state.active === v.id) sh.innerHTML = stepShot(v.id, s, idx); else renderBreakdown();
    }
    scrollTo(0, y);
    toast(`📸 ${n > 1 ? `Step ${idx + 1} has ${n} photos` : `Saved to step ${idx + 1}`}: ${s.title}`, 4000);
  } catch (e) {
    toast("Capture cancelled: " + e.message);
  }
}

/* ---------------- boot ---------------- */
function renderAll() {
  migrateCars();
  ensureInLibrary();
  renderGarage(); // catches a repair that was in progress before auto-save existed
  renderLibrary();
  renderSaved();
  renderProject();
  renderDiagnosis();
  renderVideos();
  renderParts();
  renderBreakdown();
  renderHome();
  paintJobMenuBtn();
  if (view === "bench") renderBench();
}

/* ---------------- views: Home (board) · Job page · Job player ("bench") · Cars · All jobs ----------------
   The URL hash keeps the view, so the back button / back swipe goes player → Job → Home. */
let view = "home";
const VIEWS = ["home", "job", "bench", "cars", "jobs"];
const hashView = () => { const h = location.hash.slice(1); return VIEWS.includes(h) ? h : "home"; };
function showView(v) {
  view = v;
  document.body.dataset.view = v;
  if (v === "home") renderHome();
  if (v === "job") refreshJobRates();
  if (v === "bench") renderBench(); // stays on the step and photo you left
  if (v === "cars") { $("#intake").open = true; renderGarage(); }
  if (v === "jobs") renderLibrary();
  if (v !== "bench") jpPause();
  closeJobMenu();
  const tab = v === "cars" ? "cars" : v === "job" || v === "bench" ? "job" : v === "home" ? "home" : "";
  document.querySelectorAll(".tabs [data-tab]").forEach((b) => b.setAttribute("aria-current", b.dataset.tab === tab ? "page" : "false"));
  paintJobMenuBtn();
  scrollTo({ top: 0 });
}
function go(v) {
  if (v === view && hashView() === v) return showView(v);
  history.pushState(null, "", v === "home" ? location.pathname + location.search : "#" + v);
  showView(v);
}
addEventListener("popstate", () => { closeSheet(); showView(hashView()); });
$("#spendBtn").onclick = () => { const b = $("#spendBtn"); if (!b.dataset.state && !b.classList.contains("hidden")) toast(b.title.replace(" Tap to refresh.", ""), 6000); loadSpend(); };
$("#loginBtn").onclick = async () => {
  if (!LOGGED_IN) { if (await login()) { toast("🔓 Logged in on this device"); bootSync(); } }
  else if (confirm("Log out on this device?")) logout();
};
$("#jobMenuBtn").onclick = () => openJobMenu();
// Job tab: the job you're in (player if it has steps), else the one to resume, else the job menu.
function goJob() {
  const lib = state.library || [];
  const cur = lib.find((p) => p.id === state.currentId);
  if (cur) return go(hasSteps(cur) || Object.keys(state.breakdowns || {}).length ? "bench" : "job");
  const p = menuJob();
  if (p) return openJob(p);
  if (lib.length) return openJobMenu();
  newRepair();
}
document.querySelectorAll(".tabs [data-tab]").forEach((b) => (b.onclick = () => (b.dataset.tab === "job" ? goJob() : go(b.dataset.tab))));

// migrate older saves (one video, photos in localStorage)
state.breakdowns ||= {};
if (state.breakdown && state.video) {
  state.breakdowns[state.video.id] = { video: state.video, data: state.breakdown, problem: state.problem?.name };
  state.active = state.video.id;
}
if (state.videos && !state.videoSets) state.videoSets = [{ problem: state.problem?.name || "Videos", videos: state.videos, at: Date.now() }];
delete state.videos;
const oldShots = state.shots || {};
delete state.breakdown; delete state.video; delete state.shots;

async function boot() {
  if (SHARE) return renderShare();
  view = hashView();
  document.body.dataset.view = view;
  loadIntake();
  try {
    await loadPhotos();
    for (const [vid, m] of Object.entries(oldShots)) for (const [i, img] of Object.entries(m)) await photoPut(shotKey(vid, i), img);
  } catch {
    toast("Photo storage unavailable in this browser");
  }
  renderAll();

  const cfg = await fetch("/api/config").then((r) => r.json()).catch(() => ({}));
  PW_REQUIRED = !!cfg.passwordRequired;
  LOGGED_IN = !!cfg.loggedIn || !cfg.passwordRequired;
  // older versions saved the password on the device: swap it for the login cookie, silently
  if (!LOGGED_IN && pwHeader()) LOGGED_IN = await tryLogin(pwHeader()).catch(() => false);
  updateLoginBtn();
  SYNC_ON = !!cfg.sync;
  if (cfg.sync && !LOGGED_IN) return notSyncing(); // everything works on this device; 🔑 to sync
  if (!cfg.sync) return;
  await bootSync();
}

// Pull the cloud copy (or push ours) and photos. A wrong saved password asks again (up to 3 times)
// instead of failing until a reload.
async function bootSync() {
  if (!SYNC_ON) return;
  try {
    const remote = await req("GET", "/api/sync");
    SYNC = true;
    setSyncBadge("☁️ Synced");
    if (remote.state && (remote.state.updatedAt || 0) > (state.updatedAt || 0)) {
      // the cloud copy is newer (made on another device) – use it, keeping photos only this device has
      takeRemote(remote.state);
      if (state.videos && !state.videoSets) state.videoSets = [{ problem: state.problem?.name || "Videos", videos: state.videos, at: Date.now() }];
      delete state.videos;
      keepMerged();
      loadIntake();
    } else if (state.updatedAt) {
      mergePhotoRefs(state, remote.state); // and keep photos only the cloud has
      keepMerged();
      await pushState();
    }
    // first time on this device: upload any photos made before sync existed
    if (!localStorage.getItem("photosUploaded")) {
      Object.keys(photos).forEach((k) => pending.add(k));
      localStorage.setItem("photosUploaded", "1");
    }
    for (const k of pending) uploadPhoto(k);
    renderAll();
    syncPhotos();
  } catch (e) {
    if (e.status === 401) notSyncing();
  }
}
boot().finally(openLink);

// Coming back to the app (switched from another device or app): pick up newer changes from the cloud,
// such as the Workbench step and photo you left off on elsewhere. Skipped while our own change waits to upload.
let hiddenAt = 0;
document.addEventListener("visibilitychange", async () => {
  if (document.hidden) return void (hiddenAt = Date.now());
  if (!SYNC || SHARE || Date.now() - hiddenAt < 15000 || pushWaiting) return;
  try {
    const remote = await req("GET", "/api/sync");
    if (!remote.state || (remote.state.updatedAt || 0) <= (state.updatedAt || 0)) return;
    takeRemote(remote.state);
    loadIntake();
    renderAll();
    if (view === "home") renderHome();
  } catch {}
});

/* ---------------- deep links (from jdash, a calendar event, a bookmark) ---------------- */
// ?job=<library id>            opens that saved job
// ?part=<part>[&car=<car>]     opens that car's job for the part if there is one, else starts Replace a part
// car is a saved car's id, nickname, or words from "year make model" ("Taurus", "2004 Ford Taurus").
const words = (s = "") => String(s).toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter(Boolean)
  .map((w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w));
const partKey = (s = "") => words(s).filter((w) => !["replace", "replacing", "fix", "fixing", "the", "a", "my", "new"].includes(w)).join(" ");

function findCar(q) {
  const cars = state.cars || [];
  if (!q) return selectedCar() || (cars.length === 1 ? cars[0] : null);
  const byId = cars.find((c) => c.id === q);
  if (byId) return byId;
  const want = words(q);
  return cars.find((c) => { const have = words([c.nick, c.year, c.make, c.model].join(" ")); return want.every((w) => have.includes(w)); }) || null;
}

function findJob(part, car) {
  const key = partKey(part);
  if (!key) return null;
  const jobs = (state.library || []).filter((p) => !car || p.carId === car.id);
  const exact = (p) => partKey(p.snapshot?.part) === key || partKey(p.title) === key;
  const loose = (p) => { const have = partKey(p.title).split(" "); return key.split(" ").every((w) => have.includes(w)); };
  const open = (p) => p.status !== "fixed";
  return jobs.find((p) => exact(p) && open(p)) || jobs.find(exact) || jobs.find((p) => loose(p) && open(p)) || null;
}

function openLink() {
  if (SHARE) return;
  const q = new URLSearchParams(location.search);
  const job = q.get("job"), part = (q.get("part") || "").trim();
  if (!job && !part) return;
  history.replaceState(null, "", location.pathname); // a reload doesn't start it again
  if (job) {
    const p = (state.library || []).find((x) => x.id === job);
    return p ? openProject(p) : toast("That job isn't in your Library on this device yet");
  }
  const car = findCar(q.get("car"));
  if (q.get("car") && !car) toast(`No saved car matches “${q.get("car")}”`);
  const hit = findJob(part, car);
  if (hit) return openProject(hit);
  state.tab = "replace";
  go("job");
  if (car && car.id !== state.carId) selectCar(car.id);
  renderGarage();
  $("#intake").open = true;
  $("#part").value = part;
  if (!car) return toast("Pick the car, then tap Find videos"), $("#intake").scrollIntoView({ behavior: "smooth" });
  $("#replaceBtn").click();
}

// coming back to the tab (e.g. after using another device): pull newer cloud data
document.addEventListener("visibilitychange", async () => {
  if (document.hidden || !SYNC || SHARE) return;
  try {
    const remote = await req("GET", "/api/sync");
    if (remote.state && (remote.state.updatedAt || 0) > (state.updatedAt || 0)) {
      const activeEl = document.activeElement?.id;
      if (activeEl === "notes" || activeEl === "symptoms" || document.activeElement?.closest?.("#parts")) return; // don't yank the page while typing
      takeRemote(remote.state);
      loadIntake();
      renderAll();
      syncPhotos();
      toast("☁️ Updated from your other device");
    }
  } catch {}
});
