# -*- coding: utf-8 -*-
import zipfile, sys, io
import xml.etree.ElementTree as ET
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
p = r'C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx'
z = zipfile.ZipFile(p)
A = '{http://schemas.openxmlformats.org/drawingml/2006/main}'
P = '{http://schemas.openxmlformats.org/presentationml/2006/main}'
R = '{http://schemas.openxmlformats.org/officeDocument/2006/relationships}'
for i in (4, 5, 7, 10):
    root = ET.fromstring(z.read(f'ppt/slides/slide{i}.xml'))
    print('=== slide', i)
    for pic in root.iter(P + 'pic'):
        blip = pic.find('.//' + A + 'blip')
        nv = pic.find(P + 'nvPicPr').find(P + 'cNvPr')
        print('  name=', nv.get('name'), 'descr=', (nv.get('descr') or '')[:80], 'embed=', blip.get(R + 'embed') if blip is not None else None)
        src = pic.find('.//' + A + 'srcRect')
        print('    srcRect=', src.attrib if src is not None else None)
        xf = pic.find(P + 'spPr').find(A + 'xfrm')
        o, e = xf.find(A + 'off'), xf.find(A + 'ext')
        print('    pos', round(int(o.get('x'))/914400,2), round(int(o.get('y'))/914400,2), round(int(e.get('cx'))/914400,2), round(int(e.get('cy'))/914400,2))
# check image dims mapping vs placement
