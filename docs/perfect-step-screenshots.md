# Perfect step screenshots: working doc

> **Status:** working doc, v0.1 (Opus draft, 2026-12-05). Jeremy continues it with Fable.
> **Goal:** for every repair video, the app finds the right steps and the right photo for each step, every time, with no manual work, at the lowest token cost.
> **How to use this doc:** Sections 1–3 are facts about the repo today. Sections 4–7 are reasoning and proposals. Section 8 is the experiment queue. Add findings under **Log** at the bottom, newest first. Mark anything unverified as *(unverified)*.

---

## 0. TL;DR

1. **Most "bad screenshot" failures are not picking failures. They are step-list and timing failures.** A perfect picker still gives a wrong photo if the step is missing, merged (the "last 4 steps bunched into one" bug), or placed at the wrong time. So the fix starts upstream.
2. **Split the job into separate tasks** (section 3) and give each one the cheapest method that works, instead of one big "watch the video and do everything" call.
3. **Proposed pipeline (section 6, "L3"):** timestamped transcript once per video, then a cheap *text* model cuts the steps from the transcript, then free in-browser scoring picks about 9 frames per step, then **one** cheap vision call per step looks at a **contact sheet** (frames tiled into one image) and picks the thumbnail. Escalate to a stronger model only when the cheap one says it isn't sure.
4. **Biggest cheap win found while writing this:** on Gemini 3+, an image costs a fixed number of tokens set by `media_resolution`, **not by its pixel size**. The default is 1,120 tokens per image. So 🔍 Thorough's 35 small 384 px frames likely cost about 39,000 tokens per step, not the "third of a cent" the code comment says. Tiling frames into a contact sheet, or sending `media_resolution: low`, cuts that by 4–12x. *(Needs checking against real `usage` numbers; see E1.)*
5. **We already collect ground truth.** Every time Jeremy syncs a step's start in the snap screen (PR 42/44), that is a labelled answer. But the code overwrites the AI's original guess, so we can't measure the error. Keep the AI's guess (E0) and we get an eval set for free.

---

## 1. How it works today (repo state at `4e165f7`, PRs 39–45)

### 1.1 Reading the steps: `POST /api/breakdown` (`src/index.js`, `breakdown()`)

- **One call does everything.** `videoLlm()` sends the YouTube URL to `VIDEO_MODEL` (`google/gemini-3.8-flash`, reasoning effort `low`, `max_output_tokens: 8000`) through OpenRouter's Responses API, with `STEPS_SCHEMA`.
- The model returns per step: `start` (narrator begins the step), `t` (clearest moment), `title`, `detail`, `look_at`, `box`, `warning`, plus tools/parts/specs.
- The prompt asks for **8–25 steps**. `MAX_STEPS = 60` per video elsewhere.
- **Post-processing:** steps with `t >= duration - 3` are **dropped**. `start` is kept only if `start <= t` and `t - start <= 60`, otherwise `null`. Steps are sorted by `t`.
- **Fallback** if the video model fails: a text model (`MODEL`, DeepSeek flash) guesses from title, chapters and description. Timestamps are estimates.
- **No transcript.** PR 40 notes that a direct YouTube transcript fetch isn't viable from Cloudflare (YouTube bot checks). The video model hears the audio itself, but we never get the words back as data.

### 1.2 Getting frames: three sources

| Source | Where | Size | Used by |
|---|---|---|---|
| **YouTube storyboard** (`/api/storyboard`) | Server pulls sprite sheets, browser cuts frames | ≤ 320 px wide (PR 36/37: this caps photo quality, not the model) | Default "📸 Fetch screenshots" on any device (`cloudShots`) |
| **3 auto thumbnails** (`thumbFrames`) | Fallback when YouTube refuses the storyboard from Cloudflare | 480 or 1280 px, but only at ~¼, ½, ¾ of the video | Marked "may be unclear" |
| **Tab capture** (`getDisplayMedia`) | Browser records its own tab, player full screen | Up to 1920 px | 🖥 Sharper (`captureVideo`) and 🎯 Pick photos myself (`manualCapture`) — computer only |

Storyboard: 5 candidates per step (`mid-2 … mid+2` storyboard cells around `t`).

### 1.3 Picking the frame

