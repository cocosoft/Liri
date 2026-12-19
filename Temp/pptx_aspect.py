# -*- coding: utf-8 -*-
import zipfile, sys, io, re, struct
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
p = r'C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx'
z = zipfile.ZipFile(p)
A = '{http://schemas.openxmlformats.org/drawingml/2006/main}'
P = '{http://schemas.openxmlformats.org/presentationml/2006/main}'
R = '{http://schemas.openxmlformats.org/officeDocument/2006/relationships}'

def dims(name):
    b = z.read('ppt/media/' + name)
    if b[:8] == b'\x89PNG\r\n\x1a\n':
        w, h = struct.unpack('>II', b[16:24]); return w, h
    i = 2
    while i < len(b) - 9:
        if b[i] != 0xFF: i += 1; continue
        m = b[i+1]
        if m in (0xC0, 0xC1, 0xC2):
            h, w = struct.unpack('>HH', b[i+5:i+9]); return w, h
        ln = struct.unpack('>H', b[i+2:i+4])[0]; i += 2 + ln
    return 0, 0

for i in range(1, 16):
    rels = z.read(f'ppt/slides/_rels/slide{i}.xml.rels').decode('utf-8')
    rmap = dict(re.findall(r'Id="([^"]+)"[^>]*Target="\.\./media/([^"]+)"', rels))
    root = ET.fromstring(z.read(f'ppt/slides/slide{i}.xml')) if False else None

import xml.etree.ElementTree as ET
for i in range(1, 16):
    rels = z.read(f'ppt/slides/_rels/slide{i}.xml.rels').decode('utf-8')
    rmap = dict(re.findall(r'Id="([^"]+)"[^>]*Target="\.\./media/([^"]+)"', rels))
    root = ET.fromstring(z.read(f'ppt/slides/slide{i}.xml'))
    for pic in root.iter(P + 'pic'):
        blip = pic.find('.//' + A + 'blip')
        if blip is None: continue
        rid = blip.get(R + 'embed')
        if not rid: continue
        nm = rmap.get(rid)
        w0, h0 = dims(nm) if nm else (0, 0)
        xf = pic.find(P + 'spPr').find(A + 'xfrm')
        o, e = xf.find(A + 'off'), xf.find(A + 'ext')
        w = int(e.get('cx')) / 914400; h = int(e.get('cy')) / 914400
        if w < 0.5 or h < 0.5:
            continue
        sr = pic.find('.//' + A + 'srcRect')
        cl = int(sr.get('l', 0)) / 100000 if sr is not None else 0
        ct = int(sr.get('t', 0)) / 100000 if sr is not None else 0
        cr = int(sr.get('r', 0)) / 100000 if sr is not None else 0
        cb = int(sr.get('b', 0)) / 100000 if sr is not None else 0
        ew = w0 * (1 - cl - cr); eh = h0 * (1 - ct - cb)
        a0 = ew / eh if eh else 0
        a1 = w / h
        dist = abs(a1 - a0) / a0 * 100 if a0 else 0
        flag = ' <<<STREAK' if dist > 8 else ''
        print(f'slide {i} {nm} img {w0}x{h0} crop({cl:.2f},{ct:.2f},{cr:.2f},{cb:.2f}) eff={a0:.2f} placed {w:.2f}x{h:.2f} ar={a1:.2f} dist={dist:.0f}%{flag}')
