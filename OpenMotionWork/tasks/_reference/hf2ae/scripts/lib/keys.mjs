// keys.mjs: keyframes the way an animator sets them. A sampled track (one value per frame) becomes a few keys with
// temporal ease: the track is cut at holds, turning points and GSAP tween boundaries, each piece is fitted with one
// cubic-bezier ease, pieces that don't fit within tolerance are split, neighbours that fit together are merged.
// Output: { v } for a constant, or { k: [[frame, values, bz | null], ...], e: 1 } where bz is, per dimension, the
// normalized ease [x1, y1, x2, y2] of the segment that starts at that key (null: linear). build.jsx turns bz into
// After Effects influence / speed from the key values it actually sets.
const r4 = (v) => Math.round(v * 1e4) / 1e4;
const REL_TOL = 0.004;

// cubic-bezier ease (0,0)-(x1,y1)-(x2,y2)-(1,1): y at x = u
function bezY(q, u) {
  const [x1, y1, x2, y2] = q;
  const bx = (s) => 3 * (1 - s) * (1 - s) * s * x1 + 3 * (1 - s) * s * s * x2 + s * s * s;
  const dbx = (s) => 3 * (1 - s) * (1 - s) * x1 + 6 * (1 - s) * s * (x2 - x1) + 3 * s * s * (1 - x2);
  let s = u;
  for (let i = 0; i < 8; i++) {
    const e = bx(s) - u, d = dbx(s);
    if (Math.abs(e) < 1e-7) break;
    if (Math.abs(d) < 1e-6) break;
    s = Math.min(1, Math.max(0, s - e / d));
  }
  if (Math.abs(bx(s) - u) > 1e-4) { // Newton stalled: bisection (x is monotonic for x1, x2 in [0, 1])
    let lo = 0, hi = 1;
    for (let i = 0; i < 40; i++) { s = (lo + hi) / 2; if (bx(s) < u) lo = s; else hi = s; }
  }
  return 3 * (1 - s) * (1 - s) * s * y1 + 3 * (1 - s) * s * s * y2 + s * s * s;
}

// Nelder-Mead minimisation (small, dependency free)
function nelderMead(f, x0, step = 0.15, iters = 260) {
  const n = x0.length;
  let pts = [x0.slice()];
  for (let i = 0; i < n; i++) { const p = x0.slice(); p[i] += step; pts.push(p); }
  let vals = pts.map(f);
  for (let it = 0; it < iters; it++) {
    const idx = vals.map((v, i) => i).sort((a, b) => vals[a] - vals[b]);
    pts = idx.map((i) => pts[i]); vals = idx.map((i) => vals[i]);
    if (vals[n] - vals[0] < 1e-12) break;
    const c = new Array(n).fill(0);
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) c[j] += pts[i][j] / n;
    const at = (t) => c.map((cj, j) => cj + t * (pts[n][j] - cj));
    const xr = at(-1), fr = f(xr);
    if (fr < vals[0]) { const xe = at(-2), fe = f(xe); if (fe < fr) { pts[n] = xe; vals[n] = fe; } else { pts[n] = xr; vals[n] = fr; } }
    else if (fr < vals[n - 1]) { pts[n] = xr; vals[n] = fr; }
    else {
      const xc = at(0.5), fc = f(xc);
      if (fc < vals[n]) { pts[n] = xc; vals[n] = fc; }
      else for (let i = 1; i <= n; i++) { pts[i] = pts[i].map((v, j) => pts[0][j] + 0.5 * (v - pts[0][j])); vals[i] = f(pts[i]); }
    }
  }
  return { x: pts[0], f: vals[0] };
}

const clampQ = (q) => [Math.min(1, Math.max(0, q[0])), q[1], Math.min(1, Math.max(0, q[2])), q[3]];

// one dimension of one segment: normalized samples (u, p) -> best ease and its max error (in normalized units)
function fitEase(us, ps) {
  const err = (q) => { let s = 0; for (let i = 0; i < us.length; i++) { const d = bezY(q, us[i]) - ps[i]; s += d * d; } return s; };
  const pen = (q) => { const c = clampQ(q); return err(c) + (Math.abs(c[0] - q[0]) + Math.abs(c[2] - q[2])) * 10; };
  const n = us.length;
  const s0 = n > 2 ? ps[1] / Math.max(1e-6, us[1]) : 1, s1 = n > 2 ? (1 - ps[n - 2]) / Math.max(1e-6, 1 - us[n - 2]) : 1;
  const seeds = [[1 / 3, s0 / 3, 2 / 3, 1 - s1 / 3], [0.33, 0, 0.67, 1], [0.2, 0.6, 0.4, 1], [0.6, 0, 0.8, 0.4], [0.25, 0.1, 0.25, 1]];
  let best = null;
  for (const sd of seeds) {
    const r = nelderMead(pen, sd);
    if (!best || r.f < best.f) best = r;
    if (best.f < 1e-9) break;
  }
  const q = clampQ(best.x);
  let maxE = 0;
  for (let i = 0; i < n; i++) maxE = Math.max(maxE, Math.abs(bezY(q, us[i]) - ps[i]));
  return { q: q.map((v) => Math.round(v * 1e5) / 1e5), maxE };
}

