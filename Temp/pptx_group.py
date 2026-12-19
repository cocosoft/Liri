# -*- coding: utf-8 -*-
import zipfile, sys, io, re, os
import xml.etree.ElementTree as ET
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
p = r'C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx'
z = zipfile.ZipFile(p)
print('file size MB', round(os.path.getsize(p) / 1048576, 2))
A = '{http://schemas.openxmlformats.org/drawingml/2006/main}'
P = '{http://schemas.openxmlformats.org/presentationml/2006/main}'
root = ET.fromstring(z.read('ppt/slides/slide5.xml'))
for g in root.iter(P + 'grpSp'):
    xf = g.find(P + 'grpSpPr').find(A + 'xfrm')
    o, e = xf.find(A + 'off'), xf.find(A + 'ext')
    # union of children bbox in child coords
    xs = []
    for sp in g.iter(P + 'sp'):
        sf = sp.find(P + 'spPr').find(A + 'xfrm')
        if sf is None: continue
        oo, ee = sf.find(A + 'off'), sf.find(A + 'ext')
        xs.append((int(oo.get('x')), int(oo.get('y')), int(ee.get('cx')), int(ee.get('cy'))))
    txt = ' '.join(''.join(t.text or '' for t in sp.iter(A + 't')) for sp in g.iter(P + 'sp'))
    co, ce = xf.find(A + 'chOff'), xf.find(A + 'chExt')
    cX, cY, cW, cH = int(co.get('x')), int(co.get('y')), int(ce.get('cx')), int(ce.get('cy'))
    sx = int(e.get('cx')) / cW if cW else 1
    sy = int(e.get('cy')) / cH if cH else 1
    # map children extents
    minx = min((v[0] - cX) * sx + int(o.get('x')) for v in xs) / 914400
    miny = min((v[1] - cY) * sy + int(o.get('y')) for v in xs) / 914400
    maxx = max((v[0] - cX + v[2]) * sx + int(o.get('x')) for v in xs) / 914400
    maxy = max((v[1] - cY + v[3]) * sy + int(o.get('y')) for v in xs) / 914400
    print('group', repr(txt[:20]), 'bbox', round(minx,2), round(miny,2), round(maxx,2), round(maxy,2), 'scale', round(sx,2), round(sy,2))

# spacing patterns
txtall = []
for i in range(1, 16):
    s = z.read(f'ppt/slides/slide{i}.xml').decode('utf-8')
    txtall.append((i, ''.join(re.findall(r'<a:t>([^<]*)</a:t>', s))))
import unicodedata
for i, t in txtall:
    for m in re.finditer(r'[0-9]+\s*[个位条年家名]', t):
        pass
pat = re.compile(r'(\d+\s?[\u4e00-\u9fa5])')
allhits = []
for i, t in txtall:
    allhits += [(i, h) for h in pat.findall(t)]
print(allhits)
