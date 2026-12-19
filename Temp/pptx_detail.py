# -*- coding: utf-8 -*-
import zipfile, sys, io
import xml.etree.ElementTree as ET
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
p = r'C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx'
z = zipfile.ZipFile(p)
A = '{http://schemas.openxmlformats.org/drawingml/2006/main}'
P = '{http://schemas.openxmlformats.org/presentationml/2006/main}'
EMU = 914400
for i in (4, 15, 8):
    root = ET.fromstring(z.read(f'ppt/slides/slide{i}.xml'))
    print('=== slide', i)
    def walk(shapes, ox=0.0, oy=0.0, sx=1.0, sy=1.0):
        for el in shapes:
            tag = el.tag.split('}')[1]
            if tag == 'grpSp':
                xf = el.find(P + 'grpSpPr').find(A + 'xfrm')
                o, e = xf.find(A + 'off'), xf.find(A + 'ext')
                co, ce = xf.find(A + 'chOff'), xf.find(A + 'chExt')
                gX, gY, gW, gH = int(o.get('x')), int(o.get('y')), int(e.get('cx')), int(e.get('cy'))
                cX, cY, cW, cH = int(co.get('x')), int(co.get('y')), int(ce.get('cx')), int(ce.get('cy'))
                nsx = sx * gW / cW if cW else sx; nsy = sy * gH / cH if cH else sy
                walk(list(el), ox + (gX - cX * nsx) / EMU, oy + (gY - cY * nsy) / EMU, nsx, nsy)
            elif tag == 'sp':
                spPr = el.find(P + 'spPr'); xf = spPr.find(A + 'xfrm')
                if xf is None: continue
                o, e = xf.find(A + 'off'), xf.find(A + 'ext')
                if o is None or e is None: continue
                x = ox + int(o.get('x')) / EMU * sx; y = oy + int(o.get('y')) / EMU * sy
                w = int(e.get('cx')) / EMU * sx; h = int(e.get('cy')) / EMU * sy
                txt = ''.join(t.text or '' for t in el.iter(A + 't')).strip()
                paras = len(list(el.iter(A + 'p')))
                szs = sorted(set(int(r.get('sz')) / 100 for r in el.iter(A + 'rPr') if r.get('sz')))
                print(f'  [{x:.2f},{y:.2f} {w:.2f}x{h:.2f}] paras={paras} sz={szs} txt={txt[:60]!r}')
    walk(list(root.find(P + 'cSld').find(P + 'spTree')))
