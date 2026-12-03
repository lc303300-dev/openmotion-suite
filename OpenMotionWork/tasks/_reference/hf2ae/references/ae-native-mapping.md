# AE-native mapping: how a motion designer would have built it

Goal: the .aep should look like a motion designer built it by hand. Few keyframes with real
temporal ease, parenting instead of baked-in parent motion, anchors where things pivot, native
shapes for anything vector, Layer Styles/effects for CSS looks. Bake to pixels only what really is
raster (photos, generated images, video, canvas/WebGL).

Status markers: ✅ verified in docs, 🧪 needs an AE test before relying on it, ❌ not possible via scripting.

## 1. Keyframes with ease instead of dense linear keys — ✅ implemented (stage 1: keys.mjs, parenting, anchors)

Today: every frame is sampled, reduced with RDP, and keys stay LINEAR. Dense keys fake the curve.
Target: 2 keys per move, BEZIER with temporal ease that reproduces the curve.

### Cubic-bezier → AE ease (exact for 1D) ✅ API
For a segment v0→v1 over dt with normalized ease `cubic-bezier(x1, y1, x2, y2)`, avg = (v1 − v0) / dt:
```
outgoing ease at key A:  influence = x1 * 100,        speed = avg * y1 / x1
incoming ease at key B:  influence = (1 − x2) * 100,  speed = avg * (1 − y2) / (1 − x2)
```
(clamp influence to 0.1..100; x1 = 0 or x2 = 1 → use 0.1 influence and the limit slope)
```js
prop.setInterpolationTypeAtKey(i, KeyframeInterpolationType.BEZIER, KeyframeInterpolationType.BEZIER);
prop.setTemporalEaseAtKey(i, [new KeyframeEase(speedIn, inflIn)], [new KeyframeEase(speedOut, inflOut)]);
```
- Array length: 1 for 1D and for spatial props, 2 for TwoD, 3 for ThreeD (Scale). Per-dimension speed = delta_dim / dt * slope.
- Position already exported with separated X/Y: each is 1D, the formula is exact.
- Speed units are property units per second (px/s, %/s, °/s).
- Hold segments: HOLD out-type on the key before the jump.

### Where the keys go (segmenting)
1. **GSAP introspection (preferred):** walk `__timelines[id].getChildren(true, true, false)`, convert every
   tween's `startTime()` through its parents to global time, read `duration()`, `vars.ease`, and the
   animated props per target. Keys go at tween starts and ends: where the author put them.
   Eases: sample `gsap.parseEase(name)` over 0..1 and fit one cubic-bezier.
2. **Curve fitting (fallback, any engine: CSS, WAAPI, springs, canvas):** split the sampled track at
   holds (velocity ≈ 0), extrema and velocity discontinuities. Fit each piece with one cubic-bezier by least squares.
   If the max error > tolerance (0.25 px, 0.15 %, 0.05°, 0.4 % opacity), split at the worst sample and recurse.
3. elastic / bounce / springs with overshoot: one key per extremum, each piece fitted (AE handles can overshoot).
   Typical result: 3–6 keys instead of 30–60.

### Parenting instead of composed transforms
Today every layer gets the product of all ancestor transforms, so a group moving together puts keys on
every child. Target: an animated or transformed wrapper becomes a **Null** (or the parent shape layer itself),
and children are parented to it (`layer.parent = nullLayer`). Keys stay on the element GSAP animated.
Static wrappers without transforms are skipped.

### Anchor point at transform-origin
Today anchor = (0,0) top-left, so rotation and scale in AE pivot from the corner. Target: anchor = the CSS
`transform-origin` (default center), position compensated. Scaling and rotating in AE then behave like in the film.

## 2. Native shapes instead of PNGs — ✅ inline SVG implemented (stage 2); mixed-radius boxes and CSS gradients still to do

| Source | AE (match names) |
|---|---|
| box (already) | `ADBE Vector Shape - Rect` + Fill/Stroke, roundness |
| mixed radii | `ADBE Vector Shape - Group` path with bezier corners (kappa 0.5523 · r) |
| inline SVG `<rect> <circle> <ellipse> <line> <polyline> <polygon> <path>` | one Group per element: Rect / Ellipse / Path. Path data M L H V C S Q T A Z → cubic (Q → C, A → arc-to-cubic). Shape: vertices + **relative** in/outTangents ✅ |
| SVG fill / stroke / opacity / linecap / linejoin / dasharray / fill-rule | `ADBE Vector Graphic - Fill` / `- Stroke`, `ADBE Vector Fill Rule`, `ADBE Vector Stroke Line Cap/Join`, Dashes |
| SVG `transform` / nested `<g>` | `ADBE Vector Group` with `ADBE Vector Transform Group` (anchor, position, scale, rotation, skew) |
| stroke-dashoffset draw-on animation | **Trim Paths** `ADBE Vector Filter - Trim` (Start/End/Offset keyed) instead of PNG frames |
| `d` morph with matching vertex count | `ADBE Vector Shape` keyed with Shape values |
| clip-path / overflow mattes (already) | use real bezier corners instead of polygon arcs |
| SVG with `<image>`, `<filter>`, `<pattern>`, `<foreignObject>`, `<text>`, masks, > ~300 paths | keep PNG bake (fallback) |
| `<img>`, generated images, video, canvas, WebGL | footage. **Never vectorize raster.** |

