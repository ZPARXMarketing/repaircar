// Car Repair Helper - Workbench with synced video steps
// One shared list of "Job steps" for the job. Each job step points at the matching step (and so the
// timestamp) in every video that shows it. On a step you can flip through the frames of the current
// video, see the same step in the other videos, compare them side by side and switch ("Use").
//   state.jobSteps = {sig, steps:[{title, detail, tools, refs:[{vid, s, tip}]}]}   s = that video's step index
//   state.bench    = {i (current job step), vid (preferred video), done:[job step indexes], at}
//   state.fav / state.rate (app.js): the favorite video is the default; ratings order the other videos.
// Opening the Workbench never calls the AI: it shows the current video's own steps. With two or more
// videos, "🔗 Sync other videos" runs /api/jobsteps (one cheap text-AI pass) to match them into one
// list. The result is kept; if a video's steps are added or removed it offers "Sync again".
// Loaded before app.js; only defines functions.

// Where you are is kept in state.bench (saved with the job, so it syncs to your other devices):
//   bench.fr   = {"<video>|<step>": frame}  the frame you flipped to, per video, per step
//   bench.last = {"<video>": step}           the step you were on in each video (before syncing)
const frKey = (vid, i) => `${vid}|${i}`;
function benchFrameOf(vid, i) { return state.bench?.fr?.[frKey(vid, i)]; }
function setBenchFrame(vid, i, k) {
  const b = (state.bench ||= { i: 0, done: [] });
  b.fr ||= {};
  b.fr[frKey(vid, i)] = k;
  const keys = Object.keys(b.fr);
  if (keys.length > 300) keys.slice(0, keys.length - 300).forEach((x) => delete b.fr[x]); // keep it small
  b.at = Date.now();
}
let benchSyncing = null; // promise while /api/jobsteps runs
let benchErr = ""; // last sync error (steps fall back to one video)
let benchErrSig = ""; // which set of videos that error was for
let benchListMode = "job"; // step list sheet: "job" steps or the current "video" only

// Videos that have steps, in watch order. "How to check" videos are left out unless that's all there is.
function benchVideos() {
  const bds = state.breakdowns || {};
  const order = (state.videoSets || []).flatMap((x) => x.videos.map((v) => v.id));
  let ids = Object.keys(bds).filter((id) => bds[id]?.data?.steps?.length);
  const fix = ids.filter((id) => !/^how to check/i.test(bds[id].problem || ""));
  if (fix.length) ids = fix;
  const rank = (id) => (order.includes(id) ? order.indexOf(id) : 999);
  return ids.sort((a, b) => rank(a) - rank(b));
}
// "v2": job steps matched before the second matching pass get matched again.
const benchSig = (ids) => "v2|" + ids.map((id) => `${id}:${state.breakdowns[id].data.steps.length}`).join(",");
const vStep = (vid, s) => state.breakdowns[vid]?.data?.steps?.[s];
const vTitle = (vid) => state.breakdowns[vid]?.video || {};
const vNum = (vid) => benchVideos().indexOf(vid) + 1;
const refsIn = (step, vid) => (step?.refs || []).filter((r) => r.vid === vid).sort((a, b) => a.s - b.s);

function singleVideoSteps(vid, sig) {
  return { sig, steps: state.breakdowns[vid].data.steps.map((s, i) => ({ title: s.title, detail: s.detail, tools: [], refs: [{ vid, s: i, tip: "" }] })) };
}

// The video whose own steps are shown before syncing: the one you picked, your ♥ favorite, or the best rated.
function soloVid() {
  const ids = benchVideos();
  const pref = state.bench?.vid;
  if (pref && ids.includes(pref)) return pref;
  if (state.fav && ids.includes(state.fav)) return state.fav;
  return byRating(ids)[0] || ids[0];
}
// Synced = a matched list for exactly these videos (a list made from one video doesn't count).
const isMulti = (js) => !!js?.steps?.some((st) => new Set((st.refs || []).map((r) => r.vid)).size > 1) || !!js?.synced;
const benchSynced = () => isMulti(state.jobSteps) && state.jobSteps.sig === benchSig(benchVideos());
const benchStale = () => isMulti(state.jobSteps) && !benchSynced(); // synced before, videos changed since

// Runs only when you tap "Sync other videos" (or Sync again / Try again).
function startSync() {
  const ids = benchVideos();
  if (ids.length < 2 || benchSyncing) return;
  const sig = benchSig(ids);
  benchErr = "";
  const t0 = Date.now();
  benchSyncing = track("🔗 Matching steps across your videos", () => api("/api/jobsteps", {
    car: state.car,
    job: projectTitle(),
    videos: ids.map((id) => ({ id, title: vTitle(id).title, channel: vTitle(id).channel, steps: state.breakdowns[id].data.steps.map((s) => ({ t: s.t, title: s.title, detail: s.detail })) })),
  }, { timeout: 240000 }), { retry: () => startSync() })
    .then((r) => setJobSteps({ sig, synced: true, steps: r.steps }))
    .catch((e) => {
      // AI didn't answer: line the videos up by their step names instead, so Compare still works.
      const local = localMatch(ids);
      if (local) { setJobSteps({ sig, synced: true, approx: true, steps: local }); toast(`AI comparison failed (${e.message}). Matched the videos by step names instead; tap 🔄 Re-compare to try the AI again.`, 9000); }
      else { benchErr = e.message; benchErrSig = sig; }
    })
    .finally(() => { benchSyncing = null; if (view === "bench") renderBench(); });
  benchSyncing.t0 = t0;
  renderBench();
}

