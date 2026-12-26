// Clean filing for Tryfer Review (Renaldo 21 Dec 2026: "i need to see the most recent drawings or files only").
// One drawing = its name without the date or revision. Only the newest revision of each drawing shows; the rest are "Old".
// Pack order inside a show: the merged PM pack first, then area by area (Renaldo 17 Dec 2026).
// tools/NotePad/pad_drive.py tidy files Drive the same way - keep the two in step (filing.test.mjs checks the cases).
const MON = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11 };
const MON_RE = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
const DATE_RES = [
  new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?[ .-]?(${MON_RE})\\.?(?:[ .-]?(\\d{4}|\\d{2}))?\\b`, 'i'), // 18 Dec, 18 Dec 2026, 18-Dec-26
  /\b(20\d{2})[-_.](\d{1,2})[-_.](\d{1,2})\b/,                                                     // 2026-12-18
  /\b(\d{1,2})[-_.](\d{1,2})[-_.](20\d{2})\b/,                                                     // 18-12-2026
];
// revision: "Rev C" / "Revision 2" anywhere, or "- R2" / "_v3" at the very end of the name (after a dash or underscore only,
// so "Room R1" or "Hall V1 - seating" are names, not revisions)
const REV_WORD = /(?:^|[\s_(-])rev(?:ision)?\.?\s*([a-z]|\d{1,3})(?=$|[\s_).-])/i;
const REV_END = /\s*[-_]\s*[rv](\d{1,3})$/i;
const COPY_RE = /\s*\((\d{1,2})\)\s*$/;

const ymd = (y, m, d) => `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
function realDay(y, m, d) { const t = new Date(Date.UTC(y, m, d)); return t.getUTCFullYear() === y && t.getUTCMonth() === m && t.getUTCDate() === d; }
/** the date written in the file name, as yyyy-mm-dd ('' if none or impossible). Year from the file's Drive date (UTC) when not written. */
export function nameDate(name, modified) {
  const s = String(name).replace(/\.pdf$/i, '');
  const ref = modified ? new Date(modified) : new Date();
  let y, m, d, hit;
  if ((hit = DATE_RES[0].exec(s))) {
    d = +hit[1]; m = MON[hit[2].slice(0, 4).toLowerCase()] ?? MON[hit[2].slice(0, 3).toLowerCase()];
    y = hit[3] ? (hit[3].length === 2 ? 2000 + +hit[3] : +hit[3]) : ref.getUTCFullYear();
    if (!hit[3] && realDay(y, m, d)) { // "28 Dec" on a file saved 2 Jan is last year's: whole UTC days, same as pad_drive.py
      const days = (Date.UTC(y, m, d) - Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), ref.getUTCDate())) / 864e5;
      if (days > 45) y -= 1; else if (days < -320) y += 1; // "1 Jan" saved on 31 Dec is next year's
    }
  } else if ((hit = DATE_RES[1].exec(s))) { y = +hit[1]; m = +hit[2] - 1; d = +hit[3]; }
  else if ((hit = DATE_RES[2].exec(s))) { y = +hit[3]; m = +hit[2] - 1; d = +hit[1]; }
  if (y === undefined || m === undefined || !realDay(y, m, d)) return '';
  return ymd(y, m, d);
}

/** the name without .pdf, copy number and dates, trailing separators trimmed */
function core(name) {
  let s = String(name).replace(/\.pdf$/i, '').replace(COPY_RE, '');
  for (const re of DATE_RES) s = s.replace(new RegExp(re.source, 'gi'), ' ');
  return s.replace(/[\s_\-–—]+$/, '').replace(/\s+/g, ' ').trim();
}

/** revision number from the name: Rev C = 3, - R2 = 2, _v4 = 4, "(2)" copy = 0.002; 0 if none */
export function nameRev(name) {
  const c0 = core(name); let n = 0, r;
  if ((r = REV_WORD.exec(c0))) n = /^\d+$/.test(r[1]) ? +r[1] : r[1].toLowerCase().charCodeAt(0) - 96;
  else if ((r = REV_END.exec(c0))) n = +r[1];
  const c = COPY_RE.exec(String(name).replace(/\.pdf$/i, '')); if (c) n += +c[1] / 1000;
  return n;
}

