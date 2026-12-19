# -*- coding: utf-8 -*-
import zipfile, sys, io
import xml.etree.ElementTree as ET
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
p = r'C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx'
z = zipfile.ZipFile(p)
A = '{http://schemas.openxmlformats.org/drawingml/2006/main}'
P = '{http://schemas.openxmlformats.org/presentationml/2006/main}'
for i in (11, 12, 10, 4):
    root = ET.fromstring(z.read(f'ppt/slides/slide{i}.xml'))
    print('=== slide', i)
    for sp in root.iter(P + 'sp'):
        tb = sp.find(P + 'txBody')
        if tb is None: continue
        txt = ''.join(t.text or '' for t in tb.iter(A + 't')).strip()
        if not txt: continue
        bp = tb.find(A + 'bodyPr')
        attrs = dict(bp.attrib) if bp is not None else {}
        af = [c.tag.split('}')[1] for c in bp] if bp is not None else []
        xf = sp.find(P + 'spPr').find(A + 'xfrm')
        if xf is None: continue
        e = xf.find(A + 'ext'); o = xf.find(A + 'off')
        h = int(e.get('cy'))/914400; w = int(e.get('cx'))/914400
        sz = max([int(r.get('sz'))/100 for r in tb.iter(A + 'rPr') if r.get('sz')] or [0])
        if sz >= 11 and len(txt) > 12:
            print(f'  w={w:.2f} h={h:.2f} sz={sz} wrap={attrs.get("wrap")} af={af} anchor={attrs.get("anchor")} :: {txt[:46]}')
