# -*- coding: utf-8 -*-
import zipfile, sys, io, re
import xml.etree.ElementTree as ET
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
p = r'C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx'
z = zipfile.ZipFile(p)
A = '{http://schemas.openxmlformats.org/drawingml/2006/main}'
P = '{http://schemas.openxmlformats.org/presentationml/2006/main}'

for i in range(1, 16):
    root = ET.fromstring(z.read(f'ppt/slides/slide{i}.xml'))
    texts = []
    for sp in root.iter(P + 'sp'):
        tb = sp.find(P + 'txBody')
        if tb is None: continue
        t = ''.join(x.text or '' for x in tb.iter(A + 't')).strip()
        if t and ('管理体系落地' in t or '下一步工作计划' in t or '汇报完毕' in t):
            xf = sp.find(P + 'spPr').find(A + 'xfrm')
            o = xf.find(A + 'off') if xf is not None else None
            y = int(o.get('y'))/914400 if o is not None else -1
            texts.append((round(y,2), t[:40]))
    print(i, sorted(texts))
