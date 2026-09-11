// ---- Config ----
const CLIENT_ID = '794515490187-6queijru09397s47rjkd1g7t4hr4b8sk.apps.googleusercontent.com';
const REDIRECT_URI = window.location.origin + '/callback.html';
const SCOPES = 'https://www.googleapis.com/auth/drive.file';
const DRIVE_FILE_NAME = 'bluf-sync.json'; // same file BLUF reads/writes
const DRIVE_BASE = 'https://www.googleapis.com/drive/v3';
const UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';
const PENDING_QUEUE_KEY = 'wingman_pending_notes'; // localStorage key UNCHANGED from before — only the JS identifier was renamed (queue now holds typed entries, not just notes), so nothing already queued on a phone is lost across this update
const DRAFT_KEY = 'wingman_note_draft';
const AUTOSORT_KEY = 'wingman_autosort_default'; // remembers the auto-sort checkbox's last state, so it doesn't reset to off every time the app is reopened
const STALE_MS = 4 * 60 * 60 * 1000; // "last synced" older than this gets flagged — a reasonable default, easy to tune later
const AUTH_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000; // Google hard-expires the refresh token at this age while the OAuth client is in unverified/testing status (see callback.html) — not adjustable client-side, just what we're counting down to
const AUTH_WARN_MS = 24 * 60 * 60 * 1000; // start flagging the footer once less than this much time is left, so there's a day of slack to notice and reconnect manually before it fails

// ---- Small helpers ----
function uid(){
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}
function base64url(bytes){
  let str = btoa(String.fromCharCode(...new Uint8Array(bytes)));
  return str.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function sha256(str){
  const data = new TextEncoder().encode(str);
  return crypto.subtle.digest('SHA-256', data);
}
function randomString(len = 32){
  const arr = new Uint8Array(len);
  crypto.getRandomValues(arr);
  return base64url(arr.buffer);
}
// Matches BLUF's own priority rank (js/state.js) and tri-color scheme
// (js/buckets.js / css/styles.css .priority-badge) exactly, so a task
// sorts and looks the same on both ends.
const PRIORITY_RANK = { high: 0, medium: 1, low: 2 };
function priorityRank(p){
  return p in PRIORITY_RANK ? PRIORITY_RANK[p] : 3;
}
function truncate(str, n){
  return str && str.length > n ? str.slice(0, n) + '…' : (str || '');
}
function vibrateSuccess(){
  if('vibrate' in navigator) navigator.vibrate(40);
}

// ---- Auth state ----
function getStoredTokens(){
  const access = localStorage.getItem('wingman_access_token');
  const refresh = localStorage.getItem('wingman_refresh_token');
  const expiresAt = Number(localStorage.getItem('wingman_token_expires_at') || 0);
  if(!access || !refresh) return null;
  return { access, refresh, expiresAt };
}

// Thrown when a stored refresh token is rejected by Google (revoked, or —
// most commonly here, since the OAuth client is in unverified/testing
// status — expired at Google's fixed 7-day testing-mode lifetime). Distinct
// from a plain network hiccup: this can't resolve itself on retry, the
// person has to reconnect. See showAuthExpired() / its callers below.
class AuthExpiredError extends Error {}

async function getValidAccessToken(){
  const tokens = getStoredTokens();
  if(!tokens) return null; // never connected — expected, not an error

  if(Date.now() < tokens.expiresAt - 60000){
    return tokens.access;
  }

  // expired — refresh via the Netlify function (keeps secret server-side)
  const res = await fetch('/api/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: tokens.refresh })
  });
  const data = await res.json();
  if(!res.ok || data.error){
    console.error('Token refresh failed', data.error);
    throw new AuthExpiredError(data.error || 'Token refresh failed');
  }
  localStorage.setItem('wingman_access_token', data.access_token);
  localStorage.setItem('wingman_token_expires_at', String(Date.now() + data.expires_in * 1000));
  return data.access_token;
}

