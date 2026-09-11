# Wingman — project context

This file is for Claude Code. It captures decisions, rationale, and
history that aren't obvious from reading the code alone.

## What this is

Wingman is the Android phone companion to **BLUF**, a desktop ADHD
productivity dashboard (separate repo/project — not in this folder).
They share state through a single JSON file (`bluf-sync.json`) in the
user's Google Drive. Wingman's job is narrow and deliberate: fast note
capture on the go (e.g. mid-meeting), plus a read-only glance at what
BLUF is currently tracking. It does not let you edit tasks — that
happens back in BLUF, on purpose.

The person building this (SephJoe) is CLI-first, runs CachyOS on
desktop, Android + Firefox on phone. That last detail matters — see
"Hard constraints" below.

## Hard constraints — don't relitigate these without asking

- **No custom voice-capture button.** Firefox for Android doesn't
  support the Web Speech recognition API. The person's keyboard
  (Gboard) already provides dictation in any text field regardless of
  browser, so that's the actual voice-input path. Don't reintroduce a
  `SpeechRecognition`-based mic button here.
- **Read-only dashboard, on purpose — with one narrow, deliberate
  exception.** No edit/complete/drag/tag/priority actions on the phone.
  The "review and decide" step is meant to happen in BLUF, not here —
  this isn't a missing feature, it's the design. The one exception,
  added at explicit user request: a task's `notes` field can be
  **appended to** (never overwritten/edited) from the bucket-browsing
  view — see Architecture below. Don't read that as the boundary being
  generally open now; it's exactly one field, one direction (append
  only), nothing else.
- **No framework, no build step.** Plain HTML/CSS/JS, deployed as a
  static site. Keep it that way — it's what makes Netlify deploys a
  simple `git push` with no build pipeline to maintain.
- **Client secret must never end up in client-side code.** This is the
  whole reason the Netlify function exists — see Architecture below.
  Don't "simplify" by moving the token exchange into `app.js` directly.
- **Offline saves must never silently fail.** A note save always writes
  to a local pending queue first, then attempts sync. Don't change this
  to a fire-and-forget direct API call.

## Architecture

- Static PWA (`manifest.json` + `sw.js` for installability), no
  framework, hosted on **Netlify**, deployed from this GitHub repo
  (`SephJoe3/bluf-wingman`), auto-deploys on push to the connected branch.
- **OAuth**: uses a separate Google OAuth client from BLUF's — a "Web
  application" type client, in the *same* Google Cloud project as
  BLUF's "Desktop app" client. BLUF's Desktop-type client can't be
  reused here; that flow requires a local loopback listener, which a
  browser page can't run. Wingman does browser-side Authorization Code
  + PKCE (`app.js`, `startConnect()`), redirecting to `callback.html`.
- **Why there's a serverless function**: Google's "Web application"
  OAuth client type requires a `client_secret` for token exchange even
  when using PKCE — non-standard vs. most providers, but that's how
  Google's implementation works. Since this is a public static site
  (repo is public, JS is inspectable by anyone), embedding the secret
  client-side would expose it in plain sight. `netlify/functions/token.js`
  does the actual exchange server-side, reading `GOOGLE_CLIENT_ID` /
  `GOOGLE_CLIENT_SECRET` from Netlify environment variables (Site
  configuration → Environment variables in the Netlify dashboard — not
  stored in this repo at all). The browser only ever receives and
  stores access/refresh tokens, never the secret.
