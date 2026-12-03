import { readAiBytes } from "ai-file";
import fs from "node:fs";

const [,, input, out] = process.argv;
const { document: doc } = readAiBytes(fs.readFileSync(input));

const artboards = (doc.artboards ?? []).map((a, i) => ({ i, ...a }));

const framesById = new Map((doc.text?.frames ?? []).map((f) => [f.id, f]));

const stories = (doc.text?.stories ?? []).map((s, i) => ({
    i,
    text: s.text,
    chars: (s.chars ?? []).map((c) => ({
        start: c.start, len: c.length,
        font: c.style?.font?.postScriptName,
        size: c.style?.size,
        fill: c.style?.fill,
        tracking: c.style?.tracking,
        leading: c.style?.leading,
        horizontalScale: c.style?.horizontalScale,
        verticalScale: c.style?.verticalScale,
        baselineShift: c.style?.baselineShift,
    })),
    lines: (s.lines ?? []).map((l) => ({
        frameId: l.frameId, x: l.x, y: l.y, length: l.length, positions: l.positions,
    })),
    frames: (s.frameIds ?? []).map((id) => {
        const f = framesById.get(id);
        return f ? { id: f.id, kind: f.kind, anchor: f.anchor, matrix: f.matrix } : null;
    }),
}));

fs.writeFileSync(out, JSON.stringify({ artboards, stories }, null, 1));
console.log("artboards:", artboards.length, "stories:", stories.length);
console.log("artboard[1]:", JSON.stringify(artboards[1]));
console.log("first story sample:", JSON.stringify(stories[0]).slice(0, 400));
