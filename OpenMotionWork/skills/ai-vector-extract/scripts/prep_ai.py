"""prep_ai.py — 从一份 Illustrator 文件产出可用的素材包与规格。

输入：.ai 文件 + （可选）原始字体目录 + 已导出的 text-dump.tsv
输出：
  <task>/01-ref/<ai名>
  <task>/02-assets/images/*.png        含 smask 合成、透明抠图
  <task>/02-assets/svg/pN-art.svg      每页矢量（网格线/选框/锚点/logo 曲线）
  <task>/02-assets/fonts-web/*.ttf     按实际用字子集化（需 -fonts 目录）
  <task>/03-work/spec/geometry.json    页面几何（文字墨迹框/图片/矢量/底色）
  <task>/03-work/spec/text-dump.tsv    来自 Illustrator 的字体真值
  <task>/03-work/spec/pages.spec.json  合并结果（每块文字带 confidence）
  <task>/03-work/spec/report.md        人读摘要

设计原则：任何"猜"的地方都带 confidence 与 reason，绝不静默匹配。
"""
import argparse, io, json, os, re, shutil, sys

sys.stdout.reconfigure(encoding='utf-8', errors='replace')


def log(msg):
    print(f"[prep] {msg}")


# ---------------------------------------------------------------- geometry
def extract_geometry(doc, sx, sy):
    pages = []
    for i, page in enumerate(doc):
        pg = dict(page=i + 1, bg=None, texts=[], images=[], vectors=[])
        PW, PH = page.rect.width, page.rect.height

        for d in page.get_drawings():
            r = d["rect"]
            if r.width > PW * 0.95 and r.height > PH * 0.95 and d.get("fill"):
                pg['bg'] = hexc(d["fill"])
                break

        for b in page.get_text("dict")["blocks"]:
            for l in b.get("lines", []):
                for s in l["spans"]:
                    if not s["text"].strip():
                        continue
                    x0, y0, x1, y1 = s["bbox"]
                    c = s["color"]
                    pg['texts'].append(dict(
                        text=s["text"],
                        font=re.sub(r'^[A-Z]{6}\+', '', s["font"]),
                        sizePx=round(s["size"] * sy, 2),
                        color="#%02X%02X%02X" % ((c >> 16) & 255, (c >> 8) & 255, c & 255),
                        bbox=[px(x0, sx), px(y0, sy), px(x1, sx), px(y1, sy)],
                        dir=list(l.get("dir", (1, 0))),
                    ))

        by_size = {}
        for it in page.get_images(full=True):
            raw = doc.extract_image(it[0])
            by_size.setdefault((raw['width'], raw['height']), []).append(it[0])
        for inf in page.get_image_info():
            b = inf['bbox']
            pg['images'].append(dict(
                srcW=inf['width'], srcH=inf['height'],
                bbox=[px(b[0], sx), px(b[1], sy), px(b[2], sx), px(b[3], sy)],
            ))

        for d in page.get_drawings():
            r = d["rect"]
            if r.width > PW * 0.95 and r.height > PH * 0.95 and d.get("fill"):
                continue
            fill, stroke = hexc(d.get("fill")), hexc(d.get("color"))
            sw = round((d.get("width") or 0) * sx, 2)
            items = d["items"]
            if len(items) == 1 and items[0][0] == 'l':
                a, b2 = items[0][1], items[0][2]
                kind = 'hline' if abs(a.y - b2.y) < 0.6 else ('vline' if abs(a.x - b2.x) < 0.6 else 'diag')
                pg['vectors'].append(dict(kind=kind, stroke=stroke, strokeW=sw,
                                          x1=px(a.x, sx), y1=px(a.y, sy), x2=px(b2.x, sx), y2=px(b2.y, sy)))
            elif len(items) == 1 and items[0][0] == 're':
                rr = items[0][1]
                pg['vectors'].append(dict(kind='rect', fill=fill, stroke=stroke, strokeW=sw,
                                          x=px(rr.x0, sx), y=px(rr.y0, sy),
                                          w=px(rr.width, sx), h=px(rr.height, sy)))
            else:
                path, cur = [], None
                for it in items:
                    if it[0] == 'l':
                        a, b2 = it[1], it[2]
                        if cur is None:
                            path.append(f"M {px(a.x,sx):.2f} {px(a.y,sy):.2f}")
                        path.append(f"L {px(b2.x,sx):.2f} {px(b2.y,sy):.2f}")
                        cur = b2
                    elif it[0] == 'c':
                        a, c1, c2, b2 = it[1], it[2], it[3], it[4]
                        if cur is None:
                            path.append(f"M {px(a.x,sx):.2f} {px(a.y,sy):.2f}")
                        path.append(f"C {px(c1.x,sx):.2f} {px(c1.y,sy):.2f} "
                                    f"{px(c2.x,sx):.2f} {px(c2.y,sy):.2f} "
                                    f"{px(b2.x,sx):.2f} {px(b2.y,sy):.2f}")
                        cur = b2
                    elif it[0] == 're':
                        rr = it[1]
                        path.append(f"M {px(rr.x0,sx):.2f} {px(rr.y0,sy):.2f} H {px(rr.x1,sx):.2f} "
                                    f"V {px(rr.y1,sy):.2f} H {px(rr.x0,sx):.2f} Z")
                        cur = None
                if path:
                    if d.get("closePath") and not path[-1].endswith('Z'):
                        path.append('Z')
                    pg['vectors'].append(dict(kind='path', d=' '.join(path), fill=fill,
                                              stroke=stroke, strokeW=sw))
        pages.append(pg)
    return pages


