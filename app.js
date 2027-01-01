// Tryfer Review - the review pad app. Drive "Tryfer Pad/1 TO REVIEW" in, pen notes back to "Tryfer Pad/2 MY NOTES BACK".
import * as pdfjs from './vendor/pdf.min.mjs';
import { CONFIG } from './config.js';
import { smooth, smoothNeat, autoStraight, levelGroup, recognize, straightenHL, neatGroup, plen } from './neat.js';
import { fileShow, folderView, PAPER_RE, HIDE_RE, OLD_DIR_RE } from './filing.js';

pdfjs.GlobalWorkerOptions.workerSrc = './vendor/pdf.worker.min.mjs';
const PDF_OPTS = { standardFontDataUrl: './vendor/standard_fonts/', isEvalSupported: false };

const $ = (id) => document.getElementById(id);
const DPR = () => Math.min(window.devicePixelRatio || 1, 3);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DEV = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);

/* ---------------------------------------------------------------- storage */
const DB = (() => {
  let p;
  const open = () => (p ||= new Promise((res, rej) => {
    const r = indexedDB.open('tryfer-review', 1);
    r.onupgradeneeded = () => { for (const s of ['files', 'ink', 'meta', 'kv', 'outbox']) r.result.createObjectStore(s); };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }));
  const tx = async (store, mode, fn) => {
    const d = await open();
    return new Promise((res, rej) => {
      const t = d.transaction(store, mode); const req = fn(t.objectStore(store));
      t.oncomplete = () => res(req && req.result); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
    });
  };
  return {
    delIf: (s, k, ok) => tx(s, 'readwrite', (o) => { const r = o.get(k); r.onsuccess = () => { if (r.result && ok(r.result)) o.delete(k); }; return null; }),
    get: (s, k) => tx(s, 'readonly', (o) => o.get(k)),
    put: (s, k, v) => tx(s, 'readwrite', (o) => o.put(v, k)),
    del: (s, k) => tx(s, 'readwrite', (o) => o.delete(k)),
    keys: (s) => tx(s, 'readonly', (o) => o.getAllKeys()),
  };
})();
navigator.storage?.persist?.().catch(() => {});

/* ---------------------------------------------------------------- toast */
let toastT;
function toast(msg, ms = 3200) {
  const t = $('toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => (t.hidden = true), ms);
}

/* ---------------------------------------------------------------- Google: a paired refresh token, no hourly sign-in */
// The pad is paired once (pair.py on MSI puts #pair=... on the app address). The app then renews its own Drive and
// Calendar access in the background, so the outbox and the idle calendar keep working without a sign-in prompt.
class NeedSignIn extends Error {}
class NeedCalendar extends Error {}
const DRIVE = 'https://www.googleapis.com/drive/v3';
const CAL = 'https://www.googleapis.com/calendar/v3';
const PAIR = 'tr.pair';
const pairInfo = () => { try { return JSON.parse(localStorage.getItem(PAIR) || 'null'); } catch { return null; } };
function readPairFromHash() {
  const m = /[#&]pair=([^&]+)/.exec(location.hash); if (!m) return;
  history.replaceState(null, '', location.pathname + location.search);
  try {
    const j = JSON.parse(decodeURIComponent(escape(atob(decodeURIComponent(m[1]).replace(/-/g, '+').replace(/_/g, '/')))));
    if (j.rt && j.cid) { localStorage.setItem(PAIR, JSON.stringify(j)); Drive.clear(); DB.del('kv', 'folders'); setTimeout(() => toast('Connected to Google' + (j.who ? ' as ' + j.who : '')), 300); }
  } catch { setTimeout(() => toast('That connect link did not work. Try Connect Google again.'), 300); }
}
const Drive = {
  tok: null, exp: 0, scope: '', renewing: null,
  load() { try { const t = JSON.parse(localStorage.getItem('tr.tok') || 'null'); if (t) { this.tok = t.tok; this.exp = t.exp; this.scope = t.scope || ''; } } catch {} },
  valid() { return this.tok && Date.now() < this.exp - 90000; },
  set(tok, secs, scope) { this.tok = tok; this.exp = Date.now() + secs * 1000; this.scope = scope || ''; localStorage.setItem('tr.tok', JSON.stringify({ tok, exp: this.exp, scope: this.scope })); },
  clear() { this.tok = null; this.exp = 0; this.scope = ''; localStorage.removeItem('tr.tok'); },
  async devToken() {
    if (!DEV || pairInfo()) return false;
    try { const r = await fetch('/__devtoken', { cache: 'no-store' }); if (!r.ok) return false; const j = await r.json(); this.set(j.access_token, j.expires_in || 3000, j.scope); return true; } catch { return false; }
  },
  ensure() {
    if (this.valid()) return Promise.resolve();
    return (this.renewing ||= (async () => {
      try {
        if (await this.devToken()) return;
        const p = pairInfo(); if (!p) throw new NeedSignIn('connect');
        if (!navigator.onLine) throw new Error('Offline');
        const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ client_id: p.cid, client_secret: p.cs || '', refresh_token: p.rt, grant_type: 'refresh_token' }) });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) { if (j.error === 'invalid_grant') throw new NeedSignIn('expired'); throw new Error('Google: ' + (j.error_description || j.error || r.status)); }
        this.set(j.access_token, Number(j.expires_in) || 3500, j.scope);
      } finally { this.renewing = null; }
    })());
  },
  async fetch(url, opts = {}, retry = true) {
    await this.ensure();
    const r = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: 'Bearer ' + this.tok } });
    if (r.status === 401 && retry) { this.clear(); return this.fetch(url, opts, false); }
    if (r.status === 401) throw new NeedSignIn('sign in');
    if (!r.ok) {
      const t = await r.text();
      if (url.startsWith(CAL) && r.status === 403) {
        if (/SERVICE_DISABLED|has not been used|is disabled/i.test(t)) throw new NeedCalendar('off');
        throw new NeedCalendar('scope');
      }
      throw new Error('Google ' + r.status + ': ' + t.slice(0, 160));
    }
    return r;
  },
  async json(path) { return (await this.fetch(DRIVE + path)).json(); },
  q(s) { return encodeURIComponent(s); },
  async folder(name, parent) {
    let qs = `name='${name.replace(/'/g, "\\'")}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
    if (parent) qs += ` and '${parent}' in parents`;
    const r = await this.json('/files?q=' + this.q(qs) + '&fields=files(id,name)&orderBy=createdTime');
    return r.files?.[0]?.id || null;
  },
  async folders() {
    const cached = await DB.get('kv', 'folders');
    if (cached) return cached;
    const root = await this.folder('Tryfer Pad');
    if (!root) throw new Error('The Drive folder "Tryfer Pad" was not found in this Google account.');
    const f = { root, out: await this.folder('1 TO REVIEW', root), back: await this.folder('2 MY NOTES BACK', root) };
    if (!f.out || !f.back) throw new Error('"1 TO REVIEW" or "2 MY NOTES BACK" is missing inside Tryfer Pad.');
    await DB.put('kv', 'folders', f);
    return f;
  },
  async findAll(qs) { // across My Drive and the shared drives
    return (await this.json('/files?q=' + this.q(qs + ' and trashed=false') + '&corpora=allDrives&supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id,name,parents,driveId)&pageSize=200')).files || [];
  },
  async sharedSub(name, parent) { // find or make a folder inside a (shared-drive) folder
    const have = (await this.findAll(`name='${name.replace(/'/g, "\\'")}' and mimeType='application/vnd.google-apps.folder' and '${parent}' in parents`))[0]; if (have) return have.id;
    return (await (await this.fetch(DRIVE + '/files?supportsAllDrives=true&fields=id', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, parents: [parent], mimeType: 'application/vnd.google-apps.folder' }) })).json()).id;
  },
  async move(id, from, to) {
    return this.fetch(DRIVE + '/files/' + id + '?addParents=' + to + '&removeParents=' + from + '&supportsAllDrives=true&fields=id', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  },
  async diaryFolder() { // Tryfer Pad/3 DIARY - his own entries, never shared, never read by EP
    const F = await this.folders(); if (F.diary) return F.diary;
    F.diary = await this.subfolder('3 DIARY', F.root); await DB.put('kv', 'folders', F); return F.diary;
  },
  async subfolder(name, parent) { // find or make one folder inside parent
    const have = await this.folder(name, parent); if (have) return have;
    const r = await (await this.fetch(DRIVE + '/files?fields=id', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, parents: [parent], mimeType: 'application/vnd.google-apps.folder' }) })).json();
    return r.id;
  },
  async children(parent) {
    const out = []; let page = '';
    do {
      const r = await this.json('/files?q=' + this.q(`'${parent}' in parents and trashed=false`) +
        '&fields=nextPageToken,files(id,name,mimeType,size,modifiedTime,createdTime,md5Checksum,appProperties)&pageSize=200&supportsAllDrives=true&includeItemsFromAllDrives=true' + (page ? '&pageToken=' + page : ''));
      out.push(...(r.files || [])); page = r.nextPageToken || '';
    } while (page);
    return out;
  },
  /** every PDF in 1 TO REVIEW/<SHOW>/ (show drawings), loose in 1 TO REVIEW or tagged review=1 (special requests),
   *  and in Tryfer Pad/Old (older revisions, filed by pad_drive.py tidy - never deleted) */
  async listReview() {
    const F = await this.folders();
    if (!F.old) { const o = await this.folder('Old', F.root); if (o) { F.old = o; await DB.put('kv', 'folders', F); } }
    const [top, oldFiles] = await Promise.all([this.children(F.out), F.old ? this.children(F.old) : []]);
    const items = [];
    const add = (f, folderName, old) => {
      if (f.mimeType !== 'application/pdf') return;
      const ap = f.appProperties || {};
      items.push({ id: f.id, name: f.name, size: +f.size || 0, modified: f.modifiedTime, md5: f.md5Checksum || '', ap,
        show: folderName || ap.show || guessShow(f.name), old: !!old, special: !old && (!folderName || ap.review === '1'), ask: ap.ask || '' });
    };
    const dirs = top.filter((f) => f.mimeType === 'application/vnd.google-apps.folder');
    const inDirs = await Promise.all(dirs.map((d) => this.children(d.id)));
    dirs.forEach((d, k) => inDirs[k].forEach((c) => add(c, d.name, false)));
    for (const f of top) if (f.mimeType !== 'application/vnd.google-apps.folder') add(f, '', false);
    for (const f of oldFiles) add(f, f.appProperties?.show || '', true);
    items.sort((a, b) => (b.modified || '').localeCompare(a.modified || ''));
    return items;
  },
  async download(id) { return new Uint8Array(await (await this.fetch(DRIVE + '/files/' + id + '?alt=media&supportsAllDrives=true')).arrayBuffer()); },
  async exportPdf(id) { return new Uint8Array(await (await this.fetch(DRIVE + '/files/' + id + '/export?mimeType=application/pdf')).arrayBuffer()); },
  /** stream a file: onChunk(bytesSoFar, total) is called as the data arrives; returns all the bytes */
  async stream(id, size, onChunk) {
    const r = await this.fetch(DRIVE + '/files/' + id + '?alt=media');
    if (!r.body?.getReader) { const b = new Uint8Array(await r.arrayBuffer()); onChunk?.(b, b.length); return b; }
    let buf = new Uint8Array(size > 0 ? size : 1 << 20), n = 0;
    const rd = r.body.getReader();
    for (;;) {
      const { done, value } = await rd.read(); if (done) break;
      if (n + value.length > buf.length) { const nb = new Uint8Array(Math.max(buf.length * 2, n + value.length)); nb.set(buf.subarray(0, n)); buf = nb; }
      buf.set(value, n); n += value.length; onChunk?.(buf, n);
    }
    return buf.length === n ? buf : buf.slice(0, n);
  },
  async upload(name, bytes, parent, props, mime = 'application/pdf') {
    const init = await this.fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id,name,size', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': mime, 'X-Upload-Content-Length': String(bytes.byteLength) },
      body: JSON.stringify({ name, parents: [parent], mimeType: mime, appProperties: { from: 'tryfer-review', ...(props || {}) } }),
    });
    const loc = init.headers.get('Location');
    if (!loc) throw new Error('Drive did not return an upload address.');
    const r = await fetch(loc, { method: 'PUT', headers: { 'Content-Type': mime }, body: new Blob([bytes], { type: mime }) });
    if (!r.ok) throw new Error('Upload failed ' + r.status);
    const j = await r.json();
    if (+j.size !== bytes.byteLength) throw new Error('Upload size did not match.');
    return j;
  },
  /** handwriting to text: Drive reads a picture of the writing (OCR) into a temporary Doc, we take the text and remove the Doc */
  async ocr(png) {
    const F = await this.folders(), b = 'trocr' + Date.now();
    const meta = JSON.stringify({ name: 'Tryfer Review handwriting (temporary)', mimeType: 'application/vnd.google-apps.document', parents: [F.root] });
    const body = new Blob([`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${b}\r\nContent-Type: image/png\r\n\r\n`, png, `\r\n--${b}--`]);
    const r = await (await this.fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&ocrLanguage=en&fields=id', {
      method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + b }, body })).json();
    try {
      const txt = await (await this.fetch(DRIVE + '/files/' + r.id + '/export?mimeType=text/plain')).text();
      return txt.replace(/^﻿/, '').replace(/^_{3,}\s*/m, '').replace(/\r/g, '').trim();
    } finally { this.fetch(DRIVE + '/files/' + r.id, { method: 'DELETE' }).catch(() => {}); }
  },
  async calendar(days) {
    const t0 = new Date(); t0.setHours(0, 0, 0, 0); const t1 = new Date(t0); t1.setDate(t1.getDate() + days);
    if (DEV && !pairInfo()) { // test server on MSI: a saved copy of the calendar (the dev token has no calendar access)
      const r = await fetch('/__devcal', { cache: 'no-store' }); if (!r.ok) throw new NeedCalendar('scope'); return (await r.json()).events || [];
    }
    const list = await (await this.fetch(CAL + '/users/me/calendarList?minAccessRole=reader&fields=items(id,summary,selected,primary)')).json();
    const cals = (list.items || []).filter((c) => c.primary || c.selected);
    const out = [];
    for (const c of cals) {
      const u = CAL + '/calendars/' + encodeURIComponent(c.id) + '/events?singleEvents=true&orderBy=startTime&maxResults=150&timeMin=' + encodeURIComponent(t0.toISOString()) + '&timeMax=' + encodeURIComponent(t1.toISOString()) + '&fields=items(id,summary,start,end,location,status,extendedProperties/private)';
      const j = await (await this.fetch(u)).json();
      for (const e of j.items || []) if (e.status !== 'cancelled') out.push({ title: e.summary || '(no title)', start: e.start?.dateTime || e.start?.date, end: e.end?.dateTime || e.end?.date, allDay: !e.start?.dateTime, where: e.location || '', cal: c.primary ? '' : c.summary, ...(e.extendedProperties?.private?.tryfer === 'daily' && (e.extendedProperties.private.own === '1' || e.extendedProperties.private.pad === '1') ? { own: e.id } : {}) });
    }
    out.sort((a, b) => (a.start || '').localeCompare(b.start || ''));
    return out;
  },
};
Drive.load();
function connectGoogle() { // pair.py on MSI (through the pad's adb link) runs the Google sign-in and hands the app its key
  location.href = CONFIG.pairUrl + '/start?app=' + encodeURIComponent(location.origin + location.pathname.replace(/index\.html$/, ''));
}

function guessShow(name) {
  const m = /^(.{2,28}?)\s+-\s+/.exec(name);
  return m ? m[1].trim() : 'Other';
}

/* ---------------------------------------------------------------- home */
const H = { items: [], paper: [], old: [], shows: [], tab: ls0('tr.tab', 'shows'), show: ls0('tr.show', ''), openOld: false, showPast: false, epFolders: [], calEvents: [], mirror: new Map(), nf: '', diary: [], diaryRemote: [], dq: '', dsel: ls0('tr.dsel', 'All') };
function ls0(k, d) { try { return localStorage.getItem(k) || d; } catch { return d; } }
const normN = (s) => ' ' + String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() + ' ';
const ymdL = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const dshort = (s) => { const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(s) ? s + 'T00:00:00' : s); return isNaN(d) ? '' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: d.getFullYear() === new Date().getFullYear() ? undefined : '2-digit' }); };
/** the EP show (and its Drive folder) a pad show folder belongs to: its name inside the EP name or folder name, a live show first */
function epFor(name) {
  const n = normN(name); if (!n.trim()) return null;
  const F = H.epFolders || [];
  const exact = F.find((f) => normN(f.name) === n || normN(f.folderName) === n); if (exact) return exact;
  const hits = F.filter((f) => normN(f.name).includes(n) || normN(f.folderName).includes(n));
  const live = hits.filter((f) => f.live), pool = live.length ? live : hits;
  return pool.sort((a, b) => (b.showDate || '').localeCompare(a.showDate || ''))[0] || null;
}
/** one key per show: the EP show name when EP has the show, else the pad folder name */
function keyOf(name) {
  if (!name || name === 'MEETINGS' || /^pad test$/i.test(name)) return name || 'Other';
  const e = epFor(name); return e ? e.name : name;
}
/** a show's day: EP's show date, else the first calendar event that names it */
function calDate(names) {
  for (const e of H.calEvents || []) {
    const t = normN(e.title);
    if (names.some((n) => n && n.trim() && t.includes(normN(n)))) { const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(e.start) ? e.start + 'T00:00:00' : e.start); if (!isNaN(d)) return ymdL(d); }
  }
  return '';
}
/** Drive list -> what he sees: every show (EP's Drive folders + the pad's show folders) in calendar order;
 *  per show the newest revision of each drawing in pack order, older ones under Old */