// a segment [a, b] of a multi-dimensional track: per-dimension eases, or null when it does not fit within tol
function fitSegment(vals, a, b, tol) {
  const D = vals[0].length, out = [];
  if (b - a < 2) return D ? new Array(D).fill(null) : [];
  for (let d = 0; d < D; d++) {
    const v0 = vals[a][d], v1 = vals[b][d], delta = v1 - v0;
    if (Math.abs(delta) < tol[d] * 0.5) {
      for (let i = a; i <= b; i++) if (Math.abs(vals[i][d] - v0) > tol[d]) return null;
      out.push([1 / 3, 0, 2 / 3, 1]);
      continue;
    }
    const us = [], ps = [];
    for (let i = a; i <= b; i++) { us.push((i - a) / (b - a)); ps.push((vals[i][d] - v0) / delta); }
    const { q, maxE } = fitEase(us, ps);
    // tolerance grows with the size of the move (0.4 %): 1 px on a 250 px slide is invisible, and it lets one ease carry
    // a power / sine in-out instead of splitting it
    if (maxE * Math.abs(delta) > Math.max(tol[d], Math.abs(delta) * REL_TOL)) return null;
    out.push(q);
  }
  return out;
}

// where to split a piece that does not fit: the sharpest change of velocity inside it
function splitPoint(vals, a, b, tol) {
  let best = -1, bv = -1;
  for (let i = a + 1; i < b; i++) {
    let m = 0;
    for (let d = 0; d < vals[0].length; d++) m = Math.max(m, Math.abs(vals[i + 1][d] - 2 * vals[i][d] + vals[i - 1][d]) / tol[d]);
    if (m > bv) { bv = m; best = i; }
  }
  return best > a && best < b ? best : Math.floor((a + b) / 2);
}

// ---- GSAP eases that one cubic-bezier cannot carry, as formulas (the same code is written into the After Effects
// expression by build.jsx). Ported from GSAP 3; export checks each against GSAP's own samples before using it.
export function parseFx(str) {
  const m = String(str || "").trim().match(/^(elastic|bounce)(?:\.(in|out|inout|easein|easeout|easeinout))?(?:\(([^)]*)\))?$/i);
  if (!m) return null;
  const n = m[1].toLowerCase(), t = (m[2] || "out").toLowerCase().replace("ease", "");
  const type = t === "in" ? "in" : t === "inout" ? "inOut" : "out";
  const args = (m[3] || "").split(",").map((s) => parseFloat(s)).filter((v) => Number.isFinite(v));
  if (n === "bounce") return { n, type, a: 0, p: 0 };
  return { n, type, a: args[0] ?? 1, p: args[1] ?? (type === "inOut" ? 0.45 : 0.3) };
}
function fxOut(fx, u) {
  if (fx.n === "elastic") {
    if (u >= 1) return 1;
    const p1 = fx.a >= 1 ? fx.a : 1, p2 = fx.p / (fx.a < 1 ? fx.a : 1), p3 = (p2 / (2 * Math.PI)) * (Math.asin(1 / p1) || 0);
    return p1 * Math.pow(2, -10 * u) * Math.sin((u - p3) * ((2 * Math.PI) / p2)) + 1;
  }
  const k = 7.5625;
  if (u < 1 / 2.75) return k * u * u;
  if (u < 2 / 2.75) { u -= 1.5 / 2.75; return k * u * u + 0.75; }
  if (u < 2.5 / 2.75) { u -= 2.25 / 2.75; return k * u * u + 0.9375; }
  u -= 2.625 / 2.75; return k * u * u + 0.984375;
}
export function fxEase(fx, u) {
  if (fx.type === "out") return fxOut(fx, u);
  if (fx.type === "in") return 1 - fxOut(fx, 1 - u);
  return u < 0.5 ? (1 - fxOut(fx, 1 - u * 2)) / 2 : 0.5 + fxOut(fx, (u - 0.5) * 2) / 2;
}
// does our formula reproduce GSAP's (41 samples of parseEase over 0..1)?
export function fxMatches(fx, samples) {
  if (!fx || !samples) return false;
  return samples.every((s, i) => Math.abs(fxEase(fx, i / (samples.length - 1)) - s) < 1e-3);
}
const lerpAt = (V, f) => { const n = V.length; f = Math.min(n - 1, Math.max(0, f)); const i = Math.floor(f), j = Math.min(n - 1, i + 1), w = f - i; return V[i].map((x, d) => x + (V[j][d] - x) * w); };

