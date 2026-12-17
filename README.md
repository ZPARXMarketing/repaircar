# 🔧 Car Repair Helper

**Tell it your car and what's wrong. It tells you the likely problems, finds the YouTube videos to fix it in the right order, and turns each video into step-by-step photos.**

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/ZPARXMarketing/repaircar)

---

## ⚡ The 30-second version

> **This is not a website you sign up for. It's an app you run yourself, for free, on your own Cloudflare account.**
>
> - **You** set it up (about 5 minutes, no coding).
> - **You** pay the AI costs, about **1–3 cents per repair**, on your own OpenRouter key.
> - **Your** data (repairs, photos, notes) stays in **your** Cloudflare account. Nobody else can see it.
> - Each person who wants it sets up **their own copy**. Copies don't share anything.

---

## 🛠️ What it does

**Start:** save your car(s) once under **My cars**, then tap one. Every job is saved under that car.

Then pick one of two paths:

| 🔧 **Replace a part** (you already know what's broken) | 🩺 **Diagnose a problem** (you don't know yet) |
| --- | --- |
| Type the part, e.g. "alternator" | Describe what it's doing |
| Get YouTube videos for that part on **your** car, **in the order to watch them** | Get the **most likely problems** with odds, how to confirm each, and DIY vs. shop cost |
| Tap **📸 Fetch screenshots**: an AI watches the video and writes every step with tools, parts and torque specs | Tap **🔧 Fix it** on a problem to jump into Replace-a-part with the part filled in |
| Then the screenshots come in by themselves, on any device: the server pulls YouTube's own preview frames around each step and the AI picks the one that shows the part (boxed in orange). They're small (about 320 px wide). **↻ Re-fetch** any time, **↻ Retake** one step, or **↻ Re-fetch** in the player's ⋯ menu. On a computer, **🖥 Sharper (this computer)** records the tab instead for bigger photos | If a problem is hard to check by yourself, **🎥 Show me how to check** finds testing videos |

**🧭 Getting around:** the job you're in is always at the top right. Tap it for **Your jobs**: every job by stage (Ready to wrench first) with its step progress and a search box; pick one and it opens in the player at the step you stopped on (its job page if it has no steps yet). The menu also has **＋ New job**, **See the board** and the full list (sort, share, delete). Three tabs at the bottom, like Practice Vault and Trick Lab: **Board**, **Job** (the job you're in) and **Cars**.

**🏠 Home board:** The board opens on **Pick up where you left off** (the job's video, how far you got, and **▶ Resume at step 3**), then every job as a video card on a board that matches how a repair really goes: **Figure out → Get parts → Ready to wrench → Fixed**. Jobs move on their own: picking a fix moves it to Get parts, ticking every part **Got it** (or **I have all the parts**) moves it to Ready, finishing the last step moves it to Fixed. On a phone you see one stage at a time (tap the stage pills); on an iPad you see all four columns. To move a job yourself, drag its card to another column (on a phone or iPad, hold the card a moment first; on a phone, drop it on a stage pill) or tap **▾** on it. **▶** on a card plays its steps. With more than one car, tap a car to see just its jobs.

**▶ Job player:** the video comes first. Under it is Practice Vault's player: the ruler (tap to jump; the yellow band is the step being looped), **−5 / +5 / Play**, speed **¼× ½× ¾× 1×**, **⟲ Loop**, **‹ Step 3 / 9 ›** and **[ Start / End ]** to loop your own stretch. On the right (under the video on a phone) is the current step with **✓ Done · next step**, then every step of the job in order. Tap a step and the video jumps there and loops it. With two or more videos, tap **🔗 Match the steps of all the videos** once (one quick AI pass, kept with the job; if the AI fails they're matched by step names). The steps then come from every video in order, and **Watch this step in** switches to another video at that same step. **⋯** has Compare (one step in every video side by side), re-matching and re-fetching screenshots. **☆ Rate** a video 1–5 stars or make it your **♥ favorite**: the player opens on your favorite. Parts, tools and notes are under **🔩 Parts** and **📝 Notes** at the top. Keys: space play/pause, ← → 5 s, ↑ ↓ step.