- **🖥 Sharper (default mode):** `burst()` grabs a frame every 0.75 s from `t-3` to `t+3` (`LOOK`, 9 frames). Each frame gets a free local score: **sharpness** (variance of Laplacian) and **motion** (pixel difference over 120 ms). `bestShots()` keeps 4: best before, two best at, best after. Then `/api/pickframe` (`PHOTO_MODEL`, Gemini Flash) picks 1 of 4 and draws a box, or answers 0 ("none show it").
- **🔍 Thorough (PR 43, parked by PR 44, `THOROUGH_ON = false`):** 1 frame/s from `start-2` (or `t-15`) to at least `t+10`, max 40. `/api/shortlist` (cheap `PHOTO_MODEL`, 384 px frames) picks 5, then `/api/pickframe` picks 1.
- **Storyboard:** the 5 cells go straight to `/api/pickframe`.
- `RUN_ON = 30`: steps are taken in time order and the video plays on to the next one if it's < 30 s ahead (no seek flash).

### 1.4 The human fallback (PRs 38–45)

🎯 Pick photos myself (`manualCapture`) is a full-screen snap screen:
- Guided jumps land at `start` (or `t - lead`, where `lead` is learned per video from rewinds, PR 40).
- The **first photo of a step sets `start` + `sync`** and shifts later unsynced steps by the same delta (PR 42/44).
- N / X make new steps from photos, ✂ splits a step with 2+ photos, `/api/namestep` names them from the frame (PR 45).

This exists because the automatic times are too far off (Jeremy, PR 42). The goal of this doc is to make it rarely needed.

### 1.5 Known failures (from Jeremy and the PR history)

| # | Failure | Where it comes from |
|---|---|---|
| F1 | **Wrong steps to begin with** | `breakdown` segmentation |
| F2 | **Last ~4 steps bunched into the final step** | `breakdown` segmentation (see 5.1) |
| F3 | Step times run late / are off by many seconds | `breakdown` timing; `t` is "clearest moment", often after the action |
| F4 | Frame shows the wrong part or a hand over it | frame picking, small candidate window |
| F5 | Photos small / blurry | storyboard ≤ 320 px |
| F6 | No frames at all, thumbnails only | YouTube refusing Cloudflare |
| F7 | Player overlay (⏸, title bar) in the frame | tab capture; handled by shield + `ui` flag |

F1–F3 are upstream of picking. **If the step is wrong, no picker can save it.**

---

## 2. What "perfect" means (so we can measure it)

A step's thumbnail is perfect when:
1. **Right step:** the step exists, isn't merged with another, isn't a duplicate.
2. **Right moment:** the frame is inside that step's stretch of video.
3. **Right subject:** the part in `look_at` is in frame, unobstructed.
4. **Clean:** in focus, still, no overlay, no talking head, no transition.
5. **Most useful:** of the frames that pass 1–4, the one a mechanic would pause on (closest, clearest orientation).

1–2 are **segmentation and timing**. 3–5 are **picking**. Metrics (section 7) follow this split.

---

## 3. Every task a video needs (cost and optimise each separately)

| # | Task | Input → output | Today | Cheapest method that could work | Notes |
|---|---|---|---|---|---|
| T1 | **Metadata** | video id → length, title, chapters, description | `videoMeta()` scrape, free | same | Chapters are free, high-quality step hints when present |
| T2 | **Transcript** | video → timestamped words/sentences | none | Gemini audio transcript, once per video, cached in KV (see 4.2) | The base for T3–T4 |
| T3 | **Segment into steps** | transcript (+ chapters) → ordered list of actions | inside the one video call | cheap **text** model over the transcript | Text reasoning is cheap and re-runnable without re-watching |
| T4 | **Time each step** | steps + transcript → `start`, `end`, best-moment `t` | inside the video call; `end` not asked for | from transcript sentence timestamps; `end` = next step's `start` | Gives each step a **window**, not a point |
| T5 | **Write step text** | steps + transcript → title, detail, look_at, warning, tools, parts, specs | inside the video call | same text call as T3 | `look_at` drives T8–T9, so it must name a visible thing |
| T6 | **Get frames** | windows → raw frames | storyboard / thumbnails / tab capture | unchanged; storyboard everywhere, tab capture for sharp | Source quality caps everything (F5) |
| T7 | **Local pre-filter** | frames → scored, deduped frames | sharpness + motion, blank check | add scene-cut, near-duplicate hash, talking-head/overlay heuristics, optional in-browser image-text model | Zero tokens |
| T8 | **Shortlist** | ~10–40 frames → 3–5 | Thorough only (parked): 1 vision call, frames as separate images | local scoring alone, or one **contact-sheet** call | Section 4.3 |
| T9 | **Pick thumbnail + box** | 3–5 frames → 1 frame (+ box) or 0 | `/api/pickframe`, Gemini Flash | contact sheet, low media resolution, cheapest vision model | |
| T10 | **Confidence / QA** | pick → keep / mark unsure / escalate | `unsure` flag, `ui` flag | ask for a confidence; escalate only low ones (cascade) | |
| T11 | **Name new steps** | user photo → title/detail | `/api/namestep` | could use the transcript at that time instead of an image call | Text-only = cheaper |
| T12 | **Learn from corrections** | user syncs/redos → better future runs | `lead` per video (local) | store AI vs user times; per-channel offset; eval set | Section 7 |
| T13 | Cross-video step matching | several videos' steps → job steps | `/api/jobsteps` | out of scope here | Benefits from cleaner T3 |