// Fallback matching without AI: the video with the most steps is the backbone; every other video's
// steps attach (in order) to the backbone step whose words overlap most.
const stepWords = (s) => new Set(`${s.title} ${s.detail || ""}`.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w)));
const STOP = new Set("the and then with from this that your you for off out into onto remove install new old use using make sure it's its are was".split(" "));
function localMatch(ids) {
  const vs = ids.map((id) => ({ id, steps: state.breakdowns[id]?.data?.steps || [] })).filter((v) => v.steps.length);
  if (vs.length < 2) return null;
  const base = [...vs].sort((a, b) => b.steps.length - a.steps.length)[0];
  const out = base.steps.map((s, i) => ({ title: s.title, detail: s.detail, tools: [], refs: [{ vid: base.id, s: i, tip: "" }] }));
  const bw = base.steps.map(stepWords);
  for (const v of vs) {
    if (v === base) continue;
    let from = 0;
    v.steps.forEach((s, k) => {
      const w = stepWords(s);
      let best = -1, score = 0;
      for (let j = from; j < bw.length; j++) {
        let n = 0; w.forEach((x) => bw[j].has(x) && n++);
        const sc = n / Math.max(1, Math.min(w.size, bw[j].size));
        if (sc > score) { score = sc; best = j; }
      }
      if (best >= 0 && score >= 0.34 && !out[best].refs.some((r) => r.vid === v.id)) { out[best].refs.push({ vid: v.id, s: k, tip: "" }); from = best; }
    });
  }
  return out;
}

// Videos in this job's lists that never had their steps read (so the Workbench can't compare them).
function jobVideosUnread() {
  const have = new Set(Object.keys(state.breakdowns || {}));
  const seen = new Set();
  return (state.videoSets || []).flatMap((set) => set.videos.map((v) => ({ v, problem: set.problem })))
    .filter(({ v, problem }) => !have.has(v.id) && !/^how to check/i.test(problem || "") && !seen.has(v.id) && seen.add(v.id))
    .slice(0, Math.max(0, 8 - benchVideos().length));
}
async function readMoreVideos(btn) {
  const list = jobVideosUnread();
  for (const { v, problem } of list) {
    state.problem = (state.diagnosis?.problems || []).find((p) => p.name === problem) || state.problem || { name: problem };
    await getBreakdown(v, null);
    if (view === "bench") renderBench();
  }
  if (benchVideos().length > 1 && view === "bench") startSync();
}

// A matched list that came back broken (e.g. everything lumped into one or two job steps, or most of
// the video steps left out) is replaced by matching on step names. Every video step that's still not
// in the list is added as its own step, after the step holding that video's step before it.
function checkJobSteps(js, ids) {
  const ok = (r) => ids.includes(r.vid) && vStep(r.vid, r.s);
  let steps = (js.steps || []).map((st) => ({ ...st, refs: (st.refs || []).filter(ok) })).filter((st) => st.refs.length);
  const longest = Math.max(...ids.map((id) => state.breakdowns[id].data.steps.length));
  let approx = js.approx;
  if (steps.length < Math.min(longest, Math.max(3, Math.ceil(longest * 0.35)))) {
    const local = localMatch(ids);
    if (local) { steps = local; approx = true; }
  }
  for (const id of ids) {
    const n = state.breakdowns[id].data.steps.length;
    for (let k = 0; k < n; k++) {
      if (steps.some((st) => st.refs.some((r) => r.vid === id && r.s === k))) continue;
      let at = -1;
      for (let p = k - 1; p >= 0 && at < 0; p--) at = steps.findIndex((st) => st.refs.some((r) => r.vid === id && r.s === p));
      const vs = vStep(id, k);
      steps.splice(at + 1, 0, { title: vs.title, detail: vs.detail, tools: [], refs: [{ vid: id, s: k, tip: "" }] });
    }
  }
  return { ...js, steps, approx, checked: true };
}

// Keep your place: the step you were on (and the ones you ticked) carry over to the matched list.
function setJobSteps(js) {
  const before = benchSteps();
  state.bench ||= { i: 0, done: [] };
  const b = state.bench;
  const toNew = (k) => {
    const r = before[k]?.refs?.[0];
    return r ? js.steps.findIndex((st) => st.refs.some((x) => x.vid === r.vid && x.s === r.s)) : -1;
  };
  const i = toNew(b.i || 0);
  b.done = [...new Set((b.done || []).map(toNew).filter((k) => k >= 0))];
  state.jobSteps = js = checkJobSteps(js, benchVideos());
  b.i = Math.max(0, Math.min(i >= 0 ? i : b.i || 0, js.steps.length - 1));
  b.fr = {};
  save();
}

// The list the Workbench shows: the matched job steps once synced, else the current video's own steps.
function benchSteps() {
  if (benchSynced()) {
    if (!state.jobSteps.checked) { state.jobSteps = checkJobSteps(state.jobSteps, benchVideos()); save(); }
    return state.jobSteps.steps;
  }
  const id = soloVid();
  return id ? singleVideoSteps(id, "").steps : [];
}

