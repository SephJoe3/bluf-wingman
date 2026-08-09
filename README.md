# Wingman

Phone companion for BLUF — quick capture + read-only dashboard, synced
through the same Google Drive file BLUF uses (`bluf-sync.json`).

## Files

```
index.html          Main screen (capture + read-only dashboard)
callback.html         OAuth redirect landing page
app.js               All client-side logic (auth, Drive sync, rendering)
style.css             Styles (mirrors BLUF's design tokens)
manifest.json          PWA manifest (installability)
sw.js                   Minimal service worker (offline app shell)
icon-192.png, icon-512.png   App icons
netlify.toml               Points Netlify at the functions folder
netlify/functions/token.js   Server-side OAuth token exchange
```

## Deploying

1. Copy all of these files into the root of your `bluf-wingman` repo
   (replace the placeholder `index.html`)
2. Commit and push:
   ```bash
   git add .
   git commit -m "Wingman v1"
   git push
   ```
3. Netlify auto-deploys on push. Confirm the environment variables are
   still set (Site configuration → Environment variables):
   - `GOOGLE_CLIENT_ID`
   - `GOOGLE_CLIENT_SECRET`

   These belong to the **Wingman** OAuth client (Web application type) —
   a different client ID from BLUF's Desktop app client, in the same
   Google Cloud project.

4. Visit `https://bluf-wingman.netlify.app` on your phone, tap **Connect
   Google**, sign in with your test-user account.
5. On Android, your browser (Chrome, Firefox, etc.) should offer an
   "Install" or "Add to Home Screen" option — this makes it open
   full-screen like a native app.

## How sync works

- **Saving a note**: pulls the latest `bluf-sync.json` from Drive right
  before writing (not a locally cached copy), appends your note to its
  `notes` array, pushes the whole file back. This means a note is never
  based on stale data even if BLUF changed things since Wingman was last
  open.
- **Dashboard**: read-only, pulled fresh on open and on manual refresh.
  Shows current Focus task, today's queue (first 8 bucketed tasks), and
  a couple of stats. Nothing here can be edited from the phone — that's
  by design, matching the "review and decide" step happening back in
  BLUF.
- **Offline capture**: if a save fails (no connection, Drive hiccup),
  the note stays queued in the phone's local storage and retries
  automatically the next time the app opens successfully. Notes are
  never silently lost, just delayed.

## Known limitations (v1)

- No voice capture button — relies entirely on your keyboard's built-in
  dictation (Gboard mic icon, etc.), since Firefox Android doesn't
  support the Web Speech recognition API this would otherwise use.
- No conflict handling beyond BLUF's existing whole-blob last-write-wins
  rule — if BLUF and Wingman write within moments of each other, the
  later write wins entirely for that sync.
- Dashboard doesn't auto-refresh in the background — pull-to-refresh is
  manual via the Refresh button, or happens automatically each time the
  app is opened.