---

## 4. The steelman: what would a no-errors-possible system do?

Assume money is no object. Build the system that **cannot** give a wrong thumbnail.

### 4.1 The oracle (level L0)

1. Get the full-quality video file (1080p, every frame) and a human-grade transcript with word timestamps.
2. A frontier model (Opus / Gemini Pro, max reasoning) reads the whole transcript and watches the whole video at high resolution. It writes the step list with `start`/`end` per step.
3. **Three independent models** do step 2 separately. Disagreements go to a judge model that rewatches the disputed stretch.
4. For every step, every frame in `[start, end]` (30 fps → thousands) is scored by the frontier model against `look_at`.
5. Top 10 go to three judges; majority wins; the winner is checked once more: "does this frame show `look_at`? yes/no + box".
6. Anything with disagreement goes to a human.

**Why is L0 error-free?** Not because of step 4's thousands of frames. It's because of:
- **(a) It has the words** (transcript): it knows *what* the step is and *when* the narrator talks about it.
- **(b) It has a window per step** (`start`–`end`), not a point. The right frame is somewhere in the window by construction.
- **(c) It sees enough of the window** to not miss the moment.
- **(d) It checks its work** (consensus + verification), and knows when it doesn't know.
- **(e) Good source frames** (high-res).

So the question becomes: **what is the cheapest way to keep (a)–(e)?** Each level below drops cost and checks which property it loses.

### 4.2 Getting (a), the words, cheaply

Options for T2, cheapest first:

| Option | Works from Cloudflare? | Cost | Verdict |
|---|---|---|---|
| YouTube captions (timedtext / innertube) | No: same bot block as the storyboard spec (PR 23, 40) | free | Try from the **browser** too? Likely CORS-blocked *(unverified)* |
| Chapters + description | Yes | free | Already the fallback. Good hints, not a transcript |
| **Gemini transcribes the YouTube URL** | Yes (already how `breakdown` works) | input ≈ video+audio tokens once; output ≈ transcript length | **Recommended.** One call per video, cache forever in KV |
| Third-party transcript API | Yes | paid per call, needs another key | Backup if Gemini transcripts are poor |