// The video shown for job step i: the one you picked (or your ♥ favorite) if it shows this step,
// else your favorite, else the best-rated video that does.
function shownVid(step) {
  const ids = benchVideos();
  const pref = state.bench?.vid || state.fav;
  if (pref && ids.includes(pref) && refsIn(step, pref).length) return pref;
  return byRating(ids).find((id) => refsIn(step, id).length) || (ids.includes(pref) ? pref : ids[0]);
}

// A real screenshot for this video step? (Tiny data URLs are blank captures, so they don't count.)
const hasShot = (vid, s) => goodShot(shotKey(vid, s));

// Small spots (frame strip, other videos) only show real screenshots: no photo -> no image at all.
// The big spot shows a compact "No photo" card instead of a dimmed or broken picture.
function frameHtml(vid, s, { big = false } = {}) {
  const st = vStep(vid, s) || {};
  if (hasShot(vid, s)) return `<img src="${photos[shotKey(vid, s)]}" alt="" onerror="benchImgErr(this)" />${big ? boxHtml(st.box) + (st.unsure ? `<span class="unsure">may be unclear · ↻ Retake</span>` : "") : ""}`;
  return big ? noShotHtml(vid, s) : "";
}
function noShotHtml(vid, s) {
  const st = vStep(vid, s) || {};
  return `<div class="noshot"><b>No photo for this step</b><span>▶ Play from ${fmtTime(st.t)}</span>${
    SHARE ? "" : `<button class="chip" data-reshoot="${esc(vid)}:${s}">↻ Retake</button>`}</div>`;
}
// A screenshot that fails to load: drop it from the strip / other videos; the big spot gets the "No photo" card.
function benchImgErr(img) {
  const fr = img.closest(".bn-fr");
  if (fr) return fr.remove();
  const sh = img.closest(".shot");
  const big = sh && (sh.classList.contains("bn-photo") || sh.closest(".cmp-card"));
  if (big) sh.innerHTML = `<div class="noshot"><b>No photo for this step</b><span>▶ Tap to play</span></div>`;
  else if (sh) sh.remove();
  else img.remove();
}

// ↻ Retake / ↻ Screenshots: YouTube's frames + the AI's pick, on any device (cloudShots in app.js).
const reshoot = (vid, only = null, btn = null) => cloudShots(vid, { btn, only });

function benchTools(steps) {
  const seen = new Set();
  return [...steps.flatMap((x) => x.tools || []), ...benchVideos().flatMap((id) => state.breakdowns[id].data.tools || [])]
    .filter((t) => { const k = t.toLowerCase().trim(); if (!k || seen.has(k)) return false; seen.add(k); return true; });
}

