# -*- coding: utf-8 -*-
import zipfile, sys, io
import xml.etree.ElementTree as ET
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
p = r'C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx'
z = zipfile.ZipFile(p)
A = '{http://schemas.openxmlformats.org/drawingml/2006/main}'
P = '{http://schemas.openxmlformats.org/presentationml/2006/main}'

print('== bottom-right empty boxes ==')
for i in range(1, 16):
    root = ET.fromstring(z.read(f'ppt/slides/slide{i}.xml'))
    for sp in root.iter(P + 'sp'):
        xf = sp.find(P + 'spPr').find(A + 'xfrm')
        if xf is None: continue
        o, e = xf.find(A + 'off'), xf.find(A + 'ext')
        if o is None or e is None: continue
        x = int(o.get('x'))/914400; y = int(o.get('y'))/914400
        w = int(e.get('cx'))/914400; h = int(e.get('cy'))/914400
        txt = ''.join(t.text or '' for t in sp.iter(A + 't')).strip()
        if not txt and x > 9.5 and y > 6.8 and w > 1.0:
            print('  slide', i, round(x,2), round(y,2), round(w,2), round(h,2))

print('== slide4 落地路径 p5 width estimate ==')
root = ET.fromstring(z.read('ppt/slides/slide4.xml'))
for sp in root.iter(P + 'sp'):
    tb = sp.find(P + 'txBody')
    if tb is None: continue
    txt = ''.join(t.text or '' for t in tb.iter(A + 't')).strip()
    if txt.startswith('底座'):
        for para in tb.findall(A + 'p'):
            t = ''.join(x.text or '' for x in para.iter(A + 't'))
            if not t: continue
            units = sum(1.0 if ord(c) > 0x2E80 else 0.55 for c in t)
            sz = 12
            for r in para.iter(A + 'rPr'):
                if r.get('sz'): sz = int(r.get('sz'))/100
            print(f'  len_units={units:.1f} est_width_in={units*sz/72:.2f} :: {t[:50]}')
        bp = tb.find(A + 'bodyPr')
        print('  bodyPr attrs', bp.attrib, [c.tag.split("}")[1] for c in bp])
        for para in tb.findall(A + 'p')[:1]:
            print('  lnSpc', ET.tostring(para.find(A + 'pPr'), encoding='unicode')[:200] if para.find(A + 'pPr') is not None else None)