def hexc(t):
    if t is None:
        return None
    if len(t) == 1:
        r = g = b = t[0]
    elif len(t) == 3:
        r, g, b = t
    else:
        c, m, y, k = t
        r, g, b = (1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k)
    return "#%02X%02X%02X" % (round(r * 255), round(g * 255), round(b * 255))


def px(v, s):
    return round(v * s, 2)


# ---------------------------------------------------------------- images
def save_images(doc, out_dir):
    """导出位图；带 smask 的合成 alpha（否则得到黑板）。"""
    from PIL import Image
    os.makedirs(out_dir, exist_ok=True)
    saved, n = [], 0
    for pi, page in enumerate(doc):
        entries = page.get_images(full=True)
        used = set()
        for inf in page.get_image_info():
            key = (inf['width'], inf['height'])
            hit = None
            for e in entries:
                if e[0] in used:
                    continue
                raw = doc.extract_image(e[0])
                if (raw['width'], raw['height']) == key:
                    hit = (e, raw)
                    break
            if not hit:
                continue
            e, raw = hit
            n += 1
            used.add(e[0])
            name = f"p{pi+1}_img{n}.png"
            dst = os.path.join(out_dir, name)
            if e[1]:  # smask
                img = Image.open(io.BytesIO(raw['image'])).convert('RGBA')
                mb = doc.extract_image(e[1])['image']
                mask = Image.open(io.BytesIO(mb)).convert('L')
                if mask.size != img.size:
                    mask = mask.resize(img.size, Image.LANCZOS)
                img.putalpha(mask)
                img.save(dst)
                saved.append(dict(file=name, page=pi + 1, w=img.size[0], h=img.size[1], alpha=True))
            else:
                open(dst, 'wb').write(raw['image'])
                saved.append(dict(file=name, page=pi + 1, w=raw['width'], h=raw['height'], alpha=False))
    return saved


def save_svg(pages, out_dir):
    os.makedirs(out_dir, exist_ok=True)
    made = []
    for p in pages:
        parts = []
        for v in p['vectors']:
            if v['kind'] == 'path':
                a = f'fill="{v["fill"]}"' if v['fill'] else 'fill="none"'
                if v['stroke']:
                    a += f' stroke="{v["stroke"]}" stroke-width="{v["strokeW"]}"'
                parts.append(f'<path {a} d="{v["d"]}"/>')
            elif v['kind'] == 'rect':
                if v['fill']:
                    parts.append(f'<rect x="{v["x"]}" y="{v["y"]}" width="{v["w"]}" '
                                 f'height="{v["h"]}" fill="{v["fill"]}"/>')
                else:
                    parts.append(f'<rect x="{v["x"]}" y="{v["y"]}" width="{v["w"]}" '
                                 f'height="{v["h"]}" fill="none" stroke="{v["stroke"]}" '
                                 f'stroke-width="{v["strokeW"]}"/>')
            else:
                parts.append(f'<line x1="{v["x1"]}" y1="{v["y1"]}" x2="{v["x2"]}" y2="{v["y2"]}" '
                             f'stroke="{v["stroke"]}" stroke-width="{v["strokeW"]}"/>')
        svg = ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1080 1440" '
               'width="1080" height="1440">' + ''.join(parts) + '</svg>')
        f = os.path.join(out_dir, f'p{p["page"]}-art.svg')
        open(f, 'w', encoding='utf-8').write(svg)
        made.append((p['page'], len(parts)))
    return made


