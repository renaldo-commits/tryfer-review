// Tryfer Review - pen helpers: smoothing, hold-to-snap shapes, straight highlighter, neat-line snap.
// All point lists are [x, y, pressure] in PDF page units; s = screen css px per page unit (so thresholds are in screen px).

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const r2 = (n) => Math.round(n * 100) / 100;
export function plen(p, i0 = 0, i1 = p.length - 1) { let L = 0; for (let k = i0 + 1; k <= i1; k++) L += dist(p[k - 1], p[k]); return L; }
function maxDev(p, a, b, i0, i1) { // largest distance of p[i0..i1] from the line a-b
  const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy) || 1; let m = 0;
  for (let k = i0; k <= i1; k++) { const d = Math.abs((p[k][0] - a[0]) * dy - (p[k][1] - a[1]) * dx) / L; if (d > m) m = d; }
  return m;
}
function snapAngle(a, b) { // 0 / 45 / 90 degrees when within 6 degrees
  const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy), ang = Math.atan2(dy, dx), step = Math.PI / 4, s = Math.round(ang / step) * step;
  return Math.abs(ang - s) < (6 * Math.PI) / 180 ? [a[0] + Math.cos(s) * L, a[1] + Math.sin(s) * L] : [b[0], b[1]];
}
function seg(a, b, pr, n) { const out = []; for (let k = 0; k <= n; k++) { const t = k / n; out.push([r2(a[0] + (b[0] - a[0]) * t), r2(a[1] + (b[1] - a[1]) * t), pr]); } return out; }

/** light 1-2-1 smoothing, endpoints kept */
export function smooth(pts, passes = 2) {
  if (pts.length < 4) return pts;
  let p = pts;
  for (let n = 0; n < passes; n++) {
    const q = [p[0]];
    for (let k = 1; k < p.length - 1; k++) q.push([(p[k - 1][0] + 2 * p[k][0] + p[k + 1][0]) / 4, (p[k - 1][1] + 2 * p[k][1] + p[k + 1][1]) / 4, p[k][2]]);
    q.push(p[p.length - 1]); p = q;
  }
  return p.map((a) => [r2(a[0]), r2(a[1]), a[2]]);
}

/** hold at the end of a stroke: line, arrow, box or circle. Returns { kind, p } or null. */
export function recognize(pts, s) {
  if (pts.length < 3) return null;
  const P = plen(pts) * s; if (P < 24) return null;
  const a = pts[0], z = pts[pts.length - 1], D = dist(a, z) * s, pr = 0.5;
  // straight line
  if (D / P > 0.9 && maxDev(pts, a, z, 0, pts.length - 1) * s < Math.max(6, 0.06 * D)) {
    return { kind: 'line', p: seg(a, snapAngle(a, z), pr, 1) };
  }
  // arrow drawn in one go: a straight shaft to the farthest point, then a short head
  let ti = 0, td = 0; for (let k = 0; k < pts.length; k++) { const d = dist(a, pts[k]); if (d > td) { td = d; ti = k; } }
  const shaft = plen(pts, 0, ti) * s, head = plen(pts, ti) * s;
  if (ti > 2 && shaft > 40 && head > 0.08 * shaft && head < 0.9 * shaft && maxDev(pts, a, pts[ti], 0, ti) * s < Math.max(7, 0.07 * shaft)) {
    const tip = snapAngle(a, pts[ti]), ang = Math.atan2(tip[1] - a[1], tip[0] - a[0]);
    const hl = Math.min(22 / s, 0.3 * dist(a, tip)), w = (28 * Math.PI) / 180;
    const h1 = [tip[0] - hl * Math.cos(ang - w), tip[1] - hl * Math.sin(ang - w)], h2 = [tip[0] - hl * Math.cos(ang + w), tip[1] - hl * Math.sin(ang + w)];
    return { kind: 'arrow', p: [...seg(a, tip, pr, 1), ...seg(tip, h1, pr, 1).slice(1), ...seg(h1, tip, pr, 1).slice(1), ...seg(tip, h2, pr, 1).slice(1)] };
  }
  // closed shapes
  if (D < 0.22 * P) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const q of pts) { x0 = Math.min(x0, q[0]); y0 = Math.min(y0, q[1]); x1 = Math.max(x1, q[0]); y1 = Math.max(y1, q[1]); }
    if ((x1 - x0) * s < 20 || (y1 - y0) * s < 20) return null;
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, rx = (x1 - x0) / 2, ry = (y1 - y0) / 2;
    let eRes = 0, rRes = 0;
    for (const q of pts) {
      eRes += Math.abs(Math.hypot((q[0] - cx) / rx, (q[1] - cy) / ry) - 1);
      rRes += Math.min(Math.min(q[0] - x0, x1 - q[0]) / rx, Math.min(q[1] - y0, y1 - q[1]) / ry);
    }
    eRes /= pts.length; rRes /= pts.length;
    if (rRes < eRes && rRes < 0.13) {
      return { kind: 'box', p: [...seg([x0, y0], [x1, y0], pr, 1), ...seg([x1, y0], [x1, y1], pr, 1).slice(1), ...seg([x1, y1], [x0, y1], pr, 1).slice(1), ...seg([x0, y1], [x0, y0], pr, 1).slice(1)] };
    }
    if (eRes < 0.18) {
      let ex = rx, ey = ry; const asp = rx / ry;
      if (asp > 0.82 && asp < 1.22) ex = ey = (rx + ry) / 2;
      const out = []; for (let k = 0; k <= 72; k++) { const t = (k / 72) * Math.PI * 2; out.push([r2(cx + ex * Math.cos(t)), r2(cy + ey * Math.sin(t)), pr]); }
      return { kind: ex === ey ? 'circle' : 'oval', p: out };
    }
  }
  return null;
}

