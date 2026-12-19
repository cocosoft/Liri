# -*- coding: utf-8 -*-
import zipfile, sys, io
import xml.etree.ElementTree as ET
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
p = r'C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx'
z = zipfile.ZipFile(p)
A = '{http://schemas.openxmlformats.org/drawingml/2006/main}'
P = '{http://schemas.openxmlformats.org/presentationml/2006/main}'

def runs(slide):
    root = ET.fromstring(z.read(f'ppt/slides/slide{slide}.xml'))
    print('=== slide', slide)
    for sp in root.iter(P + 'sp'):
        tb = sp.find(P + 'txBody')
        if tb is None: continue
        out = []
        for r in tb.iter(A + 'r'):
            t = r.find(A + 't')
            rpr = r.find(A + 'rPr')
            col = sz = b = None
            if rpr is not None:
                sz = rpr.get('sz')
                b = rpr.get('b')
                sf = rpr.find(A + 'solidFill')
                if sf is not None:
                    c = sf.find(A + 'srgbClr')
                    if c is not None: col = c.get('val')
                hl = rpr.find(A + 'highlight')
            if t is not None and t.text:
                out.append((t.text[:24], sz, b, col))
        if out:
            print('  ', out[:8])

for s in (3, 9, 13):
    runs(s)