# ---------------------------------------------------------------- tsv
def read_tsv(path):
    def fv(x, d=0.0):
        try:
            s = (x or '').strip()
            return float(s) if s else d
        except ValueError:
            return d

    boards, rows = {}, []
    for line in open(path, encoding='utf-8'):
        t = line.rstrip('\n')
        if t.startswith('# board'):
            p = t.split('\t')
            boards[int(p[1])] = dict(left=fv(p[3]), top=fv(p[4]),
                                     right=fv(p[5]), bottom=fv(p[6]))
        elif t and not t.startswith('#') and not t.startswith('artboard'):
            p = t.split('\t')
            if len(p) < 22:
                continue
            rows.append(dict(page=int(fv(p[0], 1)), contents=p[1], family=p[2], style=p[3],
                             fontName=p[4], size=fv(p[5]), tracking=fv(p[6]),
                             leading=fv(p[7]), left=fv(p[10]), top=fv(p[11]),
                             right=fv(p[12]), bottom=fv(p[13]), rotation=fv(p[16])))
    return boards, rows


# ---------------------------------------------------------------- merge
def norm(s):
    return re.sub(r'\s+', '', s)


def merge(geometry, boards, tsv_rows, sx, sy, WIDTH=1080.0, HEIGHT=1440.0):
    """把 PDF 的行结构 + TSV 的字体真值合并；每块给 confidence。"""
    pages_out = []
    dropped = []
    for p in geometry:
        pno = p['page']
        b = boards.get(pno)
        trefs = [r for r in tsv_rows if r['page'] == pno]

        # 竖排（dir=(0,1)）单独成块
        spans = sorted(p['texts'], key=lambda s: (s['bbox'][1], s['bbox'][0]))
        vtext = [s for s in spans if tuple(s['dir']) == (0, 1)]
        htext = [s for s in spans if tuple(s['dir']) != (0, 1)]

        lines = []
        for s in htext:
            for ln in lines:
                if abs(s['bbox'][1] - ln['y0']) < s['sizePx'] * 0.20:
                    ln['spans'].append(s)
                    ln['y0'] = min(ln['y0'], s['bbox'][1])
                    break
            else:
                lines.append(dict(y0=s['bbox'][1], spans=[s]))
        # 竖排：同一列的连续字合并成一块（按 x0 聚类，列内按 y 排序）
        vcols = []
        for sp in sorted(vtext, key=lambda s: (s['bbox'][0], s['bbox'][1])):
            for col in vcols:
                if abs(col['x0'] - sp['bbox'][0]) < sp['sizePx'] * 0.5:
                    col['spans'].append(sp)
                    break
            else:
                vcols.append(dict(x0=sp['bbox'][0], spans=[sp]))
        for col in vcols:
            col['spans'].sort(key=lambda s: s['bbox'][1])
            lines.append(dict(y0=col['spans'][0]['bbox'][1], spans=col['spans'], vertical=True))

        blocks = []
        for ln in lines:
            ln['spans'].sort(key=lambda s: s['bbox'][0])
            groups = []
            for s in ln['spans']:
                if groups and abs(groups[-1]['size'] - s['sizePx']) / s['sizePx'] < 0.05:
                    g = groups[-1]
                    gap = s['bbox'][0] - g['x1']
                    if ln.get('vertical') or gap < s['sizePx'] * 1.6:
                        g['text'] += s['text']
                        g['x1'] = max(g['x1'], s['bbox'][2])
                        g['y1'] = max(g['y1'], s['bbox'][3])
                        g['fonts'].add(s['font'])
                        continue
                groups.append(dict(text=s['text'], size=s['sizePx'], x0=s['bbox'][0],
                                   y0=s['bbox'][1], x1=s['bbox'][2], y1=s['bbox'][3],
                                   color=s['color'], fonts={s['font']},
                                   vertical=bool(ln.get('vertical'))))
            for g in groups:
                if not g['text'].strip():
                    continue
                # 画板外剔除：与本页画板 [0,W]x[0,H] 的可见面积占比
                W, H = WIDTH, HEIGHT
                vw = max(0.0, min(g['x1'], W) - max(g['x0'], 0.0))
                vh = max(0.0, min(g['y1'], H) - max(g['y0'], 0.0))
                area = max(1e-6, (g['x1'] - g['x0']) * (g['y1'] - g['y0']))
                if vw * vh / area < 0.20:
                    dropped.append(dict(page=pno, text=g['text'], bbox=[g['x0'], g['y0'], g['x1'], g['y1']],
                                        visible=round(vw * vh / area, 3)))
                    continue
                best, bestd, why = None, 1e9, 'no-candidate'
                for r in trefs:
                    ai_px = r['size'] * sy
                    if abs(ai_px - g['size']) / ai_px > 0.04:
                        continue
                    if not b:
                        rl = rr = None
                    else:
                        rl = (r['left'] - b['left']) * sx
                        rr_ = (r['right'] - b['left']) * sx
                        rr = rr_
                    overlap = 1e9 if rl is None else min(rr, g['x1']) - max(rl, g['x0'])
                    if rl is not None and overlap <= 0:
                        continue
                    d = abs((rl - g['x0']) if rl is not None else 0)
                    # 内容相似度加权
                    same = norm(r['contents'])[:4] == norm(g['text'])[:4]
                    score = d - (500 if same else 0)
                    if score < bestd:
                        best, bestd, why = r, score, ('content+size+x' if same else 'size+x')
                style = best['style'] if best else None
                tracking = best['tracking'] if best else 0.0
                # 置信度
                if best is None:
                    conf = 'low'
                elif why == 'content+size+x':
                    conf = 'high'
                else:
                    conf = 'med'
                if style in ('Regular', '', None):
                    conf = 'med' if conf != 'low' else conf
                blocks.append(dict(
                    text=g['text'], pdfText=g['text'], fontBase=sorted(g['fonts'])[0],
                    fontStyle=style, sizePx=round(g['size'], 2), color=g['color'],
                    bbox=[round(g['x0'], 2), round(g['y0'], 2), round(g['x1'], 2), round(g['y1'], 2)],
                    tracking=tracking,
                    letterSpacingPx=round(tracking / 1000.0 * g['size'], 2),
                    vertical=g['vertical'], confidence=conf, matchReason=why,
                ))
        pages_out.append(dict(page=pno, bg=p['bg'], images=p['images'],
                              vectors=p['vectors'], blocks=blocks))
    return pages_out, dropped


