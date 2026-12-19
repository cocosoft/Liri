# -*- coding: utf-8 -*-
import zipfile, sys, io, re
import xml.etree.ElementTree as ET
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
p = r'C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx'
z = zipfile.ZipFile(p)
A = '{http://schemas.openxmlformats.org/drawingml/2006/main}'
P = '{http://schemas.openxmlformats.org/presentationml/2006/main}'

# slide4 pic without embed
s = z.read('ppt/slides/slide4.xml').decode('utf-8')
i = s.find('Picture 19')
print('slide4 Picture19 ctx:', re.sub(r'\s+', ' ', s[i-200:i+900])[:1100])

print('--- slide 6 20pt text')
root = ET.fromstring(z.read('ppt/slides/slide6.xml'))
for sp in root.iter(P + 'sp'):
    tb = sp.find(P + 'txBody')
    if tb is None: continue
    for r in tb.iter(A + 'r'):
        rpr = r.find(A + 'rPr')
        if rpr is not None and rpr.get('sz') == '2000':
            t = r.find(A + 't')
            print('   ', t.text if t is not None else '')

print('--- slide 15 overlapping shape fill')
root = ET.fromstring(z.read('ppt/slides/slide15.xml'))
for sp in root.iter(P + 'sp'):
    xf = sp.find(P + 'spPr').find(A + 'xfrm')
    o, e = xf.find(A + 'off'), xf.find(A + 'ext')
    w = int(e.get('cx'))/914400
    if w > 5:
        spPr = sp.find(P + 'spPr')
        print('   geom', spPr.find(A + 'prstGeom').get('prst') if spPr.find(A + 'prstGeom') is not None else None,
              ET.tostring(spPr, encoding='unicode')[:400].replace('\n', ' '))

print('--- slide 7 【这里补个图】 shape')
s7 = z.read('ppt/slides/slide7.xml').decode('utf-8')
i = s7.find('这里补个图')
print(re.sub(r'\s+', ' ', s7[i-700:i+200])[:900])