function renderBench() {
  const el = $("#bench");
  if (!el) return;
  const item = state.library?.find((p) => p.id === state.currentId);
  const ids = benchVideos();
  const title = esc(projectTitle());
  const carTxt = esc(carName(state.car) || carLabel(state.car));
  const bar = (mid) => `<div class="bn-bar"><button class="ghost" data-bn="back" aria-label="Back to the job">‹<span class="lbl"> Job</span></button>${mid}</div>`;

  if (!ids.length) {
    el.innerHTML = `${bar(`<h2 class="grow">${title}</h2>`)}
      <div class="bn-empty card"><h2>No video steps yet</h2><p class="muted">Open the job, pick a repair video and tap <b>📸 Fetch screenshots</b>. The Workbench builds its job steps from every video you do that for.</p>
      <button class="primary" data-bn="back">Open the job</button></div>`;
    return wireBench(el, []);
  }
  const synced = benchSynced();
  const multi = ids.length > 1;
  clearTimeout(renderBench.tick);
  if (benchSyncing) renderBench.tick = setTimeout(() => view === "bench" && benchSyncing && renderBench(), 1000);
  const secs = benchSyncing ? Math.round((Date.now() - benchSyncing.t0) / 1000) : 0;
  const syncLabel = benchStale() ? "🔗 Sync again (videos changed)" : `🔗 Sync other videos`;
  // Before syncing: one button where "Same step, other videos" goes.
  const syncCard = () => benchSyncing
    ? `<div class="bn-sync"><b><span class="spinner"></span>Matching steps across ${ids.length} videos… ${secs}s</b><span class="muted">Keep working; this step stays on screen.</span></div>`
    : `<div class="bn-sync"><span class="muted">See this step in your other ${ids.length - 1} video${ids.length === 2 ? "" : "s"} and compare them. One quick AI pass lines up their steps.</span>
        <button class="primary" data-bn="sync">${syncLabel}</button></div>`;

  const steps = benchSteps();
  state.bench ||= { i: 0, done: [] };
  const b = state.bench;
  b.i = Math.max(0, Math.min(b.i || 0, steps.length - 1));
  const i = b.i;
  const step = steps[i];
  const vid = shownVid(step);
  const own = refsIn(step, vid);
  const nFrames = state.breakdowns[vid].data.steps.length;
  const saved = benchFrameOf(vid, i);
  const f = saved != null && saved < nFrames ? saved : own[0]?.s ?? 0;
  const fs = vStep(vid, f) || {};
  const inStep = own.some((r) => r.s === f);
  const v = vTitle(vid);
  const done = new Set(b.done || []);
  const parts = state.parts || [];
  const got = parts.filter((x) => x.got).length;
  const partsTxt = state.partsDone ? "Parts ✓" : parts.length ? `Parts ${got}/${parts.length}${got === parts.length ? " ✓" : ""}` : "Parts";
  const last = i === steps.length - 1;
  const othersAll = byRating(ids.filter((id) => id !== vid)); // ♥ favorite first, then by your ratings
  // Synced: only the videos that show this step get a card; the rest are named in one line.
  const others = synced ? othersAll.filter((id) => refsIn(step, id).length) : othersAll;
  const skipped = synced ? othersAll.filter((id) => !refsIn(step, id).length) : [];
  const skipLine = skipped.length ? `<div class="muted bn-skip">Not in ${skipped.map((id) => `Video ${vNum(id)}`).join(", ")}</div>` : "";
  const unread = jobVideosUnread();
  const readMore = unread.length ? `<div class="bn-sync"><span class="muted">${unread.length} more video${unread.length === 1 ? "" : "s"} in this job ${unread.length === 1 ? "has" : "have"} no steps yet, so ${unread.length === 1 ? "it isn't" : "they aren't"} compared.</span>
    <button data-bn="readmore">📋 Read ${unread.length === 1 ? "its" : "their"} steps</button></div>` : "";
  // Every screenshot of this job step, from every video that shows it (current video first).
  const views = [vid, ...othersAll].flatMap((id) => refsIn(step, id).filter((r) => orderedPhotos(id, vStep(id, r.s), r.s).length).map((r) => [id, r.s]));
  const nViews = views.reduce((n, [id, k]) => n + orderedPhotos(id, vStep(id, k), k).length, 0);
  const vcount = (st) => ids.filter((id) => refsIn(st, id).length).length;
  const countTxt = (st) => (synced ? `<span class="muted nw">${vcount(st)} video${vcount(st) === 1 ? "" : "s"}</span>` : "");

  const stepList = (mode) => mode === "video"
    ? `<ol class="bn-steps">${state.breakdowns[vid].data.steps.map((s, k) => `
        <li><button class="bn-step${k === f ? " on" : ""}" data-vstep="${k}"><span class="grow">${k + 1}. ${esc(s.title)}</span><span class="muted">${fmtTime(s.t)}</span></button></li>`).join("")}</ol>`
    : `<ol class="bn-steps">${steps.map((st, k) => `
        <li><button class="bn-step${k === i ? " on" : ""}${done.has(k) ? " done" : ""}" data-step="${k}" aria-current="${k === i}">
          <span class="mark">${done.has(k) ? "✓" : k === i ? "●" : ""}</span><span class="grow">${k + 1}. ${esc(st.title)}</span>
          ${countTxt(st)}</button></li>`).join("")}</ol>`;

  const otherCard = (id) => {
    const r = refsIn(step, id)[0];
    return r
      ? `<button class="bn-other" data-use="${id}" title="Use Video ${vNum(id)} for this step">${hasShot(id, r.s) ? `<div class="shot">${frameHtml(id, r.s)}</div>` : ""}<span>V${vNum(id)} · ${hasShot(id, r.s) ? "" : "▶ "}${fmtTime(vStep(id, r.s)?.t)}${rateBadge(id) ? `<br><span class="rated">${rateBadge(id)}</span>` : ""}</span></button>`
      : `<div class="bn-other none"><span>V${vNum(id)} · not in this video${vTitle(id).stage ? `<br><span class="muted">${esc(vTitle(id).stage)}</span>` : ""}</span></div>`;
  };

  el.innerHTML = `
    <div class="bn-bar">
      <button class="ghost" data-bn="back" aria-label="Back to the job">‹<span class="lbl"> Job</span></button>
      <div class="bn-title grow"><b>${title}</b><span class="muted"> · ${carTxt}</span></div>
      <button class="bn-pick" data-bn="list" aria-haspopup="dialog">${synced || !multi ? "Job step" : "Step"} ${i + 1} of ${steps.length} ▾</button>
      <span class="grow bn-sp"></span>
      ${multi && !SHARE ? (benchSyncing ? `<button class="wide-only" disabled><span class="spinner"></span><span class="lbl"> Comparing…</span></button>`
        : synced && !benchStale() ? `<button class="wide-only" data-bn="resync" title="Run the AI comparison again">🔄<span class="lbl"> Re-compare</span></button>`
        : `<button class="primary wide-only" data-bn="sync">🔗 Compare ${ids.length}<span class="lbl"> videos</span></button>`) : ""}
      <button class="wide-only" data-bn="parts">🔩 ${partsTxt}</button>
      <button class="wide-only" data-bn="notes">📝 Notes</button>
      ${item?.status === "fixed" ? `<button class="wide-only" data-bn="status" title="Fixed. Tap to change">✅ Fixed ▾</button>` : `<button class="wide-only" data-bn="fixed">✅ Fixed</button>`}
      <button class="ghost" data-bn="menu" aria-label="More">⋯</button>
    </div>
    ${benchErr && !synced && !benchSyncing ? `<div class="alert bn-alert"><b>⚠</b><span>Couldn't match the videos (${esc(benchErr)}). Showing Video ${vNum(vid)}'s own steps. <button class="quiet" data-bn="sync">Try again</button></span></div>` : ""}
    <div class="bn-grid">
      <aside class="bn-rail" aria-label="Job steps"><div class="muted">${synced ? "Job steps" : `Video ${vNum(vid)} steps`}</div>${stepList("job")}</aside>
      <section class="bn-main">
        <div class="bn-tabs" role="tablist" aria-label="Videos">${ids.map((id) => `<button role="tab" data-use="${id}" aria-selected="${id === vid}">${isFav(id) ? "♥ " : ""}Video ${vNum(id)}${synced && !refsIn(step, id).length ? " —" : ""}</button>`).join("")}</div>
        <div class="bn-photo shot" data-bn="play" role="button" tabindex="0" aria-label="Play the video from here">${frameHtml(vid, f, { big: true })}</div>
        ${(() => { const all = orderedPhotos(vid, fs, f); return all.length > 1 ? `<div class="bn-extra" aria-label="All photos of this video step, in video order">${all.map((x) => `<button class="bn-fr${x.main ? " on" : ""}" ${x.main ? `data-bn="play"` : `data-xpk="${x.key}"`} aria-label="Photo at ${fmtTime(x.t)}"><img src="${photos[x.key]}" alt="" /><span class="vtag">${fmtTime(x.t)}</span></button>`).join("")}<span class="muted">📷 ${all.length}</span></div>` : ""; })()}
        <div class="bn-cap row"><span class="muted grow">${isFav(vid) ? "♥ " : ""}Video ${vNum(vid)} · ${esc(v.channel || v.title || "")} · ${fmtTime(fs.t)}${inStep ? "" : ` · <b>video step ${f + 1}: ${esc(fs.title)}</b>`} · tap to play</span>
          ${SHARE ? "" : `<button class="bn-reshoot" data-reshoot="${esc(vid)}:${f}" aria-label="Try this screenshot again">↻ Retake</button>`}
          ${SHARE ? "" : `<button class="bn-reshoot" data-reshoot="${esc(vid)}" aria-label="Take Video ${vNum(vid)}'s screenshots again">↻ All</button>`}
          ${SHARE ? "" : `<button class="bn-rate" data-bn="rate" aria-label="Rate Video ${vNum(vid)}">${!rateOf(vid).video && !rateOf(vid).shots ? `${isFav(vid) ? "♥ " : ""}☆ Rate` : rateBadge(vid)}</button>`}</div>
        ${synced && nViews > 1 ? `<div class="bn-views" aria-label="Every photo of this step"><span class="muted">${nViews} photos of this step</span>
          <div class="bn-frames">${views.map(([id, k]) => orderedPhotos(id, vStep(id, k), k).map((x) => x.main
            ? `<button class="bn-fr mine${id === vid && k === f ? " on" : ""}" data-view="${id}:${k}" aria-label="Video ${vNum(id)} at ${fmtTime(x.t)}">${frameHtml(id, k)}<span class="vtag">V${vNum(id)}</span></button>`
            : `<button class="bn-fr mine" data-xview="${id}:${k}:${x.key}" aria-label="Your photo, Video ${vNum(id)} at ${fmtTime(x.t)}"><img src="${photos[x.key]}" alt="" /><span class="vtag">V${vNum(id)}📷</span></button>`).join("")).join("")}</div></div>` : ""}
        <div class="bn-strip">
          <button data-flip="-1" aria-label="Previous frame" ${f <= 0 ? "disabled" : ""}>‹</button>
          <div class="bn-frames">${state.breakdowns[vid].data.steps.map((s, k) => !hasShot(vid, k) ? "" :
            `<button class="bn-fr${k === f ? " on" : ""}${own.some((r) => r.s === k) ? " mine" : ""}" data-frame="${k}" aria-label="Frame at ${fmtTime(s.t)}">${frameHtml(vid, k)}</button>`).join("") || `<span class="muted bn-nofr">Video step ${f + 1} of ${nFrames} · no screenshots yet</span>`}</div>
          <button data-flip="1" aria-label="Next frame" ${f >= nFrames - 1 ? "disabled" : ""}>›</button>
        </div>
        <h2 class="bn-h">${i + 1} · ${esc(step.title)}</h2>
        <div>${esc(step.detail || fs.detail || "")}</div>
        ${fs.look_at ? `<div class="look">👀 ${esc(fs.look_at)}</div>` : ""}
        ${fs.warning ? `<div class="gotcha">⚠️ ${esc(fs.warning)}</div>` : ""}
        ${step.tools?.length ? `<div class="tags">${step.tools.map((t) => `<span class="tag">${esc(t)}</span>`).join("")}</div>` : ""}
        ${othersAll.length ? `<div class="bn-others narrow-only">
          <div class="row"><b class="grow">Same step, other videos</b>${synced ? `<button class="quiet" data-bn="compare">Compare ›</button>` : ""}</div>
          ${synced ? `<div class="bn-other-row">${others.map(otherCard).join("")}</div>${others.length ? "" : `<div class="muted">No other video shows this step.</div>`}${skipLine}` : syncCard()}</div>` : ""}
        ${readMore ? `<div class="narrow-only">${readMore}</div>` : ""}
        <div class="bn-nav">
          <button class="big" data-go-step="${i - 1}" ${i === 0 ? "disabled" : ""}>${i === 0 ? "‹ Back" : `‹ Step ${i}`}</button>
          ${last ? `<button class="primary big" data-bn="finish">✓ Finish job</button>` : `<button class="primary big" data-next>Step ${i + 2} ›</button>`}
        </div>
      </section>
      <aside class="bn-side" aria-label="Same step, other videos">
        ${othersAll.length ? `<div class="row"><span class="muted grow">Same step, other videos</span>${synced ? `<button class="quiet" data-bn="compare">Compare</button>` : ""}</div>
          ${synced ? `<div class="bn-side-list">${others.map(otherCard).join("")}</div>${others.length ? "" : `<div class="muted">No other video shows this step.</div>`}${skipLine}` : syncCard()}` : ""}
          ${readMore}
        ${benchTools([step]).length ? `<div><b>🧰 Tools</b><div class="tags">${benchTools([step]).map((t) => `<span class="tag">${esc(t)}</span>`).join("")}</div></div>` : ""}
        <div class="row"><button data-bn="save">⭐ Save this photo</button></div>
      </aside>
    </div>
    <button class="bn-drawer narrow-only" data-bn="drawer"><span class="grab"></span><span class="row"><b class="grow">🔩 ${partsTxt}</b><span class="muted">🧰 Tools · 📝 Notes</span></span></button>`;
  wireBench(el, steps, { i, vid, f, step, stepList });
  el.querySelector(".bn-fr.on")?.scrollIntoView({ block: "nearest", inline: "center" });
  fetchMissing(ids.flatMap((id) => stepsKeys(id, state.breakdowns[id].data.steps)), () => view === "bench" && renderBench());
}

