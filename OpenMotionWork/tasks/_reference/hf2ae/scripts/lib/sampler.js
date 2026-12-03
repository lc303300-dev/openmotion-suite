// sampler.js: runs inside the HyperFrames page (added with page.addScriptTag). Defines window.__hf2ae:
//   prepare()      once after load: discovers the composition tree and rewrites what the sampler cannot see into real
//                  elements (::before/::after with content -> spans, one-sided borders -> line spans; layout unchanged)
//   sample()       one frame: every visible element of every visible composition, in that composition's own space
//   canvases(fps)  changed <canvas> pixels as PNG data URLs
// Entry types: box, text, svg, image, video, canvas, bake (painted by the browser into a PNG), comp (a nested
// composition placed in its parent), clip (overflow / clip-path geometry other entries are matted by).
(() => {
  const rgba = (s) => { const m = (s || "").match(/[\d.]+/g); if (!m) return [0, 0, 0, 0]; return [m[0] / 255, m[1] / 255, m[2] / 255, m.length > 3 ? +m[3] : 1]; };
  const mul = (P, E) => [P[0] * E[0] + P[2] * E[1], P[1] * E[0] + P[3] * E[1], P[0] * E[2] + P[2] * E[3], P[1] * E[2] + P[3] * E[3]];
  const ctx = document.createElement("canvas").getContext("2d");
  const ascentCache = {};
  const ascent = (cs) => {
    const f = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    if (!(f in ascentCache)) { ctx.font = f; const m = ctx.measureText("Hg"); ascentCache[f] = m.fontBoundingBoxAscent; }
    return ascentCache[f];
  };
  const hash = (s) => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36); };
  // top-left of an element's local box in the composition's space, given its composed linear transform L
  const placement = (rect, L, w, h, base) => {
    const xs = [0, w * L[0], h * L[2], w * L[0] + h * L[2]], ys = [0, w * L[1], h * L[3], w * L[1] + h * L[3]];
    return [rect.left - base.left - Math.min(...xs), rect.top - base.top - Math.min(...ys)];
  };
  const px = (v, ref) => (String(v).endsWith("%") ? (parseFloat(v) / 100) * ref : parseFloat(v) || 0);
  const radius = (cs, w, h) => Math.min(px(cs.borderTopLeftRadius.split(" ")[0], Math.min(w, h)), Math.min(w, h) / 2);
  const shadows = (s) => {
    if (!s || s === "none") return [];
    return s.split(/,(?![^(]*\))/).map((part) => {
      const col = part.match(/rgba?\([^)]*\)/), rest = part.replace(/rgba?\([^)]*\)/, "").trim();
      const inset = /\binset\b/.test(rest), n = rest.replace("inset", "").trim().split(/\s+/).map(parseFloat);
      return { x: n[0] || 0, y: n[1] || 0, blur: n[2] || 0, spread: n[3] || 0, c: rgba(col ? col[0] : "rgb(0,0,0)"), inset };
    });
  };
  // CSS filter functions: blur, the colour functions as one affine 3x4 matrix on sRGB values (rows r, g, b: three
  // coefficients and a constant in 0..1, the Filter Effects spec matrices, applied left to right), opacity(), and
  // drop-shadow(). Anything else (url(), ...) is listed in `other`.
  const M_ID = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
  const mmul = (A, B) => { // A after B
    const o = [];
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) o.push(A[r * 4] * B[c] + A[r * 4 + 1] * B[4 + c] + A[r * 4 + 2] * B[8 + c]);
      o.push(A[r * 4] * B[3] + A[r * 4 + 1] * B[7] + A[r * 4 + 2] * B[11] + A[r * 4 + 3]);
    }
    return o;
  };
  const amount = (v, def = 1) => { v = String(v || "").trim(); if (!v) return def; return v.endsWith("%") ? parseFloat(v) / 100 : parseFloat(v); };
  const angleOf = (v) => { v = String(v || "0").trim(); const n = parseFloat(v) || 0; return v.endsWith("rad") ? n : v.endsWith("turn") ? n * 2 * Math.PI : v.endsWith("grad") ? (n * Math.PI) / 200 : (n * Math.PI) / 180; };
  function colourMatrix(fn, arg) {
    if (fn === "brightness") { const b = amount(arg); return [b, 0, 0, 0, 0, b, 0, 0, 0, 0, b, 0]; }
    if (fn === "contrast") { const c = amount(arg), k = 0.5 - 0.5 * c; return [c, 0, 0, k, 0, c, 0, k, 0, 0, c, k]; }
    if (fn === "invert") { const i = Math.min(1, amount(arg)), d = 1 - 2 * i; return [d, 0, 0, i, 0, d, 0, i, 0, 0, d, i]; }
    if (fn === "saturate") { const s = amount(arg); return [0.213 + 0.787 * s, 0.715 - 0.715 * s, 0.072 - 0.072 * s, 0, 0.213 - 0.213 * s, 0.715 + 0.285 * s, 0.072 - 0.072 * s, 0, 0.213 - 0.213 * s, 0.715 - 0.715 * s, 0.072 + 0.928 * s, 0]; }
    if (fn === "grayscale") { const g = 1 - Math.min(1, amount(arg)); return [0.2126 + 0.7874 * g, 0.7152 - 0.7152 * g, 0.0722 - 0.0722 * g, 0, 0.2126 - 0.2126 * g, 0.7152 + 0.2848 * g, 0.0722 - 0.0722 * g, 0, 0.2126 - 0.2126 * g, 0.7152 - 0.7152 * g, 0.0722 + 0.9278 * g, 0]; }
    if (fn === "sepia") { const s = 1 - Math.min(1, amount(arg)); return [0.393 + 0.607 * s, 0.769 - 0.769 * s, 0.189 - 0.189 * s, 0, 0.349 - 0.349 * s, 0.686 + 0.314 * s, 0.168 - 0.168 * s, 0, 0.272 - 0.272 * s, 0.534 - 0.534 * s, 0.131 + 0.869 * s, 0]; }
    if (fn === "hue-rotate") { const a = angleOf(arg), c = Math.cos(a), s = Math.sin(a);
      return [0.213 + c * 0.787 - s * 0.213, 0.715 - c * 0.715 - s * 0.715, 0.072 - c * 0.072 + s * 0.928, 0,
        0.213 - c * 0.213 + s * 0.143, 0.715 + c * 0.285 + s * 0.14, 0.072 - c * 0.072 - s * 0.283, 0,
        0.213 - c * 0.213 - s * 0.787, 0.715 - c * 0.715 + s * 0.715, 0.072 + c * 0.928 + s * 0.072, 0]; }
    return null;
  }
  const filterOf = (s) => {
    const res = { blur: 0, mat: null, op: 1, ds: null, other: [] };
    if (!s || s === "none") return res;
    let i = 0;
    while (i < s.length) {
      const m = /([a-z-]+)\(/.exec(s.slice(i)); if (!m) break;
      let j = i + m.index + m[0].length, depth = 1; const a0 = j;
      while (j < s.length && depth) { if (s[j] === "(") depth++; else if (s[j] === ")") depth--; j++; }
      const fn = m[1], arg = s.slice(a0, j - 1).trim(); i = j;
      if (fn === "blur") { res.blur = Math.hypot(res.blur, parseFloat(arg) || 0); continue; }
      if (fn === "opacity") { res.op *= Math.min(1, amount(arg)); continue; }
      if (fn === "drop-shadow") { const sh = shadows(arg)[0]; if (sh && !res.ds) { res.ds = sh; continue; } }
      const cm = colourMatrix(fn, arg);
      if (cm) { res.mat = mmul(cm, res.mat || M_ID); continue; }
      res.other.push(fn);
    }
    return res;
  };
  // background-image: one CSS gradient with two opaque colours -> { type, a: [x, y], b: [x, y] (box px), c1, c2 } for a
  // Gradient Fill + Tint in After Effects; anything else -> null (the box is painted by the browser instead)
  function gradientOf(bg, w, h) {
    if (!bg || bg === "none") return null;
    const m = bg.match(/^(linear|radial)-gradient\((.*)\)$/s);
    if (!m || /\)\s*,\s*(linear|radial|url|conic)/.test(bg)) return null;
    const parts = m[2].split(/,(?![^(]*\))/).map((p) => p.trim());
    let dir = null;
    if (!/^rgba?\(/.test(parts[0])) dir = parts.shift();
    const stops = parts.map((p) => { const c = p.match(/rgba?\([^)]*\)/); const pos = p.replace(/rgba?\([^)]*\)/, "").trim(); return c ? { c: rgba(c[0]), p: pos ? parseFloat(pos) / (pos.endsWith("%") ? 100 : Math.hypot(w, h)) : null } : null; });
    if (stops.length !== 2 || stops.some((s) => !s || s.c[3] < 0.999)) return null;
    const p0 = stops[0].p ?? 0, p1 = stops[1].p ?? 1;
    if (m[1] === "linear") {
      let a = Math.PI; // default: to bottom
      if (dir) {
        if (/deg|rad|turn|grad/.test(dir)) a = angleOf(dir);
        else { const t = dir.replace("to", "").trim().split(/\s+/); const x = t.includes("right") ? 1 : t.includes("left") ? -1 : 0, y = t.includes("bottom") ? 1 : t.includes("top") ? -1 : 0;
          a = Math.atan2(x * h, -y * w); if (!x && !y) return null; if (t.length === 1) a = x ? (x > 0 ? Math.PI / 2 : -Math.PI / 2) : (y > 0 ? Math.PI : 0); }
      }
      const dx = Math.sin(a), dy = -Math.cos(a), len = Math.abs(w * dx) + Math.abs(h * dy), cx = w / 2, cy = h / 2;
      const A = [cx - (dx * len) / 2, cy - (dy * len) / 2], B = [cx + (dx * len) / 2, cy + (dy * len) / 2];
      const at = (p) => [A[0] + (B[0] - A[0]) * p, A[1] + (B[1] - A[1]) * p];
      return { type: 1, a: at(p0), b: at(p1), c1: stops[0].c, c2: stops[1].c };
    }
    // radial: only circles centred in the box (After Effects radial gradients are circular)
    const circ = dir ? /circle/.test(dir) : Math.abs(w - h) < 0.5;
    if (!circ || (dir && /at\s/.test(dir) && !/at (center|50% 50%)/.test(dir))) return null;
    let r = Math.hypot(w / 2, h / 2); // farthest-corner (default)
    if (dir && /closest-side/.test(dir)) r = Math.min(w, h) / 2; else if (dir && /farthest-side/.test(dir)) r = Math.max(w, h) / 2;
    else if (dir && /closest-corner/.test(dir)) r = Math.hypot(w / 2, h / 2); else if (dir && /(\d+(\.\d+)?)px/.test(dir)) r = parseFloat(dir.match(/(\d+(\.\d+)?)px/)[1]);
    if (p0 > 0.001) return null; // a radial gradient's first stop sits at its centre in After Effects
    return { type: 2, a: [w / 2, h / 2], b: [w / 2 + r * p1, h / 2], c1: stops[0].c, c2: stops[1].c };
  }
  const textCase = (t, tt) => (tt === "uppercase" ? t.toUpperCase() : tt === "lowercase" ? t.toLowerCase() : tt === "capitalize" ? t.replace(/\b\p{L}/gu, (c) => c.toUpperCase()) : t);
  // clip-path basic shapes in the element's local box: polygon / inset / circle / ellipse
  const clipShape = (s, w, h) => {
    if (!s || s === "none") return null;
    let m;
    if ((m = s.match(/^polygon\((.*)\)$/))) {
      const body = m[1].replace(/^(nonzero|evenodd)\s*,/, "");
      return { kind: "poly", pts: body.split(",").map((p) => { const [a, b] = p.trim().split(/\s+/); return [px(a, w), px(b, h)]; }) };
    }
    if ((m = s.match(/^inset\((.*)\)$/))) {
      const [box, round] = m[1].split(/\s+round\s+/);
      const v = box.trim().split(/\s+/); const t = px(v[0], h), r = px(v[1] ?? v[0], w), b = px(v[2] ?? v[0], h), l = px(v[3] ?? v[1] ?? v[0], w);
      return { kind: "rrect", x: l, y: t, w: Math.max(0, w - l - r), h: Math.max(0, h - t - b), r: round ? px(round.trim().split(/\s+/)[0], Math.min(w, h)) : 0 };
    }
    if ((m = s.match(/^(circle|ellipse)\((.*)\)$/))) {
      const [size, at] = m[2].split(/\s+at\s+/);
      const sz = (size || "").trim().split(/\s+/).filter(Boolean), c = (at || "50% 50%").trim().split(/\s+/);
      const ref = Math.hypot(w, h) / Math.SQRT2;
      const rx = m[1] === "circle" ? px(sz[0] || "50%", ref) : px(sz[0] || "50%", w), ry = m[1] === "circle" ? rx : px(sz[1] || "50%", h);
      const pos = (v, ref2) => (v === "center" ? ref2 / 2 : v === "left" || v === "top" ? 0 : v === "right" || v === "bottom" ? ref2 : px(v, ref2));
      return { kind: "ellipse", cx: pos(c[0], w), cy: pos(c[1] ?? "50%", h), rx, ry };
    }
    return { kind: "unsupported", css: s.slice(0, 60) };
  };
  // ---- inline SVG as vectors: every drawn shape as cubic-bezier subpaths in the <svg> box's CSS px, with its paint.
  // Anything After Effects shape layers cannot carry natively makes the whole <svg> fall back to a PNG (reason returned).
  const SVG_SHAPES = new Set(["path", "rect", "circle", "ellipse", "line", "polyline", "polygon"]);
  const SVG_SKIP = new Set(["defs", "title", "desc", "metadata", "style", "linearGradient", "radialGradient", "symbol", "script"]);
  // path data -> subpaths [{ v: [[x, y]], i: [[x, y]] absolute in-handles, o: absolute out-handles, closed }]
  function pathSubpaths(d) {
    const tok = String(d || "").match(/[MmLlHhVvCcSsQqTtAaZz]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g) || [];
    const subs = []; let cur = null, x = 0, y = 0, sx = 0, sy = 0, cmd = "", i = 0, lc = null, lq = null;
    const num = () => parseFloat(tok[i++]);
    const start = (px, py) => { cur = { v: [[px, py]], i: [[px, py]], o: [[px, py]], closed: false }; subs.push(cur); sx = px; sy = py; };
    const cubic = (c1x, c1y, c2x, c2y, px, py) => { if (!cur) start(x, y); cur.o[cur.o.length - 1] = [c1x, c1y]; cur.v.push([px, py]); cur.i.push([c2x, c2y]); cur.o.push([px, py]); x = px; y = py; };
    const line = (px, py) => cubic(x, y, px, py, px, py);
    const arc = (rx, ry, phi, fa, fs, px, py) => { // SVG endpoint arc -> cubic pieces of at most 90 degrees
      if (rx === 0 || ry === 0) { line(px, py); return; }
      rx = Math.abs(rx); ry = Math.abs(ry);
      const cp = Math.cos((phi * Math.PI) / 180), sp = Math.sin((phi * Math.PI) / 180);
      const dx = (x - px) / 2, dy = (y - py) / 2, x1 = cp * dx + sp * dy, y1 = -sp * dx + cp * dy;
      let lam = (x1 * x1) / (rx * rx) + (y1 * y1) / (ry * ry); if (lam > 1) { rx *= Math.sqrt(lam); ry *= Math.sqrt(lam); }
      const sgn = fa === fs ? -1 : 1, num2 = rx * rx * ry * ry - rx * rx * y1 * y1 - ry * ry * x1 * x1, den = rx * rx * y1 * y1 + ry * ry * x1 * x1;
      const co = sgn * Math.sqrt(Math.max(0, num2 / den)), cx1 = (co * rx * y1) / ry, cy1 = (-co * ry * x1) / rx;
      const cx = cp * cx1 - sp * cy1 + (x + px) / 2, cy = sp * cx1 + cp * cy1 + (y + py) / 2;
      const ang = (ux, uy, vx, vy) => { const a = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy); return a; };
      let t1 = ang(1, 0, (x1 - cx1) / rx, (y1 - cy1) / ry), dt = ang((x1 - cx1) / rx, (y1 - cy1) / ry, (-x1 - cx1) / rx, (-y1 - cy1) / ry);
      if (!fs && dt > 0) dt -= 2 * Math.PI; else if (fs && dt < 0) dt += 2 * Math.PI;
      const n = Math.max(1, Math.ceil(Math.abs(dt) / (Math.PI / 2) - 1e-9)), h = dt / n, k = (4 / 3) * Math.tan(h / 4);
      const pt = (t) => [cx + rx * Math.cos(t) * cp - ry * Math.sin(t) * sp, cy + rx * Math.cos(t) * sp + ry * Math.sin(t) * cp];
      const dr = (t) => [-rx * Math.sin(t) * cp - ry * Math.cos(t) * sp, -rx * Math.sin(t) * sp + ry * Math.cos(t) * cp];
      for (let s = 0; s < n; s++) {
        const a0 = t1 + s * h, a1 = a0 + h, p0 = pt(a0), p1 = pt(a1), d0 = dr(a0), d1 = dr(a1);
        cubic(p0[0] + k * d0[0], p0[1] + k * d0[1], p1[0] - k * d1[0], p1[1] - k * d1[1], s === n - 1 ? px : p1[0], s === n - 1 ? py : p1[1]);
      }
    };
    while (i < tok.length) {
      if (/[A-Za-z]/.test(tok[i])) cmd = tok[i++];
      const rel = cmd === cmd.toLowerCase(), C = cmd.toUpperCase(), ox = rel ? x : 0, oy = rel ? y : 0;
      if (C === "Z") { if (cur) { if (Math.hypot(x - sx, y - sy) > 1e-6) line(sx, sy); cur.closed = true; } x = sx; y = sy; lc = lq = null; cur = null; continue; }
      if (i >= tok.length || /[A-Za-z]/.test(tok[i])) { i++; continue; }
      if (C === "M") { start(num() + ox, num() + oy); x = sx; y = sy; cmd = rel ? "l" : "L"; lc = lq = null; continue; }
      if (C === "L") { line(num() + ox, num() + oy); lc = lq = null; }
      else if (C === "H") { line(num() + ox, y); lc = lq = null; }
      else if (C === "V") { line(x, num() + oy); lc = lq = null; }
      else if (C === "C") { const a = num() + ox, b = num() + oy, c = num() + ox, e = num() + oy, f = num() + ox, g = num() + oy; cubic(a, b, c, e, f, g); lc = [c, e]; lq = null; }
      else if (C === "S") { const r = lc ? [2 * x - lc[0], 2 * y - lc[1]] : [x, y], c = num() + ox, e = num() + oy, f = num() + ox, g = num() + oy; cubic(r[0], r[1], c, e, f, g); lc = [c, e]; lq = null; }
      else if (C === "Q" || C === "T") {
        let qx, qy; if (C === "Q") { qx = num() + ox; qy = num() + oy; } else { qx = lq ? 2 * x - lq[0] : x; qy = lq ? 2 * y - lq[1] : y; }
        const px = num() + ox, py = num() + oy;
        cubic(x + (2 / 3) * (qx - x), y + (2 / 3) * (qy - y), px + (2 / 3) * (qx - px), py + (2 / 3) * (qy - py), px, py); lq = [qx, qy]; lc = null;
      } else if (C === "A") { const rx = num(), ry = num(), ph = num(), fa = num(), fs = num(), px = num() + ox, py = num() + oy; arc(rx, ry, ph, fa ? 1 : 0, fs ? 1 : 0, px, py); lc = lq = null; }
      else i++;
    }
    for (const s of subs) if (s.closed && s.v.length > 1) { const l = s.v.length - 1; if (Math.hypot(s.v[l][0] - s.v[0][0], s.v[l][1] - s.v[0][1]) < 1e-6) { s.i[0] = s.i[l]; s.v.pop(); s.i.pop(); s.o.pop(); } }
    return subs.filter((s) => s.v.length > 1 || s.closed);
  }
  const ellipseD = (cx, cy, rx, ry) => `M${cx + rx},${cy}A${rx},${ry} 0 0 1 ${cx},${cy + ry}A${rx},${ry} 0 0 1 ${cx - rx},${cy}A${rx},${ry} 0 0 1 ${cx},${cy - ry}A${rx},${ry} 0 0 1 ${cx + rx},${cy}Z`;
  function shapeD(el) {
    const v = (a) => (el[a] && el[a].baseVal ? el[a].baseVal.value : parseFloat(el.getAttribute(a)) || 0);
    switch (el.tagName) {
      case "path": return el.getAttribute("d");
      case "rect": {
        const x = v("x"), y = v("y"), w = v("width"), h = v("height"); let rx = v("rx"), ry = v("ry");
        if (!el.hasAttribute("rx")) rx = ry; if (!el.hasAttribute("ry")) ry = rx; rx = Math.min(rx, w / 2); ry = Math.min(ry, h / 2);
        if (rx <= 0 || ry <= 0) return `M${x},${y}H${x + w}V${y + h}H${x}Z`;
        return `M${x + rx},${y}H${x + w - rx}A${rx},${ry} 0 0 1 ${x + w},${y + ry}V${y + h - ry}A${rx},${ry} 0 0 1 ${x + w - rx},${y + h}H${x + rx}A${rx},${ry} 0 0 1 ${x},${y + h - ry}V${y + ry}A${rx},${ry} 0 0 1 ${x + rx},${y}Z`;
      }
      case "circle": return ellipseD(v("cx"), v("cy"), v("r"), v("r"));
      case "ellipse": return ellipseD(v("cx"), v("cy"), v("rx"), v("ry"));
      case "line": return `M${v("x1")},${v("y1")}L${v("x2")},${v("y2")}`;
      case "polyline": case "polygon": { const p = [...el.points].map((q) => q.x + "," + q.y); return p.length ? "M" + p.join("L") + (el.tagName === "polygon" ? "Z" : "") : ""; }
    }
    return "";
  }
  const paint = (s) => (!s || s === "none" ? null : /^url\(/.test(s) ? "url" : rgba(s));
  // the <svg> as items, or { why } when it must stay a picture. A: user space of the svg's content -> svg box px.
  function svgVector(svg, L, P, base) {
    const det0 = L[0] * L[3] - L[1] * L[2];
    if (Math.abs(det0) < 1e-9) return { why: "scaled to zero" };
    const Li = [L[3] / det0, -L[1] / det0, -L[2] / det0, L[0] / det0];
    const items = []; let why = null;
    const visit = (node, opac) => {
      for (const ch of node.children) {
        if (why) return;
        const tag = ch.tagName;
        if (SVG_SKIP.has(tag)) continue;
        const cs = getComputedStyle(ch);
        if (cs.display === "none") continue;
        if (cs.filter !== "none" || cs.clipPath !== "none") { why = `<${tag}> has filter / clip-path`; return; }
        let maskTrim = null;
        const maskRaw = ch.getAttribute("mask") || (cs.mask && cs.mask !== "none" ? cs.mask : "");
        if (maskRaw && maskRaw !== "none") {
          const mm = maskRaw.match(/url\(\s*['"]?#([^'")\s]+)['"]?\s*\)/);
          const mEl = mm ? svg.querySelector("#" + CSS.escape(mm[1])) : null;
          const mPaths = mEl ? [...mEl.children].filter((n) => !SVG_SKIP.has(n.tagName) && getComputedStyle(n).display !== "none") : [];
          if (mPaths.length === 1 && SVG_SHAPES.has(mPaths[0].tagName)) {
            const mp = mPaths[0], mcs = getComputedStyle(mp);
            let mlen = 0; try { mlen = mp.getTotalLength(); } catch {}
            const marr = mcs.strokeDasharray && mcs.strokeDasharray !== "none" ? mcs.strokeDasharray.split(/[\s,]+/).map(parseFloat).filter(Number.isFinite) : [];
            if (mlen > 0 && marr.length) {
              maskTrim = { arr: marr, off: parseFloat(mcs.strokeDashoffset) || 0, len: mlen };
            } else { why = `<${tag}> has unsupported mask`; return; }
          } else { why = `<${tag}> has unsupported mask`; return; }
        }
        if (tag === "g" || tag === "a") { visit(ch, opac * parseFloat(cs.opacity)); continue; }
        if (!SVG_SHAPES.has(tag)) { why = `<${tag}>`; return; }
        const fill = paint(cs.fill), stroke = paint(cs.stroke);
        if (fill === "url" || stroke === "url") { why = "gradient or pattern paint"; return; }
        if (cs.markerStart !== "none" || cs.markerMid !== "none" || cs.markerEnd !== "none") { why = "markers"; return; }
        const m = ch.getScreenCTM(); if (!m) continue;
        // user -> screen -> composition -> svg box: u = Li (M p + t - base - P)
        const A = [Li[0] * m.a + Li[2] * m.b, Li[1] * m.a + Li[3] * m.b, Li[0] * m.c + Li[2] * m.d, Li[1] * m.c + Li[3] * m.d];
        const tx = m.e - base.left - P[0], ty = m.f - base.top - P[1], T = [Li[0] * tx + Li[2] * ty, Li[1] * tx + Li[3] * ty];
        const ap = (q) => [Math.round((A[0] * q[0] + A[2] * q[1] + T[0]) * 1e3) / 1e3, Math.round((A[1] * q[0] + A[3] * q[1] + T[1]) * 1e3) / 1e3];
        const subs = pathSubpaths(shapeD(ch)).map((s) => ({ v: s.v.map(ap), i: s.i.map(ap), o: s.o.map(ap), c: s.closed }));
        if (!subs.length) continue;
        const kS = Math.sqrt(Math.abs(A[0] * A[3] - A[1] * A[2]));
        const sw = parseFloat(cs.strokeWidth) || 0, swBox = cs.vectorEffect === "non-scaling-stroke" ? sw / Math.sqrt(Math.abs(det0)) : sw * kS;
        let dash = null;
        if (stroke && cs.strokeDasharray && cs.strokeDasharray !== "none") {
          const arr = cs.strokeDasharray.split(/[\s,]+/).map(parseFloat).filter((v) => Number.isFinite(v));
          let len = 0; try { len = ch.getTotalLength(); } catch {}
          dash = { arr, off: parseFloat(cs.strokeDashoffset) || 0, len, k: kS };
        }
        items.push({ tag, id: ch.id || "", subs, fill, fo: parseFloat(cs.fillOpacity), fr: cs.fillRule === "evenodd" ? 2 : 1,
          stroke, so: parseFloat(cs.strokeOpacity), sw: Math.round(swBox * 1e3) / 1e3, cap: cs.strokeLinecap, join: cs.strokeLinejoin,
          ml: parseFloat(cs.strokeMiterlimit) || 4, dash, maskTrim, op: (cs.visibility === "hidden" ? 0 : 1) * opac * parseFloat(cs.opacity) });
        if (items.length > 400) { why = "more than 400 shapes"; return; }
      }
    };
    visit(svg, 1);
    return why ? { why } : { items };
  }

  const BLENDS = new Set(["multiply", "screen", "overlay", "darken", "lighten", "color-dodge", "color-burn", "hard-light", "soft-light", "difference", "exclusion", "hue", "saturation", "color", "luminosity"]);

  let tree = null; // [{ cid, el, parent }]
  const warnings = new Set();
  const evOut = {}; // cid -> { element key -> [[timeline cid, s], ...] tween boundaries of the element and its ancestors }
  const twOut = {}; // cid -> { element key -> [own tweens: { cid, t0, d, ease, samples, repeat, yoyo, rd }] }

  // GSAP tween boundaries per target element: where the author put the keys. Times are local to the nearest registered
  // composition timeline (window.__timelines); export converts them to frames. Hints only: curve fitting decides.
  function gsapEvents() {
    const tls = window.__timelines || {};
    const reg = new Map();
    for (const [id, tl] of Object.entries(tls)) if (tl && typeof tl.getChildren === "function") reg.set(tl, id);
    const seen = new Set();
    const up = (t, p) => { // child-local time -> nearest registered timeline
      while (p && !reg.has(p)) { if (!p.parent) return null; t = p.startTime() + t / (p.timeScale() || 1); p = p.parent; }
      return p ? { cid: reg.get(p), t } : null;
    };
    const visit = (tl) => {
      for (const ch of tl.getChildren(false, true, true)) {
        if (seen.has(ch)) continue; seen.add(ch);
        if (typeof ch.getChildren === "function") { visit(ch); continue; }
        const targets = typeof ch.targets === "function" ? ch.targets() : [];
        const els = targets.filter((x) => x && x.nodeType === 1);
        if (!els.length) continue;
        const d = ch.duration(), rep = Math.min(50, Math.max(0, ch.repeat ? ch.repeat() : 0)), rd = ch.repeatDelay ? ch.repeatDelay() : 0;
        const local = [0];
        for (let r = 0; r <= rep; r++) { local.push(r * (d + rd) + d); if (r < rep) local.push((r + 1) * (d + rd)); }
        for (const lt of local) {
          const g = up(ch.startTime() + lt / (ch.timeScale() || 1), ch.parent);
          if (!g) continue;
          for (const el of els) (el.__hf2aeEv ||= []).push([g.cid, Math.round(g.t * 1e4) / 1e4]);
        }
        // the tween itself, for After Effects expressions (elastic / bounce eases, repeat / yoyo loops). The ease is
        // sampled from GSAP so export can check its own formula against the real one before using it.
        const g0 = up(ch.startTime(), ch.parent);
        if (!g0) continue;
        const ts = ch.timeScale() || 1, easeName = typeof ch.vars.ease === "string" ? ch.vars.ease : ch.vars.ease ? null : "power1.out";
        let samples = null;
        try { const fn = window.gsap && easeName ? window.gsap.parseEase(easeName) : null; if (fn) samples = Array.from({ length: 41 }, (_, i) => Math.round(fn(i / 40) * 1e6) / 1e6); } catch {}
        const rawRep = ch.repeat ? ch.repeat() : 0;
        const tw = { cid: g0.cid, t0: Math.round(g0.t * 1e5) / 1e5, d: d / ts, ease: easeName, samples, repeat: rawRep < 0 ? -1 : rawRep, yoyo: !!(ch.yoyo && ch.yoyo()), rd: rd / ts };
        for (const el of els) (el.__hf2aeTw ||= []).push(tw);
      }
    };
    for (const tl of reg.keys()) { try { visit(tl); } catch (e) { warnings.add("GSAP timeline could not be read for key hints: " + e.message); } }
  }

  function prepare() {
    const all = [...document.querySelectorAll("[data-composition-id]")];
    const rootEl = all.find((el) => !el.parentElement.closest("[data-composition-id]"));
    tree = all.map((el) => ({ cid: el.getAttribute("data-composition-id"), el, parent: el === rootEl ? null : el.parentElement.closest("[data-composition-id]").getAttribute("data-composition-id") }));
    // duplicate composition ids (the same sub-composition mounted twice) get an instance suffix
    const seen = {};
    for (const c of tree) { seen[c.cid] = (seen[c.cid] || 0) + 1; if (seen[c.cid] > 1) c.cid += "#" + seen[c.cid]; }
    const style = document.createElement("style");
    style.textContent = ".__hf2ae-nops::before, .__hf2ae-nops::after { display: none !important; }";
    document.head.appendChild(style);
    let pseudo = 0, lines = 0;
    for (const el of [...rootEl.querySelectorAll("*")]) {
      if (el.namespaceURI !== "http://www.w3.org/1999/xhtml" || /^(SCRIPT|STYLE|TEMPLATE|VIDEO|AUDIO|CANVAS|IMG|IFRAME)$/.test(el.tagName)) continue;
      const made = [];
      for (const which of ["::before", "::after"]) {
        const ps = getComputedStyle(el, which);
        if (ps.content === "none" || ps.content === "normal" || ps.display === "none") continue;
        const text = ps.content.match(/^"(.*)"$/s)?.[1] ?? "";
        if (!text && ps.position !== "absolute") continue; // an empty in-flow pseudo is layout glue, nothing to see
        const s = document.createElement(text && ps.position !== "absolute" ? "span" : "span");
        s.className = "__hf2ae-pseudo";
        const copy = ["position", "display", "left", "top", "right", "bottom", "width", "height", "backgroundColor", "backgroundImage", "opacity",
          "borderRadius", "borderTop", "borderRight", "borderBottom", "borderLeft", "boxShadow", "transform", "transformOrigin", "color", "font",
          "letterSpacing", "textTransform", "zIndex", "margin", "padding", "filter", "mixBlendMode", "verticalAlign", "lineHeight"];
        for (const p of copy) s.style[p] = ps[p];
        s.style.pointerEvents = "none";
        if (text) s.textContent = text.replace(/\\"/g, '"').replace(/\\a /g, "\n");
        made.push([which, s]);
      }
      if (made.length) {
        el.classList.add("__hf2ae-nops");
        for (const [which, s] of made) which === "::before" ? el.prepend(s) : el.append(s);
        pseudo += made.length;
      }
      const cs = getComputedStyle(el);
      const side = (n) => ({ w: parseFloat(cs["border" + n + "Width"]) || 0, c: cs["border" + n + "Color"], s: cs["border" + n + "Style"] });
      const B = { Top: side("Top"), Right: side("Right"), Bottom: side("Bottom"), Left: side("Left") };
      const vis = (b) => b.w > 0 && b.s !== "none" && b.s !== "hidden" && rgba(b.c)[3] > 0.001;
      const uniform = ["Right", "Bottom", "Left"].every((n) => B[n].w === B.Top.w && B[n].s === B.Top.s && B[n].c === B.Top.c);
      if (uniform || !Object.values(B).some(vis)) continue;
      if (cs.position === "static") el.style.position = "relative";
      for (const n of ["Top", "Right", "Bottom", "Left"]) {
        const b = B[n];
        if (!vis(b)) continue;
        const s = document.createElement("span");
        s.className = "__hf2ae-border";
        const st = { position: "absolute", display: "block", background: b.c, pointerEvents: "none", margin: "0" };
        if (n === "Top" || n === "Bottom") Object.assign(st, { left: -B.Left.w + "px", width: `calc(100% + ${B.Left.w + B.Right.w}px)`, height: b.w + "px", [n.toLowerCase()]: -b.w + "px" });
        else Object.assign(st, { top: -B.Top.w + "px", height: `calc(100% + ${B.Top.w + B.Bottom.w}px)`, width: b.w + "px", [n.toLowerCase()]: -b.w + "px" });
        Object.assign(s.style, st);
        el.append(s);
        el.style["border" + n + "Color"] = "transparent";
        lines++;
      }
    }
    gsapEvents();
    return { comps: tree.map((c) => ({ cid: c.cid, parent: c.parent, label: c.el.getAttribute("data-label") || c.el.getAttribute("data-composition-id"),
      src: c.el.getAttribute("data-composition-src"), w: +c.el.getAttribute("data-width") || c.el.offsetWidth, h: +c.el.getAttribute("data-height") || c.el.offsetHeight,
      start: (() => { const tl = (window.__timelines || {})[c.el.getAttribute("data-composition-id")]; const s = tl?.startTime?.(); return Number.isFinite(s) ? s : parseFloat(c.el.getAttribute("data-start")) || 0; })(),
      tlDur: (window.__timelines || {})[c.el.getAttribute("data-composition-id")]?.duration?.() || 0,
      dur: parseFloat(c.el.getAttribute("data-duration")) || 0 })), pseudo, lines };
  }

  function sample() {
    const out = {};
    for (const c of tree) out[c.cid] = { entries: [], visible: false, bg: null };
    const compOf = new Map(tree.map((c) => [c.el, c]));
    const walkComp = (c, opIn) => {
      const rec = out[c.cid];
      const cs = getComputedStyle(c.el);
      rec.visible = cs.visibility !== "hidden" && cs.display !== "none" && opIn > 0;
      if (!rec.visible) return;
      rec.bg = cs.backgroundColor;
      // the page shows through a transparent root: its colour comes from <body> or <html>
      if (!c.parent && rgba(rec.bg)[3] < 0.01) for (const p of [document.body, document.documentElement]) { const b = getComputedStyle(p).backgroundColor; if (rgba(b)[3] > 0.01) { rec.bg = b; break; } }
      // A transformed host: the precomp layer already carries that transform (the outer walk keyed it), so
      // sample the content in the host local space by lifting the transform while this composition is walked.
      const hostTransform = c.parent && cs.transform !== "none" ? c.el.style.transform : null;
      if (hostTransform !== null) c.el.style.setProperty("transform", "none", "important");
      const base = c.el.getBoundingClientRect();
      let order = 0;
      const evc = (evOut[c.cid] ||= {});
      const walk = (el, key, Lp, opp, blurp, zp, clip, evp, cmp) => {
        const cs = getComputedStyle(el);
        if (cs.display === "none") return;
        const ev = el.__hf2aeEv ? evp.concat(el.__hf2aeEv) : evp;
        if (ev.length && !evc[key]) evc[key] = ev;
        if (el.__hf2aeTw && !(twOut[c.cid] ||= {})[key]) twOut[c.cid][key] = el.__hf2aeTw;
        let L = Lp;
        if (cs.transform && cs.transform !== "none") {
          const m = new DOMMatrix(cs.transform);
          if (!m.is2D) warnings.add("3D transforms are flattened to their 2D projection");
          L = mul(Lp, [m.a, m.b, m.c, m.d]);
        }
        const hidden = cs.visibility === "hidden";
        const f = filterOf(cs.filter);
        const op = opp * parseFloat(cs.opacity) * f.op;
        const blur = Math.hypot(blurp, f.blur);
        // colour filters compose down the tree (the element's own first, then its ancestors'): a pointwise colour change
        // applied to every layer below gives the same picture as applying it to their composite
        const cm = f.mat ? (cmp ? mmul(cmp, f.mat) : f.mat) : cmp;
        if (f.ds && el.firstElementChild && !/^(svg|canvas|img|video)$/i.test(el.tagName)) warnings.add("filter: drop-shadow() on an element with children goes on each of its own layers, not on the group");
        // paint order key: the z-index of every positioned ancestor that sets one, outermost first (CSS stacking contexts),
        // compared element by element with a missing level as 0, then document order
        const z = cs.position !== "static" && cs.zIndex !== "auto" ? zp.concat(parseInt(cs.zIndex, 10) || 0) : zp;
        const isRoot = el === c.el;
        const nested = !isRoot && compOf.get(el);
        const rect = el.getBoundingClientRect();
        const w = el.offsetWidth ?? rect.width, h = el.offsetHeight ?? rect.height;
        const tag = el.tagName.toLowerCase();
        const blend = BLENDS.has(cs.mixBlendMode) ? cs.mixBlendMode : null;
        // transform-origin in the element's local box: becomes the After Effects anchor point
        const tov = cs.transformOrigin.split(/\s+/);
        const org = [parseFloat(tov[0]) || 0, parseFloat(tov[1]) || 0];
        const common = (extra) => Object.assign({ n: order++, z, o: hidden ? 0 : op, L, clip, blur: Math.round(blur * 100) / 100, blend, org,
          cm: cm ? cm.map((v) => Math.round(v * 1e4) / 1e4) : null, fds: f.ds && f.ds.c[3] > 0.001 ? f.ds : null }, extra);
        if (nested) {
          const [x, y] = placement(rect, L, w, h, base);
          rec.entries.push(common({ k: key, t: "comp", cid: nested.cid, x, y, w, h }));
          walkComp(nested, hidden ? 0 : op);
          return;
        }
        if (f.other.length) warnings.add(`CSS filter ${f.other.join(", ")} is not converted`);
        if (tag === "svg") {
          const sw = parseFloat(cs.width) || rect.width, sh = parseFloat(cs.height) || rect.height;
          const clone = el.cloneNode(true); clone.setAttribute("width", sw); clone.setAttribute("height", sh); clone.style.color = cs.color;
          const src = new XMLSerializer().serializeToString(clone).replace(/currentColor/g, cs.color);
          const [x, y] = placement(rect, L, sw, sh, base);
          rec.entries.push(common({ k: key, t: "svg", x, y, w: sw, h: sh, svg: src, sig: hash(src), vec: svgVector(el, L, [x, y], base) }));
          return;
        }
        if (tag === "canvas") {
          const sx = el.width ? w / el.width : 1, sy = el.height ? h / el.height : 1; // CSS size over backing size
          const Lc = mul(L, [sx, 0, 0, sy]);
          const [x, y] = placement(rect, Lc, el.width, el.height, base);
          if (!el.__hf2aeKey) el.__hf2aeKey = c.cid + "|" + key;
          rec.entries.push(common({ k: key, t: "canvas", L: Lc, x, y, w: el.width, h: el.height, ckey: el.__hf2aeKey, org: [org[0] / sx, org[1] / sy] }));
          return;
        }
        if (tag === "img" || tag === "video") {
          const [x, y] = placement(rect, L, w, h, base);
          const nw = tag === "img" ? el.naturalWidth : el.videoWidth, nh = tag === "img" ? el.naturalHeight : el.videoHeight;
          const op2 = cs.objectPosition.split(/\s+/);
          const e = common({ k: key, t: tag === "img" ? "image" : "video", x, y, w, h, src: el.currentSrc || el.src, nw, nh, fit: cs.objectFit,
            opos: [op2[0] || "50%", op2[1] || "50%"], r: radius(cs, w, h) });
          if (tag === "video") Object.assign(e, { start: parseFloat(el.getAttribute("data-start")) || 0, dur: parseFloat(el.getAttribute("data-duration")) || 0,
            mediaStart: parseFloat(el.getAttribute("data-media-start")) || 0, rate: parseFloat(el.getAttribute("data-playback-rate")) || 1,
            muted: el.muted || el.hasAttribute("muted"), audio: el.getAttribute("data-has-audio") === "true", vol: parseFloat(el.getAttribute("data-volume") ?? "1") });
          rec.entries.push(e);
          return;
        }
        const [x, y] = placement(rect, L, w, h, base);
        // clip-path clips the element itself and everything in it; overflow clips only what is inside (own text included)
        const cpAll = !isRoot ? clipShape(cs.clipPath, w, h) : null;
        const hasCp = cpAll && cpAll.kind !== "unsupported";
        const ownClip = (!isRoot && (hasCp || cs.overflow !== "visible" || cs.overflowX !== "visible")) ? "clip:" + key : clip;
        const boxClip = hasCp ? "clip:" + key : clip;
        if (!isRoot && w > 0 && h > 0) {
          const bg = rgba(cs.backgroundColor), bw = parseFloat(cs.borderTopWidth) || 0, bc = rgba(cs.borderTopColor);
          const ow = cs.outlineStyle !== "none" ? parseFloat(cs.outlineWidth) || 0 : 0, oc = rgba(cs.outlineColor);
          const allSh = shadows(cs.boxShadow).filter((s) => s.c[3] > 0.001);
          const sh = allSh.filter((s) => !s.inset), ins = allSh.filter((s) => s.inset);
          const hasImage = cs.backgroundImage && cs.backgroundImage !== "none";
          const isClipText = (cs.webkitBackgroundClip === "text" || cs.backgroundClip === "text") && hasImage && /linear-gradient/i.test(cs.backgroundImage);
          const grad = hasImage && !isClipText ? gradientOf(cs.backgroundImage, w, h) : null;
          const borderVisible = bw > 0 && cs.borderTopStyle !== "none" && bc[3] > 0.001;
          const visible = bg[3] > 0.001 || borderVisible || (ow > 0 && oc[3] > 0.001) || sh.length || hasImage;
          const r = radius(cs, w, h);
          const radii = [cs.borderTopLeftRadius, cs.borderTopRightRadius, cs.borderBottomRightRadius, cs.borderBottomLeftRadius];
          const bake = !isClipText && visible && ((hasImage && !grad) || (grad && (borderVisible || (ow > 0 && oc[3] > 0.001) || sh.some((q) => q.blur === 0 && q.spread === 0))) || ins.length > 1 || sh.length > 1 || allSh.some((s) => s.spread < 0) ||
            new Set(radii).size > 1 || radii.some((v) => v.trim().includes(" ")) || (cs.borderTopStyle !== "solid" && cs.borderTopStyle !== "dashed" && borderVisible));
          if (bake) {
            const props = ["backgroundColor", "backgroundImage", "backgroundSize", "backgroundPosition", "backgroundRepeat", "backgroundClip", "backgroundOrigin",
              "borderTop", "borderRight", "borderBottom", "borderLeft", "borderTopLeftRadius", "borderTopRightRadius", "borderBottomRightRadius", "borderBottomLeftRadius",
              "boxShadow", "outline", "outlineOffset"];
            const style = {}; for (const p of props) style[p] = cs[p];
            style.width = w + "px"; style.height = h + "px";
            const pad = Math.ceil(Math.max(0, ...sh.map((s) => Math.abs(s.x) + Math.abs(s.y) + s.blur * 2 + Math.max(0, s.spread)), ow + (parseFloat(cs.outlineOffset) || 0)));
            const sig = hash(JSON.stringify(style));
            rec.entries.push(common({ k: key, t: "bake", x, y, w, h, style, pad, sig, clip: boxClip }));
          } else if (visible && !isClipText) {
            const hard = sh.length === 1 && sh[0].blur === 0 && sh[0].spread === 0 ? sh[0] : null, soft = sh.length === 1 && !hard ? sh[0] : null;
            rec.entries.push(common({ k: key, t: "box", x, y, w, h, r, bg, bw: borderVisible ? bw : 0, bc, ds: cs.borderTopStyle === "dashed" ? 1 : 0,
              ow, oc, oo: parseFloat(cs.outlineOffset) || 0, sh: hard ? { x: hard.x, y: hard.y, c: hard.c } : null, soft, ins: ins[0] || null, grad, clip: boxClip,
              bd: (() => { const b = filterOf(cs.backdropFilter || cs.webkitBackdropFilter); return b.blur > 0 ? Math.round(b.blur * 100) / 100 : 0; })() }));
          }
          const cp = cpAll;
          if (cp && cp.kind === "unsupported") warnings.add(`clip-path ${cp.css} is not converted`);
          if (cp && cp.kind !== "unsupported") rec.entries.push({ k: "clip:" + key, t: "clip", n: -1, o: 1, L, x, y, w, h, shape: cp, clip });
          else if (cs.overflow !== "visible" || cs.overflowX !== "visible") rec.entries.push({ k: "clip:" + key, t: "clip", n: -1, o: 1, L, x, y, w, h, shape: { kind: "rrect", x: 0, y: 0, w, h, r }, clip });
        }
        const isClipTextNow = (cs.webkitBackgroundClip === "text" || cs.backgroundClip === "text") && cs.backgroundImage && /linear-gradient/i.test(cs.backgroundImage);
        let shimmerInfo = null;
        if (isClipTextNow) {
          const angM = cs.backgroundImage.match(/(-?[\d.]+)deg/);
          const stops = [...cs.backgroundImage.matchAll(/rgba?\([^)]+\)/g)].map((m) => rgba(m[0])).sort((a, b) => b[3] - a[3]);
          const peak = stops[0] || [1, 1, 1, 0.96];
          const sizeW = parseFloat(cs.backgroundSize) || w || 200;
          const posX = parseFloat(cs.backgroundPositionX) || 0;
          const cxl = posX + sizeW * 0.5, cyl = h * 0.5;
          shimmerInfo = { cx: x + L[0] * cxl + L[2] * cyl, cy: y + L[1] * cxl + L[3] * cyl, sizeW, angle: angM ? parseFloat(angM[1]) : 90, peak, w, h, ks: Math.hypot(L[0], L[1]) };
        }
        // text nodes owned by this element, one entry per rendered line
        let ti = 0;
        for (const node of el.childNodes) {
          if (node.nodeType !== 3) continue;
          const s = node.textContent;
          if (!/\S/.test(s)) continue;
          const det = L[0] * L[3] - L[1] * L[2];
          if (Math.abs(det) < 1e-6) { ti++; continue; }
          const range = document.createRange();
          // split at rendered line breaks: group word ranges by their top
          const words = [...s.matchAll(/\S+/g)];
          const linesOut = [];
          let cur = null;
          for (const wd of words) {
            range.setStart(node, wd.index); range.setEnd(node, wd.index + wd[0].length);
            const rr = range.getClientRects()[0];
            if (!rr) continue;
            // in the element's unrotated frame, a new line starts lower down
            const ly = (-L[1] * (rr.left - base.left - x) + L[0] * (rr.top - base.top - y)) / det;
            if (!cur || ly > cur.ly + parseFloat(cs.fontSize) * 0.6) { cur = { a: wd.index, b: wd.index + wd[0].length, ly }; linesOut.push(cur); }
            else cur.b = wd.index + wd[0].length;
          }
          const lsPx = cs.letterSpacing === "normal" ? 0 : parseFloat(cs.letterSpacing);
          const fs = parseFloat(cs.fontSize);
          const stroke = parseFloat(cs.webkitTextStrokeWidth) || 0;
          const tsh = shadows(cs.textShadow)[0] || null;
          linesOut.forEach((ln, li) => {
            range.setStart(node, ln.a); range.setEnd(node, ln.b);
            const rr = range.getBoundingClientRect();
            if (rr.width === 0) return;
            const txt = textCase(s.slice(ln.a, ln.b).replace(/\s+/g, " "), cs.textTransform);
            ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
            const im = ctx.measureText(txt);
            // the range's client rect is the axis-aligned box around the (possibly rotated) line: recover the line's own
            // top-left from its local size (advance width x font content height), as placement() does for elements
            const lwLoc = im.width + lsPx * txt.length, lhLoc = im.fontBoundingBoxAscent + im.fontBoundingBoxDescent;
            const pl = placement(rr, L, lwLoc, lhLoc, base);
            const vx = pl[0] - x, vy = pl[1] - y;
            const lx = (L[3] * vx - L[2] * vy) / det, lyy = (-L[1] * vx + L[0] * vy) / det;
            const col = shimmerInfo ? [shimmerInfo.peak[0], shimmerInfo.peak[1], shimmerInfo.peak[2], 1] : rgba(cs.color);
            const effOp = shimmerInfo ? (hidden ? 0 : op * shimmerInfo.peak[3]) : (hidden ? 0 : op) * col[3];
            rec.entries.push(common({ k: key + "#t" + ti + (linesOut.length > 1 || li ? "." + li : ""), t: "text", o: effOp, x, y, lx, ly: lyy + ascent(cs), txt,
              ff: cs.fontFamily, fw: cs.fontWeight, fst: cs.fontStyle, fs, ls: lsPx / fs, tw: im.actualBoundingBoxLeft + im.actualBoundingBoxRight + lsPx * (txt.length - 1),
              col, stroke: stroke ? { w: stroke, c: rgba(cs.webkitTextStrokeColor) } : null, tsh: tsh && tsh.c[3] > 0.001 ? tsh : null, shimmer: shimmerInfo, clip: ownClip }));
          });
          ti++;
        }
        // a possible parent for After Effects parenting: export keeps it (as a Null or as this element's own shape layer)
        // only when its transform animates relative to its own parent and it carries at least two layers
        if (!isRoot && el.firstElementChild) rec.entries.push({ k: "node:" + key, t: "node", n: -1, o: hidden ? 0 : op, L, x, y, w, h, org, label: el.id || (el.getAttribute("class") || "").split(/\s+/)[0] || el.tagName.toLowerCase() });
        const counts = {};
        for (const ch of el.children) {
          if (/^(SCRIPT|STYLE|TEMPLATE|AUDIO|LINK|META)$/.test(ch.tagName)) continue;
          const cls = ((ch.getAttribute("class") || "").split(/\s+/)[0] || "").replace(/^__hf2ae-/, "hf2ae-");
          const sig = ch.tagName.toLowerCase() + (ch.id ? "#" + ch.id : cls ? "." + cls : "");
          counts[sig] = (counts[sig] || 0) + 1;
          walk(ch, key + "/" + sig + ":" + (counts[sig] - 1), L, op, blur, z, ownClip, ev, cm);
        }
      };
      try { walk(c.el, c.cid, [1, 0, 0, 1], 1, 0, [], null, [], null); }
      finally { if (hostTransform !== null) { c.el.style.removeProperty("transform"); c.el.style.transform = hostTransform; } }
    };
    const root = tree.find((c) => !c.parent);
    walkComp(root, 1);
    return out;
  }

  // changed canvas pixels (keyed by first sighting), null when unchanged since the last call
  function canvases() {
    const res = {};
    for (const cv of document.querySelectorAll("canvas")) {
      if (!cv.__hf2aeKey || !cv.width || !cv.height) continue;
      let url;
      try { url = cv.toDataURL("image/png"); } catch { warnings.add("a canvas is tainted (cross-origin pixels) and cannot be exported"); continue; }
      const h = hash(url);
      if (cv.__hf2aeHash === h) { res[cv.__hf2aeKey] = null; continue; }
      cv.__hf2aeHash = h;
      res[cv.__hf2aeKey] = url;
    }
    return res;
  }

  // every <audio> with its owning composition and authored timing (composition-local seconds)
  function audio() {
    return [...document.querySelectorAll("audio")].map((a) => {
      const owner = a.closest("[data-composition-id]");
      const c = tree.find((t) => t.el === owner);
      return { id: a.id, src: a.currentSrc || a.src || a.querySelector("source")?.src, cid: c ? c.cid : null,
        start: parseFloat(a.getAttribute("data-start")) || 0, dur: parseFloat(a.getAttribute("data-duration")) || 0,
        mediaStart: parseFloat(a.getAttribute("data-media-start")) || 0, vol: parseFloat(a.getAttribute("data-volume") ?? "1"),
        fx: a.hasAttribute("data-fx-chain") || a.hasAttribute("data-automation"), label: a.getAttribute("data-label") || a.id,
        precomp: a.getAttribute("data-hf-precomp") || null, comment: a.getAttribute("data-hf-comment") || "" };
    });
  }

  // @font-face rules the page declares: family alias -> real files (resolved URLs)
  function fontFaces() {
    const out = [];
    const visit = (rules) => {
      for (const r of rules) {
        if (r.type === CSSRule.FONT_FACE_RULE) {
          const st = r.style;
          const src = [...(st.getPropertyValue("src").matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g))].map((m) => new URL(m[1], r.parentStyleSheet.href || location.href).href);
          out.push({ family: st.getPropertyValue("font-family").replace(/^["']|["']$/g, "").trim(), weight: st.getPropertyValue("font-weight") || "400",
            style: st.getPropertyValue("font-style") || "normal", src });
        } else if (r.cssRules) visit(r.cssRules);
      }
    };
    for (const ss of document.styleSheets) { try { visit(ss.cssRules); } catch {} }
    return out;
  }

  window.__hf2ae = { prepare, sample, canvases, audio, fontFaces, events: () => evOut, tweens: () => twOut, warnings: () => [...warnings] };
})();
