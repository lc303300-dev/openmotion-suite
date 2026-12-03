// export.mjs: drives a HyperFrames project frame by frame in headless Chrome and writes everything After Effects needs
// to rebuild it as editable layers: <out>/manifest.json, <out>/comps/<cid>.json, <out>/assets/... and a report.
import { mkdirSync, writeFileSync, existsSync, rmSync, copyFileSync, readFileSync } from "node:fs";
import { join, dirname, extname, basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { openProject } from "./page.mjs";
import { planText } from "./text.mjs";
import { resolveFonts } from "./fonts.mjs";
import { resolveFfmpeg } from "./env.mjs";
import { fitTrack, fxLock, loopify, parseFx, fxMatches } from "./keys.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const r4 = (v) => Math.round(v * 1e4) / 1e4;
const md5 = (s) => createHash("md5").update(s).digest("hex").slice(0, 12);
const AE_IMAGE = new Set([".png", ".jpg", ".jpeg", ".tif", ".tiff", ".psd", ".bmp", ".tga", ".exr"]);
const AE_VIDEO = new Set([".mp4", ".mov", ".m4v", ".avi", ".mxf"]);
const AE_AUDIO = new Set([".wav", ".mp3", ".aif", ".aiff", ".m4a", ".aac"]);
const VARIANT_LIMIT = 6; // more distinct looks than this and an svg / baked box becomes a PNG sequence

// ---- keyframe reduction: Ramer-Douglas-Peucker per track, tolerance per component
function rdp(vals, tol) {
  const n = vals.length, keep = new Uint8Array(n);
  keep[0] = 1; keep[n - 1] = 1;
  const dev = (i, a, b) => { const p = (i - a) / (b - a); let m = 0; for (let k = 0; k < vals[i].length; k++) m = Math.max(m, Math.abs(vals[a][k] + (vals[b][k] - vals[a][k]) * p - vals[i][k]) / tol[k]); return m; };
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let mi = -1, mv = 1;
    for (let i = a + 1; i < b; i++) { const v = dev(i, a, b); if (v > mv) { mv = v; mi = i; } }
    if (mi >= 0) { keep[mi] = 1; stack.push([a, mi], [mi, b]); }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(i);
  return out;
}
function track(frames, fn, tol) {
  const vals = frames.map(fn);
  const first = JSON.stringify(vals[0]);
  if (vals.every((v) => JSON.stringify(v) === first)) return { v: vals[0].map(r4) };
  return { k: rdp(vals, tol).map((i) => [i, vals[i].map(r4)]) };
}
function holds(frames, fn) {
  const out = []; let last;
  frames.forEach((f, i) => { const v = fn(f); const s = JSON.stringify(v); if (s !== last) { out.push([i, v]); last = s; } });
  return out.length === 1 ? { v: out[0][1] } : { k: out };
}
// any clip shape as polygon points (rounded corners and ellipses as short arcs)
function shapeToPts(s) {
  if (s.kind === "poly") return s.pts;
  const arc = (cx, cy, rx, ry, a0, a1, n) => Array.from({ length: n + 1 }, (_, i) => { const a = a0 + ((a1 - a0) * i) / n; return [cx + rx * Math.cos(a), cy + ry * Math.sin(a)]; });
  if (s.kind === "ellipse") return arc(s.cx, s.cy, s.rx, s.ry, -Math.PI / 2, (3 * Math.PI) / 2, 32).slice(0, -1);
  const { x, y, w, h } = s, r = Math.min(s.r || 0, w / 2, h / 2);
  if (r < 0.5) return [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
  const P = Math.PI;
  return [...arc(x + w - r, y + r, r, r, -P / 2, 0, 6), ...arc(x + w - r, y + h - r, r, r, 0, P / 2, 6), ...arc(x + r, y + h - r, r, r, P / 2, P, 6), ...arc(x + r, y + r, r, r, P, 1.5 * P, 6)];
}
const sx = (L) => Math.hypot(L[0], L[1]);
const det = (L) => L[0] * L[3] - L[1] * L[2];
// eased track: few keys with temporal ease (keys.mjs). Only for properties build.jsx can ease exactly (1D, 2D, 3D values;
// never colours or spatial shape properties), the rest stays on track() above.
// tws: the element's own tweens in frames ({ F0, Fd, fx, loop }): elastic / bounce eases become two keys driven by an
// expression, repeat / yoyo spans keep the first cycle's keys and loop it with an expression (build.jsx writes both)
const etrack = (frames, fn, tol, hints, tws = []) => {
  const lp = loopify(frames.map(fn), tol, tws.filter((t) => t.loop).map((t) => t.loop));
  const locks = [];
  for (const t of tws) {
    if (!t.fx) continue;
    const lk = fxLock(lp.vals, tol, t.F0, t.F0 + t.Fd, t.fx);
    if (lk && !locks.some((o) => lk.F0 < o.F1 && o.F0 < lk.F1)) locks.push(lk);
  }
  const tr = fitTrack(lp.vals, tol, hints, locks);
  if (lp.loops.length && tr.k) tr.loop = lp.loops.map((l) => [l.F0, l.Fd, l.Fc, l.yoyo ? 1 : 0, l.FEnd]);
  return tr;
};
// rotation without the ±180° wrap, so a full turn is one move
function unwrapDeg(fr) {
  const out = []; let prev = null, off = 0;
  for (const e of fr) { let a = (Math.atan2(e.L[1], e.L[0]) * 180) / Math.PI; if (prev !== null) { while (a + off - prev > 180) off -= 360; while (a + off - prev < -180) off += 360; } prev = a + off; out.push(prev); }
  return out;
}
function transformTracks(fr, hints = [], tws = []) {
  const rot = unwrapDeg(fr);
  return {
    px: etrack(fr, (e) => [e.x], [0.25], hints, tws),
    py: etrack(fr, (e) => [e.y], [0.25], hints, tws),
    scale: etrack(fr, (e) => [sx(e.L) * 100, (sx(e.L) > 1e-6 ? det(e.L) / sx(e.L) : Math.hypot(e.L[2], e.L[3])) * 100], [0.15, 0.15], hints, tws),
    rot: etrack(fr.map((e, i) => ({ r: rot[i] })), (e) => [e.r], [0.05], hints, tws),
    op: etrack(fr, (e) => [e.o * 100], [0.4], hints, tws),
  };
}

// ---- parenting: 2x2 linear parts are column-major [a, b, c, d] (x' = a x + c y, y' = b x + d y), like sampler.js
const mul2 = (P, E) => [P[0] * E[0] + P[2] * E[1], P[1] * E[0] + P[3] * E[1], P[0] * E[2] + P[2] * E[3], P[1] * E[2] + P[3] * E[3]];
const inv2 = (L) => { const d = det(L); return [L[3] / d, -L[1] / d, -L[2] / d, L[0] / d]; };
const app2 = (L, v) => [L[0] * v[0] + L[2] * v[1], L[1] * v[0] + L[3] * v[1]];
// After Effects scale + rotation can only express a linear part whose columns are perpendicular (no skew)
const skewed = (L) => { const a = Math.hypot(L[0], L[1]), b = Math.hypot(L[2], L[3]); return a < 1e-6 || b < 1e-6 || Math.abs((L[0] * L[2] + L[1] * L[3]) / (a * b)) > 0.005; };
// frames of an entry in the space of a parent (frames of a node) or of the composition (pfr null), with the position moved
// to the transform-origin (the anchor point). null when a frame cannot be expressed (skew, a parent scaled to zero).
function localFrames(fr, pfr, org) {
  const o = org || [0, 0], res = [];
  for (let i = 0; i < fr.length; i++) {
    const e = fr[i];
    let x = e.x, y = e.y, L = e.L;
    if (pfr) {
      const p = pfr[i];
      if (Math.abs(det(p.L)) < 1e-6) return null;
      const Li = inv2(p.L);
      [x, y] = app2(Li, [e.x - p.x, e.y - p.y]);
      L = mul2(Li, e.L);
      if (skewed(L) && Math.abs(det(e.L)) > 1e-6) return null;
    }
    const d = app2(L, o);
    res.push({ ...e, x: x + d[0], y: y + d[1], L });
  }
  return res;
}
const keyCount = (tr) => (tr && tr.k ? tr.k.length : 0);

// ---- one svg shape over the frames -> tracks for a shape-layer group (build.jsx vsvgLayer)
// geometry: flat [vertices, in-handles, out-handles] per subpath (absolute), struct [[vertex count, closed], ...]
const flatSubs = (it) => it.subs.flatMap((s) => [...s.v.flat(), ...s.i.flat(), ...s.o.flat()]);
// stroke-dasharray at least the path length, animated offset: the classic draw-on, as Trim Paths start / end (%)
function trimOf(it) {
  const d = it.maskTrim || it.dash;
  if (!d || !(d.len > 0) || !d.arr.length) return null;
  const a = d.arr[0], b = d.arr.length > 1 ? d.arr[1] : a;
  if (a < d.len * 0.999 || b < d.len * 0.999) return null;
  const s = Math.max(0, -d.off), e = Math.min(d.len, a - d.off);
  return [Math.min(100, Math.max(0, (s / d.len) * 100)), Math.min(100, Math.max(0, (e / d.len) * 100))];
}
// a path's geometry over the frames. A morph where every coordinate moves along one straight line (a tween of `d`)
// is one progress value 0..1: fitted like any track, and when the ease starts and ends at rest (in-out) it becomes two
// path keys with influence and zero speed (exact for path keys, whose speed units are After Effects' own). Anything
// else keeps linear keys reduced with Ramer-Douglas-Peucker.
function shapeTrack(its, hints) {
  const F = its.map(flatSubs), n = F.length, D = F[0].length;
  const lin = () => track(its, flatSubs, new Array(D).fill(0.1));
  if (F.every((f) => f.every((v, j) => Math.abs(v - F[0][j]) <= 0.05))) return { v: F[0] };
  // moving runs between holds
  const moving = (i) => F[i].some((v, j) => Math.abs(v - F[i - 1][j]) > 0.02);
  const runs = []; let a = null;
  for (let i = 1; i < n; i++) { if (moving(i)) { if (a === null) a = i - 1; } else if (a !== null) { runs.push([a, i - 1]); a = null; } }
  if (a !== null) runs.push([a, n - 1]);
  const keys = [];
  for (const [ra, rb] of runs) {
    const Dv = F[rb].map((v, j) => v - F[ra][j]), dd = Dv.reduce((s, v) => s + v * v, 0), big = Math.max(...Dv.map(Math.abs));
    if (dd < 1e-9) return lin();
    const p = [];
    for (let i = ra; i <= rb; i++) {
      const t = F[i].reduce((s, v, j) => s + (v - F[ra][j]) * Dv[j], 0) / dd;
      // not one straight morph (arcs whose radii change bend a little: 2 % of the move, at least 0.35 px, is invisible)
      if (F[i].some((v, j) => Math.abs(F[ra][j] + t * Dv[j] - v) > Math.max(0.35, big * 0.02))) return lin();
      p.push([t]);
    }
    const tr = fitTrack(p, [0.25 / big], hints.map((h) => h - ra).filter((h) => h > 0 && h < rb - ra));
    if (!tr.k) return lin();
    for (const [f, [t], bz] of tr.k) {
      if (bz && !bz.fx && !(bz[0][1] / Math.max(1e-3, bz[0][0]) < 0.05 && (1 - bz[0][3]) / Math.max(1e-3, 1 - bz[0][2]) < 0.05)) return lin();
      keys.push([f + ra, F[ra].map((v, j) => Math.round((v + t * Dv[j]) * 1e4) / 1e4), bz && !bz.fx ? [bz[0][0], 1 - bz[0][2]] : null]);
    }
  }
  return { k: keys, shapeEase: 1 };
}
// CSS looks every layer type can carry: the colour-filter matrix (Channel Mixer) and filter: drop-shadow()
const SHADOW_TOL = [0.25, 0.25, 0.25, 0.25, 0.004, 0.004, 0.004, 0.004];
const shadowVals = (s) => (s ? [s.x, s.y, s.blur, s.spread || 0, ...s.c] : [0, 0, 0, 0, 0, 0, 0, 0]);
const M_ID = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
function looks(lay, fr) {
  if (fr.some((e) => e.cm)) lay.cm = track(fr, (e) => e.cm || M_ID, new Array(12).fill(0.002));
  if (fr.some((e) => e.fds)) lay.fds = track(fr, (e) => shadowVals(e.fds), SHADOW_TOL);
  return lay;
}
function vectorItem(its, it0, hints, tws) {
  const geom = shapeTrack(its, hints);
  const rgbaA = (c, a) => (c ? [c[0], c[1], c[2], c[3] * (Number.isFinite(a) ? a : 1)] : [0, 0, 0, 0]);
  const out = { name: it0.tag + (it0.id ? "#" + it0.id : ""), struct: it0.subs.map((s) => [s.v.length, s.c ? 1 : 0]), geom, fr: it0.fr,
    op: etrack(its, (it) => [it.op * 100], [0.4], hints, tws) };
  if (its.some((it) => it.fill && it.fill[3] * (Number.isFinite(it.fo) ? it.fo : 1) > 0.001)) out.fill = track(its, (it) => rgbaA(it.fill, it.fo), [0.004, 0.004, 0.004, 0.004]);
  if (its.some((it) => it.stroke && it.sw > 0 && it.stroke[3] > 0.001)) {
    out.stroke = track(its, (it) => rgbaA(it.stroke, it.so), [0.004, 0.004, 0.004, 0.004]);
    out.sw = etrack(its, (it) => [it.stroke ? it.sw : 0], [0.05], hints, tws);
    out.cap = { butt: 1, round: 2, square: 3 }[it0.cap] || 1; out.join = { miter: 1, round: 2, bevel: 3 }[it0.join] || 1; out.ml = it0.ml;
    if (its.some((it) => trimOf(it))) out.trim = { s: etrack(its, (it) => [(trimOf(it) || [0, 100])[0]], [0.1], hints, tws), e: etrack(its, (it) => [(trimOf(it) || [0, 100])[1]], [0.1], hints, tws) };
    const wd = its.find((it) => it.dash && it.dash.arr.length && (!trimOf(it) || it.maskTrim));
    if (wd) out.dash = { arr: wd.dash.arr.slice(0, 6).map((v) => v * wd.dash.k), off: wd.dash.off * wd.dash.k };
  }
  return out;
}

export async function exportProject({ hf, chrome, projectDir, out, fps = 30, canvasFps, only, expressions = true, audioMap = null, sections = null, log = console.log }) {
  projectDir = resolve(projectDir); out = resolve(out);
  // retries: antivirus / indexers briefly hold freshly written files on Windows
  // a file still open elsewhere (the last .aep in After Effects, a stray aerender) is overwritten in place instead
  if (existsSync(out)) for (const d of ["comps", "assets"]) {
    try { rmSync(join(out, d), { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); }
    catch (e) { log(`note: could not clear ${join(out, d)} (${e.code}: a file is open in another program); overwriting in place`); }
  }
  for (const d of ["comps", "assets/images", "assets/svg", "assets/bake", "assets/seq", "assets/video", "assets/audio", "fonts"]) mkdirSync(join(out, d), { recursive: true });
  const warnings = new Set();
  const warn = (s) => { if (!warnings.has(s)) { warnings.add(s); log("warning: " + s); } };
  const T0 = Date.now();

  const P = await openProject({ hf, chrome, projectDir, log, fontsDir: join(out, "fonts") });
  const { page, seek } = P;
  for (const e of P.errors) warn("page error: " + e);
  await page.addScriptTag({ path: join(HERE, "sampler.js") });
  const prep = await page.evaluate(() => window.__hf2ae.prepare());
  log(`project ${basename(projectDir)}: ${prep.comps.length} composition(s), ${P.width}x${P.height}, ${P.duration.toFixed(3)} s; ${prep.pseudo} pseudo-elements and ${prep.lines} one-sided borders turned into elements`);
  const CF = canvasFps || (fps > 30 && fps % 2 === 0 ? fps / 2 : fps);
  const step = fps / CF;
  if (!Number.isInteger(step)) throw new Error(`canvas fps ${CF} must divide fps ${fps}`);
  const N = Math.max(1, Math.round(P.duration * fps));

  // ---- 1. sample every frame
  const comps = new Map(prep.comps.map((c) => [c.cid, { ...c, frames: new Array(N).fill(null), vis: new Uint8Array(N), bg: null }]));
  const canv = {}; // ckey -> { seq: [png index per canvas frame (global)], n, dir }
  let lastLog = Date.now();
  for (let f = 0; f < N; f++) {
    await seek(Math.min(f / fps, P.duration - 1e-4));
    const s = await page.evaluate(() => window.__hf2ae.sample());
    for (const [cid, rec] of Object.entries(s)) {
      const c = comps.get(cid); if (!c) continue;
      if (rec.visible) { c.vis[f] = 1; c.frames[f] = rec.entries; if (!c.bg && rec.bg) c.bg = rec.bg; }
    }
    if (f % step === 0) {
      const res = await page.evaluate(() => window.__hf2ae.canvases());
      for (const [k, url] of Object.entries(res)) {
        const c = (canv[k] ||= { seq: new Array(Math.ceil(N / step)).fill(-1), n: 0, dir: `c${Object.keys(canv).length}` });
        if (url) {
          mkdirSync(join(out, "assets/seq", c.dir), { recursive: true });
          writeFileSync(join(out, "assets/seq", c.dir, `f_${String(c.n).padStart(5, "0")}.png`), Buffer.from(url.split(",")[1], "base64"));
          c.n++;
        }
        c.seq[f / step] = c.n - 1;
      }
    }
    if (Date.now() - lastLog > 10000) { log(`  sampled ${f + 1}/${N} frames`); lastLog = Date.now(); }
  }
  for (const w of await page.evaluate(() => window.__hf2ae.warnings())) warn(w);
  const EV = await page.evaluate(() => window.__hf2ae.events());
  const TW = expressions ? await page.evaluate(() => window.__hf2ae.tweens()) : {};
  let nFx = 0, nLoop = 0, nVec = 0, fxSkipped = new Set();

  // ---- 2. composition timing (global start frame, visible window, duration)
  const rootC = [...comps.values()].find((c) => !c.parent);
  const globalStart = (c) => (c.parent ? globalStart(comps.get(c.parent)) + c.start : 0);
  for (const c of comps.values()) {
    c.gs = Math.round(globalStart(c) * fps);
    const visF = []; c.vis.forEach((v, i) => v && visF.push(i));
    c.firstVis = visF.length ? visF[0] : null; c.lastVis = visF.length ? visF[visF.length - 1] : null;
    c.n = c.parent ? Math.max(1, (c.lastVis ?? c.gs) + 1 - c.gs, Math.round((c.dur || 0) * fps)) : N;
  }

  // ---- 3. per composition: entries -> layers with tracks
  const fetchUrl = (u) => fetch(u);
  const origin = new URL(page.url()).origin;
  const fileFor = async (url, sub) => {
    // project-local file for a page URL, or a download into assets/<sub>
    if (url.startsWith(origin)) return join(projectDir, decodeURIComponent(new URL(url).pathname));
    if (url.startsWith("data:")) { const m = url.match(/^data:([^;,]+)[^,]*,(.*)$/s); const ext = (m[1].split("/")[1] || "bin").replace("svg+xml", "svg"); const p = join(out, "assets", sub, md5(url) + "." + ext); writeFileSync(p, url.includes(";base64,") ? Buffer.from(m[2], "base64") : decodeURIComponent(m[2])); return p; }
    const p = join(out, "assets", sub, md5(url) + extname(new URL(url).pathname));
    if (!existsSync(p)) writeFileSync(p, Buffer.from(await (await fetchUrl(url)).arrayBuffer()));
    return p;
  };
  const sharp = (() => { try { return hf.require("sharp"); } catch { return null; } })();
  const ffmpeg = resolveFfmpeg();
  const images = new Map(), videos = new Map();
  async function imageAsset(src) {
    if (images.has(src)) return images.get(src);
    let p = await fileFor(src, "images"), ext = extname(p).toLowerCase(), res;
    if (AE_IMAGE.has(ext)) { res = rel(copyInto(p, "assets/images")); }
    else if (sharp) {
      const dst = join(out, "assets/images", md5(src) + ".png");
      await sharp(p, ext === ".svg" ? { density: 288 } : {}).png().toFile(dst);
      res = rel(dst);
    } else { warn(`image ${basename(p)}: format ${ext} not importable and sharp is unavailable`); res = null; }
    images.set(src, res); return res;
  }
  function copyInto(p, sub) { const dst = join(out, sub, basename(p)); if (!existsSync(dst)) copyFileSync(p, dst); return dst; }
  const rel = (p) => p.slice(out.length + 1).replace(/\\/g, "/");
  async function videoAsset(src) {
    if (videos.has(src)) return videos.get(src);
    const p = await fileFor(src, "video"), ext = extname(p).toLowerCase();
    let res = null;
    if (AE_VIDEO.has(ext)) res = rel(copyInto(p, "assets/video"));
    else if (ffmpeg) {
      const dst = join(out, "assets/video", basename(p, ext) + ".mp4");
      const r = spawnSync(ffmpeg, ["-y", "-loglevel", "error", "-i", p, "-c:v", "libx264", "-crf", "14", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "256k", dst], { encoding: "utf8" });
      if (r.status === 0) res = rel(dst); else warn(`video ${basename(p)}: conversion to mp4 failed`);
    } else warn(`video ${basename(p)}: ${ext} is not importable in After Effects and ffmpeg is missing`);
    videos.set(src, res); return res;
  }
  // svg / bake rasterisation
  const svgPng = new Map();
  const svgScaleOf = (w, h) => Math.min(4, Math.max(0.5, 4096 / Math.max(1, w, h)));
  async function rasterSvg(svg, w, h) {
    const sc = svgScaleOf(w, h);
    const id = md5(svg + "@" + sc.toFixed(3));
    if (!svgPng.has(id)) {
      const url = await page.evaluate(async (src, w, h, sc) => {
        const img = new Image(); img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(src);
        await img.decode();
        const c = document.createElement("canvas"); c.width = Math.max(1, Math.ceil(w * sc)); c.height = Math.max(1, Math.ceil(h * sc));
        c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
        return c.toDataURL("image/png");
      }, svg, w, h, sc);
      writeFileSync(join(out, "assets/svg", id + ".png"), Buffer.from(url.split(",")[1], "base64"));
      svgPng.set(id, `assets/svg/${id}.png`);
    }
    return svgPng.get(id);
  }
  let bakePage = null;
  const bakePng = new Map();
  async function rasterBake(e) {
    if (bakePng.has(e.sig)) return bakePng.get(e.sig);
    if (!bakePage) {
      bakePage = await P.browser.newPage();
      await bakePage.setViewport({ width: 64, height: 64, deviceScaleFactor: 2 });
      await bakePage.goto(origin + "/__hf2ae_blank__", { waitUntil: "load" }).catch(() => {});
      await bakePage.setContent(`<html><head><base href="${origin}/"></head><body style="margin:0;background:transparent"></body></html>`);
    }
    const W = Math.ceil(e.w + 2 * e.pad), H = Math.ceil(e.h + 2 * e.pad);
    await bakePage.setViewport({ width: Math.max(1, W), height: Math.max(1, H), deviceScaleFactor: 2 });
    await bakePage.evaluate((st, pad) => {
      document.body.innerHTML = "";
      const d = document.createElement("div");
      Object.assign(d.style, st, { position: "absolute", left: pad + "px", top: pad + "px", boxSizing: "border-box", margin: "0" });
      document.body.appendChild(d);
      return Promise.all([...document.images].map((i) => i.decode().catch(() => {})));
    }, e.style, e.pad);
    await new Promise((r) => setTimeout(r, 30));
    await bakePage.evaluate(() => document.fonts.ready);
    const file = join(out, "assets/bake", e.sig + ".png");
    await bakePage.screenshot({ path: file, omitBackground: true, clip: { x: 0, y: 0, width: Math.max(1, W), height: Math.max(1, H) } });
    bakePng.set(e.sig, `assets/bake/${e.sig}.png`);
    return bakePng.get(e.sig);
  }

  const fontUse = new Map();
  const manifest = { tool: "hyperframes-to-after-effects", version: 1, project: projectDir, fps, canvasFps: CF, width: P.width, height: P.height,
    duration: N / fps, root: rootC.cid, comps: [], audio: [], fonts: [], warnings: [] };
  let totalLayers = 0, totalKeys = 0, totalNulls = 0, totalParented = 0;
  for (const c of comps.values()) {
    if (only && !only.includes(c.cid) && c.parent) continue;
    const local = (gf) => gf - c.gs;
    // collect entries by key over the composition's own frames
    const byKey = new Map();
    for (let gf = Math.max(0, c.gs); gf < Math.min(N, c.gs + c.n); gf++) {
      const ents = c.frames[gf]; if (!ents) continue;
      for (const e of ents) {
        if (!byKey.has(e.k)) byKey.set(e.k, { first: e, at: new Array(c.n).fill(null) });
        byKey.get(e.k).at[local(gf)] = e;
      }
    }
    // absent frames hold the nearest known state, invisible
    const fill = (at) => { let last = at.find(Boolean); return at.map((e) => { if (e) { last = e; return e; } return { ...last, o: 0 }; }); };

    // ---- GSAP tween boundaries as key hints (frames local to this composition)
    const EVc = EV[c.cid] || {};
    const hintsFor = (ek) => {
      const ev = EVc[ek]; if (!ev) return [];
      const s = new Set();
      for (const [tcid, t] of ev) { const tc = comps.get(tcid); if (!tc) continue; s.add(Math.round(tc.gs + t * fps) - c.gs); }
      return [...s];
    };
    // the element's own tweens in this composition's frames, with the ease formula when ours matches GSAP's
    const twFor = (ek) => (TW[c.cid] || {})[ek]?.map((t) => {
      const tc = comps.get(t.cid); if (!tc) return null;
      const F0 = tc.gs + t.t0 * fps - c.gs, Fd = t.d * fps, Fc = (t.d + t.rd) * fps;
      let fx = parseFx(t.ease);
      if (fx && !fxMatches(fx, t.samples)) { fxSkipped.add(t.ease); fx = null; }
      const r = t.repeat < 0 ? 1e6 : t.repeat;
      return { F0, Fd, fx, loop: r > 0 ? { F0, Fd, Fc, yoyo: t.yoyo, FEnd: F0 + (r + 1) * Fc - t.rd * fps } : null };
    }).filter(Boolean) || [];

    // ---- parenting: a wrapper whose transform animates relative to its own parent, and that carries two or more layers,
    // becomes the After Effects parent of everything inside it: its own shape layer when it has one on every frame,
    // else a Null. Everything else keeps composition-space transforms (as before).
    const ownerOf = (k) => k.replace(/^(clip|node):/, "").replace(/@[^/]*$/, "").replace(/#t[\d.]*$/, "");
    const chainOf = (ek) => { const s = ek.split("/"), o = []; for (let i = s.length; i >= 2; i--) o.push(s.slice(0, i).join("/")); return o; };
    const nodeFr = new Map(), nodeAt = new Map(), nodeMeta = new Map(), owners = [];
    for (const [k, { first, at }] of byKey) {
      if (first.t === "node") { const ek = ownerOf(k); nodeFr.set(ek, fill(at)); nodeAt.set(ek, at); nodeMeta.set(ek, first); }
      else if (first.t !== "clip") owners.push(ownerOf(k));
    }
    const carried = (ek) => owners.filter((o) => o === ek || o.startsWith(ek + "/")).length;
    const boxOf = (ek) => { const b = byKey.get(ek), na = nodeAt.get(ek); return !!(b && b.first.t === "box" && na && na.every((e, i) => !e || b.at[i])); };
    const active = new Map();
    for (const ek of [...nodeFr.keys()].sort((a, b) => a.split("/").length - b.split("/").length)) {
      if (carried(ek) < 2) continue;
      const fr = nodeFr.get(ek);
      if (fr.some((e) => Math.abs(det(e.L)) < 1e-6)) continue; // its children could not be expressed in its space
      const par = chainOf(ek).slice(1).find((a) => active.has(a)) || null;
      const loc = localFrames(fr, par ? nodeFr.get(par) : null, null);
      if (!loc) continue;
      const rot = unwrapDeg(loc), f0 = loc[0], sy = (L) => det(L) / sx(L);
      const moves = loc.some((e, i) => Math.abs(e.x - f0.x) > 0.25 || Math.abs(e.y - f0.y) > 0.25 || Math.abs(sx(e.L) - sx(f0.L)) > 0.0015 ||
        Math.abs(sy(e.L) - sy(f0.L)) > 0.0015 || Math.abs(rot[i] - rot[0]) > 0.05);
      if (moves) active.set(ek, { parent: par, box: boxOf(ek) });
    }
    const parentRef = (ek) => (active.get(ek).box ? ek : "node:" + ek);
    // nearest usable parent of an entry, its frames in that parent's space (position at the anchor point)
    const resolveParent = (k, t, fr, org) => {
      const own = ownerOf(k);
      const selfOk = t === "text" || t === "clip" || (k === own && active.has(own) && !active.get(own).box);
      const cands = (selfOk ? chainOf(own) : chainOf(own).slice(1)).filter((a) => active.has(a));
      for (const a of cands) { const loc = localFrames(fr, nodeFr.get(a), org); if (loc) return { parent: parentRef(a), loc }; }
      return { parent: null, loc: localFrames(fr, null, org) };
    };
    const nodes = [];
    for (const [ek, A] of active) {
      if (A.box) continue;
      const m = nodeMeta.get(ek);
      const loc = localFrames(nodeFr.get(ek), A.parent ? nodeFr.get(A.parent) : null, m.org);
      const tr = transformTracks(loc, hintsFor(ek), twFor(ek));
      nodes.push({ k: "node:" + ek, label: m.label, parent: A.parent ? parentRef(A.parent) : null, org: m.org || [0, 0], ...tr, op: { v: [100] } });
    }

    const layers = [], clips = [];
    for (const [k, { first, at }] of byKey) {
      if (first.t === "node") continue;
      const fr = fill(at);
      const hints = hintsFor(ownerOf(k)), tws = twFor(ownerOf(k));
      const org = first.org || [0, 0];
      if (first.t === "clip") {
        // one clip can change kind over time (a clip-path wipe that ends as plain overflow: hidden): then every frame
        // becomes a path, so the matte never goes empty
        const kinds = new Set(fr.map((e) => e.shape.kind));
        if (kinds.size > 1) for (let i = 0; i < fr.length; i++) fr[i] = { ...fr[i], shape: { kind: "poly", pts: shapeToPts(fr[i].shape) } };
        const shapeKind = fr[0].shape.kind;
        const R = resolveParent(k, "clip", fr, [0, 0]);
        const cl = { k, t: "clip", clip: first.clip || null, kind: shapeKind, parent: R.parent, org: [0, 0], ...transformTracks(R.loc, hints, tws) };
        cl.op = { v: [100] };
        if (shapeKind === "rrect") { cl.rect = track(fr, (e) => (e.shape.kind === "rrect" ? [e.shape.x, e.shape.y, e.shape.w, e.shape.h, e.shape.r] : [0, 0, e.w, e.h, 0]), [0.3, 0.3, 0.3, 0.3, 0.3]); }
        else if (shapeKind === "ellipse") { cl.ellipse = track(fr, (e) => [e.shape.cx, e.shape.cy, e.shape.rx, e.shape.ry], [0.3, 0.3, 0.3, 0.3]); }
        else { cl.path = holds(fr, (e) => (e.shape.pts || []).map((p) => [r4(p[0]), r4(p[1])])); }
        clips.push(cl);
        continue;
      }
      // inline svg as native shapes: same shapes in every frame (geometry may move, paint may change), else a picture below
      if (first.t === "svg") {
        const why = fr.map((e) => e.vec && e.vec.why).find(Boolean);
        const sig = (e) => (e.vec && e.vec.items ? e.vec.items.map((it) => it.tag + ":" + it.subs.map((s) => s.v.length + (s.c ? "c" : "o")).join(",")).join("|") : null);
        const s0 = sig(fr[0]);
        if (!why && s0 && fr.every((e) => sig(e) === s0)) {
          const R = resolveParent(k, first.t, fr, org);
          const items = fr[0].vec.items.map((it0, ii) => vectorItem(fr.map((e) => e.vec.items[ii]), it0, hints, tws));
          layers.push({ k, t: "vsvg", n: first.n, z: first.z, clip: first.clip || null, parent: R.parent, org, ...transformTracks(R.loc, hints, tws),
            blur: etrack(fr, (e) => [e.blur], [0.1], hints, tws), blend: first.blend, w: first.w, h: first.h, items });
          looks(layers[layers.length - 1], fr);
          nVec++;
          continue;
        }
        warn(`svg ${k.split("/").pop()}: kept as a picture (${why || "its shapes change between frames"})`);
      }
      // svg and baked boxes that change look: per-variant layers, or a PNG sequence past the limit
      if ((first.t === "svg" || first.t === "bake")) {
        const sigs = [...new Set(fr.map((e) => e.sig))];
        if (sigs.length > VARIANT_LIMIT) {
          const dir = `v${md5(c.cid + k)}`; mkdirSync(join(out, "assets/seq", dir), { recursive: true });
          const idx = new Map(); const seq = [];
          for (const e of fr) {
            if (!idx.has(e.sig)) {
              const src = first.t === "svg" ? await rasterSvg(e.svg, e.w, e.h) : await rasterBake(e);
              copyFileSync(join(out, src), join(out, "assets/seq", dir, `f_${String(idx.size).padStart(5, "0")}.png`));
              idx.set(e.sig, idx.size);
            }
            seq.push(idx.get(e.sig));
          }
          const R = resolveParent(k, first.t, fr, org);
          const lay = { k, t: "seq", n: first.n, z: first.z, clip: first.clip || null, parent: R.parent, org, ...transformTracks(R.loc, hints, tws), blur: etrack(fr, (e) => [e.blur], [0.1], hints, tws),
            blend: first.blend, dir: `assets/seq/${dir}`, pngs: idx.size, seq, seqFps: fps, scaleMul: first.t === "svg" ? (1 / svgScaleOf(first.w, first.h)) : 0.5,
            offset: first.t === "bake" ? [-first.pad, -first.pad] : [0, 0], w: first.w, h: first.h };
          layers.push(looks(lay, fr));
          continue;
        }
        for (const sig of sigs) {
          const fv = fr.map((e) => (e.sig === sig ? e : { ...e, o: 0 }));
          const e0 = fr.find((e) => e.sig === sig);
          const src = first.t === "svg" ? await rasterSvg(e0.svg, e0.w, e0.h) : await rasterBake(e0);
          const R = resolveParent(k, first.t, fv, org);
          layers.push(looks({ k: sigs.length > 1 ? k + "@" + sig : k, t: "still", n: first.n, z: first.z, clip: first.clip || null, parent: R.parent, org, ...transformTracks(R.loc, hints, tws),
            blur: etrack(fv, (e) => [e.blur], [0.1], hints, tws), blend: first.blend, src, scaleMul: first.t === "svg" ? (1 / svgScaleOf(e0.w, e0.h)) : 0.5,
            offset: first.t === "bake" ? [-e0.pad, -e0.pad] : [0, 0], w: e0.w, h: e0.h, from: first.t }, fv));
        }
        continue;
      }
      const R = resolveParent(k, first.t, fr, org);
      // text: the anchor track carries the transform-origin, so the layer itself gets no extra anchor offset
      const lay = { k, t: first.t, n: first.n, z: first.z, clip: first.clip || null, parent: R.parent, org: first.t === "text" ? [0, 0] : org,
        ...transformTracks(R.loc, hints, tws), blur: etrack(fr, (e) => [e.blur], [0.1], hints, tws), blend: first.blend };
      if (first.t === "box") {
        lay.size = etrack(fr, (e) => [e.w, e.h], [0.25, 0.25], hints, tws);
        lay.r = etrack(fr, (e) => [e.r], [0.25], hints, tws);
        lay.bg = track(fr, (e) => e.bg, [0.004, 0.004, 0.004, 0.004]);
        lay.border = track(fr, (e) => [e.bw, ...e.bc], [0.1, 0.004, 0.004, 0.004, 0.004]);
        lay.dash = holds(fr, (e) => e.ds);
        lay.outline = track(fr, (e) => [e.ow, ...e.oc, e.oo], [0.1, 0.004, 0.004, 0.004, 0.004, 0.1]);
        if (fr.some((e) => e.sh)) lay.shadow = track(fr, (e) => (e.sh ? [e.sh.x, e.sh.y, ...e.sh.c] : [0, 0, 0, 0, 0, 0]), [0.25, 0.25, 0.004, 0.004, 0.004, 0.004]);
        if (fr.some((e) => e.soft)) lay.soft = track(fr, (e) => shadowVals(e.soft), SHADOW_TOL);
        if (fr.some((e) => e.ins)) lay.ins = track(fr, (e) => shadowVals(e.ins), SHADOW_TOL);
        if (fr.some((e) => e.bd > 0)) lay.bd = etrack(fr, (e) => [e.bd || 0], [0.1], hints, tws); // backdrop-filter: blur()
        if (first.grad) { lay.grad = first.grad; if (fr.some((e) => JSON.stringify(e.grad) !== JSON.stringify(first.grad))) warn(`${k.split("/").pop()}: its gradient changes over time; the first one is kept`); }
      } else if (first.t === "text") {
        lay.anchor = track(fr, (e) => [-e.lx + org[0], -e.ly + org[1]], [0.25, 0.25]);
        const doc = holds(fr, (e) => ({ txt: e.txt, ff: e.ff, fw: e.fw, fst: e.fst, fs: e.fs, ls: r4(e.ls), tw: Math.round(e.tw * 10) / 10, col: e.col.slice(0, 3).map(r4) }));
        const K = doc.v ? [[0, doc.v]] : doc.k;
        lay.doc0 = K[0][1];
        lay.plan = planText(K, fps);
        // style changes other than text and colour (size, weight) inside one layer are rare: the first style is kept
        if (K.some(([, d]) => d.fs !== K[0][1].fs || d.ff !== K[0][1].ff || d.fw !== K[0][1].fw)) warn(`text "${K[0][1].txt.slice(0, 24)}": font or size changes over time; the first style is kept`);
        if (first.stroke) lay.stroke = first.stroke;
        if (fr.some((e) => e.tsh)) lay.soft = track(fr, (e) => shadowVals(e.tsh), SHADOW_TOL);
        if (fr.some((e) => e.shimmer)) {
          const s0 = fr.find((e) => e.shimmer).shimmer;
          let f0 = fr.length - 1, f1 = 0;
          for (let fi = 0; fi < fr.length; fi++) if (fr[fi].o > 0.01) { if (fi < f0) f0 = fi; if (fi > f1) f1 = fi; }
          if (f1 < f0) { f0 = 0; f1 = fr.length - 1; }
          lay.shimmer = {
            cx: etrack(fr, (e) => [e.shimmer ? e.shimmer.cx : s0.cx], [0.5], hints, tws),
            cy: etrack(fr, (e) => [e.shimmer ? e.shimmer.cy : s0.cy], [0.5], hints, tws),
            w: Math.max(8, s0.sizeW * s0.ks), h: Math.max(8, s0.h * s0.ks),
            angle: s0.angle, peak: s0.peak, inF: f0, outF: f1 + 1,
          };
        }
        for (const [, d] of K) { const key = `${d.ff}|${d.fw}|${d.fst}`; if (!fontUse.has(key)) fontUse.set(key, { ff: d.ff, fw: d.fw, fst: d.fst }); }
      } else if (first.t === "image" || first.t === "video") {
        lay.src = first.t === "image" ? await imageAsset(first.src) : await videoAsset(first.src);
        Object.assign(lay, { w: first.w, h: first.h, nw: first.nw, nh: first.nh, fit: first.fit, opos: first.opos, r: first.r });
        // pixel size of the file After Effects imports (an SVG is rasterised larger than its natural size)
        if (first.t === "image" && lay.src && sharp) { try { const m = await sharp(join(out, lay.src)).metadata(); lay.fileW = m.width; lay.fileH = m.height; } catch {} }
        if (first.t === "video") Object.assign(lay, { vstart: first.start, vdur: first.dur, mediaStart: first.mediaStart, rate: first.rate, muted: first.muted, audio: first.audio, vol: first.vol });
        if (!lay.src) { warn(`${first.t} ${first.src}: skipped`); continue; }
      } else if (first.t === "canvas") {
        const cv = canv[first.ckey];
        Object.assign(lay, { w: first.w, h: first.h });
        if (!cv || !cv.n) continue; // never drew anything
        // the canvas sequence is global: slice this composition's span, at canvas fps
        const a = Math.floor(c.gs / step), seq = cv.seq.slice(Math.max(0, a), Math.max(0, a) + Math.ceil(c.n / step));
        Object.assign(lay, { dir: `assets/seq/${cv.dir}`, pngs: cv.n, seq, seqFps: CF });
      } else if (first.t === "comp") {
        const child = comps.get(first.cid);
        Object.assign(lay, { cid: first.cid, w: first.w, h: first.h, startF: child.gs - c.gs, inF: child.firstVis !== null ? child.firstVis - c.gs : null, outF: child.lastVis !== null ? child.lastVis + 1 - c.gs : null });
      }
      layers.push(looks(lay, fr));
    }
    const zcmp = (a, b) => { const za = [].concat(a.z), zb = [].concat(b.z); for (let i = 0; i < Math.max(za.length, zb.length); i++) { const d = (za[i] || 0) - (zb[i] || 0); if (d) return d; } return 0; };
    const paint = layers.sort((a, b) => zcmp(a, b) || a.n - b.n);
    totalLayers += paint.length;
    const file = `comps/${c.cid.replace(/[^\w.-]+/g, "_")}.json`;
    writeFileSync(join(out, file), JSON.stringify({ cid: c.cid, frames: c.n, layers: paint, clips, nodes }));
    const tk = (l) => ["px", "py", "scale", "rot", "op"].reduce((s, p) => s + keyCount(l[p]), 0);
    const compKeys = [...paint, ...clips, ...nodes].reduce((s, l) => s + tk(l), 0);
    for (const l of [...paint, ...clips, ...nodes]) for (const p of ["px", "py", "scale", "rot", "op", "blur", "size", "r"]) {
      if (!l[p] || !l[p].k) continue;
      nFx += l[p].k.filter((k) => k[2] && k[2].fx).length; if (l[p].loop) nLoop += l[p].loop.length;
    }
    totalKeys += compKeys; totalNulls += nodes.length; totalParented += paint.filter((l) => l.parent).length;
    manifest.comps.push({ cid: c.cid, label: c.label, parent: c.parent, w: c.w, h: c.h, frames: c.n, bg: c.bg, file });
    log(`  ${c.cid}: ${c.n} frames, ${paint.length} layers (${["text", "box", "vsvg", "still", "image", "video", "canvas", "seq", "comp"].map((t) => `${paint.filter((l) => l.t === t).length} ${t}`).filter((s) => !s.startsWith("0 ")).join(", ")}), ${clips.length} clips, ${nodes.length} nulls, ${paint.filter((l) => l.parent).length} parented, ${compKeys} transform keys`);
  }

  // ---- 3b. optional modular sub-precomp splitting (--sections JSON)
  if (sections && existsSync(sections)) {
    const secCfg = JSON.parse(readFileSync(sections, "utf8"));
    const compData = new Map();
    for (const mc of manifest.comps) compData.set(mc.cid, JSON.parse(readFileSync(join(out, mc.file), "utf8")));
    for (const sc of secCfg) {
      const srcMeta = manifest.comps.find((m) => m.cid === sc.fromComp);
      const srcData = compData.get(sc.fromComp);
      const tgtData = compData.get(sc.targetComp || sc.fromComp);
      if (!srcData || !tgtData || !srcMeta) continue;
      const rx = new RegExp(sc.pattern);
      const matchedLayers = [], keepLayers = [];
      for (const l of srcData.layers) (rx.test(l.k) ? matchedLayers : keepLayers).push(l);
      if (!matchedLayers.length) continue;
      srcData.layers = keepLayers;
      const matchedClips = [], keepClips = [];
      for (const cl of (srcData.clips || [])) (rx.test(cl.k) ? matchedClips : keepClips).push(cl);
      srcData.clips = keepClips;
      const matchedNodes = [], keepNodes = [];
      for (const nd of (srcData.nodes || [])) (rx.test(nd.k) ? matchedNodes : keepNodes).push(nd);
      srcData.nodes = keepNodes;
      const matchedClipKeys = new Set(matchedClips.map((c) => c.k));
      const cleanItem = (it) => {
        if (sc.attachParent && it.parent === sc.attachParent) it.parent = null;
        if (it.clip && !matchedClipKeys.has(it.clip)) it.clip = null;
      };
      matchedLayers.forEach(cleanItem); matchedClips.forEach(cleanItem); matchedNodes.forEach(cleanItem);
      // active frame span inside section
      let sIn = sc.inF ?? null, sOut = sc.outF ?? null;
      if (sIn === null && sc.trimAuto) {
        let minF = srcMeta.frames, maxF = 0;
        for (const l of matchedLayers) {
          if (l.shimmer) { minF = Math.min(minF, l.shimmer.inF); maxF = Math.max(maxF, l.shimmer.outF); continue; }
          if (l.op && l.op.k) {
            for (const [f, v] of l.op.k) if (v[0] > 0.5) { minF = Math.min(minF, f); maxF = Math.max(maxF, f); }
          } else if (l.op && l.op.v && l.op.v[0] > 0.5) { minF = 0; maxF = srcMeta.frames; }
        }
        if (maxF > minF) { sIn = Math.max(0, minF); sOut = Math.min(srcMeta.frames, maxF + 2); }
      }
      const subFile = `comps/${sc.id.replace(/[^\w.-]+/g, "_")}.json`;
      const subData = { cid: sc.id, frames: srcMeta.frames, layers: matchedLayers, clips: matchedClips, nodes: matchedNodes };
      compData.set(sc.id, subData);
      manifest.comps.push({ cid: sc.id, label: sc.label || sc.id, parent: sc.targetComp || sc.fromComp, w: srcMeta.w, h: srcMeta.h, frames: srcMeta.frames, bg: null, file: subFile });
      const compLayer = {
        k: `comp:${sc.id}`, t: "comp", n: sc.n ?? 0, cid: sc.id, label: sc.label || sc.id,
        w: srcMeta.w, h: srcMeta.h, startF: 0, inF: sIn, outF: sOut,
        parent: sc.targetComp && sc.targetComp !== sc.fromComp ? null : (sc.attachParent || null),
        collapse: !!sc.collapse, z: sc.z || [1, 10, 12],
        px: { v: [0] }, py: { v: [0] }, scale: { v: [100, 100] }, rot: { v: [0] }, op: { v: [100] }, org: [0, 0],
      };
      tgtData.layers.push(compLayer);
    }
    const zcmp = (a, b) => { const za = [].concat(a.z || 0), zb = [].concat(b.z || 0); for (let i = 0; i < Math.max(za.length, zb.length); i++) { const d = (za[i] || 0) - (zb[i] || 0); if (d) return d; } return 0; };
    for (const mc of manifest.comps) {
      const d = compData.get(mc.cid);
      if (d.layers.some((l) => l.z !== undefined)) d.layers.sort((a, b) => zcmp(a, b) || (a.n || 0) - (b.n || 0));
      writeFileSync(join(out, mc.file), JSON.stringify(d));
    }
    log(`  sections: split into ${manifest.comps.length} total compositions`);
  }

  // ---- 4. audio
  let domAudio = await page.evaluate(() => window.__hf2ae.audio());
  if (audioMap && existsSync(audioMap)) {
    const am = JSON.parse(readFileSync(audioMap, "utf8"));
    domAudio = am.replaceOriginalAudio ? (am.tracks || []) : [...domAudio, ...(am.tracks || [])];
  }
  const copiedAudio = new Map();
  for (const a of domAudio) {
    if (!a.src) continue;
    const rawP = existsSync(a.src) ? resolve(a.src) : await fileFor(a.src, "audio");
    const ext = extname(rawP).toLowerCase();
    let file = copiedAudio.get(rawP) || null;
    if (!file) {
      if (AE_AUDIO.has(ext)) file = rel(copyInto(rawP, "assets/audio"));
      else if (ffmpeg) { const dst = join(out, "assets/audio", basename(rawP, ext) + ".wav"); if (spawnSync(ffmpeg, ["-y", "-loglevel", "error", "-i", rawP, dst]).status === 0) file = rel(dst); }
      if (file) copiedAudio.set(rawP, file);
    }
    if (!file) { warn(`audio ${basename(rawP)}: not importable`); continue; }
    if (a.fx) warn(`audio "${a.label}": data-fx-chain / data-automation are not converted (volume only)`);
    manifest.audio.push({ ...a, file, cid: a.cid || rootC.cid });
  }

  // ---- 5. fonts
  const faces = await page.evaluate(() => window.__hf2ae.fontFaces());
  manifest.fonts = await resolveFonts({ hf, usage: [...fontUse.values()], faces, fetchUrl, serverOrigin: origin, projectDir, fontsDir: join(out, "fonts"), log });
  manifest.warnings = [...warnings];
  writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest, null, 1));
  await P.close();
  const report = [`hyperframes-to-after-effects export: ${projectDir}`, `${manifest.comps.length} compositions, ${totalLayers} layers, ${N} frames at ${fps} fps, ${((Date.now() - T0) / 1000).toFixed(0)} s`,
    `keys: ${totalKeys} transform keys with temporal ease, ${totalNulls} null parents, ${totalParented} parented layers`,
    `vector: ${nVec} inline svg as shape layers`,
    `expressions: ${nFx} elastic / bounce segments, ${nLoop} repeat loops${expressions ? "" : " (off: --no-expressions)"}${fxSkipped.size ? "; formula mismatch, kept as keys: " + [...fxSkipped].join(", ") : ""}`,
    "", "fonts:", ...[...new Set(manifest.fonts.map((f) => `  ${f.cssFamily} ${f.weight}${f.italic ? " italic" : ""} -> ${f.family} ${f.style}${f.file ? "  [" + f.file + "]" : ""}`))],
    "", "warnings:", ...(manifest.warnings.length ? manifest.warnings.map((w) => "  " + w) : ["  none"])].join("\n");
  writeFileSync(join(out, "export_report.txt"), report);
  log(report);
  return manifest;
}