// A tween with an expression ease: does the track follow v0 + (v1 - v0) * ease(u) over [F0, F1] (fractional frames)?
// Returns a lock { F0, F1, v0, v1, fx } for fitTrack, or null.
export function fxLock(vals, tol, F0, F1, fx) {
  const n = vals.length, D = vals[0].length;
  if (F0 < 0 || F1 > n - 1 || F1 - F0 < 2) return null;
  const v0 = vals[Math.floor(F0)], v1 = vals[Math.ceil(F1)];
  if (!v0.some((x, d) => Math.abs(v1[d] - x) > tol[d] * 2)) return null; // this property does not move in the tween
  for (let i = Math.ceil(F0); i <= Math.floor(F1); i++) {
    const e = fxEase(fx, (i - F0) / (F1 - F0));
    for (let d = 0; d < D; d++) if (Math.abs(v0[d] + (v1[d] - v0[d]) * e - vals[i][d]) > Math.max(tol[d], Math.abs(v1[d] - v0[d]) * REL_TOL)) return null;
  }
  return { F0, F1, v0: v0.slice(), v1: v1.slice(), fx };
}

// A repeating tween (repeat / yoyo): if the track inside its span is the first cycle replayed, keep only the first cycle's
// keys (the span becomes a hold) and return the loop for an expression. loops: [{ F0, Fd, Fc, yoyo, FEnd }] in frames.
export function loopify(vals, tol, loops) {
  const n = vals.length, D = vals[0].length, out = vals.map((v) => v.slice()), ok = [];
  for (const lp of loops) {
    const a = Math.ceil(lp.F0 + lp.Fc), b = Math.min(n - 1, Math.floor(lp.FEnd - 1e-6));
    if (b <= a || lp.F0 < 0) continue;
    const first = [], s0 = lerpAt(vals, lp.F0);
    for (let i = Math.ceil(lp.F0); i <= Math.floor(lp.F0 + lp.Fd); i++) first.push(vals[i]);
    const range = s0.map((x, d) => Math.max(...first.map((v) => Math.abs(v[d] - x))));
    if (!range.some((r, d) => r > tol[d] * 2)) continue; // nothing moves in this property
    let good = true;
    for (let i = a; i <= b && good; i++) {
      const r = i - lp.F0, k = Math.floor(r / lp.Fc), w = Math.min(r - k * lp.Fc, lp.Fd);
      const m = lp.yoyo && k % 2 ? lp.F0 + lp.Fd - w : lp.F0 + w, e = lerpAt(vals, m);
      for (let d = 0; d < D; d++) if (Math.abs(vals[i][d] - e[d]) > Math.max(tol[d] * 2, range[d] * 0.01)) { good = false; break; }
    }
    if (!good) continue;
    const hold = lerpAt(vals, lp.F0 + lp.Fd);
    for (let i = Math.ceil(lp.F0 + lp.Fd); i <= b; i++) out[i] = hold.slice();
    ok.push(lp);
  }
  return { vals: out, loops: ok };
}

