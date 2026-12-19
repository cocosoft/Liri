# -*- coding: utf-8 -*-
import zipfile, sys, io, re
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
p = r'C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx'
z = zipfile.ZipFile(p)
tot = 0
for i in range(1, 16):
    s = z.read(f'ppt/slides/slide{i}.xml').decode('utf-8')
    hits = re.findall(r'descr="([^"]*)"', s)
    big = [h for h in hits if 'Slide' in h or 'template-source' in h or 'return' in h]
    tot += len(big)
    print(i, 'descr total', len(hits), 'code-like', len(big), 'maxlen', max([len(h) for h in hits] or [0]))
print('total code-like descr', tot)
# check shape at bottom right on slide 4 fill
import xml.etree.ElementTree as ET
A = '{http://schemas.openxmlformats.org/drawingml/2006/main}'
P = '{http://schemas.openxmlformats.org/presentationml/2006/main}'
root = ET.fromstring(z.read('ppt/slides/slide4.xml'))
for sp in root.iter(P + 'sp'):
    xf = sp.find(P + 'spPr').find(A + 'xfrm')
    if xf is None: continue
    o = xf.find(A + 'off'); e = xf.find(A + 'ext')
    if o is None: continue
    x = int(o.get('x'))/914400; y = int(o.get('y'))/914400
    if x > 9.5 and y > 6.8:
        print('bottom-right shape XML:', ET.tostring(sp, encoding='unicode')[:700])
# slide 6 label shapes
root = ET.fromstring(z.read('ppt/slides/slide6.xml'))
for sp in root.iter(P + 'sp'):
    txt = ''.join(t.text or '' for t in sp.iter(A + 't')).strip()
    if txt in ('制度', '数字化系统', '流程'):
        print(txt, ET.tostring(sp.find(P + 'txBody'), encoding='unicode')[:500].replace('\n',' '))