/** highlighter: a roughly straight swipe becomes a clean straight bar (level when near horizontal) */
export function straightenHL(pts, s) {
  if (pts.length < 2) return null;
  const a = pts[0], z = pts[pts.length - 1], D = dist(a, z) * s;
  if (D < 18 || maxDev(pts, a, z, 0, pts.length - 1) * s > Math.max(14, 0.12 * D)) return null;
  const ang = Math.abs(Math.atan2(z[1] - a[1], z[0] - a[0]));
  if (Math.min(ang, Math.PI - ang) < (9 * Math.PI) / 180) { // level it on the average height
    const y = r2(pts.reduce((m, q) => m + q[1], 0) / pts.length);
    return [[r2(a[0]), y, 0.5], [r2(z[0]), y, 0.5]];
  }
  return [[r2(a[0]), r2(a[1]), 0.5], [r2(z[0]), r2(z[1]), 0.5]];
}

/** neat lines: move + scale a group of strokes (one written word or phrase) onto the nearest ruled line.
 *  Lu = line spacing in page units. Returns [{ st, p }] new point lists, or null when there is nothing to do. */
export function neatGroup(strokes, Lu) {
  const info = [];
  for (const st of strokes) {
    let top = Infinity, bot = -Infinity, x0 = Infinity; for (const q of st.p) { top = Math.min(top, q[1]); bot = Math.max(bot, q[1]); x0 = Math.min(x0, q[0]); }
    info.push({ st, top, bot, x0, len: plen(st.p) });
  }
  const big = info.filter((i) => i.len > 0.18 * Lu && i.bot - i.top > 0.08 * Lu); // ignore dots, i-dots and t-bars for the estimate
  const use = big.length ? big : info;
  const wmed = (arr, key) => { const a = [...arr].sort((m, n) => m[key] - n[key]); const tot = a.reduce((s, i) => s + i.len + 1e-6, 0); let acc = 0; for (const i of a) { acc += i.len + 1e-6; if (acc >= tot / 2) return i[key]; } return a[a.length - 1][key]; };
  const base = wmed(use, 'bot'), top = wmed(use, 'top');
  const h = Math.max(1e-3, base - top);
  let k = (0.55 * Lu) / h; k = Math.min(1.6, Math.max(0.6, k)); if (Math.abs(k - 1) < 0.08) k = 1;
  const line = Math.max(1, Math.round(base / Lu)) * Lu; // the nearest ruled line
  const px = Math.min(...info.map((i) => i.x0));
  if (k === 1 && Math.abs(line - base) < 0.04 * Lu) return null;
  return info.map((i) => ({ st: i.st, p: i.st.p.map((q) => [r2(px + (q[0] - px) * k), r2(line + (q[1] - base) * k), q[2]]) }));
}

