# -*- coding: utf-8 -*-
import zipfile, re, sys, io
import xml.etree.ElementTree as ET
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
p = r'C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx'
z = zipfile.ZipFile(p)
pres = z.read('ppt/presentation.xml').decode('utf-8')
rels = z.read('ppt/_rels/presentation.xml.rels').decode('utf-8')
rmap = dict(re.findall(r'Id="([^"]+)"[^>]*Target="([^"]+)"', rels))
ids = re.findall(r'<p:sldId id="(\d+)" r:id="(rId\d+)"/>', pres)
print('order:', [(i, rmap.get(r)) for i, r in ids])

# check notes -> slide mapping
for i in range(1, 16):
    try:
        r = z.read(f'ppt/slides/_rels/slide{i}.xml.rels').decode('utf-8')
        print(i, 'notes' , re.findall(r'notesSlide\d+\.xml', r))
    except Exception as e:
        print(i, e)

# title sizes & slide dims
print(re.findall(r'<p:sldSz[^>]*/>', pres))

# check overflow approximate: shapes positions
A = '{http://schemas.openxmlformats.org/drawingml/2006/main}'
P = '{http://schemas.openxmlformats.org/presentationml/2006/main}'
for i in [4,5,6,7,10,11,12,14]:
    root = ET.fromstring(z.read(f'ppt/slides/slide{i}.xml'))
    W, H = 12192000, 6858000
    bad = []
    for sp in root.iter(P + 'sp'):
        off = sp.find('.//' + A + 'off'); ext = sp.find('.//' + A + 'ext')
        if off is None or ext is None: continue
        x, y = int(off.get('x')), int(off.get('y'))
        w, h = int(ext.get('cx')), int(ext.get('cy'))
        txt = ''.join(t.text or '' for t in sp.iter(A + 't')).strip()
        if x < 0 or y < 0 or x + w > W + 50000 or y + h > H + 50000:
            if txt: bad.append((txt[:30], round(x/914400,1), round(y/914400,1), round((x+w)/914400,1), round((y+h)/914400,1)))
    if bad: print('slide', i, 'out-of-bounds:', bad)