function wireBench(el, steps, ctx = {}) {
  const { i, vid, f, step, stepList } = ctx;
  const b = state.bench;
  const goStep = (k) => {
    if (k < 0 || k >= steps.length) return;
    b.i = k; b.at = Date.now();
    if (!benchSynced()) (b.last ||= {})[vid] = k;
    save(); renderBench();
    el.scrollTo?.({ top: 0 }); scrollTo({ top: 0 });
  };
  const frame = (k) => { setBenchFrame(vid, i, k); save(); renderBench(); };
  const flip = (d) => { const n = state.breakdowns[vid].data.steps.length; frame(Math.max(0, Math.min(n - 1, f + d))); };
  // Switch video. Synced: same job step, and the frame you left that video on. Before syncing each
  // video has its own steps, so you go back to the step you were on in it.
  const use = (id, k = null) => {
    b.last ||= {};
    if (!benchSynced()) { b.last[vid] = i; b.i = b.last[id] ?? b.i; }
    b.vid = id; b.at = Date.now();
    if (k != null) setBenchFrame(id, b.i, k);
    save(); renderBench();
  };
  const markDone = (k) => { b.done = [...new Set([...(b.done || []), k])]; };

  el.querySelectorAll("[data-step]").forEach((n) => (n.onclick = () => { closeSheet(); goStep(+n.dataset.step); }));
  el.querySelectorAll("[data-go-step]").forEach((n) => (n.onclick = () => goStep(+n.dataset.goStep)));
  el.querySelectorAll("[data-next]").forEach((n) => (n.onclick = () => { markDone(i); goStep(i + 1); }));
  el.querySelectorAll("[data-flip]").forEach((n) => (n.onclick = () => flip(+n.dataset.flip)));
  // ↻ Retake (one step) / ↻ Screenshots (the whole video)
  el.querySelectorAll("[data-reshoot]").forEach((n) => (n.onclick = (e) => {
    e.stopPropagation();
    const [rv, rs] = n.dataset.reshoot.split(":");
    reshoot(rv, rs === undefined || rs === "" ? null : [+rs], n);
  }));
  el.querySelectorAll("[data-frame]").forEach((n) => (n.onclick = () => frame(+n.dataset.frame)));
  el.querySelectorAll("[data-use]").forEach((n) => (n.onclick = () => use(n.dataset.use)));
  el.querySelectorAll("[data-xpk]").forEach((n) => (n.onclick = () => stepViewer(vid, f, { pk: n.dataset.xpk, label: `${i + 1}. ${step.title} — your photo` })));
  el.querySelectorAll("[data-xview]").forEach((n) => (n.onclick = () => {
    const [id, k, ...pk] = n.dataset.xview.split(":");
    stepViewer(id, +k, { pk: pk.join(":"), label: `${i + 1}. ${step.title} — Video ${vNum(id)}, your photo` });
  }));
  el.querySelectorAll("[data-view]").forEach((n) => (n.onclick = () => { const [id, k] = n.dataset.view.split(":"); use(id, +k); }));

  // swipe the big photo to flip frames
  const ph = el.querySelector(".bn-photo");
  if (ph) {
    let x0 = null;
    ph.addEventListener("touchstart", (e) => (x0 = e.touches[0].clientX), { passive: true });
    ph.addEventListener("touchend", (e) => {
      if (x0 == null) return;
      const dx = e.changedTouches[0].clientX - x0;
      x0 = null;
      if (Math.abs(dx) > 50) { ph.dataset.swiped = "1"; flip(dx < 0 ? 1 : -1); }
    });
    ph.onkeydown = (e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), ph.click());
  }

  el.querySelectorAll("[data-bn]").forEach((n) => (n.onclick = (e) => {
    const a = n.dataset.bn;
    if (a === "back") return go("job");
    if (a === "sync" || a === "resync") return startSync();
    if (a === "readmore") return readMoreVideos(n);
    if (a === "play") {
      if (n.dataset.swiped) return delete n.dataset.swiped;
      const s = vStep(vid, f);
      return stepViewer(vid, f, { label: `${i + 1}. ${step.title}` });
    }
    if (a === "save") return saveStep(vid, f);
    if (a === "rate") return openRate(vid);
    if (a === "list") return openSheet(`<div class="sheet-h"><h2 class="grow">Job steps</h2><button data-close aria-label="Close">✕</button></div>
      <div class="sheet-body">${stepList(benchSynced() ? benchListMode : "job")}</div>
      ${!benchSynced() ? "" : `<div class="seg seg-sm sheet-foot" role="tablist"><button role="tab" data-lmode="job" aria-selected="${benchListMode === "job"}">Job steps</button><button role="tab" data-lmode="video" aria-selected="${benchListMode === "video"}">Video ${vNum(vid)} only</button></div>`}`,
      (ev) => {
        const t = ev.target.closest("button");
        if (!t) return;
        if (t.dataset.lmode) { benchListMode = t.dataset.lmode; closeSheet(); return el.querySelector("[data-bn=list]").click(); }
        if (t.dataset.step) { closeSheet(); goStep(+t.dataset.step); }
        if (t.dataset.vstep) {
          const k = +t.dataset.vstep;
          const js = steps.findIndex((st) => refsIn(st, vid).some((r) => r.s === k));
          closeSheet();
          if (js >= 0 && js !== i) b.i = js;
          setBenchFrame(vid, b.i, k);
          save(); renderBench();
        }
      });
    if (a === "status") { const it = state.library?.find((p) => p.id === state.currentId); return it && openMoveSheet(it); }
    if (a === "compare") return benchSynced() ? openCompare(steps, i) : startSync();
    if (a === "drawer" || a === "parts" || a === "notes") return openPartsSheet(a === "notes");
    if (a === "fixed" || a === "finish") {
      if (a === "finish") markDone(i);
      const item = state.library?.find((p) => p.id === state.currentId);
      if (a === "fixed" || (b.done || []).length >= steps.length || confirm(`Mark “${projectTitle()}” fixed? (${steps.length - (b.done || []).length} step(s) not ticked)`)) {
        b.done = steps.map((_, k) => k);
        if (item) setStatus(item, "fixed"); else addToLibrary("fixed");
        save();
        return go("home");
      }
      return save();
    }
    if (a === "menu") {
      const item0 = state.library?.find((p) => p.id === state.currentId);
      const yt = `https://www.youtube.com/watch?v=${vid}&t=${Math.floor(vStep(vid, f)?.t || 0)}s`;
      return openSheet(`<div class="sheet-h"><h2 class="grow">Workbench</h2><button data-close aria-label="Close">✕</button></div>
        <div class="sheet-body bn-menu">
          ${item0 ? `<button data-m="status">Status: ${esc(stageName(jobStage(item0)))} ▾</button>` : ""}
          <button data-m="job">📋 Job page: videos, parts, step photos</button>
          <button data-m="home">🏠 Home board</button>
          <a class="btnlike" href="${yt}" target="_blank" rel="noopener">▶ Video ${vNum(vid)} on YouTube at ${fmtTime(vStep(vid, f)?.t)} ↗</a>
          ${benchVideos().length > 1 ? `<button data-m="resync">${benchSynced() ? "🔄 Match the videos' steps again" : "🔗 Sync other videos"}</button>` : ""}
          <button data-m="reshoot">↻ Re-fetch Video ${vNum(vid)}'s screenshots</button>
          <button data-m="undo">↺ Untick every step</button>
          ${!benchSynced() && benchVideos().length > 1 ? benchVideos().filter((id) => id !== vid).map((id) => `<button data-m="vid:${id}">🎬 Show Video ${vNum(id)}'s steps · ${esc(vTitle(id).channel || "")}</button>`).join("") : ""}
        </div>`, (ev) => {
        const m = ev.target.closest("[data-m]")?.dataset.m;
        if (!m) return;
        closeSheet();
        if (m === "status") { closeSheet(); return openMoveSheet(item0); }
        if (m === "job") go("job");
        else if (m === "home") go("home");
        else if (m === "resync") startSync();
        else if (m === "reshoot") { closeSheet(); reshoot(vid); }
        else if (m === "undo") { b.done = []; save(); renderBench(); }
        else if (m.startsWith("vid:")) use(m.slice(4));
      });
    }
  }));
}

function openCompare(steps, i) {
  const step = steps[i];
  const cur = shownVid(step);
  openSheet(`<div class="sheet-h"><h2 class="grow">Step ${i + 1} · ${esc(step.title)}</h2><button data-close aria-label="Close">✕</button></div>
    <div class="sheet-body cmp">${byRating(benchVideos()).map((id) => {
      const r = refsIn(step, id)[0];
      const v = vTitle(id);
      if (!r) return `<div class="cmp-card none muted">Video ${vNum(id)} · ${esc(v.channel || "")} skips this step${v.stage ? ` (${esc(v.stage)})` : ""}</div>`;
      const s = vStep(id, r.s) || {};
      return `<div class="cmp-card${id === cur ? " on" : ""}">
        <div class="row"><b class="grow">${isFav(id) ? "♥ " : ""}Video ${vNum(id)} · ${esc(v.channel || v.title || "")}</b><span class="muted">${fmtTime(s.t)}</span></div>
        <div class="shot" data-play="${id}:${r.s}">${frameHtml(id, r.s, { big: true })}</div>
        <div class="row"><span class="grow">${r.tip ? `“${esc(r.tip)}”` : esc(s.title)}</span>${id === cur ? `<span class="badge fixed">Using</span>` : `<button class="primary" data-use="${id}">Use</button>`}</div>
        ${rateHtml(id)}
      </div>`;
    }).join("")}</div>`, (e) => {
    const u = e.target.closest("[data-use]")?.dataset.use;
    const p = e.target.closest("[data-play]")?.dataset.play;
    if (u) { state.bench.vid = u; state.bench.at = Date.now(); save(); closeSheet(); renderBench(); }
    else if (p) { const [id, k] = p.split(":"); stepViewer(id, +k, { label: `${i + 1}. ${step.title} — Video ${vNum(id)}` }); }
  });
  wireRate($("#sheet")); // the Workbench behind redraws (new order) when the sheet closes
}

// Rate the video on screen: its video and its screenshots, 1-5 stars each, and ♥ favorite.
function openRate(vid) {
  const v = vTitle(vid);
  openSheet(`<div class="sheet-h"><h2 class="grow">Rate Video ${vNum(vid)}</h2><button data-close aria-label="Close">✕</button></div>
    <div class="sheet-body"><div class="muted">${esc(v.title || "")}${v.channel ? ` · ${esc(v.channel)}` : ""}</div>
      ${rateHtml(vid)}
      <p class="muted">Your ♥ favorite is the video the Workbench opens on. Your stars put the better videos first under Same step, other videos. Tap a star again to clear it.</p></div>`, () => {});
  wireRate($("#sheet"));
}

function openPartsSheet(focusNotes) {
  const parts = state.parts || [];
  const tools = benchTools(benchSteps());
  const draw = () => {
    const pend = pendingParts();
    openSheet(`<div class="sheet-h"><h2 class="grow">Parts, tools &amp; notes</h2><button data-close aria-label="Close">✕</button></div>
      <div class="sheet-body">
        <h3>🔩 Parts</h3>
        ${parts.length ? `<ul class="checks">${parts.map((x) => `<li><label><input type="checkbox" data-got="${esc(x.id)}" ${x.got ? "checked" : ""}/> <span class="grow">${esc(x.name)}${x.qty > 1 ? ` ×${x.qty}` : ""}</span>
          <span class="muted nw">${x.paid != null ? money(x.paid) : x.low != null ? "≈ " + esc(range(x)) : ""}</span></label></li>`).join("")}</ul>`
          : `<p class="muted">No parts listed${pend.length ? ` yet (${pend.length} to price on the job page)` : ""}.</p>`}
        <label class="chk"><input type="checkbox" data-alldone ${state.partsDone ? "checked" : ""}/> I have all the parts</label>
        ${tools.length ? `<h3>🧰 Tools</h3><div class="tags">${tools.map((t) => `<span class="tag">${esc(t)}</span>`).join("")}</div>` : ""}
        <h3>📝 Notes</h3>
        <textarea id="benchNotes" rows="4" placeholder="What you did, part numbers, what was a pain…">${esc(state.notes || "")}</textarea>
      </div>`, () => {});
    const sh = $("#sheet");
    sh.querySelectorAll("[data-got]").forEach((c) => (c.onchange = () => { parts.find((x) => x.id === c.dataset.got).got = c.checked; save(); }));
    sh.querySelector("[data-alldone]").onchange = (e) => { state.partsDone = e.target.checked; save(); };
    $("#benchNotes").oninput = (e) => { state.notes = e.target.value; save(); };
    if (focusNotes) $("#benchNotes").focus();
  };
  draw();
}

// One sheet for the whole app (Home, Job page and Workbench all use it).
function openSheet(html, onClick) {
  let sh = $("#sheet");
  if (!sh) {
    sh = Object.assign(document.createElement("div"), { id: "sheet", className: "hidden" });
    sh.setAttribute("role", "dialog"); sh.setAttribute("aria-modal", "true");
    document.body.appendChild(sh);
  }
  sh.innerHTML = `<div class="sheet-in">${html}</div>`;
  sh.classList.remove("hidden");
  sh.onclick = (e) => {
    if (e.target === sh || e.target.closest("[data-close]")) return closeSheet();
    onClick(e);
  };
  const onKey = (e) => e.key === "Escape" && closeSheet();
  document.addEventListener("keydown", onKey, { once: true });
}
function closeSheet() {
  const sh = $("#sheet");
  if (!sh || sh.classList.contains("hidden")) return;
  sh.classList.add("hidden");
  sh.innerHTML = "";
  if (view === "bench") renderBench(); // parts/notes may have changed the top bar
}
