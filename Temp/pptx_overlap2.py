# -*- coding: utf-8 -*-
import zipfile, sys, io
import xml.etree.ElementTree as ET
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
p = r'C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx'
z = zipfile.ZipFile(p)
A = '{http://schemas.openxmlformats.org/drawingml/2006/main}'
P = '{http://schemas.openxmlformats.org/presentationml/2006/main}'
EMU = 914400

def boxes(i):
    root = ET.fromstring(z.read(f'ppt/slides/slide{i}.xml'))
    res = []
    def walk(shapes, ox=0.0, oy=0.0, sx=1.0, sy=1.0):
        for el in shapes:
            tag = el.tag.split('}')[1]
            if tag == 'grpSp':
                gp = el.find(P + 'grpSpPr')
                xf = gp.find(A + 'xfrm') if gp is not None else None
                if xf is None:
                    walk(list(el), ox, oy, sx, sy); continue
                off = xf.find(A + 'off'); ext = xf.find(A + 'ext')
                cho = xf.find(A + 'chOff'); che = xf.find(A + 'chExt')
                gX, gY = int(off.get('x')), int(off.get('y'))
                gW, gH = int(ext.get('cx')), int(ext.get('cy'))
                cX, cY = int(cho.get('x')), int(cho.get('y'))
                cW, cH = int(che.get('cx')), int(che.get('cy'))
                nsx = sx * gW / cW if cW else sx
                nsy = sy * gH / cH if cH else sy
                walk(list(el), ox + (gX - cX * nsx) / EMU, oy + (gY - cY * nsy) / EMU, nsx, nsy)
            elif tag in ('sp', 'pic'):
                spPr = el.find(P + 'spPr')
                xf = spPr.find(A + 'xfrm') if spPr is not None else None
                if xf is None: continue
                off = xf.find(A + 'off'); ext = xf.find(A + 'ext')
                if off is None or ext is None: continue
                x = ox + int(off.get('x')) / EMU * sx
                y = oy + int(off.get('y')) / EMU * sy
                w = int(ext.get('cx')) / EMU * sx
                h = int(ext.get('cy')) / EMU * sy
                txt = ''.join(t.text or '' for t in el.iter(A + 't')).strip()
                res.append((x, y, w, h, tag, txt[:40]))
    walk(list(root.find(P + 'cSld').find(P + 'spTree')))
    return res

for i in (4, 5, 6, 7, 8, 15):
    bs = boxes(i)
    print('=== slide', i)
    for a in range(len(bs)):
        for b in range(a + 1, len(bs)):
            x1, y1, w1, h1, t1, s1 = bs[a]
            x2, y2, w2, h2, t2, s2 = bs[b]
            ix = min(x1 + w1, x2 + w2) - max(x1, x2)
            iy = min(y1 + h1, y2 + h2) - max(y1, y2)
            if ix > 0.05 and iy > 0.05 and ix * iy < min(w1 * h1, w2 * h2) * 0.85:
                print(f'   ov {ix:.2f}x{iy:.2f} | {t1!r}({x1:.1f},{y1:.1f},{w1:.1f}x{h1:.1f}) <-> {t2!r}({x2:.1f},{y2:.1f},{w2:.1f}x{h2:.1f})')
