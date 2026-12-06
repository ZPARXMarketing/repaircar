// Car Repair Helper - Cloudflare Worker backend
// Routes:
//   POST /api/diagnose   -> likely problems for a car + symptoms (chat style)
//   POST /api/videos     -> ordered YouTube playlist for one problem
//   POST /api/breakdown  -> timestamped repair steps for one video
//   POST /api/pickframe  -> which of a few candidate screenshots best shows a step's part (+ box)
//   POST /api/ask        -> free-form follow-up question
//   POST /api/prices     -> estimated price range per part (AI estimate, no live store prices)
//   POST /api/storyboard -> real frames of a YouTube video at given times (YouTube's storyboard images, no AI)
//   POST /api/transcript -> a video's captions as numbered lines with exact times (Supadata, cached in KV forever)
//   POST /api/jobsteps   -> one shared "Job steps" list matched across several videos' steps (Workbench sync)
//   GET  /api/spend      -> OpenRouter credits spent today / this week / this month (UTC, from the key's usage)
//   GET  /api/config     -> whether a password is required / sync is on
//   GET  /api/models     -> which model each AI mode (cheap / balanced / best) uses per kind of job (Settings)
//   GET|PUT /api/sync, GET|PUT|DELETE /api/photo, POST /api/share  -> cloud sync (KV)
//   GET  /api/shared/<token>  -> public read-only project for share links

import "../public/merge.js";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);

    try {
      const syncOn = !!(env.STORE && env.APP_PASSWORD);
      const authed = await isAuthed(env, request);
      if (url.pathname === "/api/config") {
        return json({ passwordRequired: !!env.APP_PASSWORD, loggedIn: authed, sync: syncOn, model: env.MODEL, videoModel: env.VIDEO_MODEL });
      }
      // Log in once per device: a year-long cookie, so the password isn't asked again until you log out.
      if (url.pathname === "/api/login" && request.method === "POST") {
        const { password } = await request.json().catch(() => ({}));
        if (!env.APP_PASSWORD) return json({ ok: true });
        if (!pwMatches(env, password)) return json({ error: "Wrong password" }, 401);
        return json({ ok: true }, 200, { "set-cookie": `crh=${await sessionToken(env)}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax` });
      }
      if (url.pathname === "/api/logout" && request.method === "POST") {
        return json({ ok: true }, 200, { "set-cookie": "crh=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax" });
      }

      // Public, read-only share links (no password): /api/shared/<token>[/photo?k=...]
      const sh = url.pathname.match(/^\/api\/shared\/([\w-]{8,40})(\/photo)?$/);
      if (sh) return syncOn ? sharedView(env, sh[1], sh[2] ? url.searchParams.get("k") : null) : json({ error: "Sharing is off" }, 404);

      // YouTube preview frames use no AI and no saved data: open to anyone (e.g. a shared copy of the app).
      if (url.pathname === "/api/storyboard" && request.method === "POST") return json(await storyboard(env, await request.json()));

      // Everything else spends OpenRouter credits or reads/writes your saved jobs: log in first.
      if (env.APP_PASSWORD && !authed) return json({ error: "Log in to use this", login: true }, 401);

      // Cloud sync (needs the STORE KV binding + APP_PASSWORD)
      if (url.pathname.startsWith("/api/sync") || url.pathname.startsWith("/api/photo") || url.pathname === "/api/share") {
        if (!syncOn) return json({ error: "Sync is off (needs STORE storage and APP_PASSWORD)" }, 400);
        return storage(env, request, url);
      }

      if (!env.OPENROUTER_API_KEY) return json({ error: "OPENROUTER_API_KEY is not set on the server" }, 500);
      if (url.pathname === "/api/models" && request.method === "GET") return json(await models(env));
      if (url.pathname === "/api/spend") return json(await spend(env));
      if (request.method !== "POST") return json({ error: "POST only" }, 405);

      const body = await request.json();
      // Every AI call in this request adds its tokens and cost here (and whether its answer was cut off);
      // the answer carries them back as `usage`, so each saved result records what it cost.
      env = { ...env, _use: [], _task: url.pathname.slice(5) };
      // Settings > AI models: a call may ask for a mode (cheap / balanced / best); it picks that job's model for this call only.
      if (KIND_OF[url.pathname] && TIERS.includes(body.mode) && body.mode !== "cheap") env = await withMode(env, KIND_OF[url.pathname], body.mode);
      const out = await aiRoute(env, url.pathname, body);
      if (out instanceof Response) return out;
      if (out && typeof out === "object" && !Array.isArray(out) && env._use.length) out.usage = useSummary(env._use);
      return json(out);
    } catch (err) {
      return json({ error: err.message || String(err) }, 500);
    }
  },
};

async function aiRoute(env, path, body) {
  switch (path) {
    case "/api/diagnose":
      return diagnose(env, body);
    case "/api/videos":
      return findVideos(env, body);
    case "/api/breakdown":
      return breakdown(env, body);
    case "/api/pickframe":
      return pickFrame(env, body);
    case "/api/namestep":
      return nameStep(env, body);
    case "/api/shortlist":
      return shortlistFrames(env, body);
    case "/api/ask":
      return ask(env, body);
    case "/api/prices":
      return prices(env, body);
    case "/api/jobsteps":
      return jobSteps(env, body);
    case "/api/stepinfo":
      return stepInfo(env, body);
    case "/api/transcript": {
      if (!/^[\w-]{11}$/.test(body.videoId || "")) throw new Error("Bad video id");
      return transcript(env, body.videoId);
    }
    default:
      return json({ error: "Not found" }, 404);
  }
}

// One line per AI call: tokens in/out (reasoning is part of out), cost in credits ($), cut = the answer hit
// its length limit, fixed = broken JSON was patched (a cut-off list keeps only the items that came whole).
function meter(env, model, u = {}, flags = {}) {
  if (!env._use) return;
  const n = (x) => (x != null && Number.isFinite(+x) ? +x : null);
  env._use.push({
    task: env._task || "", model,
    in: n(u?.input_tokens ?? u?.prompt_tokens),
    out: n(u?.output_tokens ?? u?.completion_tokens),
    think: n((u?.output_tokens_details || u?.completion_tokens_details)?.reasoning_tokens),
    cost: n(u?.cost),
    ...(flags.cut ? { cut: true } : {}),
    ...(flags.fixed ? { fixed: true } : {}),
  });
}
function useSummary(calls) {
  const sum = (k) => calls.reduce((a, c) => (c[k] == null ? a : (a ?? 0) + c[k]), null);
  const cost = sum("cost");
  return { calls, in: sum("in"), out: sum("out"), cost: cost == null ? null : +cost.toFixed(6) };
}


/* ----------------------------- cloud storage (KV) -----------------------------
   state           -> {state, updatedAt}  (everything except photos)
   photo:<key>     -> image data URL
   share:<token>   -> library project id                                         */

// shot:<video>:<step>[:x<id>]: <step> is the step's number when it was made, or n<id> for a step you
// added yourself; :x… = extra photos of a step (📸 Snap frame)
const PHOTO_KEY = /^(shot:[\w-]{11}:(\d+|n\w{1,20})(:x\w{1,20})?|saved:[\w]+)$/;

async function storage(env, request, url) {
  const m = request.method;
  if (url.pathname === "/api/sync") {
    if (m === "GET") return json((await env.STORE.get("state", "json")) || { state: null, updatedAt: 0 });
    if (m === "PUT") {
      const body = await request.json();
      // keep photos another device added (or removed) since this device last pulled
      const prev = await env.STORE.get("state", "json");
      const merged = globalThis.mergePhotoRefs(body.state, prev?.state);
      const doc = { state: body.state, updatedAt: Date.now() };
      await env.STORE.put("state", JSON.stringify(doc));
      return json({ updatedAt: doc.updatedAt, ...(merged ? { state: doc.state } : {}) });
    }
  }
  // Size of every photo in the cloud, so each device can upload what the cloud lacks (or has only a
  // tiny copy of) and download better copies than its own. Sizes ride along as KV metadata.
  if (url.pathname === "/api/photosizes" && m === "GET") {
    const sizes = {};
    const unknown = [];
    let cursor;
    do {
      const page = await env.STORE.list({ prefix: "photo:", cursor });
      for (const k of page.keys) {
        const key = k.name.slice(6);
        if (k.metadata?.n) sizes[key] = k.metadata.n;
        else unknown.push(key);
      }
      cursor = page.list_complete ? null : page.cursor;
    } while (cursor);
    // older photos have no size yet: read them once and store it (a few at a time per call)
    await Promise.all(unknown.slice(0, 50).map(async (key) => {
      const v = await env.STORE.get("photo:" + key);
      if (!v) return;
      sizes[key] = v.length;
      await env.STORE.put("photo:" + key, v, { metadata: { n: v.length } });
    }));
    unknown.slice(50).forEach((key) => (sizes[key] = -1)); // size not known yet
    return json({ sizes });
  }
  if (url.pathname === "/api/photo") {
    const k = url.searchParams.get("k") || "";
    if (!PHOTO_KEY.test(k)) return json({ error: "Bad photo key" }, 400);
    if (m === "GET") {
      const v = await env.STORE.get("photo:" + k);
      return v ? json({ data: v }) : json({ error: "Not found" }, 404);
    }
    if (m === "PUT") {
      const { data } = await request.json();
      if (!/^data:image\/(jpeg|png|webp);base64,/.test(data || "")) return json({ error: "Bad image" }, 400);
      await env.STORE.put("photo:" + k, data, { metadata: { n: data.length } });
      return json({ ok: true });
    }
    if (m === "DELETE") {
      await env.STORE.delete("photo:" + k);
      return json({ ok: true });
    }
  }
  if (url.pathname === "/api/share" && m === "POST") {
    const { projectId } = await request.json();
    const token = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
    await env.STORE.put("share:" + token, String(projectId));
    return json({ token });
  }
  return json({ error: "Not found" }, 404);
}

