# -*- coding: utf-8 -*-
import sys, io, json
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')

from pptx import Presentation
from pptx.util import Emu

path = r"C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx"
prs = Presentation(path)

print("=== SLIDE SIZE ===")
print(f"width={prs.slide_width} ({prs.slide_width/914400:.2f}in) height={prs.slide_height} ({prs.slide_height/914400:.2f}in) ratio={prs.slide_width/prs.slide_height:.3f}")
print(f"slides={len(prs.slides)}")

def walk(shapes, indent=0):
    pad = "  " * indent
    for sh in shapes:
        t = sh.shape_type
        name = sh.name
        info = f"{pad}[{t}] name={name} pos=({sh.left},{sh.top}) size=({sh.width},{sh.height})"
        print(info)
        if sh.shape_type == 6 or sh.__class__.__name__ == "GroupShape":
            try:
                walk(sh.shapes, indent + 2)
                continue
            except Exception:
                pass
        if sh.has_text_frame if hasattr(sh, "has_text_frame") else False:
            txt = sh.text_frame.text
            if txt.strip():
                print(f"{pad}  TEXT: {txt!r}")
        if getattr(sh, "has_table", False) and sh.has_table:
            tbl = sh.table
            print(f"{pad}  TABLE {len(tbl.rows)}x{len(tbl.columns)}")
            for r in tbl.rows:
                print(f"{pad}    | " + " | ".join(c.text.replace('\n',' / ') for c in r.cells))
        if getattr(sh, "has_chart", False) and sh.has_chart:
            ch = sh.chart
            print(f"{pad}  CHART type={ch.chart_type}")
            try:
                cats = list(ch.plots[0].categories)
                print(f"{pad}    cats={cats}")
                for s in ch.series:
                    print(f"{pad}    series={s.name} values={list(s.values)}")
            except Exception as e:
                print(f"{pad}    chart-read-err {e}")
        if sh.shape_type == 13:
            print(f"{pad}  PICTURE {getattr(sh,'width',0)}x{getattr(sh,'height',0)}")

for i, slide in enumerate(prs.slides, 1):
    print(f"\n{'='*70}\nSLIDE {i} layout={slide.slide_layout.name}")
    walk(slide.shapes)
    if slide.has_notes_slide:
        nt = slide.notes_slide.notes_text_frame.text
        if nt.strip():
            print(f"  NOTES: {nt!r}")