/** even spacing along the stroke (step in page units); keeps the pen pressure of the nearest raw point */
function resample(p, step) {
  if (p.length < 3) return p;
  const out = [p[0]]; let carry = 0;
  for (let k = 1; k < p.length; k++) {
    const a = p[k - 1], b = p[k], d = dist(a, b); if (!d) continue;
    let t = step - carry;
    while (t <= d) { out.push([a[0] + ((b[0] - a[0]) * t) / d, a[1] + ((b[1] - a[1]) * t) / d, b[2]]); t += step; }
    carry = d - (t - step);
  }
  const z = p[p.length - 1]; if (dist(out[out.length - 1], z) > step * 0.3) out.push(z); else out[out.length - 1] = z;
  return out;
}

/** super neat: steadier strokes (even spacing, then a wider smooth - about 3 screen px), endpoints kept */
export function smoothNeat(pts, s) {
  if (pts.length < 4) return smooth(pts);
  return smooth(resample(pts, 2 / s), 4);
}

/** super neat: a long stroke that is nearly straight becomes dead straight, level / upright / 45 when close */
export function autoStraight(pts, s) {
  if (pts.length < 3) return null;
  const a = pts[0], z = pts[pts.length - 1], D = dist(a, z) * s, P = plen(pts) * s;
  if (D < 70 || D / P < 0.94 || maxDev(pts, a, z, 0, pts.length - 1) * s > Math.max(5, 0.035 * D)) return null;
  return seg(a, snapAngle(a, z), 0.5, 1);
}

/** super neat: level a sloping word or phrase (strokes written together). h = one line height in page units.
 *  Fits the baseline through the lowest point of each slice of the writing and turns it level (1.5 to 12 degrees). */
export function levelGroup(strokes, h, s) {
  const pts = strokes.flatMap((st) => st.p); if (pts.length < 6) return null;
  let x0 = Infinity, x1 = -Infinity; for (const q of pts) { x0 = Math.min(x0, q[0]); x1 = Math.max(x1, q[0]); }
  if ((x1 - x0) * s < 80) return null; // too short to judge a slope
  const bw = Math.max(h * 0.45, (x1 - x0) / 24), bins = new Map();
  for (const q of pts) { const k = Math.floor((q[0] - x0) / bw), b = bins.get(k); if (!b || q[1] > b[1]) bins.set(k, q); }
  let B = [...bins.values()]; if (B.length < 3) return null;
  const fit = (A) => { const n = A.length, mx = A.reduce((m, q) => m + q[0], 0) / n, my = A.reduce((m, q) => m + q[1], 0) / n;
    let sxx = 0, sxy = 0; for (const q of A) { sxx += (q[0] - mx) ** 2; sxy += (q[0] - mx) * (q[1] - my); } return { m: sxx ? sxy / sxx : 0, mx, my }; };
  let f = fit(B);
  const keep = B.filter((q) => Math.abs(q[1] - (f.my + f.m * (q[0] - f.mx))) < 0.3 * h); // drop descenders (g, y, p)
  if (keep.length >= 3) { B = keep; f = fit(B); }
  const ang = Math.atan(f.m), deg = Math.abs((ang * 180) / Math.PI);
  if (deg < 1.5 || deg > 12) return null;
  const cx = x0, cy = f.my + f.m * (x0 - f.mx), c = Math.cos(-ang), sn = Math.sin(-ang);
  return strokes.map((st) => ({ st, p: st.p.map((q) => { const dx = q[0] - cx, dy = q[1] - cy; return [r2(cx + dx * c - dy * sn), r2(cy + dx * sn + dy * c), q[2]]; }) }));
}