// locks: segments driven by an expression ease (fxLock), kept as exactly two keys at the tween's own times
export function fitTrack(vals, tol, hints = [], locks = []) {
  const n = vals.length, D = vals[0].length;
  // constant within tolerance (float noise from layout and matrix inversion is not motion)
  if (!locks.length && vals.every((v) => v.every((x, d) => Math.abs(x - vals[0][d]) <= tol[d] * 0.1))) return { v: vals[0].map(r4) };
  if (n < 3) return { k: vals.map((v, i) => [i, v.map(r4), null]), e: 1 };
  const same = (x, y) => x.every((v, d) => Math.abs(v - y[d]) <= tol[d] * 0.1);
  const keys = []; // [frame, values, ease (per-dim beziers | { fx } | null), flat segment after it]
  const region = (a, b) => {
    if (b <= a) { keys.push([a, vals[a], null, true]); return; }
    for (const p of fitRange(vals, a, b, tol, hints)) keys.push([p.a, vals[p.a], p.bz.some((q) => q) ? p.bz : null, p.flat]);
    keys.push([b, vals[b], null, true]);
  };
  let start = 0;
  for (const lk of locks.slice().sort((x, y) => x.F0 - y.F0)) {
    if (Math.floor(lk.F0) >= start) region(start, Math.floor(lk.F0));
    keys.push([lk.F0, lk.v0, { fx: lk.fx }, false], [lk.F1, lk.v1, null, true]);
    start = Math.ceil(lk.F1);
  }
  if (start <= n - 1) region(start, n - 1);
  // one key per time (a region's last key and a lock's first key can coincide): keep the later ease
  const K = [];
  for (const k of keys.sort((x, y) => x[0] - y[0])) {
    const last = K[K.length - 1];
    if (last && Math.abs(last[0] - k[0]) < 1e-6) { last[2] = k[2]; last[3] = k[3]; } else K.push(k.slice());
  }
  for (let j = 0; j < K.length - 1; j++) if (K[j][3] && !same(K[j][1], K[j + 1][1])) K[j][3] = false;
  // a key in the middle of a hold says nothing; neither do holds at the very start or end
  for (let j = K.length - 2; j > 0; j--) if (K[j - 1][3] && K[j][3] && !(K[j][2] && K[j][2].fx) && same(K[j - 1][1], K[j][1])) K.splice(j, 1);
  while (K.length > 2 && K[0][3]) K.shift();
  while (K.length > 2 && K[K.length - 2][3]) K.pop();
  K[K.length - 1][2] = null;
  return { k: K.map(([f, v, bz]) => [Math.round(f * 1e4) / 1e4, v.map(r4), bz]), e: 1 };
}

// cut [a, b] into eased pieces: holds, turning points and hints, split what does not fit, merge what one ease can carry
function fitRange(vals, a0, b0, tol, hints) {
  const D = vals[0].length;
  const bp = new Set([a0, b0]), hard = new Set(); // hard: a hold starts or ends here, never merged across
  for (let d = 0; d < D; d++) {
    const eps = tol[d] * 0.02;
    let prevMoving = null, lastSign = 0;
    for (let i = a0 + 1; i <= b0; i++) {
      const dd = vals[i][d] - vals[i - 1][d], moving = Math.abs(dd) > eps;
      if (prevMoving !== null && moving !== prevMoving) { bp.add(i - 1); hard.add(i - 1); } // a hold starts or ends
      prevMoving = moving;
      if (!moving) continue;
      const s = Math.sign(dd);
      if (lastSign && s !== lastSign) bp.add(i - 1); // turning point
      lastSign = s;
    }
  }
  for (const h of hints) if (h > a0 && h < b0) bp.add(h);
  const pts = [...bp].sort((x, y) => x - y);
  // fit every piece, splitting what does not fit
  const pieces = [];
  const solve = (a, b) => {
    const f = fitSegment(vals, a, b, tol);
    if (f) { pieces.push({ a, b, bz: f }); return; }
    const m = splitPoint(vals, a, b, tol);
    solve(a, m); solve(m, b);
  };
  for (let i = 0; i < pts.length - 1; i++) solve(pts[i], pts[i + 1]);
  // merge neighbours that one ease can carry (an overshoot, two tweens that read as one move, a hint that was not needed)
  for (let changed = true; changed;) {
    changed = false;
    for (let j = 1; j < pieces.length; j++) {
      if (hard.has(pieces[j].a)) continue;
      const f = fitSegment(vals, pieces[j - 1].a, pieces[j].b, tol);
      if (f) { pieces.splice(j - 1, 2, { a: pieces[j - 1].a, b: pieces[j].b, bz: f }); changed = true; j--; }
    }
  }
  for (const p of pieces) {
    p.flat = true;
    for (let d = 0; d < D && p.flat; d++) for (let i = p.a; i <= p.b; i++) if (Math.abs(vals[i][d] - vals[p.a][d]) > tol[d] * 0.1) { p.flat = false; break; }
  }
  return pieces;
}

// evaluate a fitted track at frame f (for tests and verification)
export function evalTrack(tr, f) {
  if (tr.v) return tr.v;
  const K = tr.k;
  if (f <= K[0][0]) return K[0][1];
  for (let j = 0; j < K.length - 1; j++) {
    const [fa, va, bz] = K[j], [fb, vb] = K[j + 1];
    if (f > fb) continue;
    const u = (f - fa) / (fb - fa);
    if (bz && bz.fx) { const e = fxEase(bz.fx, u); return va.map((v, d) => v + (vb[d] - v) * e); }
    return va.map((v, d) => v + (vb[d] - v) * (bz && bz[d] ? bezY(bz[d], u) : u));
  }
  return K[K.length - 1][1];
}
