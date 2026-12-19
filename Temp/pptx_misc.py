# -*- coding: utf-8 -*-
import zipfile, re, sys, io, collections
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
p = r'C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx'
z = zipfile.ZipFile(p)
for i in range(1, 16):
    s = z.read(f'ppt/slides/slide{i}.xml').decode('utf-8')
    fonts = collections.Counter(re.findall(r'<a:(?:latin|ea) typeface="([^"]+)"', s))
    print(i, dict(fonts))
print('---- page numbers?')
for i in range(1, 16):
    root = z.read(f'ppt/slides/slide{i}.xml').decode('utf-8')
    print(i, 'slidenum field:', 'slidenum' in root.lower(), '| bare numbers:', re.findall(r'<a:t>(\d{1,2})</a:t>', root))
print('---- slide5 group dump')
import xml.etree.ElementTree as ET
A = '{http://schemas.openxmlformats.org/drawingml/2006/main}'
P = '{http://schemas.openxmlformats.org/presentationml/2006/main}'
root = ET.fromstring(z.read('ppt/slides/slide5.xml'))
def d(el, depth=0):
    for c in el:
        tag = c.tag.split('}')[1]
        if tag == 'grpSp':
            xf = (c.find(P + 'grpSpPr') or c.find(P + 'grpSpPr'))
            print('  ' * depth + 'GROUP')
            d(c, depth + 1)
        elif tag == 'sp':
            txt = ''.join(t.text or '' for t in c.iter(A + 't')).strip()
            xf = c.find(P + 'spPr').find(A + 'xfrm') if c.find(P + 'spPr') is not None else None
            if xf is not None:
                o = xf.find(A + 'off'); e = xf.find(A + 'ext')
                print('  ' * depth + f'sp ({int(o.get("x"))/914400:.2f},{int(o.get("y"))/914400:.2f} {int(e.get("cx"))/914400:.2f}x{int(e.get("cy"))/914400:.2f}) {txt[:30]!r}')
d(root.find(P + 'cSld').find(P + 'spTree'))
