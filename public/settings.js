// Settings: the ⚙ button (top right). It's the Legible reader's flip-out panel with "AI models" added
// on top: each AI job runs in one of three modes, Cheap / Balanced / Best. Cheap is the tested default
// and always does the job; Balanced and Best use smarter, pricier models of the same family (the
// server picks them: GET /api/models says which). Modes live in state.modes ({job: mode}) and sync with
// your other devices; api() in app.js sends the job's mode with each call. Text/theme settings below
// are Legible's own.
//
// The Legible bundle is generated (don't edit it), so this patches its shadow DOM after each render:
// gear icon instead of "Aa", title "Settings", and a <slot> that shows #aiSettings at the top.

const AI_JOBS = [
  { key: "chat", label: "Diagnosis & questions", what: "Finds likely problems and answers your questions.", kind: "text" },
  { key: "search", label: "Finding videos", what: "Searches YouTube and ranks the repair videos.", kind: "text" },
  { key: "video", label: "Reading a video's steps", what: "Watches the video and writes each step and its time.", kind: "video" },
  { key: "photo", label: "Picking step photos", what: "Looks at frames from the video and picks the one that shows the part. YouTube only shares small preview frames, so a smarter mode picks better but can't make them sharper (🖥 Sharper on a computer takes full-size ones).", kind: "photo" },
  { key: "parts", label: "Parts & prices", what: "Lists parts and rough price ranges.", kind: "text" },
  { key: "steps", label: "Matching steps across videos", what: "Lines up the same step in different videos (job player).", kind: "text" },
];
// 🔍 Thorough photos (PR 43) is parked: Jeremy (2026-12-05) asked to hide it and keep the code for later.
// true brings back the Settings switch, and app.js only uses state.thorough while this is true.
const THOROUGH_ON = false;
const MODE_NAMES = [["cheap", "Cheap"], ["balanced", "Balanced"], ["best", "Best"]];

let MODELS = null; // {modes: {kind: {cheap, balanced, best: {id, name, inp, out}}}, listOk} from GET /api/models
let modelsErr = "";
let photoOnce = ""; // one-off photo mode picked in a video's 📸 banner ("" = the Settings choice)

const GEAR = `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>`;

const shortName = (name) => String(name || "").replace(/^[^:]{1,30}:\s*/, "");
const jobMode = (key) => state.modes?.[key] || "cheap";
const modeLabel = (mode) => MODE_NAMES.find((x) => x[0] === mode)[1];
function modeInfo(kind, mode) {
  const m = MODELS?.modes?.[kind]?.[mode];
  if (!m) return "";
  const thinks = m.effort && m.effort !== "low" ? ", thinking harder" : "";
  return `${shortName(m.name)}${thinks}${m.inp == null ? "" : ` · $${m.inp} in / $${m.out} out per million tokens`}`;
}
// Three pills. data-mode-job says which job; data-once marks the 📸 banner's one-off picker.
const modePills = (job, cur, once) => `<div class="row mode-pills" role="group" aria-label="${esc(job.label)}">${MODE_NAMES.map(([m, l]) =>
  `<button class="chip" data-mode="${m}" data-mode-job="${job.key}"${once ? " data-once" : ""} aria-pressed="${m === cur}">${l}</button>`).join("")}</div>`;

function renderAiSettings() {
  const box = document.getElementById("aiSettings");
  if (!box) return;
  const nUp = AI_JOBS.filter((j) => jobMode(j.key) !== "cheap").length;
  box.innerHTML = `<h3 class="set-h">AI models</h3>
    <p class="set-note">Cheap does every job and costs least. If a job comes out bad, switch it to Balanced or Best: smarter, slower and pricier. Your choices sync to your other devices.</p>
    ${modelsErr ? `<p class="set-note">⚠️ ${esc(modelsErr)}</p>` : ""}
    ${AI_JOBS.map((j) => `<div class="set-job"><b>${esc(j.label)}</b><span class="set-what">${esc(j.what)}</span>
      ${modePills(j, jobMode(j.key))}<span class="set-what">${esc(modeInfo(j.kind, jobMode(j.key)))}</span></div>`).join("")}
    ${nUp ? `<button class="quiet" id="modesReset">Put every job back on Cheap</button>` : ""}
    ${THOROUGH_ON ? `<div class="set-job"><b>🔍 Thorough photos</b><span class="set-what">For 🖥 Sharper on a computer. Instead of a few frames per step, it takes one every second over the whole stretch where the step happens (about 35). A cheap AI shortlists the best 5 and the photo AI above picks the one. Slower (the video plays through each stretch) and a few cents more per video.</span>
      <div class="row mode-pills" role="group" aria-label="Thorough photos"><button class="chip" data-thorough="0" aria-pressed="${!state.thorough}">Off</button><button class="chip" data-thorough="1" aria-pressed="${!!state.thorough}">On</button></div></div>` : ""}
    <h3 class="set-h set-sep">Text &amp; display</h3>`;
  const r = document.getElementById("modesReset");
  if (r) r.onclick = () => { state.modes = {}; save(); renderAiSettings(); fillModePickers(); toast("Every AI job is back on Cheap"); };
  box.querySelectorAll("[data-thorough]").forEach((b) => (b.onclick = () => {
    if (b.dataset.thorough === "1") state.thorough = true; else delete state.thorough;
    save(); renderAiSettings();
    if (typeof renderBreakdown === "function") renderBreakdown();
    toast(state.thorough ? "🔍 Thorough photos on: 🖥 Sharper now checks a frame every second" : "🔍 Thorough photos off");
  }));
}

