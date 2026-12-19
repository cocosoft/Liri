# -*- coding: utf-8 -*-
import sys, io
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')

from pptx import Presentation
from pptx.util import Emu

path = r"C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx"
prs = Presentation(path)
SW, SH = prs.slide_width, prs.slide_height

def iter_shapes(shapes, depth=0):
    for sh in shapes:
        yield sh, depth
        if sh.__class__.__name__ == "GroupShape":
            try:
                yield from iter_shapes(sh.shapes, depth + 1)
            except Exception:
                pass

print("=== 占位符 / 空文本框 / 越界 / 字号 ===")
ph_total = 0
for i, slide in enumerate(prs.slides, 1):
    ph = []
    overflow = []
    fonts = {}
    for sh, d in iter_shapes(slide.shapes):
        # placeholder text detection
        txt = ""
        if getattr(sh, "has_text_frame", False):
            txt = sh.text_frame.text.strip()
        if any(k in txt for k in ["贴成效图片", "补个图", "请贴", "待补", "XX", "xx"]):
            ph.append((sh.name, txt[:30]))
        # bounds overflow (skip full-bleed rects exactly at 0..SW)
        if sh.left is not None and sh.top is not None and sh.width and sh.height:
            if sh.left < -1000 or sh.top < -1000 or sh.left + sh.width > SW + 1000 or sh.top + sh.height > SH + 1000:
                overflow.append((sh.name, sh.left, sh.top, sh.width, sh.height))
        # font sizes
        if getattr(sh, "has_text_frame", False) and txt:
            for p in sh.text_frame.paragraphs:
                for r in p.runs:
                    sz = r.font.size.pt if r.font.size else None
                    if sz:
                        fonts[sz] = fonts.get(sz, 0) + len(r.text)
    ph_total += len(ph)
    print(f"\n--- SLIDE {i} --- placeholders={len(ph)} overflow={len(overflow)}")
    for n, t in ph:
        print(f"   [占位] {n}: {t}")
    for o in overflow:
        print(f"   [越界] {o} (slide {SW}x{SH})")
    top = sorted(fonts.items(), key=lambda x: -x[1])[:6]
    print(f"   字号分布(按字数): {top}")

print(f"\n占位符合计: {ph_total}")

# 汇总：标题/页眉一致性
print("\n=== 页眉/标题一致性 ===")
for i, slide in enumerate(prs.slides, 1):
    texts = []
    for sh, d in iter_shapes(slide.shapes):
        if getattr(sh, "has_text_frame", False):
            t = sh.text_frame.text.strip().replace("\n", " | ")
            if t:
                texts.append(t[:60])
    print(f"S{i}: " + " ¶ ".join(texts[:4]))