### Gradients
- `ADBE Vector Graphic - G-Fill`: type, start/end points ✅. **Colors (`ADBE Vector Grad Colors`) ❌ not settable or readable via scripting or expressions** (NO_DATA stream type; no change through AE 26.5).
- Options, best first:
  1. 2-stop linear/radial → **Gradient Ramp** effect `ADBE Ramp` (start/end point + start/end color, shape linear/radial), scriptable and editable ✅.
  2. 3–4 stops → **4-Color Gradient** `ADBE 4ColorGradient` or stacked Gradient Ramps with masks 🧪.
  3. Native G-Fill via a shipped `.ffx` preset applied with `layer.applyPreset()`, then points scripted, colors still preset-fixed 🧪.
  4. Otherwise PNG bake (current behaviour).

## 3. CSS looks → Layer Styles and effects — ✅ implemented (stage 3): shadows, colour filters (Channel Mixer instead of the approximations below), 2-colour gradients (Gradient Fill + Tint), backdrop blur

Layer Styles can't be created with `addProperty` ❌. Add them with menu commands on the selected layer
(comp open in the viewer), then set values by match name 🧪:
```js
comp.openInViewer(); deselectAll(comp); layer.selected = true;
app.executeCommand(9000);                       // Layer > Layer Styles > Drop Shadow (9001 Inner Shadow, 9008 Stroke)
var ls = layer.property("ADBE Layer Styles");
ls.property("dropShadow/distance").setValue(12);
```
Command IDs other than 9000/9001/9008 must be looked up with `app.findMenuCommandId()` and tested; a name lookup
like "Drop Shadow" may also match the effect.

| CSS | AE |
|---|---|
| `box-shadow` (outer, one) | Layer Style **Drop Shadow** `dropShadow/`: color, opacity, localLightingAngle = atan2(y, x) (AE angle: 0° = from the top, clockwise, light opposite to the shadow), distance = hypot(x, y), blur = CSS blur radius, chokeMatte = spread / (spread + blur) · 100 🧪 |
| `box-shadow: inset` | **Inner Shadow** `innerShadow/` (same fields) |
| several shadows | first as Layer Style, others as `ADBE Drop Shadow` effects (as today) |
| `text-shadow` | Drop Shadow layer style on the text layer |
| `-webkit-text-stroke`, `outline` on text | **Stroke** `frameFX/` (size, color, position via `style`) or the text layer's own stroke |
| glow (`box-shadow 0 0 Npx color`) | **Outer Glow** `outerGlow/` (color, blur, chokeMatte) |
| solid colour change over time on a raster | **Color Overlay** `solidFill/` |
| `filter: blur()` | `ADBE Gaussian Blur 2` (Blurriness = 2σ, Repeat Edge Pixels off), as today |
| `filter: brightness()` / `contrast()` | `ADBE Brightness & Contrast 2` or `ADBE Exposure2` 🧪 mapping |
| `filter: saturate()` / `grayscale()` / `hue-rotate()` | `ADBE HUE SATURATION` (master saturation / hue) |
| `filter: invert()` | `ADBE Invert` |
| `filter: sepia()` | `ADBE Tint` |
| `filter: drop-shadow()` | `ADBE Drop Shadow` effect (follows alpha like CSS) |
| `backdrop-filter: blur()` (glass) | adjustment layer under the element with Gaussian Blur, track matte = the element's shape |
| `mix-blend-mode` | layer blending mode, as today |

## 4. Text the AE way
- Already: live text, counters → slider + expression, typing → Text Animator, captions → trimmed layers.
- SplitText-style per-char/word staggers (same tween, constant offset) → **one text layer + Text Animator**
  (Position/Opacity/Scale/Rotation props, Range Selector based on characters/words, Offset keyed with the fitted
  ease, Ease High/Low, or Shape = Ramp Up) instead of one layer per character 🧪.

## 5. Quality bar for the export (report in export_report.txt)
- keys per animated property: median ≤ 4 for GSAP tweens; flag anything > 12.
- every bake has a reason: raster | gradient(>2 stops) | svg-unsupported(<feature>) | css-unsupported(<prop>).
- verify SSIM stays ≥ 0.98 with original fonts after the change.

## Sources
- Property methods, KeyframeEase, Shape: https://ae-scripting.docsforadobe.dev/property/property/ · /other/keyframeease/ · /other/shape/
- Shape and Layer Style match names: https://ae-scripting.docsforadobe.dev/matchnames/layer/shapelayer/ · /matchnames/layer/layerstyles/
- Gradient colors not scriptable: Adobe Community threads (2014, 2019, 2025)
- Layer style command IDs 9000/9001/9008: Adobe Community "add a layer style stroke" (2019)
