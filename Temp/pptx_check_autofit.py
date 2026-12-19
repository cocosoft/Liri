# -*- coding: utf-8 -*-
import zipfile, sys, io
import xml.etree.ElementTree as ET
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
p = r'C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx'
z = zipfile.ZipFile(p)
A = '{http://schemas.openxmlformats.org/drawingml/2006/main}'
P = '{http://schemas.openxmlformats.org/presentationml/2006/main}'
EMU = 914400
for i in (4, 5, 6, 7, 8, 10, 11, 12, 14):
    root = ET.fromstring(z.read(f'ppt/slides/slide{i}.xml'))
    out = []
    for sp in root.iter(P + 'sp'):
        tb = sp.find(P + 'txBody')
        if tb is None: continue
        bp = tb.find(A + 'bodyPr')
        af = ','.join(c.tag.split('}')[1] for c in bp) if bp is not None else ''
        txt = ''.join(t.text or '' for t in tb.iter(A + 't')).strip()
        if not txt: continue
        xf = sp.find(P + 'spPr').find(A + 'xfrm')
        if xf is None: continue
        o, e = xf.find(A + 'off'), xf.find(A + 'ext')
        w = int(e.get('cx')) / EMU; h = int(e.get('cy')) / EMU
        sz = max([int(r.get('sz')) / 100 for r in tb.iter(A + 'rPr') if r.get('sz')] or [12])
        out.append((round(h, 2), sz, af or 'NONE', txt[:34]))
    print('slide', i, sorted(set(x[2] for x in out)))