function withPaper(drive) {
  H.drive = drive;
  const map = new Map();
  const get = (key) => { if (!map.has(key)) map.set(key, { key, pad: '', ep: null, current: [], old: [] }); return map.get(key); };
  for (const f of H.epFolders || []) get(f.name).ep = f;
  const byShow = new Map();
  for (const it of drive) if (!it.paper && !it.special) { const k = keyOf(it.show); if (!byShow.has(k)) byShow.set(k, []); byShow.get(k).push(it); const s = get(k); if (!s.pad) s.pad = it.show; }
  const cur = [], old = [];
  for (const [k, list] of byShow) { const f = fileShow(list), s = get(k); s.current = f.current; s.old = f.old; cur.push(...f.current); old.push(...f.old); }
  for (const p of H.paper) { const s = get(keyOf(p.show)); if (!s.pad && !s.ep) s.pad = p.show; }
  const today = ymdL(new Date());
  const newest = (s) => [...s.current, ...H.paper.filter((p) => keyOf(p.show) === s.key)].reduce((m, x) => (x.modified > m ? x.modified : m), '');
  for (const s of map.values()) {
    s.date = s.ep?.showDate || calDate([s.pad, s.key]); s.end = s.ep?.showEndDate || s.date; s.newest = newest(s);
    // 0 = coming up (by date), 1 = no date but active, 2 = past, 3 = MEETINGS, 4 = Pad Test
    s.when = /^pad test$/i.test(s.key) ? 4 : s.key === 'MEETINGS' ? 3
      : s.date ? (s.end >= today ? 0 : (s.ep?.live || s.newest > new Date(Date.now() - 14 * 864e5).toISOString()) ? 1 : 2)
      : (s.current.length || s.ep?.live || s.newest) ? 1 : 2;
  }
  const shows = [...map.values()].sort((a, b) => a.when - b.when
    || (a.when === 0 ? a.date.localeCompare(b.date) : a.when === 2 ? (b.date || '').localeCompare(a.date || '') : b.newest.localeCompare(a.newest))
    || a.key.localeCompare(b.key));
  H.shows = shows; H.old = old;
  return [...H.paper, ...cur, ...drive.filter((x) => x.special && !x.paper)];
}
const isMeet = (p) => !!p.meet || /^meeting notes/i.test(p.heading || '');
const findItem = (id) => H.items.find((x) => x.id === id) || H.old.find((x) => x.id === id) || H.mirror.get(id) || H.diary.find((x) => x.id === id) || H.diaryRemote.find((x) => x.id === id);
const fmtDate = (iso) => { if (!iso) return ''; const d = new Date(iso);
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) + ' ' + d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }); };
const fmtSize = (b) => (b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB');
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function setStatus(html) { const s = $('status'); if (!html) { s.hidden = true; s.innerHTML = ''; return; } s.hidden = false; s.innerHTML = html; }
function setNet() { const n = $('net'); const on = navigator.onLine; n.textContent = on ? '' : 'Offline'; n.classList.toggle('off', !on); }

/** where a file stands: sent (from this pad or Drive) > notes received (filed by MSI) > fixed (new version or marked fixed) */
function fileState(it, meta) {
  const ap = it.ap || {};
  const sent = meta.sentDone || meta.sentAt || ap.notesIn || ap.fixed || '';
  const got = ap.notesIn || ap.fixed || '';
  const fixed = ap.fixed || '';
  return { sent, got, fixed, fresh: !!ap.prev };
}
async function itemHtml(it, outbox, cachedIds, opts = {}) {
  const meta = (await DB.get('meta', it.id)) || {};
  const S = fileState(it, meta);
  const chips = [];
  if (outbox.has(it.id)) chips.push('<span class="chip wait">Waiting to send</span>');
  if (S.fresh && !it.old) chips.push('<span class="chip sent">New version</span>');
  if (meta.inkCount && !inkSent(meta)) chips.push(`<span class="chip unsent">${meta.inkCount} marks not sent</span>`);
  if (onPad && meta.xp && !((meta.sentDone || '') > meta.xp.at)) chips.push('<span class="chip">In XPPen Notes</span>');
  if (cachedIds.has(it.id)) chips.push('<span class="chip">On this pad</span>');
  if (opts.show) chips.unshift(`<span class="chip show">${esc(it.show)}</span>`);
  const track = (S.sent || S.got || S.fixed) ? `<div class="track">
      <span class="${S.sent ? 'on' : ''}">Sent${S.sent ? ' ' + esc(fmtDate(S.sent)) : ''}</span>
      <span class="${S.got ? 'on' : ''}">Notes received${S.got ? ' ' + esc(fmtDate(S.got)) : ''}</span>
      <span class="${S.fixed ? 'on' : ''}">Fixed${S.fixed ? ' ' + esc(fmtDate(S.fixed)) : ''}</span></div>` : '';
  return `<button class="item ${it.old ? 'old' : ''}" data-id="${esc(it.id)}" type="button">
    <span class="pdf ${meta.inkCount ? 'has-ink' : ''} ${it.paper ? 'paper' : ''}"></span>
    <span class="main"><div class="name">${esc(it.name.replace(/\.pdf$/i, ''))}</div>
    ${it.ask ? `<div class="ask">${esc(it.ask)}</div>` : ''}
    <div class="meta">${esc(fmtDate(it.modified))}${it.size ? ' · ' + esc(fmtSize(it.size)) : ''}</div>
    ${chips.length ? `<div class="chips">${chips.join('')}</div>` : ''}${track}</span></button>`;
}
function setTabs() {
  const special = H.items.filter((x) => x.special).length;
  document.querySelectorAll('#tabs .htab').forEach((b) => b.classList.toggle('on', b.dataset.view === H.tab));
  const rb = $('tab-review-n'); rb.textContent = special || ''; rb.hidden = !special;
}
let listGen = 0;
async function renderList() {
  const gen = ++listGen;
  if (H.tab === 'cal') return Plan.render();
  if (H.tab === 'ep') return EpView.render();
  if (H.tab === 'diary') return Diary.render();
  if (H.tab !== 'shows' && H.tab !== 'review') H.tab = 'shows';
  setTabs();
  const list = $('list');
  const cachedIds = new Set(await DB.keys('files'));
  if (H.items.length || H.old.length) { // the pad keeps the files on his list, what he opened in the last 3 weeks and anything with marks not sent
    const live = new Set([...H.items, ...H.diary, ...H.diaryRemote].map((i) => i.id)), cut = Date.now() - 21 * 864e5;
    for (const k of [...cachedIds]) {
      const id = String(k).replace(/^pack:/, ''); if (live.has(id) || (V.open && V.item?.id === id)) continue;
      const m = (await DB.get('meta', id)) || {};
      if ((m.inkCount && !inkSent(m)) || (m.openedAt || 0) > cut) continue;
      DB.del('files', k).catch(() => {}); cachedIds.delete(k);
    }
  }
  for (const k of [...cachedIds]) if (String(k).startsWith('pack:')) cachedIds.add(String(k).slice(5));
  const outbox = new Set(await DB.keys('outbox'));
  let html = '';
  if (H.tab === 'review') {
    const special = H.items.filter((x) => x.special);
    if (!special.length) { if (gen !== listGen) return; list.innerHTML = `<div class="empty"><b>No special requests.</b><br>Show drawings are in Shows, one folder per show. A file sent to you as a special request shows up here.</div>`; return; }
    html += `<div class="group-head"><h2>Special requests</h2><span class="count">${special.length} ${special.length === 1 ? 'file' : 'files'}</span></div>`;
    for (const it of special) html += await itemHtml(it, outbox, cachedIds, { show: true });
    if (gen === listGen) list.innerHTML = html; return;
  }
  // Shows: every show in calendar order; its drawings sent for review (newest revision only, PM pack first then area by area),
  // a meeting-notes page, one general-notes page, and EP's Drive folder for the show, browsed live (Renaldo 21 Dec 2026: "it should mirror")
  if (!H.shows.length) { list.innerHTML = `<div class="empty"><b>No shows yet.</b><br>Shows come from EP and from Drive &gt; Tryfer Pad &gt; 1 TO REVIEW.</div>`; return; }
  const vis = H.shows.filter((s) => s.when !== 2), past = H.shows.filter((s) => s.when === 2);
  if (!H.shows.some((s) => s.key === H.show)) H.show = (H.shows.find((s) => s.when <= 1) || H.shows[0]).key;
  const S = H.shows.find((s) => s.key === H.show);
  const chip = (s) => `<button class="folder ${s.key === H.show ? 'on' : ''} ${s.when === 2 ? 'past' : ''}" data-show="${esc(s.key)}" type="button"><span class="fico"></span><span class="fname">${esc(s.key)}</span>${s.date ? `<span class="fd">${esc(dshort(s.date))}</span>` : ''}<span class="fn">${s.current.length || ''}</span></button>`;
  html += '<div class="folders">' + vis.map(chip).join('')
    + (past.length ? `<button id="pasttoggle" class="folder pastbtn" type="button"><span class="fname">${H.showPast ? 'Hide past shows' : 'Past shows'}</span><span class="fn">${past.length}</span></button>` : '')
    + (H.showPast ? past.map(chip).join('') : '') + '</div>';
  // his own pages for this show, in two folders (Renaldo 21 Dec 2026: "I need notes and meeting notes in each show")
  const pages = H.paper.filter((x) => keyOf(x.show) === S.key).sort((a, b) => (b.modified || '').localeCompare(a.modified || ''));
  const meetP = pages.filter(isMeet), noteP = pages.filter((p) => !isMeet(p)), mine = [], oldMine = [];
  const keepOld = [], restOld = []; // an old revision with marks not sent yet stays on the list until they are sent
  for (const it of S.old) { const m = (await DB.get('meta', it.id)) || {}; (m.inkCount && !inkSent(m) ? keepOld : restOld).push(it); }
  const when = [S.date && dshort(S.date), S.end && S.end !== S.date ? dshort(S.end) : ''].filter(Boolean).join(' – ');
  html += `<div class="group-head"><h2>${esc(S.key)}</h2><span class="count">${esc(when || (S.ep ? S.ep.status : ''))}</span></div>
    <div class="shownotes"><button class="planbtn" data-note="meet" type="button">Meeting notes</button><button class="planbtn" data-note="gen" type="button">General notes</button></div>`;
  for (const [k, label, list] of [['meet', 'Meeting notes', meetP], ['gen', 'Notes', noteP]]) {
    html += `<button class="mdir nfold ${H.nf === k ? 'on' : ''}" data-nf="${k}" type="button"><span class="fico"></span><span class="fname">${label}</span><span class="fn">${list.length || ''}</span></button>`;
    if (H.nf === k) { if (!list.length) html += `<div class="ep-none">No ${label.toLowerCase()} for this show yet.</div>`; for (const it of list) html += await itemHtml(it, outbox, cachedIds); }
  }
  const sentN = S.current.length + keepOld.length;
  if (sentN || mine.length) {
    html += `<div class="sub-head">Sent for review<span>${sentN} ${sentN === 1 ? 'drawing' : 'drawings'}${mine.length ? ` · ${mine.length} ${mine.length === 1 ? 'note' : 'notes'}` : ''}</span></div>`;
    for (const it of S.current) html += await itemHtml(it, outbox, cachedIds);
    for (const it of keepOld) html += await itemHtml(it, outbox, cachedIds);
    for (const it of mine) html += await itemHtml(it, outbox, cachedIds);
  }
  const olds = [...restOld, ...oldMine];
  if (olds.length) {
    html += `<button id="oldtoggle" class="oldtoggle" type="button">${H.openOld ? 'Hide' : 'Show'} old (${olds.length})</button>`;
    if (H.openOld) for (const it of olds) html += await itemHtml(it, outbox, cachedIds);
  }
  html += S.ep?.folder ? `<div class="sub-head">Show folder<span>Drive, as EP made it</span></div><div id="mirror" class="mirror"><div class="empty">Opening the show folder.</div></div>`
    : `<div class="ep-none">${/^(MEETINGS|pad test)$/i.test(S.key) ? '' : 'EP has no Drive folder for this show.'}</div>`;
  if (gen !== listGen) return;
  list.innerHTML = html;
  if (S.ep?.folder) Mirror.render(S, gen, outbox, cachedIds);
}
/** EP's Drive folder for a show, browsed live from Drive (read only): folders, PDFs, Google Docs/Sheets/Slides and pictures open in the pen view */
const Mirror = (() => {
  const cache = new Map(); let path = [], pathShow = '', more = false, last = null;
  const OPEN = /^(application\/pdf|image\/(jpeg|png)|application\/vnd\.google-apps\.(document|spreadsheet|presentation|drawing))$/;
  const kind = (f) => (f.mimeType === 'application/vnd.google-apps.folder' ? 'dir' : OPEN.test(f.mimeType) ? 'open' : 'other');
  const nat = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  async function list(id) {
    if (cache.has(id) && Date.now() - cache.get(id).at < 5 * 60000) return cache.get(id).files;
    let files;
    try { files = await Drive.children(id); DB.put('kv', 'mirror:' + id, files).catch(() => {}); }
    catch (e) { files = await DB.get('kv', 'mirror:' + id); if (!files) throw e; }
    cache.set(id, { files, at: Date.now() }); return files;
  }
  function asItem(f, S) {
    const g = f.mimeType.startsWith('application/vnd.google-apps.');
    return { id: f.id, name: /\.pdf$/i.test(f.name) ? f.name : f.name + '.pdf', size: +f.size || 0, modified: f.modifiedTime, md5: f.md5Checksum || (g ? f.modifiedTime : ''),
      ap: {}, show: S.key, mirror: true, mime: f.mimeType, where: path.map((p) => p.name).join(' / ') };
  }
  async function render(S, gen, outbox, cachedIds) {
    last = [S, gen, outbox, cachedIds];
    if (pathShow !== S.key) { path = [{ id: S.ep.folder, name: S.ep.folderName || S.key }]; pathShow = S.key; more = false; }
    const here = path[path.length - 1];
    let files;
    try { files = await list(here.id); }
    catch (e) { if (gen === listGen && $('mirror')) $('mirror').innerHTML = `<div class="empty">${esc(e instanceof NeedSignIn ? 'Google is not connected on this pad' : e.message)}</div>`; return; }
    if (gen !== listGen || !$('mirror')) return;
    files = files.filter((f) => !HIDE_RE.test(f.name)); // our own working files and folders stay off his pad
    const allDirs = files.filter((f) => kind(f) === 'dir').sort(nat), dirs = allDirs.filter((d) => !OLD_DIR_RE.test(d.name)), oldDirs = allDirs.filter((d) => OLD_DIR_RE.test(d.name));
    const comp = files.filter((f) => kind(f) === 'other').sort((a, b) => (b.modifiedTime || '').localeCompare(a.modifiedTime || ''));
    const items = files.filter((f) => kind(f) === 'open').map((f) => asItem(f, S)); for (const it of items) H.mirror.set(it.id, it);
    const drawings = /design|drawing/i.test(here.name), paper = drawings ? items.filter((f) => PAPER_RE.test(f.name)) : [];
    const view = folderView(items.filter((f) => !paper.includes(f))), older = [];
    for (const it of view.older) { const m = (await DB.get('meta', it.id)) || {}; (m.inkCount && !inkSent(m) ? view.now : older).push(it); } // marks not sent yet stay in sight
    const dirHtml = (d) => `<button class="mdir" data-dir="${esc(d.id)}" data-n="${esc(d.name)}" type="button"><span class="fico"></span><span class="fname">${esc(d.name)}</span></button>`;
    const ext = (n) => ((/\.([a-z0-9]{1,5})$/i.exec(n) || [])[1] || 'file').toUpperCase();
    let html = `<div class="crumbs">${path.map((p, i) => `<button class="crumb ${i === path.length - 1 ? 'on' : ''}" data-crumb="${i}" type="button">${esc(i ? p.name : 'Show folder')}</button>`).join('<span class="sep">›</span>')}</div>`;
    let fileHtml = ''; for (const it of view.now) fileHtml += await itemHtml(it, outbox, cachedIds);
    const dirsHtml = dirs.map(dirHtml).join('');
    html += path.length === 1 ? dirsHtml + fileHtml : fileHtml + dirsHtml; // inside a folder the newest drawings come first
    const rest = older.length + paper.length + comp.length + oldDirs.length;
    if (rest) html += `<button id="mirrormore" class="oldtoggle" type="button">${more ? 'Hide' : 'Show'} older and other files (${rest})</button>`;
    if (rest && more) {
      if (older.length) html += '<div class="sub-head">Older</div>';
      for (const it of older) html += await itemHtml(it, outbox, cachedIds);
      html += oldDirs.map(dirHtml).join('');
      if (paper.length) html += '<div class="sub-head">Quotes and payments</div>';
      for (const it of paper) html += await itemHtml(it, outbox, cachedIds);
      if (comp.length) html += '<div class="sub-head">Computer files</div>';
      for (const f of comp) html += `<div class="item mother"><span class="pdf" data-ext="${esc(ext(f.name))}"></span><span class="main"><div class="name">${esc(f.name)}</div><div class="meta">Opens on a computer${f.size ? ' · ' + esc(fmtSize(+f.size)) : ''}</div></span></div>`;
    }
    if (!files.length) html += '<div class="empty">This folder is empty.</div>';
    if (gen === listGen && $('mirror')) { $('mirror').innerHTML = html; $('mirror').style.opacity = ''; }
  }
  /** only the show folder is drawn again, so the page stays where he is */
  async function redraw(top) {
    if (!last || last[1] !== listGen || !$('mirror')) return renderList();
    $('mirror').style.opacity = '.5'; await render(...last);
    if (top) $('mirror')?.previousElementSibling?.scrollIntoView({ block: 'start' });
  }
  function into(id, name) { path.push({ id, name }); more = false; redraw(true); }
  function up(i) { path = path.slice(0, i + 1); more = false; redraw(true); }
  function toggle() { more = !more; redraw(false); }
  /** the file's bytes as a PDF: PDFs as they are, Google Docs/Sheets/Slides exported, pictures put on a page */
  async function bytes(it) {
    if (it.mime.startsWith('application/vnd.google-apps.')) return Drive.exportPdf(it.id);
    const raw = await Drive.download(it.id);
    if (!it.mime.startsWith('image/')) return raw;
    const L = await import('./vendor/pdf-lib.esm.min.js'), pdf = await L.PDFDocument.create();
    const img = it.mime === 'image/png' ? await pdf.embedPng(raw) : await pdf.embedJpg(raw);
    const k = Math.min(1, 1600 / Math.max(img.width, img.height)), w = img.width * k, h = img.height * k;
    pdf.addPage([w, h]).drawImage(img, { x: 0, y: 0, width: w, height: h });
    return new Uint8Array(await pdf.save());
  }
  return { render, into, up, toggle, bytes };
})();
function needSignInHtml(e) {
  const why = e?.message === 'expired' ? 'The Google connection for this pad has ended.' : 'This pad is not connected to Google yet.';
  return `${why}<br><button id="signin" class="btn btn-send" type="button">Connect Google</button>`;
}
async function refresh() {
  setNet();
  if (!navigator.onLine) { setStatus('Offline. Files you opened before still open; notes you send wait until the wifi is back.'); return; }
  try {
    $('refresh').disabled = true;
    await Drive.ensure();
    setStatus('');
    H.calEvents = ((await DB.get('kv', 'cal')) || {}).events || [];
    if (EpView.ago() > 5 * 60000) EpView.pull();
    if (H.tab === 'diary') Diary.pull();
    const drive = await Drive.listReview(); H.items = withPaper(drive);
    await DB.put('kv', 'list', { items: drive, at: new Date().toISOString() });
    await renderList();
    flushOutbox(); flushDeletes();
  } catch (e) {
    if (e instanceof NeedSignIn) { setStatus(needSignInHtml(e)); $('signin').onclick = connectGoogle; }
    else setStatus(esc(e.message));
  } finally { $('refresh').disabled = false; }
}

$('list').addEventListener('click', (e) => {
  if (H.tab === 'shows' && e.target.closest('#pasttoggle')) { H.showPast = !H.showPast; renderList(); return; }
  const nf = H.tab === 'shows' && e.target.closest('[data-nf]'); if (nf) { H.nf = H.nf === nf.dataset.nf ? '' : nf.dataset.nf; renderList(); return; }
  const f = H.tab === 'shows' && e.target.closest('.folder[data-show]');
  if (f) { H.show = f.dataset.show; H.openOld = false; H.nf = ''; localStorage.setItem('tr.show', H.show); renderList(); $('list').scrollTop = 0; return; }
  if (H.tab === 'shows') {
    const d = e.target.closest('.mdir'); if (d) { Mirror.into(d.dataset.dir, d.dataset.n); return; }
    if (e.target.closest('#mirrormore')) { Mirror.toggle(); return; }
    const c = e.target.closest('.crumb'); if (c) { Mirror.up(+c.dataset.crumb); return; }
    const n = e.target.closest('[data-note]');
    if (n) {
      if (n.dataset.note === 'meet') return newPaper('Meeting notes ' + new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }), H.show, { pages: 4, meet: true });
      const g = H.paper.find((p) => p.general && keyOf(p.show) === H.show); // one running general-notes page per show
      return g ? openItem(g) : newPaper('General notes', H.show, { general: true, pages: 8 });
    }
  }
  if (e.target.closest('#oldtoggle')) { H.openOld = !H.openOld; renderList(); return; }
  if (H.tab === 'cal' || H.tab === 'ep' || H.tab === 'diary') return;
  const b = e.target.closest('.item'); if (!b) return;
  const it = findItem(b.dataset.id); if (it) openItem(it);
});
$('tabs').addEventListener('click', (e) => {
  const b = e.target.closest('.htab'); if (!b || b.dataset.view === H.tab) return;
  H.tab = b.dataset.view; localStorage.setItem('tr.tab', H.tab); setTabs(); $('list').scrollTop = 0; renderList();
});
$('refresh').onclick = () => refresh();
const WALL = 'https://renaldo.tail7c13ac.ts.net:10001/wall/';
$('wall').onclick = () => {
  window.open(WALL, '_blank', 'noopener');
  const c = new AbortController(); setTimeout(() => c.abort(), 4000);
  fetch(WALL, { mode: 'no-cors', cache: 'no-store', signal: c.signal }).catch(() => toast('The Fleet Wall needs Tailscale, and this device is not on it.', 5000));
};
let installEv = null; // Chrome offers the app for the home screen: one button, gone once it is there
addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEv = e; $('install').hidden = false; });
addEventListener('appinstalled', () => { installEv = null; $('install').hidden = true; toast('Tryfer Review is on the home screen.'); });
$('install').onclick = async () => { if (!installEv) return; installEv.prompt(); await installEv.userChoice.catch(() => {}); installEv = null; $('install').hidden = true; };
$('today').onclick = () => Idle.show();
addEventListener('online', () => { setNet(); flushOutbox(); });
addEventListener('offline', setNet);

/* ---------------------------------------------------------------- pen settings */
const COLORS = {
  black: { css: '#111111', rgb: [0.07, 0.07, 0.07] },
  red: { css: '#D62B2B', rgb: [0.84, 0.17, 0.17] },
  teal: { css: '#2E7D92', rgb: [0.18, 0.49, 0.57] },
  yellow: { css: '#FFE600', rgb: [1, 0.9, 0] },
};
const HL_ALPHA = 0.38;
const PEN_W = [1.2, 2.2, 4];      // css px on screen: fine / medium / bold
const HL_W = [14, 22, 32];
const GUIDE_PX = 52;               // neat-lines spacing on screen (about 8 mm on the pad)
const ls = (k, d) => localStorage.getItem(k) ?? d;

const V = {
  item: null, doc: null, pages: [], z: 1, fitW: 0, contentW: 0, M: 12, GAP: 16,
  tool: 'pen', color: ls('tr.color', 'red'), wi: +ls('tr.wi', '1'), list: ls('tr.list', 'bullet'), neat: ls('tr.neat', '0') === '1', neatLvl: +ls('tr.neatlvl', '2'), // 0 as written, 1 smooth, 2 super neat (default)
  finger: false, // finger-draws lasts for one file only; a saved setting left the drawing unmovable
  ink: { pages: {}, notes: {} }, undo: [], redo: [], cur: 0, open: false, gen: 0, lat: [],
};
const viewState = V;
const scroller = $('scroller'), pagesEl = $('pages'), inkCv = $('ink');
let inkCtx = inkCv.getContext('2d', { desynchronized: true }) || inkCv.getContext('2d');

/* ---------------------------------------------------------------- open / close */
function normInk(ink) { // strokes from v1 were { t: 'red' | 'black' | 'hl' }
  ink ||= { pages: {}, notes: {} }; ink.pages ||= {}; ink.notes ||= {};
  for (const k in ink.pages) for (const st of ink.pages[k]) {
    if (st.t === 'red' || st.t === 'black') { st.c = st.t; st.t = 'pen'; }
    else if (st.t === 'hl' && !st.c) st.c = 'yellow';
  }
  return ink;
}
const inkSent = (m) => !!m.sentInkAt ? !(m.inkAt > m.sentInkAt) : (!!m.sentAt && !(m.inkAt > m.sentAt));
function mergeInk(into, add) { // union of strokes and notes, no duplicates
  into ||= { pages: {}, notes: {} }; into.pages ||= {}; into.notes ||= {};
  for (const k in add.pages || {}) { const have = new Set((into.pages[k] ||= []).map((st) => JSON.stringify(st))); for (const st of add.pages[k]) if (!have.has(JSON.stringify(st))) into.pages[k].push(st); }
  for (const k in add.notes || {}) if (add.notes[k] && !into.notes[k]) into.notes[k] = add.notes[k]; else if (add.notes[k] && into.notes[k] !== add.notes[k] && !into.notes[k].includes(add.notes[k])) into.notes[k] += '\n' + add.notes[k];
  return into;
}
async function loadInk(it) {
  const id = it.id, prev = it.ap?.prev;
  let ink = await DB.get('ink', id);
  try { // the page was closed before the last save finished: take the copy kept on the way out
    const bak = JSON.parse(localStorage.getItem('tr.inkbak') || 'null');
    const savedAt = ((await DB.get('meta', id)) || {}).inkAt || '';
    if (bak && bak.id === id && (bak.at ? bak.at > savedAt : bak.n > countInk(normInk(ink)))) { ink = bak.ink; DB.put('ink', id, ink).catch(() => {}); }
    if (bak && bak.id === id) localStorage.removeItem('tr.inkbak');
  } catch {}
  if (!ink) { // v1 kept ink under "id:md5" - merge all of them so nothing is lost after a resend or an update
    for (const k of await DB.keys('ink')) if (typeof k === 'string' && k.startsWith(id + ':')) { const c = await DB.get('ink', k); if (c) ink = mergeInk(ink, normInk(c)); }
  }
  if (!ink) { // a new version from MSI: bring over marks not sent on ANY older copy of this file (same name, or the one it replaced)
    let best = null, bestAt = '';
    for (const k of await DB.keys('meta')) {
      if (k === id || typeof k !== 'string' || k.includes(':')) continue;
      const m = (await DB.get('meta', k)) || {};
      if (!(k === prev || (m.name && m.name === it.name && m.show === it.show))) continue;
      if (!m.inkCount || inkSent(m)) continue;
      if ((m.inkAt || '') >= bestAt) { best = k; bestAt = m.inkAt || ''; }
    }
    if (best) { const old = await DB.get('ink', best); if (old && countInk(normInk(old))) { ink = JSON.parse(JSON.stringify(old)); setTimeout(() => toast('Your unsent marks from the previous version are on this one.', 5000), 400); } }
  }
  return normInk(ink);
}
const countInk = (ink) => { let n = 0; for (const k in ink.pages) n += ink.pages[k].length; for (const k in ink.notes) if (ink.notes[k]) n++; return n; };

async function openItem(it) {
  history.pushState({ v: 1 }, '');
  $('home').hidden = true; $('viewer').hidden = false; $('fsnap').hidden = true; // the drawing has Snap on its pen rail
  $('doc-name').textContent = it.name.replace(/\.pdf$/i, ''); $('doc-show').textContent = it.diary ? 'Diary - ' + it.show : it.show;
  $('send').textContent = it.diary ? 'Save' : 'Send notes'; $('del').hidden = !canDelete(it);
  $('loading').hidden = false; $('loading-text').textContent = 'Opening';
  pagesEl.innerHTML = ''; V.pages = []; V.item = it; diaryBar(); V.inkReady = false; V.ink = { pages: {}, notes: {} }; V.open = true; V.undo = []; V.redo = []; V.lastInk = null; V.z = 1; neatQ = null; const gen = ++V.gen;
  V.pack = null; V.packN = 0; V.packDone = false; V.head = null; V.bytes = null; V.doc = null; V.md5 = it.md5; V.pdfP = null; V.t0 = performance.now(); V.tFirst = 0; V.xp = null; xpKnow(); xpBar();
  try {
    V.ink = await loadInk(it); V.inkReady = true; xpBar();
    if (gen !== V.gen) return;
    DB.get('meta', it.id).then((m) => DB.put('meta', it.id, { ...(m || {}), openedAt: Date.now() })).catch(() => {});
    if (it.mirror) await findLight(it);
    if (gen !== V.gen) return;
    if (hasPack(it) && await openPack(it, gen)) { // light pictures on screen at once; the full drawing follows quietly (zoom detail, sending)
      V.pdfP = loadPdf(it, gen); V.pdfP.catch((e) => { if (gen === V.gen && !(e instanceof NeedSignIn)) console.warn('full drawing', e); });
      return;
    }
    await loadPdf(it, gen);
    if (gen !== V.gen) return;
    startView(); buildDrawer();
  } catch (e) {
    if (e instanceof NeedSignIn) { closeViewer(); setStatus(needSignInHtml(e)); $('signin').onclick = connectGoogle; return; }
    $('loading-text').textContent = e.message;
  }
}
function startView() {
  buildPages(); layout(); lastW = scroller.clientWidth; V.cur = 0; V.finger = false; setFinger(); localStorage.removeItem('tr.finger'); scroller.scrollTop = 0; scroller.scrollLeft = 0;
  $('loading').hidden = true; schedule();
}
/** the PDF itself: from this pad, or downloaded. With a light pack open it fills in pg.p behind the pictures. */
async function loadPdf(it, gen) {
  let rec = await DB.get('files', it.id);
  const stale = rec && it.md5 && rec.md5 && rec.md5 !== it.md5;
  if (!rec || stale) {
    try {
      if (!navigator.onLine) throw new Error('offline');
      if (!V.pack) $('loading-text').textContent = 'Downloading ' + fmtSize(it.size);
      const bytes = it.mirror ? await Mirror.bytes(it) : await Drive.download(it.id);
      rec = { bytes, md5: it.md5, name: it.name, at: Date.now() };
      await DB.put('files', it.id, rec);
    } catch (e) {
      if (!rec) throw e.message === 'offline' ? new Error('This file is not on this pad yet. Open it once with wifi.') : e;
      toast('Showing the copy on this pad - the newer one could not be downloaded right now.');
    }
  }
  if (gen !== V.gen) return;
  V.bytes = rec.bytes; V.md5 = rec.md5 || it.md5; xpBar();
  if (stale && countInk(V.ink)) setTimeout(() => toast('This file was updated since your marks. Your marks are kept on the same pages.', 5000), 400);
  const doc = await pdfjs.getDocument({ data: rec.bytes.slice(0), ...PDF_OPTS }).promise;
  if (gen !== V.gen) { doc.destroy(); return; }
  V.doc = doc;
  const fromPack = V.pages.length > 0;
  if (fromPack) { window.__trDocMs = Math.round(performance.now() - V.t0); showZoom(V.z); schedule(); } // the sheet on screen gets sharp first, the rest of the pages follow
  let labels = null; try { labels = await doc.getPageLabels(); } catch {}
  for (let i = 1; i <= doc.numPages; i++) {
    const p = await doc.getPage(i); if (gen !== V.gen) return;
    const vp = p.getViewport({ scale: 1 });
    if (fromPack) { const pg = V.pages[i - 1]; if (pg) { pg.p = p; pg.vp = vp; } }
    else V.pages.push({ i: i - 1, p, vp, w: vp.width, h: vp.height, el: null, base: null, baseW: 0, detail: null, label: labels?.[i - 1] || String(i) });
  }
  if (fromPack) { buildOutline(); schedule(); }
}

/** the page from the full drawing, fetched the first time it is needed */
async function ensurePage(pg) {
  if (pg.p) return pg.p;
  const doc = V.doc; if (!doc) return null;
  pg.pq ||= doc.getPage(pg.i + 1);
  try { const p = await pg.pq; if (V.doc !== doc) return null; if (!pg.p) { pg.p = p; pg.vp = p.getViewport({ scale: 1 }); } return p; } catch { pg.pq = null; return null; }
}

/* ---------------------------------------------------------------- light packs: one small file of page pictures (MSI/Surface lightpages.py) */
/** a show-folder file has its light pack in Tryfer Pad/_light under its own id (the file in the show folder is never touched) */
async function findLight(it) {
  if (it.ap?.light) return;
  const m = (await DB.get('meta', it.id)) || {};
  let l = m.light && m.light.md5 === it.md5 ? m.light : null;
  if (!l && navigator.onLine) {
    try {
      const ask = Drive.json('/files?q=' + Drive.q(`name='${it.id}.trp' and trashed=false`) + '&fields=files(id,appProperties)');
      const r = await Promise.race([ask, new Promise((_, no) => setTimeout(() => no(new Error('slow')), 4000))]);
      const f = (r.files || []).find((x) => x.appProperties?.md5 === it.md5); if (f) l = { id: f.id, md5: it.md5 };
      if (l) { const n = (await DB.get('meta', it.id)) || {}; await DB.put('meta', it.id, { ...n, light: l }); }
    } catch (e) { if (e instanceof NeedSignIn) throw e; console.warn('light pack', e); }
  }
  if (l) it.ap = { ...it.ap, light: l.id, lightMd5: l.md5 };
}
const hasPack = (it) => !!(it.ap?.light && it.ap.lightMd5 && it.ap.lightMd5 === it.md5);
function packHead(buf, n) {
  if (n < 12) return null;
  if (String.fromCharCode(...buf.subarray(0, 8)) !== 'TRPAGES1') throw new Error('not a page pack');
  const len = buf[8] | (buf[9] << 8) | (buf[10] << 16) | (buf[11] << 24);
  if (n < 12 + len) return null;
  const j = JSON.parse(new TextDecoder().decode(buf.subarray(12, 12 + len))); j.base = 12 + len;
  return j;
}
const packHas = (o, l) => !!V.pack && V.head && V.head.base + o + l <= V.packN;
function packBlob(o, l) { const b = V.head.base + o; return new Blob([V.pack.subarray(b, b + l)], { type: 'image/webp' }); }
async function openPack(it, gen) {
  const setup = (head) => {
    V.head = head;
    V.pages = head.pages.map((p, k) => ({ i: k, p: null, vp: null, w: p.w, h: p.h, el: null, base: null, baseW: 0, detail: null, label: p.label || String(k + 1), pk: p }));
    startView(); buildDrawer();
  };
  const rec = await DB.get('files', 'pack:' + it.id);
  if (rec && rec.light === it.ap.light) {
    V.pack = rec.bytes; V.packN = rec.bytes.length; V.packDone = true; setup(packHead(rec.bytes, rec.bytes.length)); return true;
  }
  if (!navigator.onLine) return false;
  let head = null;
  try {
    const bytes = await Drive.stream(it.ap.light, 0, (buf, n) => {
      if (gen !== V.gen) return;
      V.pack = buf; V.packN = n;
      if (!head) { head = packHead(buf, n); if (head) setup(head); } else schedule();
    });
    if (gen !== V.gen) return true;
    V.pack = bytes; V.packN = bytes.length; V.packDone = true; schedule();
    DB.put('files', 'pack:' + it.id, { bytes, light: it.ap.light, at: Date.now() }).catch(() => {});
    return true;
  } catch (e) {
    if (head) { V.packDone = true; toast('The page pictures stopped downloading - the full drawing is on its way.'); return true; }
    if (e instanceof NeedSignIn) throw e;
    console.warn('pack', e); return false; // fall back to the PDF
  }
}

