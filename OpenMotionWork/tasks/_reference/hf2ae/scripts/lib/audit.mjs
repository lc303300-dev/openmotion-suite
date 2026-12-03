// audit.mjs: Inspects an hf2ae export folder and surfaces actionable Agent opportunities
// before building in After Effects (oversized raster/seq fallbacks, unsplit audio/comps, CJK fonts, scratch paths).
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export function auditExport({ out, log = console.log }) {
  const absOut = resolve(out);
  const manifestPath = join(absOut, "manifest.json");
  if (!existsSync(manifestPath)) throw new Error(`no manifest.json in ${absOut}: run export first`);
  const M = JSON.parse(readFileSync(manifestPath, "utf8"));
  const findings = [];

  if (/[\\/]_scratch[\\/]/i.test(absOut)) {
    findings.push("[CRITICAL] Output dir is inside _scratch. AE .aep links external assets by path; move --out to a permanent dir (e.g. 04-deliver/after-effects).");
  }

  let totalLayers = 0;
  for (const mc of M.comps) {
    const c = JSON.parse(readFileSync(join(absOut, mc.file), "utf8"));
    const layers = c.layers || [];
    totalLayers += layers.length;
    if (!mc.parent && layers.length > 25) {
      findings.push(`[STRUCTURE] Comp "${mc.cid}" has ${layers.length} layers in one timeline. Consider splitting logical modules via --sections <sections.json> (attachParent + collapse:true).`);
    }
    if (mc.parent && (c.clips || []).length > 0) {
      const clipKeys = new Set((c.clips || []).map((x) => x.k));
      const attached = layers.filter((l) => l.clip && clipKeys.has(l.clip)).length;
      if (attached === 0) {
        findings.push(`[CLIP] Comp "${mc.cid}" defines ${c.clips.length} clip(s) but 0 layers reference them (check section clip-key matching).`);
      }
    }
    const seqs = layers.filter((l) => l.t === "seq");
    if (seqs.length) {
      const huge = seqs.filter((l) => (l.w || 0) * (l.h || 0) > 2000 * 2000);
      if (huge.length) {
        findings.push(`[SVG/RASTER] Comp "${mc.cid}" has ${huge.length} oversized PNG sequence(s): ${huge.map((x) => `${x.k.split("/").pop()}(${x.w}x${x.h},${x.pngs}f)`).join(", ")}. Check for <mask>/<filter> preventing vector Trim Paths.`);
      }
      const smallTextSeq = seqs.filter((l) => l.k.includes(".ln") || l.k.includes("shimmer"));
      if (smallTextSeq.length) {
        findings.push(`[SHIMMER/BAKE] Comp "${mc.cid}" has ${smallTextSeq.length} text-derived PNG sequence(s); inspect CSS for background-clip:text or effects convertible to native AE layers.`);
      }
    }
  }

  const audio = M.audio || [];
  if (audio.length === 1 && !audio[0].precomp) {
    findings.push(`[AUDIO] Single merged audio track "${audio[0].label || audio[0].file}". If raw BGM + SFX cues exist, split them via --audio-map <json> into BGM track(s) + SFX precomp.`);
  } else if (audio.length > 1) {
    const precomps = new Set(audio.map((a) => a.precomp).filter(Boolean));
    log(`audio check: ${audio.length} track(s), precomp(s)=${precomps.size ? [...precomps].join(", ") : "none"}`);
  }

  const cjkFonts = (M.fonts || []).filter((f) => f.cjk);
  const webFonts = (M.fonts || []).filter((f) => String(f.file || "").includes("web font"));
  if (cjkFonts.length) {
    findings.push(`[FONTS] ${cjkFonts.length} CJK font(s) detected (${cjkFonts.map((f) => f.family).join(", ")}). Missing weights fall back to CJK system fonts; full TTF/OTF must be installed for all users on Windows for exact AE text edits.`);
  } else if (webFonts.length) {
    findings.push(`[FONTS] ${webFonts.length} webfont(s) require TTF/OTF installation for all users if exact glyph shapes are needed in AE.`);
  }

  if ((M.warnings || []).length) {
    for (const w of M.warnings) findings.push(`[EXPORT WARN] ${w}`);
  }

  log(`hf2ae audit: ${M.comps.length} comp(s), ${totalLayers} layer(s), ${(M.audio || []).length} audio track(s)`);
  if (!findings.length) {
    log("  no blocking issues found; ready for build.");
  } else {
    for (const f of findings) log("  " + f);
  }
  return findings;
}
