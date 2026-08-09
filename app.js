// ---- Config ----
const CLIENT_ID = '794515490187-6queijru09397s47rjkd1g7t4hr4b8sk.apps.googleusercontent.com';
const REDIRECT_URI = window.location.origin + '/callback.html';
const SCOPES = 'https://www.googleapis.com/auth/drive.file';
const DRIVE_FILE_NAME = 'bluf-sync.json'; // same file BLUF reads/writes
const DRIVE_BASE = 'https://www.googleapis.com/drive/v3';
const UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';
const PENDING_NOTES_KEY = 'wingman_pending_notes'; // notes saved while offline/sync-failed, retried later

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

// ---- Auth state ----
function getStoredTokens(){
  const access = localStorage.getItem('wingman_access_token');
  const refresh = localStorage.getItem('wingman_refresh_token');
  const expiresAt = Number(localStorage.getItem('wingman_token_expires_at') || 0);
  if(!access || !refresh) return null;
  return { access, refresh, expiresAt };
}

async function getValidAccessToken(){
  const tokens = getStoredTokens();
  if(!tokens) return null;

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
    return null;
  }
  localStorage.setItem('wingman_access_token', data.access_token);
  localStorage.setItem('wingman_token_expires_at', String(Date.now() + data.expires_in * 1000));
  return data.access_token;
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
async function pushNote(noteText){
  const accessToken = await getValidAccessToken();
  if(!accessToken) throw new Error('Not connected');

  const { fileId, state } = await getRemoteState(accessToken);
  const base = state || { buckets: [], tasks: [], captures: [], notes: [], dayStart: null, focus: {}, meta: {} };

  base.notes = base.notes || [];
  base.notes.push({ id: uid(), text: noteText, createdAt: Date.now(), declutteredText: null });
  base.meta = base.meta || {};
  base.meta.lastModified = Date.now();

  const content = JSON.stringify(base);
  if(fileId){
    await updateRemoteFile(accessToken, fileId, content);
  }else{
    await createRemoteFile(accessToken, content);
  }
}

// ---- Offline-safe save: queue locally, try immediately, retry on next load ----
function getPendingNotes(){
  try{ return JSON.parse(localStorage.getItem(PENDING_NOTES_KEY) || '[]'); }
  catch(e){ return []; }
}
function setPendingNotes(list){
  localStorage.setItem(PENDING_NOTES_KEY, JSON.stringify(list));
}

async function saveNote(text){
  const pending = getPendingNotes();
  pending.push(text);
  setPendingNotes(pending);
  await flushPendingNotes();
}

async function flushPendingNotes(){
  const pending = getPendingNotes();
  if(!pending.length) return { flushed: 0 };
  const remaining = [...pending];
  let flushed = 0;
  while(remaining.length){
    const text = remaining[0];
    try{
      await pushNote(text);
      remaining.shift();
      flushed++;
    }catch(err){
      console.warn('Note sync failed, will retry later', err);
      break; // stop on first failure, keep the rest queued in order
    }
  }
  setPendingNotes(remaining);
  return { flushed, remaining: remaining.length };
}

// ---- Read-only dashboard rendering ----
function timeLabel(iso){
  const d = new Date(iso);
  if(Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function renderDashboard(state){
  const bucketName = (id) => {
    const b = (state.buckets || []).find(b => b.id === id);
    return b ? b.name : '';
  };

  // Current focus
  const focusEl = document.getElementById('focusCard');
  const focusTask = state.focus && state.focus.taskId
    ? (state.tasks || []).find(t => t.id === state.focus.taskId)
    : null;
  focusEl.innerHTML = focusTask
    ? `<div class="dash-focus-card">${escapeHtml(focusTask.text)}</div>`
    : `<p class="empty-hint">Nothing loaded into Focus right now.</p>`;

  // Today's queue — bucketed, not-done tasks, capped for a phone screen
  const queueEl = document.getElementById('queueList');
  const queue = (state.tasks || [])
    .filter(t => t.status === 'bucketed')
    .sort((a, b) => (a.order ?? a.createdAt) - (b.order ?? b.createdAt))
    .slice(0, 8);
  queueEl.innerHTML = queue.length
    ? queue.map(t => `<div class="dash-queue-item">${t.googleEventId ? '📅 ' : ''}${escapeHtml(t.text)}${t.eventTime ? ` <span style="color:var(--text-faint);">· ${timeLabel(t.eventTime)}</span>` : ''} <span style="color:var(--text-faint);">— ${escapeHtml(bucketName(t.bucketId))}</span></div>`).join('')
    : `<p class="empty-hint">Queue's clear.</p>`;

  // Stats
  const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const completedThisWeek = (state.tasks || []).filter(t => t.status === 'done' && t.completedAt >= weekAgo).length;
  document.getElementById('statsRow').innerHTML = `
    <div class="dash-stat"><span class="num">${completedThisWeek}</span><span class="label">done this week</span></div>
    <div class="dash-stat"><span class="num">${queue.length}</span><span class="label">in queue</span></div>
  `;
}

function escapeHtml(str){
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

// ---- Init ----
async function refreshDashboard(){
  const accessToken = await getValidAccessToken();
  if(!accessToken) return;
  try{
    const { state } = await getRemoteState(accessToken);
    if(state) renderDashboard(state);
    document.getElementById('lastSyncedText').textContent = 'Synced ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }catch(err){
    console.error('Dashboard refresh failed', err);
    document.getElementById('lastSyncedText').textContent = 'Sync failed — will retry';
  }
}

async function init(){
  const tokens = getStoredTokens();

  if(!tokens){
    document.getElementById('connectGate').style.display = 'flex';
    document.getElementById('mainContent').style.display = 'none';
    document.getElementById('btnConnect').addEventListener('click', startConnect);
    return;
  }

  document.getElementById('connectGate').style.display = 'none';
  document.getElementById('mainContent').style.display = 'block';
  document.getElementById('btnRefresh').style.display = 'flex';

  document.getElementById('btnDisconnect').addEventListener('click', () => {
    if(confirm('Disconnect Google?')) disconnect();
  });
  document.getElementById('btnRefresh').addEventListener('click', async () => {
    const btn = document.getElementById('btnRefresh');
    btn.classList.add('spinning');
    await refreshDashboard();
    btn.classList.remove('spinning');
  });

  const noteInput = document.getElementById('noteInput');
  const statusEl = document.getElementById('saveStatus');
  document.getElementById('btnSave').addEventListener('click', async () => {
    const text = noteInput.value.trim();
    if(!text) return;
    statusEl.textContent = 'Saving…';
    statusEl.className = 'save-status pending';
    try{
      await saveNote(text);
      const pendingLeft = getPendingNotes().length;
      statusEl.textContent = pendingLeft ? `Saved locally — ${pendingLeft} note(s) waiting to sync` : 'Saved and synced';
      statusEl.className = pendingLeft ? 'save-status pending' : 'save-status success';
      noteInput.value = '';
    }catch(err){
      statusEl.textContent = 'Saved locally — will sync when connection is back';
      statusEl.className = 'save-status pending';
      noteInput.value = '';
    }
  });

  // Try flushing anything queued from a previous offline session, then
  // pull the latest dashboard state.
  await flushPendingNotes();
  refreshDashboard();
}

if('serviceWorker' in navigator){
  window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
}

document.addEventListener('DOMContentLoaded', init);