// Read-only view of one library project, for share links.
async function sharedView(env, token, photoKey) {
  const projectId = await env.STORE.get("share:" + token);
  const doc = projectId && (await env.STORE.get("state", "json"));
  const project = doc?.state?.library?.find((p) => p.id === projectId);
  if (!project) return json({ error: "This link no longer works" }, 404);
  const vids = Object.keys(project.snapshot?.breakdowns || {});
  const saved = (doc.state.saved || []).filter((x) => vids.includes(x.vid));
  if (!photoKey) return json({ project, saved });
  // only photos that belong to this project
  const okShot = vids.some((v) => photoKey.startsWith(`shot:${v}:`));
  const okSaved = saved.some((x) => photoKey === "saved:" + x.id);
  if (!okShot && !okSaved) return json({ error: "Not found" }, 404);
  const v = await env.STORE.get("photo:" + photoKey);
  return v ? json({ data: v }) : json({ error: "Not found" }, 404);
}

/* ----------------------------- helpers ----------------------------- */

// Logged in = the session cookie from /api/login, or (older app versions) the x-app-password header.
// The cookie holds an HMAC of the password, so changing APP_PASSWORD logs every device out.
const pwMatches = (env, pw) => String(pw || "").trim() === String(env.APP_PASSWORD || "").trim();
async function sessionToken(env) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(String(env.APP_PASSWORD).trim()), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("crh-session-v1"));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function isAuthed(env, request) {
  if (!env.APP_PASSWORD) return true;
  if (pwMatches(env, request.headers.get("x-app-password"))) return true;
  const c = (request.headers.get("cookie") || "").match(/(?:^|;\s*)crh=([0-9a-f]{64})/);
  return !!c && c[1] === (await sessionToken(env));
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

/* ----------------------------- AI modes (Settings) ----------------------------- */
// Three modes per job. Cheap = the tested defaults in wrangler.toml, which do every job (MODEL with
// FALLBACK_MODEL, VIDEO_MODEL watches video, PHOTO_MODEL reads images). Balanced and Best pick the newest
// model of a family from OpenRouter's live list, so new versions arrive on their own; if none is found,
// or the list can't be read, the job stays on the Cheap model (Best still thinks harder).
// Each kind of job stays with the family that's good at it (Jeremy, 2026-12-05):
//   reasoning (diagnosis, search, parts, step matching) -> DeepSeek: Flash, then the full model, then it thinking hard
//   watching video -> Gemini (the model that can watch YouTube): Flash, then Pro, then Pro thinking harder
//   picking photos -> Gemini, which reads images well and answers boxes in this exact [ymin,xmin,ymax,xmax] 0-1000 form
const TIERS = ["cheap", "balanced", "best"];
const KIND_OF = {
  "/api/diagnose": "text", "/api/ask": "text", "/api/videos": "text", "/api/prices": "text", "/api/jobsteps": "text",
  "/api/breakdown": "video", "/api/stepinfo": "video", "/api/pickframe": "photo", "/api/namestep": "photo",
};
// the full (Pro) DeepSeek, newest dated release first, e.g. deepseek-v4-pro-0813 (text only: never used for photos)
const DEEPSEEK_FULL = /^deepseek\/deepseek-v\d+(\.\d+)?-pro(-\d{4})?$/;
const GEMINI_PRO = /^google\/gemini-\d+(\.\d+)?-pro(-preview)?$/;
// kind -> env var it sets; per mode: family to pick from (newest wins), what it must read, reasoning effort
const MODES = {
  text: { env: "MODEL", balanced: { re: DEEPSEEK_FULL }, best: { re: DEEPSEEK_FULL, effort: "high" } },
  // Photos: the frames themselves (YouTube's small preview frames) limit quality more than the model does,
  // so the top modes stay modest: Flash thinking more, then Pro thinking a little (high effort cost ~1¢ a step).
  photo: { env: "PHOTO_MODEL", balanced: { effort: "medium" }, best: { re: GEMINI_PRO, need: "img", effort: "low" } },
  video: { env: "VIDEO_MODEL", balanced: { re: GEMINI_PRO, need: "vid" }, best: { re: GEMINI_PRO, need: "vid", effort: "medium" } },
};
const cheapModel = (env, kind) => (kind === "photo" ? env.PHOTO_MODEL || env.VIDEO_MODEL : env[MODES[kind].env]);
function modeModel(list, kind, mode) {
  const r = MODES[kind][mode];
  if (!r?.re) return null; // this mode keeps the Cheap model (and may just think more)
  return list.filter((m) => r.re.test(m.id) && (!r.need || m[r.need])).sort((a, b) => b.created - a.created)[0] || null;
}
async function withMode(env, kind, mode) {
  const r = MODES[kind][mode];
  const m = modeModel(await modelList(env).catch(() => []), kind, mode);
  const out = { ...env };
  if (m) out[MODES[kind].env] = m.id;
  if (r.effort) out[kind === "video" ? "VIDEO_EFFORT" : "LLM_EFFORT"] = r.effort;
  if (kind === "photo") out.LLM_ROOM = 3000; // picking 1 of 5 frames needs little thinking: keeps it to cents per video
  return out;
}

// OpenRouter's model list, trimmed. Cached per worker for an hour.
let modelCache = null;
async function modelList(env) {
  if (!modelCache || Date.now() - modelCache.at > 3600000) {
    const res = await fetch("https://openrouter.ai/api/v1/models", { headers: { authorization: `Bearer ${env.OPENROUTER_API_KEY}` }, signal: AbortSignal.timeout(20000) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !Array.isArray(data.data)) throw new Error(`OpenRouter models: ${data.error?.message || res.status}`);
    const per1M = (x) => (Number.isFinite(+x) && +x >= 0 ? Math.round(+x * 1e6 * 100) / 100 : null);
    const list = data.data.filter((m) => typeof m.id === "string").map((m) => ({
      id: m.id,
      name: String(m.name || m.id).slice(0, 80),
      created: +m.created || 0,
      inp: per1M(m.pricing?.prompt),
      out: per1M(m.pricing?.completion),
      img: (m.architecture?.input_modalities || []).includes("image"),
      vid: (m.architecture?.input_modalities || []).includes("video"),
    }));
    modelCache = { at: Date.now(), list };
  }
  return modelCache.list;
}

// For Settings: which model each mode uses for each kind of job, with its price.
async function models(env) {
  const list = await modelList(env).catch(() => []);
  const info = (id) => { const m = list.find((x) => x.id === id) || { id, name: id }; return { id: m.id, name: m.name, inp: m.inp ?? null, out: m.out ?? null }; };
  const modes = {};
  for (const kind of Object.keys(MODES)) {
    const cheap = info(cheapModel(env, kind));
    const pick = (mode) => { const m = modeModel(list, kind, mode); return { ...(m ? info(m.id) : cheap), effort: MODES[kind][mode]?.effort || null }; };
    modes[kind] = { cheap, balanced: pick("balanced"), best: pick("best") };
  }
  return { modes, listOk: list.length > 0 };
}

function carString(car = {}) {
  return [car.year, car.make, car.model, car.engine, car.trim, car.mileage ? `${car.mileage} miles` : ""]
    .filter(Boolean)
    .join(" ");
}

// Calls the main model; if it errors or returns broken JSON, retries once on FALLBACK_MODEL.
async function llm(env, messages, opts = {}) {
  try {
    return await llmOnce(env, messages, opts);
  } catch (e) {
    if (opts.model || !env.FALLBACK_MODEL) throw e;
    return llmOnce(env, messages, { ...opts, model: env.FALLBACK_MODEL });
  }
}

async function llmOnce(env, messages, { model, jsonMode = true, maxTokens = 4000, timeout = 60000 } = {}) {
  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    signal: AbortSignal.timeout(env.LLM_EFFORT ? timeout * 2 : timeout),
    headers: {
      authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
      "content-type": "application/json",
      "X-Title": "Car Repair Helper",
    },
    body: JSON.stringify({
      model: model || env.MODEL,
      messages,
      // Best mode: think harder (reasoning tokens count toward max_tokens, so leave room for them)
      // OpenRouter turns effort into a share of max_tokens for Gemini/Claude, so this room also caps the cost
      max_tokens: env.LLM_EFFORT ? maxTokens + (env.LLM_ROOM || 16000) : maxTokens,
      ...(env.LLM_EFFORT ? { reasoning: { effort: env.LLM_EFFORT } } : {}),
      ...(jsonMode ? { response_format: { type: "json_object" } } : {}),
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    throw new Error(`OpenRouter: ${data.error?.message || res.status}`);
  }
  const text = data.choices?.[0]?.message?.content || "";
  const fix = {};
  try {
    return jsonMode ? parseJson(text, fix) : text;
  } finally {
    meter(env, data.model || model || env.MODEL, data.usage, { cut: data.choices?.[0]?.finish_reason === "length", fixed: fix.fixed });
  }
}

// Gemini (via OpenRouter Responses API) can watch YouTube links directly.
// OpenRouter is occasionally flaky with videos (502 "upstream request failed", or an empty 200).
// Low reasoning effort: ~30s on a 25-min video instead of 50-70s, same step quality (tested 2026-11-12).
// One attempt gets up to 110s; only a fast failure is retried, never a slow one.
async function videoLlm(env, prompt, videoUrl) {
  let lastErr;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const t0 = Date.now();
    try {
      const res = await fetch("https://openrouter.ai/api/v1/responses", {
        method: "POST",
        signal: AbortSignal.timeout(110000),
        headers: {
          authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
          "content-type": "application/json",
          "X-Title": "Car Repair Helper",
        },
        body: JSON.stringify({
          model: env.VIDEO_MODEL,
          ...(/^google\//.test(env.VIDEO_MODEL) ? { provider: { order: ["google-ai-studio"] } } : {}),
          max_output_tokens: 16000, // reasoning shares this; 8000 could cut a long step list off
          reasoning: { effort: env.VIDEO_EFFORT || "low" },
          input: [
            {
              role: "user",
              content: [
                { type: "input_text", text: prompt },
                { type: "input_video", video_url: videoUrl },
              ],
            },
          ],
        }),
      });
      const raw = (await res.text()).trim();
      let data = {};
      try { data = JSON.parse(raw); } catch {}
      if (!res.ok || data.error || !raw) throw new Error(data.error?.message || raw.slice(0, 80) || `HTTP ${res.status}, empty reply`);
      // Only read the final answer, not the model's "reasoning" items.
      const text = (data.output || [])
        .filter((o) => o.type === "message")
        .flatMap((o) => o.content || [])
        .filter((c) => c.type === "output_text")
        .map((c) => c.text)
        .join("");
      // Cut off (status "incomplete", reason max_output_tokens): keep what came through, but say so.
      const cut = data.status === "incomplete" || !!data.incomplete_details;
      const fix = {};
      try { return parseJson(text, fix); } finally { meter(env, data.model || env.VIDEO_MODEL, data.usage, { cut, fixed: fix.fixed }); }
    } catch (e) {
      lastErr = e.name === "TimeoutError" ? new Error("timed out after 110s") : e;
      if (Date.now() - t0 > 30000) break; // slow failure: don't make the user wait twice
    }
  }
  throw new Error(`OpenRouter video: ${lastErr.message}`);
}

// Models sometimes wrap JSON in code fences or chat, or get cut off at max_tokens. Try, in order:
// the whole text, the outermost {...}, then (cut off) the longest prefix that ends on a complete
// object/array, closed off. A cut-off list keeps every item that came through whole.
function parseJson(text, info = {}) {
  text = String(text || "").replace(/```(?:json)?/gi, "").trim();
  try { return JSON.parse(text); } catch {}
  const start = text.indexOf("{");
  if (start >= 0) {
    const end = text.lastIndexOf("}");
    if (end > start) { try { return JSON.parse(text.slice(start, end + 1)); } catch {} }
    const fixed = closeTruncated(text.slice(start));
    if (fixed) { try { const r = JSON.parse(fixed); info.fixed = true; return r; } catch {} }
  }
  throw new Error("Model did not return valid JSON");
}

function closeTruncated(t) {
  const stack = [];
  let inStr = false, esc = false, cut = -1, cutStack = null;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === "{" || c === "[") stack.push(c === "{" ? "}" : "]");
    else if (c === "}" || c === "]") {
      stack.pop();
      if (!stack.length) return t.slice(0, i + 1);
      cut = i; cutStack = [...stack];
    }
  }
  if (cut < 0) return null;
  return t.slice(0, cut + 1).replace(/,\s*$/, "") + cutStack.reverse().join("");
}

/* ----------------------------- diagnose ----------------------------- */

async function diagnose(env, { car, symptoms, history = [] }) {
  const system = `You are a master ASE-certified auto technician helping a DIY owner diagnose their car.
Be specific to the exact vehicle (known common failures, TSBs, recalls for that model/engine).
Return ONLY JSON in this shape:
{
  "summary": "1-2 sentence plain-English read of the situation",
  "safety_warning": "string or empty — e.g. don't drive it if brakes/steering/fuel leak",
  "questions": ["up to 4 short questions whose answers would most narrow it down"],
  "problems": [
    {
      "name": "short problem name, e.g. 'Failing alternator'",
      "likelihood": 0-100,
      "why": "why this fits the symptoms on THIS car",
      "how_to_confirm": ["cheap/simple tests to confirm, in order"],
      "difficulty": "Easy | Moderate | Hard | Shop recommended",
      "time": "rough DIY time",
      "parts_cost": "rough parts cost USD",
      "shop_cost": "rough shop cost USD",
      "search_hint": "best short YouTube search phrase for fixing this on this car",
      "part": "the part to replace to fix it, e.g. 'alternator' (empty if the fix isn't a part swap)",
      "needs_video": true if confirming this is hard to do without watching someone test it (e.g. testing a sensor or a fuel pressure check), else false
    }
  ]
}
Give 3-6 problems sorted by likelihood (most likely first). Likelihoods should roughly reflect real-world odds.`;

  const messages = [
    { role: "system", content: system },
    { role: "user", content: `Vehicle: ${carString(car)}\nSymptoms: ${symptoms}` },
    ...history.map((h) => ({ role: h.role, content: h.content })),
  ];
  return llm(env, messages);
}

/* ----------------------------- ask ----------------------------- */

async function ask(env, { car, problem, question, context = "" }) {
  const answer = await llm(
    env,
    [
      {
        role: "system",
        content:
          "You are a master auto technician helping a DIY owner. Answer concisely and practically, specific to their exact vehicle. Include torque specs, part numbers, socket sizes, or safety notes when relevant. Use short markdown lists.",
      },
      {
        role: "user",
        content: `Vehicle: ${carString(car)}\n${problem ? `Working on: ${problem}\n` : ""}${context ? `Context: ${context}\n` : ""}\nQuestion: ${question}`,
      },
    ],
    { jsonMode: false, maxTokens: 2000 }
  );
  return { answer };
}

/* ----------------------------- parts prices ----------------------------- */
// Rough US retail price ranges from the model's knowledge. There's no free live-price API for
// RockAuto/AutoZone/etc., so the app pairs these estimates with search links to real stores.
// `have` = parts already on the job; `add` = new raw names (from videos or typed). Returns only
// parts that aren't already covered, merged so "alternator" and "New alternator (reman)" become one.
async function prices(env, { car, job = "", have = [], add = [] }) {
  add = add.map((x) => String(x).slice(0, 200)).filter(Boolean).slice(0, 40);
  if (!add.length) return { parts: [] };
  const out = await llm(env, [
    {
      role: "system",
      content: `You price car parts for a DIY owner in the US. Return ONLY JSON:
{"parts":[{"name":"short clean part name, e.g. 'Alternator'","qty":number to buy,"low":USD integer,"high":USD integer,"note":"one short line: OEM vs aftermarket, reman/core charge, kit vs single, or empty","search":"short store search phrase for this part on this car, e.g. 'alternator' or 'front brake pads ceramic'"}]}
Rules:
- One entry per distinct part to BUY. Merge duplicates and variants into one. Drop anything already in "Already on the list".
- Drop tools, and drop things that aren't bought (e.g. "old alternator", "bolts" that are reused).
- Fluids and consumables count (oil, coolant, threadlocker) if the job uses them.
- low/high = typical price for the whole qty at common US online/auto-parts stores, budget aftermarket to OEM. Be specific to this exact vehicle.`,
    },
    {
      role: "user",
      content: `Vehicle: ${carString(car)}\nJob: ${String(job).slice(0, 200)}\nAlready on the list: ${have.slice(0, 40).join("; ") || "(none)"}\nNew parts to price:\n${add.map((x) => "- " + x).join("\n")}`,
    },
  ]);
  const num = (n) => (Number.isFinite(Number(n)) && Number(n) >= 0 ? Math.round(Number(n)) : null);
  const parts = (out.parts || [])
    .filter((p) => p && p.name)
    .map((p) => {
      const nums = [num(p.low), num(p.high)].filter((n) => n != null);
      return {
        name: String(p.name).slice(0, 80),
        qty: Math.max(1, Math.round(Number(p.qty) || 1)),
        low: nums.length ? Math.min(...nums) : null,
        high: nums.length ? Math.max(...nums) : null,
        note: String(p.note || "").slice(0, 160),
        search: String(p.search || p.name).slice(0, 80),
      };
    });
  return { parts };
}

/* ----------------------------- job steps (sync steps across videos) ----------------------------- */
// Each video already has its own steps (/api/breakdown). This merges them into ONE list of job steps
// in the order the owner does the work, and tags every video step with the job step it belongs to,
// so the Workbench can show "step 3" from every video at its own timestamp. Text-only (cheap).
// In:  {car, job, videos:[{id, title, channel, steps:[{t, title, detail}]}]}
// Out: {steps:[{title, detail, tools:[], refs:[{vid, s (index into that video's steps), tip}]}]}
const MAX_STEPS = 60; // per video

async function jobSteps(env, body) {
  const vids = (Array.isArray(body.videos) ? body.videos : [])
    .filter((v) => /^[\w-]{11}$/.test(v?.id || "") && Array.isArray(v.steps) && v.steps.length)
    .slice(0, 8);
  if (vids.length < 2) throw new Error("Need at least 2 videos with steps");
  return aiJobSteps(env, { ...body, videos: vids }); // on failure the app matches by step names itself
}

async function aiJobSteps(env, { car, job = "", videos = [] }) {
  const clip = (x, n) => String(x || "").slice(0, n);
  const listing = videos
    .map((v, vi) => `Video ${vi + 1}: "${clip(v.title, 120)}" (${clip(v.channel, 60)})\n` +
      v.steps.slice(0, MAX_STEPS).map((s, si) => `  ${si + 1}. [${Math.round(Number(s.t) || 0)}s] ${clip(s.title, 100)} – ${clip(s.detail, 220)}`).join("\n"))
    .join("\n\n");
  const out = await llm(env, [
    {
      role: "system",
      content: `You merge several repair videos' step lists into ONE shared list of "job steps" for the owner's actual job, so they can see what every video shows for the same step.
Return ONLY JSON:
{"steps":[{"title":"short job step title","detail":"what to do, 1-2 sentences, combining the videos","tools":["tools/socket sizes for this step"],"refs":[{"v":video number,"s":step number in that video,"tip":"max 6 words, or empty"}]}]}
Keep it compact: no extra fields, detail max 2 short sentences, tip only when a video adds something useful (e.g. "breaker bar makes it easier").
Rules:
- Order job steps in the order the owner does the work on THIS car.
- These videos mostly show the SAME job, so most job steps should have refs from most videos. Go through every video's list and place every step that shows real work.
- refs list every video step that shows this job step. Each video step belongs to at most ONE job step. One job step may take several steps from the same video.
- A step only one video shows is still a job step if it is real work. Drop intros, talking, sponsor bits and end screens.
- Never invent a step no video shows: every job step needs at least one ref.
- 5-25 job steps. Only use video and step numbers from the list.`,
    },
    { role: "user", content: `Vehicle: ${carString(car)}\nJob: ${clip(job, 200)}\n\n${listing}` },
  ], { maxTokens: 16000, timeout: 100000 }); // 4-8 videos of refs is long; 6000 cut it off mid-JSON. 60s timed out.

  // Numbers can come back as "2", "Video 2" or "V2": take the digits.
  const num = (x) => Number(String(x ?? "").match(/\d+/)?.[0] ?? NaN);
  const used = new Set();
  const steps = (Array.isArray(out.steps) ? out.steps : [])
    .map((st) => {
      const refs = (Array.isArray(st?.refs) ? st.refs : [])
        .map((r) => ({ vi: num(r?.v ?? r?.video) - 1, si: num(r?.s ?? r?.step) - 1, tip: clip(r?.tip, 80) }))
        .filter(({ vi, si }) => videos[vi] && si >= 0 && si < Math.min(MAX_STEPS, videos[vi].steps.length))
        .filter(({ vi, si }) => !used.has(`${vi}:${si}`) && used.add(`${vi}:${si}`))
        .map(({ vi, si, tip }) => ({ vid: videos[vi].id, s: si, tip }));
      return {
        title: clip(st?.title, 100),
        detail: clip(st?.detail, 500),
        tools: (Array.isArray(st?.tools) ? st.tools : []).map((x) => clip(x, 60)).filter(Boolean).slice(0, 8),
        refs,
      };
    })
    .filter((st) => st.title && st.refs.length);
  if (!steps.length) throw new Error("Couldn't match the videos' steps – try again");

  // Second look: one pass tends to leave many of the other videos' steps out. Ask once where each
  // leftover step goes (or that it fits none), so "Same step, other videos" isn't mostly "not shown".
  const left = videos.flatMap((v, vi) => v.steps.slice(0, MAX_STEPS).map((st, si) => ({ vi, si, st })).filter(({ vi, si }) => !used.has(`${vi}:${si}`)));
  if (left.length) {
    try {
      const more = await llm(env, [
        {
          role: "system",
          content: `A repair job has a numbered list of job steps. Some steps from the repair videos were not placed yet. For each one, give the job step it shows the same work as, or 0 if it shows none of them (intro, talking, a different job).
Return ONLY JSON: {"place":[{"v":video number,"s":step number,"j":job step number or 0}]}`,
        },
        {
          role: "user",
          content: `Vehicle: ${carString(car)}\nJob: ${clip(job, 200)}\n\nJob steps:\n${steps.map((st, k) => `${k + 1}. ${st.title} – ${st.detail}`).join("\n")}\n\nNot placed yet:\n${left
            .slice(0, 120).map(({ vi, si, st }) => `Video ${vi + 1} step ${si + 1}: ${clip(st.title, 100)} – ${clip(st.detail, 160)}`).join("\n")}`,
        },
      ], { maxTokens: 8000, timeout: 90000 });
      const ok = new Set(left.map(({ vi, si }) => `${vi}:${si}`));
      for (const p of Array.isArray(more.place) ? more.place : []) {
        const vi = num(p?.v) - 1, si = num(p?.s) - 1, j = num(p?.j) - 1;
        const k = `${vi}:${si}`;
        if (!ok.has(k) || used.has(k)) continue;
        if (j === -1) { used.add(k); continue; } // 0 = intro / talking / another job: skip it on purpose
        if (!steps[j]) continue;
        used.add(k);
        steps[j].refs.push({ vid: videos[vi].id, s: si, tip: "" });
      }
    } catch {} // the first pass still stands; the leftovers are kept below
  }

  // Nothing goes missing: a step the AI didn't place anywhere (and didn't call intro/talk) becomes its
  // own job step, right after the job step holding that video's step before it.
  videos.forEach((v, vi) => {
    for (let si = 0; si < Math.min(MAX_STEPS, v.steps.length); si++) {
      if (used.has(`${vi}:${si}`)) continue;
      used.add(`${vi}:${si}`);
      let at = -1;
      for (let p = si - 1; p >= 0 && at < 0; p--) at = steps.findIndex((st) => st.refs.some((r) => r.vid === v.id && r.s === p));
      const st = v.steps[si];
      steps.splice(at + 1, 0, { title: clip(st.title, 100), detail: clip(st.detail, 500), tools: [], refs: [{ vid: v.id, s: si, tip: "" }] });
    }
  });
  const order = (r) => videos.findIndex((v) => v.id === r.vid) * 1000 + r.s;
  steps.forEach((st) => st.refs.sort((a, b) => order(a) - order(b)));
  return { steps: steps.filter((st) => st.title) };
}

/* ----------------------------- YouTube search ----------------------------- */

async function searchYouTube(env, query, limit = 8) {
  try {
    const vids = await scrapeSearch(query);
    if (vids.length) return vids.slice(0, limit);
  } catch (e) {
    // fall through to API
  }
  if (env.YOUTUBE_API_KEY) return apiSearch(env, query, limit);
  return [];
}

async function scrapeSearch(query) {
  const res = await fetch(
    `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=en&gl=US`,
    { headers: { "user-agent": UA, "accept-language": "en-US,en;q=0.9" } }
  );
  const html = await res.text();
  const m = html.match(/var ytInitialData = (\{.*?\});<\/script>/s);
  if (!m) return [];
  const data = JSON.parse(m[1]);
  const out = [];
  walk(data, (k, v) => {
    if (k === "videoRenderer" && v?.videoId) {
      out.push({
        id: v.videoId,
        title: v.title?.runs?.map((r) => r.text).join("") || "",
        channel: v.ownerText?.runs?.[0]?.text || "",
        length: v.lengthText?.simpleText || "",
        views: v.viewCountText?.simpleText || "",
        published: v.publishedTimeText?.simpleText || "",
        snippet: v.detailedMetadataSnippets?.[0]?.snippetText?.runs?.map((r) => r.text).join("") || "",
      });
    }
  });
  return out;
}

function walk(obj, fn) {
  if (!obj || typeof obj !== "object") return;
  for (const [k, v] of Object.entries(obj)) {
    fn(k, v);
    walk(v, fn);
  }
}

async function apiSearch(env, query, limit) {
  const s = await fetch(
    `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&maxResults=${limit}&q=${encodeURIComponent(query)}&key=${env.YOUTUBE_API_KEY}`
  ).then((r) => r.json());
  const ids = (s.items || []).map((i) => i.id.videoId).join(",");
  if (!ids) return [];
  const d = await fetch(
    `https://www.googleapis.com/youtube/v3/videos?part=snippet,contentDetails,statistics&id=${ids}&key=${env.YOUTUBE_API_KEY}`
  ).then((r) => r.json());
  return (d.items || []).map((v) => ({
    id: v.id,
    title: v.snippet.title,
    channel: v.snippet.channelTitle,
    length: isoDuration(v.contentDetails.duration),
    views: `${Number(v.statistics.viewCount || 0).toLocaleString()} views`,
    published: v.snippet.publishedAt?.slice(0, 10),
    snippet: v.snippet.description?.slice(0, 200) || "",
  }));
}

function isoDuration(d = "") {
  const m = d.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/) || [];
  const [h, mi, s] = [m[1] || 0, m[2] || 0, m[3] || 0].map(Number);
  return h ? `${h}:${String(mi).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${mi}:${String(s).padStart(2, "0")}`;
}

/* ----------------------------- videos (ordered playlist) -----------------------------
   Query fan-out: the AI writes 5-10 different searches for the same job (the words people
   actually use: "strut replacement", "front strut assembly", "quick strut", ...), all run at once,
   results merge by video id, and each video gets a score:
     found by many searches (strongest sign it's on-topic) + high in those results
     + exact car in the title + views + sensible length + not ancient
     + your own ⭐ ratings / ♥ favorite from past jobs (prefs, sent by the app).
   The AI then picks and orders 5-8 from the top-scored candidates. Each video carries
   found/of ("found in 4 of 7 searches") for the list. */

// "1.2M views" / "12,345 views" / "1,234" -> number (0 when unknown)
function viewCount(s = "") {
  const m = String(s).replace(/,/g, "").match(/([\d.]+)\s*([KMB])?/i);
  if (!m) return 0;
  return Math.round(parseFloat(m[1]) * ({ K: 1e3, M: 1e6, B: 1e9 }[(m[2] || "").toUpperCase()] || 1));
}
// "12:34" / "1:02:03" -> seconds (0 when unknown)
const lengthSecs = (s = "") => String(s).split(":").map(Number).reduce((a, n) => (isNaN(n) ? NaN : a * 60 + n), 0) || 0;
// "3 years ago" / "Streamed 2 months ago" / "2019-05-01" -> age in years (null when unknown)
function ageYears(s = "") {
  const m = String(s).match(/(\d+)\s*(second|minute|hour|day|week|month|year)/i);
  if (m) return +m[1] * { second: 0, minute: 0, hour: 0, day: 1 / 365, week: 1 / 52, month: 1 / 12, year: 1 }[m[2].toLowerCase()];
  const d = Date.parse(s);
  return isNaN(d) ? null : (Date.now() - d) / 3.156e10;
}
// How well a title names this car: model +15, make +5, a year (or year range) that covers it +5.
function carMatch(title, car = {}) {
  const t = ` ${String(title).toLowerCase().replace(/[^a-z0-9]+/g, " ")} `;
  const has = (w) => w && t.includes(` ${String(w).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `);
  let s = 0;
  if (has(car.model)) s += 15;
  if (has(car.make)) s += 5;
  const y = +car.year;
  if (y) {
    const ranges = [...String(title).matchAll(/\b((?:19|20)\d\d)\s*(?:[-–]\s*((?:19|20)?\d\d))?\b/g)];
    if (ranges.some((r) => { const a = +r[1], b = r[2] ? +(r[2].length === 2 ? r[1].slice(0, 2) + r[2] : r[2]) : a; return y >= a && y <= b; })) s += 5;
  }
  return s;
}
// Makes, to spot a video for a different car ("Toyota Camry strut" when you drive a Honda).
const MAKES = ["acura","alfa romeo","audi","bmw","buick","cadillac","chevrolet","chevy","chrysler","dodge","fiat","ford","genesis","gmc","honda","hyundai","infiniti","jaguar","jeep","kia","land rover","lexus","lincoln","mazda","mercedes","mitsubishi","nissan","pontiac","porsche","ram","saturn","scion","subaru","suzuki","tesla","toyota","volkswagen","vw","volvo"];
const SAME_MAKE = { chevy: "chevrolet", chevrolet: "chevy", vw: "volkswagen", volkswagen: "vw", ram: "dodge", dodge: "ram", gmc: "chevrolet" };
const norm = (x) => ` ${String(x || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
// Titles that are rarely a usable how-to.
const JUNK = /#shorts|\bcompilation\b|\breaction\b|\bprank\b|\basmr\b|\bfunny\b|\bfails?\b|\bunboxing\b|\bgiveaway\b|\bmeme\b|\bpodcast\b|\blive ?stream\b/i;

function scoreVideo(v, M, car, prefs, terms = [], chanCount = {}) {
  const t = norm(v.title);
  let s = (v.hits.length / M) * 40 + v.pos.reduce((a, p) => a + (1 - Math.min(p, 15) / 15), 0) / v.pos.length * 10;
  s += carMatch(v.title, car);
  const mine = norm(car?.make).trim();
  const other = MAKES.find((m) => m !== mine && SAME_MAKE[mine] !== m && t.includes(` ${m} `));
  if (other && !t.includes(` ${mine} `)) s -= 25; // a different car's video
  if (terms.length) s += terms.some((w) => t.includes(norm(w))) ? 8 : -10; // names the part / job (or doesn't)
  if (JUNK.test(v.title)) s -= 20;
  const views = viewCount(v.views), age = ageYears(v.published);
  s += Math.min(18, Math.log10(views + 1) * 3);
  if (age != null && views) s += Math.min(4, Math.max(0, Math.log10(views / Math.max(age, 0.5) + 1) - 3)); // still watched now
  const len = lengthSecs(v.length);
  if (len && len < 90) s -= 20; // shorts
  else if (len >= 180 && len <= 2700) s += 5;
  else if (len > 3600) s -= 5;
  if (age != null) s -= Math.min(6, Math.max(0, age - 4)); // a little off per year past 4
  if ((chanCount[v.channel] || 0) >= 2) s += 3; // a channel with several videos on this job knows the car
  const p = prefs[v.id];
  if (p) s += (p.fav ? 15 : 0) + (p.r ? (p.r - 2.5) * 6 : 0);
  return Math.round(s * 10) / 10;
}

// body: { car, problem, kind: "fix" | "check" | "more", prefs, exclude: [ids], have: [{id,title}], searched: [queries] }
//   kind "more" = keep collecting: new searches unlike the ones already run, skipping every id in exclude,
//   and picks that add to the videos the job already has.
async function findVideos(env, body) {
  const { car, problem } = body;
  const kind = ["fix", "check", "more"].includes(body.kind) ? body.kind : ["fix", "check"].includes(body.mode) ? body.mode : "fix";
  const prefs = body.prefs && typeof body.prefs === "object" ? body.prefs : {};
  const exclude = new Set((Array.isArray(body.exclude) ? body.exclude : []).slice(0, 400).map(String));
  const have = (Array.isArray(body.have) ? body.have : []).slice(0, 40).map((v) => String(v?.title || "").slice(0, 120)).filter(Boolean);
  const before = (Array.isArray(body.searched) ? body.searched : []).slice(0, 60).map((q) => String(q).slice(0, 120));
  const carStr = carString(car);
  const plan = await llm(env, [
    {
      role: "system",
      content: (kind === "check"
        ? `Write YouTube searches for videos that show how to TEST / CONFIRM a suspected car problem (not how to repair it).
Stages, e.g. "Symptoms to look for", "How to test it". Write 5-7 searches.`
        : kind === "more"
        ? `The owner already has videos for this car job and wants MORE good ones. Write 6-8 NEW YouTube searches that are NOT
rewordings of the searches already run: other names for the part, the platform/generation code, sister models that share the
part, close-up sub-tasks (e.g. "sway bar link", "strut mount", "alignment after strut"), common problems and tips for this job.${body.testing ? `
These are videos on how to TEST / CONFIRM the problem, not repair it: keep every search about testing and symptoms.` : ""}`
        : `Write YouTube searches to help a DIYer fix a car problem from start to finish.
Stages in the order the owner needs them, e.g. "Confirm the diagnosis", "Removal / replacement", "Reassembly & final checks". Write 6-10 searches.`) + `
Most searches should be the SAME job worded differently, the way different mechanics title their videos: other names for the part
(e.g. "strut replacement", "front strut assembly install", "quick strut", "coil spring and strut", "shock absorber replacement"),
DIY vs mechanic wording, "how to" vs "replace" vs "install". Each search must find something the others might miss.
Most include year, make, model (engine if relevant); 1-2 use only make + model or the platform/generation name, since many
videos cover a range of years. Keep them short like a real person types.
Also give "terms": 3-8 single words or short phrases a good video's title would contain for this job (part names and synonyms,
e.g. "strut", "shock", "coil spring"), lowercase, no car names.
Return JSON: {"queries":[{"stage":"stage name","query":"youtube search"}],"terms":["..."]}`,
    },
    { role: "user", content: `Vehicle: ${carStr}\nProblem: ${problem.name || problem}\nHint: ${problem.search_hint || ""}${before.length ? `\nSearches already run (don't repeat): ${before.join(" | ")}` : ""}` },
  ]);

  const seenQ = new Set(before.map((q) => q.toLowerCase().trim()));
  const queries = (plan.queries || [])
    .filter((q) => q?.query && !seenQ.has(String(q.query).toLowerCase().trim()) && seenQ.add(String(q.query).toLowerCase().trim()))
    .slice(0, 10);
  const terms = (Array.isArray(plan.terms) ? plan.terms : []).map((w) => String(w).toLowerCase().trim()).filter((w) => w && w.length < 40).slice(0, 10);
  const results = await Promise.all(queries.map((q) => searchYouTube(env, String(q.query).slice(0, 120), 15).catch(() => [])));
  const ran = results.filter((r) => r.length).length; // searches YouTube actually answered

  const byId = {};
  queries.forEach((q, i) => results[i].forEach((v, pos) => {
    if (exclude.has(v.id)) return;
    const c = (byId[v.id] ||= { ...v, hits: [], pos: [], stages: [] });
    if (c.hits.includes(i)) return;
    c.hits.push(i); c.pos.push(pos);
    if (q.stage && !c.stages.includes(q.stage)) c.stages.push(q.stage);
  }));
  const M = Math.max(1, ran);
  const chanCount = {};
  for (const v of Object.values(byId)) if (v.channel) chanCount[v.channel] = (chanCount[v.channel] || 0) + 1;
  const pool = Object.values(byId).map((v) => ({ ...v, score: scoreVideo(v, M, car, prefs, terms, chanCount) })).sort((a, b) => b.score - a.score);
  const searched = queries.map((q) => q.query);
  if (!pool.length) {
    return { videos: [], searched, note: kind === "more"
      ? "No new videos turned up. Try again later, or rate the ones you have so the next search knows what you like."
      : "YouTube search returned nothing. If this keeps happening, add a YOUTUBE_API_KEY secret." };
  }
  const top = pool.slice(0, 20);
  const shape = (v, extra) => ({
    id: v.id, title: v.title, channel: v.channel, length: v.length, views: v.views, published: v.published,
    found: v.hits.length, of: M, score: v.score, ...extra,
  });

  let ranked;
  try {
    ranked = await llm(env, [
      {
        role: "system",
        content: (kind === "check"
          ? `You pick and ORDER the best YouTube videos that show how to TEST / CONFIRM a suspected car problem before buying parts.
Skip pure repair videos, shorts and clickbait. 2-5 videos.
Return JSON: {"playlist":[{"id":"videoId","stage":"stage name","why":"one line on what test it shows"}]}`
          : kind === "more"
          ? `The owner already has the videos listed under "Already have". Pick 3-6 MORE that add something: a clearer walkthrough,
a different angle or method, a sub-task or gotcha the others skip. Skip anything that just repeats one they have.
Return JSON: {"playlist":[{"id":"videoId","stage":"stage name","why":"one line on what this adds"}]}`
          : `You pick and ORDER the best YouTube videos to walk a DIYer through a repair from start to finish.
Prefer clear how-to videos from real mechanics. Skip shorts, ads, unrelated models, clickbait. 5-8 videos.
Order by the sequence they should be watched (diagnose first, then the fix).
Return JSON: {"playlist":[{"id":"videoId","stage":"stage name","why":"one line on what this video gives them / what to watch for"}]}`) + `
Candidates come pre-scored: "found in N of M searches" is the strongest sign a video is on-topic (it surfaced under many different
wordings); score also counts exact-car title match (and a penalty for another make), the part named in the title, views,
sensible length, recency and the owner's own past ratings (♥/★).
Favour high scores, but the exact vehicle generation/engine beats raw popularity. Never pick a video for a different make or a
clearly different model generation, or one whose title and snippet aren't about this job. Don't pick two videos that do the same
thing unless both are excellent. Fewer good videos beat padding the list. Only use ids from the list.`,
      },
      {
        role: "user",
        content: `Vehicle: ${carStr}\nProblem: ${problem.name || problem}\nSearches run: ${M}${have.length ? `\n\nAlready have:\n${have.map((x) => `- ${x}`).join("\n")}` : ""}\n\nCandidates (best score first):\n${top
          .map((v) => `- id=${v.id} | score ${v.score} | found in ${v.hits.length} of ${M} searches | ${v.title} | ${v.channel} | ${v.length} | ${v.views} | ${v.published || ""}${prefs[v.id]?.fav ? " | ♥ owner's favorite" : ""}${prefs[v.id]?.r ? ` | owner rated ★${prefs[v.id].r}` : ""} | stages: ${v.stages.join(", ")}${v.snippet ? ` | "${String(v.snippet).slice(0, 140)}"` : ""}`)
          .join("\n")}`,
      },
    ]);
  } catch { ranked = {}; }

  const topBy = Object.fromEntries(top.map((v) => [v.id, v]));
  const used = new Set();
  let videos = (ranked.playlist || [])
    .filter((p) => topBy[p.id] && !used.has(p.id) && used.add(p.id))
    .slice(0, 8)
    .map((p) => shape(topBy[p.id], { stage: p.stage || topBy[p.id].stages[0] || "", why: p.why || "" }));
  // The picker failed or returned nothing usable: fall back to the best scores.
  if (!videos.length) videos = top.filter((v) => v.score >= top[0].score * 0.6).slice(0, kind === "fix" ? 6 : 4).map((v) => shape(v, { stage: v.stages[0] || "", why: "" }));
  return { videos, searched };
}

/* ----------------------------- breakdown (timestamped steps) ----------------------------- */

const STEPS_SCHEMA = `Return ONLY JSON:
{
  "overview": "1-2 sentences on what this video covers and whether it matches the user's car",
  "tools": ["tools / socket sizes shown or mentioned"],
  "parts": ["parts / fluids needed"],
  "specs": ["torque specs, fluid capacities, gaps etc. mentioned"],
  "steps": [
    {
      "start": "MM:SS" when this step BEGINS: the moment the narrator starts saying what this step is, or the hands first move on to it (listen to the audio),
      "t": "MM:SS" (H:MM:SS past an hour), the moment to screenshot,
      "title": "short step title",
      "detail": "what to do",
      "look_at": "exactly what is on screen at t: which bolt/clip/connector, its size, where it is relative to other parts",
      "box": [ymin, xmin, ymax, xmax] of that bolt/part in the frame at t, each 0-1000, or null if not clearly visible,
      "warning": "optional gotcha or empty"
    }
  ]
}
Think like someone pausing the video to take a screenshot of each important moment: every bolt location, connector, clip, part orientation, and before/after view.
One step per part or fastener group (each bolt set, connector, clip, part coming off or going on). There is no limit on the number of steps: cover the whole video to the end, and never fold several actions into one final step. If the video only says the rest is "the reverse of removal", make one step saying so. Steps in order. Write every time as "MM:SS", as the video's clock shows it. Pick t where the key part is clearly in frame (hands not covering it), not when the narrator just talks. start is never after t, and never before the previous step's t.`;

async function breakdown(env, { videoId, car, problem, length = "", deep = true }) {
  if (!/^[\w-]{11}$/.test(videoId || "")) throw new Error("Bad video id");
  // Captions come in alongside (read-only for now, doc Phase 1): never slows or breaks the breakdown.
  const txP = transcript(env, videoId).catch((e) => ({ error: e.message }));
  const meta = await videoMeta(videoId);
  const context = `Vehicle: ${carString(car)}\nRepair: ${problem?.name || problem || ""}`;

  let result;
  let source;

  // 1) Best: let a video-capable model actually watch the video.
  if (deep) {
    try {
      result = await videoLlm(
        env,
        `You are a master mechanic turning a repair video into a step-by-step guide.\n${STEPS_SCHEMA}\n\n${context}\n${length ? `The video is ${length} long – every timestamp must be inside that (no steps from the intro/outro/end screen).\n` : ""}Watch this video and break it into steps with accurate timestamps.`,
        `https://www.youtube.com/watch?v=${videoId}`
      );
      source = "watched the video";
    } catch (e) {
      source = `video model failed (${e.message}); used text`;
    }
  }

  // 2) Fallback: description/chapters only.
  if (!result) {
    result = await llm(
      env,
      [
        { role: "system", content: `You are a master mechanic turning a repair video into a step-by-step guide.\n${STEPS_SCHEMA}\nYou cannot see the video: estimate from chapters/description and the video length, set every box to null, and say timestamps are estimates in overview.` },
        {
          role: "user",
          content: `${context}\nVideo title: ${meta.title}\nLength: ${length || meta.lengthSeconds || "?"}\nChapters:\n${meta.chapters.join("\n") || "(none)"}\nDescription:\n${meta.description}`,
        },
      ],
      { maxTokens: 6000 }
    );
    source = source || "used description only (estimates)";
  }

  // Times come back as "MM:SS" (older answers: seconds). Every step keeps the AI's own first guess in
  // `ai`, which nothing edits later, so Jeremy's syncs can be measured against it.
  const dur = parseLength(length) || meta.lengthSeconds;
  const raw = { steps: 0, dropped: 0, late: [], plain: 0 };
  if (Array.isArray(result.steps)) {
    raw.steps = result.steps.length;
    result.steps = result.steps
      .map((st) => {
        if (/^\s*\d+\s*$/.test(String(st.t ?? ""))) raw.plain++; // a bare number where MM:SS was asked
        const t = Math.max(0, Math.round(toSec(st.t) ?? 0));
        const s0 = toSec(st.start);
        const s1 = s0 == null ? null : Math.round(s0);
        return {
          ...st, t,
          start: s1 != null && s1 >= 0 && s1 <= t && t - s1 <= 60 ? s1 : null, // when the step begins (guided photos land here)
          ai: { start: s1, t },
        };
      })
      .filter((st) => {
        // Drop steps the model placed past the end of the video (they'd show the end screen), but say so.
        if (!dur || st.t < dur - 3) return true;
        raw.dropped++;
        raw.late.push({ title: String(st.title || "").slice(0, 80), t: st.t });
        return false;
      })
      .sort((a, b) => a.t - b.t);
  }
  if (!raw.late.length) delete raw.late;
  // Cut off or patched JSON: the last steps may be missing. Never silent (doc R6).
  const kept = (env._use || []).at(-1); // the call whose answer we kept is always the last one
  const cut = !!(kept && (kept.cut || kept.fixed));
  // For each step, the caption line being spoken at the AI's start (or t): lets us see how far the
  // AI's times are from the words (doc E3) without changing anything yet.
  const tx = await txP;
  let caps = null;
  if (tx.lines?.length && Array.isArray(result.steps)) {
    for (const st of result.steps) {
      const at = st.start ?? st.t;
      const i = lineAt(tx.lines, at);
      if (i >= 0) st.cap = { i: i + 1, s: tx.lines[i].s, x: tx.lines[i].x.slice(0, 120) };
    }
    caps = { lines: tx.lines.length, lang: tx.lang || "", cached: !!tx.cached };
  } else caps = { lines: 0, why: tx.error || "no captions" };
  return { ...result, source, meta, raw, captions: caps, ...(cut ? { cut: true } : {}) };
}