let updReady = false;
function applyUpdate() { if (updReady && !V.open && !sending && !Auto.busy()) location.reload(); }
function closeViewer() {
  if (!V.open) return;
  if (sending) { history.pushState({ v: 1 }, ''); toast('Sending - one moment, then Back.'); return; }
  endPinch(); cancelAnimationFrame(inertia); commitNeat();
  V.open = false; V.gen++; $('fsnap').hidden = false;
  const saved = saveInkNow();
  for (const pg of V.pages) { pg.task?.cancel?.(); pg.dtask?.cancel?.(); }
  V.doc?.destroy(); V.doc = null; V.pages = []; V.pack = null; V.head = null; pagesEl.innerHTML = '';
  showDrawer(false); $('notesheet').hidden = true; $('sendsheet').hidden = true; $('snapsheet').hidden = true; $('xpsheet').hidden = true; Snap.off(); hidePops();
  $('viewer').hidden = true; $('home').hidden = false;
  saved.catch(() => {}).finally(() => { if (!V.open) V.inkReady = false; renderList(); Auto.run().finally(applyUpdate); });
}
$('back').onclick = () => { if (!$('drawer').hidden) showDrawer(false); else history.back(); };
addEventListener('popstate', () => { if (V.open) closeViewer(); });

/* ---------------------------------------------------------------- layout */
function buildPages() {
  pagesEl.innerHTML = '';
  for (const pg of V.pages) {
    const el = document.createElement('div'); el.className = 'page';
    el.innerHTML = `<span class="pnum">${esc(pg.label)}</span>`;
    pagesEl.appendChild(el); pg.el = el;
  }
  refreshNoteChips();
}
function layout() {
  const cw = scroller.clientWidth;
  V.fitW = Math.max(200, cw - V.M * 2);
  let y = V.GAP, maxW = 0;
  for (const pg of V.pages) {
    pg.cssW = V.fitW * V.z; pg.cssH = pg.cssW * (pg.h / pg.w); pg.s = pg.cssW / pg.w; // css px per PDF unit
    pg.top = y; y += pg.cssH + V.GAP; maxW = Math.max(maxW, pg.cssW);
  }
  V.contentW = Math.max(cw, maxW + V.M * 2);
  for (const pg of V.pages) {
    pg.left = (V.contentW - pg.cssW) / 2;
    const st = pg.el.style; st.left = pg.left + 'px'; st.top = pg.top + 'px'; st.width = pg.cssW + 'px'; st.height = pg.cssH + 'px';
  }
  V.contentH = y;
  pagesEl.style.width = V.contentW + 'px'; pagesEl.style.height = y + 'px';
  sizeInk(); showZoom(V.z);
}
/** the smallest zoom = the whole sheet on the screen (or the full width when the sheet is wide) */
function minZ(pg = V.pages[V.cur] || V.pages[0]) { return pg ? Math.min(1, Math.max(0.2, (scroller.clientHeight - 2 * V.GAP) / (V.fitW * pg.h / pg.w))) : 1; }
const clampZ = (z) => Math.min(8, Math.max(minZ(), z));
function showZoom(z) { const on = z > 1.02 && V.pages.length > 0, b = $('zoomfit'); b.hidden = !on; b.classList.toggle('wait', !V.doc); if (on) $('zoompct').textContent = Math.round(z * 100) + '%'; }
function sizeInk() {
  const d = DPR(), w = scroller.clientWidth, h = scroller.clientHeight;
  if (inkCv.width !== Math.round(w * d) || inkCv.height !== Math.round(h * d)) { inkCv.width = Math.round(w * d); inkCv.height = Math.round(h * d); }
}
function pageAt(cx, cy) { // content coords -> page (nearest by y)
  let best = V.pages[0], bd = Infinity;
  for (const pg of V.pages) {
    const d = cy < pg.top ? pg.top - cy : cy > pg.top + pg.cssH ? cy - pg.top - pg.cssH : 0;
    if (d < bd) { bd = d; best = pg; } if (d === 0) break;
  }
  return best;
}
function toContent(clientX, clientY) { const r = scroller.getBoundingClientRect(); return { x: clientX - r.left + scroller.scrollLeft, y: clientY - r.top + scroller.scrollTop }; }
function toU(pg, c) { return { x: (c.x - pg.left) / pg.s, y: (c.y - pg.top) / pg.s }; }
const guideLu = (pg) => GUIDE_PX / pg.s;

function zoomTo(z, clientX, clientY) {
  if (!V.pages.length) return;
  endPinch(); z = clampZ(z);
  if (Math.abs(z - V.z) < 1e-4) return;
  commitNeat(); cancelAnimationFrame(inertia);
  const r = scroller.getBoundingClientRect();
  const cx = clientX ?? r.left + r.width / 2, cy = clientY ?? r.top + r.height / 2;
  const c = toContent(cx, cy), pg = pageAt(c.x, c.y), u = toU(pg, c);
  V.z = z; layout();
  scroller.scrollLeft = pg.left + u.x * pg.s - (cx - r.left);
  scroller.scrollTop = pg.top + u.y * pg.s - (cy - r.top);
  drawInk(); schedule(true);
}

/* Two fingers: while they move, the picture on screen is only moved and scaled as one piece (cheap, follows the fingers).
 * The sheets are laid out again once, when the fingers lift, at exactly the same spot. */
const spacer = document.createElement('div'); spacer.className = 'spacer'; spacer.hidden = true; scroller.appendChild(spacer);
function startPinch() {
  const [[idA, a], [idB, b]] = [...touches.entries()];
  commitNeat(); clearTimeout(detailT);
  const r = scroller.getBoundingClientRect(), mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2, c = toContent(mx, my), pg = pageAt(c.x, c.y);
  for (const q of V.pages) q.dtask?.cancel?.();
  spacer.style.left = scroller.scrollWidth - 1 + 'px'; spacer.style.top = scroller.scrollHeight - 1 + 'px'; spacer.hidden = false; // keeps the scroll range while the picture shrinks
  pinch = { idA, idB, d0: Math.max(20, Math.hypot(a.x - b.x, a.y - b.y)), z0: V.z, rl: r.left, rt: r.top, cw: scroller.clientWidth, ch: scroller.clientHeight,
    sl0: scroller.scrollLeft, st0: scroller.scrollTop, pg, u: toU(pg, c), mx, my, k: 1, raf: 0, lo: minZ(pg) / V.z, hi: 8 / V.z };
  pinch.lo = Math.min(1, pinch.lo);
  pagesEl.style.willChange = inkCv.style.willChange = 'transform';
}
function movePinch() {
  const p = pinch, a = touches.get(p.idA), b = touches.get(p.idB); if (!a || !b) return;
  p.k = Math.min(p.hi, Math.max(p.lo, Math.hypot(a.x - b.x, a.y - b.y) / p.d0)); p.mx = (a.x + b.x) / 2; p.my = (a.y + b.y) / 2;
  if (!p.raf) p.raf = requestAnimationFrame(() => { p.raf = 0; if (pinch === p) paintPinch(p); });
}
/** where the sheets will lie when the fingers lift - the moving picture is put on exactly that spot, so nothing jumps */
function pinchTo(p) {
  const { pg, k } = p, w = pg.cssW * k, gaps = V.GAP * (pg.i + 1);
  const maxW = (V.contentW > p.cw + 0.5 ? (V.contentW - V.M * 2) : pg.cssW) * k, cW = Math.max(p.cw, maxW + V.M * 2), left = (cW - w) / 2;
  const top = gaps + (pg.top - gaps) * k, allGaps = V.GAP * (V.pages.length + 1), cH = allGaps + (V.contentH - allGaps) * k;
  const clamp = (v, m) => Math.min(Math.max(0, m), Math.max(0, v));
  return { left, top, sl: clamp(left + p.u.x * pg.s * k - (p.mx - p.rl), cW - p.cw), st: clamp(top + p.u.y * pg.s * k - (p.my - p.rt), cH - p.ch) };
}
function paintPinch(p) {
  const g = pinchTo(p), tx = g.left - g.sl + p.sl0 - p.k * p.pg.left, ty = g.top - g.st + p.st0 - p.k * p.pg.top;
  pagesEl.style.transform = `translate(${tx}px,${ty}px) scale(${p.k})`;
  inkCv.style.transform = `translate(${tx + p.k * p.sl0 - p.sl0}px,${ty + p.k * p.st0 - p.st0}px) scale(${p.k})`;
  showZoom(p.z0 * p.k);
}
function endPinch() {
  const p = pinch; if (!p) return; pinch = null; cancelAnimationFrame(p.raf);
  const g = pinchTo(p);
  pagesEl.style.transform = inkCv.style.transform = pagesEl.style.willChange = inkCv.style.willChange = ''; spacer.hidden = true;
  if (Math.abs(p.k - 1) > 1e-4) { V.z = p.z0 * p.k; layout(); }
  scroller.scrollLeft = g.sl; scroller.scrollTop = g.st;
  drawInk(); schedule(true);
}
/** one whole sheet on the screen */
function wholeSheet(i) {
  const pg = V.pages[i]; if (!pg) return;
  endPinch(); cancelAnimationFrame(inertia); commitNeat();
  const z = V.z > 1.02 ? minZ(pg) : V.z; if (z !== V.z) { V.z = z; layout(); }
  V.jumpTo = i; clearTimeout(V.jumpT); V.jumpT = setTimeout(() => { V.jumpTo = null; }, 600);
  scroller.scrollTop = pg.top - Math.max(V.GAP / 2, z < 1 ? (scroller.clientHeight - pg.cssH) / 2 : 0); scroller.scrollLeft = Math.max(0, pg.left - V.M);
  drawInk(); schedule(true);
}

/* ---------------------------------------------------------------- rendering */
let rafId = 0, detailT = 0;
function schedule(zoomed) {
  if (!rafId) rafId = requestAnimationFrame(() => { rafId = 0; frame(); });
  clearTimeout(detailT); detailT = setTimeout(renderDetails, zoomed ? 220 : 120);
}
function visiblePages(margin = 0) {
  const t = scroller.scrollTop - margin, b = scroller.scrollTop + scroller.clientHeight + margin;
  return V.pages.filter((pg) => pg.top + pg.cssH > t && pg.top < b);
}
function frame() {
  if (!V.open) return;
  drawInk();
  const vis = visiblePages();
  const probe = scroller.scrollTop + scroller.clientHeight / 3; // the page he is reading = the one under the upper third
  const atEnd = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2;
  const cur = (V.jumpTo != null && V.pages[V.jumpTo]) || (atEnd && vis.length ? vis[vis.length - 1] : null) || vis.find((pg) => pg.top <= probe && pg.top + pg.cssH + V.GAP >= probe) || vis[0];
  if (cur && cur.i !== V.cur) { V.cur = cur.i; markThumb(); }
  $('page-ind').textContent = (V.cur + 1) + ' / ' + V.pages.length;
  queueBase();
}
let baseBusy = false;
async function queueBase() {
  if (baseBusy) return; baseBusy = true;
  try {
    const gen = V.gen;
    for (;;) {
      if (gen !== V.gen) return;
      const near = visiblePages(scroller.clientHeight * 1.5 * Math.max(1, V.z)); // zoomed in: the sheets he zooms back out to stay ready
      // pictures first (cheap, decoded off the main thread), nearest page first; pdf.js only for pages with no picture
      const vis = visiblePages(), order = [...vis, ...near.filter((p) => !vis.includes(p))];
      // 1) a tiny thumbnail on every page in view (2 ms), 2) the sharp picture, 3) pdf.js only where there is no picture
      let want = null, thumbOnly = false;
      if (V.head) {
        want = vis.find((pg) => !pg.base && !pg.thumb && packHas(pg.pk.to, pg.pk.tl)); thumbOnly = !!want;
        want ||= order.find((pg) => !pg.base && packHas(pg.pk.o, pg.pk.l));
        want ||= order.find((pg) => !pg.base && !pg.thumb && packHas(pg.pk.to, pg.pk.tl)); if (want && !thumbOnly && !packHas(want.pk.o, want.pk.l)) thumbOnly = true;
        if (want) { await showPicture(want, thumbOnly); continue; }
        want = order.find((pg) => !pg.base && V.packDone && (pg.p || (V.doc && !pg.noP)));
        if (want && !(await ensurePage(want))) { want.noP = true; continue; }
      } else want = order.find((pg) => pg.p && (!pg.base || pg.baseW < V.fitW * DPR() * 0.95 && pg.baseW < maxBaseW(pg)));
      if (!want) break;
      if (penBusy() && !vis.includes(want)) { setTimeout(() => schedule(), 600); break; } // pages out of view can wait
      await renderBase(want);
    }
    // free far pages (keep memory low on the pad)
    const sharp = new Set(visiblePages(scroller.clientHeight * 0.5).map((p) => p.i));
    for (const pg of V.pages) if (pg.detail && !sharp.has(pg.i)) dropDetail(pg);
    const keep = new Set(visiblePages(scroller.clientHeight * 4 * Math.max(1, V.z)).map((p) => p.i));
    for (const pg of V.pages) if (!keep.has(pg.i)) { if (pg.base) { pg.base.width = 0; pg.base.remove(); pg.base = null; pg.baseW = 0; } if (pg.thumb) { pg.thumb.remove(); pg.thumb = null; } }
  } finally { baseBusy = false; }
}
/** a page picture from the light pack; the small thumbnail stands in while the full one is still downloading */
async function showPicture(pg, thumbOnly) {
  const full = !thumbOnly && packHas(pg.pk.o, pg.pk.l);
  const url = URL.createObjectURL(full ? packBlob(pg.pk.o, pg.pk.l) : packBlob(pg.pk.to, pg.pk.tl));
  const img = new Image(); img.className = 'base'; img.decoding = 'async'; img.draggable = false; img.src = url;
  try { await img.decode(); } catch { URL.revokeObjectURL(url); if (full) pg.base = document.createElement('i'); else pg.thumb = document.createElement('i'); return; }
  URL.revokeObjectURL(url);
  if (!V.open || !pg.el) return;
  if (full) {
    pg.el.insertBefore(img, pg.el.firstChild); pg.base = img; pg.baseW = img.naturalWidth;
    if (pg.thumb) { pg.thumb.remove(); pg.thumb = null; }
    if (!V.tFirst) { V.tFirst = performance.now(); window.__trOpenMs = Math.round(V.tFirst - V.t0); }
  } else { pg.el.insertBefore(img, pg.el.firstChild); pg.thumb = img; }
}
function maxBaseW(pg) { const maxPx = 7e6; return Math.floor(Math.sqrt(maxPx * pg.w / pg.h)); }
async function renderBase(pg) {
  const W = Math.min(Math.round(V.fitW * DPR()), maxBaseW(pg));
  const scale = W / pg.w;
  const vp = pg.p.getViewport({ scale });
  const cv = document.createElement('canvas'); cv.className = 'base';
  cv.width = Math.round(vp.width); cv.height = Math.round(vp.height);
  const ctx = cv.getContext('2d', { alpha: false }); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height);
  try {
    pg.task = penFirst(pg.p.render({ canvasContext: ctx, viewport: vp })); await pg.task.promise;
  } catch (e) { if (e?.name === 'RenderingCancelledException') return; throw e; } finally { pg.task = null; }
  if (pg.base) { pg.base.width = 0; pg.base.remove(); }
  pg.el.insertBefore(cv, pg.el.firstChild); pg.base = cv; pg.baseW = W;
}
function dropDetail(pg) { pg.detail.width = 0; pg.detail.remove(); pg.detail = null; pg.sharp = null; }
/** the part of a sheet that is on the screen, as fractions of the sheet */
function viewBox(pg, mx = 0, my = 0) {
  const l = scroller.scrollLeft - pg.left, t = scroller.scrollTop - pg.top, f = (v) => Math.min(1, Math.max(0, v));
  return { x0: f((l - mx) / pg.cssW), y0: f((t - my) / pg.cssH), x1: f((l + scroller.clientWidth + mx) / pg.cssW), y1: f((t + scroller.clientHeight + my) / pg.cssH) };
}
const coversView = (b, pg) => { const v = viewBox(pg), e = 0.002; return !!b && Math.abs(b.z / V.z - 1) < 0.02 && b.x0 <= v.x0 + e && b.y0 <= v.y0 + e && b.x1 >= v.x1 - e && b.y1 >= v.y1 - e; };
let dRun = null, dAgain = false;
/** the sharp picture over the part he is looking at, one job at a time. The old one stays (it moves with the sheet) until the new one is ready. */
async function renderDetails() {
  if (!V.open || pinch) return;
  if (penBusy()) { clearTimeout(detailT); detailT = setTimeout(renderDetails, 300); return; }
  if (dRun) { dAgain = true; if (dRun.pg && !coversView(dRun.box, dRun.pg)) dRun.pg.dtask?.cancel(); return; }
  const run = dRun = {}, gen = V.gen;
  try {
    do {
      dAgain = false;
      for (const pg of visiblePages()) {
        if (gen !== V.gen || pinch) return;
        if (pg.top + pg.cssH <= scroller.scrollTop || pg.top >= scroller.scrollTop + scroller.clientHeight) continue; // scrolled away meanwhile
        if (!pg.base) continue;
        if (pg.cssW * DPR() <= pg.baseW * 1.15) { if (pg.detail) dropDetail(pg); continue; }
        if (coversView(pg.sharp, pg)) continue;
        if (!(await ensurePage(pg))) continue;
        if (gen !== V.gen || pinch) return;
        await drawDetail(run, pg, gen); run.pg = null;
      }
    } while (dAgain && gen === V.gen && !pinch);
  } finally { dRun = null; if (dAgain && V.open && !pinch) schedule(); }
}
async function drawDetail(run, pg, gen) {
  let m = 0.25, dd = DPR(), b, w, h; // a bit more than the screen, so a small move stays sharp
  for (;;) {
    b = viewBox(pg, scroller.clientWidth * m, scroller.clientHeight * m); w = (b.x1 - b.x0) * pg.cssW; h = (b.y1 - b.y0) * pg.cssH;
    if (w * h * dd * dd <= 7e6) break;
    if (m > 0) m = m > 0.13 ? 0.12 : 0; else dd *= 0.9;
  }
  if (w < 1 || h < 1) return;
  b.z = V.z; run.pg = pg; run.box = b;
  const cv = document.createElement('canvas'); cv.width = Math.ceil(w * dd); cv.height = Math.ceil(h * dd);
  const ctx = cv.getContext('2d', { alpha: false }); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height);
  const x = b.x0 * pg.cssW * dd, y = b.y0 * pg.cssH * dd;
  try {
    pg.dtask = penFirst(pg.p.render({ canvasContext: ctx, viewport: pg.p.getViewport({ scale: pg.s * dd }), transform: [1, 0, 0, 1, -x, -y] }));
    await pg.dtask.promise;
  } catch (e) { cv.width = 0; if (e?.name !== 'RenderingCancelledException') console.warn(e); return; } finally { pg.dtask = null; }
  if (gen !== V.gen || !pg.el || !pg.base) { cv.width = 0; return; }
  Object.assign(cv.style, { left: b.x0 * 100 + '%', top: b.y0 * 100 + '%', width: (b.x1 - b.x0) * 100 + '%', height: (b.y1 - b.y0) * 100 + '%' });
  const old = pg.detail; pg.el.insertBefore(cv, pg.base.nextSibling); pg.detail = cv; pg.sharp = b;
  if (old) { old.width = 0; old.remove(); }
}
scroller.addEventListener('scroll', () => schedule(), { passive: true });
let lastW = 0;
new ResizeObserver(() => {
  if (!V.open || !V.pages.length) return;
  const w = scroller.clientWidth;
  if (w === lastW) { sizeInk(); schedule(); return; }
  lastW = w;
  endPinch(); commitNeat();
  const c = toContent(scroller.getBoundingClientRect().left, scroller.getBoundingClientRect().top);
  const pg = pageAt(c.x, c.y), u = toU(pg, c);
  layout();
  scroller.scrollTop = pg.top + u.y * pg.s; scroller.scrollLeft = Math.max(0, pg.left + u.x * pg.s);
  schedule(true);
}).observe(scroller);

/* ---------------------------------------------------------------- ink drawing */
function strokesOf(i) { return (V.ink.pages[i] ||= []); }
const wf = (p) => 0.55 + 0.9 * (p ?? 0.5); // pressure -> width factor
function boxRect(st) { const a = st.p[0], c = st.p[2]; return { x0: Math.min(a[0], c[0]), y0: Math.min(a[1], c[1]), x1: Math.max(a[0], c[0]), y1: Math.max(a[1], c[1]) }; }
function tickPts(st) { const b = boxRect(st), w = b.x1 - b.x0, h = b.y1 - b.y0; return [[b.x0 + 0.2 * w, b.y0 + 0.52 * h], [b.x0 + 0.42 * w, b.y0 + 0.76 * h], [b.x0 + 0.86 * w, b.y0 + 0.18 * h]]; }
function drawSegs(ctx, st, from) {
  const pts = st.p;
  for (let k = Math.max(1, from); k < pts.length; k++) {
    ctx.lineWidth = st.w * wf((pts[k - 1][2] + pts[k][2]) / 2);
    ctx.beginPath(); ctx.moveTo(pts[k - 1][0], pts[k - 1][1]); ctx.lineTo(pts[k][0], pts[k][1]); ctx.stroke();
  }
}
function poly(ctx, pts) { ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]); for (let k = 1; k < pts.length; k++) ctx.lineTo(pts[k][0], pts[k][1]); if (pts.length === 1) ctx.lineTo(pts[0][0] + 0.01, pts[0][1]); ctx.stroke(); }
function drawStroke(ctx, st) {
  const C = COLORS[st.c] || COLORS.red, pts = st.p; if (!pts.length) return;
  ctx.strokeStyle = C.css; ctx.fillStyle = C.css; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  if (st.t === 'hl' || st.t === 'box' || st.shape) {
    ctx.globalAlpha = st.t === 'hl' ? HL_ALPHA : 1; ctx.lineWidth = st.w; poly(ctx, pts); ctx.globalAlpha = 1;
    if (st.t === 'box' && st.done) { ctx.lineWidth = st.w * 1.5; poly(ctx, tickPts(st)); }
    return;
  }
  if (pts.length === 1) { ctx.beginPath(); ctx.arc(pts[0][0], pts[0][1], st.w * wf(pts[0][2]) / 2, 0, 7); ctx.fill(); return; }
  drawSegs(ctx, st, 1);
}
function pageXform(ctx, pg) { const d = DPR(); ctx.setTransform(d, 0, 0, d, (pg.left - scroller.scrollLeft) * d, (pg.top - scroller.scrollTop) * d); }
function drawGuides(ctx, pg) {
  const Lu = guideLu(pg), y0 = Math.max(0, (scroller.scrollTop - pg.top) / pg.s), y1 = Math.min(pg.h, (scroller.scrollTop + scroller.clientHeight - pg.top) / pg.s);
  ctx.strokeStyle = 'rgba(46,125,146,.42)'; ctx.lineWidth = 1 / pg.s; ctx.beginPath();
  for (let y = Math.ceil(y0 / Lu) * Lu; y <= y1; y += Lu) { ctx.moveTo(0, y); ctx.lineTo(pg.w, y); }
  ctx.stroke();
}
function drawInk() {
  sizeInk();
  const ctx = inkCtx; ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, inkCv.width, inkCv.height);
  for (const pg of visiblePages()) {
    const list = V.ink.pages[pg.i]; const live = drawState?.pg === pg ? drawState.st : null;
    if (!list?.length && !live && !V.neat && eraseState?.pg !== pg) continue;
    ctx.save(); pageXform(ctx, pg);
    ctx.beginPath(); ctx.rect(0, 0, pg.cssW, pg.cssH); ctx.clip();
    ctx.scale(pg.s, pg.s);
    if (V.neat) drawGuides(ctx, pg);
    for (const st of list || []) drawStroke(ctx, st);
    if (live) { drawStroke(ctx, live); drawState.drawn = live.p.length; }
    if (eraseState?.pg === pg) { ctx.strokeStyle = '#4A7A8C'; ctx.lineWidth = 1.5 / pg.s; ctx.beginPath(); ctx.arc(eraseState.u.x, eraseState.u.y, eraseState.r, 0, 7); ctx.stroke(); }
    ctx.restore();
  }
}
/** the pen's live stroke: only the new pieces are painted, so a long session of marks does not slow the pen down */
function drawLive() {
  const ds = drawState; if (!ds) return;
  if (ds.full || ds.st.t !== 'pen' || ds.st.shape) { ds.full = false; drawInk(); return; }
  const ctx = inkCtx, pg = ds.pg, C = COLORS[ds.st.c] || COLORS.red;
  ctx.save(); pageXform(ctx, pg); ctx.beginPath(); ctx.rect(0, 0, pg.cssW, pg.cssH); ctx.clip(); ctx.scale(pg.s, pg.s);
  ctx.strokeStyle = C.css; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  drawSegs(ctx, ds.st, ds.drawn || 1); ds.drawn = ds.st.p.length;
  ctx.restore();
}

/* ---------------------------------------------------------------- input: pen draws, finger pans, two fingers zoom */
let drawState = null, eraseState = null, lastPenAt = 0, penDown = false;
const touches = new Map();
let pinch = null, pan = null, inertia = 0, lastTap = null;

const capture = (e) => { try { inkCv.setPointerCapture(e.pointerId); } catch {} };
// a thumb is 9-14 mm wide here (50-80 px): 45 px threw it away and a pinch became one finger. The second finger of a pinch may be wider still.
const isPalm = (e) => Math.max(e.width, e.height) > (touches.size === 1 ? 110 : 80);
let hoverX = 0, hoverY = 0, lastHover = 0; // the pen floating over the glass = he is writing, a hand next to it is not a finger
const penRecently = (e) => penDown || Date.now() - lastPenAt < 700 || (Date.now() - lastHover < 400 && !(e && farFromPen(e)));
/** the pen only floats and this finger is well above it or well to the left: not the writing hand */
const farFromPen = (e) => e.clientY < hoverY - 150 || e.clientX < hoverX - 250;
/** pen down or just lifted: nothing heavy may run, the pen comes first */
const penBusy = () => penDown || Date.now() - lastPenAt < 900;
/** a pdf.js drawing job stops between its small steps while the pen is busy */
const penFirst = (task) => { task.onContinue = (go) => { const wait = () => (penBusy() ? setTimeout(wait, 120) : go()); wait(); }; return task; };
const fingerDraws = () => V.finger && Date.now() - lastPenAt > 8000;

