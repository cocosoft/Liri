# -*- coding: utf-8 -*-
import zipfile, sys, io, re
import xml.etree.ElementTree as ET
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
p = r'C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx'
z = zipfile.ZipFile(p)
A = '{http://schemas.openxmlformats.org/drawingml/2006/main}'
P = '{http://schemas.openxmlformats.org/presentationml/2006/main}'
for i in range(1, 16):
    rels = z.read(f'ppt/slides/_rels/slide{i}.xml.rels').decode('utf-8')
    rmap = dict(re.findall(r'Id="([^"]+)"[^>]*Target="\.\./media/([^"]+)"', rels))
    root = ET.fromstring(z.read(f'ppt/slides/slide{i}.xml'))
    for pic in root.iter(P + 'pic'):
        blip = pic.find('.//' + A + 'blip')
        if blip is None: continue
        rid = blip.get('{http://schemas.openxmlformats.org/officeDocument/2006/relationships}embed')
        xf = pic.find(P + 'spPr').find(A + 'xfrm')
        o = xf.find(A + 'off'); e = xf.find(A + 'ext')
        print(i, rmap.get(rid), round(int(o.get('x'))/914400,2), round(int(o.get('y'))/914400,2), round(int(e.get('cx'))/914400,2), round(int(e.get('cy'))/914400,2))
