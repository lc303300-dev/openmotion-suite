# -*- coding: utf-8 -*-
"""verify_mp4.py — 通用 MP4 全量门禁验收工具（ffprobe + 全帧解码 + 全场景静止窗防抖 + 活性 + FOUC/稳态抽帧）。

    python -m lib.verify_mp4 <mp4_path> [--scenes 8] [--scene-dur 6.0] [--fps 30] [--out-dir <dir>] [--json <report.json>]
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import subprocess
import sys
import tempfile
import time

import numpy as np
from PIL import Image


def _run(cmd):
    return subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")


def _extract_range(mp4, f_start, f_end, tmp_dir, prefix):
    pat = os.path.join(tmp_dir, f"{prefix}_%03d.png")
    vf = f"select='between(n\\,{f_start}\\,{f_end})'"
    r = _run(["ffmpeg", "-y", "-loglevel", "error", "-i", mp4, "-vf", vf, "-fps_mode", "passthrough", pat])
    if r.returncode != 0:
        raise RuntimeError(f"ffmpeg extract failed ({f_start}..{f_end}): {r.stderr}")
    paths = sorted(glob.glob(os.path.join(tmp_dir, f"{prefix}_*.png")))
    if len(paths) != (f_end - f_start + 1):
        raise RuntimeError(f"Expected {f_end - f_start + 1} frames for {f_start}..{f_end}, got {len(paths)}")
    return [np.asarray(Image.open(p).convert("RGB")).astype(np.int16) for p in paths]


def _extract_single(mp4, fidx, out_path):
    r = _run([
        "ffmpeg", "-y", "-loglevel", "error", "-i", mp4,
        "-vf", f"select='eq(n\\,{fidx})'", "-vframes", "1", "-fps_mode", "passthrough", out_path,
    ])
    if r.returncode != 0 or not os.path.exists(out_path):
        raise RuntimeError(f"ffmpeg single extract failed (frame {fidx}): {r.stderr}")
    return np.asarray(Image.open(out_path).convert("RGB")).astype(np.int16)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("mp4_path")
    ap.add_argument("--scenes", type=int, default=8)
    ap.add_argument("--scene-dur", type=float, default=6.0)
    ap.add_argument("--fps", type=int, default=30)
    ap.add_argument("--still-at", default="", help="Comma-separated timestamps (sec) for single-timeline tail still anti-jitter checks (e.g. 26.5)")
    ap.add_argument("--out-dir", default="")
    ap.add_argument("--json", default="")
    a = ap.parse_args(argv)

    t0 = time.time()
    mp4 = os.path.abspath(a.mp4_path)
    if not os.path.exists(mp4):
        raise SystemExit(f"MP4 not found: {mp4}")

    # 1. ffprobe (video + optional audio stream)
    r_pr = _run(["ffprobe", "-v", "quiet", "-print_format", "json", "-show_streams", "-show_format", mp4])
    if r_pr.returncode != 0:
        raise SystemExit(f"ffprobe failed: {r_pr.stderr}")
    info = json.loads(r_pr.stdout)
    vs = [s for s in info.get("streams", []) if s.get("codec_type") == "video"][0]
    aus = [s for s in info.get("streams", []) if s.get("codec_type") == "audio"]
    fmt = info["format"]
    dur_sec = float(fmt["duration"])
    ffp = {
        "width": int(vs["width"]),
        "height": int(vs["height"]),
        "codec": vs["codec_name"],
        "fps": vs["r_frame_rate"],
        "nbFrames": int(vs.get("nb_frames") or 0),
        "durationSec": round(dur_sec, 3),
        "bitrateMbps": round(int(fmt["bit_rate"]) / 1e6, 2),
        "sizeMB": round(int(fmt["size"]) / 1048576, 2),
        "hasAudio": bool(aus),
        "audioCodec": aus[0].get("codec_name") if aus else None,
        "audioSampleRate": int(aus[0]["sample_rate"]) if aus and aus[0].get("sample_rate") else None,
        "audioChannels": int(aus[0]["channels"]) if aus and aus[0].get("channels") else None,
        "audioBitrateKbps": round(int(aus[0]["bit_rate"]) / 1000, 1) if aus and aus[0].get("bit_rate") else None,
    }
    scene_dur = a.scene_dur if a.scene_dur > 0 else dur_sec / max(1, a.scenes)
    aud_str = (
        f" audio={ffp['audioCodec']}@{ffp['audioSampleRate']}Hz/{ffp['audioChannels']}ch/{ffp['audioBitrateKbps']}kbps"
        if ffp["hasAudio"] else " audio=none"
    )
    print(
        f"ffprobe: {ffp['width']}x{ffp['height']} codec={ffp['codec']} fps={ffp['fps']} "
        f"nb_frames={ffp['nbFrames']} dur={ffp['durationSec']:.3f}s "
        f"bitrate={ffp['bitrateMbps']:.2f}Mbps size={ffp['sizeMB']:.2f}MB{aud_str}"
    )

    # 2. Full-frame decode
    t_dec = time.time()
    r_dec = _run(["ffmpeg", "-v", "error", "-i", mp4, "-f", "null", "-"])
    dec_lines = [ln for ln in (r_dec.stderr or "").splitlines() if ln.strip()]
    decode_ok = (r_dec.returncode == 0 and len(dec_lines) == 0)
    print(f"full_decode: rc={r_dec.returncode} errors={len(dec_lines)} ({time.time() - t_dec:.2f}s)")
    if dec_lines:
        print("DECODE ERRORS:\n" + "\n".join(dec_lines[:10]))

    jitter_results = []
    alive_results = []
    saved_kf = []

    with tempfile.TemporaryDirectory(prefix="hf_vmp4_") as td:
        # 3. Tail still window anti-jitter: custom --still-at OR per-scene tail [scene_dur - 0.33, ...]
        still_targets = []
        if a.still_at.strip():
            for idx_w, tok in enumerate(a.still_at.split(","), 1):
                if tok.strip():
                    ts = float(tok.strip())
                    still_targets.append((f"still-{idx_w}", int(round(ts * a.fps)), int(round(ts * a.fps)) + 6))
        else:
            for sc in range(1, a.scenes + 1):
                t_win_start = max(0.0, scene_dur - 0.33)
                start_n = int(round(((sc - 1) * scene_dur + t_win_start) * a.fps))
                still_targets.append((sc, start_n, start_n + 6))

        for sc_label, start_n, end_n in still_targets:
            imgs = _extract_range(mp4, start_n, end_n, td, f"jit_{sc_label}")
            max_d = 0
            max_gt8 = 0
            for x, y in zip(imgs, imgs[1:]):
                d = np.abs(x - y).max(axis=2)
                max_d = max(max_d, int(d.max()))
                max_gt8 = max(max_gt8, int((d > 8).sum()))
            passed = (max_d <= 30 and max_gt8 <= 5)
            jitter_results.append({
                "scene": sc_label, "frames": [start_n, end_n],
                "maxDiff": max_d, "pxGt8": max_gt8, "pass": passed,
            })
            print(f"anti-jitter {sc_label} (frames {start_n}..{end_n}): maxDiff={max_d} px>8={max_gt8} PASS={passed}")

        # 4. All-scenes motion alive (0.30s vs 1.20s inside each scene)
        for sc in range(1, a.scenes + 1):
            f0 = int(round(((sc - 1) * scene_dur + 0.30) * a.fps))
            f1 = int(round(((sc - 1) * scene_dur + min(1.20, scene_dur * 0.5)) * a.fps))
            arr0 = _extract_single(mp4, f0, os.path.join(td, f"al_{sc}_a.png"))
            arr1 = _extract_single(mp4, f1, os.path.join(td, f"al_{sc}_b.png"))
            d = np.abs(arr0 - arr1).max(axis=2)
            pct = round(float((d > 8).mean() * 100), 2)
            mean_d = round(float(d.mean()), 3)
            alive_ok = (pct > 0.1)
            alive_results.append({"scene": sc, "meanDiff": mean_d, "pctGt8": pct, "alive": alive_ok})
            print(f"motion-alive scene-{sc:02d} (0.3s vs 1.2s): meanDiff={mean_d:.3f} pct>8={pct:.2f}% ALIVE={alive_ok}")

        # 5. Extract FOUC + steady keyframes if requested
        if a.out_dir:
            os.makedirs(a.out_dir, exist_ok=True)
            t_steady = max(0.5, scene_dur - 1.5)
            for sc in range(1, a.scenes + 1):
                f_fouc = int(round((sc - 1) * scene_dur * a.fps))
                f_steady = int(round(((sc - 1) * scene_dur + t_steady) * a.fps))
                p_fouc = os.path.join(a.out_dir, f"s{sc:02d}_t000_fouc.png")
                p_steady = os.path.join(a.out_dir, f"s{sc:02d}_steady.png")
                _extract_single(mp4, f_fouc, p_fouc)
                _extract_single(mp4, f_steady, p_steady)
                saved_kf.extend([{"frame": f_fouc, "file": p_fouc}, {"frame": f_steady, "file": p_steady}])
            print(f"keyframes saved to {a.out_dir}: {len(saved_kf)}")

    all_pass = (
        decode_ok
        and all(j["pass"] for j in jitter_results)
        and all(m["alive"] for m in alive_results)
    )
    summary = {
        "mp4": mp4,
        "pass": all_pass,
        "ffprobe": ffp,
        "fullDecode": {"returncode": r_dec.returncode, "errors": len(dec_lines)},
        "antiJitter": jitter_results,
        "motionAlive": alive_results,
        "keyframes": saved_kf,
        "verifySeconds": round(time.time() - t0, 2),
    }
    if a.json:
        os.makedirs(os.path.dirname(os.path.abspath(a.json)), exist_ok=True)
        json.dump(summary, open(a.json, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print(f"VERIFY_STATUS: {'PASS' if all_pass else 'FAIL'} ({time.time() - t0:.2f}s)")
    return 0 if all_pass else 1


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    raise SystemExit(main())