inkCv.addEventListener('pointerdown', (e) => {
  if (!V.open || !V.pages.length) return;
  cancelAnimationFrame(inertia); hidePops();
  if (e.pointerType === 'pen' && penOff()) { capture(e); pan = { id: e.pointerId, x: e.clientX, y: e.clientY, sl: scroller.scrollLeft, st: scroller.scrollTop, hist: [] }; return; } // the pen moves the sheet, writing happens in XPPen Notes
  if (e.pointerType === 'pen') {
    penDown = true; lastPenAt = Date.now();
    endPinch(); touches.clear(); pan = null; // a pen landing cancels any finger pan or pinch (palm already on the glass)
    if (drawState) { if (drawState.pen) { clearTimeout(drawState.holdT); drawState = null; } else endDraw(); }
    if (eraseState) endErase();
    capture(e);
    if (e.buttons & 32 || V.tool === 'eraser') startErase(e); else startDraw(e);
    return;
  }
  if (e.pointerType === 'mouse') {
    capture(e);
    if (e.button === 0 && V.tool !== 'eraser' && !e.ctrlKey) startDraw(e);
    else if (e.button === 0 && V.tool === 'eraser') startErase(e);
    else pan = { id: e.pointerId, x: e.clientX, y: e.clientY, sl: scroller.scrollLeft, st: scroller.scrollTop, hist: [] };
    return;
  }
  // touch
  if (penRecently(e) || isPalm(e)) return;
  capture(e);
  touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (touches.size === 1) {
    if (fingerDraws()) { V.tool === 'eraser' ? startErase(e) : startDraw(e); return; }
    pan = { id: e.pointerId, x: e.clientX, y: e.clientY, sl: scroller.scrollLeft, st: scroller.scrollTop, hist: [[e.timeStamp, e.clientX, e.clientY]], x0: e.clientX, y0: e.clientY, t0: e.timeStamp };
  } else if (touches.size === 2) {
    if (drawState && !drawState.pen) { clearTimeout(drawState.holdT); drawState = null; schedule(); } // second finger = zoom, not ink
    if (eraseState && !eraseState.pen) endErase(); // keep what was erased undoable
    pan = null; startPinch();
  }
});
inkCv.addEventListener('pointermove', (e) => {
  if (e.pointerType === 'pen') { lastHover = Date.now(); hoverX = e.clientX; hoverY = e.clientY; }
  if (drawState && drawState.id === e.pointerId) { addPoints(e); return; }
  if (eraseState && eraseState.id === e.pointerId) { moveErase(e); return; }
  if (e.pointerType === 'touch' && touches.has(e.pointerId)) {
    touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch) { if (e.pointerId === pinch.idA || e.pointerId === pinch.idB) movePinch(); return; }
  }
  if (pan && pan.id === e.pointerId) {
    scroller.scrollLeft = pan.sl - (e.clientX - pan.x); scroller.scrollTop = pan.st - (e.clientY - pan.y);
    pan.hist.push([e.timeStamp, e.clientX, e.clientY]); while (pan.hist.length > 2 && e.timeStamp - pan.hist[0][0] > 100) pan.hist.shift();
  }
});
function endPointer(e) {
  if (e.pointerType === 'pen') { penDown = false; lastPenAt = Date.now(); }
  if (drawState && drawState.id === e.pointerId) { if (e.type === 'pointercancel' && !drawState.pen) { clearTimeout(drawState.holdT); drawState = null; schedule(); } else endDraw(e.timeStamp); }
  if (eraseState && eraseState.id === e.pointerId) endErase();
  if (e.pointerType === 'touch') {
    touches.delete(e.pointerId);
    if (pinch && (e.pointerId === pinch.idA || e.pointerId === pinch.idB)) { endPinch(); if (touches.size >= 2) startPinch(); }
    if (pan && pan.id === e.pointerId) {
      const moved = Math.hypot(e.clientX - pan.x0, e.clientY - pan.y0);
      if (e.type === 'pointercancel') { /* the system took the finger: stay where we are */ } else if (moved < 10 && e.timeStamp - pan.t0 < 300) handleTap(e); else if (!pan.after) fling(pan, e.timeStamp);
      pan = null;
    } else if (touches.size === 1 && !pinch) {
      const [id, p] = [...touches.entries()][0];
      pan = { id, x: p.x, y: p.y, sl: scroller.scrollLeft, st: scroller.scrollTop, hist: [], x0: -999, y0: -999, t0: 0, after: true }; // the finger left over after a zoom may move the sheet, but never throws it
    }
  } else if (pan && pan.id === e.pointerId) pan = null;
}
inkCv.addEventListener('pointerup', endPointer);
inkCv.addEventListener('pointercancel', endPointer);
inkCv.addEventListener('contextmenu', (e) => e.preventDefault());

function fling(p, up) {
  const h = p.hist; if (h.length < 2) return;
  const [t0, x0, y0] = h[0], [t1, x1, y1] = h[h.length - 1], dt = t1 - t0; if (dt < 8 || up - t1 > 60) return; // the finger stood still before it lifted
  const lim = (v) => Math.max(-6, Math.min(6, v)); let vx = lim((x1 - x0) / dt), vy = lim((y1 - y0) / dt); // px per ms
  if (Math.abs(vy) > 2 * Math.abs(vx)) vx = 0; else if (Math.abs(vx) > 2 * Math.abs(vy)) vy = 0;
  if (Math.hypot(vx, vy) < 0.15) return;
  let x = scroller.scrollLeft, y = scroller.scrollTop, last = performance.now();
  const step = (now) => {
    const d = Math.min(50, Math.max(0, now - last)); last = now;
    x -= vx * d; y -= vy * d; const f = Math.exp(-d / 400); vx *= f; vy *= f;
    x = Math.max(0, Math.min(scroller.scrollWidth - scroller.clientWidth, x)); y = Math.max(0, Math.min(scroller.scrollHeight - scroller.clientHeight, y));
    scroller.scrollLeft = x; scroller.scrollTop = y;
    if (Math.hypot(vx, vy) > 0.03) inertia = requestAnimationFrame(step);
  };
  inertia = requestAnimationFrame(step);
}
function handleTap(e) { // double tap with a finger: zoom in on the spot / back to fit
  const now = e.timeStamp;
  if (lastTap && now - lastTap.t < 320 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 40) {
    lastTap = null; if (V.z > 1.2) wholeSheet(pageAt(0, toContent(e.clientX, e.clientY).y).i); else zoomTo(2.5, e.clientX, e.clientY);
  } else lastTap = { t: now, x: e.clientX, y: e.clientY };
}
inkCv.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (e.ctrlKey) zoomTo(V.z * Math.exp(-e.deltaY * 0.0025), e.clientX, e.clientY);
  else { scroller.scrollLeft += e.shiftKey ? e.deltaY : e.deltaX; scroller.scrollTop += e.shiftKey ? 0 : e.deltaY; }
}, { passive: false });

function evPoints(e) { const list = e.getCoalescedEvents ? e.getCoalescedEvents() : []; return list.length ? list : [e]; }
function pressure(ev) { return ev.pointerType === 'pen' ? (ev.pressure || 0.5) : 0.5; }
const r2 = (n) => Math.round(n * 100) / 100;

function startDraw(e) {
  const c = toContent(e.clientX, e.clientY), pg = pageAt(c.x, c.y), u = toU(pg, c);
  if (u.x < 0 || u.y < 0 || u.x > pg.w || u.y > pg.h) return;
  if (neatQ && (neatQ.pi !== pg.i)) commitNeat();
  clearTimeout(neatQ?.timer);
  const hl = V.tool === 'hl';
  drawState = { id: e.pointerId, pen: e.pointerType === 'pen', pg, t0: e.timeStamp, drawn: 1, anchor: [e.clientX, e.clientY],
    st: { t: hl ? 'hl' : 'pen', c: hl ? 'yellow' : V.color, w: (hl ? HL_W[V.wi] : PEN_W[V.wi]) / pg.s, p: [[r2(u.x), r2(u.y), r2(pressure(e))]] } };
  armHold();
  schedule();
}
function armHold() { const ds = drawState; clearTimeout(ds.holdT); if (!ds.snapped && ds.st.t === 'pen') ds.holdT = setTimeout(holdSnap, 480); }
function holdSnap() { // the pen rests at the end of a stroke: tidy it into a line, arrow, box or circle
  const ds = drawState; if (!ds || ds.snapped) return;
  if (V.neat && plen(ds.st.p) * ds.pg.s < 90) return; // a held letter in neat mode stays a letter
  const r = recognize(ds.st.p, ds.pg.s); if (!r) return;
  ds.raw = ds.st.p; ds.snapAt = ds.anchor; ds.st.p = r.p; ds.st.shape = r.kind; ds.snapped = true; ds.full = true;
  if (!rafId) rafId = requestAnimationFrame(() => { rafId = 0; drawLive(); });
  toast({ line: 'Straight line', arrow: 'Arrow', box: 'Box', circle: 'Circle', oval: 'Oval' }[r.kind], 900);
}
function addPoints(e) {
  const ds = drawState, { pg, st } = ds;
  if (ds.snapped) { // the pen moved on after the pause: it was not the end of the stroke - carry on as drawn
    if (Math.hypot(e.clientX - ds.snapAt[0], e.clientY - ds.snapAt[1]) < 10) return;
    st.p = ds.raw; delete st.shape; ds.snapped = false; ds.full = true; ds.drawn = 1;
  }
  for (const ev of evPoints(e)) {
    const u = toU(pg, toContent(ev.clientX, ev.clientY));
    const last = st.p[st.p.length - 1];
    if (Math.hypot(u.x - last[0], u.y - last[1]) * pg.s < 0.8) continue;
    st.p.push([r2(u.x), r2(u.y), r2(pressure(ev))]);
  }
  if (Math.hypot(e.clientX - ds.anchor[0], e.clientY - ds.anchor[1]) > 3) { ds.anchor = [e.clientX, e.clientY]; armHold(); }
  const ts = e.timeStamp;
  if (!rafId) rafId = requestAnimationFrame(() => { rafId = 0; drawLive(); const l = performance.now() - ts; if (l >= 0 && l < 500) { V.lat.push(l); if (V.lat.length > 400) V.lat.shift(); } });
}
window.__trLagReset = () => { V.lat.length = 0; };
window.__trState = () => ({ open: V.open, z: +V.z.toFixed(3), cur: V.cur, pages: V.pages.length, strokes: V.ink ? Object.values(V.ink.pages || {}).reduce((n, a) => n + (a?.length || 0), 0) : 0, notes: V.ink ? Object.keys(V.ink.notes || {}).length : 0, tool: V.tool, sl: scroller.scrollLeft, st: scroller.scrollTop, pack: !!V.head, packDone: !!V.packDone, packMB: +(V.packN / 1e6).toFixed(1), sizeOk: V.pages.every((p) => !p.vp || (Math.abs(p.vp.width - p.w) < 0.6 && Math.abs(p.vp.height - p.h) < 0.6)), pdf: !!V.doc, pdfPages: V.pages.filter((p) => p.p).length, openMs: window.__trOpenMs || 0, docMs: window.__trDocMs || 0, full: !!V.bytes, sharp: visiblePages().filter((p) => p.base && p.cssW * DPR() > p.baseW * 1.15).every((p) => coversView(p.sharp, p)), left: V.pages[V.cur]?.left, pinch: !!pinch, pics: document.querySelectorAll('img.base').length, details: V.pages.filter((p) => p.detail && p.detail.style.display !== 'none').length }); // read-only, for the pad test
window.__trLag = () => { const a = [...V.lat].sort((m, n) => m - n); return a.length ? { n: a.length, median: +a[a.length >> 1].toFixed(1), p95: +a[Math.floor(a.length * 0.95)].toFixed(1) } : null; };

function act(a) { V.undo.push(a); V.redo.length = 0; }
function endDraw(tUp) {
  const ds = drawState; drawState = null; clearTimeout(ds.holdT);
  const { pg, st } = ds, list = strokesOf(pg.i);
  const isTap = plen(st.p) * pg.s < 8 && ds.t0 && (tUp ?? performance.now()) - ds.t0 < 450 && !ds.snapped;
  rearmNeat();
  if (isTap) {
    const u = { x: st.p[0][0], y: st.p[0][1] }, m = 6 / pg.s;
    const box = [...list].reverse().find((b) => b.t === 'box' && (() => { const r = boxRect(b); return u.x > r.x0 - m && u.x < r.x1 + m && u.y > r.y0 - m && u.y < r.y1 + m; })());
    if (box) { const flip = () => { box.done = !box.done; }; flip(); act({ undo: flip, redo: flip }); inkChanged(); schedule(); return; }
    if (V.tool === 'list') { placeStamp(pg, u); return; }
  }
  if (st.t === 'hl') { const s = straightenHL(st.p, pg.s); if (s) st.p = s; }
  else if (!st.shape) {
    if (V.neatLvl === 2) { st.p = smoothNeat(st.p, pg.s); const ln = autoStraight(st.p, pg.s); if (ln) { st.p = ln; st.shape = 'line'; } }
    else if (V.neatLvl === 1) st.p = smooth(st.p);
  }
  list.push(st);
  act({ undo: () => { const ix = list.lastIndexOf(st); if (ix >= 0) list.splice(ix, 1); }, redo: () => list.push(st) });
  V.lastInk = pg.i;
  if ((V.neat || V.neatLvl === 2) && st.t === 'pen' && !st.shape && !st.stamp) queueNeat(pg, st);
  inkChanged(); schedule();
}
function placeStamp(pg, u) {
  const list = strokesOf(pg.i), Lu = guideLu(pg);
  let y = u.y; if (V.neat) y = Math.max(1, Math.ceil(u.y / Lu)) * Lu - 0.3 * Lu; // sit in the writing band above the line
  let st;
  if (V.list === 'bullet') {
    st = { t: 'pen', c: V.color, w: V.neat ? 0.2 * Lu : 10 / pg.s, p: [[r2(u.x), r2(y), 0.5]], stamp: 'bullet' };
  } else {
    const sz = V.neat ? 0.5 * Lu : 24 / pg.s, x0 = u.x - sz / 2, y0 = y - sz / 2;
    st = { t: 'box', c: V.color, w: Math.max(1.8 / pg.s, sz * 0.08), done: false,
      p: [[x0, y0], [x0 + sz, y0], [x0 + sz, y0 + sz], [x0, y0 + sz], [x0, y0]].map((q) => [r2(q[0]), r2(q[1]), 0.5]) };
  }
  list.push(st); act({ undo: () => { const ix = list.lastIndexOf(st); if (ix >= 0) list.splice(ix, 1); }, redo: () => list.push(st) });
  V.lastInk = pg.i; inkChanged(); schedule();
}

/* neat lines: strokes written together (no pause over 1.1 s) are moved and sized onto the nearest ruled line */
let neatQ = null;
function queueNeat(pg, st) {
  const mid = (Math.min(...st.p.map((q) => q[1])) + Math.max(...st.p.map((q) => q[1]))) / 2, Lu = guideLu(pg);
  if (neatQ && (neatQ.pi !== pg.i || Math.abs(mid - neatQ.mid) > 0.9 * Lu)) commitNeat();
  neatQ ||= { pi: pg.i, Lu, strokes: [], mid };
  neatQ.strokes.push(st); clearTimeout(neatQ.timer); neatQ.timer = setTimeout(commitNeat, 1100);
}
function rearmNeat() { if (neatQ) { clearTimeout(neatQ.timer); neatQ.timer = setTimeout(commitNeat, 1100); } }
function commitNeat() {
  const q = neatQ; neatQ = null; if (!q) return; clearTimeout(q.timer);
  const list = V.ink.pages[q.pi] || [], live = q.strokes.filter((s) => list.includes(s)); if (!live.length) return;
  const r = V.neat ? neatGroup(live, q.Lu) : levelGroup(live, q.Lu, V.pages.find((p) => p.i === q.pi)?.s || 1); if (!r) return;
  const before = r.map((x) => x.st.p), after = r.map((x) => x.p);
  const apply = (arr) => r.forEach((x, k) => { x.st.p = arr[k]; });
  apply(after); act({ undo: () => apply(before), redo: () => apply(after) });
  inkChanged(); schedule();
}

function startErase(e) {
  const c = toContent(e.clientX, e.clientY), pg = pageAt(c.x, c.y);
  eraseState = { id: e.pointerId, pen: e.pointerType === 'pen', pg, r: 16 / pg.s, removed: [], u: toU(pg, c) };
  moveErase(e);
}
function moveErase(e) {
  const es = eraseState, pg = es.pg, list = strokesOf(pg.i);
  for (const ev of evPoints(e)) {
    const u = toU(pg, toContent(ev.clientX, ev.clientY)); es.u = u;
    for (let k = list.length - 1; k >= 0; k--) {
      const st = list[k], rr = es.r + st.w / 2;
      if (hit(st.p, u, rr)) { es.removed.push({ k, st }); list.splice(k, 1); }
    }
  }
  if (!rafId) rafId = requestAnimationFrame(() => { rafId = 0; drawInk(); });
}
function hit(pts, u, r) {
  for (let k = 0; k < pts.length; k++) {
    const a = pts[k], b = pts[k + 1] || a;
    const dx = b[0] - a[0], dy = b[1] - a[1], L = dx * dx + dy * dy;
    let t = L ? ((u.x - a[0]) * dx + (u.y - a[1]) * dy) / L : 0; t = Math.max(0, Math.min(1, t));
    if (Math.hypot(a[0] + t * dx - u.x, a[1] + t * dy - u.y) <= r) return true;
  }
  return false;
}
function endErase() {
  const es = eraseState; eraseState = null; if (!es) return;
  if (es.removed.length) {
    const list = strokesOf(es.pg.i), removed = es.removed;
    act({
      undo: () => { for (let n = removed.length - 1; n >= 0; n--) list.splice(Math.min(removed[n].k, list.length), 0, removed[n].st); },
      redo: () => { for (const r of removed) { const ix = list.indexOf(r.st); if (ix >= 0) list.splice(ix, 1); } },
    });
    inkChanged();
  }
  schedule();
}
function undo() {
  if (neatQ) { clearTimeout(neatQ.timer); neatQ = null; }
  const a = V.undo.pop(); if (!a) { toast('Nothing to undo', 1200); return; }
  a.undo(); V.redo.push(a); refreshNoteChips(); inkChanged(); schedule();
}
function redo() {
  if (neatQ) { clearTimeout(neatQ.timer); neatQ = null; }
  const a = V.redo.pop(); if (!a) { toast('Nothing to redo', 1200); return; }
  a.redo(); V.undo.push(a); refreshNoteChips(); inkChanged(); schedule();
}
$('undo').onclick = undo;
$('redo').onclick = redo;
addEventListener('keydown', (e) => {
  if (!V.open || e.target.tagName === 'TEXTAREA') return;
  if ((e.ctrlKey || e.metaKey) && e.key === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); }
  if ((e.ctrlKey || e.metaKey) && e.key === 'y') { e.preventDefault(); redo(); }
  if (e.key === '+' || e.key === '=') zoomTo(V.z * 1.25);
  if (e.key === '-') zoomTo(V.z / 1.25);
  if (e.key === '0') zoomTo(1);
});

/* ---------------------------------------------------------------- the pen rail */
function hidePops() { $('palette').hidden = true; $('listpop').hidden = true; }
function updateRail() {
  document.querySelectorAll('#rail [data-tool]').forEach((b) => b.classList.toggle('on', b.dataset.tool === V.tool));
  $('pen-swatch').style.setProperty('--c', COLORS[V.color].css);
  $('pen-swatch').style.setProperty('--w', [5, 8, 12][V.wi] + 'px');
  $('list-ico').textContent = V.list === 'bullet' ? '•' : '☐';
  $('list-tl').textContent = V.list === 'bullet' ? 'Bullet' : 'Tick box';
  $('neat').classList.toggle('on', V.neat);
  document.querySelectorAll('#palette [data-color]').forEach((b) => b.classList.toggle('on', b.dataset.color === V.color));
  document.querySelectorAll('#palette [data-w]').forEach((b) => b.classList.toggle('on', +b.dataset.w === V.wi));
  document.querySelectorAll('#palette [data-neat]').forEach((b) => b.classList.toggle('on', +b.dataset.neat === V.neatLvl));
  document.querySelectorAll('#listpop [data-list]').forEach((b) => b.classList.toggle('on', b.dataset.list === V.list));
}
function openPop(id, btn) {
  const p = $(id), r = btn.getBoundingClientRect(), sr = $('viewer').getBoundingClientRect();
  p.hidden = false; p.style.top = Math.max(8, Math.min(r.top - sr.top, sr.height - p.offsetHeight - 8)) + 'px';
}
$('rail').addEventListener('click', (e) => {
  const b = e.target.closest('[data-tool]'); if (!b) return;
  const t = b.dataset.tool, again = V.tool === t;
  hidePops();
  if (again && (t === 'pen' || t === 'hl')) openPop('palette', b);
  else if (again && t === 'list') openPop('listpop', b);
  V.tool = t; updateRail();
});
$('palette').addEventListener('click', (e) => {
  const c = e.target.closest('[data-color]'), w = e.target.closest('[data-w]'), nt = e.target.closest('[data-neat]');
  if (nt) { commitNeat(); V.neatLvl = +nt.dataset.neat; localStorage.setItem('tr.neatlvl', V.neatLvl); toast(['As written: your strokes are kept exactly', 'Smooth: shaky strokes are steadied', 'Super neat: strokes steadied, straight lines made straight, sloping words levelled'][V.neatLvl], 3000); }
  if (c) { V.color = c.dataset.color; localStorage.setItem('tr.color', V.color); if (V.tool === 'hl' || V.tool === 'eraser') V.tool = 'pen'; }
  if (w) { V.wi = +w.dataset.w; localStorage.setItem('tr.wi', V.wi); }
  updateRail(); hidePops();
});
$('listpop').addEventListener('click', (e) => {
  const b = e.target.closest('[data-list]'); if (!b) return;
  V.list = b.dataset.list; localStorage.setItem('tr.list', V.list); V.tool = 'list'; updateRail(); hidePops();
});
$('neat').onclick = () => {
  commitNeat(); V.neat = !V.neat; localStorage.setItem('tr.neat', V.neat ? '1' : '0'); updateRail(); schedule();
  toast(V.neat ? 'Neat lines on: write on the lines, your writing is straightened and sized after a short pause.' : 'Neat lines off', 3000);
};
const setFinger = () => { $('finger').classList.toggle('on', V.finger); };
$('finger').onclick = () => { V.finger = !V.finger; setFinger();
  toast(V.finger ? 'Finger draws. Two fingers still move and zoom.' : 'Finger moves the page. The pen draws.'); };
setFinger(); updateRail();

/* ink persistence - kept per file id, so a new version or a resend never loses marks */
let saveT = 0;
function inkCount() { return countInk(V.ink); }
function inkChanged() { xpBar(); clearTimeout(saveT); saveT = setTimeout(saveInkNow, 400); markThumbInk(); }
async function saveInkNow() {
  clearTimeout(saveT); if (!V.item || !V.inkReady) return;
  const id = V.item.id, name = V.item.name, show = V.item.show, ink = V.ink, n = inkCount(), md5 = V.md5; if (!ink) return;
  try {
    await DB.put('ink', id, ink);
    const meta = (await DB.get('meta', id)) || {};
    const sig = n + ':' + JSON.stringify(ink).length; // closing or hiding a file re-saves it: only a real change makes it 'not sent' again
    if (!meta.inkSig && meta.inkAt && meta.inkCount === n) meta.inkSig = sig; // first save after this update: same count = no change
    if (meta.inkSig !== sig || !meta.inkAt) { meta.inkAt = new Date().toISOString(); meta.inkSig = sig; }
    meta.inkCount = n; meta.inkMd5 = md5; meta.name = name; meta.show = show;
    await DB.put('meta', id, meta);
  } catch (e) {
    toast('Your marks could not be saved on this pad (' + (e?.name || 'storage') + '). Send now so they are not lost.', 8000);
    throw e;
  }
}

/* ---------------------------------------------------------------- typed notes, lists and handwriting to text */
function setNote(i, text) { if (text) V.ink.notes[i] = text; else delete V.ink.notes[i]; }
function refreshNoteChips() {
  for (const pg of V.pages) {
    let chip = pg.el?.querySelector('.notechip');
    if (V.ink.notes[pg.i]) { if (!chip) { chip = document.createElement('span'); chip.className = 'notechip'; chip.textContent = 'Note'; pg.el.appendChild(chip); } }
    else chip?.remove();
  }
}
let noteBefore = '';
$('note').onclick = () => {
  if (!V.pages.length) return;
  commitNeat(); hidePops();
  const lp = V.pages[V.lastInk ?? -1], vis = visiblePages();
  const i = lp && vis.includes(lp) ? lp.i : V.cur; noteBefore = V.ink.notes[i] || '';
  $('note-page').textContent = 'Page ' + V.pages[i].label; $('note-text').value = noteBefore; $('note-text').dataset.i = i;
  $('notesheet').hidden = false; Hw.clear();
};
$('note-text').addEventListener('input', (e) => { setNote(+e.target.dataset.i, e.target.value.trim() ? e.target.value : ''); inkChanged(); });
function closeNote() {
  const ta = $('note-text'), i = +ta.dataset.i, after = V.ink.notes[i] || '', before = noteBefore;
  if (after !== before) act({ undo: () => setNote(i, before), redo: () => setNote(i, after) });
  ta.blur(); $('notesheet').hidden = true; refreshNoteChips(); markThumbInk();
}
$('note-done').onclick = closeNote;
$('notesheet').addEventListener('click', (e) => { if (e.target.id === 'notesheet') closeNote(); });
function insertAtLineStart(prefix) {
  const ta = $('note-text'), v = ta.value, pos = ta.selectionStart ?? v.length;
  const ls0 = v.lastIndexOf('\n', pos - 1) + 1, line = v.slice(ls0, v.indexOf('\n', pos) < 0 ? v.length : v.indexOf('\n', pos));
  let nv, np;
  if (line.trim()) { const end = v.indexOf('\n', pos) < 0 ? v.length : v.indexOf('\n', pos); nv = v.slice(0, end) + '\n' + prefix + v.slice(end); np = end + 1 + prefix.length; }
  else { nv = v.slice(0, ls0) + prefix + v.slice(ls0); np = ls0 + prefix.length; }
  ta.value = nv; ta.setSelectionRange(np, np); ta.dispatchEvent(new Event('input'));
}
$('note-bullet').onclick = () => insertAtLineStart('• ');
$('note-check').onclick = () => insertAtLineStart('☐ ');
$('note-text').addEventListener('keydown', (e) => { // Enter after a bullet or tick box line starts the next one
  if (e.key !== 'Enter') return;
  const ta = e.target, v = ta.value, pos = ta.selectionStart, ls0 = v.lastIndexOf('\n', pos - 1) + 1, line = v.slice(ls0, pos);
  const m = /^(• |☐ |☑ )/.exec(line); if (!m) return;
  e.preventDefault();
  if (line.trim() === m[1].trim()) { ta.value = v.slice(0, ls0) + v.slice(pos); ta.setSelectionRange(ls0, ls0); }
  else { const pre = m[1] === '☑ ' ? '☐ ' : m[1]; ta.value = v.slice(0, pos) + '\n' + pre + v.slice(pos); ta.setSelectionRange(pos + 1 + pre.length, pos + 1 + pre.length); }
  ta.dispatchEvent(new Event('input'));
});

