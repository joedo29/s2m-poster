# S2M Poster

Local tool to post a video to a Facebook Page Reel, an Instagram Reel and a YouTube Short in one
click, or to schedule it. TikTok is a hand-off: the app copies the caption, opens TikTok's upload
page and shows the file in Finder, because TikTok doesn't approve tools for the owner's accounts only.

- `server.mjs` + `index.html`: the app, run on the Mac at http://127.0.0.1:4747.
- `platforms.mjs`: posting code shared by the app and the cloud runner.
- `runner.mjs` + `.github/workflows/scheduler.yml`: every 10 minutes GitHub Actions posts queued
  videos whose time has come. The queue and the video copies live in a private
  Cloudflare R2 bucket (`storage.mjs`).

Tokens are never in this repo: locally they're in `.env` / `youtube-token.json` (git-ignored),
and in the cloud they're encrypted Actions secrets, which the app updates when Settings are saved.
