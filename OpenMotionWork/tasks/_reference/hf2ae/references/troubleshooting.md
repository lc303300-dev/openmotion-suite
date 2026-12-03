# Troubleshooting

## The build sits on one step for minutes
Read `<out>/ae_status.txt` (current layer) and `<out>/ae_build_log.txt` (layers over 3 s are logged as "slow layer").
A healthy build is ~10–50 ms per layer. If one layer type is slow, the usual cause is a property written key by key
or Source Text keys; fix the builder, do not wait it out. To stop a stuck build, ask the user to press *Cancel* in
After Effects' "Executing script" dialog or to close After Effects (their own projects are their call).

## After Effects never starts the script ("never started the script")
- *Preferences → Scripting & Expressions → Allow Scripts to Write Files and Access Network* must be on.
- A modal dialog in After Effects (crash recovery, missing fonts, update) blocks scripts: close it.
- macOS: the first `osascript` call asks for permission to control After Effects (System Settings → Privacy &
  Security → Automation). The app name must match the installed one (`Adobe After Effects 2026`).

## "After Effects has a project open with items in it"
The builder will not mix the film into someone's open project uninvited. Ask the user: save and close their project,
or rerun `build` with `--into-open` to add the film to it (it is then saved under the `--aep` path).

## Fonts look wrong
- `export_report.txt` → *fonts* shows what each CSS family resolved to. A web font the page fetched from Google is
  saved as TTF in `<out>/fonts`.
- `ae_build_log.txt` → "fonts substituted" lists faces After Effects could not find. Install those files **for all
  users** (Windows: right click → *Install for all users*), restart After Effects, run `build` again.
- Text a few pixels off: substitutes are fitted per line to the original width; the fit factor is in the layer
  comment.

## A frame does not match in `verify/compare.png`
1. Confirm the right side (HyperFrames) is correct: it comes from the same loader as `hyperframes snapshot`.
2. Find the element in `<out>/comps/<cid>.json` by its key path and check the sampled tracks at that frame
   (`frame = t × fps` minus the composition's start).
3. Wrong everywhere in a precomp → check its `startF` / `inF` / `outF` in the parent.
4. Element missing → `export_report.txt` warnings (unsupported clip-path, tainted canvas, filters).
5. Blur strength off → adjust `BLUR_K` in `scripts/ae/build.jsx`.

## The export is slow
Sampling costs one page evaluation per frame (~15–30 frames/s). A long film at 60 fps takes minutes; use `--fps 30`
unless the motion needs 60. Canvases are captured at `--canvas-fps` (default: fps, halved above 30).

## A canvas exports blank
WebGL canvases without `preserveDrawingBuffer` can read back empty. Set `preserveDrawingBuffer: true` on the
renderer in the project, or accept a still.

## Media
WebM / OGG video and audio are converted with ffmpeg (H.264 / WAV). WebP / AVIF / SVG images are converted to PNG
with sharp. Remote URLs are downloaded into `<out>/assets`.

## The script never starts although nothing is open in After Effects

- **A leftover render engine.** `verify` runs aerender, which starts `AfterFX.com`. If one is still running after the
  render, After Effects ignores `AfterFX.exe -r` hand-offs. Check the process list for `AfterFX.com` started by the
  verify run and end it (never the user's `AfterFX.exe`). If `-r` still does not arrive, the user can run the same
  `.jsx` with File > Scripts > Run Script File.
- **A sandboxed working folder.** An agent running as a packaged Windows app (MSIX) sees a virtualized `AppData`:
  files it writes under `%APPDATA%` land in `...\Packages\<app>\LocalCache\...`, invisible to After Effects. Put the
  export folder outside `AppData` (for example under the user's profile or the project itself).
- **Several builds with `--into-open`** go into the same project: the build gives the root composition a unique name
  (`<folder> 2`, …) and writes it to `<out>/ae_root.txt`, which `verify` renders.
- `verify` limits each aerender attempt, ends the `AfterFX.com` engines it started, and retries once (the first render
  right after a build into the open project can hang on the file After Effects just saved).

- **Running a helper `.jsx` yourself**: hand it to After Effects from a Node script file (like `lib/ae.mjs` `runJsx`). Started
  from `node -e`, the `AfterFX.exe -r` hand-off was silently ignored in testing while the same call from a file worked.

## Colours look shifted in verify

Older versions decoded the After Effects H.264 as BT.601: orange looked red. `verify` now decodes BT.709 and prints RGB
PSNR; around 34-40 dB is a match, well below 32 is a real colour difference (check the project's working space; `--srgb`).

## Chinese Windows / AE 2025 specifics (verified in production)

- **CJK font fallback**: `fonts.mjs` marks CJK faces via `fontkit` and `build.jsx` falls back to `Source Han / Noto CJK / Microsoft YaHei / SimSun` instead of `Arial Narrow`. Note that subsetted `.woff2` files do not allow typing new glyphs in AE; install full TTF/OTF for all users.
- **Layer Style shadows on AE 25.x**: `build.jsx` isolates `useGlobalAngle` and falls back cleanly to `ADBE Drop Shadow` effect if Layer Style sub-properties are hidden.
- **Chinese `OMtemplate` & relative paths in `aerender`**: `verify.mjs` rotates localized output module templates (`"H.264 - Match Render Settings - 15 Mbps"`, `"H.264 - 匹配渲染设置 - 15 Mbps"`, `"High Quality"`, `"高质量"`, `"Lossless"`, `"无损"`) and always resolves `aep` / `mp4` to absolute paths.
- **Never export to `_scratch`**: `.aep` links footage by absolute path; cleaning `_scratch` causes `aerender` to output pure black frames once missing footage enters.
- **Stalled `AfterFX.exe -r` after an `aerender` error**: if a previous `aerender` failed abnormally, headless `AfterFX.exe -r` can hang at startup without writing `ae_status.txt`. Open After Effects once interactively in the desktop UI to clear any modal/recovery state, then run `<out>/run_build.jsx` or retry `hf2ae build`.