/* the write box: he writes with the pen, "To text" turns it into typed text in the note */
const Hw = (() => {
  const cv = $('hw'), ctx = cv.getContext('2d'); let strokes = [], cur = null;
  const fit = () => { const r = cv.getBoundingClientRect(), d = DPR(); if (cv.width !== Math.round(r.width * d)) { cv.width = Math.round(r.width * d); cv.height = Math.round(r.height * d); } };
  const paint = () => {
    fit(); const d = DPR(); ctx.setTransform(d, 0, 0, d, 0, 0); ctx.clearRect(0, 0, cv.width, cv.height);
    ctx.strokeStyle = 'rgba(95,179,201,.35)'; ctx.lineWidth = 1; ctx.beginPath();
    const h = cv.height / d; for (let y = 56; y < h; y += 56) { ctx.moveTo(8, y); ctx.lineTo(cv.width / d - 8, y); } ctx.stroke();
    ctx.strokeStyle = '#F2F2F0'; ctx.lineWidth = 2.6; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    for (const s of [...strokes, cur].filter(Boolean)) { ctx.beginPath(); s.forEach((p, k) => (k ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1]))); if (s.length === 1) ctx.lineTo(s[0][0] + 0.1, s[0][1]); ctx.stroke(); }
  };
  const pt = (e) => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top, e.timeStamp]; };
  cv.addEventListener('pointerdown', (e) => { if (e.pointerType === 'touch' && (isPalm(e) || penRecently())) return; if (e.pointerType === 'pen') { penDown = true; lastPenAt = Date.now(); } cv.setPointerCapture(e.pointerId); cur = [pt(e)]; paint(); });
  cv.addEventListener('pointermove', (e) => { if (!cur) return; for (const ev of evPoints(e)) cur.push(pt(ev)); paint(); });
  const up = (e) => { if (e.pointerType === 'pen') { penDown = false; lastPenAt = Date.now(); } if (cur) { strokes.push(cur); cur = null; paint(); } };
  cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
  async function recognizeLocal() { // Chrome's own handwriting reader, when the pad has it (works offline)
    if (!navigator.createHandwritingRecognizer) return null;
    try {
      const rec = await navigator.createHandwritingRecognizer({ languages: ['en'] }), dr = rec.startDrawing({ recognitionType: 'text' });
      for (const s of strokes) { const hs = new HandwritingStroke(); for (const p of s) hs.addPoint({ x: p[0], y: p[1], t: Math.round(p[2] - strokes[0][0][2]) }); dr.addStroke(hs); }
      const pr = await dr.getPrediction(); rec.finish?.(); return pr?.[0]?.text || null;
    } catch { return null; }
  }
  async function toPng() { // white paper, black ink, 2x, cropped to the writing - what the reader expects
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const s of strokes) for (const p of s) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); }
    const pad = 24, k = 2, c = document.createElement('canvas'); c.width = Math.ceil((x1 - x0 + pad * 2) * k); c.height = Math.ceil((y1 - y0 + pad * 2) * k);
    const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    g.setTransform(k, 0, 0, k, (pad - x0) * k, (pad - y0) * k); g.strokeStyle = '#000'; g.lineWidth = 3; g.lineCap = 'round'; g.lineJoin = 'round';
    for (const s of strokes) { g.beginPath(); s.forEach((p, n) => (n ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1]))); g.stroke(); }
    return new Promise((res) => c.toBlob(res, 'image/png'));
  }
  $('hw-clear').onclick = () => { strokes = []; paint(); };
  $('hw-go').onclick = async () => {
    { const t = $('note-text'); if (document.activeElement === t) { t.blur(); await new Promise((r) => setTimeout(r, 60)); } } // ends the keyboard's half-typed word first, so the read text lands on its own line
    if (!strokes.length) { toast('Write in the box first', 1500); return; }
    const btn = $('hw-go'); btn.disabled = true; $('hw-state').textContent = 'Reading your writing';
    try {
      let text = await recognizeLocal();
      if (!text) { if (!navigator.onLine) throw new Error('Needs wifi to read writing'); const png = await toPng(); try { text = await Drive.ocr(png); } catch (e) { if (e instanceof NeedSignIn) throw e; await new Promise((r) => setTimeout(r, 1500)); text = await Drive.ocr(png); } }
      if (!text) throw new Error('Could not read that - try writing a little bigger');
      const ta = $('note-text'); ta.value = (ta.value && !/\n$/.test(ta.value) ? ta.value + '\n' : ta.value) + toLatin(text).replace(/\n+/g, ' ').trim();
      ta.dispatchEvent(new Event('input')); strokes = []; paint(); $('hw-state').textContent = '';
    } catch (e) { $('hw-state').textContent = e instanceof NeedSignIn ? 'Connect Google first' : e.message; }
    finally { btn.disabled = false; }
  };
  return { clear: () => { strokes = []; cur = null; requestAnimationFrame(paint); $('hw-state').textContent = ''; } };
})();

/* ---------------------------------------------------------------- snap: drag a box, send that part of the drawing (with his marks) to the Claude app */
const Snap = (() => {
  const layer = $('snaplayer'), rectEl = $('snaprect');
  let a = null, file = null, url = '';
  const on = (v) => { layer.hidden = !v; $('snap').classList.toggle('on', v); rectEl.hidden = true; a = null; };
  $('snap').onclick = () => start();
  let label = '';
  const box = (e) => { const r = layer.getBoundingClientRect(); return { x: Math.min(a.x, e.clientX) - r.left, y: Math.min(a.y, e.clientY) - r.top, w: Math.abs(e.clientX - a.x), h: Math.abs(e.clientY - a.y) }; };
  layer.addEventListener('pointerdown', (e) => { layer.setPointerCapture(e.pointerId); a = { x: e.clientX, y: e.clientY, id: e.pointerId }; rectEl.hidden = false; Object.assign(rectEl.style, { left: '0', top: '0', width: '0', height: '0' }); });
  layer.addEventListener('pointermove', (e) => { if (!a || e.pointerId !== a.id) return; const b = box(e); Object.assign(rectEl.style, { left: b.x + 'px', top: b.y + 'px', width: b.w + 'px', height: b.h + 'px' }); });
  layer.addEventListener('pointerup', async (e) => {
    if (!a || e.pointerId !== a.id) return;
    const b = box(e), lr = layer.getBoundingClientRect(); a = null;
    if (b.w < 24 || b.h < 24) { rectEl.hidden = true; toast('Drag a bigger box round the part you want.'); return; }
    on(false);
    try { file = await grab(lr.left + b.x, lr.top + b.y, b.w, b.h); } catch (err) { toast('Could not make the picture: ' + err.message); return; }
    label = `${(V.item?.name || '').replace(/\.pdf$/i, '')} - sheet ${V.pages[V.cur]?.label || V.cur + 1}`; show();
  });
  layer.addEventListener('pointercancel', () => { a = null; rectEl.hidden = true; });
  /** paint what is on screen inside the box: page pictures / pdf canvases, then his ink on top */
  async function grab(x, y, w, h) {
    const d = Math.min(DPR() * 1.5, 4096 / Math.max(w, h));
    const cv = document.createElement('canvas'); cv.width = Math.round(w * d); cv.height = Math.round(h * d);
    const ctx = cv.getContext('2d'); ctx.fillStyle = '#1d2a35'; ctx.fillRect(0, 0, cv.width, cv.height);
    ctx.setTransform(d, 0, 0, d, -x * d, -y * d);
    for (const pg of visiblePages()) {
      const pr = pg.el.getBoundingClientRect();
      if (pr.right < x || pr.left > x + w || pr.bottom < y || pr.top > y + h) continue;
      ctx.fillStyle = '#fff'; ctx.fillRect(pr.left, pr.top, pr.width, pr.height);
      const src = pg.base || pg.thumb; if (src && (src.naturalWidth || src.width)) ctx.drawImage(src, pr.left, pr.top, pr.width, pr.height);
      if (pg.detail && pg.detail.style.display !== 'none') { const dr = pg.detail.getBoundingClientRect(); ctx.drawImage(pg.detail, dr.left, dr.top, dr.width, dr.height); }
    }
    const ir = inkCv.getBoundingClientRect();
    ctx.globalCompositeOperation = 'multiply'; ctx.drawImage(inkCv, ir.left, ir.top, ir.width, ir.height); ctx.globalCompositeOperation = 'source-over';
    const blob = await new Promise((r) => cv.toBlob(r, 'image/png')); cv.width = 0;
    const pgName = V.pages[V.cur]?.label || String(V.cur + 1);
    const safe = (V.item?.name || 'drawing').replace(/\.pdf$/i, '').replace(/[^\w .-]+/g, ' ').trim().slice(0, 60);
    return new File([blob], `${safe} - sheet ${pgName}.png`.replace(/\s+/g, ' '), { type: 'image/png' });
  }
  function show() { if (url) URL.revokeObjectURL(url); url = URL.createObjectURL(file); $('snapimg').src = url; $('snapsheet').hidden = false; }
  /** Snap from anywhere (Renaldo 21 Dec 2026: "i need it always all views all docs"): an open drawing uses the drawing
   *  snap above; every other screen draws a picture of what is on the screen */
  function start() {
    if (!$('snapsheet').hidden) return;
    if (V.open && V.pages.length) { hidePops(); commitNeat(); on(layer.hidden); return; }
    gOn(gl.hidden);
  }
  const gl = $('gsnap'), gr = $('gsnaprect'); let ga = null;
  const gOn = (v) => { gl.hidden = !v; gr.hidden = true; ga = null; $('fsnap').classList.toggle('on', v); };
  gl.addEventListener('pointerdown', (e) => { gl.setPointerCapture(e.pointerId); ga = { x: e.clientX, y: e.clientY, id: e.pointerId }; gr.hidden = false; Object.assign(gr.style, { left: e.clientX + 'px', top: e.clientY + 'px', width: '0', height: '0' }); });
  gl.addEventListener('pointermove', (e) => { if (!ga || e.pointerId !== ga.id) return; Object.assign(gr.style, { left: Math.min(ga.x, e.clientX) + 'px', top: Math.min(ga.y, e.clientY) + 'px', width: Math.abs(e.clientX - ga.x) + 'px', height: Math.abs(e.clientY - ga.y) + 'px' }); });
  gl.addEventListener('pointercancel', () => { ga = null; gr.hidden = true; });
  gl.addEventListener('pointerup', async (e) => {
    if (!ga || e.pointerId !== ga.id) return;
    let b = { x: Math.min(ga.x, e.clientX), y: Math.min(ga.y, e.clientY), w: Math.abs(e.clientX - ga.x), h: Math.abs(e.clientY - ga.y) }; ga = null;
    if (b.w < 24 || b.h < 24) b = { x: 0, y: 0, w: innerWidth, h: innerHeight }; // a tap = the whole screen
    gOn(false);
    try { file = await screenShot(b); } catch (err) { toast('Could not make the picture: ' + err.message); return; }
    label = 'Tryfer Review - ' + ({ shows: 'Shows', review: 'Review', cal: 'Calendar', ep: 'EP', diary: 'Diary' }[H.tab] || '') + (H.tab === 'shows' && H.show ? ' - ' + H.show : ''); show();
  });
  let fontCss = null;
  async function fonts() { // the app's own fonts, inlined so the picture looks like the screen
    if (fontCss !== null) return fontCss;
    let css = '';
    for (const r of [...document.styleSheets].flatMap((s) => { try { return [...s.cssRules]; } catch { return []; } })) {
      if (!(r instanceof CSSFontFaceRule)) continue;
      const m = /url\(["']?([^"')]+)["']?\)/.exec(r.style.getPropertyValue('src')); if (!m) continue;
      try {
        const buf = new Uint8Array(await (await fetch(new URL(m[1], r.parentStyleSheet.href || location.href))).arrayBuffer());
        let bin = ''; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
        css += `@font-face{font-family:${r.style.getPropertyValue('font-family')};font-weight:${r.style.getPropertyValue('font-weight') || 'normal'};src:url(data:font/woff2;base64,${btoa(bin)}) format("woff2")}`;
      } catch {}
    }
    return (fontCss = css);
  }
  /** a picture of the screen: the page copied with its looks into an SVG, drawn onto a canvas */
  async function screenShot(b) {
    const skip = new Set(['SCRIPT', 'STYLE', 'LINK', 'META', 'NOSCRIPT']);
    const copy = (src) => {
      if (src.nodeType === 3) return document.createTextNode(src.nodeValue);
      if (src.nodeType !== 1 || skip.has(src.tagName) || src.id === 'gsnap' || src.id === 'fsnap' || src.id === 'toast') return null;
      const cs = getComputedStyle(src); if (cs.display === 'none') return null;
      let el;
      if (src.tagName === 'CANVAS') { el = document.createElement('img'); try { el.src = src.toDataURL(); } catch {} }
      else if (src.tagName === 'IMG') { el = document.createElement('img'); try { const c = document.createElement('canvas'); c.width = src.naturalWidth; c.height = src.naturalHeight; c.getContext('2d').drawImage(src, 0, 0); el.src = c.toDataURL(); } catch { el.src = src.src; } }
      else if (src.tagName === 'INPUT' || src.tagName === 'TEXTAREA') { el = document.createElement('div'); el.textContent = src.value || src.placeholder || ''; }
      else if (src instanceof SVGElement) { el = src.cloneNode(true); }
      else el = document.createElement(src.tagName === 'BUTTON' ? 'div' : src.tagName);
      let st = ''; for (const p of cs) st += `${p}:${cs.getPropertyValue(p)};`;
      el.setAttribute('style', st);
      if (src instanceof SVGElement) return el;
      if (src.tagName !== 'IMG' && src.tagName !== 'CANVAS' && src.tagName !== 'INPUT' && src.tagName !== 'TEXTAREA') {
        let host = el;
        if (src.scrollTop || src.scrollLeft) { host = document.createElement('div'); host.setAttribute('style', `transform:translate(${-src.scrollLeft}px,${-src.scrollTop}px)`); el.appendChild(host); }
        for (const c of src.childNodes) { const k = copy(c); if (k) host.appendChild(k); }
      }
      return el;
    };
    const body = copy(document.body); body.style.margin = '0'; body.style.width = innerWidth + 'px'; body.style.height = innerHeight + 'px'; body.style.overflow = 'hidden';
    const xml = new XMLSerializer().serializeToString(body);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${innerWidth}" height="${innerHeight}"><foreignObject x="0" y="0" width="100%" height="100%"><div xmlns="http://www.w3.org/1999/xhtml"><style>${await fonts()}</style>${xml}</div></foreignObject></svg>`;
    const img = new Image(); img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg); await img.decode();
    const d = Math.min(DPR() * 1.5, 4096 / Math.max(b.w, b.h));
    const cv = document.createElement('canvas'); cv.width = Math.round(b.w * d); cv.height = Math.round(b.h * d);
    const ctx = cv.getContext('2d'); ctx.fillStyle = '#1d2a35'; ctx.fillRect(0, 0, cv.width, cv.height);
    ctx.drawImage(img, b.x, b.y, b.w, b.h, 0, 0, cv.width, cv.height);
    const blob = await new Promise((r) => cv.toBlob(r, 'image/png')); cv.width = 0;
    if (!blob) throw new Error('the picture came out empty');
    return new File([blob], 'Tryfer Review - ' + new Date().toLocaleString('en-GB').replace(/[/:,]/g, '-') + '.png', { type: 'image/png' });
  }
  $('fsnap').onclick = () => start();
  // the pen's side button pressed twice quickly = Snap, on every screen (Renaldo: "or the pen when i double click")
  let penBtnDown = false, lastPress = 0;
  const penLog = (e, what) => { try { const l = JSON.parse(localStorage.getItem('tr.penlog') || '[]'); l.push([Date.now() % 1e7, what, e.type, e.button, e.buttons]); localStorage.setItem('tr.penlog', JSON.stringify(l.slice(-40))); } catch {} };
  const press = (e) => { const t = Date.now(); penLog(e, 'press'); if (t - lastPress < 700) { lastPress = 0; start(); } else lastPress = t; };
  for (const type of ['pointerdown', 'pointermove', 'pointerover', 'pointerup']) addEventListener(type, (e) => {
    if (e.pointerType !== 'pen') return;
    const side = !!(e.buttons & 2) || (type === 'pointerdown' && e.button === 2);
    if (side && !penBtnDown) press(e);
    penBtnDown = side;
  }, true);
  addEventListener('contextmenu', (e) => { if (e.pointerType === 'pen' || penBtnDown) { e.preventDefault(); penLog(e, 'ctx'); } }, true);
  const close = () => { $('snapsheet').hidden = true; };
  $('snap-cancel').onclick = close;
  $('snap-again').onclick = () => { close(); start(); };
  $('snap-go').onclick = async () => {
    if (!file) return;
    const text = label;
    try {
      if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file], title: text, text }); close(); return; }
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': file })]); close(); toast('Picture copied - paste it into Claude.', 4000);
    } catch (e) { if (e?.name !== 'AbortError') toast('Could not send: ' + e.message); }
  };
  return { off: () => on(false), start };
})();

/* ---------------------------------------------------------------- sheets drawer */
let thumbObs;
function buildDrawer() {
  const th = $('thumbs'); th.innerHTML = '';
  thumbObs?.disconnect();
  thumbObs = new IntersectionObserver((ents) => ents.forEach((en) => { if (en.isIntersecting) { thumbObs.unobserve(en.target); renderThumb(+en.target.dataset.i); } }), { root: th, rootMargin: '300px' });
  for (const pg of V.pages) {
    const b = document.createElement('button'); b.className = 'thumb'; b.type = 'button'; b.dataset.i = pg.i;
    b.innerHTML = `<div class="tw" style="aspect-ratio:${pg.w}/${pg.h}"></div><div class="tlab"><span>${esc(pg.label)}</span>${hasInk(pg.i) ? '<span class="dot"></span>' : ''}</div>`;
    th.appendChild(b); thumbObs.observe(b);
  }
  markThumb();
  buildOutline();
}
const hasInk = (i) => (V.ink.pages[i]?.length || 0) > 0 || !!V.ink.notes[i];
function markThumbInk() {
  document.querySelectorAll('.thumb').forEach((b) => {
    const i = +b.dataset.i, lab = b.querySelector('.tlab'), dot = lab.querySelector('.dot');
    if (hasInk(i) && !dot) lab.insertAdjacentHTML('beforeend', '<span class="dot"></span>'); else if (!hasInk(i)) dot?.remove();
  });
}
function markThumb() { document.querySelectorAll('.thumb').forEach((b) => b.classList.toggle('cur', +b.dataset.i === V.cur)); }
async function renderThumb(i) {
  const pg = V.pages[i]; if (!pg) return;
  if (pg.pk && packHas(pg.pk.to, pg.pk.tl)) {
    const img = new Image(); img.decoding = 'async'; img.style.width = '100%'; img.src = URL.createObjectURL(packBlob(pg.pk.to, pg.pk.tl));
    img.onload = () => URL.revokeObjectURL(img.src);
    document.querySelector(`.thumb[data-i="${i}"] .tw`)?.appendChild(img); return;
  }
  if (!pg.p) { setTimeout(() => V.open && renderThumb(i), 1500); return; }
  const W = 170 * DPR(), vp = pg.p.getViewport({ scale: W / pg.w });
  const cv = document.createElement('canvas'); cv.width = Math.round(vp.width); cv.height = Math.round(vp.height);
  const ctx = cv.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height);
  try { await pg.p.render({ canvasContext: ctx, viewport: vp }).promise; } catch { return; }
  document.querySelector(`.thumb[data-i="${i}"] .tw`)?.appendChild(cv);
}
async function buildOutline() {
  const ol = $('outline'); ol.innerHTML = '';
  if (V.head && !V.bytes) { ol.innerHTML = '<div class="empty" style="padding:24px 16px">The bookmarks are still loading. Use Pages.</div>'; return; }
  let items = null; try { items = await V.doc.getOutline(); } catch {}
  const rows = [];
  const walk = async (list, depth) => { for (const it of list || []) {
    let page = null;
    try { let dest = it.dest; if (typeof dest === 'string') dest = await V.doc.getDestination(dest); if (dest?.[0]) page = typeof dest[0] === 'number' ? dest[0] : await V.doc.getPageIndex(dest[0]); } catch {}
    rows.push({ title: it.title, page, depth }); await walk(it.items, depth + 1);
  } };
  await walk(items, 0);
  if (!rows.length) { ol.innerHTML = '<div class="empty" style="padding:24px 16px">This file has no bookmarks. Use Pages.</div>'; return; }
  ol.innerHTML = rows.map((r) => `<button class="ol" type="button" data-p="${r.page ?? ''}" style="padding-left:${16 + r.depth * 18}px">${esc(r.title)}<span class="pg">${r.page != null ? esc(V.pages[r.page]?.label || r.page + 1) : ''}</span></button>`).join('');
}
function goPage(i) { wholeSheet(i); }
const turn = (d) => { hidePops(); const i = (V.jumpTo ?? V.cur) + d; if (V.pages[i]) goPage(i); };
$('pg-prev').onclick = () => turn(-1);
$('pg-next').onclick = () => turn(1);
$('zoomfit').onclick = () => wholeSheet(V.cur);
let backWatch = null; // the pad's own Back closes the sheets list first, not the drawing
function showDrawer(on) {
  const was = !$('drawer').hidden; $('drawer').hidden = !on;
  if (on && !was) {
    markThumb(); document.querySelector('.thumb.cur')?.scrollIntoView({ block: 'center' });
    try { backWatch = new CloseWatcher(); backWatch.onclose = () => { backWatch = null; showDrawer(false); }; } catch { backWatch = null; }
  } else if (!on) { const w = backWatch; backWatch = null; if (w) { w.onclose = null; w.destroy(); } }
}
$('page-ind').onclick = () => $('sheets').onclick();
$('sheets').onclick = () => { hidePops(); showDrawer($('drawer').hidden); };
$('drawer-close').onclick = () => showDrawer(false);
$('thumbs').addEventListener('click', (e) => { const b = e.target.closest('.thumb'); if (b) { goPage(+b.dataset.i); showDrawer(false); } });
$('outline').addEventListener('click', (e) => { const b = e.target.closest('.ol'); if (b && b.dataset.p !== '') { goPage(+b.dataset.p); showDrawer(false); } });
document.querySelectorAll('.tab').forEach((t) => (t.onclick = () => {
  document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('on', x === t));
  $('thumbs').hidden = t.dataset.tab !== 'pages'; $('outline').hidden = t.dataset.tab !== 'marks';
}));