Tokens (Gemini 3 docs: video frame 70 tokens at default, audio 25 tokens/s; sampling ≈ 1 fps *(unverified for OpenRouter's YouTube path)*):
- 20-min video: ~1,200 frames × 70 + 1,200 s × 25 ≈ **114k input tokens**.
- Gemini 3.8 Flash ($0.75 / M in, $3.75 / M out, OpenRouter 2026-12-05): ≈ **$0.09 in** + ~4k-token transcript ≈ **$0.015 out**.
- Gemini 3.5 Flash-Lite ($0.30 / $2.50): ≈ **$0.034 in + $0.010 out**.
- If OpenRouter passes a lower video fps (Gemini `videoMetadata.fps`) the frame part drops toward zero and audio dominates (30k tokens). *(unverified: E2)*

Today's `breakdown` already pays that input cost. So **asking the same call to also return a timestamped transcript costs only the extra output tokens.** That is the cheapest first step (E3).

### 4.3 Getting (c), seeing enough frames, cheaply: contact sheets

Per Gemini 3 media-resolution docs, **each image costs a fixed token count by `media_resolution`** (low 280, medium 560, high/default 1,120), not by its pixels.

| Way to show a model 35 frames for one step | Tokens | $ per step (3.8 Flash in) | × 15 steps |
|---|---|---|---|
| 35 separate images, default res (Thorough today, if docs hold) | 39,200 | $0.029 | $0.44 |
| 35 separate images, `low` | 9,800 | $0.0074 | $0.11 |
| **3 contact sheets** (4×3 grid of numbered frames each), default res | 3,360 | $0.0025 | $0.038 |
| 1 contact sheet of the 9 locally best frames (3×3), default res | 1,120 | $0.00084 | $0.013 |
| 4 separate frames to `/api/pickframe`, default res (today) | 4,480 | $0.0034 | $0.050 |

A contact sheet trades per-frame resolution for count. For a 1536×864 sheet in a 3×3 grid each cell is 512×288, which is bigger than a storyboard frame (≤320). For "is this the right part and is it clear", that is enough. The full-size frame is kept locally; only its **number** comes back.

### 4.4 Getting (d), self-checking, cheaply: cascade, not consensus

Instead of 3 judges on every step:
1. Cheap model picks and gives `confidence` (high/med/low) and a reason.
2. Only `low` (or `best: 0`) goes to the stronger photo mode.
3. Only a second failure gets marked `unsure` for the user (today's ↻ Retake / 🎯 Redo myself).

If ~80% of steps pass at step 1 *(guess, measure in E6)*, the expensive model runs on ~20%.

---

## 5. Upstream fixes (segmentation and timing)

### 5.1 F2: why the last steps bunch into one (hypotheses, untested)

1. **The video's own narration does it:** "installation is the reverse of removal" + a fast montage. The model makes one "Reinstall everything" step. A transcript makes this visible; the fix is to split reassembly into the reverse of the removal steps (or one step per bolt/part mentioned).
2. **Long-video attention drift:** one call, low reasoning, ~8–25 steps across 20+ min. Late steps get compressed. Splitting segmentation over a transcript (text) and capping step length helps.
3. **Our own filters:** steps at `t >= duration - 3` are dropped and `start` is nulled if `t - start > 60`. If the model put several late steps near the end, they vanish or lose their start. Check what the raw model output was (E4).
4. **The 8–25 step range** nudges long videos toward merging.

**Guards that cost nothing:**
- Coverage check: steps should span the video's working part. A long gap at the end (or one step > N seconds) → flag or re-segment just that stretch.
- Max step length: any step longer than X s with several action verbs in its transcript gets split.

### 5.2 F1/F3: transcript-first segmentation (Jeremy's idea)

1. T2: transcript with sentence timestamps (cached).
2. T3+T4+T5 in **one text call** (DeepSeek flash or similar): "cut this transcript into steps; each step = an action on a part; give the sentence index where it starts and ends; title/detail/look_at".
3. `start` = first sentence's timestamp. `end` = next step's `start`. `t` is no longer guessed; it's picked later by T8/T9 inside the window.
4. Optional: one cheap vision pass to correct `start` when the narration leads/lags the hands (common: narrator says it, then does it).

Why better: segmentation becomes **text**, which cheap models do well; it's **re-runnable** (change the prompt, rerun for fractions of a cent, no re-watch); and steps get **windows** (property b).

---

## 6. The ladder: from L0 down to the cheapest that still works

Per-video cost estimates assume a 20-min video, 15 steps, Gemini 3.8 Flash prices above. Text-model costs not priced here (check the live price).

| Level | Transcript (T2) | Steps (T3–T5) | Frames (T6–T8) | Pick (T9–T10) | Keeps | Rough model cost |
|---|---|---|---|---|---|---|
| **L0 oracle** | human-grade | 3 frontier models + judge | every frame, frontier scored | 3 judges + verify + human | a b c d e | dollars per video |
| **L1** | Gemini Pro | Gemini Pro watches + transcript | 1 fps per window, all to Pro | Pro picks | a b c (d) | tens of cents |
| **L2** | Gemini Flash (same call as today) | text model on transcript | 1 fps per window → contact sheets → cheap shortlist 5 | Flash picks 1 of 5 | a b c (d) | ≈ today + ~$0.04 |
| **L3 (proposed)** | Gemini Flash / Flash-Lite, cached | text model on transcript | local scoring picks 9 per window | **one** 3×3 contact sheet per step, cheap model, cascade on low confidence | a b c d (e on Sharper) | ≈ $0.10 read + ~$0.015 pick |
| **L4** | same | same | local scoring only | no vision call; best local score in window | a b (c) | ≈ $0.10 read only |
| **L5** | none (chapters/description) | text model guesses | local | none | nothing reliable | ~free, bad |

The read (~$0.09–0.10 at default video settings) dominates. Picking at L3 is ~15% of the total. So:
- **The next saving after L3 is in the read**, not the pick: lower fps for the transcript pass (E2) or Flash-Lite (E5).
- **L4 is the floor test:** if local scoring inside a good window is "good enough" most of the time, vision is only needed for the cascade.

---

## 7. Measuring it (eval set from data we already have)

- **Ground truth:** every 📍/first-photo sync stores the true `start`. Every 🎯 Redo / ↻ Retake / ✂ Split / N new step is a correction.
- **Problem:** `setStart()` (snap screen, `public/app.js`) overwrites `start` and `t` on the synced step **and shifts every later unsynced step**. The AI's guesses survive only in the in-memory undo stack.
- **Fix (E0, small app change):** when a breakdown arrives, store `ai: { start, t }` on every step (synced, never edited). Then: `start error = sync.start − ai.start` per step, per video, per channel.

Metrics:
- **Step recall:** user-added steps (N/X/✂) per video. Target → 0.
- **Start error:** median and p90 seconds. Target: p90 < 3 s.
- **Thumbnail acceptance:** % of steps never retaken/redone.
- **Cost per video:** OpenRouter `usage` per call (log prompt/completion tokens per task T#).

A fixed **eval set of ~10 videos** (Jeremy's real jobs, including one that showed F2) rerun after each change.

---

## 8. Experiments (queue)

| ID | Question | How | Decides |
|---|---|---|---|
| E0 | Keep AI guesses for eval | store `ai:{start,t}` on every step when the breakdown arrives | enables all metrics |
| E1 | Do Gemini 3 images really cost 1,120 tokens regardless of size via OpenRouter? | log `usage.prompt_tokens` for pickframe/shortlist with 1 vs 4 frames, 384 vs 768 px | contact sheets / `media_resolution` worth it |
| E2 | Does OpenRouter pass `media_resolution` and video `fps`? | send them, compare `usage` | cost of read + pick |
| E3 | Transcript in the same breakdown call | add `"transcript": [[sec, "sentence"]…]` to the schema; check quality and timestamps | T2 for free-ish |
| E4 | F2 root cause | log raw breakdown output before filters on a bunched video | 5.1 hypothesis 3 |
| E5 | Flash-Lite good enough for transcript and picking? | same videos, compare metrics | cheapest model |
| E6 | Cascade hit rate | confidence field on pickframe; % low | cost of L3 |
| E7 | Contact sheet vs separate frames: same pick quality? | same frames both ways, compare picks | L3 design |
| E8 | Text-model segmentation vs video-model segmentation | transcript → DeepSeek steps vs today, on eval set | L2/L3 core |
| E9 | L4 floor: local score only inside a good window | no vision call; acceptance rate | how much vision we need |

---

## 9. Open questions for Jeremy

1. Which 5–10 videos should be the eval set? (One with the bunched-end bug is a must.)
2. Is a thumbnail that's "right step, right part, slightly soft" acceptable, or is sharpness a hard rule (tab capture only)?
3. Budget ceiling per video for the read + pictures? (Sets whether L2 or L3.)

---

## Sources

- Gemini media resolution (tokens per image / video frame, audio 25 tok/s): https://ai.google.dev/gemini-api/docs/media-resolution
- Gemini 3.8 Flash pricing (OpenRouter, $0.75 / $3.75 per M, 2026-12-05): https://openrouter.ai/models/google/gemini-3.8-flash
- Gemini 3.5 Flash-Lite pricing (OpenRouter, $0.30 / $2.50 per M): https://openrouter.ai/models/google/gemini-3.5-flash-lite
- Repo: `src/index.js` (`breakdown`, `pickFrame`, `shortlistFrames`, `storyboard`), `public/app.js` (`cloudShots`, `captureVideo`, `burst`, `bestShots`, `manualCapture`)

---

## Log

- **2026-12-05 (Opus):** v0.1. Documented today's pipeline, task breakdown, steelman ladder, cost math, experiment queue. Nothing tested yet; all costs are from docs and list prices.
