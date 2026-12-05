// Settings: the ⚙ button (top right). It's the Legible reader's flip-out panel with "AI models" added
// on top: pick the model for each AI job, so a job the default does badly can get a smarter one.
// Picks live in state.models ({job: OpenRouter model id}) and sync with your other devices; api() in
// app.js sends the pick with each call. The text/theme settings below it are Legible's own.
//
// The Legible bundle is generated (don't edit it), so this patches its shadow DOM after each render:
// gear icon instead of "Aa", title "Settings", and a <slot> that shows #aiSettings at the top.

const AI_JOBS = [
  { key: "chat", label: "Diagnosis & questions", what: "Finds likely problems and answers your questions.", env: "MODEL" },
  { key: "search", label: "Finding videos", what: "Searches YouTube and ranks the repair videos.", env: "MODEL" },
  { key: "video", label: "Reading a video's steps", what: "Watches the video and writes each step and its time. Needs a model that can watch video.", env: "VIDEO_MODEL", need: "vid" },
  { key: "photo", label: "Picking step photos", what: "Looks at frames from the video and picks the one that shows the part. Needs a model that reads images.", env: "PHOTO_MODEL", need: "img" },
  { key: "parts", label: "Parts & prices", what: "Lists parts and rough price ranges.", env: "MODEL" },
  { key: "steps", label: "Matching steps across videos", what: "Lines up the same step in different videos (Workbench).", env: "MODEL" },
];
// Keeps the lists short enough to scroll on an iPad: the big labs only.
const MODEL_LABS = ["anthropic", "openai", "google", "x-ai", "deepseek", "qwen", "moonshotai", "mistralai", "meta-llama", "z-ai"];
const LAB_NAME = { anthropic: "Anthropic", openai: "OpenAI", google: "Google", "x-ai": "xAI", deepseek: "DeepSeek", qwen: "Qwen", moonshotai: "Moonshot", mistralai: "Mistral", "meta-llama": "Meta", "z-ai": "Z.ai" };

let MODELS = null; // {defaults, models} from GET /api/models
let modelsErr = "";
let photoOnce = ""; // one-off photo model picked in a video's 📸 banner ("" = the Settings choice)

const GEAR = `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>`;

const modelById = (id) => MODELS?.models.find((m) => m.id === id);
const shortName = (id) => (modelById(id)?.name || id || "").replace(/^[^:]{1,30}:\s*/, "");
const price = (m) => (m.inp == null ? "" : !m.inp && !m.out ? " · free" : ` · $${m.inp} in / $${m.out} out`);

// <option>s for one job: "" = the server default, then the big labs' models, priciest first in each lab.
function modelOptions(job, current, firstLabel) {
  const fits = (MODELS?.models || []).filter((m) => MODEL_LABS.includes(m.id.split("/")[0]) && (!job.need || m[job.need]));
  const groups = MODEL_LABS.map((lab) => [lab, fits.filter((m) => m.id.startsWith(lab + "/")).sort((a, b) => (b.out || 0) - (a.out || 0))]).filter(([, l]) => l.length);
  const opt = (m) => `<option value="${esc(m.id)}" ${m.id === current ? "selected" : ""}>${esc(shortName(m.id))}${price(m)}</option>`;
  const missing = current && !fits.some((m) => m.id === current) ? `<option value="${esc(current)}" selected>${esc(current)}</option>` : "";
  return `<option value="" ${current ? "" : "selected"}>${esc(firstLabel)}</option>${missing}` +
    groups.map(([lab, l]) => `<optgroup label="${esc(LAB_NAME[lab] || lab)}">${l.map(opt).join("")}</optgroup>`).join("");
}
const jobDefault = (job) => MODELS?.defaults?.[job.env] || "";

function renderAiSettings() {
  const box = document.getElementById("aiSettings");
  if (!box) return;
  const picks = state.models || {};
  const nPicked = AI_JOBS.filter((j) => picks[j.key]).length;
  box.innerHTML = `<h3 class="set-h">AI models</h3>
    <p class="set-note">If a job comes out bad, pick a smarter model for it here. Smarter usually costs more: prices are per million tokens. Your picks sync to your other devices.</p>
    ${!MODELS ? `<p class="set-note">${modelsErr ? `⚠️ ${esc(modelsErr)}` : "Loading models…"}</p>` : AI_JOBS.map((j) => `
      <label class="set-job"><b>${esc(j.label)}</b><span class="set-what">${esc(j.what)}</span>
        <select data-job="${j.key}">${modelOptions(j, picks[j.key] || "", `Default · ${shortName(jobDefault(j))}`)}</select></label>`).join("")}
    ${nPicked ? `<button class="quiet" id="modelsReset">Put all ${nPicked === 1 ? "back" : `${nPicked} back`} to default</button>` : ""}
    <h3 class="set-h set-sep">Text &amp; display</h3>`;
  box.querySelectorAll("select[data-job]").forEach((s) => (s.onchange = () => {
    const m = (state.models ||= {});
    if (s.value) m[s.dataset.job] = s.value; else delete m[s.dataset.job];
    save();
    renderAiSettings();
    fillModelSelects();
    toast(`${AI_JOBS.find((j) => j.key === s.dataset.job).label}: ${s.value ? shortName(s.value) : "default"}`);
  }));
  const r = document.getElementById("modelsReset");
  if (r) r.onclick = () => { state.models = {}; save(); renderAiSettings(); fillModelSelects(); toast("All AI jobs back to the default model"); };
}

// One-off pickers elsewhere in the app: <select data-models="photo">. First option = the Settings choice.
function fillModelSelects() {
  document.querySelectorAll("select[data-models]").forEach((s) => {
    const job = AI_JOBS.find((j) => j.key === s.dataset.models);
    const set = state.models?.[job.key] || jobDefault(job);
    s.innerHTML = modelOptions(job, photoOnce, `Settings choice · ${set ? shortName(set) : "default"}`);
    s.disabled = !MODELS;
  });
}

async function loadModels(force) {
  if (MODELS && !force) return MODELS;
  try {
    const res = await fetch("/api/models");
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) throw new Error("Log in (🔑 at the top) to choose models.");
    if (!res.ok || data.error) throw new Error(data.error || `Couldn't load the model list (${res.status})`);
    MODELS = data; modelsErr = "";
  } catch (e) { modelsErr = e.message; }
  renderAiSettings();
  fillModelSelects();
  return MODELS;
}

// Legible panel → Settings (loads before app.js, which calls fillModelSelects/loadModels)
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