/* ---------------------------------------------------------------- the pen on the note pad is XPPen Notes */
// Renaldo 31 Dec 2026: "Tryfer review on note taker must use xppen the rest of the functions should stay as is!!!",
// "well managed and not messy". Out: the PDF goes to XPPen Notes named after the show and drawing, one note per drawing
// (meta.xp remembers it). Back: XPPen's Share > Flat PDF > Review; matched by name and sent like any other notes.
let onPad = ls('tr.xp', '0') === '1';
navigator.userAgentData?.getHighEntropyValues?.(['model']).then((h) => { if (h.model) { onPad = h.model === 'MNP1095'; localStorage.setItem('tr.xp', onPad ? '1' : '0'); } }).catch(() => {});
const XP_MAX = 48e6; // Chrome shares 50 MB at most
const xpFits = () => !V.bytes || V.bytes.byteLength < XP_MAX;
/** a drawing on the pad has one pen: XPPen Notes. His own note pages keep the page pen as well. */
const penOff = () => onPad && !!V.item && !V.item.paper && !V.item.diary && xpFits();
const xpName = (it) => { const n = it.name.replace(/\.pdf$/i, ''), s = it.diary || it.paper || n.toLowerCase().includes(it.show.toLowerCase()) ? '' : it.show + ' - '; return (s + n).replace(/[\\/:*?"<>|]+/g, '-').slice(0, 110).trim(); };
function xpBar() {
  const on = onPad && !!V.item && xpFits(), b = $('xp');
  $('viewer').classList.toggle('xp', penOff());
  b.hidden = !on; b.disabled = !V.bytes; b.textContent = !V.bytes ? 'Getting drawing' : penOff() ? 'Write in XPPen' : 'XPPen';
  $('send').hidden = penOff() && !countInk(V.ink);
}
async function xpShare() {
  const it = V.item, name = xpName(it); $('xpsheet').hidden = true;
  try { await navigator.share({ files: [new File([V.bytes], name + '.pdf', { type: 'application/pdf' })] }); }
  catch (e) { if (e.name !== 'AbortError') toast('XPPen Notes did not open: ' + e.message, 5000); return; }
  const meta = (await DB.get('meta', it.id)) || {}, { id, show, heading, modified, paper, diary, mirror, meet, topic, diaryId, where, toDaily } = it;
  meta.xp = { at: new Date().toISOString(), name, md5: V.md5 || '', item: { id, name: it.name, show, heading, modified, paper, diary, mirror, meet, topic, diaryId, where, toDaily } };
  await DB.put('meta', it.id, meta);
}
$('xp').onclick = async () => {
  if (!V.bytes) return;
  commitNeat(); hidePops();
  if (!V.xp || (V.xp.md5 || '') !== (V.md5 || '')) return xpShare().then(xpKnow);
  $('xp-summary').innerHTML = `This one is already in XPPen Notes as<br><b>${esc(V.xp.name)}</b>`;
  $('xpsheet').hidden = false;
};
const xpKnow = async () => { const it = V.item; if (!it) return; const m = await DB.get('meta', it.id); if (V.item === it) V.xp = m?.xp || null; };
$('xp-new').onclick = () => xpShare().then(xpKnow);
$('xp-open').onclick = () => { $('xpsheet').hidden = true; location.href = 'intent://notes#Intent;scheme=tryferpad;package=za.co.tryfer.pad;end'; };
$('xpsheet').addEventListener('click', (e) => { if (e.target.id === 'xpsheet') $('xpsheet').hidden = true; });

const Marked = (() => {
  const BOX = 'tr-marked|keep'; // filled by sw.js when XPPen Notes shares a PDF to Review
  const norm = (s) => s.toLowerCase().replace(/\.pdf$/, '').replace(/(\s*\(\d+\))+$/, '').replace(/[^a-z0-9]+/g, ' ').trim();
  const known = async () => { const out = []; for (const id of await DB.keys('meta')) { const m = await DB.get('meta', id); if (m?.xp) out.push(m.xp); } return out.sort((a, b) => b.at.localeCompare(a.at)); };
  const find = (list, name) => { const n = norm(name); return list.filter((x) => norm(x.name) === n); };
  async function send(x, bytes) {
    const it = x.item, at = new Date().toISOString(), job = { id: it.id, name: it.name, bytes, at, inkAt: at, marked: true };
    if (it.diary) { job.diary = { diaryId: it.diaryId || it.id, show: it.show || 'Personal', topic: it.topic || '', heading: it.heading || '', toEp: false, toDaily: !!it.toDaily }; job.text = (await paperText(it, bytes, true)).replace(/^date: .*$/m, (m) => m + '\nkind: ' + (it.topic || '') + '\ndiary: personal'); }
    else if (it.paper) { job.paper = { show: it.show, heading: it.heading || '', meet: isMeet(it) }; job.text = await paperText(it, bytes, true); }
    else if (it.mirror) { const h = ((window.__trTestHead ? 'PAD TEST ' : '') + 'Notes on ' + it.name.replace(/\.pdf$/i, '')).slice(0, 100); job.name = 'NOTES - ' + it.name; job.paper = { show: it.show, heading: h }; job.text = [`heading: ${h}`, `show: ${it.show}`, `date: ${ymdL(new Date())}`, '', `File: ${it.where} / ${it.name.replace(/\.pdf$/i, '')}`, 'Written in XPPen Notes - see the PDF.'].join('\n') + '\n'; }
    if (it.paper || it.diary) await DB.put('files', it.id, { bytes, md5: '', name: it.name, at: Date.now() }); // his own page now shows what he wrote
    await DB.put('outbox', job.id, job);
    return job;
  }
  // any web page or app can post a file to /marked, so nothing leaves before he taps the drawing it belongs to
  async function picture(bytes, key, st) { // the pages as received: tap for the next one. Resolves to the page count, 0 = could not be shown
    const cv = $('mk-pic'), mark = 'tr.mk:' + key, tries = +(localStorage.getItem(mark) || 0);
    if (tries > 1) return 0; // this file stopped the page twice: do not open it again
    localStorage.setItem(mark, tries + 1);
    const task = pdfjs.getDocument({ data: bytes.slice(0), ...PDF_OPTS }); st.task = task;
    const show = async (doc, i) => {
      const pg = await doc.getPage(i), v = pg.getViewport({ scale: 1 }), vp = pg.getViewport({ scale: Math.min(1200 / v.width, 1200 / v.height) }), t = document.createElement('canvas');
      t.width = Math.round(vp.width); t.height = Math.round(vp.height); await pg.render({ canvasContext: t.getContext('2d'), viewport: vp }).promise;
      if (st.over) return; cv.width = t.width; cv.height = t.height; cv.getContext('2d').drawImage(t, 0, 0); cv.hidden = false;
    };
    try {
      const work = (async () => { const doc = await task.promise; await show(doc, 1); return doc; })(); work.catch(() => {});
      const doc = await Promise.race([work, new Promise((r, no) => setTimeout(() => no(new Error('too slow')), 30000))]);
      let i = 1, busy = false; cv.onclick = async () => { if (busy || doc.numPages < 2) return; busy = true; try { await show(doc, i % doc.numPages + 1); i = i % doc.numPages + 1; $('mk-name').textContent = st.line(i, doc.numPages); } catch (e) { toast('That page could not be shown', 3000); } busy = false; };
      return doc.numPages;
    } catch (e) { console.warn('no picture', e); task.destroy(); return 0; } finally { localStorage.removeItem(mark); }
  }
  const pick = (all, hits, name, bytes, key) => new Promise((res) => {
    const list = hits.length ? hits : all, one = hits.length === 1, st = { over: false, task: null, line: (i, n) => 'Received: ' + name + (n > 1 ? ' - page ' + i + ' of ' + n + ', tap it for the next' : '') };
    $('mk-head').textContent = one ? 'Check the page, then send it back' : 'Which drawing is this?';
    $('mk-name').textContent = 'Received: ' + name + ' - opening the page'; $('mk-pic').hidden = true; $('mk-pic').onclick = null;
    const buttons = (seen, off) => { $('mk-list').innerHTML = list.slice(0, 8).map((x, i) => `<button class="btn ${one && seen ? 'btn-send' : 'btn-ghost'}" type="button" data-i="${i}"${off ? ' disabled' : ''}>${one ? (seen ? 'Send: ' : 'Send without seeing it: ') : ''}${esc(x.name)}${hits.length > 1 ? ' (' + esc(x.item.show || 'Diary') + ', ' + esc(x.at.slice(0, 10)) + ')' : ''}</button>`).join('') || '<p class="send-summary">No drawing was sent to XPPen Notes from here yet.</p>'; };
    const done = (v) => { st.over = true; $('marksheet').hidden = true; $('mk-pic').onclick = null; st.task?.destroy(); localStorage.removeItem('tr.mk:' + key); res(v); };
    $('mk-list').onclick = (e) => { const b = e.target.closest('[data-i]'); if (b && !b.disabled) done(list[+b.dataset.i]); };
    $('mk-cancel').onclick = () => done(null);
    buttons(true, true); $('marksheet').hidden = false; // Do not send works from the first moment
    picture(bytes, key, st).then((n) => { if (st.over) return; $('mk-name').textContent = n ? st.line(1, n) : 'Received: ' + name + ' - this page could not be shown. Look at it in XPPen Notes first.'; buttons(n > 0, false); });
  });
  async function take() {
    const c = await caches.open(BOX);
    for (const key of await c.keys()) {
      const r = await c.match(key), name = decodeURIComponent(r.headers.get('x-name') || 'note.pdf'), bytes = new Uint8Array(await r.arrayBuffer());
      if (String.fromCharCode(...bytes.slice(0, 5)) !== '%PDF-') { await c.delete(key); toast('That was not a PDF. In XPPen Notes pick Share > Flat PDF.', 6000); continue; }
      const list = await known(), x = await pick(list, find(list, name), name, bytes, new URL(key.url).pathname);
      if (!x) { await c.delete(key); toast('Not sent. The note is still in XPPen Notes.', 5000); continue; }
      const job = await send(x, bytes); await c.delete(key); // safe in the outbox from here on
      if (!navigator.onLine) { toast('Offline: your notes go out by themselves when the wifi is back.', 5000); continue; }
      toast('Sending your notes on ' + x.item.name.replace(/\.pdf$/i, ''), 60000);
      try { await sendJob(job); toast('Your notes on ' + x.item.name.replace(/\.pdf$/i, '') + ' are sent to ' + (x.item.diary ? 'your Diary' : x.item.show), 6000); }
      catch (e) { toast('Your notes are kept and go out by themselves (' + e.message + ')', 6000); }
    }
    if (!V.open) renderList();
  }
  return { take };
})();

/* ---------------------------------------------------------------- send: flatten ink into the PDF, upload to 2 MY NOTES BACK */
let sending = false;
const diaryBar = () => { const it = V.item, d = !!it?.diary; $('todaily').hidden = !d; $('toep').hidden = !(d && it.show && it.show !== 'Personal'); $('todaily').classList.toggle('on', !!it?.toDaily); $('todaily').textContent = (it?.toDaily ? '✓ ' : '') + 'Daily'; };
$('todaily').onclick = async () => {
  const it = V.item; if (!it?.diary) return;
  it.toDaily = !it.toDaily; diaryBar(); await DB.put('kv', 'diary', { items: H.diary }); await DB.put('kv', 'diaryremote', { items: H.diaryRemote });
  await saveInkNow().catch(() => {});
  const m = (await DB.get('meta', it.id)) || {}; m.redo = new Date().toISOString(); await DB.put('meta', it.id, m); // saved again with the new choice when he leaves the page
  toast(it.toDaily ? 'This page goes to your Daily by itself, about 10 minutes after you stop writing.' : 'This page no longer goes to your Daily. Lines already there stay.', 4500);
};
$('toep').onclick = () => openSend();
$('send').onclick = async () => {
  if (!V.pages.length) return; if (!V.item.diary) return openSend();
  const it = V.item; if (sending) return;
  commitNeat(); hidePops();
  if (!inkCount()) { toast('Nothing written yet.'); return; }
  $('send').disabled = true;
  try { await saveInkNow(); if (!navigator.onLine) throw new Error('offline'); await Auto.now(it); toast('Saved to your Diary'); }
  catch (e) { console.warn('save', e); toast(e instanceof NeedSignIn ? 'Google is not connected on this pad. Your page is kept here.' : 'Kept on this pad. It saves by itself when the wifi is back.', 5000); }
  finally { $('send').disabled = false; }
};
const openSend = () => {
  if (!V.pages.length) return;
  commitNeat(); hidePops();
  const marked = V.pages.filter((pg) => hasInk(pg.i)).length, notes = Object.keys(V.ink.notes).length;
  sendEp = !!V.item.diary; $('send-ep').hidden = true; // in the diary this sheet only opens from the EP button
  sendDaily = !!(V.item.diary && V.item.toDaily); $('send-daily').hidden = true; // remembers his choice for this entry
  $('send-go').textContent = 'Send';
  if (V.item.diary) $('send-summary').innerHTML = (marked ? `<b>${marked}</b> ${marked === 1 ? 'page' : 'pages'} written. ` : 'Nothing written yet. ') + `A copy goes to <b>${esc(V.item.show)}</b> notes in EP.`;
  else $('send-summary').innerHTML = marked
    ? `<b>${marked}</b> ${marked === 1 ? 'page has' : 'pages have'} marks${notes ? `, <b>${notes}</b> typed ${notes === 1 ? 'note' : 'notes'}` : ''}.<br>${V.item.mirror ? `It goes to <b>${esc(V.item.show)}</b> in EP as notes on <b>${esc(V.item.name)}</b>. The file in the show folder is not changed.` : `It goes back as <b>${esc(V.item.name)}</b>.`}`
    : 'There are no marks on this file yet. Send it anyway?';
  $('send-progress').hidden = true; $('send-go').disabled = false; $('send-cancel').disabled = false;
  $('sendsheet').hidden = false;
};
let sendEp = false, sendDaily = false;
$('send-cancel').onclick = () => ($('sendsheet').hidden = true);
$('sendsheet').addEventListener('click', (e) => { if (e.target.id === 'sendsheet' && !$('send-go').disabled) $('sendsheet').hidden = true; });
$('send-go').onclick = async () => {
  const prog = $('send-progress'); prog.hidden = false; $('send-go').disabled = true; $('send-cancel').disabled = true; sending = true;
  try {
    if (!V.bytes || !V.pages.every((pg) => pg.vp)) { prog.textContent = 'Getting the full drawing first'; if (!V.pdfP) throw new Error('The full drawing is not on this pad yet'); await V.pdfP; if (!V.bytes || !V.pages.every((pg) => pg.vp)) throw new Error('The full drawing is not on this pad yet'); }
    prog.textContent = 'Putting your marks into the PDF';
    const item = V.item; let saved = true;
    try { await saveInkNow(); } catch { saved = false; }
    const inkAt = ((await DB.get('meta', item.id)) || {}).inkAt || new Date().toISOString();
    const bytes = await flatten();
    const job = { id: item.id, name: item.name, bytes, at: new Date().toISOString(), inkAt };
    if (item.diary) {
      prog.textContent = 'Reading your writing';
      job.diary = { diaryId: item.diaryId || item.id, show: item.show || 'Personal', topic: item.topic || '', heading: item.heading || '', toEp: sendEp && item.show !== 'Personal', toDaily: sendDaily };
      item.toDaily = sendDaily; await DB.put('kv', 'diary', { items: H.diary });
      job.text = (await paperText(item, bytes)).replace(/^date: .*$/m, (m) => m + '\nkind: ' + (item.topic || '') + '\ndiary: ' + (job.diary.toEp ? 'also in EP' : 'personal'));
    } else if (item.paper) { prog.textContent = 'Reading your writing for EP'; job.paper = { show: item.show, heading: item.heading || '', meet: isMeet(item) }; job.text = await paperText(item, bytes); }
    else if (item.mirror) { const t = item.name.replace(/\.pdf$/i, ''); job.name = 'NOTES - ' + item.name; job.paper = { show: item.show, heading: ((window.__trTestHead ? 'PAD TEST ' : '') + 'Notes on ' + t).slice(0, 100) }; job.text = mirrorText(item, job.paper.heading); }
    if (!saved) toast('Sending a copy now - the pad storage is full.', 5000);
    await DB.put('outbox', job.id, job);
    if (!navigator.onLine) { prog.textContent = 'Offline - it sends by itself when the wifi is back'; await sleep(1600); $('sendsheet').hidden = true; return; }
    prog.textContent = 'Sending';
    await sendJob(job);
    prog.textContent = item.diary ? 'Saved' : 'Sent';
    toast(item.diary ? 'Saved to your Diary' + (job.diary.toDaily ? ', in your Daily within 15 minutes' : '') + (job.diary.toEp ? ', sent to ' + item.show + ' in EP' : '') : 'Sent to 2 MY NOTES BACK');
    await sleep(700); $('sendsheet').hidden = true;
  } catch (e) {
    const queued = !!(await DB.get('outbox', V.item.id).catch(() => null)), kept = ((await DB.get('meta', V.item.id).catch(() => null)) || {}).inkCount === inkCount();
    prog.textContent = (e instanceof NeedSignIn ? 'Google is not connected on this pad' : e.message) + (queued ? '. It is saved and sends by itself when it can.' : kept ? '. Your marks are kept on this pad - press Send again.' : '. Keep this file open and press Send again.');
    $('send-go').disabled = false; $('send-cancel').disabled = false;
  } finally { sending = false; }
};
let uploading = Promise.resolve();
function sendJob(job) { const run = uploading.then(() => sendJobNow(job)); uploading = run.catch(() => {}); return run; }
const isDeleted = async (id) => ((await DB.get('kv', 'tomb')) || []).includes(id);
async function sendJobNow(job) {
  const cur = await DB.get('outbox', job.id); if (!cur || cur.at !== job.at) return; // already sent, or replaced by a newer send
  if (job.diary) {
    if (await isDeleted(job.diary.diaryId)) { await DB.del('outbox', job.id); return; }
    const it = findItem(job.id); // it may have waited for the wifi: the Daily switch as it stands now decides
    if (it) { job.diary.toDaily = !!it.toDaily; job.redo = ((await DB.get('meta', job.id)) || {}).redo; }
  }
  const F = await Drive.folders();
  if (job.diary) await Diary.save(job, F);
  else if (job.paper) {
    const props = { kind: 'paper', show: job.paper.show, heading: job.paper.heading.slice(0, 100), noteId: job.id };
    const dir = await Drive.subfolder(job.paper.show, F.back);
    await Drive.upload(job.name, job.bytes, dir, props);
    await Drive.upload(job.name.replace(/\.pdf$/i, '') + '.txt', new TextEncoder().encode(job.text || ''), dir, props, 'text/plain');
    if (!job.name.startsWith('NOTES - ')) try { await fileToShowFolder(job); } catch (e) { console.warn('show folder copy', e); } // a copy in the show's own Drive folder
  } else await Drive.upload(job.name, job.bytes, F.back, { reviewOf: job.id });
  await DB.delIf('outbox', job.id, (j) => j.at === job.at);
  if (job.diary && await isDeleted(job.diary.diaryId)) { const T = (await DB.get('kv', 'diarytxt')) || {}; delete T[job.diary.diaryId]; await DB.put('kv', 'diarytxt', T); return; } // deleted while it was going out: flushDeletes moves the copy
  const meta = (await DB.get('meta', job.id)) || {}, still = job.marked && meta.inkCount && !inkSent(meta); // marks made on the page here are not in a copy that came back from XPPen Notes
  meta.sentDone = new Date().toISOString(); meta.sentAt = meta.sentDone;
  if (still) meta.sentInkAt = meta.sentInkAt || '0'; // so they stay 'not sent'
  else if (!meta.sentInkAt || (job.inkAt || '') > meta.sentInkAt) meta.sentInkAt = job.inkAt || meta.sentDone;
  if (meta.redo && meta.redo === job.redo) delete meta.redo;
  await DB.put('meta', job.id, meta);
}
/* auto save for the diary (Renaldo 1 Jan 2027: "Auto save ???", "app is broken keep on bringing this screen up"): a page saves
 * itself when he leaves it, when the calendar comes up or when the screen goes off, never while the pen is writing. It works
 * from what the pad keeps, so a page left unsaved earlier is saved too. No screen and no pop-up: a failed try stays on the
 * pad as 'Saves by itself' and goes again. Only the diary: notes to a show still need his tap on Send. */
const Auto = (() => {
  let busy = null, again = false; const fail = new Map(); // id -> { n, at }: a page that will not save is tried less and less often, at least every 30 min
  const need = (m) => !!m && ((m.inkCount && !inkSent(m)) || (!!m.redo && !!m.inkCount));
  async function build(it) { // never to EP: that needs his tap
    const meta = (await DB.get('meta', it.id)) || {}, inkAt = meta.inkAt || new Date().toISOString(); // read before the ink: a stroke made meanwhile counts as new
    const ink = normInk(await DB.get('ink', it.id)), rec = await DB.get('files', it.id);
    if (!rec || !countInk(ink)) return null;
    const doc = await pdfjs.getDocument({ data: rec.bytes.slice(0), ...PDF_OPTS }).promise;
    try {
      const pages = [];
      for (let i = 1; i <= doc.numPages; i++) { const p = await doc.getPage(i), vp = p.getViewport({ scale: 1 }); pages.push({ i: i - 1, p, vp, w: vp.width, h: vp.height, label: String(i) }); }
      const src = { item: it, bytes: rec.bytes, pages, ink }, bytes = await flatten(src);
      const job = { id: it.id, name: it.name, bytes, at: new Date().toISOString(), inkAt, redo: meta.redo };
      job.diary = { diaryId: it.diaryId || it.id, show: it.show || 'Personal', topic: it.topic || '', heading: it.heading || '', toEp: false, toDaily: !!it.toDaily, auto: true };
      job.text = (await paperText(it, bytes, false, src)).replace(/^date: .*$/m, (m) => m + '\nkind: ' + (it.topic || '') + '\ndiary: ' + 'personal');
      return job;
    } finally { doc.destroy(); }
  }
  async function one(it) {
    await uploading;
    let q = await DB.get('outbox', it.id); // built already and only waiting for the wifi
    if (q?.diary?.toEp) { // his EP tap was for that copy only: it goes as it was, and what he wrote after it goes to his diary alone
      await sendJob(q); q = null; if (!need(await DB.get('meta', it.id))) return true;
    }
    const m = (await DB.get('meta', it.id)) || {};
    const job = q && q.inkAt === m.inkAt && q.redo === m.redo ? q : await build(it); if (!job) return false;
    if (!findItem(it.id)) return false; // deleted meanwhile
    await DB.put('outbox', job.id, job); await sendJob(job); return true;
  }
  const label = () => { const b = $('send'); if (V.open && V.item?.diary) b.textContent = busy === V.item.id ? 'Saving' : 'Save'; };
  async function run() {
    if (sending || !navigator.onLine) return; if (busy) { again = true; return; }
    busy = '-';
    try {
      do {
        again = false;
        for (const it of [...H.diary, ...H.diaryRemote]) {
          if (V.open && V.item?.id === it.id && !document.hidden && $('idle').hidden) continue; // he is writing on it
          if (!need(await DB.get('meta', it.id))) continue;
          const f = fail.get(it.id); if (f && Date.now() - f.at < Math.min(30, 2 ** f.n) * 60000) continue;
          busy = it.id; label();
          try { await one(it); fail.delete(it.id); } catch (e) { fail.set(it.id, { n: (f?.n || 0) + 1, at: Date.now() }); console.warn('auto save', it.name, e); if (e instanceof NeedSignIn || e instanceof TypeError || !navigator.onLine) return; }
        }
      } while (again);
    } finally { busy = null; label(); if (!V.open) { renderList(); applyUpdate(); } }
  }
  /** his own tap on Save: this page, now */
  async function now(it) {
    while (busy) await sleep(100);
    busy = it.id; label();
    try { await one(it); } finally { busy = null; label(); }
  }
  setInterval(() => { if (!V.open || !$('idle').hidden) run(); }, 60 * 1000);
  addEventListener('online', () => { if (!V.open) run(); });
  return { run, now, need, busy: () => !!busy };
})();
let flushing = false;
async function flushOutbox() {
  if (flushing || sending || !navigator.onLine) return; flushing = true;
  try {
    for (const id of await DB.keys('outbox')) {
      const job = await DB.get('outbox', id); if (!job) continue;
      try { await sendJob(job); if (!job.diary?.auto) toast('Sent ' + job.name); } catch (e) { break; }
    }
    if (!V.open) renderList();
  } finally { flushing = false; }
}
setInterval(flushOutbox, 5 * 60 * 1000);

/** the PDF drawing commands for one stroke; P maps page-view units to PDF user space */
function strokeOps(L, st, P, hlName) {
  const C = COLORS[st.c] || COLORS.red, ops = [];
  ops.push(L.pushGraphicsState(), L.setLineCap(L.LineCapStyle.Round), L.setLineJoin(L.LineJoinStyle.Round), L.setStrokingRgbColor(...C.rgb));
  const pts = st.p.length === 1 ? [st.p[0], [st.p[0][0] + 0.05, st.p[0][1], st.p[0][2]]] : st.p;
  const polyOps = (list, w) => { const a = P(list[0][0], list[0][1]); ops.push(L.setLineWidth(w), L.moveTo(a[0], a[1])); for (let k = 1; k < list.length; k++) { const b = P(list[k][0], list[k][1]); ops.push(L.lineTo(b[0], b[1])); } ops.push(L.stroke()); };
  if (st.t === 'hl') { ops.push(L.setGraphicsState(hlName)); polyOps(pts, st.w); }
  else if (st.t === 'box' || st.shape) { polyOps(pts, st.w); if (st.t === 'box' && st.done) polyOps(tickPts(st), st.w * 1.5); }
  else if (st.p.length === 1) polyOps(pts, st.w * wf(st.p[0][2]));
  else for (let k = 1; k < pts.length; k++) {
    const a = P(pts[k - 1][0], pts[k - 1][1]), b = P(pts[k][0], pts[k][1]);
    ops.push(L.setLineWidth(st.w * wf((pts[k - 1][2] + pts[k][2]) / 2)), L.moveTo(a[0], a[1]), L.lineTo(b[0], b[1]), L.stroke());
  }
  ops.push(L.popGraphicsState());
  return ops;
}
/** a full page is far more than 100,000 drawing commands: handed over in one call it ends in "Maximum call stack size exceeded" (1 Jan 2027, Save never worked on a long page) */
function pushOps(page, ops) { for (let i = 0; i < ops.length; i += 4000) page.pushOperators(...ops.slice(i, i + 4000)); }
async function flatten(V = viewState) { // V = the open page, or a page built from what the pad keeps (auto save)
  const L = await import('./vendor/pdf-lib.esm.min.js');
  let pdf;
  try { pdf = await L.PDFDocument.load(V.bytes.slice(0), { ignoreEncryption: true, updateMetadata: false }); }
  catch (e) { console.warn('pdf-lib could not read the file, sending pictures of the marked pages', e); return flattenLocked(L, 'The original PDF could not be edited', V); }
  if (pdf.isEncrypted) return flattenLocked(L, 'The original PDF is password-locked', V); // password-locked PDFs cannot take new drawing commands: send pictures of the marked pages
  const pages = pdf.getPages();
  const font = await pdf.embedFont(L.StandardFonts.Helvetica), bold = await pdf.embedFont(L.StandardFonts.HelveticaBold);
  const gs = pdf.context.register(pdf.context.obj({ Type: 'ExtGState', CA: HL_ALPHA, ca: HL_ALPHA, BM: 'Multiply' }));
  const noteList = [];
  for (const pg of V.pages) {
    const page = pages[pg.i]; if (!page) continue;
    const strokes = V.ink.pages[pg.i] || [], note = V.ink.notes[pg.i];
    if (!strokes.length && !note) continue;
    const P = (x, y) => pg.vp.convertToPdfPoint(x, y);
    let hlName = null; const ops = [];
    let t = performance.now(); // gives the pen a turn in between
    for (const st of strokes) { if (st.t === 'hl') hlName ||= page.node.newExtGState('TRhl', gs); for (const o of strokeOps(L, st, P, hlName)) ops.push(o); if (performance.now() - t > 30) { await sleep(0); t = performance.now(); } }
    pushOps(page, ops);
    if (note) {
      noteList.push({ label: pg.label, text: note });
      const tag = `NOTE ${noteList.length} - see last page`, size = Math.max(9, pg.w / 70);
      const tw = bold.widthOfTextAtSize(tag, size), pad = size * 0.5;
      const rot = page.getRotation().angle % 360;
      const o = P(pad, pad + size * 1.25);
      page.drawRectangle({ x: o[0], y: o[1], width: tw + pad * 2, height: size * 1.6, color: L.rgb(0.84, 0.17, 0.17), rotate: L.degrees(rot) });
      const t = P(pad * 2, pad + size * 0.95);
      page.drawText(tag, { x: t[0], y: t[1], size, font: bold, color: L.rgb(1, 1, 1), rotate: L.degrees(rot) });
    }
  }
  if (noteList.length) addNotesPage(pdf, L, font, bold, noteList, V.item.name);
  return await pdf.save({ useObjectStreams: false });
}
async function flattenLocked(L, why, V = viewState) {
  const pdf = await L.PDFDocument.create();
  const font = await pdf.embedFont(L.StandardFonts.Helvetica), bold = await pdf.embedFont(L.StandardFonts.HelveticaBold);
  const gs = pdf.context.register(pdf.context.obj({ Type: 'ExtGState', CA: HL_ALPHA, ca: HL_ALPHA, BM: 'Multiply' }));
  const noteList = [], marked = [];
  for (const pg of V.pages) {
    if (!V.ink.pages[pg.i]?.length && !V.ink.notes[pg.i]) continue;
    marked.push(pg.label);
    const k = Math.min(150 / 72, 3200 / Math.max(pg.w, pg.h)), vp = pg.p.getViewport({ scale: k });
    const cv = document.createElement('canvas'); cv.width = Math.round(vp.width); cv.height = Math.round(vp.height);
    const ctx = cv.getContext('2d', { alpha: false }); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height);
    await pg.p.render({ canvasContext: ctx, viewport: vp }).promise;
    const jpg = new Uint8Array(await (await new Promise((r) => cv.toBlob(r, 'image/jpeg', 0.88))).arrayBuffer()); cv.width = 0;
    const page = pdf.addPage([pg.w, pg.h]);
    page.drawImage(await pdf.embedJpg(jpg), { x: 0, y: 0, width: pg.w, height: pg.h });
    const P = (x, y) => [x, pg.h - y]; let hlName = null; const ops = [];
    for (const st of V.ink.pages[pg.i] || []) { if (st.t === 'hl') hlName ||= page.node.newExtGState('TRhl', gs); for (const o of strokeOps(L, st, P, hlName)) ops.push(o); }
    pushOps(page, ops);
    if (V.ink.notes[pg.i]) noteList.push({ label: pg.label, text: V.ink.notes[pg.i] });
  }
  noteList.unshift({ label: '-', text: why + ', so this copy holds only the marked pages: ' + marked.join(', ') + '.' });
  addNotesPage(pdf, L, font, bold, noteList, V.item.name);
  return await pdf.save({ useObjectStreams: false });
}
// Handwriting / OCR can hand back lookalike letters from other alphabets (Greek "ΟΚ", Cyrillic "ОК"),
// maths or full-width forms and accents: they look right on screen but print as "??" in the PDF font.
const LOOKALIKE = { 'Α':'A','Β':'B','Ε':'E','Ζ':'Z','Η':'H','Ι':'I','Κ':'K','Μ':'M','Ν':'N','Ο':'O','Ρ':'P','Τ':'T','Υ':'Y','Χ':'X',
  'α':'a','β':'b','ε':'e','ι':'i','κ':'k','ν':'v','ο':'o','ρ':'p','τ':'t','υ':'u','χ':'x','ω':'w','Ϲ':'C','ϲ':'c','ϳ':'j',
  'А':'A','В':'B','С':'C','Е':'E','Н':'H','І':'I','Ј':'J','К':'K','М':'M','О':'O','Р':'P','Ѕ':'S','Т':'T','Х':'X','У':'Y',
  'а':'a','в':'b','с':'c','е':'e','һ':'h','і':'i','ј':'j','к':'k','м':'m','н':'h','о':'o','р':'p','ѕ':'s','т':'t','у':'y','х':'x','ԁ':'d','ԛ':'q','ԝ':'w',
  'ℓ':'l','✓':'[x]','✔':'[x]','✗':'x','✘':'x','−':'-','‐':'-','‑':'-',' ':' ' };
const toLatin = (s) => [...String(s).normalize('NFKC').replace(/[​-‏⁠﻿]/g, '')].map((ch) => {
  if (LOOKALIKE[ch]) return LOOKALIKE[ch];
  if (ch.codePointAt(0) <= 0xFF || /[‘’“”–—•☐☑]/.test(ch)) return ch;
  const base = ch.normalize('NFKD').replace(/[̀-ͯ]/g, ''); return base && [...base].every((c) => c.codePointAt(0) <= 0x7E) ? base : ch;
}).join('');
const winAnsi = (s) => toLatin(s).replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/☐/g, '[ ]').replace(/☑/g, '[x]').replace(/[^\x20-\x7E\xA0-\xFF\u2022\n]/g, '?');
function addNotesPage(pdf, L, font, bold, notes, name) {
  const W = 595, H = 842, m = 48; let page = pdf.addPage([W, H]); let y = H - m;
  const line = (txt, f, size, color) => {
    if (y < m + size) { page = pdf.addPage([W, H]); y = H - m; }
    page.drawText(txt, { x: m, y: y - size, size, font: f, color }); y -= size * 1.45;
  };
  page.drawRectangle({ x: 0, y: H - 6, width: W, height: 6, color: L.rgb(0.29, 0.48, 0.55) });
  line('NOTES', bold, 22, L.rgb(0.06, 0.1, 0.14));
  line(winAnsi(name), font, 11, L.rgb(0.35, 0.37, 0.4));
  y -= 10;
  let n = 0;
  notes.forEach((nt) => {
    y -= 8; if (nt.label !== '-') line(`NOTE ${++n}  -  page ${winAnsi(nt.label)}`, bold, 13, L.rgb(0.84, 0.17, 0.17));
    for (const para of winAnsi(nt.text).split('\n')) {
      let cur = '';
      for (const word of para.split(/\s+/)) {
        const t = cur ? cur + ' ' + word : word;
        if (font.widthOfTextAtSize(t, 12) > W - m * 2 && cur) { line(cur, font, 12, L.rgb(0.06, 0.1, 0.14)); cur = word; } else cur = t;
      }
      line(cur, font, 12, L.rgb(0.06, 0.1, 0.14));
    }
  });
}

/* ---------------------------------------------------------------- paper: a new blank lined note for a show or a meeting */
let paperFor = '';
$('newnote').onclick = () => {
  const opts = [...H.shows.filter((s) => s.when <= 1).map((s) => s.key), 'MEETINGS'];
  if (!opts.includes(paperFor)) paperFor = '';
  $('paper-for').innerHTML = opts.map((o) => `<button type="button" data-for="${esc(o)}" class="${o === paperFor ? 'on' : ''}">${esc(o)}</button>`).join('');
  $('paper-head').value = ''; $('papersheet').hidden = false;
};
$('paper-for').addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; paperFor = b.dataset.for; $('paper-for').querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b)); });
$('paper-cancel').onclick = () => ($('papersheet').hidden = true);
$('papersheet').addEventListener('click', (e) => { if (e.target.id === 'papersheet') $('papersheet').hidden = true; });
$('paper-go').onclick = async () => {
  if (!paperFor) { toast('Pick a show or Meetings first', 2200); return; }
  const heading = toLatin($('paper-head').value).replace(/\s+/g, ' ').trim() || (paperFor === 'MEETINGS' ? 'Meeting' : 'Note');
  $('paper-head').blur();
  $('papersheet').hidden = true; newPaper(heading, paperFor);
};
/** a new pen page for a show or MEETINGS; Send puts it in 2 MY NOTES BACK/<show>/ where MSI and EP padNotesIntake pick it up */
window.__trTestPaper = (show) => newPaper('PAD TEST ' + new Date().toISOString().slice(11, 16), String(show)); // pad test only: always a PAD TEST page, EP skips those
async function newPaper(heading, show, extra = {}) {
  const bytes = await makePaper(heading, show, extra.pages || 3), d = new Date(), id = 'paper-' + d.getTime();
  const name = `${d.toISOString().slice(0, 10)} NOTE - ${show} - ${heading}`.replace(/[\\/:*?"<>|]+/g, '-').slice(0, 120) + '.pdf';
  const it = { id, name, show, heading, modified: d.toISOString(), size: bytes.byteLength, md5: '', paper: true, ...extra };
  await DB.put('files', id, { bytes, md5: '', name, at: Date.now() });
  H.paper.unshift(it); await DB.put('kv', 'paper', { items: H.paper }); H.items = withPaper(H.drive || []);
  openItem(it);
}
async function makePaper(heading, show, nPages = 3) {
  const L = await import('./vendor/pdf-lib.esm.min.js');
  const pdf = await L.PDFDocument.create();
  const font = await pdf.embedFont(L.StandardFonts.Helvetica), bold = await pdf.embedFont(L.StandardFonts.HelveticaBold);
  const W = 595.28, Hp = 841.89, m = 40, gap = 28, rule = L.rgb(0.74, 0.83, 0.89), ink = L.rgb(0.06, 0.1, 0.14), teal = L.rgb(0.18, 0.49, 0.57), red = L.rgb(0.93, 0.66, 0.66);
  const date = new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const h = winAnsi(heading), hs = Math.min(24, (W - 2 * m) / Math.max(1, bold.widthOfTextAtSize(h, 1)));
  for (let n = 0; n < nPages; n++) {
    const p = pdf.addPage([W, Hp]); let top;
    if (n === 0) {
      p.drawText(winAnsi(show), { x: m, y: Hp - m - 10, size: 11, font: bold, color: teal });
      p.drawText(h, { x: m, y: Hp - m - 40, size: hs, font: bold, color: ink });
      p.drawText(date, { x: m, y: Hp - m - 60, size: 11, font, color: ink });
      p.drawLine({ start: { x: m, y: Hp - m - 72 }, end: { x: W - m, y: Hp - m - 72 }, thickness: 1.4, color: teal });
      top = Hp - m - 72 - gap;
    } else {
      p.drawText(winAnsi(`${show}  -  ${heading}  -  page ${n + 1}`), { x: m, y: Hp - m - 10, size: 9, font, color: teal });
      top = Hp - m - 24 - gap;
    }
    p.drawLine({ start: { x: m + 36, y: top + gap }, end: { x: m + 36, y: m }, thickness: 0.7, color: red });
    for (let y = top; y > m; y -= gap) p.drawLine({ start: { x: m, y }, end: { x: W - m, y }, thickness: 0.6, color: rule });
  }
  pdf.setTitle(heading); pdf.setSubject(show);
  return new Uint8Array(await pdf.save());
}
/** the text twin EP reads: heading, show, date, his typed notes, then the writing read off each written page.
 *  Plain notes only - nothing in it is a to-do unless he ticked a box ("[x]") or typed one. */
/** the text twin for notes on a show-folder file: where the file is, which pages carry marks, his typed lines */
function mirrorText(item, heading) {
  const out = [`heading: ${heading}`, `show: ${item.show}`, `date: ${ymdL(new Date())}`, '', `File: ${item.where} / ${item.name.replace(/\.pdf$/i, '')}`];
  const marked = V.pages.filter((pg) => V.ink.pages[pg.i]?.length).map((pg) => pg.label || pg.i + 1);
  if (marked.length) out.push(`Pen marks on page ${marked.join(', ')} - see the PDF.`);
  const typed = Object.keys(V.ink.notes).sort((a, b) => a - b).map((k) => V.ink.notes[k]).filter(Boolean).join('\n');
  out.push(...toLatin(typed).replace(/☐/g, '[ ]').replace(/☑/g, '[x]').replace(/•/g, '-').split('\n').filter((l) => l.trim()));
  return out.join('\n') + '\n';
}
async function paperText(item, flatBytes, back = false, V = viewState) { // back = written in XPPen Notes: read every page
  const d = new Date(item.modified), ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const out = [`heading: ${item.heading || ''}`, `show: ${item.show}`, `date: ${ymd}`, ''];
  // typed lines: tick boxes as '[ ]' / '[x]' - EP turns ONLY '[x]' lines into a to-do, everything else stays note text
  const typed = back ? '' : Object.keys(V.ink.notes).sort((a, b) => a - b).map((k) => V.ink.notes[k]).filter(Boolean).join('\n');
  out.push(...toLatin(typed).replace(/☐/g, '[ ]').replace(/☑/g, '[x]').replace(/•/g, '-').split('\n').filter((l) => l.trim()));
  try {
    const doc = await pdfjs.getDocument({ data: flatBytes.slice(0), ...PDF_OPTS }).promise;
    for (const pg of back ? Array.from({ length: doc.numPages }, (_, i) => ({ i })) : V.pages) {
      if (!back && !(V.ink.pages[pg.i]?.length)) continue;
      const page = await doc.getPage(pg.i + 1), vp = page.getViewport({ scale: 2 });
      const cv = document.createElement('canvas'); cv.width = vp.width; cv.height = vp.height;
      await page.render({ canvasContext: cv.getContext('2d'), viewport: vp }).promise;
      const png = await new Promise((r) => cv.toBlob(r, 'image/png'));
      let txt = ''; try { txt = await Drive.ocr(png); } catch { await sleep(1500); try { txt = await Drive.ocr(png); } catch {} }
      // machine-read handwriting is never a to-do: no line of it may look like a ticked box
      txt = toLatin(txt || '').replace(/\[\s*[xX✓]\s*\]/g, '(x)').split('\n').map((l) => l.trim()).filter(Boolean)
        .filter((l) => !/^(MEETINGS|GENERAL)$/i.test(l) && !/^NOTE \d+ - see last page$/i.test(l) && !/^(Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day,? \d{1,2} \w+ \d{4}$/i.test(l) && !/ - page \d+$/.test(l) && l !== item.show && l !== item.heading).join('\n'); // the paper's own printing is not his writing
      if (txt) out.push('', `handwriting page ${pg.i + 1} (read by machine, check the PDF):`, txt);
    }
  } catch (e) { out.push('', '(the handwriting could not be read: ' + e.message + ')'); }
  return out.join('\n') + '\n';
}

/* ---------------------------------------------------------------- idle: the desk calendar */
/* ticks on the idle screen: kept on the pad first, sent as a small file, the server marks the line done in Tryfer Daily */
const Ticks = (() => {
  const HOLD = 5000, norm = (s) => String(s || '').replace(/^[^\p{L}\p{N}]+/u, '').trim().toLowerCase(), key = (title, date) => norm(title) + '|' + date;
  let timer = 0, sendingT = false, chain = Promise.resolve();
  const all = async () => (await DB.get('kv', 'ticks')) || [];
  const edit = (fn) => (chain = chain.then(async () => DB.put('kv', 'ticks', fn(await all()))).catch((e) => console.warn('ticks', e)));
  /** (event id, title, date) -> what he last did with that line on this pad */
  async function state() {
    const m = new Map(); for (const o of await all()) m.set(key(o.title, o.date), o);
    return (ev, title, date) => { const o = m.get(key(title, date)); return o?.done ? { done: true, fresh: Date.now() - o.ts < HOLD } : {}; };
  }
  async function toggle(ev, title, date) {
    const now = !!(await state())(ev, title, date).done, ts = Date.now();
    await edit((l) => [...l.filter((o) => ts - o.ts < 3 * 864e5), { opId: 't' + ts + '-' + Math.random().toString(36).slice(2, 7), ev, title, date, done: !now, ts }]);
    Idle.render(); clearTimeout(timer); timer = setTimeout(() => { flush(); if (Idle.on) Idle.render(); }, HOLD + 200);
  }
  /** everything not sent yet goes up in one file; a tick he takes back within 5 s never leaves the pad */
  async function flush() {
    if (sendingT || !navigator.onLine) return; sendingT = true;
    try {
      const ready = (await all()).filter((o) => !o.sent && Date.now() - o.ts >= HOLD); if (!ready.length) return;
      const last = new Map(); for (const o of ready) last.set(key(o.title, o.date), o);
      const before = new Map(); for (const o of await all()) if (o.sent) before.set(key(o.title, o.date), o.done);
      const ops = [...last.values()].filter((o) => o.done !== (before.get(key(o.title, o.date)) || false)).map(({ sent, ...o }) => o);
      if (ops.length) { await Drive.ensure(); const F = await Drive.folders(); await Drive.upload('ticks-' + Date.now() + '.json', new TextEncoder().encode(JSON.stringify({ ops })), await Drive.subfolder('_ticks', F.root), { kind: 'ticks' }, 'application/json'); }
      const ids = new Set(ready.map((o) => o.opId)); await edit((l) => l.map((o) => (ids.has(o.opId) ? { ...o, sent: true } : o)));
    } catch (e) { console.warn('ticks not sent, tried again with the next refresh', e); } finally { sendingT = false; }
  }
  addEventListener('online', flush);
  return { state, toggle, flush };
})();
const Idle = (() => {
  const IDLE_MS = (CONFIG.idleMinutes || 4) * 60 * 1000, REFRESH_MS = 5 * 60 * 1000, DAYS = 5;
  let lastInput = Date.now(), hiddenAt = 0, on = false, refreshT = 0, clockT = 0, wake = null;
  for (const t of ['pointerdown', 'keydown', 'wheel']) addEventListener(t, () => { lastInput = Date.now(); }, { capture: true, passive: true });
  const busy = () => sending || !$('notesheet').hidden || penDown || !!drawState;
  setInterval(() => { if (!on && Date.now() - lastInput > IDLE_MS && !busy() && !document.hidden) show(); }, 15000);
  addEventListener('pagehide', () => { if (V.open && V.inkReady) { commitNeat(); try { localStorage.setItem('tr.inkbak', JSON.stringify({ id: V.item.id, n: inkCount(), at: new Date().toISOString(), ink: V.ink })); } catch {} saveInkNow().catch(() => {}); } });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { hiddenAt = Date.now(); if (V.open) { commitNeat(); saveInkNow().then(Auto.run).catch(() => {}); } return; }
    const was = pairInfo()?.rt; if (was && was !== Drive.pairSeen) { Drive.pairSeen = was; }
    if (hiddenAt && Date.now() - hiddenAt > 60000) show(); // back on after the screen was off or he was in another app
  });
  $('idle').addEventListener('click', (e) => {
    if (e.target.closest('#idle-connect')) { connectGoogle(); return; }
    const t = e.target.closest('.tick'); if (t) { Ticks.toggle(t.dataset.ev, t.dataset.title, t.dataset.date); return; } // a tick never closes the screen
    hide();
  });

  const tfmt = (d) => d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const dayKey = (d) => d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
  function evDate(s) { return /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(s + 'T00:00:00') : new Date(s); }
  function clock() {
    const n = new Date();
    $('idle-time').textContent = tfmt(n);
    $('idle-date').textContent = n.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
  }
  function evRow(e, big) {
    const s = evDate(e.start), en = evDate(e.end), now = new Date();
    const past = !e.allDay && en < now, live = !e.allDay && s <= now && en > now;
    const when = e.allDay ? (e.own ? 'Any time' : 'All day') : tfmt(s) + (big ? '–' + tfmt(en) : '');
    if (big && e.own) { // his own line: a box to tick. Past and not ticked stays bright, it is still to do
      const name = e.title.replace(/^[^\p{L}\p{N}]+/u, '');
      return `<button type="button" class="ev tick ${e.done ? 'done' : ''} ${live && !e.done ? 'now' : ''}" role="checkbox" aria-checked="${!!e.done}" data-ev="${esc(e.own)}" data-title="${esc(name)}" data-date="${esc(e.day)}"><span class="box"></span><span class="ev-t">${esc(when)}</span><span class="ev-x"><b>${esc(name)}</b></span></button>`;
    }
    return `<div class="ev ${past ? 'past' : ''} ${live ? 'now' : ''}"><span class="ev-t">${esc(when)}</span><span class="ev-x"><b>${esc(e.title)}</b>${e.where && big ? `<i>${esc(e.where)}</i>` : ''}</span></div>`;
  }
  async function render() {
    clock();
    const cal = (await DB.get('kv', 'cal')) || null, today = dayKey(new Date());
    let calHtml = '';
    if (cal?.events) {
      const byDay = new Map();
      for (const e of cal.events) {
        const s = evDate(e.start), en = evDate(e.end);
        for (let d = new Date(s.getFullYear(), s.getMonth(), s.getDate()); d < en || dayKey(d) === dayKey(s); d.setDate(d.getDate() + 1)) {
          const k = dayKey(d); if (!byDay.has(k)) byDay.set(k, []); byDay.get(k).push(e); if (e.allDay === false) break;
        }
      }
      const iso = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10), T = await Ticks.state();
      // whole-day events, then the day by time, then his lines without a time, then what he ticked
      const rank = (e) => (e.done && !e.fresh ? 3 : e.own && e.allDay ? 2 : e.allDay ? 0 : 1);
      const todays = (byDay.get(today) || []).map((e) => (e.own ? { ...e, day: iso, ...T(e.own, e.title, iso) } : e)).map((e, i) => [rank(e), i, e]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((x) => x[2]);
      calHtml += `<section class="today"><h2>Today</h2>${todays.length ? todays.map((e) => evRow(e, true)).join('') : '<div class="ev none">Nothing in the calendar today.</div>'}</section>`;
      let next = '';
      for (let k = 1; k < DAYS; k++) {
        const d = new Date(); d.setDate(d.getDate() + k); const list = byDay.get(dayKey(d)) || [];
        next += `<div class="day"><h3>${esc(d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }))}</h3>${list.length ? list.slice(0, 5).map((e) => evRow(e, false)).join('') + (list.length > 5 ? `<div class="ev more">+${list.length - 5} more</div>` : '') : '<div class="ev none">Free</div>'}</div>`;
      }
      calHtml += `<section class="next">${next}</section>`;
      calHtml += `<div class="idle-upd">Calendar ${esc(cal.at ? 'updated ' + tfmt(new Date(cal.at)) : '')}${cal.err ? ' · ' + esc(cal.err) : ''}</div>`;
    } else {
      const off = cal?.why === 'off';
      calHtml = `<section class="today"><h2>Today</h2><div class="connect">${off ? 'The calendar is switched off in the Tryfer Google project.' : 'Your Tryfer calendar is not connected on this pad yet.'}
        ${off ? '' : '<br><button id="idle-connect" class="btn btn-send" type="button">Connect calendar</button>'}</div></section>`;
    }
    // files and alerts
    const outbox = (await DB.keys('outbox')).length;
    let waiting = 0, got = 0, fixed = 0; const shows = new Map(), recent = Date.now() - 7 * 864e5;
    for (const it of H.items) {
      const meta = (await DB.get('meta', it.id)) || {}, S = fileState(it, meta);
      if (!S.sent) { waiting++; shows.set(it.show, (shows.get(it.show) || 0) + 1); }
      if (S.got && !S.fixed && new Date(S.got) > recent) got++;
      if (S.fixed && new Date(S.fixed) > recent) fixed++;
    }
    const seen = localStorage.getItem('tr.seen') || '', fresh = H.items.filter((it) => seen && it.modified > seen).length;
    const alerts = [];
    if (!navigator.onLine) alerts.push('Offline - showing what is on this pad');
    if (outbox) alerts.push(`${outbox} ${outbox === 1 ? 'file' : 'files'} waiting to send`);
    if (fresh) alerts.push(`${fresh} new ${fresh === 1 ? 'file' : 'files'} since you last looked`);
    if (!pairInfo() && !DEV) alerts.push('Google is not connected on this pad');
    $('idle-files').innerHTML = `
      <div class="stat"><span class="n">${waiting}</span><span class="l">to review</span></div>
      <div class="stat"><span class="n">${got}</span><span class="l">notes received</span></div>
      <div class="stat"><span class="n">${fixed}</span><span class="l">fixed</span></div>
      <div class="shows">${[...shows.entries()].map(([s, n]) => `<span>${esc(s)} <b>${n}</b></span>`).join('')}</div>
      ${alerts.map((a) => `<div class="alert">${esc(a)}</div>`).join('')}`;
    const at = $('idle-cal').querySelector('.today')?.scrollTop || 0;
    $('idle-cal').innerHTML = calHtml;
    const list = $('idle-cal').querySelector('.today'); if (list) list.scrollTop = at;
  }
  async function pull() {
    try { if (navigator.onLine) { await Drive.ensure(); const drive = await Drive.listReview(); H.items = withPaper(drive); await DB.put('kv', 'list', { items: drive, at: new Date().toISOString() }); flushOutbox(); } } catch {}
    try {
      if (navigator.onLine) { const events = await Drive.calendar(14); await DB.put('kv', 'cal', { events, at: new Date().toISOString() }); if (H.tab === 'cal' && !V.open && !on) renderList(); }
    } catch (e) {
      const old = (await DB.get('kv', 'cal')) || {};
      if (e instanceof NeedCalendar || e instanceof NeedSignIn) { if (!old.events) await DB.put('kv', 'cal', { why: e.message }); }
      else await DB.put('kv', 'cal', { ...old, err: 'not refreshed - ' + (navigator.onLine ? 'Google did not answer' : 'offline') });
    }
    Ticks.flush(); if (on) render();
  }
  async function show() {
    if (on) return; on = true;
    if (V.open) { commitNeat(); saveInkNow().then(Auto.run).catch(() => {}); } else Auto.run();
    hidePops(); $('idle').hidden = false; render(); pull();
    clearInterval(refreshT); refreshT = setInterval(pull, REFRESH_MS);
    clearInterval(clockT); clockT = setInterval(clock, 20000);
    try { const b = await navigator.getBattery?.(); if (b?.charging && navigator.wakeLock) wake = await navigator.wakeLock.request('screen'); } catch {}
  }
  function hide() {
    if (!on) return; on = false; lastInput = Date.now();
    $('idle').hidden = true; clearInterval(refreshT); clearInterval(clockT);
    wake?.release?.().catch(() => {}); wake = null;
    localStorage.setItem('tr.seen', new Date().toISOString());
    if (!V.open) renderList();
  }
  if (/[?&#]idle/.test(location.href)) { history.replaceState(null, "", location.pathname); setTimeout(show, 400); } // opened by the pad idle watcher: go straight to the calendar
  return { show, hide, render, get on() { return on; } };
})();


/* ---------------------------------------------------------------- calendar tab: day / week, a pen page to plan a day or a show */
// Renaldo 21 Dec 2026: "review should be a tab but i should also be able to have like a ep and calender view to make notes and plan".
// Built on the idle calendar (same Google calendars, same saved copy). A plan page goes back through 2 MY NOTES BACK -> MSI ->
// EP padNotesIntake: a show's plan lands in that show's EP notes, a day plan in MEETINGS (one EP Inbox item). Nothing here writes to the calendar.
const Plan = (() => {
  let mode = ls0('tr.calmode', 'week'), day = 0, pulling = false, pulledAt = 0;
  const tfmt = (d) => d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  const dayKey = (d) => d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
  const evDate = (s) => (/^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(s + 'T00:00:00') : new Date(s));
  const dayAt = (k) => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + k); return d; };
  const long = (d) => d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
  const short = (d) => d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  /** the show an event belongs to: a show folder name in its title (Pad Test never) */
  function showOf(title) {
    const t = normN(title);
    const s = H.shows.find((x) => x.key !== 'MEETINGS' && !/^pad test$/i.test(x.key) && [x.key, x.pad].some((n) => n && t.includes(normN(n))));
    return s ? s.key : '';
  }
  function byDay(events) {
    const m = new Map();
    for (const e of events || []) {
      const s = evDate(e.start), en = evDate(e.end);
      for (let d = new Date(s.getFullYear(), s.getMonth(), s.getDate()); d < en || dayKey(d) === dayKey(s); d.setDate(d.getDate() + 1)) {
        const k = dayKey(d); if (!m.has(k)) m.set(k, []); m.get(k).push(e); if (!e.allDay) break;
      }
    }
    return m;
  }
  function evHtml(e, k, i) {
    const s = evDate(e.start), en = evDate(e.end), now = new Date(), show = showOf(e.title);
    const past = !e.allDay && en < now, live = !e.allDay && s <= now && en > now;
    return `<button class="cev ${past ? 'past' : ''} ${live ? 'now' : ''}" data-plan="ev" data-k="${k}" data-i="${i}" type="button">
      <span class="ev-t">${esc(e.allDay ? 'All day' : tfmt(s) + '–' + tfmt(en))}</span>
      <span class="ev-x"><b>${esc(e.title)}</b>${e.where ? `<i>${esc(e.where)}</i>` : ''}</span>
      <span class="cev-go">${show ? esc(show) + ' plan' : 'Plan'}</span></button>`;
  }
  async function render() {
    setTabs();
    const cal = (await DB.get('kv', 'cal')) || {}, m = byDay(cal.events), list = $('list');
    if (H.tab !== 'cal') return;
    if (Date.now() - pulledAt > 5 * 60000) pull();
    let html = `<div class="calbar"><div class="seg"><button data-plan="mode" data-m="day" class="${mode === 'day' ? 'on' : ''}" type="button">Day</button><button data-plan="mode" data-m="week" class="${mode === 'week' ? 'on' : ''}" type="button">Week</button></div>`;
    if (mode === 'day') html += `<div class="calnav"><button data-plan="prev" type="button" ${day <= 0 ? 'disabled' : ''} aria-label="Day before">&#8249;</button><span>${esc(day === 0 ? 'Today' : day === 1 ? 'Tomorrow' : short(dayAt(day)))}</span><button data-plan="next" type="button" ${day >= 13 ? 'disabled' : ''} aria-label="Next day">&#8250;</button></div>`;
    html += '</div>';
    if (!cal.events) {
      html += `<div class="empty"><b>The calendar is not on this pad yet.</b><br>${cal.why === 'off' ? 'The calendar is switched off in the Tryfer Google project.' : 'It loads with wifi once Google is connected.'}</div>`;
      list.innerHTML = html; return;
    }
    if (mode === 'day') {
      const d = dayAt(day), evs = m.get(dayKey(d)) || [];
      html += `<div class="group-head"><h2>${esc(long(d))}</h2><span class="count">${evs.length ? evs.length + ' in the calendar' : 'free'}</span></div>`;
      html += `<button class="planbtn" data-plan="day" data-k="${day}" type="button">Write a plan for ${esc(day === 0 ? 'today' : short(d))}</button>`;
      html += evs.map((e, i) => evHtml(e, day, i)).join('') || '<div class="empty">Nothing in the calendar.</div>';
    } else {
      for (let k = 0; k < 7; k++) {
        const d = dayAt(k), evs = m.get(dayKey(d)) || [];
        html += `<div class="wday ${k === 0 ? 'today' : ''}"><button class="wday-h" data-plan="open" data-k="${k}" type="button"><b>${esc(k === 0 ? 'Today' : d.toLocaleDateString('en-GB', { weekday: 'long' }))}</b><span>${esc(d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }))}</span></button>
          <div class="wday-ev">${evs.length ? evs.slice(0, 4).map((e, i) => evHtml(e, k, i)).join('') + (evs.length > 4 ? `<button class="cev more" data-plan="open" data-k="${k}" type="button">+${evs.length - 4} more</button>` : '') : '<div class="cev free">Free</div>'}</div>
          <button class="wday-plan" data-plan="day" data-k="${k}" type="button">Plan</button></div>`;
      }
    }
    html += `<div class="idle-upd calupd">Calendar ${esc(cal.at ? 'updated ' + tfmt(new Date(cal.at)) : '')}${cal.err ? ' · ' + esc(cal.err) : ''}. A plan page goes back with Send notes: a show plan into that show's EP notes, a day plan into EP as one note.</div>`;
    list.innerHTML = html;
  }
  async function pull() {
    if (pulling || !navigator.onLine) return; pulling = true; pulledAt = Date.now();
    try { const events = await Drive.calendar(14); await DB.put('kv', 'cal', { events, at: new Date().toISOString() }); if (H.tab === 'cal' && !V.open) render(); }
    catch (e) {
      const old = (await DB.get('kv', 'cal')) || {};
      if (e instanceof NeedCalendar || e instanceof NeedSignIn) { if (!old.events) { await DB.put('kv', 'cal', { why: e.message }); if (H.tab === 'cal' && !V.open) render(); } }
    } finally { pulling = false; }
  }
  $('list').addEventListener('click', async (e) => {
    if (H.tab !== 'cal') return;
    const b = e.target.closest('[data-plan]'); if (!b) return;
    const a = b.dataset.plan;
    if (a === 'mode') { mode = b.dataset.m; localStorage.setItem('tr.calmode', mode); if (mode === 'day') day = 0; return render(); }
    if (a === 'prev') { day = Math.max(0, day - 1); return render(); }
    if (a === 'next') { day = Math.min(13, day + 1); return render(); }
    if (a === 'open') { mode = 'day'; day = +b.dataset.k; localStorage.setItem('tr.calmode', mode); render(); $('list').scrollTop = 0; return; }
    const d = dayAt(+b.dataset.k);
    if (a === 'day') return newPaper('Plan ' + short(d), 'MEETINGS', { planDay: ymdL(d) });
    if (a === 'ev') {
      const cal = (await DB.get('kv', 'cal')) || {}, ev = (byDay(cal.events).get(dayKey(d)) || [])[+b.dataset.i]; if (!ev) return;
      const show = showOf(ev.title);
      return newPaper(toLatin(`Plan ${short(d)} - ${ev.title}`).replace(/\s+/g, ' ').slice(0, 70), show || 'MEETINGS', { planDay: ymdL(d) });
    }
  });
  return { render, pull };
})();


/* ---------------------------------------------------------------- EP tab: each live show's to-dos and notes, read only */
// EP stays frozen: tools/epsnap.py on the Surface copies EP's live shows (no money) into Drive "Tryfer Pad/_ep/ep-snapshot.json"
// every 5 min. Nothing here ticks or changes EP. "Pen note for EP" makes a lined page; Send puts it in
// 2 MY NOTES BACK/<EP project name>/ and EP padNotesIntake adds it to that show's notes (exact project name match).
const EpView = (() => {
  let sel = ls0('tr.epshow', ''), pulling = false, pulledAt = 0, err = '';
  const dfmt = (s) => { if (!s) return ''; const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(s) ? s + 'T00:00:00' : s); return isNaN(d) ? s : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }); };
  async function pull() {
    if (pulling || !navigator.onLine) return; pulling = true; pulledAt = Date.now();
    try {
      const F = await Drive.folders();
      if (!F.ep) { F.ep = await Drive.folder('_ep', F.root); if (F.ep) await DB.put('kv', 'folders', F); }
      if (!F.ep) throw new Error('The EP copy is not in Drive yet.');
      const f = (await Drive.json('/files?q=' + Drive.q(`name='ep-snapshot.json' and '${F.ep}' in parents and trashed=false`) + '&fields=files(id,modifiedTime)')).files?.[0];
      if (!f) throw new Error('The EP copy is not in Drive yet.');
      const snap = await (await Drive.fetch(DRIVE + '/files/' + f.id + '?alt=media')).json();
      await DB.put('kv', 'ep', snap); err = '';
      if (JSON.stringify(snap.folders || []) !== JSON.stringify(H.epFolders)) { H.epFolders = snap.folders || []; H.items = withPaper(H.drive || []); if (H.tab === 'shows' && !V.open) renderList(); }
    } catch (e) { err = e instanceof NeedSignIn ? 'Google is not connected on this pad' : e.message; }
    finally { pulling = false; if (H.tab === 'ep' && !V.open) render(); }
  }
  async function render() {
    setTabs();
    const snap = await DB.get('kv', 'ep'), list = $('list');
    if (H.tab !== 'ep') return;
    if (Date.now() - pulledAt > 5 * 60000) pull();
    if (!snap?.shows?.length) { list.innerHTML = `<div class="empty"><b>${pulling ? 'Loading EP.' : 'EP is not on this pad yet.'}</b><br>${esc(err || 'It loads with wifi.')}</div>`; return; }
    if (!snap.shows.some((s) => s.name === sel)) sel = snap.shows[0].name;
    const S = snap.shows.find((s) => s.name === sel);
    let html = '<div class="folders sm">' + snap.shows.map((s) => `<button class="folder ${s.name === sel ? 'on' : ''}" data-ep="show" data-n="${esc(s.name)}" type="button"><span class="fico"></span><span class="fname">${esc(s.name)}</span><span class="fn">${(s.todos || []).length || ''}</span></button>`).join('') + '</div>';
    const when = [dfmt(S.showDate), S.showEndDate && S.showEndDate !== S.showDate ? dfmt(S.showEndDate) : ''].filter(Boolean).join(' – ');
    html += `<div class="group-head"><h2>${esc(S.name)}</h2><span class="count">${esc(S.status)}</span></div>
      <div class="ep-meta">${[when, S.venue, S.client].filter(Boolean).map(esc).join(' · ')}</div>
      <button class="planbtn" data-ep="note" type="button">Pen note for EP</button>`;
    const todos = S.todos || [];
    html += `<div class="ep-h">To-dos <span>${todos.length}</span></div>`;
    html += todos.length ? todos.map((t) => `<div class="ep-todo"><span class="box"></span><span class="tx">${esc(t.text)}</span>${t.due ? `<span class="due">${esc(dfmt(t.due))}</span>` : ''}</div>`).join('') : '<div class="ep-none">No open to-dos.</div>';
    html += `<div class="ep-h">Notes</div>`;
    html += S.notes ? `${S.notesCut ? '<div class="ep-none">Newest part - the rest is in EP.</div>' : ''}<div class="ep-notes">${esc(S.notes)}</div>` : '<div class="ep-none">No notes yet.</div>';
    html += `<div class="idle-upd calupd">Read only - tick and change things in EP. EP copy from ${esc(snap.at ? fmtDate(snap.at) : '')}${err ? ' · ' + esc(err) : ''}.</div>`;
    list.innerHTML = html;
  }
  $('list').addEventListener('click', (e) => {
    if (H.tab !== 'ep') return;
    const b = e.target.closest('[data-ep]'); if (!b) return;
    if (b.dataset.ep === 'show') { sel = b.dataset.n; localStorage.setItem('tr.epshow', sel); render(); $('list').scrollTop = 0; return; }
    if (b.dataset.ep === 'note') newPaper('EP note ' + new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }), sel, { ep: true });
  });
  return { render, pull, ago: () => Date.now() - pulledAt };
})();