/** the drawing's identity: the name without date, revision, copy number and the separators they leave behind */
export function drawingKey(name) {
  let s = core(name).replace(new RegExp(REV_WORD.source, 'gi'), ' ').replace(/[\s_\-–—]+$/, '').replace(REV_END, '');
  return s.toLowerCase().replace(/[_]+/g, ' ').replace(/\s*[-–—]\s*(?=[-–—]|$)/g, ' ').replace(/^\s*[-–—]\s*/, '').replace(/\s+/g, ' ').replace(/[\s-]+$/, '').trim();
}

/** one sort key, newest = biggest: the date written in the name (else the Drive day, UTC), then the revision, then the Drive time.
 *  A single key keeps the order the same whatever order Drive lists the files in. */
export function sortKey(f) {
  const day = nameDate(f.name, f.modified) || (f.modified || '').slice(0, 10);
  return [day, nameRev(f.name), f.modified || ''];
}
export function newer(a, b) {
  const ka = sortKey(a), kb = sortKey(b);
  if (ka[0] !== kb[0]) return kb[0] < ka[0] ? -1 : 1;
  if (ka[1] !== kb[1]) return kb[1] - ka[1];
  return ka[2] === kb[2] ? 0 : kb[2] < ka[2] ? -1 : 1;
}

const PM_RE = /\b(all drawings|pm pack|pm set|pm|merged|full set|complete set|all sheets|master pack)\b/i;
/** natural compare: "Area 4.2" before "Area 4.16", numbers as numbers */
function natural(a, b) {
  const ta = a.toLowerCase().match(/\d+|\D+/g) || [], tb = b.toLowerCase().match(/\d+|\D+/g) || [];
  for (let i = 0; i < Math.min(ta.length, tb.length); i++) {
    const x = ta[i], y = tb[i];
    if (x === y) continue;
    if (/^\d/.test(x) && /^\d/.test(y)) return +x - +y || x.length - y.length;
    return x < y ? -1 : 1;
  }
  return ta.length - tb.length;
}
/** pack order: the merged PM pack first, then area by area */
export function packOrder(a, b) {
  const pa = PM_RE.test(drawingKey(a.name)) ? 0 : 1, pb = PM_RE.test(drawingKey(b.name)) ? 0 : 1;
  if (pa !== pb) return pa - pb;
  return natural(drawingKey(a.name), drawingKey(b.name));
}

/** split one show's files into what he sees (newest of each drawing, in pack order) and Old (older revisions + the Old folder) */
export function fileShow(items) {
  const byKey = new Map();
  for (const it of items) { const k = drawingKey(it.name); if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push(it); }
  const current = [], old = [];
  for (const list of byKey.values()) {
    list.sort(newer);
    // the newest revision still in the review folder; a file in the Old folder never comes back by itself
    const top = list.find((x) => !x.old);
    for (const x of list) (x === top ? current : old).push(x);
  }
  current.sort(packOrder); old.sort(newer);
  return { current, old };
}

// A show folder on the pad.
// He sees the newest of each drawing, newest first; older ones, computer files and old folders sit behind one button.
/** never on his pad: our own working files and folders */
export const HIDE_RE = /^(\.|~\$|_?claude|z_deleted$)/i;
/** folders that hold old work */
export const OLD_DIR_RE = /^(_|z_)|^(old|archive|archived|superseded)\b/i;
/** money papers: kept out of the way in a drawings folder */
export const PAPER_RE = /payment|invoice|receipt|quot(e|ation)|remittance|statement|^xxxx\d+/i;
/** the day a file belongs to: the date in its name, but never later than the day it was saved (a show date in a name is not a file date) */
export function fileDay(f) {
  const mod = (f.modified || '').slice(0, 10), n = nameDate(f.name, f.modified);
  return n && (!mod || n <= mod) ? n : mod || n;
}
export function folderView(items) {
  const { current, old } = fileShow(items);
  const byDay = (a, b) => { const x = fileDay(a), y = fileDay(b); return x !== y ? (y < x ? -1 : 1) : newer(a, b); };
  current.sort(byDay); old.sort(byDay);
  if (current.length <= 6) return { now: current, older: old };
  const top = Date.parse(fileDay(current[0])), now = [], late = [];
  current.forEach((f, i) => { (i < 3 || (i < 8 && top - Date.parse(fileDay(f)) <= 14 * 864e5) ? now : late).push(f); });
  return { now, older: [...late, ...old].sort(byDay) };
}
