# -*- coding: utf-8 -*-
import sys, io
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
from pptx import Presentation
path = r"C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx"
prs = Presentation(path)

def walk(shapes):
    for sh in shapes:
        yield sh
        if sh.__class__.__name__ == "GroupShape":
            try: yield from walk(sh.shapes)
            except Exception: pass

print("=== 小字号(<12pt)文本定位 ===")
for i, s in enumerate(prs.slides, 1):
    hits = []
    for sh in walk(s.shapes):
        if getattr(sh, "has_text_frame", False):
            for p in sh.text_frame.paragraphs:
                for r in p.runs:
                    if r.font.size and r.font.size.pt < 12 and r.text.strip():
                        hits.append((round(r.font.size.pt,2), r.text[:40]))
    if hits:
        print(f"S{i}: {hits[:12]}{' ...' if len(hits)>12 else ''}  (共{len(hits)}处)")

print("\n=== 搜索 '二、' 章节标题 ===")
import re
for i, s in enumerate(prs.slides, 1):
    for sh in walk(s.shapes):
        if getattr(sh, "has_text_frame", False):
            t = sh.text_frame.text
            if "二、" in t or "管理体系落地建设成效" in t and "管理体系落地建设成效" in t and len(t) < 30:
                print(f"S{i}: {t!r}")

print("\n=== 页眉文本（前150px高区域）===")
for i, s in enumerate(prs.slides, 1):
    for sh in walk(s.shapes):
        if getattr(sh, "has_text_frame", False) and sh.top is not None and sh.top < 800000 and sh.text_frame.text.strip():
            print(f"S{i}: {sh.text_frame.text.strip()[:50]!r}")

print("\n=== 全角/半角括号混用检查 ===")
for i, s in enumerate(prs.slides, 1):
    for sh in walk(s.shapes):
        if getattr(sh, "has_text_frame", False):
            t = sh.text_frame.text
            if ("（" in t and "(" in t) or "M-" in t:
                print(f"S{i}: {t.strip()[:120]!r}")

print("\n=== 是否有页码 ===")
for i, s in enumerate(prs.slides, 1):
    found=[]
    for sh in walk(s.shapes):
        if getattr(sh, "has_text_frame", False) and sh.text_frame.text.strip().strip("/ ").isdigit():
            found.append((sh.name, sh.text_frame.text.strip(), sh.left, sh.top))
    if found: print(f"S{i}: {found}")

print("\n=== 图片/占位统计 ===")
for i, s in enumerate(prs.slides, 1):
    pics = sum(1 for sh in walk(s.shapes) if sh.shape_type == 13)
    ph = sum(1 for sh in walk(s.shapes) if getattr(sh,'has_text_frame',False) and ('贴成效图片' in sh.text_frame.text or '补个图' in sh.text_frame.text))
    print(f"S{i}: pictures={pics} placeholders={ph}")