/* ---------------------------------------------------------------- his pages in the show's own Drive folder */
// A sent meeting page goes to "<show folder>/Meeting notes", any other page to "<show folder>/Notes" - the same file is
// updated on every resend. Never into a folder anyone outside tryfer.co.za can open (ADSW is shared with George).
const sharedCache = new Map();
async function sharedOutside(folder) {
  if (sharedCache.has(folder)) return sharedCache.get(folder);
  let out = true;
  try {
    const r = await Drive.json('/files/' + folder + '/permissions?supportsAllDrives=true&fields=permissions(type,emailAddress,domain)');
    out = (r.permissions || []).some((p) => p.type === 'anyone' || (p.type === 'domain' && p.domain !== 'tryfer.co.za') || ((p.type === 'user' || p.type === 'group') && !/@tryfer\.co\.za$/i.test(p.emailAddress || '')));
  } catch { out = true; }
  sharedCache.set(folder, out); return out;
}
async function fileToShowFolder(job) {
  const ep = (H.epFolders || []).find((f) => f.name === job.paper.show);
  if (!ep?.folder || /shared/i.test(ep.status || '') || await sharedOutside(ep.folder)) return;
  const dir = await Drive.sharedSub(job.paper.meet ? 'Meeting notes' : 'Notes', ep.folder);
  const have = (await Drive.findAll(`'${dir}' in parents and appProperties has { key='noteId' and value='${job.id}' }`))[0];
  if (have) {
    const r = await Drive.fetch('https://www.googleapis.com/upload/drive/v3/files/' + have.id + '?uploadType=media&supportsAllDrives=true', { method: 'PATCH', headers: { 'Content-Type': 'application/pdf' }, body: new Blob([job.bytes], { type: 'application/pdf' }) });
    if (!r.ok) throw new Error('show folder update ' + r.status);
  } else {
    const name = (ymdL(new Date()) + ' ' + (job.paper.heading || 'Note')).replace(/[\\/:*?"<>|]+/g, '-').slice(0, 110) + '.pdf';
    await Drive.upload(name, job.bytes, dir, { kind: 'padnote', noteId: job.id, show: job.paper.show.slice(0, 90) });
  }
}

/* ---------------------------------------------------------------- delete: his own pages and diary entries */
// Renaldo 21 Dec 2026: "I should be able to delete notes and shit myself". Gone from every device's list at once;
// the Drive copies move to a Deleted folder (Tryfer Pad/Deleted, or z_deleted in a show folder) - never thrown away.
const canDelete = (it) => !!(it && (it.paper || it.diary));
$('del').onclick = () => {
  const it = V.item; if (!canDelete(it)) return;
  $('del-summary').innerHTML = `Delete <b>${esc(it.heading || it.name.replace(/\.pdf$/i, ''))}</b>?<br>It goes off this pad and out of your lists. Copies in Drive move to a Deleted folder.${it.diary ? '' : ' Anything EP already took in stays in EP.'}`;
  $('delsheet').hidden = false;
};
$('del-cancel').onclick = () => ($('delsheet').hidden = true);
$('delsheet').addEventListener('click', (e) => { if (e.target.id === 'delsheet') $('delsheet').hidden = true; });
$('del-go').onclick = async () => {
  const it = V.item; $('delsheet').hidden = true; if (!canDelete(it)) return;
  V.inkReady = false; clearTimeout(saveT); // closing must not save the deleted page's marks again
  const d = it.diary ? { key: 'diaryId', val: it.diaryId || it.id } : { key: 'noteId', val: it.id };
  const ids = it.diary ? [...H.diary, ...H.diaryRemote].filter((x) => (x.diaryId || x.id) === d.val).map((x) => x.id) : [it.id];
  H.paper = H.paper.filter((x) => !ids.includes(x.id)); H.diary = H.diary.filter((x) => !ids.includes(x.id)); H.diaryRemote = H.diaryRemote.filter((x) => !ids.includes(x.id));
  await DB.put('kv', 'paper', { items: H.paper }); await DB.put('kv', 'diary', { items: H.diary }); await DB.put('kv', 'diaryremote', { items: H.diaryRemote });
  for (const id of ids) for (const st of ['files', 'ink', 'meta', 'outbox']) await DB.del(st, id).catch(() => {});
  const q = (await DB.get('kv', 'deletes')) || []; q.push(d); await DB.put('kv', 'deletes', q);
  const tomb = (await DB.get('kv', 'tomb')) || []; tomb.push(d.val); await DB.put('kv', 'tomb', tomb.slice(-500)); // never comes back from a Drive list
  H.items = withPaper(H.drive || []); history.back(); toast('Deleted');
  flushDeletes();
};
let deleting = false;
async function flushDeletes() { // move the Drive copies of deleted pages into Deleted folders
  if (deleting || !navigator.onLine) return; deleting = true;
  try {
    await uploading; // a page still going out must be in Drive before its copies are moved
    for (;;) {
      const q = (await DB.get('kv', 'deletes')) || []; if (!q.length) break;
      const d = q[0], F = await Drive.folders();
      for (const f of await Drive.findAll(`appProperties has { key='${d.key}' and value='${d.val}' }`)) {
        const from = (f.parents || [])[0]; if (!from) continue;
        const to = f.driveId ? await Drive.sharedSub('z_deleted', from) : (F.deleted ||= await Drive.subfolder('Deleted', F.root));
        if (to !== from) await Drive.move(f.id, from, to);
      }
      await DB.put('kv', 'folders', F); await DB.put('kv', 'deletes', ((await DB.get('kv', 'deletes')) || []).slice(1));
    }
  } catch (e) { console.warn('delete: Drive copies not moved yet', e); }
  finally { deleting = false; }
}
setInterval(flushDeletes, 5 * 60 * 1000);

/* ---------------------------------------------------------------- diary: ideas and plans, his own (Renaldo 21 Dec 2026) */
// One entry = a pen page + its .txt twin in Drive "Tryfer Pad/3 DIARY/". Only he sees it. It goes to a show's EP notes
// only when he taps "Also put it in EP" on Save ("I will send to EP if needed or personal"). The list shows what still
// matters: the last 14 days and entries about a live show; the rest is under Archive, never deleted.
const Diary = (() => {
  const KINDS = ['Idea', 'Plan', 'People', 'Admin'];
  let pulledAt = 0, pulling = false, err = '', dFor = 'Personal', dKind = '';
  const liveShow = (show) => show !== 'Personal' && !!(H.epFolders || []).find((f) => f.name === show && f.live);
  const active = (it) => (it.modified || '') > new Date(Date.now() - 14 * 864e5).toISOString() || liveShow(it.show);
  const texts = async () => (await DB.get('kv', 'diarytxt')) || {};
  function all() { // entries made on this device first, then entries saved from another device
    const mine = new Set(H.diary.map((d) => d.diaryId || d.id));
    return [...H.diary, ...H.diaryRemote.filter((r) => !mine.has(r.diaryId))].sort((a, b) => (b.modified || '').localeCompare(a.modified || ''));
  }
  async function pull() {
    if (pulling || !navigator.onLine) return; pulling = true; err = '';
    try {
      const dir = await Drive.diaryFolder(), files = await Drive.children(dir), T = await texts();
      const newest = (m, f) => { const k = f.appProperties.diaryId; if (!m.has(k) || f.modifiedTime > m.get(k).modifiedTime) m.set(k, f); };
      const pdfs = new Map(), txts = new Map();
      const tomb = new Set((await DB.get('kv', 'tomb')) || []);
      for (const f of files) if ((f.appProperties || {}).kind === 'diary' && f.appProperties.diaryId && !tomb.has(f.appProperties.diaryId)) newest(f.mimeType === 'application/pdf' ? pdfs : txts, f);
      for (const [k, f] of txts) if (T[k]?.id !== f.id) T[k] = { id: f.id, text: await (await Drive.fetch(DRIVE + '/files/' + f.id + '?alt=media')).text() };
      H.diaryRemote = [...pdfs.values()].map((f) => { const ap = f.appProperties; return { id: f.id, name: f.name, md5: f.md5Checksum || '', size: +f.size || 0, modified: f.modifiedTime, show: ap.show || 'Personal', topic: ap.topic || '', heading: ap.heading || '', diaryId: ap.diaryId, toDaily: ap.daily === '1', diary: true, remote: true }; });
      await DB.put('kv', 'diarytxt', T); await DB.put('kv', 'diaryremote', { items: H.diaryRemote });
      pulledAt = Date.now();
    } catch (e) { err = e instanceof NeedSignIn ? 'Google is not connected on this device' : e.message; }
    finally { pulling = false; if (H.tab === 'diary' && !V.open) renderRes(); }
  }
  /** Save: the page + its text into 3 DIARY; the older save of the same entry moves to 3 DIARY/z_old (never deleted) */
  async function save(job, F) {
    const D = job.diary, dir = await Drive.diaryFolder();
    const props = { kind: 'diary', diaryId: D.diaryId, show: D.show.slice(0, 90), topic: D.topic, heading: D.heading.slice(0, 90), daily: D.toDaily ? '1' : '0', ...(D.auto ? { auto: '1' } : {}) }; // daily 1 = EP-Runners padDiaryDaily puts it in his Daily
    const a = await Drive.upload(job.name, job.bytes, dir, props);
    const b = await Drive.upload(job.name.replace(/\.pdf$/i, '') + '.txt', new TextEncoder().encode(job.text || ''), dir, props, 'text/plain');
    const T = await texts(); T[D.diaryId] = { id: b.id, text: job.text || '' }; await DB.put('kv', 'diarytxt', T);
    try {
      const older = (await Drive.children(dir)).filter((f) => f.appProperties?.diaryId === D.diaryId && f.id !== a.id && f.id !== b.id);
      if (older.length) {
        const zold = await Drive.subfolder('z_old', dir);
        for (const f of older) await Drive.fetch(DRIVE + '/files/' + f.id + '?addParents=' + zold + '&removeParents=' + dir + '&fields=id', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      }
    } catch (e) { console.warn('diary: older save not moved', e); }
    if (D.toEp) { // his choice on Save: the same page also goes to that show's notes in EP (padNotesIntake)
      const ep = await Drive.subfolder(D.show, F.back), heading = (D.heading + ' - from the diary').slice(0, 100); // keeps a PAD TEST heading first, so EP skips tests
      const pp = { kind: 'paper', show: D.show, heading, noteId: job.id }, name = job.name.replace(/ DIARY - /, ' NOTE - ');
      await Drive.upload(name, job.bytes, ep, pp);
      await Drive.upload(name.replace(/\.pdf$/i, '') + '.txt', new TextEncoder().encode((job.text || '').replace(/^heading: .*$/m, 'heading: ' + heading)), ep, pp, 'text/plain');
    }
  }
  async function newEntry(heading, show, topic) {
    const d = new Date(), id = 'diary-' + d.getTime();
    const bytes = await makePaper(heading, show === 'Personal' ? 'DIARY' : 'DIARY - ' + show, 3);
    const name = `${ymdL(d)} DIARY - ${show} - ${heading}`.replace(/[\\/:*?"<>|]+/g, '-').slice(0, 120) + '.pdf';
    const it = { id, diaryId: id, name, show, topic, heading, modified: d.toISOString(), size: bytes.byteLength, md5: '', diary: true };
    await DB.put('files', id, { bytes, md5: '', name, at: Date.now() });
    H.diary.unshift(it); await DB.put('kv', 'diary', { items: H.diary });
    openItem(it);
  }
  window.__trTestDiary = (show) => newEntry('PAD TEST ' + new Date().toISOString().slice(11, 16), show || 'Personal', 'Idea'); // pad test only
  async function render() {
    setTabs(); if (H.tab !== 'diary') return;
    if (Date.now() - pulledAt > 5 * 60000) pull();
    $('list').innerHTML = `<div class="diarybar"><button class="planbtn" id="dnew" type="button">New entry</button><input id="dq" class="dsearch" type="search" placeholder="Search the diary" autocomplete="off" value="${esc(H.dq)}"></div><div id="dres"></div>`;
    await renderRes();
  }
  async function renderRes() {
    const box = $('dres'); if (H.tab !== 'diary' || !box) return;
    const T = await texts(), outbox = new Set(await DB.keys('outbox'));
    const items = all(), act = items.filter(active), arch = items.filter((i) => !active(i));
    const shows = [...new Set(act.map((i) => i.show))].sort((a, b) => (a === 'Personal' ? -1 : b === 'Personal' ? 1 : a.localeCompare(b)));
    if (H.dsel !== 'All' && H.dsel !== 'Archive' && !shows.includes(H.dsel)) H.dsel = 'All';
    const q = H.dq.toLowerCase().trim();
    const hay = (i) => [i.heading, i.show, i.topic, T[i.diaryId || i.id]?.text || ''].join(' ').toLowerCase();
    let pool, title;
    if (q) { pool = items.filter((i) => hay(i).includes(q)); title = 'Found'; }
    else if (H.dsel === 'Archive') { pool = arch; title = 'Archive'; }
    else if (H.dsel === 'All') { pool = act; title = 'Diary'; }
    else { pool = act.filter((i) => i.show === H.dsel); title = H.dsel; }
    const chip = (v, label, n) => `<button class="folder ${H.dsel === v && !q ? 'on' : ''}" data-dsel="${esc(v)}" type="button"><span class="fname">${esc(label)}</span><span class="fn">${n || ''}</span></button>`;
    let html = '<div class="folders sm">' + chip('All', 'All', act.length) + shows.map((s) => chip(s, s, act.filter((i) => i.show === s).length)).join('') + (arch.length ? chip('Archive', 'Archive', arch.length) : '') + '</div>';
    html += `<div class="group-head"><h2>${esc(title)}</h2><span class="count">${pool.length}</span></div>`;
    if (!items.length) html += '<div class="empty"><b>No diary entries yet.</b><br>Tap New entry and write. It gets the date by itself and only you see it.</div>';
    else if (!pool.length) html += `<div class="empty">${q ? 'Nothing in the diary has those words.' : 'Nothing here.'}</div>`;
    for (const it of pool) {
      const m = (await DB.get('meta', it.id)) || {}, txt = (T[it.diaryId || it.id]?.text || '').split('\n').filter((l) => l.trim() && !/^(heading|show|date|kind|diary):|^handwriting page \d+/i.test(l) && !['diary', normN('DIARY - ' + it.show).trim(), normN(it.heading).trim()].includes(normN(l).trim())).join(' ');
      const chips = [`<span class="chip show">${esc(it.show)}</span>`];
      if (it.topic) chips.push(`<span class="chip">${esc(it.topic)}</span>`);
      if (it.toDaily) chips.push('<span class="chip sent">Daily</span>');
      if (outbox.has(it.id)) chips.push('<span class="chip wait">Waiting to save</span>');
      else if (m.inkCount && !inkSent(m)) chips.push('<span class="chip wait">Saves by itself</span>');
      html += `<button class="item" data-id="${esc(it.id)}" type="button"><span class="pdf paper ${m.inkCount ? 'has-ink' : ''}"></span><span class="main"><div class="name">${esc(it.heading || 'Diary')}</div>
        <div class="meta">${esc(fmtDate(it.modified))}</div>${txt ? `<div class="snip">${esc(txt.slice(0, 160))}</div>` : ''}<div class="chips">${chips.join('')}</div></span></button>`;
    }
    html += `<div class="idle-upd calupd">Only you see your diary. It saves by itself. It goes to your Daily or to EP only when you tap that button on the page. Older than 14 days and not about a live show = Archive.${err ? ' · ' + esc(err) : ''}</div>`;
    box.innerHTML = html;
  }
  function openSheet() {
    const opts = ['Personal', ...H.shows.filter((s) => s.when <= 1 && s.key !== 'MEETINGS' && !/^pad test$/i.test(s.key)).map((s) => s.key)];
    if (!opts.includes(dFor)) dFor = 'Personal';
    $('diary-for').innerHTML = opts.map((o) => `<button type="button" data-v="${esc(o)}" class="${o === dFor ? 'on' : ''}">${esc(o)}</button>`).join('');
    $('diary-kind').innerHTML = KINDS.map((o) => `<button type="button" data-v="${esc(o)}" class="${o === dKind ? 'on' : ''}">${esc(o)}</button>`).join('');
    $('diary-head').value = ''; $('diarysheet').hidden = false;
  }
  $('diary-for').addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; dFor = b.dataset.v; $('diary-for').querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b)); });
  $('diary-kind').addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; dKind = dKind === b.dataset.v ? '' : b.dataset.v; $('diary-kind').querySelectorAll('button').forEach((x) => x.classList.toggle('on', x.dataset.v === dKind)); });
  $('diary-cancel').onclick = () => ($('diarysheet').hidden = true);
  $('diarysheet').addEventListener('click', (e) => { if (e.target.id === 'diarysheet') $('diarysheet').hidden = true; });
  $('diary-go').onclick = () => {
    const heading = toLatin($('diary-head').value).replace(/\s+/g, ' ').trim() || (dKind || 'Diary') + ' ' + new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
    $('diary-head').blur(); $('diarysheet').hidden = true; newEntry(heading, dFor, dKind);
  };
  $('list').addEventListener('click', (e) => {
    if (H.tab !== 'diary') return;
    if (e.target.closest('#dnew')) return openSheet();
    const c = e.target.closest('[data-dsel]'); if (c) { H.dsel = c.dataset.dsel; H.dq = ''; const q = $('dq'); if (q) q.value = ''; localStorage.setItem('tr.dsel', H.dsel); renderRes(); return; }
    const b = e.target.closest('.item'); if (b) { const it = findItem(b.dataset.id); if (it) openItem(it); }
  });
  $('list').addEventListener('input', (e) => { if (H.tab === 'diary' && e.target.id === 'dq') { H.dq = e.target.value; renderRes(); } });
  return { render, renderRes, pull, save };
})();