// Drops back to the connect gate with an explanation, instead of leaving
// mainContent showing stale/empty panels with no indication why nothing's
// loading (the actual bug report this was written for). Tokens are cleared
// so a future plain app-open behaves like a first-time connect, not a
// silent retry-forever loop.
function showAuthExpired(){
  localStorage.removeItem('wingman_access_token');
  localStorage.removeItem('wingman_refresh_token');
  localStorage.removeItem('wingman_token_expires_at');
  localStorage.removeItem('wingman_connected_at');
  const msg = document.getElementById('connectGateMsg');
  if(msg) msg.textContent = 'Google sign-in expired — reconnect to keep syncing.';
  document.getElementById('connectGate').style.display = 'flex';
  document.getElementById('mainContent').style.display = 'none';
  document.getElementById('btnRefresh').style.display = 'none';
}

// Footer countdown against AUTH_LIFETIME_MS/AUTH_WARN_MS above, so the
// person can reconnect manually a day ahead of the hard 7-day cutoff
// instead of finding out via a dead dashboard (see showAuthExpired()).
// wingman_connected_at is only set by callback.html's initial code
// exchange (not by silent access-token refreshes, which don't reset
// Google's clock) — so a pre-existing session from before this shipped
// will have no value yet and just shows nothing until the next reconnect.
function renderAuthAge(){
  const el = document.getElementById('authAgeText');
  if(!el) return;
  const connectedAt = Number(localStorage.getItem('wingman_connected_at') || 0);
  if(!connectedAt){
    el.textContent = '';
    el.classList.remove('stale');
    return;
  }
  const age = Date.now() - connectedAt;
  const remaining = AUTH_LIFETIME_MS - age;
  const days = Math.floor(age / 86400000);
  const soon = remaining <= AUTH_WARN_MS;

  if(remaining <= 0){
    el.textContent = 'Google session expired — reconnect';
  }else if(soon){
    const hoursLeft = Math.max(1, Math.ceil(remaining / 3600000));
    el.textContent = `Google session expires in ~${hoursLeft}h — reconnect soon`;
  }else{
    el.textContent = days === 0 ? 'Google connected today' : `Google connected ${days}d ago`;
  }
  el.classList.toggle('stale', soon);
}

