// Car Repair Helper - Job player (was the Workbench): the video with the job steps on the right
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

/* ---------------- Job player ----------------
   The video is the main thing. Practice Vault's player (ruler with the loop band, −5 / +5 / Play,
   speed, Loop, ‹ Step n/N ›, [ Start / End ]) with the job steps down the right. Tapping a step jumps
   the video to it and loops it. "Watch this step in" switches to another video at the same step.
   JP is screen state only (not saved): the YouTube player and the loop. */
const JP = { yt: null, vid: null, ready: false, loop: true, rate: 1, ab: null, timer: null, dur: {} };
const JP_SPEEDS = [[0.25, "¼×"], [0.5, "½×"], [0.75, "¾×"], [1, "1×"]];

// Where job step k starts in this video (its first matching video step), or null.
function jpT(st, vid) { const r = refsIn(st, vid)[0]; return r ? vStep(vid, r.s)?.t ?? null : null; }
const jpDur = (vid) => JP.dur[vid] || (JP.vid === vid && JP.ready && JP.yt.getDuration?.()) || Math.max(60, ...(state.breakdowns[vid]?.data?.steps || []).map((x) => (x.t || 0) + 45));
// The stretch of video the loop plays for job step i: from its start to the next step's start in this video.
function jpRange(steps, i, vid) {
  const a = jpT(steps[i], vid);
  if (a == null) return null;
  if (JP.ab && JP.ab.vid === vid && JP.ab.i === i) return { a: JP.ab.a, b: JP.ab.b };
  const next = steps.map((st) => jpT(st, vid)).filter((t) => t != null && t > a + 1).sort((x, y) => x - y)[0];
  return { a, b: next ?? jpDur(vid) };
}
const jpPlaying = () => JP.ready && [1, 3].includes(JP.yt.getPlayerState?.());
const jpNow = () => (JP.ready ? JP.yt.getCurrentTime?.() || 0 : 0);
function jpPause() { try { if (JP.ready) JP.yt.pauseVideo(); } catch {} }

// Load (or switch) the video. play = start playing at t; else just show it ready at t.
function jpLoad(vid, t, play) {
  t = Math.max(0, Math.floor(t || 0));
  if (JP.yt && JP.vid === vid && JP.ready) { JP.yt.seekTo(t, true); if (play) JP.yt.playVideo(); return; }
  if (JP.yt && JP.ready) { JP.vid = vid; JP.ready = false; JP.yt[play ? "loadVideoById" : "cueVideoById"]({ videoId: vid, startSeconds: t }); return; }
  if (JP.yt) { JP.pending = { vid, t, play }; return; } // still starting up: done once it's ready
  JP.vid = vid;
  const create = () => {
    if (!document.getElementById("jpyt")) return;
    JP.yt = new YT.Player("jpyt", {
      videoId: vid,
      playerVars: { rel: 0, modestbranding: 1, playsinline: 1, iv_load_policy: 3, start: t, autoplay: play ? 1 : 0 },
      events: {
        onReady: () => { JP.ready = true; JP.yt.setPlaybackRate(JP.rate); const p = JP.pending; JP.pending = null; if (p) jpLoad(p.vid, p.t, p.play); if (view === "bench") renderBench(); },
        onStateChange: (e) => {
          if (e.data === YT.PlayerState.CUED || e.data === YT.PlayerState.PLAYING) {
            JP.ready = true; JP.vid = JP.yt.getVideoData?.().video_id || JP.vid;
            const p = JP.pending; JP.pending = null;
            if (p) jpLoad(p.vid, p.t, p.play);
          }
          const d = JP.yt.getDuration?.();
          if (d && !JP.dur[JP.vid]) { JP.dur[JP.vid] = d; if (view === "bench") renderBench(); }
          jpPaint();
        },
        onError: (e) => {
          const why = e.data === 100 ? "This video was removed or made private." : [101, 150].includes(e.data) ? "The uploader doesn't allow this video to play outside YouTube." : "This video won't play here.";
          const box = document.querySelector(".jp-video");
          if (box && !box.querySelector(".player-err")) box.insertAdjacentHTML("beforeend", `<div class="player-err"><p>${why}</p><a href="https://www.youtube.com/watch?v=${JP.vid}" target="_blank" rel="noopener">Open on YouTube ↗</a><p class="muted">Try another video under “Watch this step in”.</p></div>`);
        },
      },
    });
  };
  if (window.YT?.Player) create();
  else { const prev = window.onYouTubeIframeAPIReady; window.onYouTubeIframeAPIReady = () => { prev?.(); create(); }; }
}