**⚙️ What the AI is doing:** whenever an AI job runs (finding problems or videos, reading a video, screenshots, prices, matching steps), a meter in the top right shows how many are running. Tap it for the list with each job's status and time. Anything that failed stays there with **↻ Retry**.

**🔩 Parts & prices:** each job lists the parts it needs (from the part you typed and the videos). Tap **💲 Price them** for a rough price range per part, then tap a store (RockAuto, AutoZone, O'Reilly, Advance, Amazon, eBay, or 🔎 Compare) to see today's real price for your car. Type what you paid and it totals it on the job.

Every job is **auto-saved** to **📚 Saved jobs**, right under My cars: search it, filter In progress / Fixed, sort by last worked on, or switch to All cars. Add notes, mark it **✅ fixed**, **⭐ save** key photos, and send a **🔗 share link**. It all syncs to your other devices.

---

## 🚀 Set it up (5 minutes, no terminal)

You need two free accounts: **[Cloudflare](https://dash.cloudflare.com/sign-up)** and **[OpenRouter](https://openrouter.ai)**.

**1. Get an AI key**
- In OpenRouter, go to **Keys → Create Key** and copy it.
- Add about $5 of credit. That covers hundreds of repairs.

**2. Deploy it**
- Click the **Deploy to Cloudflare** button at the top of this page and follow the prompts.
- *Or:* in Cloudflare go to **Workers & Pages → Create → Import a repository** and pick this repo.

**3. Add your key and a password**
- In Cloudflare, open your new worker and go to **Settings → Variables and Secrets → Add**.
- Add both of these. **Set the Type to "Secret", not "Text"**, or they get wiped on the next update.

| Name | Value | Required? |
| --- | --- | --- |
| `OPENROUTER_API_KEY` | the key from step 1 | ✅ **Yes**, nothing works without it |
| `APP_PASSWORD` | any password you make up | ✅ **Yes**, it locks your site and turns on sync and Saved jobs |
| `YOUTUBE_API_KEY` | a YouTube Data API key | Optional, only if video search ever stops working |

**4. Open it**
- Go to the `https://car-repair-helper.<your-name>.workers.dev` link shown on the worker page.
- Enter your password once on each device.

✅ **You know it worked when** the **📚 Saved jobs** section, which appears after you save your first repair, says **"☁️ Synced"** in its corner.

---

## 🔒 Who can see what? Who pays?

| | Who can see it / use it | Who pays |
| --- | --- | --- |
| **This GitHub repo** (the code) | Everyone. It's open source. | Free |
| **Your website** (`…workers.dev`) | Only people **you give the password to** | **You**, via your OpenRouter key |
| **Your repairs, photos, notes** | Only you, plus anyone you give the password to | Free (Cloudflare free tier) |
| **A 🔗 Share link** for one repair | **Anyone with that link**, view-only, no password | Free, no AI is used |

### Sharing: what's safe?

| You want to… | Do this | Safe? |
| --- | --- | --- |
| Show a friend how you fixed something | Open the repair in your **📚 Saved jobs → 🔗** (share button on the job) and send that link | ✅ Yes. They see only that repair and can't change anything. |
| Let a friend use the app for their car | Send them **this GitHub page** so they click **Deploy** and get their own copy | ✅ Yes. Their copy, their key, their data. |
| Give someone your site **and** password | Only for people you fully trust, like family | ⚠️ They spend **your** AI credit and can see and edit **your** saved jobs |
| Post your site link publicly | Fine **if** `APP_PASSWORD` is set | ⚠️ Without a password, anyone can spend your credit |

---

## 💸 What it costs

| Action | Roughly |
| --- | --- |
| Diagnose symptoms | < 1¢ |
| Find and order videos | < 1¢ |
| Match steps across videos (job player, only when you tap 🔗 Match the steps) | < 1¢ |
| Price a job's parts | < 1¢ |
| AI watches one video and writes the steps | ~2¢ |
| Step photos, saved jobs, sync, share links | Free |
| Cloudflare hosting | Free for personal use |

---

## ❓ Common problems

| You see | Fix |
| --- | --- |
| "OPENROUTER_API_KEY is not set" | Step 3: add the key as a **Secret**, then redeploy |
| Your key/password disappeared after an update | You added it as **Text**. Add it again as **Secret**. |
| Saved jobs says **"This device only"** | `APP_PASSWORD` is missing, **or** the worker has no **KV binding** named `STORE`. Check under **Settings → Bindings**, then add a KV namespace named `STORE`. |
| Screenshots fail with "YouTube didn't share this video's preview frames" | YouTube blocked the server or the video has no preview frames. Tap ↻ Retry later, or on a computer use **🖥 Sharper (this computer)**. |
| Black or blank step photos | Click **📸 Redo photos** and keep the tab open and on screen while it runs |
| "No videos found" | Try again. If it keeps happening, add a `YOUTUBE_API_KEY`. |

---

## ⚠️ Safety

This is an AI helper, **not a mechanic**. It can be wrong about diagnoses, torque specs and steps.
- Check critical specs in a service manual.
- Always use jack stands.
- Get **brakes, steering, airbags and fuel** work checked by a pro if you're unsure.

---

## For developers

- **Stack:** one Cloudflare Worker (`src/index.js`) plus plain HTML/CSS/JS in `public/`. There's no build step.
- **AI:** OpenRouter. `MODEL` (default `deepseek/deepseek-v4.1-flash`, falls back to `FALLBACK_MODEL` = Claude Haiku 5.5) handles diagnosis, video ordering and Q&A. `VIDEO_MODEL` (default `google/gemini-3.8-flash`) watches the YouTube videos. `PHOTO_MODEL` (default `google/gemini-3.8-flash`, Claude Haiku 5.5 if it fails) checks that each step photo really shows the part. Change the defaults in `wrangler.toml`; ⚙ Settings > AI models gives each job three modes: Cheap (these defaults), Balanced and Best (newest DeepSeek full model for reasoning jobs, newest Gemini Pro for video and photos; Best also thinks harder). `GET /api/models` says which model each mode uses. The 📸 banner on a video can switch the photo mode for one page.
- **Storage:** Workers KV (`STORE`, created automatically on deploy) for sync and share links. IndexedDB in the browser keeps a local copy of photos.
- **Design:** the [Legible design system](https://github.com/ZPARXMarketing/Legible-DesignSystem) is copied into `public/legible/`. That includes its tokens, component CSS and the reader panel (themes, text size, contrast), which the app opens from its ⚙ Settings button with AI models added on top (`public/settings.js`).
- **Views:** `/` is the Home board, `/#job` the job page, `/#bench` the job player, `/#cars` My cars, `/#jobs` the full job list. Code: `public/home.js` (board + stage rules + job menu), `public/bench.js` (job player), `public/app.js` (everything else). `POST /api/jobsteps` merges several videos' steps into one job-step list (`MODEL`, text only).
- **Deep links** (for a calendar event, a to-do app, a bookmark): `/?job=<id>` opens that saved job. `/?part=rear drum brakes&car=Taurus` opens that car's job for the part if one exists, else starts **Replace a part** for it. `car` is a saved car's id, nickname, or words from its year/make/model; leave it out to use the selected car. The link is cleared once used, so a reload doesn't start it again.
- **Run locally:** copy `.dev.vars.example` to `.dev.vars`, fill it in, then run `npm install` and `npm run dev`.
- **Deploy from a terminal:**

```bash
npm install
npx wrangler secret put OPENROUTER_API_KEY
npx wrangler secret put APP_PASSWORD
npx wrangler deploy
```

Issues and pull requests are welcome.

## License

MIT. See [LICENSE](LICENSE). The bundled Legible files in `public/legible/` are MIT-licensed too.
