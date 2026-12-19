# -*- coding: utf-8 -*-
import zipfile, sys, io
import xml.etree.ElementTree as ET
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
p = r'C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx'
z = zipfile.ZipFile(p)
A = '{http://schemas.openxmlformats.org/drawingml/2006/main}'
P = '{http://schemas.openxmlformats.org/presentationml/2006/main}'
for i in (7, 11, 12):
    root = ET.fromstring(z.read(f'ppt/slides/slide{i}.xml'))
    print('=== slide', i)
    for sp in root.iter(P + 'sp'):
        xf = sp.find(P + 'spPr').find(A + 'xfrm')
        if xf is None: continue
        o, e = xf.find(A + 'off'), xf.find(A + 'ext')
        if o is None or e is None: continue
        x = int(o.get('x'))/914400; y = int(o.get('y'))/914400
        w = int(e.get('cx'))/914400; h = int(e.get('cy'))/914400
        txt = ''.join(t.text or '' for t in sp.iter(A + 't')).strip()
        fill = sp.find(P + 'spPr').find(A + 'solidFill') is not None
        print(f'  [{x:.2f},{y:.2f} {w:.2f}x{h:.2f}] fill={fill} {txt[:36]!r}')
    for pic in root.iter(P + 'pic'):
        xf = pic.find(P + 'spPr').find(A + 'xfrm')
        o, e = xf.find(A + 'off'), xf.find(A + 'ext')
        print(f'  PIC [{int(o.get("x"))/914400:.2f},{int(o.get("y"))/914400:.2f} {int(e.get("cx"))/914400:.2f}x{int(e.get("cy"))/914400:.2f}]')
