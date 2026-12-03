// verify.mjs: renders the built .aep with aerender, takes the same moments from the HyperFrames page (the loader matches
// `hyperframes snapshot` to SSIM 0.99+), and writes <out>/verify/compare.png (After Effects left, HyperFrames right, one
// row per moment) plus SSIM per moment. Look at compare.png; SSIM only says where to look.
import { mkdirSync, existsSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join, basename, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { resolveHyperframes, resolveChrome, resolveAE, resolveFfmpeg } from "./env.mjs";
import { openProject } from "./page.mjs";

export async function verify({ project, out, aep, frames = 8, prefer, log = console.log }) {
  const M = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
  const ae = resolveAE(prefer), ff = resolveFfmpeg();
  if (!ae?.aerender) throw new Error("aerender not found next to After Effects");
  if (!ff) throw new Error("ffmpeg not found (HyperFrames renders need it too)");
  aep = resolve(aep);
  const vdir = resolve(join(out, "verify")); mkdirSync(vdir, { recursive: true });
  // the build writes the root composition's actual name (unique within the project); older builds: the folder name
  const rootFile = join(out, "ae_root.txt");
  const rootName = existsSync(rootFile) ? readFileSync(rootFile, "utf8").trim() : M.project.replace(/\\/g, "/").split("/").pop();
  const mp4 = resolve(join(vdir, "ae.mp4"));
  log(`rendering "${rootName}" with aerender...`);
  const t0 = Date.now();
  const endEngines = (since) => { if (process.platform === "win32") spawnSync("powershell", ["-NoProfile", "-Command",
    `Get-Process -Name 'AfterFX.com' -ErrorAction SilentlyContinue | Where-Object { $_.StartTime -ge [datetime]::FromFileTimeUtc(${BigInt(since) * 10000n + 116444736000000000n}).ToLocalTime().AddSeconds(-2) } | Stop-Process -Force`], { encoding: "utf8" }); };
  const limit = Math.max(120000, M.duration * 60000);
  const omTemplates = ["H.264 - Match Render Settings - 15 Mbps", "H.264 - 匹配渲染设置 - 15 Mbps", "High Quality", "高质量", "Lossless", "无损"];
  let r, omIdx = 0;
  for (let attempt = 1; attempt <= omTemplates.length + 1; attempt++) {
    const ta = Date.now();
    const om = omTemplates[Math.min(omIdx, omTemplates.length - 1)];
    if (existsSync(mp4)) rmSync(mp4, { force: true });
    r = spawnSync(ae.aerender, ["-project", aep, "-comp", rootName, "-OMtemplate", om, "-output", mp4], { encoding: "utf8", maxBuffer: 64 << 20, timeout: limit });
    endEngines(ta);
    if (!r.error && existsSync(mp4)) break;
    const outText = (r.stdout || "") + "\n" + (r.stderr || "");
    if (/No output module template was found/i.test(outText) && omIdx + 1 < omTemplates.length) {
      omIdx++;
      log(`  OMtemplate "${om}" not found, trying "${omTemplates[omIdx]}"`);
      continue;
    }
    if (attempt >= 2 && omIdx >= omTemplates.length - 1) break;
    log(`  aerender attempt ${attempt} ${r.error ? "timed out" : "failed"}${attempt < omTemplates.length + 1 ? ", retrying" : ""}`);
  }
  if (!existsSync(mp4)) throw new Error("aerender produced nothing:\n" + (r.stdout || "").split("\n").slice(-15).join("\n") + (r.stderr || ""));
  log(`  aerender ${((Date.now() - t0) / 1000).toFixed(0)} s`);
  // on frame boundaries: the After Effects render only has whole frames, and fast motion (an elastic start) moves visibly
  // within one, so an off-grid moment compares two different instants
  const times = Array.from({ length: frames }, (_, i) => +(Math.round((((i + 0.5) * M.duration) / frames) * M.fps) / M.fps).toFixed(4));
  const hf = resolveHyperframes(project);
  const P = await openProject({ hf, chrome: resolveChrome(hf), projectDir: project, log: () => {} });
  for (const t of times) { await P.seek(t, { media: true }); await P.page.screenshot({ path: join(vdir, `hf_${t}.png`) }); }
  await P.close();
  const rows = [];
  for (const t of times) {
    const a = join(vdir, `ae_${t}.png`), b = join(vdir, `hf_${t}.png`);
    // the frame index, not -ss: exact frame from the H.264
    const fi = Math.round(t * M.fps);
    // After Effects writes BT.709 H.264 without tagging it; ffmpeg would decode it as BT.601 and every colour would look
    // shifted (orange turns red). Decode with the matrix it was written with.
    spawnSync(ff, ["-y", "-loglevel", "error", "-i", mp4, "-vf", `select=eq(n\\,${fi}),scale=in_color_matrix=bt709:in_range=tv:out_range=pc,format=rgb24`, "-frames:v", "1", "-fps_mode", "passthrough", a]);
    const s = spawnSync(ff, ["-i", a, "-i", b, "-lavfi", "[0]format=gray[x];[1]format=gray[y];[x][y]ssim", "-f", "null", "-"], { encoding: "utf8" });
    const ssim = +((s.stderr || "").match(/All:([\d.]+)/)?.[1] || 0);
    // SSIM is computed on luminance; colour errors show in the RGB PSNR (H.264 chroma keeps a match around 34-40 dB; a
    // wrong colour drops it well below 32)
    const p = spawnSync(ff, ["-i", a, "-i", b, "-lavfi", "[0]format=rgb24[x];[1]format=rgb24[y];[x][y]psnr", "-f", "null", "-"], { encoding: "utf8" });
    const psnr = +((p.stderr || "").match(/average:([\d.]+|inf)/)?.[1]?.replace("inf", "99") || 0);
    rows.push({ t, ssim, psnr, a, b });
  }
  // compare sheet: one row per moment, After Effects | HyperFrames, 800 px each
  const inputs = rows.flatMap((r) => ["-i", r.a, "-i", r.b]);
  const n = rows.length;
  const fc = rows.map((r, i) => `[${2 * i}]scale=800:-2[a${i}];[${2 * i + 1}]scale=800:-2[b${i}];[a${i}][b${i}]hstack[r${i}]`).join(";") + ";" + rows.map((_, i) => `[r${i}]`).join("") + `vstack=inputs=${n}[o]`;
  spawnSync(ff, ["-y", "-loglevel", "error", ...inputs, "-filter_complex", n > 1 ? fc : fc.replace(/;\[r0\]vstack=inputs=1\[o\]$/, "").replace("[r0]", "[o]"), "-map", "[o]", join(vdir, "compare.png")]);
  const mean = rows.reduce((s, r) => s + r.ssim, 0) / n;
  const report = [`verify ${basename(aep)}: mean SSIM ${mean.toFixed(4)} (1 = identical; text in a substitute font typically lands 0.95-0.99)`,
    ...rows.map((r) => `  t=${r.t}s  SSIM ${r.ssim.toFixed(4)}  RGB PSNR ${r.psnr.toFixed(1)} dB${r.ssim < 0.93 || r.psnr < 32 ? "  <- look here" : ""}`), `sheet: ${join(vdir, "compare.png")} (After Effects left, HyperFrames right)`].join("\n");
  writeFileSync(join(vdir, "report.txt"), report);
  log(report);
  return { mean, rows };
}