async function startConnect(){
  const state = randomString(16);
  const verifier = randomString(32);
  const challengeBuffer = await sha256(verifier);
  const challenge = base64url(challengeBuffer);

  localStorage.setItem('wingman_oauth_state', state);
  localStorage.setItem('wingman_code_verifier', verifier);

  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authUrl.searchParams.set('client_id', CLIENT_ID);
  authUrl.searchParams.set('redirect_uri', REDIRECT_URI);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('scope', SCOPES);
  authUrl.searchParams.set('access_type', 'offline');
  authUrl.searchParams.set('prompt', 'consent');
  authUrl.searchParams.set('code_challenge', challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('state', state);

  window.location.href = authUrl.toString();
}

function disconnect(){
  localStorage.removeItem('wingman_access_token');
  localStorage.removeItem('wingman_refresh_token');
  localStorage.removeItem('wingman_token_expires_at');
  localStorage.removeItem('wingman_connected_at');
  window.location.reload();
}

// ---- Drive access (same file BLUF uses) ----
let cachedFileId = null;

async function driveFetch(pathAndQuery, accessToken, opts = {}){
  const res = await fetch(`${DRIVE_BASE}${pathAndQuery}`, {
    ...opts,
    headers: { Authorization: `Bearer ${accessToken}`, ...(opts.headers || {}) }
  });
  if(!res.ok) throw new Error(`Drive API error ${res.status}: ${await res.text()}`);
  return res;
}

async function findFileId(accessToken){
  if(cachedFileId) return cachedFileId;
  const query = encodeURIComponent(`name='${DRIVE_FILE_NAME}' and trashed=false`);
  const res = await driveFetch(`/files?q=${query}&spaces=drive&fields=files(id)`, accessToken);
  const data = await res.json();
  if(data.files && data.files.length){
    cachedFileId = data.files[0].id;
    return cachedFileId;
  }
  return null;
}

async function createRemoteFile(accessToken, content){
  const boundary = 'wingman-boundary-' + Date.now();
  const metadata = { name: DRIVE_FILE_NAME, mimeType: 'application/json' };
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\nContent-Type: application/json\r\n\r\n${content}\r\n` +
    `--${boundary}--`;
  const res = await fetch(`${UPLOAD_BASE}/files?uploadType=multipart`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': `multipart/related; boundary=${boundary}` },
    body
  });
  if(!res.ok) throw new Error(`Drive create failed ${res.status}: ${await res.text()}`);
  const data = await res.json();
  cachedFileId = data.id;
  return cachedFileId;
}

async function updateRemoteFile(accessToken, fileId, content){
  const res = await fetch(`${UPLOAD_BASE}/files/${fileId}?uploadType=media`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: content
  });
  if(!res.ok) throw new Error(`Drive update failed ${res.status}: ${await res.text()}`);
}

async function getRemoteState(accessToken){
  const fileId = await findFileId(accessToken);
  if(!fileId) return { fileId: null, state: null };
  const res = await driveFetch(`/files/${fileId}?alt=media`, accessToken);
  const text = await res.text();
  try{
    return { fileId, state: JSON.parse(text) };
  }catch(e){
    return { fileId, state: null };
  }
}

// Pull-modify-push: always fetches the freshest remote copy right before
// writing, rather than trusting a locally cached snapshot — since BLUF
// may have written more recently than Wingman's last open.
//
// `id`/`createdAt` are accepted (rather than always generated here) so a
// note keeps the same identity from the moment it's queued through however
// many retries it takes to actually land — see saveNote() and the
// btnSave click handler in init(), which uses that same id for the
// optimistic "Pending Notes in BLUF" entry (addOptimisticPendingNote()).
// `source: 'wingman'` and `autoSort` are what BLUF's own notes.js
// (processAutoSortNotes()) reads on the other end — see its CLAUDE.md.
async function pushNote(noteText, { id, createdAt, autoSort = false } = {}){
  const accessToken = await getValidAccessToken();
  if(!accessToken) throw new Error('Not connected');

  const { fileId, state } = await getRemoteState(accessToken);
  const base = state || { buckets: [], tasks: [], captures: [], notes: [], dayStart: null, focus: {}, meta: {} };

  base.notes = base.notes || [];
  base.notes.push({
    id: id || uid(),
    text: noteText,
    createdAt: createdAt || Date.now(),
    declutteredText: null,
    source: 'wingman',
    autoSort: !!autoSort
  });
  base.meta = base.meta || {};
  base.meta.lastModified = Date.now();

  const content = JSON.stringify(base);
  if(fileId){
    await updateRemoteFile(accessToken, fileId, content);
  }else{
    await createRemoteFile(accessToken, content);
  }
}

// Thrown when a queued task-note's task no longer exists remotely (e.g.
// completed/deleted in BLUF since the note was queued) — a permanent
// failure, distinct from a transient network/auth failure, so the queue
// can drop just this one entry instead of blocking everything behind it.
class TaskNotFoundError extends Error {}

// Appends (never overwrites) a timestamped line to one task's notes —
// deliberately the ONLY task field this app can write. Everything else
// about a task (status, tags, priority, bucket, etc.) stays read-only,
// per Wingman's design — see the "Narrow read-only exception" note in
// CLAUDE.md. Same pull-modify-push shape as pushNote() above.
async function pushTaskNoteAppend(taskId, text){
  const accessToken = await getValidAccessToken();
  if(!accessToken) throw new Error('Not connected');

  const { fileId, state } = await getRemoteState(accessToken);
  if(!fileId || !state) throw new Error('Remote state not found');

  const task = (state.tasks || []).find(t => t.id === taskId);
  if(!task) throw new TaskNotFoundError('Task no longer exists remotely');

  const stamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  task.notes = task.notes ? `${task.notes}\n\n[${stamp}] ${text}` : `[${stamp}] ${text}`;

  state.meta = state.meta || {};
  state.meta.lastModified = Date.now();

  await updateRemoteFile(accessToken, fileId, JSON.stringify(state));
}

// ---- Offline-safe save: queue locally, try immediately, retry on next load ----
// The queue used to be a flat array of plain strings (top-level notes
// only). It's now a list of typed entries so it can also hold task-note
// appends. getPendingQueue() migrates any old plain-string entries it
// finds on read, so nothing already queued on a user's phone from before
// this shipped gets lost or misinterpreted.
function getPendingQueue(){
  let raw;
  try{ raw = JSON.parse(localStorage.getItem(PENDING_QUEUE_KEY) || '[]'); }
  catch(e){ return []; }
  if(!Array.isArray(raw)) return [];
  return raw.map(entry => typeof entry === 'string' ? { type: 'note', text: entry } : entry);
}
function setPendingQueue(list){
  localStorage.setItem(PENDING_QUEUE_KEY, JSON.stringify(list));
}
function enqueue(entry){
  const queue = getPendingQueue();
  queue.push(entry);
  setPendingQueue(queue);
}

// Assigns id/createdAt up front (rather than letting pushNote() generate
// them at push time) so a note queued while offline keeps one stable
// identity across retries, and so the caller can hand that same id to
// addOptimisticPendingNote() for the "Pending Notes in BLUF" list without
// waiting on the actual network write.
async function saveNote(text, autoSort){
  const id = uid();
  const createdAt = Date.now();
  enqueue({ type: 'note', id, text, createdAt, autoSort: !!autoSort });
  await flushPendingQueue();
  return { id, createdAt };
}

async function appendTaskNote(taskId, text){
  enqueue({ type: 'taskNote', taskId, text });
  await flushPendingQueue();
}

async function flushPendingQueue(){
  const queue = getPendingQueue();
  if(!queue.length) return { flushed: 0, remaining: 0, dropped: 0 };
  const remaining = [...queue];
  let flushed = 0, dropped = 0;
  while(remaining.length){
    const entry = remaining[0];
    try{
      if(entry.type === 'taskNote') await pushTaskNoteAppend(entry.taskId, entry.text);
      else await pushNote(entry.text, { id: entry.id, createdAt: entry.createdAt, autoSort: entry.autoSort }); // 'note' — default/legacy shape
      remaining.shift();
      flushed++;
    }catch(err){
      if(err instanceof TaskNotFoundError){
        // Permanent failure — drop just this entry so it doesn't block
        // everything queued behind it (including ordinary notes) forever.
        console.warn('Task note undeliverable, dropping (task no longer exists remotely)', err);
        remaining.shift();
        dropped++;
        continue;
      }
      console.warn('Queue entry sync failed, will retry later', err);
      break; // transient failure — stop here, preserve order for everything still queued
    }
  }
  setPendingQueue(remaining); // also persists the string→object migration to disk on first run
  return { flushed, remaining: remaining.length, dropped };
}

// ---- Dashboard rendering ----
// currentState retains the last-rendered blob so the bucket accordion can
// re-render itself after a local edit (adding a task note) without a full
// network round-trip. See the optimistic-update note in wireTaskNoteForms.
let currentState = null;
const expandedBucketIds = new Set(); // in-memory accordion state — not persisted across app opens, kept simple
const expandedTaskIds = new Set();

function timeLabel(iso){
  const d = new Date(iso);
  if(Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

// Shared badge builder — used by both the "Up Next" list and the bucket
// accordion's task rows, so the two don't duplicate the same markup.
// Mirrors BLUF's own task-card visual language exactly (priority dot,
// flag emoji, tag pills, notes indicator, calendar-event prefix).
function taskInlineBadges(task){
  const priorityDot = task.priority
    ? `<span class="priority-badge priority-${task.priority}" title="${task.priority} priority">●</span>`
    : '';
  const flag = task.flagContinueTomorrow
    ? `<span class="flag-icon" title="Continue tomorrow">🔻</span>`
    : '';
  const tags = (task.tags || []).map(t => `<span class="tag-pill">${escapeHtml(t)}</span>`).join('');
  const notesBadge = task.notes
    ? `<span class="notes-badge" title="${escapeHtml(truncate(task.notes, 200))}">📝</span>`
    : '';
  const eventPrefix = task.googleEventId ? '📅 ' : '';
  const eventTimeHtml = task.eventTime ? ` <span class="dim">· ${timeLabel(task.eventTime)}</span>` : '';
  return { priorityDot, flag, tags, notesBadge, eventPrefix, eventTimeHtml };
}

function renderDashboard(state){
  currentState = state;
  renderPendingNotes(state);
  renderFocusCard(state);
  renderUpNext(state);
  renderFlaggedSection(state);
  renderStats(state);
  renderBucketAccordion(state);
}

// Notes this phone has pushed that BLUF hasn't processed yet — still just
// sitting in the shared blob's `notes[]` array, either waiting on the
// person's next "→ Task" click in BLUF's Notes zone, or (if autoSort was
// on) waiting on BLUF's own next Drive sync to auto-promote it (see
// processAutoSortNotes() in BLUF's js/notes.js). A note drops off this
// list the moment BLUF removes it from notes[] — promoted or discarded,
// either way that's the "went through" signal this section exists to give,
// since a plain sync success only ever meant the Drive write landed, not
// that BLUF did anything with it yet.
function renderPendingNotes(state){
  const el = document.getElementById('pendingNotesList');
  if(!el) return;
  const pending = (state.notes || [])
    .filter(n => n.source === 'wingman')
    .sort((a, b) => b.createdAt - a.createdAt);

  el.innerHTML = pending.length
    ? pending.map(n => `
        <div class="dash-queue-item pending-note-item" data-note-id="${n.id}">
          <div class="dash-queue-item-main">${escapeHtml(truncate(n.declutteredText || n.text, 120))}</div>
          <div class="pending-note-status">${n.autoSort ? '⚡ auto-sorting on next BLUF sync' : '🖐 waiting on a tap in BLUF'}</div>
        </div>`).join('')
    : `<p class="empty-hint">Nothing waiting — everything you've sent has landed in BLUF.</p>`;
}

// Shows a just-saved note in "Pending Notes in BLUF" immediately, instead
// of waiting for the next manual refresh tap — same reasoning as the
// task-note-append optimistic update below (Wingman has no background
// auto-refresh, and pushNote()'s own pull-modify-push write already
// re-fetches fresh state as its actual base, so this is purely a
// render-layer convenience, not a weakening of that guarantee). Does
// nothing if a dashboard hasn't loaded yet (currentState still null) —
// the note will simply appear once the in-flight initial refresh
// completes instead.
function addOptimisticPendingNote({ id, text, createdAt, autoSort }){
  if(!currentState) return;
  currentState.notes = currentState.notes || [];
  currentState.notes.push({ id, text, createdAt, declutteredText: null, source: 'wingman', autoSort: !!autoSort });
  renderPendingNotes(currentState);
}

function renderFocusCard(state){
  const focusEl = document.getElementById('focusCard');
  const focus = state.focus || {};
  const focusTask = focus.taskId ? (state.tasks || []).find(t => t.id === focus.taskId) : null;
  if(!focusTask){
    focusEl.innerHTML = `<p class="empty-hint">Nothing loaded into Focus right now.</p>`;
    return;
  }
  const mins = s => Math.round((s || 0) / 60);
  const timeLine = focus.blockSeconds
    ? `${mins(focus.elapsedSeconds)}m / ${mins(focus.blockSeconds)}m block`
    : `${mins(focus.elapsedSeconds)}m elapsed`;
  focusEl.innerHTML = `
    <div class="dash-focus-card">
      <div>${escapeHtml(focusTask.text)}</div>
      <div class="dash-focus-meta">
        <span class="focus-status ${focus.running ? 'running' : 'paused'}">${focus.running ? 'Running' : 'Paused'}</span>
        <span class="focus-time">${timeLine}</span>
      </div>
    </div>`;
}

// "Up Next" — flat, cross-bucket, capped at 8 for a phone screen. Was
// called "Today's Queue" before the bucket-browsing section existed;
// renamed to avoid colliding with the literal "Today" bucket now visible
// below it. Behavior/scope otherwise unchanged.
function renderUpNext(state){
  const bucketName = id => { const b = (state.buckets || []).find(b => b.id === id); return b ? b.name : ''; };
  const queueEl = document.getElementById('queueList');
  const queue = (state.tasks || [])
    .filter(t => t.status === 'bucketed')
    .sort((a, b) => (a.order ?? a.createdAt) - (b.order ?? b.createdAt))
    .slice(0, 8);
  queueEl.innerHTML = queue.length
    ? queue.map(t => {
        const b = taskInlineBadges(t);
        return `<div class="dash-queue-item">
          <div class="dash-queue-item-main">${b.eventPrefix}${escapeHtml(t.text)}${b.eventTimeHtml} <span class="dim">— ${escapeHtml(bucketName(t.bucketId))}</span></div>
          ${(b.priorityDot || b.flag || b.notesBadge) ? `<div class="dash-queue-item-badges">${b.priorityDot}${b.flag}${b.notesBadge}</div>` : ''}
          ${b.tags ? `<div class="dash-queue-item-tags">${b.tags}</div>` : ''}
        </div>`;
      }).join('')
    : `<p class="empty-hint">Queue's clear.</p>`;
}

function renderFlaggedSection(state){
  const el = document.getElementById('flaggedList');
  const flagged = (state.tasks || []).filter(t => t.flagContinueTomorrow && t.status === 'bucketed');
  el.innerHTML = flagged.length
    ? flagged.map(t => `<div class="dash-queue-item">🔻 ${escapeHtml(t.text)}</div>`).join('')
    : `<p class="empty-hint">Nothing flagged.</p>`;
}

function renderStats(state){
  const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const completedThisWeek = (state.tasks || []).filter(t => t.status === 'done' && t.completedAt >= weekAgo).length;
  const inQueue = (state.tasks || []).filter(t => t.status === 'bucketed').length;
  const unsorted = (state.captures || []).filter(c => !c.processed).length;
  document.getElementById('statsRow').innerHTML = `
    <div class="dash-stat"><span class="num">${completedThisWeek}</span><span class="label">done this week</span></div>
    <div class="dash-stat"><span class="num">${inQueue}</span><span class="label">in queue</span></div>
    <div class="dash-stat"><span class="num">${unsorted}</span><span class="label">unsorted</span></div>
  `;
}

// Full bucket browsing — one collapsible group per bucket (including the
// "Today"/"Unsorted" system buckets, no special-casing), sorted the same
// way BLUF sorts its own bucket row. Pure client-side render: the whole
// state blob is already pulled by refreshDashboard(), this adds no new
// network calls.
function renderBucketAccordion(state){
  const el = document.getElementById('bucketAccordion');
  const buckets = (state.buckets || []).slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  if(!buckets.length){ el.innerHTML = `<p class="empty-hint">No buckets yet.</p>`; return; }

  el.innerHTML = buckets.map(bucket => {
    const tasks = (state.tasks || [])
      .filter(t => t.bucketId === bucket.id && t.status === 'bucketed')
      .sort((a, b) => {
        const rankDiff = priorityRank(a.priority) - priorityRank(b.priority);
        return rankDiff !== 0 ? rankDiff : (a.order ?? a.createdAt) - (b.order ?? b.createdAt);
      });
    const isOpen = expandedBucketIds.has(bucket.id);
    return `
      <div class="bucket-group" style="border-top-color:${bucket.color || 'var(--border)'}">
        <button class="bucket-group-head" data-bucket-id="${bucket.id}">
          <span class="bucket-group-name">${escapeHtml(bucket.name)}</span>
          <span class="bucket-group-count">${tasks.length}</span>
          <span class="bucket-group-chevron">${isOpen ? '▾' : '▸'}</span>
        </button>
        ${isOpen ? `<div class="bucket-group-body">${
          tasks.length ? tasks.map(t => taskRowHtml(t)).join('') : '<p class="empty-hint">Empty.</p>'
        }</div>` : ''}
      </div>`;
  }).join('');

  el.querySelectorAll('.bucket-group-head').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.bucketId;
      expandedBucketIds.has(id) ? expandedBucketIds.delete(id) : expandedBucketIds.add(id);
      renderBucketAccordion(currentState);
    });
  });
  wireTaskRowExpansion();
  wireTaskNoteForms();
}

