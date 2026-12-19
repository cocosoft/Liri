# -*- coding: utf-8 -*-
import zipfile, sys, io
import xml.etree.ElementTree as ET
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
p = r'C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx'
z = zipfile.ZipFile(p)
A = '{http://schemas.openxmlformats.org/drawingml/2006/main}'
P = '{http://schemas.openxmlformats.org/presentationml/2006/main}'
for i in (4,):
    root = ET.fromstring(z.read(f'ppt/slides/slide{i}.xml'))
    for sp in root.iter(P + 'sp'):
        tb = sp.find(P + 'txBody')
        if tb is None: continue
        paras = []
        for para in tb.findall(A + 'p'):
            t = ''.join(x.text or '' for x in para.iter(A + 't'))
            if t: paras.append(t)
        if len(paras) >= 3:
            print(i, len(paras))
            for x in paras:
                print('   |', repr(x))
