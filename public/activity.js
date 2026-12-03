/* ---------------- AI activity meter (top right) ----------------
   Every AI job the app starts (diagnose, videos, reading a video's steps, screenshots, prices,
   matching steps…) is listed here with its status, so pressing several buttons at once never
   leaves you guessing. The meter shows how many are running; tap it for the list. Failed jobs
   stay until you retry or dismiss them; finished ones fade out after a few seconds.

   track(label, run, { retry }) runs run(task) and returns its result (errors are re-thrown).
   task.set("3/12 steps") updates the line under the label while it runs. */
const aiTasks = [];
let aiSeq = 0, aiPanelOpen = false, aiTick = null;
const DONE_LINGER_MS = 8000;
const aiEsc = (s = "") => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function track(label, run, { retry } = {}) {
  const task = { id: ++aiSeq, label, detail: "", status: "running", t0: Date.now(), error: "", retry };
  task.set = (detail) => { task.detail = detail; tickAi(); };
  // a new try replaces an old failed one with the same name
  for (let k = aiTasks.length - 1; k >= 0; k--) if (aiTasks[k].status === "failed" && aiTasks[k].label === label) aiTasks.splice(k, 1);
  aiTasks.unshift(task);
  paintAi();
  return Promise.resolve()
    .then(() => run(task))
    .then((r) => {
      task.status = "done";
      task.t1 = Date.now();
      task.detail = "";
      setTimeout(() => { if (task.status === "done") dropAi(task.id); }, DONE_LINGER_MS);
      paintAi();
      return r;
    }, (e) => {
      task.status = "failed";
      task.t1 = Date.now();
      task.error = e?.message || String(e);
      paintAi();
      throw e;
    });
}

function dropAi(id) {
  const k = aiTasks.findIndex((t) => t.id === id);
  if (k >= 0) aiTasks.splice(k, 1);
  paintAi();
}

function retryAi(id) {
  const t = aiTasks.find((x) => x.id === id);
  if (!t?.retry) return;
  t.retry(); // starts a fresh tracked task (first, so the list doesn't empty and close)
  dropAi(id);
}

const aiLive = (t) => `${t.detail || "Working…"} · ${aiSecs(t)}s`;
function tickAi() {
  if (!aiPanelOpen) return;
  aiTasks.forEach((t) => { const n = document.querySelector(`[data-ai-live="${t.id}"]`); if (n && t.status === "running") n.textContent = aiLive(t); });
}
const aiSecs = (t) => Math.max(0, Math.round(((t.t1 || Date.now()) - t.t0) / 1000));

function paintAi() {
  let btn = document.getElementById("aiMeter");
  if (!btn) {
    document.body.insertAdjacentHTML("beforeend", `
      <button id="aiMeter" class="hidden" aria-haspopup="dialog" aria-expanded="false"></button>
      <div id="aiPanel" class="hidden" role="dialog" aria-label="What the AI is doing"></div>`);
    btn = document.getElementById("aiMeter");
    btn.onclick = () => { aiPanelOpen = !aiPanelOpen; paintAi(); };
    document.getElementById("aiPanel").onclick = (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      if (b.dataset.aiRetry) retryAi(+b.dataset.aiRetry);
      else if (b.dataset.aiDrop) dropAi(+b.dataset.aiDrop);
      else if (b.dataset.aiClose !== undefined) { aiPanelOpen = false; paintAi(); }
      else if (b.dataset.aiClear !== undefined) { aiTasks.filter((t) => t.status !== "running").forEach((t) => dropAi(t.id)); }
    };
    document.addEventListener("pointerdown", (e) => {
      if (aiPanelOpen && !e.target.closest("#aiPanel, #aiMeter")) { aiPanelOpen = false; paintAi(); }
    });
  }
  const panel = document.getElementById("aiPanel");
  const running = aiTasks.filter((t) => t.status === "running").length;
  const failed = aiTasks.filter((t) => t.status === "failed").length;
  if (!aiTasks.length) aiPanelOpen = false;
  btn.classList.toggle("hidden", !aiTasks.length);
  document.body.classList.toggle("has-ai", aiTasks.length > 0);
  btn.dataset.state = running ? "running" : failed ? "failed" : "done";
  btn.setAttribute("aria-expanded", String(aiPanelOpen));
  btn.setAttribute("aria-label", `AI: ${running} running${failed ? `, ${failed} failed` : ""}. Show list`);
  btn.innerHTML = running
    ? `<span class="spinner"></span><span class="ai-lbl">AI </span><b>${running}</b>${failed ? `<span class="ai-bad">⚠${failed}</span>` : ""}`
    : failed ? `⚠<span class="ai-lbl"> AI</span> <b>${failed}</b>` : `✓<span class="ai-lbl"> AI</span>`;

  panel.classList.toggle("hidden", !aiPanelOpen);
  if (aiPanelOpen) {
    panel.innerHTML = `
      <div class="ai-head"><b class="grow">AI tasks</b><span class="muted">${running} running${failed ? ` · ${failed} failed` : ""}</span><button class="ghost" data-ai-close aria-label="Close">✕</button></div>
      <ul class="ai-list">${aiTasks.map((t) => `
        <li class="ai-row ${t.status}">
          <span class="ai-ico">${t.status === "running" ? `<span class="spinner"></span>` : t.status === "done" ? "✓" : "⚠"}</span>
          <div class="ai-txt">
            <div>${aiEsc(t.label)}</div>
            <div class="muted">${t.status === "running" ? `<span data-ai-live="${t.id}">${aiEsc(aiLive(t))}</span>` : t.status === "done" ? `Done in ${aiSecs(t)}s` : `Failed: ${aiEsc(t.error)}`}</div>
          </div>
          ${t.status === "failed" ? `${t.retry ? `<button class="primary" data-ai-retry="${t.id}">↻ Retry</button>` : ""}<button class="ghost" data-ai-drop="${t.id}" aria-label="Dismiss">✕</button>` : ""}
        </li>`).join("")}</ul>
      ${aiTasks.some((t) => t.status !== "running") ? `<div class="ai-foot"><button class="quiet" data-ai-clear>Clear finished</button></div>` : ""}`;
  }
  // keep the seconds counting while anything runs (text only, so taps on the list never miss)
  if (running && !aiTick) aiTick = setInterval(tickAi, 1000);
  if (!running && aiTick) { clearInterval(aiTick); aiTick = null; }
}