function taskRowHtml(task){
  const b = taskInlineBadges(task);
  const isOpen = expandedTaskIds.has(task.id);
  return `
    <div class="task-row ${isOpen ? 'expanded' : ''}">
      <button class="task-row-head" data-task-id="${task.id}">
        <span class="task-row-text">${b.eventPrefix}${escapeHtml(task.text)}${b.eventTimeHtml}</span>
        <span class="task-row-badges">${b.priorityDot}${b.flag}${b.notesBadge}</span>
      </button>
      ${b.tags ? `<div class="task-row-tags">${b.tags}</div>` : ''}
      ${isOpen ? taskRowDetailHtml(task) : ''}
    </div>`;
}

// Viewing a task's full notes, plus the one write action this app has:
// appending a new note to it. Never a full edit/overwrite of the field —
// see the "append-only" design note in CLAUDE.md.
function taskRowDetailHtml(task){
  return `
    <div class="task-row-detail">
      <div class="task-notes-text">${task.notes ? escapeHtml(task.notes).replace(/\n/g, '<br>') : '<span class="empty-hint">No notes yet.</span>'}</div>
      <form class="task-note-form" data-task-id="${task.id}">
        <textarea class="task-note-input" placeholder="Add a note…" rows="2"></textarea>
        <button type="submit" class="btn btn-ghost btn-small">Add note</button>
        <div class="task-note-status"></div>
      </form>
    </div>`;
}

