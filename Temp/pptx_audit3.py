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

print("=== 每页字数 & 字体 ===")
for i, s in enumerate(prs.slides, 1):
    chars = 0; fonts = {}
    for sh in walk(s.shapes):
        if getattr(sh, "has_text_frame", False):
            t = sh.text_frame.text
            chars += len(t.replace("\n", "").replace(" ", ""))
            for p in sh.text_frame.paragraphs:
                for r in p.runs:
                    fn = r.font.name or "(继承)"
                    fonts[fn] = fonts.get(fn, 0) + len(r.text)
    top = sorted(fonts.items(), key=lambda x: -x[1])[:4]
    print(f"S{i:<2} chars={chars:<4} fonts={top}")
