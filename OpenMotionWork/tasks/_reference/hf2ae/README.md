# hyperframes-to-after-effects

A Claude Code skill that turns a [HyperFrames](https://github.com/heygen-com/hyperframes) project (HTML + GSAP video)
into an editable After Effects project, built the way a motion designer would build it by hand, and checked frame by
frame against the HyperFrames render.

## What you get in After Effects

| In the film | In After Effects |
|---|---|
| GSAP / CSS motion | a few Bezier keys with real temporal ease: a tween usually lands as **2 keys** at its start and end |
| a wrapper that moves its children | a **Null parent** (or the wrapper's own shape layer); children parented, keys only on the parent |
| scale and rotation | anchor point at the element's `transform-origin`, so things pivot like in the film |
| `elastic` / `bounce` eases, `repeat` / `yoyo` | 2 keys + an expression with GSAP's own formula (Amplitude / Period sliders), loops by expression |
| text | live text layers; counters, typing and captions as native recipes (never per-frame Source Text keys) |
| boxes | shape layers (rounded rect, fill, stroke, dashes, outline) |
| inline `<svg>` | shape layers: paths, rects, circles, lines, arcs; `stroke-dashoffset` draw-on → **Trim Paths**; `d` morphs → path keys |
| `box-shadow`, `text-shadow`, `filter: drop-shadow()` | **Layer Styles** (Drop Shadow, Inner Shadow) |
| CSS colour filters (saturate, hue-rotate, grayscale, invert, …) | one **Channel Mixer** with the exact colour matrix |
| two-colour gradients | Gradient Fill + Tint (editable colours) |
| `backdrop-filter: blur()` | an adjustment layer with a blur, matted by the element's shape |
| images, video, audio, canvas, sub-compositions | footage, audio layers, PNG sequences with time remap, precomps |

What After Effects cannot carry natively (gradients with more stops, SVG with images or filters, several shadows on one
element) is painted by Chrome into a PNG, and the export report says why.

## Install

Copy this folder to your Claude Code skills folder and restart Claude Code:

- Windows: `%USERPROFILE%\.claude\skills\hyperframes-to-after-effects`
- macOS: `~/.claude/skills/hyperframes-to-after-effects`

```bash
git clone https://github.com/korbanovalex/hyperframes-to-after-effects ~/.claude/skills/hyperframes-to-after-effects
```

Then ask Claude, in your HyperFrames project: "convert this to an After Effects project".

## Needs

- Node 18+ and a HyperFrames project that renders (`npx hyperframes render` works). The skill reuses HyperFrames'
  own Chrome, puppeteer, fontkit and sharp; it installs nothing.
- Adobe After Effects (2023 or newer) on Windows or macOS, with *Preferences → Scripting & Expressions → Allow Scripts
  to Write Files and Access Network* on.
- ffmpeg (for the frame-by-frame check and WebM/OGG media).

## Run by hand

```bash
node scripts/hf2ae.mjs doctor <project>
node scripts/hf2ae.mjs all <project> --out <folder> [--fps 30] [--aep <file.aep>]
```

Options: `--no-expressions` (keys only, no expressions), `--into-open` (build into the open After Effects project),
`--srgb` (switch that project's working space to sRGB, as browsers draw).

`verify` renders the `.aep` with aerender and puts After Effects and HyperFrames side by side, with SSIM (luminance)
and RGB PSNR (colour) per moment.

See `SKILL.md` for what maps to what and `references/` for internals, the After Effects mapping and troubleshooting.

## License

MIT