// Every 250 ms while the player is open: move the playhead, keep the time and Play/Pause right, loop the step.
function jpTick() {
  clearInterval(JP.timer);
  JP.timer = setInterval(() => {
    if (view !== "bench" || !document.querySelector(".jp")) { clearInterval(JP.timer); JP.timer = null; return; }
    if (JP.loop && jpPlaying() && JP.range && JP.vid === JP.range.vid) {
      const t = jpNow();
      if (t >= JP.range.b - 0.2 || t < JP.range.a - 2) JP.yt.seekTo(JP.range.a, true);
    }
    jpPaint();
  }, 250);
}
function jpPaint() {
  const t = jpNow(), d = jpDur(JP.vid);
  const h = document.querySelector(".jp [data-rh]");
  if (h) h.style.left = Math.min(100, (t / d) * 100) + "%";
  const tm = document.querySelector(".jp [data-time]");
  if (tm) tm.textContent = fmtTime(t);
  const pp = document.querySelector('.jp [data-jp="pp"]');
  if (pp) { const on = jpPlaying(); pp.textContent = on ? "❚❚ Pause" : "▶ Play"; pp.setAttribute("aria-label", on ? "Pause" : "Play"); }
}

function renderBench() {
  const el = $("#bench");
  if (!el) return;
  const item = state.library?.find((p) => p.id === state.currentId);
  const ids = benchVideos();
  const title = esc(projectTitle());
  const carTxt = esc(carName(state.car) || carLabel(state.car));

  if (!ids.length) {
    try { JP.yt?.destroy(); } catch {}
    Object.assign(JP, { yt: null, vid: null, ready: false });
    el.innerHTML = `<div class="bn-bar"><button class="ghost" data-bn="back" aria-label="Back to the job">‹<span class="lbl"> Job</span></button><h2 class="grow">${title}</h2></div>
      <div class="bn-empty card"><h2>No video steps yet</h2><p class="muted">Open the job, pick a repair video and tap <b>📸 Fetch screenshots</b>. The steps of every video you do that for show up here, in order.</p>
      <button class="primary" data-bn="back">Open the job</button></div>`;
    return wireBench(el, []);
  }
  // The player lives in a fixed spot; only the parts around it are redrawn, so the video keeps playing.
  if (!el.querySelector(".jp")) {
    try { JP.yt?.destroy(); } catch {}
    Object.assign(JP, { yt: null, vid: null, ready: false, ab: null });
    el.innerHTML = `<div class="bn-bar" data-jp-bar></div><div data-jp-alert></div>
      <div class="jp"><section class="jp-main"><div class="jp-video"><div id="jpyt"></div></div><div class="jp-ctl" data-jp-ctl></div></section>
      <aside class="jp-side" aria-label="Job steps" data-jp-side></aside></div>`;
  }
  const synced = benchSynced();
  const multi = ids.length > 1;
  clearTimeout(renderBench.tick);
  if (benchSyncing) renderBench.tick = setTimeout(() => view === "bench" && benchSyncing && renderBench(), 1000);
  const secs = benchSyncing ? Math.round((Date.now() - benchSyncing.t0) / 1000) : 0;

  const steps = benchSteps();
  state.bench ||= { i: 0, done: [] };
  const b = state.bench;
  b.i = Math.max(0, Math.min(b.i || 0, steps.length - 1));
  const i = b.i;
  const step = steps[i];
  // Keep the video that's on screen if it shows this step; else the one you prefer for it.
  const vid = JP.vid && ids.includes(JP.vid) && refsIn(step, JP.vid).length ? JP.vid : shownVid(step);
  const r0 = refsIn(step, vid)[0];
  const fs = (r0 && vStep(vid, r0.s)) || {};
  const v = vTitle(vid);
  const done = new Set(b.done || []);
  const parts = state.parts || [];
  const got = parts.filter((x) => x.got).length;
  const partsTxt = state.partsDone ? "Parts ✓" : parts.length ? `Parts ${got}/${parts.length}${got === parts.length ? " ✓" : ""}` : "Parts";
  const last = i === steps.length - 1;
  const range = jpRange(steps, i, vid);
  JP.range = range && { ...range, vid };
  const dur = jpDur(vid);
  const pct = (t) => `${Math.max(0, Math.min(100, (t / dur) * 100)).toFixed(2)}%`;
  const marks = steps.map((st) => jpT(st, vid)).filter((t) => t != null);

  el.querySelector("[data-jp-bar]").innerHTML = `
      <button class="ghost" data-bn="back" aria-label="Back to the job">‹<span class="lbl"> Job</span></button>
      <div class="bn-title grow"><b>${title}</b><span class="muted"> · ${carTxt}</span></div>
      <button data-bn="parts">🔩 <span class="lbl">${partsTxt}</span></button>
      <button class="wide-only" data-bn="notes">📝 Notes</button>
      ${item?.status === "fixed" ? `<button class="wide-only" data-bn="status" title="Fixed. Tap to change">✅ Fixed ▾</button>` : `<button class="wide-only" data-bn="fixed">✅ Mark fixed</button>`}
      <button class="ghost" data-bn="menu" aria-label="More">⋯</button>`;
  el.querySelector("[data-jp-alert]").innerHTML = benchErr && !synced && !benchSyncing
    ? `<div class="alert bn-alert"><b>⚠</b><span>Couldn't match the videos (${esc(benchErr)}). Showing Video ${vNum(vid)}'s own steps. <button class="quiet" data-bn="sync">Try again</button></span></div>` : "";

  // "Watch this step in": every video that shows this step, at its time. Before the videos are
  // matched, each video has its own steps, so this offers the match instead.
  const unread = jobVideosUnread();
  const srcs = synced ? ids.filter((id) => refsIn(step, id).length) : [vid];
  const srcHtml = `<div class="jp-src"><span class="muted">${synced ? "Watch this step in" : `Video ${vNum(vid)}`}:</span>
      ${srcs.map((id) => `<button class="chip" data-use="${id}" aria-pressed="${id === vid}">${isFav(id) ? "♥ " : ""}${esc(vTitle(id).channel || `Video ${vNum(id)}`)} · ${fmtTime(jpT(step, id))}</button>`).join("")}
      ${multi && !SHARE ? (benchSyncing ? `<span class="muted"><span class="spinner"></span>Matching steps across ${ids.length} videos… ${secs}s</span>`
        : !synced || benchStale() ? `<button class="primary" data-bn="sync">🔗 ${benchStale() ? "Match the videos again" : `Match the steps of all ${ids.length} videos`}</button>` : "") : ""}
      ${unread.length && !SHARE ? `<button data-bn="readmore">📋 Read the steps of ${unread.length} more video${unread.length === 1 ? "" : "s"}</button>` : ""}</div>`;

  el.querySelector("[data-jp-ctl]").innerHTML = `
      <div class="ruler" data-ruler aria-label="Timeline: tap to jump">
        <div class="ruler__parts">${marks.map((t) => `<i style="left:${pct(t)}"></i>`).join("")}</div>
        ${range ? `<div class="ruler__loop${JP.loop ? "" : " is-off"}" style="left:${pct(range.a)};width:${pct(range.b - range.a)}"><span class="ruler__h ruler__h--s"></span><span class="ruler__h ruler__h--e"></span></div>` : ""}
        <div class="ruler__head" data-rh></div></div>
      <div class="ruler__ticks">${[0, 0.25, 0.5, 0.75, 1].map((f, k) => `<span class="${k === 4 ? "is-end" : ""}" style="left:${f * 100}%">${fmtTime(dur * f)}</span>`).join("")}</div>
      <div class="deck-bar">
        <div class="deck-bar__row deck-bar__tr">
          <button class="sq" data-jp="skip" data-d="-5" aria-label="Back 5 seconds">−5</button>
          <button class="sq" data-jp="skip" data-d="5" aria-label="Forward 5 seconds">+5</button>
          <button class="primary deck-bar__pp" data-jp="pp" aria-label="Play">▶ Play</button>
        </div>
        <div class="deck-bar__mid"><div class="seg seg-sm" role="group" aria-label="Speed">${JP_SPEEDS.map(([r, l]) => `<button data-jp="rate" data-v="${r}" aria-pressed="${JP.rate === r}" aria-selected="${JP.rate === r}">${l}</button>`).join("")}</div></div>
        <button class="deck-bar__loop${JP.loop ? " is-on" : ""}" data-jp="loop" aria-pressed="${JP.loop}">⟲ Loop</button>
        <div class="deck-bar__row deck-bar__nav">
          <button class="sq" data-go-step="${i - 1}" aria-label="Previous step" ${i === 0 ? "disabled" : ""}>‹</button>
          <span class="deck-bar__n"><span class="lbl">Step </span>${i + 1} / ${steps.length}</span>
          <button class="sq" data-go-step="${i + 1}" aria-label="Next step" ${last ? "disabled" : ""}>›</button>
          <span class="deck-bar__t" data-time aria-label="Time in the video">0:00</span>
        </div>
        <div class="loopgrp__se"><button data-jp="setA" title="Loop starts here">[ Start</button><button data-jp="setB" title="Loop ends here">End ]</button></div>
      </div>
      <div class="deck-meta">
        <div class="deck-meta__txt"><span class="deck-meta__t">${isFav(vid) ? "♥ " : ""}${esc(v.title || `Video ${vNum(vid)}`)}</span><span class="muted">${esc(v.channel || "")}${multi ? ` · Video ${vNum(vid)} of ${ids.length}` : ""}</span></div>
        ${SHARE ? "" : `<button class="sm" data-bn="save">⭐ Save photo</button><button class="sm" data-bn="rate">${!rateOf(vid).video && !rateOf(vid).shots ? "☆ Rate" : rateBadge(vid)}</button>`}
        <a class="btnlike sm" href="https://www.youtube.com/watch?v=${vid}&t=${Math.floor(range?.a || 0)}s" target="_blank" rel="noopener">YouTube</a>
      </div>
      ${srcHtml}`;

  // Right side: this step, then every step in order.
  const stepRow = (st, k) => {
    const sv = refsIn(st, vid).length ? vid : shownVid(st);
    const r = refsIn(st, sv)[0];
    const img = r && hasShot(sv, r.s) ? `<img src="${photos[shotKey(sv, r.s)]}" alt="" onerror="this.remove()" />` : "";
    return `<li><button class="jp-row${k === i ? " on" : ""}${done.has(k) ? " done" : ""}" data-step="${k}" aria-current="${k === i}">
      <span class="jp-thumb">${img}<span class="jp-n">${k + 1}</span></span>
      <span class="jp-txt"><b>${esc(st.title)}</b><span class="muted">▶ ${fmtTime(jpT(st, sv))}${multi ? ` · ${esc(vTitle(sv).channel || `Video ${vNum(sv)}`)}` : ""}</span></span>
      ${done.has(k) ? `<span class="jp-done" aria-label="Done">✓</span>` : ""}</button></li>`;
  };
  const tools = benchTools([step]);
  el.querySelector("[data-jp-side]").innerHTML = `
      <section class="card jp-step">
        <div class="row"><span class="chip on">Step ${i + 1}</span><span class="muted grow">${range ? `${fmtTime(range.a)} – ${fmtTime(range.b)}` : ""}</span></div>
        <h2>${esc(step.title)}</h2>
        ${step.detail || fs.detail ? `<p>${esc(step.detail || fs.detail)}</p>` : ""}
        ${fs.look_at ? `<div class="look">👀 ${esc(fs.look_at)}</div>` : ""}
        ${fs.warning ? `<div class="gotcha">⚠️ ${esc(fs.warning)}</div>` : ""}
        ${tools.length ? `<div class="tags">${tools.map((t) => `<span class="tag">${esc(t)}</span>`).join("")}</div>` : ""}
        ${SHARE ? "" : last ? `<button class="primary big" data-bn="finish">✓ Finish job</button>` : `<button class="primary big" data-next>✓ Done · next step</button>`}
      </section>
      <div class="row jp-steps-h"><h2 class="grow">Steps</h2><span class="muted">${done.size} of ${steps.length} done</span></div>
      <ol class="jp-steps">${steps.map(stepRow).join("")}</ol>`;

  wireBench(el, steps, { i, vid, step, range });
  if (!JP.yt || JP.vid !== vid) jpLoad(vid, range?.a ?? 0, false);
  else if (JP.ready && JP.vid === vid && !jpPlaying() && range && (jpNow() < range.a - 1 || jpNow() > range.b + 1)) JP.yt.seekTo(range.a, true);
  jpTick(); jpPaint();
  el.querySelector(".jp-row.on")?.scrollIntoView({ block: "nearest" });
  fetchMissing(ids.flatMap((id) => stepsKeys(id, state.breakdowns[id].data.steps)), () => view === "bench" && renderBench());
}