function wireTaskRowExpansion(){
  document.querySelectorAll('.task-row-head').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.taskId;
      expandedTaskIds.has(id) ? expandedTaskIds.delete(id) : expandedTaskIds.add(id);
      renderBucketAccordion(currentState);
    });
  });
}

function wireTaskNoteForms(){
  document.querySelectorAll('.task-note-form').forEach(form => {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const taskId = form.dataset.taskId;
      const textarea = form.querySelector('.task-note-input');
      const text = textarea.value.trim();
      if(!text) return;

      // Optimistic local update: mutate the retained in-memory state and
      // re-render immediately, rather than waiting for a fresh pull. See
      // the plan's §5 for the reasoning — pull-modify-push is a write-time
      // guarantee about what pushTaskNoteAppend() fetches as its base, not
      // a rule about what the screen shows meanwhile. Wingman has no
      // background auto-refresh, so waiting would mean a just-added note
      // visibly vanishes until the next manual refresh tap.
      const task = (currentState.tasks || []).find(t => t.id === taskId);
      const stamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      if(task) task.notes = task.notes ? `${task.notes}\n\n[${stamp}] ${text}` : `[${stamp}] ${text}`;

      try{
        await appendTaskNote(taskId, text);
        vibrateSuccess();
      }catch(err){
        console.warn('Task note queued, will retry', err);
      }
      updatePendingBadge();
      renderBucketAccordion(currentState); // expand-state Sets live outside currentState, so they survive this re-render
    });
  });
}