# ---------------------------------------------------------------- fonts
def subset_fonts(fonts_dir, pages_spec, out_dir):
    """按实际用字子集化。Futura 是可变字体：一个文件覆盖全部实例，直接复制。"""
    from fontTools import subset as ftsubset
    os.makedirs(out_dir, exist_ok=True)

    # fontStyle -> (文件匹配关键字, 是否可变字体)
    STYLE_MAP = {
        'Text Cn XLight': ('futura', True), 'Text Cn Medium': ('futura', True),
        'Headline Cn XLight': ('futura', True), 'Headline Cn Medium': ('futura', True),
        'Thin': ('MiSans-Thin', False), 'Light': ('MiSans-Light', False),
        'Normal': ('MiSans-Normal', False), 'Medium': ('MiSans-Medium', False),
        'ExtraLight': ('MiSans-ExtraLight', False), 'Regular': ('MiSans-Regular', False),
        'SemiBold': ('SourceHanSerif', False, 'semibold'), 'Light ': ('AdobeSong', False),
    }
    FALLBACK = [('AdobeSongStd', 'AdobeSongStd-Light.otf', False),
                ('SourceHanSerifCN-SemiBold', 'SourceHanSerifCN-SemiBold.otf', False)]

    gen, missing, done = [], [], {}
    chars_by_style = {}
    for p in pages_spec:
        for b in p['blocks']:
            key = b['fontStyle'] or 'Regular'
            chars_by_style.setdefault(key, set()).update(b['text'])

    # 字体搜索目录：用户提供的目录优先，其次系统字体
    search_dirs = []
    if fonts_dir and os.path.isdir(fonts_dir):
        search_dirs.append(fonts_dir)
    for d in (os.environ.get('WINDIR', r'C:\Windows') + r'\Fonts',
              os.path.expanduser(r'~\AppData\Local\Microsoft\Windows\Fonts')):
        if os.path.isdir(d):
            search_dirs.append(d)

    files = {}   # 文件名(lower) -> 绝对路径（单体字体优先于 ttc 集合）
    for want_ttc in (False, True):
        for d in search_dirs:
            for f in os.listdir(d):
                low = f.lower()
                is_ttc = low.endswith('.ttc')
                if is_ttc != want_ttc:
                    continue
                if low.endswith(('.ttf', '.otf', '.ttc')):
                    files.setdefault(low, os.path.join(d, f))

    for style, chars in sorted(chars_by_style.items()):
        chars = {c for c in chars if c.strip()}
        pat = STYLE_MAP.get(style)
        if not pat:
            missing.append(dict(style=style, reason='unmapped-style', chars=len(chars)))
            continue
        if len(pat) == 3:
            needle, variable, kw = pat
        else:
            needle, variable = pat
            kw = None
        cand = None
        # 先要求 needle + 关键字同时命中，再退化为仅 needle
        for require_kw in (True, False):
            for low, full in files.items():
                if needle.lower() not in low:
                    continue
                if require_kw and kw and kw.lower() not in low:
                    continue
                cand = full
                break
            if cand:
                break
        if not cand:
            missing.append(dict(style=style, reason=f'no-file-matching:{needle}', chars=len(chars)))
            continue
        src = cand
        base, ext = os.path.splitext(os.path.basename(cand))
        safe = re.sub(r'[^A-Za-z0-9]+', '-', base).strip('-').lower()
        if 'futura' in safe:
            safe = 'futura-var'
        dst = os.path.join(out_dir, f"{safe}{ext}")

        if variable:
            # 可变字体：一个文件供所有实例用，只复制一次
            key = f"var:{safe}"
            if key not in done:
                shutil.copyfile(src, dst)
                done[key] = dict(style='(variable: all Futura instances)', file=os.path.basename(dst),
                                 source=os.path.basename(cand), chars='-', bytes=os.path.getsize(dst),
                                 source_dir=os.path.dirname(src))
                gen.append(done[key])
            continue

        if dst in [g['file'] and os.path.join(out_dir, g['file']) for g in gen]:
            pass
        try:
            extra_args = ['--font-number=0'] if src.lower().endswith('.ttc') else []
            ftsubset.main([src] + extra_args + [f'--text={"".join(sorted(chars))}', f'--output-file={dst}',
                           '--layout-features=*', '--drop-tables+=DSIG', '--no-hinting',
                           '--desubroutinize', '--name-IDs=*'])
            gen.append(dict(style=style, file=os.path.basename(dst), source=cand,
                            chars=len(chars), bytes=os.path.getsize(dst),
                            source_dir=os.path.dirname(src)))
        except SystemExit:
            missing.append(dict(style=style, reason=f'subset-failed:{cand}', chars=len(chars)))
    return gen, missing