function wireBench(el, steps, ctx = {}) {
  const { i, vid, step, range } = ctx;
  const b = state.bench;
  // Go to a step and play it from its start (in the video on screen if it shows that step).
  const goStep = (k) => {
    if (k < 0 || k >= steps.length) return;
    b.i = k; b.at = Date.now(); JP.ab = null;
    save();
    const nv = refsIn(steps[k], vid).length ? vid : shownVid(steps[k]);
    jpLoad(nv, jpT(steps[k], nv) ?? 0, true);
    if (JP.ready || !JP.yt) JP.vid = nv;
    renderBench();
  };
  // Switch video, same step.
  const use = (id) => {
    b.vid = id; b.at = Date.now(); JP.ab = null;
    save();
    jpLoad(id, jpT(step, id) ?? 0, true);
    if (JP.ready || !JP.yt) JP.vid = id;
    renderBench();
  };
  const markDone = (k) => { b.done = [...new Set([...(b.done || []), k])]; };

  el.querySelectorAll("[data-step]").forEach((n) => (n.onclick = () => goStep(+n.dataset.step)));
  el.querySelectorAll("[data-go-step]").forEach((n) => (n.onclick = () => goStep(+n.dataset.goStep)));
  el.querySelectorAll("[data-next]").forEach((n) => (n.onclick = () => { markDone(i); goStep(i + 1); }));
  el.querySelectorAll("[data-use]").forEach((n) => (n.onclick = () => (n.dataset.use === vid ? jpLoad(vid, range?.a ?? 0, true) : use(n.dataset.use))));

  // player controls
  el.querySelectorAll("[data-jp]").forEach((n) => (n.onclick = () => {
    const a = n.dataset.jp;
    if (!JP.ready && a !== "loop" && a !== "rate") return;
    if (a === "pp") { if (jpPlaying()) JP.yt.pauseVideo(); else { const t = jpNow(); if (JP.loop && range && (t < range.a - 1 || t >= range.b - 0.3)) JP.yt.seekTo(range.a, true); JP.yt.playVideo(); } }
    if (a === "skip") JP.yt.seekTo(Math.max(0, jpNow() + +n.dataset.d), true);
    if (a === "rate") { JP.rate = +n.dataset.v; try { JP.yt?.setPlaybackRate(JP.rate); } catch {} return renderBench(); }
    if (a === "loop") { JP.loop = !JP.loop; return renderBench(); }
    if (a === "setA" || a === "setB") {
      const t = Math.round(jpNow() * 10) / 10, cur = range || { a: 0, b: jpDur(vid) };
      const ab = a === "setA" ? { a: Math.min(t, cur.b - 1), b: cur.b } : { a: cur.a, b: Math.max(t, cur.a + 1) };
      JP.ab = { vid, i, ...ab }; JP.loop = true;
      toast(`Loop ${fmtTime(ab.a)} – ${fmtTime(ab.b)}. Tap the step again to reset it.`);
      return renderBench();
    }
    jpPaint();
  }));
  // tap the ruler to jump there
  const ru = el.querySelector("[data-ruler]");
  if (ru) ru.onclick = (e) => {
    if (!JP.ready) return;
    const r = ru.getBoundingClientRect();
    const t = ((e.clientX - r.left) / r.width) * jpDur(vid);
    // jumping out of the loop on purpose: follow it to the step that's there
    if (range && JP.loop && (t < range.a || t > range.b)) {
      const k = steps.map((st, kk) => [kk, jpT(st, vid)]).filter(([, tt]) => tt != null && tt <= t).sort((x, y) => y[1] - x[1])[0]?.[0];
      if (k != null && k !== i) { b.i = k; JP.ab = null; save(); JP.yt.seekTo(t, true); return renderBench(); }
    }
    JP.yt.seekTo(t, true); jpPaint();
  };

  el.querySelectorAll("[data-bn]").forEach((n) => (n.onclick = () => {
    const a = n.dataset.bn;
    if (a === "back") { jpPause(); return go("job"); }
    if (a === "sync" || a === "resync") return startSync();
    if (a === "readmore") return readMoreVideos(n);
    if (a === "save") {
      // the step photo nearest to where the video is
      const own = refsIn(step, vid), t = jpNow();
      const k = (own.map((r) => r.s).filter((s) => (vStep(vid, s)?.t || 0) <= t + 1).pop()) ?? own[0]?.s;
      return k != null && saveStep(vid, k);
    }
    if (a === "rate") return openRate(vid);
    if (a === "status") { const it = state.library?.find((p) => p.id === state.currentId); return it && openMoveSheet(it); }
    if (a === "compare") return benchSynced() ? openCompare(steps, i) : startSync();
    if (a === "parts" || a === "notes") return openPartsSheet(a === "notes");
    if (a === "fixed" || a === "finish") {
      if (a === "finish") markDone(i);
      const item = state.library?.find((p) => p.id === state.currentId);
      if (a === "fixed" || (b.done || []).length >= steps.length || confirm(`Mark “${projectTitle()}” fixed? (${steps.length - (b.done || []).length} step(s) not ticked)`)) {
        b.done = steps.map((_, k) => k);
        if (item) setStatus(item, "fixed"); else addToLibrary("fixed");
        save(); jpPause();
        return go("home");
      }
      return save();
    }
    if (a === "menu") {
      const item0 = state.library?.find((p) => p.id === state.currentId);
      return openSheet(`<div class="sheet-h"><h2 class="grow">${title(item0)}</h2><button data-close aria-label="Close">✕</button></div>
        <div class="sheet-body bn-menu">
          ${item0 ? `<button data-m="status">Status: ${esc(stageName(jobStage(item0)))} ▾</button>` : ""}
          <button class="narrow-only" data-m="notes">📝 Notes</button>
          <button data-m="job">📋 Job page: videos, parts, step photos</button>
          <button data-m="home">🏠 Home board</button>
          ${benchSynced() ? `<button data-m="compare">🔍 Compare step ${i + 1} in every video</button>` : ""}
          ${benchVideos().length > 1 ? `<button data-m="resync">${benchSynced() ? "🔄 Match the videos' steps again" : "🔗 Match the steps of all the videos"}</button>` : ""}
          <button data-m="reshoot">↻ Re-fetch Video ${vNum(vid)}'s screenshots</button>
          <button data-m="undo">↺ Untick every step</button>
          ${!benchSynced() && benchVideos().length > 1 ? benchVideos().filter((id) => id !== vid).map((id) => `<button data-m="vid:${id}">🎬 Show Video ${vNum(id)}'s steps · ${esc(vTitle(id).channel || "")}</button>`).join("") : ""}
        </div>`, (ev) => {
        const m = ev.target.closest("[data-m]")?.dataset.m;
        if (!m) return;
        closeSheet();
        if (m === "status") return openMoveSheet(item0);
        if (m === "notes") return openPartsSheet(true);
        if (m === "job") { jpPause(); go("job"); }
        else if (m === "home") { jpPause(); go("home"); }
        else if (m === "compare") openCompare(steps, i);
        else if (m === "resync") startSync();
        else if (m === "reshoot") reshoot(vid);
        else if (m === "undo") { b.done = []; save(); renderBench(); }
        else if (m.startsWith("vid:")) { const id = m.slice(4); (b.last ||= {})[vid] = i; b.i = b.last[id] ?? 0; use(id); }
      });
    }
  }));
  function title(it) { return esc(it?.title || projectTitle()); }
}

// Keys while the player is open: space play/pause, ← → 5 s, ↑ ↓ step.
document.addEventListener("keydown", (e) => {
  if (view !== "bench" || !document.querySelector(".jp") || /input|textarea|select/i.test(e.target.tagName) || e.metaKey || e.ctrlKey || e.altKey) return;
  if (document.querySelector("#sheet:not(.hidden), #lightbox:not(.hidden)")) return;
  const k = { " ": "pp", ArrowLeft: "-5", ArrowRight: "5", ArrowUp: "up", ArrowDown: "down" }[e.key];
  if (!k) return;
  e.preventDefault();
  if (k === "pp") return document.querySelector('.jp [data-jp="pp"]')?.click();
  if (k === "up" || k === "down") return document.querySelector(`.jp [data-go-step="${(state.bench?.i || 0) + (k === "up" ? -1 : 1)}"]`)?.click();
  document.querySelector(`.jp [data-jp="skip"][data-d="${k}"]`)?.click();
});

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
    if (u) { state.bench.vid = u; state.bench.at = Date.now(); save(); closeSheet(); jpLoad(u, jpT(step, u) ?? 0, true); JP.vid = u; JP.ab = null; renderBench(); }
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
      <p class="muted">Your ♥ favorite is the video the player opens on. Your stars put the better videos first under Same step, other videos. Tap a star again to clear it.</p></div>`, () => {});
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
