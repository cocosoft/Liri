# -*- coding: utf-8 -*-
import zipfile, sys, io
import xml.etree.ElementTree as ET
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
p = r'C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx'
z = zipfile.ZipFile(p)
A = '{http://schemas.openxmlformats.org/drawingml/2006/main}'
P = '{http://schemas.openxmlformats.org/presentationml/2006/main}'

def dump(i):
    root = ET.fromstring(z.read(f'ppt/slides/slide{i}.xml'))
    print(f'=== slide {i}')
    for sp in root.iter(P + 'sp'):
        off = sp.find('.//' + A + 'off'); ext = sp.find('.//' + A + 'ext')
        x = int(off.get('x'))/914400 if off is not None else -1
        y = int(off.get('y'))/914400 if off is not None else -1
        w = int(ext.get('cx'))/914400 if ext is not None else -1
        h = int(ext.get('cy'))/914400 if ext is not None else -1
        tb = sp.find(P + 'txBody')
        paras = []
        if tb is not None:
            for para in tb.findall(A + 'p'):
                t = ''.join(x.text or '' for x in para.iter(A + 't'))
                paras.append(t)
        if paras and any(paras):
            print(f'  [{x:.1f},{y:.1f} {w:.1f}x{h:.1f}] :: ' + ' || '.join(p[:60] for p in paras)[:200])

for i in (3, 4, 5, 7, 10, 11, 12):
    dump(i)