/* ----------------------------- transcript (captions with exact times) ----------------------------- */
// YouTube's own captions via Supadata (YouTube blocks caption requests from Cloudflare). Native captions
// only (1 credit), never AI transcription (2 credits a minute). Fragments are merged into ~sentence lines
// of up to ~8 s: lines[] = { s: start s, e: end s, x: text }. Cached in KV by video id with no expiry.
const TX_VER = 1;
async function transcript(env, videoId) {
  const key = `tx:${videoId}`;
  if (env.STORE) {
    const hit = await env.STORE.get(key, "json").catch(() => null);
    if (hit?.v === TX_VER) return { ...hit, cached: true };
  }
  if (!env.SUPADATA_API_KEY) throw new Error("SUPADATA_API_KEY is not set on the server");
  const url = `https://api.supadata.ai/v1/transcript?mode=native&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}`;
  const res = await fetch(url, { headers: { "x-api-key": env.SUPADATA_API_KEY }, signal: AbortSignal.timeout(30000) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Supadata ${res.status}: ${data.message || data.error || "no transcript"}`);
  const parts = Array.isArray(data.content) ? data.content : [];
  if (!parts.length) throw new Error("This video has no captions");
  const out = { v: TX_VER, lang: data.lang || "", lines: mergeCaptions(parts) };
  if (env.STORE) await env.STORE.put(key, JSON.stringify(out)).catch(() => {});
  return out;
}

function mergeCaptions(parts) {
  const lines = [];
  let cur = null;
  for (const p of parts) {
    const x = String(p.text || "").replace(/\s+/g, " ").trim();
    if (!x) continue;
    const s = (+p.offset || 0) / 1000, e = s + (+p.duration || 0) / 1000;
    if (cur && s - cur.s < 8 && !/[.!?]$/.test(cur.x)) { cur.x += " " + x; cur.e = Math.max(cur.e, e); continue; }
    if (cur) lines.push(cur);
    cur = { s, e, x };
  }
  if (cur) lines.push(cur);
  return lines.map((l) => ({ s: +l.s.toFixed(1), e: +l.e.toFixed(1), x: l.x }));
}

// Index of the caption line spoken at second `t` (the last line starting at or before it), or -1.
function lineAt(lines, t) {
  if (!Number.isFinite(+t)) return -1;
  let i = -1;
  for (let k = 0; k < lines.length && lines[k].s <= +t; k++) i = k;
  return i;
}

// "MM:SS" / "H:MM:SS" / seconds -> seconds, or null when there is no usable time.
function toSec(v) {
  if (v == null || v === "") return null;
  const n = String(v).includes(":") ? parseLength(String(v).trim()) : Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/* ----------------------------- fill in a step you added yourself ----------------------------- */
// You type what the step is ("spray down brake assembly"); the video model watches the video and finds
// when it happens, with the details. Falls back to the description/chapters when the video can't be watched.
const clipS = (x, n) => String(x || "").slice(0, n);
async function stepInfo(env, { videoId, car, problem, title = "", t = null, before = "", after = "" }) {
  if (!/^[\w-]{11}$/.test(videoId || "")) throw new Error("Bad video id");
  title = clipS(title, 200);
  if (!title) throw new Error("Type what the step is first");
  const ask = `You are a master mechanic. A user is following this repair video and added their own step:
"${title}"
Vehicle: ${carString(car)}
Repair: ${problem?.name || problem || ""}
${Number.isFinite(+t) && t != null ? `They think it happens around ${Math.round(+t)} seconds in.\n` : ""}${before ? `The step before it: ${clipS(before, 200)}\n` : ""}${after ? `The step after it: ${clipS(after, 200)}\n` : ""}
Find where the video shows this step. Return ONLY JSON:
{"t": seconds into the video where this step starts (integer), or null if the video never shows it,
 "title": "short step title (keep the user's meaning)",
 "detail": "what to do, as the video shows it (1-3 sentences)",
 "look_at": "exactly what is on screen at t: which bolt/part, where",
 "warning": "a gotcha the video mentions, or empty"}`;
  let r, source;
  try { r = await videoLlm(env, ask, `https://www.youtube.com/watch?v=${videoId}`); source = "watched the video"; }
  catch (e) {
    const meta = await videoMeta(videoId);
    r = await llm(env, [{ role: "system", content: "You cannot see the video; estimate from its chapters and description. Return ONLY JSON." },
      { role: "user", content: `${ask}\n\nVideo title: ${meta.title}\nLength: ${meta.lengthSeconds}s\nChapters:\n${meta.chapters.join("\n") || "(none)"}\nDescription:\n${meta.description}` }], { maxTokens: 1500 });
    source = `estimate (${clipS(e.message, 60)})`;
  }
  const tt = r?.t == null || !Number.isFinite(+r.t) ? null : Math.max(0, Math.round(+r.t));
  return { t: tt, title: clipS(r?.title || title, 120), detail: clipS(r?.detail || "", 600), look_at: clipS(r?.look_at || "", 300), warning: clipS(r?.warning || "", 300), source };
}

/* ----------------------------- pick the best screenshot for a step ----------------------------- */

// The browser grabs a few sharp frames around a step's timestamp; a vision model (PHOTO_MODEL) looks at them and
// says which one actually shows the part (and where), or that none does – so a step never gets a
// photo of the wrong moment, and the orange box is drawn on the photo the user really sees.
async function pickFrame(env, { car, problem, step = {}, frames }) {
  if (!Array.isArray(frames) || !frames.length || frames.length > 6) throw new Error("Send 1-6 frames");
  if (frames.some((f) => typeof f !== "string" || !f.startsWith("data:image/jpeg;base64,") || f.length > 700000)) throw new Error("Bad frame");
  const clip = (x, n) => String(x || "").slice(0, n);
  const content = [
    {
      type: "text",
      text: `You are a master mechanic choosing the photo for one step of a repair guide. The owner will look at this photo while working on the car, so it must clearly show the part they need to find.
Vehicle: ${carString(car)}
Repair: ${clip(problem?.name || problem, 200)}
Step: ${clip(step.title, 200)} – ${clip(step.detail, 600)}
The photo should show: ${clip(step.look_at, 600)}

Below are ${frames.length} frames from the repair video, a moment apart. Pick the ONE where that part is easiest to see and find: in frame, in focus, well lit, not hidden by a hand or tool, not a title card, talking head or mid-transition blur.
Avoid frames with video-player overlays drawn on top of the picture: a play or pause button/icon, a progress bar, a title bar, "More videos" or other buttons. Pick a clean frame whenever one shows the part.
It must be that exact part, not a similar bolt or connector somewhere else on the engine. If it is not clearly visible in any frame, answer 0 – no photo is better than a misleading one.
Return ONLY JSON: {"best": frame number (1-${frames.length}) or 0, "box": [ymin, xmin, ymax, xmax] of the part in the chosen frame, each 0-1000, or null, "ui": true if the chosen frame has a player overlay (play/pause icon etc.), else false, "why": "a few words"}`,
    },
  ];
  frames.forEach((f, i) => content.push({ type: "text", text: `Frame ${i + 1}:` }, { type: "image_url", image_url: { url: f } }));
  const model = env.PHOTO_MODEL || env.VIDEO_MODEL;
  const r = await llmOnce(env, [{ role: "user", content }], { model, maxTokens: 1500 }).catch((e) => {
    // the photo model failed: FALLBACK_MODEL (reads images too) still does the job
    const base = env.FALLBACK_MODEL;
    if (!base || base === model) throw e;
    return llmOnce(env, [{ role: "user", content }], { model: base, maxTokens: 1500 });
  });
  const best = Number.isInteger(r.best) && r.best >= 1 && r.best <= frames.length ? r.best : 0;
  const box = best && Array.isArray(r.box) && r.box.length === 4 && r.box.every((n) => Number.isFinite(+n)) ? r.box.map((n) => Math.round(+n)) : null;
  return { best, box, ui: best ? r.ui === true : false, why: clip(r.why, 120) };
}

// A step you made from a photo in the snap screen (or by ✂ splitting a step's photos): the photo model
// names it from that photo and the steps around it. Cheap: one image, short answer.
async function nameStep(env, { car, problem, frame, before = "", after = "" }) {
  if (typeof frame !== "string" || !frame.startsWith("data:image/jpeg;base64,") || frame.length > 700000) throw new Error("Bad frame");
  const clip = (x, n) => String(x || "").slice(0, n);
  const text = `You are a master mechanic writing one step of a repair guide from a frame of the repair video.
Vehicle: ${carString(car)}
Repair: ${clip(problem?.name || problem, 200)}
${before ? `The step before it: ${clip(before, 200)}\n` : ""}${after ? `The step after it: ${clip(after, 200)}\n` : ""}
Say what is being done at this moment, as a step. Return ONLY JSON:
{"title": "short step title, imperative (e.g. Remove the caliper bolts)", "detail": "what to do, 1-2 sentences", "look_at": "what this photo shows: which part, where"}`;
  const model = env.PHOTO_MODEL || env.VIDEO_MODEL;
  const r = await llmOnce(env, [{ role: "user", content: [{ type: "text", text }, { type: "image_url", image_url: { url: frame } }] }], { model, maxTokens: 800 });
  return { title: clip(r.title, 120), detail: clip(r.detail, 500), look_at: clip(r.look_at, 300) };
}

// 🔍 Thorough photos: the browser sends ~35 small frames (one a second) from the stretch where a step
// happens; the cheap photo model (PHOTO_MODEL, never the pricier modes: this is the bulk pass) names the
// best 5, which then go to pickFrame as usual. About a third of a cent a step.
async function shortlistFrames(env, { car, problem, step = {}, frames }) {
  if (!Array.isArray(frames) || !frames.length || frames.length > 48) throw new Error("Send 1-48 frames");
  if (frames.some((f) => typeof f !== "string" || !f.startsWith("data:image/jpeg;base64,") || f.length > 120000)) throw new Error("Bad frame");
  const clip = (x, n) => String(x || "").slice(0, n);
  const content = [{
    type: "text",
    text: `You are a master mechanic choosing photos for one step of a repair guide.
Vehicle: ${carString(car)}
Repair: ${clip(problem?.name || problem, 200)}
Step: ${clip(step.title, 200)} – ${clip(step.detail, 600)}
The photo should show: ${clip(step.look_at, 600)}

Below are ${frames.length} frames from the repair video, one second apart. Name up to 5 frames where that exact part is clearest: in frame, in focus, not hidden by hands or tools, no title card, talking head, transition blur or video-player overlay. Prefer frames from different moments over near-duplicates. If none shows it, return an empty list.
Return ONLY JSON: {"picks": [frame numbers, best first], "why": "a few words"}`,
  }];
  frames.forEach((f, i) => content.push({ type: "text", text: `Frame ${i + 1}:` }, { type: "image_url", image_url: { url: f } }));
  const model = env.PHOTO_MODEL || env.VIDEO_MODEL;
  const r = await llmOnce(env, [{ role: "user", content }], { model, maxTokens: 800, timeout: 90000 });
  const picks = (Array.isArray(r.picks) ? r.picks : []).map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= frames.length).slice(0, 5);
  return { picks, why: clip(r.why, 120) };
}

function parseLength(str = "") {
  const parts = String(str).split(":").map(Number);
  if (!parts.length || parts.some(isNaN)) return 0;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

async function videoMeta(videoId) {
  const meta = { title: "", description: "", chapters: [], lengthSeconds: 0 };
  try {
    const html = await fetch(`https://www.youtube.com/watch?v=${videoId}&hl=en`, {
      headers: { "user-agent": UA, "accept-language": "en-US,en;q=0.9" },
    }).then((r) => r.text());
    const m = html.match(/var ytInitialData = (\{.*?\});<\/script>/s);
    if (m) {
      walk(JSON.parse(m[1]), (k, v) => {
        if (k === "videoPrimaryInfoRenderer" && !meta.title) meta.title = v.title?.runs?.map((r) => r.text).join("") || "";
        if (k === "videoSecondaryInfoRenderer" && !meta.description) meta.description = v.attributedDescription?.content || "";
        if (k === "chapterRenderer") meta.chapters.push(`${Math.floor(v.timeRangeStartMillis / 1000)}s: ${v.title?.simpleText}`);
        if (k === "macroMarkersListItemRenderer" && v.timeDescription?.simpleText)
          meta.chapters.push(`${v.timeDescription.simpleText}: ${v.title?.simpleText || ""}`);
      });
    }
    meta.description = meta.description.slice(0, 5000);
    meta.chapters = [...new Set(meta.chapters)].slice(0, 60);
    meta.lengthSeconds = Number((html.match(/"lengthSeconds":"(\d+)"/) || [])[1] || 0);
  } catch {}
  return meta;
}

/* ----------------------------- storyboard frames (screenshots without a computer) -----------------------------
   YouTube keeps "storyboard" sprite sheets for every video: small real frames every few seconds (the
   pictures you see when you hover the progress bar). We read the video's storyboard spec, then return the
   sheets that hold the frames around each step's time. The browser cuts the frames out. Works on any device.
   spec = "<url with $L and $N>|<level>|<level>…", level = "w#h#count#cols#rows#interval_ms#name#sigh"      */

const YT_HEADERS = {
  "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
  "accept-language": "en-US,en;q=0.9",
  cookie: "CONSENT=YES+cb; SOCS=CAI",
};

// YouTube often refuses Cloudflare's servers ("confirm you're not a bot"), mostly on the watch page and the
// WEB client, so we try several of YouTube's own player clients before giving up.
const YT_CLIENTS = [
  { name: "WEB", version: "2.20241126.01.00" },
  { name: "WEB_EMBEDDED_PLAYER", version: "1.20241201.00.00", embed: true },
  { name: "TVHTML5_SIMPLY_EMBEDDED_PLAYER", version: "2.0", embed: true },
  { name: "MWEB", version: "2.20241202.07.00" },
  { name: "ANDROID_VR", version: "1.60.19", extra: { androidSdkVersion: 32, osName: "Android", osVersion: "12L" },
    ua: "com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip" },
  { name: "IOS", version: "20.10.4", extra: { deviceMake: "Apple", deviceModel: "iPhone16,2", osName: "iPhone", osVersion: "18.3.2.22D82" },
    ua: "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)" },
];

// Some clients get only the smaller preview sizes; keep the biggest we see, stop once it's full size.
const specArea = (spec) => Math.max(0, ...spec.split("|").slice(1).map((p) => { const [w, h] = p.split("#"); return (+w || 0) * (+h || 0); }));
const FULL = 160 * 90;

async function storyboardSpec(id) {
  const why = [];
  let best = null;
  const take = (spec) => { if (!best || specArea(spec) > specArea(best)) best = spec; return specArea(best) >= FULL; };
  // 1) the watch page
  try {
    const html = await (await fetch(`https://www.youtube.com/watch?v=${id}&hl=en`, { headers: YT_HEADERS })).text();
    const m = html.match(/"playerStoryboardSpecRenderer":\{"spec":"((?:[^"\\]|\\.)*)"/);
    if (m && take(JSON.parse(`"${m[1]}"`))) return best;
    why.push("page:" + ((html.match(/"playabilityStatus":\{"status":"(\w+)"/) || [])[1] || "no-spec"));
  } catch (e) { why.push("page:" + e.message); }
  // 2) YouTube's own player API, as each kind of player
  for (const c of YT_CLIENTS) {
    try {
      const body = { videoId: id, context: { client: { clientName: c.name, clientVersion: c.version, hl: "en", gl: "US", ...(c.extra || {}) } } };
      if (c.embed) body.context.thirdParty = { embedUrl: "https://www.google.com/" };
      const r = await fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
        method: "POST",
        headers: { ...YT_HEADERS, ...(c.ua ? { "user-agent": c.ua } : {}), "content-type": "application/json", origin: "https://www.youtube.com" },
        body: JSON.stringify(body),
      });
      const j = await r.json().catch(() => ({}));
      const spec = j?.storyboards?.playerStoryboardSpecRenderer?.spec;
      if (spec && take(spec)) return best;
      if (spec) { why.push(`${c.name}:small`); continue; }
      why.push(`${c.name}:${r.status}/${j?.playabilityStatus?.status || "no-spec"}`);
    } catch (e) { why.push(`${c.name}:${e.message}`); }
  }
  if (best) return best;
  console.log("storyboard spec missing", id, why.join(" "));
  const err = new Error("YouTube didn't share this video's preview frames");
  err.why = why;
  throw err;
}

