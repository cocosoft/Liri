# -*- coding: utf-8 -*-
import zipfile, sys, io, re
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
p = r'C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx'
z = zipfile.ZipFile(p)
texts = {}
for i in range(1, 16):
    s = z.read(f'ppt/slides/slide{i}.xml').decode('utf-8')
    texts[i] = ''.join(re.findall(r'<a:t>([^<]*)</a:t>', s))
for kw in ['基金会', '溢出', '六步法', '三书', '两个清单', '六类', '六大载体']:
    print(kw, [i for i in range(1, 16) if kw in texts[i]])
print('--- p.5 page number: is 5 in slide5 text?', '5' in texts[5], texts[5][:60])
# check whether there are any visible ASCII digits '5' alone positioned like page number
import xml.etree.ElementTree as ET
A = '{http://schemas.openxmlformats.org/drawingml/2006/main}'
P = '{http://schemas.openxmlformats.org/presentationml/2006/main}'
root = ET.fromstring(z.read('ppt/slides/slide5.xml'))
for sp in root.iter(P + 'sp'):
    t = ''.join(x.text or '' for x in sp.iter(A + 't')).strip()
    if t == '5':
        xf = sp.find(P + 'spPr').find(A + 'xfrm')
        o = xf.find(A + 'off'); e = xf.find(A + 'ext')
        print('bare 5 at', int(o.get('x'))/914400, int(o.get('y'))/914400, int(e.get('cx'))/914400, int(e.get('cy'))/914400)
# 硕/页 numbers per slide
print('slide count 15; title slide has date 2026年12月')
# check if footer/date fields exist
for i in (4, 10):
    s = z.read(f'ppt/slides/slide{i}.xml').decode('utf-8')
    print(i, 'has fld:', '<a:fld' in s, 'num field:', 'type="slidenum"' in s)
