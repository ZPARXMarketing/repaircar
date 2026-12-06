# Perfect step screenshots: working doc

> **Status:** v0.3 (Phase 0 built, 2026-12-06). v0.2 Fable pass, v0.1 Opus draft (2026-12-05).
> **Goal:** for every repair video, the app finds the right steps and the right photo for each step, every time, with no manual work, on a really inexpensive model.
> **How to read it:** section 0 is the whole answer on one screen. Sections 1–2 are facts about the repo today. Sections 3–6 are the reasoning. Section 7 is the pipeline to build. Section 8 is the build plan. Anything not yet measured is marked *(unverified)*. Add findings to the **Log** at the bottom, newest first.

---

## 0. The answer on one screen

**The idea that changes the most:** today the model is asked to *write down times* (`start`, `t`) from memory of a 20-minute video. That is the one thing video models are bad at, and everything downstream trusts it. The fix is not a smarter model. It is to **never ask a model for a time again**. The model only ever answers with a *number that points at something we already timed*: a caption line number, or a numbered frame on a sheet. Then a wrong time is not "less likely". It cannot happen.

**The recommended pipeline (section 7):**

1. **Get YouTube's own captions** with their exact times, from a transcript service. About $0.001–0.005 a video, or free at Jeremy's volume. Cached forever.
2. **A cheap text model cuts the captions into steps** by answering "lines 41–58 are the step *Remove the caliper bolts*". Code turns line numbers into exact start and end times.
3. **Code checks the cut** (free): every caption line must belong to a step or be marked as chatter, no gaps, no step too long. A failed check re-asks about just that stretch. This is what makes "the last 4 steps bunched into one" visible and fixable instead of silent.
4. **Per step, one small vision call looks at one numbered sheet of frames** from that step's own stretch of video and names the best 3–5. Best becomes the thumbnail, the rest become the step's extra views. (This is Jeremy's "3–5 primary, then pick the thumbnail".)
5. **On a computer only:** 🖥 Sharper re-grabs those 3–5 moments in full size and one more small call picks the final thumbnail and draws the box.
6. **Only unsure steps go further:** stronger model, then a "tap the best of 9" sheet for Jeremy. Every tap is saved as a correct answer for testing.

**What it should cost** *(estimate, 20-minute video, 18 steps, list prices checked 2026-12-06)*: about **4 cents** on any device, about **7 cents** with Sharper. Today's pipeline is about **18–19 cents** by the same arithmetic. The saving is almost all from step 1: we stop paying a model to watch the whole video (about 114,000 tokens) just to learn what was said.

**Do first (section 8, Phase 0):** five small changes that cost nothing to run, stop the silent failures, and tell us which root cause of the bunched steps is the real one.

---

## 1. How it works today (repo at `4e165f7`, PRs 39–45)

### 1.1 Reading the steps: `POST /api/breakdown` (`src/index.js`)

- One call does everything. `videoLlm()` sends the YouTube link to `VIDEO_MODEL` (`google/gemini-3.8-flash`, reasoning `low`, `max_output_tokens: 8000`) with `STEPS_SCHEMA`.
- Per step the model returns `start`, `t`, `title`, `detail`, `look_at`, `box`, `warning`. Times are asked for as **integer seconds**.
- The prompt says **"Make 8-25 steps"**.
- After the call: steps with `t >= length - 3` are dropped; `start` is kept only if `start <= t` and `t - start <= 60`; steps are sorted by `t`.
- If the answer is cut off, `parseJson()` → `closeTruncated()` quietly keeps whatever steps arrived whole. Nothing records that it happened.
- Fallback when the video model fails: a text model guesses from title, chapters and description.
- No transcript is fetched. YouTube refuses caption and storyboard-list requests from Cloudflare much of the time (PRs 23, 40).

### 1.2 Getting frames

| Source | Size | Where |
|---|---|---|
| YouTube storyboard (`/api/storyboard`) | usually 160×90 per cell, the biggest level YouTube offers | any device. The server already sends whole sprite sheets to the browser, which cuts cells out |
| 3 auto thumbnails | 480 or 1280 px, only at about ¼, ½, ¾ of the video | fallback when YouTube refuses the storyboard list |
| Tab capture | up to 1920 px | 🖥 Sharper and 🎯 Pick photos myself, computer only |

### 1.3 Picking the frame

- **Storyboard:** 5 cells centred on `t` (`mid-2 … mid+2`) go to `/api/pickframe` as 5 separate images. The cell spacing depends on video length, so the search covers a few seconds either side of `t` on a short video and far more on a long one.
- **🖥 Sharper:** 9 frames from `t-3` to `t+3`, scored locally for sharpness and stillness, best 4 go to `/api/pickframe` as 4 separate images.
- **🔍 Thorough** (parked, `THOROUGH_ON = false`): 1 frame a second around the step, up to 48 separate small images to `/api/shortlist`, then `/api/pickframe`.
- All three search **around a point** (`t`). None knows where the step ends.

### 1.4 The human fallback

🎯 Pick photos myself. The first photo of a step sets its `start` and shifts later unsynced steps by the same amount (`setStart()` in `public/app.js`). The code comment there says why: "the AI's times usually drift by about the same amount for a stretch of the video".

### 1.5 Known failures

| # | Failure | Class |
|---|---|---|
| F1 | Wrong steps to begin with | step list |
| F2 | Last ~4 steps bunched into the final step | step list |
| F3 | Step times late or off by many seconds | timing |
| F4 | Frame shows the wrong part, or a hand over it | picking |
| F5 | Photos small or blurry | frame source |
| F6 | No frames, thumbnails only | frame source |
| F7 | Player overlay in the frame | capture |

---

## 2. What "perfect" means

A step's thumbnail is perfect when all five hold:

1. **Right step:** it exists, isn't merged with another, isn't a duplicate.
2. **Right moment:** the frame comes from inside that step's stretch of video.
3. **Right subject:** the part named in `look_at` is in frame and not hidden.
4. **Clean:** sharp, still, no overlay, no talking head.
5. **Most useful:** of the frames that pass 1–4, the one a mechanic would pause on.

1–2 are decided before any picking starts. v0.1's main finding stands: **most bad photos are step-list and timing failures, not picking failures.**

---

## 3. Working backwards from the system that cannot be wrong

### 3.1 The no-budget oracle

Give a frontier model the full video file and a human-grade transcript. Have three of them write the step list independently, a judge settle disagreements, score every frame of every step, three judges vote on the top ten, and a human check anything disputed.

### 3.2 Why the oracle is right (and what is actually doing the work)

Strip the oracle down and ask, for each part, "does this remove a *kind* of error, or just make one rarer?"

| What the oracle has | What it really buys | Can cheap code or a cheap model keep it? |
|---|---|---|
| The exact words with exact times | Knows what each step is and when it is said | **Yes, for free.** YouTube already made this: the captions |
| A start *and end* for each step | The right frame is inside the stretch by construction | **Yes.** End of a step = start of the next |
| Sees every frame in the stretch | Cannot miss the moment | **Mostly.** A numbered sheet shows the whole stretch in one image |
| Three models + judge | Catches a missed or merged step | **Yes, by code.** "Every caption line must be accounted for" catches the same thing with no model at all |
| Verification pass + human | Knows when it doesn't know | **Yes.** "None of these" as an allowed answer, then escalate only those |
| Frontier model's judgement | Tells the 14 mm bolt from the 17 mm one | **Partly.** This is the only place model quality still matters, and it is one small image per step |
| Full-resolution video | Sharp photo | **Only on a computer** (tab capture). On iPad the storyboard is the ceiling |

The pattern: the oracle's safety comes from **structure**, not from intelligence. Most of that structure can be enforced by code that costs nothing. So the design rule is:

> **Make each kind of error impossible by construction where we can. Spend model tokens only on the judgement that is left.**

### 3.3 The seven rules that follow

| Rule | Kills | How |
|---|---|---|
| **R1. Models never output a time.** They output a caption line number or a frame number | F3, most of F2 | Times come from YouTube's caption data and from frame positions we computed |
| **R2. Every step has a stretch** (`start` to `end`), and the stretches cover the video end to end | F2, "right moment" | Step list is produced as a labelling of caption lines, not free writing |
| **R3. Code checks coverage** before anything is shown | F1, F2 | Gaps, overlaps, over-long steps, a long unlabelled tail all fail the check and trigger a re-ask of that stretch only |
| **R4. No step-count limit.** A granularity rule instead ("one part or fastener group per step") | F2 | Removes "Make 8-25 steps" |
| **R5. Frames are picked from inside the step's stretch**, by number | F4 | A frame from the wrong step can't be offered |
| **R6. Fail loud.** A cut-off answer, a repaired answer, a fallback: all recorded on the result | silent F1/F2 | Today `closeTruncated()` hides a cut-off list |
| **R7. Keep the evidence.** The AI's first guess, Jeremy's correction, tokens per call | lets us measure | Section 6 |

---

## 4. F2: why the last steps bunch into one

Not yet proven. Live data wasn't reachable from this pass, so these are ranked from the code, each with a check that costs nothing.

**Update 2026-12-06 (Jeremy):** the video that bunched its last steps had **20** steps, not 25, so suspect 1 (the cap) is unlikely to be the cause on its own. Phase 0 removes it anyway. That moves 3 (cut-off), 4 (MMSS) and 2 (reverse of removal) up. Phase 0 makes 3 and 4 visible on the next read: `cut`, `raw.dropped` / `raw.late`, `raw.plain`.

| Rank | Suspect | Why it fits | Zero-cost check |
|---|---|---|---|
| 1 | **"Make 8-25 steps."** The model counts as it writes. A video with 29 real steps gets 24 detailed ones, then one "finish up" step for everything left | Explains "the last 4 in the very last one" exactly, and only hits long, detailed videos | **Does a bunched video have exactly 25 steps?** Jeremy can see this at a glance |
| 2 | **The video itself.** "Installation is the reverse of removal" over a fast montage | Real and common. No reading of the video fixes it, because the steps were never shown | Read the last minute of narration of a bunched video |
| 3 | **Cut-off answer.** Reasoning tokens share the 8,000 output limit. If the JSON is cut, `closeTruncated()` drops the unfinished steps silently, and in the app everything after the last listed step looks like part of it | A 25-step answer is about 4,000 tokens, so this needs heavy reasoning or many steps. Possible, not the favourite | Log `status` / `incomplete_details` and `usage` from the Responses API (Phase 0) |
| 4 | **Times written as minutes+seconds digits.** Google's docs say Gemini works in `MM:SS`. We ask for integer seconds. If the model ever writes `1234` meaning 12:34, late steps land past the end of the video and the `t >= length - 3` filter deletes them | Would also explain F3 "runs late, by a growing amount" | In saved steps, look at `t % 100`. If it is never 60–99 across a video's steps, that's the tell |
| 5 | **Drift on long videos.** One pass, low reasoning, 20+ minutes | General, hard to prove | Falls out of 1–4 |

Whichever it is, R1–R4 and R6 remove all five: no count limit, no model-written times, coverage checked, cut-offs reported.

**Policy for suspect 2 (needs Jeremy's yes):** when the video only says "reverse of removal", make **one** step "Reassemble in reverse order" whose detail is the removal steps listed backwards, each linking to its removal photo. Don't invent photo steps the video never shows.

---

## 5. Every task a video needs, and the cheapest thing that does it

| # | Task | Today | Cheapest method that keeps the rules | Tokens |
|---|---|---|---|---|
| T1 | Metadata, chapters | `videoMeta()` scrape | same. Creator chapters become fixed step boundaries: a human timed them | 0 |
| T2 | Transcript with times | none | transcript service returning YouTube's captions (`text`, `offset`, `duration` per line); KV cache `tx:<videoId>`, no expiry | 0 |
| T3 | Cut into steps | inside the video call | text model labels caption line ranges (section 7.2) | ~7k in, ~2.5k out, text |
| T4 | Time each step | model writes seconds | code: `start` = first line's offset, `end` = next step's `start` | 0 |
| T5 | Step text (`title`, `detail`, `look_at`, `warning`, tools, parts, specs) | inside the video call | same text call as T3 | in T3 |
| T6 | Check the cut | none | code (section 7.3) | 0, plus small re-asks |
| T7 | Get frames | storyboard / thumbnails / capture | same sources, but **every cell inside the step's stretch**, not 5 around a point | 0 |
| T8 | Local pre-filter | sharpness, stillness, blank | same, plus drop near-identical cells | 0 |
| T9 | Shortlist 3–5 | Thorough only (parked) | one numbered sheet per step, cheap vision model | ~1.6k in per step |
| T10 | Thumbnail + box | `/api/pickframe`, 4–5 separate images | any device: best of T9. Computer: one 2×2 sheet of the full-size re-grabs | ~1.6k in per step |
| T11 | Unsure → escalate | `unsure` flag | "none of these" is a valid answer → stronger mode → "tap the best of 9" | rare |
| T12 | Name a step Jeremy adds | image call | read the caption lines at that time (text) | tiny |
| T13 | Learn from corrections | `lead` per video | section 6 | 0 |

---

## 6. Measuring it

**Ground truth we already collect:** every first-photo sync is a true `start`. Every ↻ Retake, 🎯 Redo, ✂ Split and N-new-step is a correction.

**What's lost today:** `setStart()` overwrites `start` and `t` and shifts later steps, so the AI's original guess is gone.

**Fix (Phase 0):** when a breakdown arrives, save `ai: { start, t }` on each step and never edit it. Save `usage` (tokens, cost) per call, tagged with the task number.

| Metric | Meaning | Target |
|---|---|---|
| Step recall | steps Jeremy had to add (N, X, ✂) per video | 0 |
| Start error | `sync.start − ai.start`, median and worst 10% | within one caption line (about 3–5 s) |
| Thumbnail acceptance | steps never retaken or redone | measure first, then set |
| Cost per video | sum of `usage.cost` | under 5 cents any device |

**Eval set:** 8–10 of Jeremy's real videos, at least two that showed F2, one with no chapters, one mostly silent. Rerun after each phase. A phase ships only if no metric gets worse.

---

## 7. The recommended pipeline

### 7.1 Transcript (T2)

- One function, `transcript(videoId)`, so the provider can be swapped. First pick: **Supadata** (returns `{ text, offset, duration }` per line in ms; free tier 100 requests a month; AI transcription fallback when a video has no captions, at 2 credits per video minute). Alternative: **TranscriptAPI** ($0.0015–0.005 per transcript). *(Check on signup that auto-generated captions count as "native".)*
- Needs one new secret in Cloudflare. Value goes in Doppler, not the repo or the vault.
- Cached in KV by video id with no expiry. A video's captions are fetched once, ever.
- Merge caption fragments into lines of about one sentence (5–8 s) before use. A 20-minute video becomes roughly 150–200 numbered lines.
- **No captions and no provider:** fall back to today's video call (with the Phase 0 fixes). It stays in the code as the safety net, not the main road.

Rejected: asking Gemini to write the transcript inside the breakdown call (v0.1's E3). It adds 4–6k output tokens against an 8k limit, and the timestamps would be model-written, which breaks R1.

### 7.2 Cut into steps (T3–T5): labelling, not writing

Input to the text model (`MODEL`, DeepSeek V4.1 Flash):

```
L1 [0:00] hey guys today we're doing front pads and rotors on a...
L2 [0:07] you'll need a 14 and a 17 millimeter socket...
...
Chapters (fixed boundaries): 0:00 Intro · 1:12 Wheel off · ...
```

Output:

```
{"spans": [
  {"from": 1, "to": 9,  "kind": "skip", "why": "intro, tool list"},
  {"from": 10, "to": 16, "kind": "step", "title": "...", "detail": "...", "look_at": "...", "warning": ""},
  ...],
 "tools": [], "parts": [], "specs": []}
```

Rules in the prompt: one part or fastener group per step; no limit on the number of steps; every line from L1 to the last must be inside exactly one span; `look_at` names a physical thing a camera could see.

No `start`, no `t`, no `box` in the output. Fewer output tokens than today, and nothing to get wrong about time.

Long videos: above about 250 lines, cut in pieces of about 10 minutes, passing the previous piece's last step in. Each answer stays small, so it can't be cut off.

### 7.3 Check the cut (T6): code only

1. Spans are contiguous from L1 to the last line. If not, re-ask for the missing range only.
2. Any step longer than 90 s: re-ask "is this one action? If not, split it", sending only that span's lines.
3. Any `skip` longer than 60 s that isn't at the very start or end: re-ask.
4. A stretch of 20 s or more with **no caption lines** inside a step is silent work. Mark it. Its frames get looked at in 7.4 with the question "is something new being done here?". This is how steps that are shown but never said get caught.
5. `finish_reason: length` on any answer: the result is marked incomplete and retried in smaller pieces. Never silently repaired.

### 7.4 Shortlist per step (T7–T9): one numbered sheet

1. The browser takes **every storyboard cell between the step's `start` and `end`** (it already receives whole sprite sheets). More than 16: keep the 16 most different from each other, in time order.
2. It draws them into one image as a grid, each cell with a big number burned in, and sends that one image to a new route `/api/picksheet`.
3. The vision model answers `{"picks": [7, 4, 11], "shows": "yes" | "partly" | "no", "why": "..."}`. Best first. It can say `"no"`.
4. Code maps numbers back to cells and exact times. Pick 1 is the thumbnail (`mt` set from the cell's time). Picks 2–5 become the step's extra views, which the app already supports.

Why a sheet: on Gemini 3 and 4, an image is billed a fixed 1,120 tokens at default resolution (280 at `low`), per Google's media-resolution page, whatever its pixel size *(not yet confirmed against OpenRouter's `usage`)*. Sixteen cells on one sheet cost the same as one cell sent alone. Today's 5 separate cells cost 5,600 tokens to look at 5 moments; the sheet looks at the whole step for 1,120.

### 7.5 Sharp thumbnail and box (T10): computer only

1. 🖥 Sharper plays the video as it does now, but grabs a short burst (±1 s) at each of the 3–5 picked times instead of 9 frames around `t`. Local sharpness keeps the best frame of each burst.
2. The browser tiles those into one 2×2 (or 3×2) sheet at full sheet resolution and calls `/api/picksheet` again, this time asking for the box too.
3. The box comes back in sheet coordinates. Code converts it to the chosen frame's coordinates (the grid geometry is known).

On iPad this stage doesn't run. 7.4's best cell is the thumbnail, and its box can be asked for in the same call.

### 7.6 When the model isn't sure (T11)

1. `shows: "no"` or `"partly"` → same sheet to the stronger photo mode.
2. Still unsure → the step is marked `unsure`, and tapping it opens **the sheet itself**: Jeremy taps the best of the numbered cells. One tap, no video playback. The tap is saved as ground truth.
3. 🎯 Pick photos myself stays as the last resort.

### 7.7 Cost, side by side

*Estimates. 20-minute video, 18 steps. Gemini 3.8 Flash $0.75 in / $3.75 out per M tokens; DeepSeek V4.1 Flash $0.05–0.45 in / $0.20–1.80 out depending on provider (OpenRouter, checked 2026-12-06). Image cost assumes 1,120 tokens each.*

| | Today | Recommended |
|---|---|---|
| Learn what was said | video call ≈ 114k tokens in ≈ $0.086, + ≈ $0.02 out | transcript service ≈ $0.001–0.005, or free tier |
| Cut into steps | (same call) | text call ≈ 7k in, 2.5k out ≈ under $0.01 |
| Pick, any device | 18 × 5 images ≈ 109k tokens ≈ $0.08 | 18 × 1 sheet ≈ 28k tokens in, short answers ≈ $0.03 |
| Sharp pick, computer | 18 × 4 images ≈ 90k tokens ≈ $0.07 (instead of the row above) | + 18 × 1 sheet ≈ $0.03 |
| **Total** | **≈ $0.18–0.19** | **≈ $0.04 any device, ≈ $0.07 with Sharper** |

If Gemini Flash-Lite ($0.30 / $2.50) picks as well on the eval set, the picking rows drop by more than half again.

---

## 8. Build plan

Each phase is one PR against the live branch. Each is useful on its own, and each is checked on the eval set before the next starts.

### Phase 0: stop the silent failures and start measuring (small, no new services)

1. Remove "Make 8-25 steps". Replace with the granularity rule (R4).
2. Ask for times as `"MM:SS"` strings (`parseLength()` already reads them).
3. Raise `max_output_tokens` to 16,000 and read `status` / `incomplete_details`. If cut off, set `cut: true` on the result and show "this video's step list may be incomplete".
4. Return `raw: { steps, dropped }` counts (before and after the end-of-video filter) and `usage` on every AI route.
5. Save `ai: { start, t }` on every step when a breakdown arrives.

**Result:** F2 is likely reduced straight away, and one bunched video rerun tells us which suspect in section 4 is real.

### Phase 1: transcript

1. `transcript(videoId)` + KV cache + provider secret.
2. `/api/breakdown` attaches caption lines to today's steps, read-only, so we can compare the model's `start` with where the words actually are. No behaviour change yet.

### Phase 2: steps from the transcript

1. Labelling call (7.2) and the code checks (7.3).
2. Steps get `start` and `end`. Old video call becomes the fallback.
3. Gate: step recall and start error both better than Phase 0 on the eval set.

### Phase 3: numbered sheets on any device

1. `/api/picksheet`. Storyboard cells for the whole stretch (7.4).
2. Picks 2–5 saved as extra views.
3. Log `usage` to settle the 1,120-tokens-per-image question with real numbers.

### Phase 4: Sharper uses the picks (7.5)

### Phase 5: unsure handling and "tap the best of 9" (7.6)

---

## 9. Other methods looked at

| Method | Verdict | Why |
|---|---|---|
| Patch today's video call only (Phase 0 on its own) | **Do it, but it isn't the end state** | Fixes F2's likely causes; still pays ~114k tokens a video and still trusts model-written times |
| Have Gemini watch just each step's clip (start/end offsets) | **Dead end** | Since Aug 2026, offsets on YouTube links clip the frames but still bill the whole video's audio (Google forum report, no fix posted). OpenRouter documents no way to pass offsets or frame rate at all |
| Lower the video frame rate to make the read cheap | **Dead end via OpenRouter** | Same: only `processing: static/agentic` is documented |
| Show the model the whole video as storyboard sheets plus the transcript, in one call | **Experiment (X1)** | A 20-minute video is about 5–10 sprite sheets, so ~6–11k tokens for "eyes on everything". Could replace check 4 in 7.3. Risk: one call doing too much |
| No vision at all: best local score inside the step's stretch | **Experiment (X2), as the floor** | Sharp and still isn't the same as showing the right part. Worth knowing how often it's enough |
| Small image-text model in the browser (CLIP-style) to score frames against `look_at` for free | **Park** | 100 MB+ download on an iPad, and storyboard cells are tiny. Revisit if picking cost ever matters |
| Compare the job's videos against each other | **Later (X3)** | A step present in video A and missing in B points at a merged stretch in B. Text only, nearly free, uses `/api/jobsteps` |
| Three models voting | **No** | Coverage checks by code catch the same errors for nothing |

---

## 10. Experiments

| ID | Question | When |
|---|---|---|
| E0 | Does a bunched video have exactly 25 steps? `t % 100` never 60–99? | now, from saved data |
| E1 | Does an image really cost 1,120 tokens whatever its size, through OpenRouter? | Phase 0 `usage` logging |
| E2 | Which F2 suspect is real? Rerun a bunched video with Phase 0 | after Phase 0 |
| E3 | How far are model-written `start`s from the caption line that says the step? | Phase 1 |
| E4 | Text labelling vs the video call: recall and start error | Phase 2 |
| E5 | Sheet vs separate images: same picks? How many cells before picks get worse (9, 16, 25)? | Phase 3 |
| E6 | Flash-Lite vs Flash on sheets | Phase 3 |
| E7 | How often is `shows` not "yes"? (sets the cost of 7.6) | Phase 3 |
| X1–X3 | see section 9 | after Phase 3 |

---

## 11. Open questions for Jeremy

1. ~~**Add a transcript service?**~~ Yes (Jeremy, 2026-12-06). Supadata, Phase 1. New account and key. Free tier likely covers personal use; otherwise about $5 a month. The whole recommended pipeline rests on this.
2. ~~**Does a video that bunched its last steps have exactly 25 steps?**~~ No, 20.
3. **Which videos go in the eval set?** 8–10, including two that bunched.
4. **"Reverse of removal" videos:** one "Reassemble in reverse order" step that links back to the removal photos (section 4)?
5. Is "right part, slightly soft" acceptable on iPad, given the storyboard is the ceiling there?

---

## Sources

- Gemini media resolution (image 1,120 / 560 / 280 tokens by level; video 70 tokens a frame; audio 25 tokens a second; per-item `resolution`): https://ai.google.dev/gemini-api/docs/media-resolution
- Gemini video understanding (1 frame a second, `MM:SS` timestamps, about 100 tokens a second at low resolution, YouTube links on AI Studio only): https://ai.google.dev/gemini-api/docs/video-understanding
- OpenRouter video inputs (only `processing` documented; YouTube links on Google AI Studio only): https://openrouter.ai/docs/guides/overview/multimodal/videos.md
- Google forum, offsets on YouTube links still bill full audio (2026-08-19): https://discuss.ai.google.dev/t/videometadata-clipping-on-youtube-urls-no-longer-clips-audio-frames-still-clipped-20x-token-inflation-on-long-videos/178970
- Gemini 3.8 Flash price: https://openrouter.ai/models/google/gemini-3.8-flash
- DeepSeek V4.1 Flash price: https://openrouter.ai/models/deepseek/deepseek-v4.1-flash
- Supadata transcript API: https://supadata.ai/youtube-transcript-api
- Transcript provider comparison: https://transcriptapi.com/blog/youtube-transcript-api-comparison
- Repo: `src/index.js` (`breakdown`, `videoLlm`, `parseJson`, `closeTruncated`, `pickFrame`, `shortlistFrames`, `storyboard`), `public/app.js` (`cloudShots`, `captureVideo`, `burst`, `bestShots`, `manualCapture` → `setStart`)

---

## Log

- **2026-12-06 (Opus, Phase 1 PR):** `transcript(videoId)` in `src/index.js`: Supadata `GET /v1/transcript?mode=native` (captions only, 1 credit; never AI transcription), fragments merged into lines of up to ~8 s `{s, e, x}`, KV `tx:<id>` with no expiry. `/api/breakdown` fetches it in parallel, never fails on it, returns `captions: {lines, lang, cached}` (or `{lines: 0, why}`) and per step `cap: {i, s, x}` = the caption line spoken at the AI's `start`. New `POST /api/transcript` returns the lines. Read-only: no step behaviour changed. Secret `SUPADATA_API_KEY` set by Jeremy.

- **2026-12-06 (Opus, Phase 0 PR):** Built Phase 0 in `src/index.js` + `public/app.js`. (1) "Make 8-25 steps" replaced by "one step per part or fastener group, no limit, cover to the end, reverse-of-removal = one step". (2) `start`/`t` asked as `"MM:SS"`; `toSec()` reads MM:SS, H:MM:SS or plain seconds; a `start` of 0:00 is no longer lost. (3) `max_output_tokens` 16000; `status` / `incomplete_details` read; a cut or JSON-patched answer sets `cut: true` and the app shows "may be incomplete". (4) Breakdown returns `raw: { steps, dropped, late[], plain }` (`plain` = times written as bare numbers despite MM:SS, the suspect-4 tell). Every AI route returns `usage: { calls[{task, model, in, out, think, cost, cut?, fixed?}], in, out, cost }` (OpenRouter includes `usage.cost` on every response). (5) Every step gets `ai: { start, t }`, which `setStart()` never touches. Saved breakdowns keep `raw`, `cut` and `usage`, so E0/E1/E2 can be read from saved data. Jeremy answered: bunched video had 20 steps; transcript service approved (Phase 1, Supadata).

- **2026-12-06 (Fable):** v0.2. Rewrote sections 3–11 around one rule: models answer with line and frame numbers, never times. Recommended pipeline is captions → text labelling → code coverage checks → one numbered sheet per step. Ranked five suspects for F2 from the code (the "8-25 steps" limit first; silent cut-off repair in `closeTruncated()` is new). Found per-clip video watching is a dead end for YouTube links. Replaced "Gemini writes the transcript" with a transcript service. Prices rechecked. Not done: no model calls were run and Jeremy's saved steps weren't read (the live app isn't reachable from the cloud session), so section 4 is ranked, not proven.
- **2026-12-05 (Opus):** v0.1. Documented today's pipeline, task breakdown, steelman ladder, cost math, experiment queue.