# ---------------------------------------------------------------- main
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--ai', required=True)
    ap.add_argument('--task', required=True)
    ap.add_argument('--dump', required=True)
    ap.add_argument('--fonts', default=None)
    ap.add_argument('--width', type=float, default=1080.0)
    ap.add_argument('--height', type=float, default=1440.0)
    a = ap.parse_args()

    import fitz
    ai = os.path.abspath(a.ai)
    task = os.path.abspath(a.task)
    if not os.path.isfile(ai):
        sys.exit(f"找不到 .ai: {ai}")

    ref = os.path.join(task, '01-ref'); os.makedirs(ref, exist_ok=True)
    imgs = os.path.join(task, '02-assets', 'images')
    svgs = os.path.join(task, '02-assets', 'svg')
    fweb = os.path.join(task, '02-assets', 'fonts-web')
    spec = os.path.join(task, '03-work', 'spec')
    for d in (imgs, svgs, fweb, spec):
        os.makedirs(d, exist_ok=True)

    dst_ai = os.path.join(ref, os.path.basename(ai))
    if os.path.abspath(dst_ai) != ai:
        shutil.copyfile(ai, dst_ai)
        log(f"参考文件 -> {dst_ai}")

    doc = fitz.open(ai)
    PW, PH = doc[0].rect.width, doc[0].rect.height
    sx, sy = a.width / PW, a.height / PH
    log(f"{doc.page_count} 页 | {PW:.2f}×{PH:.2f}pt -> {a.width:.0f}×{a.height:.0f}px (sx={sx:.5f}, sy={sy:.5f})")

    geo = extract_geometry(doc, sx, sy)
    log(f"几何：{sum(len(p['texts']) for p in geo)} 文字 span / "
        f"{sum(len(p['images']) for p in geo)} 图片 / {sum(len(p['vectors']) for p in geo)} 矢量")

    im = save_images(doc, imgs)
    log(f"图片：{len(im)} 张 -> {imgs}")
    sm = save_svg(geo, svgs)
    log(f"矢量：{len(sm)} 页 -> {svgs}")

    boards, rows = read_tsv(a.dump)
    log(f"字体真值：{len(rows)} 个文本框 / {len(boards)} 个画板")

    spec_pages, dropped = merge(geo, boards, rows, sx, sy, a.width, a.height)
    for p in spec_pages:
        p['images'] = [dict(im, file=f"p{p['page']}_img{i+1}.png") for i, im in enumerate(p['images'])]

    payload = dict(canvas=dict(w=a.width, h=a.height), scale=dict(sx=sx, sy=sy),
                   boards=boards, pages=spec_pages, droppedOffCanvas=dropped)
    json.dump(payload, open(os.path.join(spec, 'pages.spec.json'), 'w', encoding='utf-8'),
              ensure_ascii=False, indent=1)

    fonts_gen, fonts_missing = ([], [])
    if a.fonts:
        fonts_gen, fonts_missing = subset_fonts(os.path.abspath(a.fonts), spec_pages, fweb)
        log(f"字体：{len(fonts_gen)} 个已产出，{len(fonts_missing)} 个缺失")
    else:
        log("字体：未提供 -fonts 目录，跳过子集化")

    # ---- report
    L = []
    L.append(f"# {os.path.basename(ai)} 素材解包报告\n")
    L.append(f"- 画布：{a.width:.0f}×{a.height:.0f}px（源 {PW:.2f}×{PH:.2f}pt，sx={sx:.5f}，sy={sy:.5f}）")
    L.append(f"- 页数：{doc.page_count}")
    L.append(f"- 位图：{len(im)} 张（{'含' if any(x['alpha'] for x in im) else '无'}透明蒙版）")
    L.append(f"- 矢量：{len(sm)} 页")
    L.append(f"- 文字块：{sum(len(p['blocks']) for p in spec_pages)}"
             f"（high={sum(1 for p in spec_pages for b in p['blocks'] if b['confidence']=='high')}，"
             f"med={sum(1 for p in spec_pages for b in p['blocks'] if b['confidence']=='med')}，"
             f"low={sum(1 for p in spec_pages for b in p['blocks'] if b['confidence']=='low')}）\n")
    L.append("## 每页文字块\n")
    for p in spec_pages:
        L.append(f"### P{p['page']}（{len(p['blocks'])} 块）")
        for b in p['blocks']:
            flag = '' if b['confidence'] == 'high' else f"  ← {b['confidence']} ({b['matchReason']})"
            L.append(f"- `{b['text']}` | {b['fontBase']} | **{b['fontStyle']}** | {b['sizePx']}px | "
                     f"tracking={b['tracking']:.0f} → ls={b['letterSpacingPx']}px | {b['color']} | "
                     f"bbox={b['bbox']}{'  [竖排]' if b['vertical'] else ''}{flag}")
        L.append("")
    if fonts_gen:
        L.append("## 字体\n")
        L.append("| style | file | chars | KB |")
        L.append("|---|---|---|---|")
        for f in fonts_gen:
            L.append(f"| {f['style']} | {f['file']} | {f['chars']} | {f['bytes']/1024:.1f} |")
        L.append("")
    if fonts_missing:
        L.append("## 缺失字体（需手工补）\n")
        for f in fonts_missing:
            L.append(f"- {f['style']}：{f['reason']}")
    open(os.path.join(spec, 'report.md'), 'w', encoding='utf-8').write('\n'.join(L))

    if dropped:
        log(f"画板外剔除 {len(dropped)} 块（可见面积 <20%）")
    log(f"规格 -> {os.path.join(spec, 'pages.spec.json')}")
    log(f"报告 -> {os.path.join(spec, 'report.md')}")
    low = [b for p in spec_pages for b in p['blocks'] if b['confidence'] == 'low']
    if low:
        log(f"⚠ {len(low)} 块文字未匹配到字体，见 report.md")
    if fonts_missing:
        log(f"⚠ {len(fonts_missing)} 个字体缺失，见 report.md")
    print("PREP_OK")


if __name__ == '__main__':
    main()