function applyStaleness(state){
  const el = document.getElementById('lastSyncedText');
  const lastModified = state && state.meta && state.meta.lastModified;
  el.classList.toggle('stale', !!(lastModified && Date.now() - lastModified > STALE_MS));
}

function updatePendingBadge(){
  const badge = document.getElementById('pendingBadge');
  const count = getPendingQueue().length;
  if(count > 0){
    badge.textContent = `${count} pending sync`;
    badge.style.display = 'inline-block';
  }else{
    badge.style.display = 'none';
  }
}

function escapeHtml(str){
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

// ---- Init ----
async function refreshDashboard(){
  let accessToken;
  try{
    accessToken = await getValidAccessToken();
  }catch(err){
    if(err instanceof AuthExpiredError){ showAuthExpired(); return; }
    throw err;
  }
  if(!accessToken) return; // never connected — connectGate is already showing, nothing to do
  try{
    const { state } = await getRemoteState(accessToken);
    if(state){
      renderDashboard(state);
      applyStaleness(state);
    }
    document.getElementById('lastSyncedText').textContent = 'Synced ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }catch(err){
    console.error('Dashboard refresh failed', err);
    document.getElementById('lastSyncedText').textContent = 'Sync failed — will retry';
  }
}

async function init(){
  const tokens = getStoredTokens();

  // Wired unconditionally (not just in the never-connected branch below) so
  // that showAuthExpired() — which can flip back to this screen mid-session,
  // after mainContent has already been shown — leaves a working button
  // rather than requiring a page reload to reconnect.
  document.getElementById('btnConnect').addEventListener('click', startConnect);

  if(!tokens){
    document.getElementById('connectGate').style.display = 'flex';
    document.getElementById('mainContent').style.display = 'none';
    return;
  }

  document.getElementById('connectGate').style.display = 'none';
  document.getElementById('mainContent').style.display = 'block';
  document.getElementById('btnRefresh').style.display = 'flex';
  renderAuthAge();

  document.getElementById('btnDisconnect').addEventListener('click', () => {
    if(confirm('Disconnect Google?')) disconnect();
  });
  document.getElementById('btnRefresh').addEventListener('click', async () => {
    const btn = document.getElementById('btnRefresh');
    btn.classList.add('spinning');
    await refreshDashboard();
    renderAuthAge();
    btn.classList.remove('spinning');
  });

  const noteInput = document.getElementById('noteInput');
  const statusEl = document.getElementById('saveStatus');
  const autoSortInput = document.getElementById('autoSortCheckbox');

  // Draft persistence — an in-progress note survives an accidental app
  // close (e.g. phone locks) instead of being lost before Save is tapped.
  const draft = localStorage.getItem(DRAFT_KEY);
  if(draft) noteInput.value = draft;
  noteInput.addEventListener('input', () => localStorage.setItem(DRAFT_KEY, noteInput.value));

  // Sticky, not per-note-reset — most sessions are either "I'm dumping
  // stuff BLUF should just sort" or "I'm capturing stuff I want to review
  // myself first," rarely a mix, so remembering the last choice beats
  // defaulting to off (or on) every single time.
  autoSortInput.checked = localStorage.getItem(AUTOSORT_KEY) === 'true';
  autoSortInput.addEventListener('change', () => {
    localStorage.setItem(AUTOSORT_KEY, String(autoSortInput.checked));
  });

  // Quick-prefix chips — tap to prepend a short label to the note, cuts
  // typing on the go. Purely client-side text insertion, no sync change.
  document.querySelectorAll('.chip').forEach(chip => {
    chip.addEventListener('click', () => {
      const prefix = chip.dataset.prefix;
      if(!noteInput.value.startsWith(prefix)) noteInput.value = prefix + noteInput.value;
      noteInput.focus();
      noteInput.setSelectionRange(noteInput.value.length, noteInput.value.length);
      localStorage.setItem(DRAFT_KEY, noteInput.value);
    });
  });

  document.getElementById('btnSave').addEventListener('click', async () => {
    const text = noteInput.value.trim();
    if(!text) return;
    const autoSort = autoSortInput.checked;
    statusEl.textContent = 'Saving…';
    statusEl.className = 'save-status pending';
    try{
      const { id, createdAt } = await saveNote(text, autoSort);
      addOptimisticPendingNote({ id, text, createdAt, autoSort });
      vibrateSuccess();
      const pendingLeft = getPendingQueue().length;
      statusEl.textContent = pendingLeft ? `Saved locally — ${pendingLeft} note(s) waiting to sync` : 'Saved and synced';
      statusEl.className = pendingLeft ? 'save-status pending' : 'save-status success';
      noteInput.value = '';
      localStorage.removeItem(DRAFT_KEY);
    }catch(err){
      statusEl.textContent = 'Saved locally — will sync when connection is back';
      statusEl.className = 'save-status pending';
      noteInput.value = '';
      localStorage.removeItem(DRAFT_KEY);
    }
    updatePendingBadge();
  });

  // Try flushing anything queued from a previous offline session, then
  // pull the latest dashboard state.
  await flushPendingQueue();
  updatePendingBadge();
  refreshDashboard();
}

if('serviceWorker' in navigator){
  window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
}

document.addEventListener('DOMContentLoaded', init);