- **`drive.file` scope, confirmed working across the two separate OAuth
  clients**: a file created by BLUF's client is visible to Wingman's
  client as long as both are in the same Google Cloud project — Google
  tracks the grant at the project level, not per individual client ID.
  (This was the one assumption in the whole build that couldn't be
  verified without live testing — it's now confirmed working.)
- **Sync model — pull-modify-push, not cached state**: every note save
  re-fetches the current `bluf-sync.json` from Drive immediately before
  writing, appends the note to its `notes` array, pushes the whole file
  back. Never trusts a locally cached snapshot as the write base, since
  BLUF may have written more recently than Wingman was last opened.
  Same applies to the dashboard's read: pulled fresh on open/refresh,
  not persisted between sessions.
- **Offline handling**: `saveNote()`/`appendTaskNote()` always queue to
  the pending queue (`localStorage` key `wingman_pending_notes` — name
  kept from before the queue held more than one entry type, don't
  "clean up" the string value or existing users lose their queued-but-
  unsynced items) first, then attempt the actual Drive write. A failed
  sync leaves the entry queued; the queue is retried automatically on
  next app open (`flushPendingQueue()`). Order is preserved; nothing is
  silently dropped — the one exception is a queued task-note whose task
  no longer exists remotely (completed/deleted in BLUF since it was
  queued), which is dropped deliberately (`TaskNotFoundError`) so one
  undeliverable entry can't block everything queued behind it forever.
- **Auto-sort flag + "Pending Notes in BLUF"**: `pushNote()` now stamps
  every note it pushes with `source: 'wingman'` and an `autoSort`
  boolean, driven by a checkbox next to Save Note (its last state is
  remembered via `wingman_autosort_default` in `localStorage`, since a
  session usually leans one way or the other). BLUF's own `js/notes.js`
  (`processAutoSortNotes()`, see its CLAUDE.md) is what actually reads
  `autoSort` and promotes the note into its "Notes" bucket on its next
  sync — this app never touches buckets/tasks directly, it only sets the
  flag. The "Pending Notes in BLUF" dashboard section
  (`renderPendingNotes()`) exists because a successful save here only
  ever meant the Drive write landed, not that BLUF had done anything
  with it — it lists every `notes[]` entry with `source === 'wingman'`
  from the freshly-pulled state, so a note stays listed until BLUF
  actually removes it (auto-promoted, manually promoted, or discarded
  there) — that disappearance is the "went through" signal. A note also
  gets added to this list optimistically the moment Save is tapped
  (`addOptimisticPendingNote()`, same reasoning/pattern as the
  task-note-append optimistic update below) so it doesn't wait on a
  manual refresh to show up. `saveNote()` now assigns the note's `id`/
  `createdAt` itself (rather than letting `pushNote()` generate them at
  push time) so the id stays stable across offline retries and matches
  the one used for the optimistic entry.
- **Task-note append** (`pushTaskNoteAppend()`): same pull-modify-push
  shape as `pushNote()`, but finds one task by id in the freshly-pulled
  state and does `task.notes = existing ? existing + '\n\n[stamp] ' +
  text : '[stamp] ' + text` — appends only, existing notes text is never
  touched. The bucket-accordion UI also does an *optimistic* local
  update (mutates the in-memory `currentState` and re-renders
  immediately) rather than waiting for the next pull, since Wingman has
  no background auto-refresh and waiting would make a just-added note
  visibly vanish until the next manual refresh tap. The write itself
  still independently re-fetches fresh state as its base, so this
  doesn't weaken the pull-modify-push guarantee — it's purely a
  render-layer choice.
- **Tokens** are stored in plain `localStorage` on the phone (no
  OS-keyring equivalent available to a PWA the way Electron's
  `safeStorage` works for BLUF) — access token, refresh token, and
  expiry timestamp. `getValidAccessToken()` refreshes automatically via
  the same Netlify function when the access token's expired.

## File map

```
index.html            Main screen: connect gate, capture form, read-only dashboard
callback.html            OAuth redirect landing page (completes the token exchange)
app.js                   All client-side logic — auth, Drive I/O, rendering
style.css                 Styles, mirrors BLUF's design tokens (dark, teal accent)
manifest.json               PWA manifest
sw.js                         Minimal network-first service worker (app-shell cache only)
icon-192.png, icon-512.png       App icons
netlify.toml                       Points Netlify at netlify/functions
netlify/functions/token.js           Server-side OAuth token exchange (the secret lives here, as an env var, not in code)
```

## Build history (chronological, high-level)

1. Initial build: OAuth (PKCE + Netlify function), Drive read-modify-write
   for notes, read-only dashboard (current Focus task, today's queue,
   completed-this-week count), offline-safe capture queue, installable
   PWA shell.
2. GitHub push required a Personal Access Token or `gh auth login` —
   GitHub retired password auth for git operations, tripped this up
   initially.
3. UI tweak: refresh moved from a text button in the footer to a
   circular icon button (browser-refresh-style SVG arrow) in the
   top-right header, with a spin animation while a refresh is in flight.
4. Confirmed end-to-end: connect flow, dashboard correctly showing
   BLUF's live Focus task and queue, and a note saved on Wingman
   successfully appearing in BLUF's Notes zone after sync.
5. Dashboard polish + full bucket browsing + task-note append (visual
   parity batch): bucket colors, priority dots, flag icons, and tag
   pills on task rows now mirror BLUF's exact palette/classes; a new
   collapsible "Buckets" section lists every bucket's full active-task
   list (previously only a flat, cross-bucket, capped-at-8 "queue" was
   visible — renamed to "Up Next" to avoid colliding with the literal
   "Today" bucket now also visible below it); a "Flagged for Tomorrow"
   section and an "unsorted captures" stat surface data that was always
   in the payload but never rendered; the Focus card now shows
   running/paused + elapsed-vs-block time; "last synced" flags itself
   stale past 4 hours; the offline pending queue is now typed (see
   Architecture) to support a second write kind — appending a note to a
   specific task, tap-to-expand from within its bucket group; plus a
   persistent pending-sync count badge, capture-draft persistence,
   quick-prefix chips, and vibration feedback on save.
6. **Auto-sort flag + "Pending Notes in BLUF"** — closed the loop where
   a successful save here gave no indication BLUF had actually done
   anything with the note (only that the Drive write succeeded — it
   still needed a manual "→ Task" click over there). A checkbox next to
   Save Note flags a note `autoSort: true`, which BLUF's own next Drive
   sync reads to auto-promote it into a "Notes" bucket without that
   click (see Architecture above, and BLUF's own CLAUDE.md for the
   promotion logic). A new "Pending Notes in BLUF" dashboard section
   lists every note this phone has sent that BLUF hasn't processed yet,
   updated optimistically on save and reconciled on every refresh.

## Known gaps / explicitly deferred

- No background auto-refresh — dashboard updates on open or manual
  refresh tap only.
- No conflict handling beyond BLUF's whole-blob last-write-wins rule —
  if BLUF and Wingman write within moments of each other, whichever
  finishes last wins entirely for that sync. This was reasoned about
  assuming Wingman's writes stayed confined to the rarely-touched
  top-level `notes[]` array; task-note append (see above) now writes
  into `task.notes`, a field BLUF's own desktop UI touches far more
  often (its quick-edit pane saves on every textarea blur — see BLUF's
  `js/buckets.js`), so the odds of an unlucky simultaneous-write
  collision are somewhat higher than before. Still an accepted
  tradeoff, not a blocker — just worth knowing the risk moved slightly,
  not that it's new.
- Icons are simple programmatically-generated placeholders (teal ring +
  dot on dark rounded square), not custom-designed artwork.
- Google Cloud project is unverified/test-user mode — sign-in restricted
  to the allowlisted test user (this person only). Intentional, not a bug.

## Things NOT to casually change

- Don't move the token exchange client-side "to simplify" — see Hard
  constraints above.
- Don't add write/edit capability to the dashboard view without
  explicit request — the read-only boundary is a deliberate UX decision
  from the BLUF project, not a missing feature here. (One exception now
  exists — task-note append, see Hard constraints above — added at
  explicit request, scoped to exactly one field, one direction. Don't
  treat that as precedent for opening up anything else without asking
  first.)
- Don't switch the sync model to a cached-then-periodically-synced
  approach — the pull-immediately-before-write pattern is what keeps
  this safe against BLUF having written more recently.