// Tap a mode: in Settings it sets that job's mode; in the 📸 banner (data-once) it's for this page only.
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-mode]");
  if (!b) return;
  const job = AI_JOBS.find((j) => j.key === b.dataset.modeJob);
  const mode = b.dataset.mode;
  if (b.hasAttribute("data-once")) {
    photoOnce = mode === jobMode(job.key) ? "" : mode;
    toast(photoOnce ? `Photos on this page: ${modeLabel(mode)}` : `Photos use your Settings choice (${modeLabel(mode)}) again`);
  } else {
    const m = (state.modes ||= {});
    if (mode === "cheap") delete m[job.key]; else m[job.key] = mode;
    save();
    renderAiSettings();
  }
  fillModePickers();
});

// One-off pickers elsewhere in the app: <div data-modes="photo">.
function fillModePickers() {
  document.querySelectorAll("[data-modes]").forEach((d) => {
    const job = AI_JOBS.find((j) => j.key === d.dataset.modes);
    const cur = photoOnce || jobMode(job.key);
    d.innerHTML = modePills(job, cur, true) + `<span class="set-what">${esc(modeInfo(job.kind, cur))}${photoOnce ? " · this page only" : ""}</span>`;
  });
}

async function loadModels(force) {
  if (MODELS && !force) return MODELS;
  try {
    const res = await fetch("/api/models");
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) throw new Error("Log in (🔑 at the top) to see which model each mode uses.");
    if (!res.ok || data.error) throw new Error(data.error || `Couldn't load the model list (${res.status})`);
    MODELS = data;
    modelsErr = data.listOk ? "" : "Couldn't read OpenRouter's model list just now, so Balanced and Best run on the Cheap model until it can.";
  } catch (e) { modelsErr = e.message; }
  renderAiSettings();
  fillModePickers();
  return MODELS;
}

// Legible panel → Settings (loads before app.js, which calls fillModePickers/loadModels)
(function setupSettings() {
  const lr = document.querySelector("legible-reader");
  if (!lr) return;
  const box = Object.assign(document.createElement("div"), { id: "aiSettings", slot: "top" });
  lr.append(box);
  const patch = () => {
    const r = lr.shadowRoot;
    if (!r) return;
    const aa = r.querySelector(".aa");
    if (aa && !aa.dataset.gear) {
      aa.dataset.gear = "1";
      aa.innerHTML = GEAR;
      aa.setAttribute("aria-label", "Settings");
      aa.title = "Settings";
      aa.style.cssText = "display:flex;align-items:center;justify-content:center;padding:0";
      aa.addEventListener("click", () => { if (!MODELS) loadModels(); });
    }
    const panel = r.querySelector(".panel");
    if (panel) panel.setAttribute("aria-label", "Settings");
    const h2 = r.querySelector(".hdr h2");
    if (h2 && h2.textContent !== "Settings") h2.textContent = "Settings";
    const close = r.querySelector("[data-act=close]");
    if (close) close.setAttribute("aria-label", "Close settings");
    const hdr = r.querySelector(".hdr");
    if (hdr && !r.querySelector("slot[name=top]")) hdr.after(Object.assign(document.createElement("slot"), { name: "top" }));
  };
  // The Legible module runs after every classic script (app.js included), so state/esc/save exist here.
  customElements.whenDefined("legible-reader").then(() => {
    patch();
    new MutationObserver(patch).observe(lr.shadowRoot, { childList: true });
    renderAiSettings();
  });
})();