/* ---------------------------------------------------------------- start */
(async () => {
  readPairFromHash();
  setNet();
  const cached = await DB.get('kv', 'list'); H.paper = (await DB.get('kv', 'paper'))?.items || [];
  H.diary = (await DB.get('kv', 'diary'))?.items || []; H.diaryRemote = (await DB.get('kv', 'diaryremote'))?.items || [];
  H.epFolders = (await DB.get('kv', 'ep'))?.folders || []; H.calEvents = ((await DB.get('kv', 'cal')) || {}).events || [];
  if (cached || H.paper.length) { H.items = withPaper(cached?.items || []); await renderList(); }
  else $('list').innerHTML = '<div class="empty">Loading the review list.</div>';
  refresh();
  setTimeout(() => { if (!V.open) Auto.run(); }, 4000); // a page left unsaved last time
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
    // a new version reaches an app that stays open: it is applied on the file list only, never inside a drawing or a send
    const hadCtl = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadCtl) { updReady = true; applyUpdate(); } });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) navigator.serviceWorker.getRegistration().then((r) => r?.update()).catch(() => {}); });
    setInterval(() => navigator.serviceWorker.getRegistration().then((r) => r?.update()).catch(() => {}), 10 * 60000);
  }
  if (new URLSearchParams(location.search).has('idle')) Idle.show();
  if (new URLSearchParams(location.search).has('marked')) history.replaceState(null, '', location.pathname);
  Marked.take().catch((e) => { console.warn('marked copy', e); toast('Your marked copy is kept here, it could not be read yet: ' + e.message, 6000); });
})();