function parseSpec(spec) {
  const [base, ...parts] = spec.split("|");
  const levels = parts.map((p, L) => {
    const [w, h, count, cols, rows, interval, name, sigh] = p.split("#");
    return { L, w: +w, h: +h, count: +count, cols: +cols, rows: +rows, interval: +interval, name, sigh };
  }).filter((x) => x.w && x.count && x.cols && x.rows && x.interval > 0 && x.name);
  if (!levels.length) throw new Error("No preview frames for this video");
  const lv = levels.sort((a, b) => b.w - a.w)[0]; // the biggest frames
  const sheetUrl = (n) => {
    let u = base.replace("$L", String(lv.L)).replace("$N", lv.name.replace("$M", String(n)));
    if (lv.sigh) u += (u.includes("?") ? "&" : "?") + "sigh=" + encodeURIComponent(lv.sigh);
    return u;
  };
  return { ...lv, sheetUrl };
}

function b64(buf) {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// YouTube refuses the preview-frame list from Cloudflare now and then (it varies by minute and location).
// So: try twice, and keep each video's list in KV once we have it (2 weeks), so a refused moment later
// still gets real frames instead of the 3-thumbnail fallback.
async function specFor(env, video, fresh) {
  const k = `sbspec:${video}`;
  if (!fresh && env.STORE) { const c = await env.STORE.get(k).catch(() => null); if (c) return { spec: c, cached: true }; }
  let err;
  for (let i = 0; i < 2; i++) {
    try {
      const spec = await storyboardSpec(video);
      if (env.STORE) await env.STORE.put(k, spec, { expirationTtl: 14 * 86400 }).catch(() => {});
      return { spec, cached: false };
    } catch (e) { err = e; if (i === 0) await new Promise((r) => setTimeout(r, 1500)); }
  }
  throw err;
}

async function storyboard(env, { video, times } = {}, fresh = false) {
  if (!/^[\w-]{11}$/.test(video || "")) throw new Error("Bad video id");
  if (!Array.isArray(times) || !times.length || times.length > 60) throw new Error("Send 1-60 times");
  let sb, cached;
  try { const got = await specFor(env, video, fresh); cached = got.cached; sb = parseSpec(got.spec); }
  catch (e) { return await thumbFrames(video, times, e); }
  const per = sb.cols * sb.rows;
  const sec = sb.interval / 1000;
  // up to 5 candidate frames per time (two before, at, two after): step times are often a few seconds
  // off, and YouTube's preview frames are small, so the AI gets more chances at a clear view of the part
  const frames = times.map((t) => {
    const at = Math.max(0, parseLength(t) || Number(t) || 0);
    const mid = Math.min(sb.count - 1, Math.floor(at / sec));
    return [...new Set([mid - 2, mid - 1, mid, mid + 1, mid + 2].map((k) => Math.max(0, Math.min(sb.count - 1, k))))].map((k) => ({
      sheet: Math.floor(k / per), col: (k % per) % sb.cols, row: Math.floor((k % per) / sb.cols), at: +(k * sec).toFixed(1),
    }));
  });
  const need = [...new Set(frames.flat().map((f) => f.sheet))];
  if (need.length > 40) throw new Error("Too many frames at once");
  const sheets = {};
  await Promise.all(need.map(async (n) => {
    const r = await fetch(sb.sheetUrl(n), { headers: { "user-agent": YT_HEADERS["user-agent"] } });
    if (r.ok && (r.headers.get("content-type") || "").startsWith("image/")) sheets[n] = "data:image/jpeg;base64," + b64(await r.arrayBuffer());
  }));
  if (!Object.keys(sheets).length) {
    if (cached) return storyboard(env, { video, times }, true); // the saved list went stale: get a fresh one
    throw new Error("Couldn't download the preview frames");
  }
  return { w: sb.w, h: sb.h, interval: sb.interval, frames, sheets };
}

// Fallback when YouTube won't give us the storyboard: its 3 automatic thumbnails, real frames from about
// 1/4, 1/2 and 3/4 of the way through. Not at each step's exact time, so the app marks them "may be unclear"
// and the AI still picks the one that shows the step best.
async function thumbFrames(video, times, cause) {
  const len = (await videoMeta(video)).lengthSeconds;
  const sheets = {};
  await Promise.all([1, 2, 3].map(async (n) => {
    for (const name of [`maxres${n}`, `hq${n}`]) {
      const r = await fetch(`https://i.ytimg.com/vi/${video}/${name}.jpg`, { headers: { "user-agent": YT_HEADERS["user-agent"] } }).catch(() => null);
      if (r?.ok && (r.headers.get("content-type") || "").startsWith("image/")) {
        sheets[n] = { src: "data:image/jpeg;base64," + b64(await r.arrayBuffer()), big: name.startsWith("maxres") };
        return;
      }
    }
  }));
  const have = Object.keys(sheets).map(Number).sort();
  if (!have.length) throw cause;
  const big = have.every((n) => sheets[n].big);
  const at = (n) => (len ? +((len * n) / 4).toFixed(1) : 0);
  const frames = times.map((t) => [...have].sort((a, b) => Math.abs(at(a) - t) - Math.abs(at(b) - t))
    .map((n) => ({ sheet: n, col: 0, row: 0, at: at(n), w: sheets[n].big ? 1280 : 480, h: sheets[n].big ? 720 : 360 })));
  const out = {};
  for (const n of have) out[n] = sheets[n].src;
  return { w: big ? 1280 : 480, h: big ? 720 : 360, interval: 0, frames, sheets: out, approx: true, why: cause?.why || [] };
}

// OpenRouter spend for this app's key. OpenRouter counts days/weeks/months in UTC; weeks start Monday.
async function spend(env) {
  const res = await fetch("https://openrouter.ai/api/v1/key", { headers: { authorization: `Bearer ${env.OPENROUTER_API_KEY}` } });
  if (!res.ok) throw new Error(`OpenRouter usage unavailable (${res.status})`);
  const d = (await res.json()).data || {};
  const num = (v) => (typeof v === "number" ? v : null);
  return { day: num(d.usage_daily), week: num(d.usage_weekly), month: num(d.usage_monthly), total: num(d.usage), left: num(d.limit_remaining) };
}
