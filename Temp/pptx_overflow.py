# -*- coding: utf-8 -*-
import zipfile, sys, io, math
import xml.etree.ElementTree as ET
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
p = r'C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx'
z = zipfile.ZipFile(p)
A = '{http://schemas.openxmlformats.org/drawingml/2006/main}'
P = '{http://schemas.openxmlformats.org/presentationml/2006/main}'
EMU = 914400

def cjk_w(s):
    w = 0
    for ch in s:
        w += 1.0 if ord(ch) > 0x2E80 else 0.55
    return w

def walk(shapes, ox=0.0, oy=0.0, sx=1.0, sy=1.0, out=None):
    for el in shapes:
        tag = el.tag.split('}')[1]
        if tag == 'grpSp':
            gx = el.find(P + 'grpSpPr')
            xf = gx.find(A + 'xfrm') if gx is not None else None
            if xf is None: continue
            off = xf.find(A + 'off'); ext = xf.find(A + 'ext')
            cho = xf.find(A + 'chOff'); che = xf.find(A + 'chExt')
            gX, gY = int(off.get('x')), int(off.get('y'))
            gW, gH = int(ext.get('cx')), int(ext.get('cy'))
            cX, cY = int(cho.get('x')), int(cho.get('y'))
            cW, cH = int(che.get('cx')), int(che.get('cy'))
            nsx = sx * gW / cW if cW else sx
            nsy = sy * gH / cH if cH else sy
            walk(list(el), ox + (gX - cX * nsx) / EMU, oy + (gY - cY * nsy) / EMU, nsx, nsy, out)
        elif tag == 'sp':
            spPr = el.find(P + 'spPr')
            xf = spPr.find(A + 'xfrm') if spPr is not None else None
            if xf is None: continue
            off = xf.find(A + 'off'); ext = xf.find(A + 'ext')
            if off is None or ext is None: continue
            x = ox + int(off.get('x')) / EMU * sx
            y = oy + int(off.get('y')) / EMU * sy
            w = int(ext.get('cx')) / EMU * sx
            h = int(ext.get('cy')) / EMU * sy
            tb = el.find(P + 'txBody')
            if tb is None: continue
            bodyPr = tb.find(A + 'bodyPr')
            anchor = bodyPr.get('anchor', 't') if bodyPr is not None else 't'
            lins = int(bodyPr.get('lIns', 91440)) / EMU if bodyPr is not None else 0.1
            rins = int(bodyPr.get('rIns', 91440)) / EMU if bodyPr is not None else 0.1
            tins = int(bodyPr.get('tIns', 45720)) / EMU if bodyPr is not None else 0.05
            bins = int(bodyPr.get('bIns', 45720)) / EMU if bodyPr is not None else 0.05
            autofit = None
            if bodyPr is not None:
                for c in bodyPr:
                    autofit = c.tag.split('}')[1]; break
            tot = 0.0
            text = []
            for para in tb.findall(A + 'p'):
                runs = para.findall(A + 'r')
                ptxt = ''
                sz = 12.0
                for r in runs:
                    t = r.find(A + 't')
                    rpr = r.find(A + 'rPr')
                    if t is not None: ptxt += t.text or ''
                    if rpr is not None and rpr.get('sz'): sz = int(rpr.get('sz')) / 100
                if not runs:
                    ppr = para.find(A + 'pPr')
                    if ppr is not None:
                        dr = ppr.find(A + 'defRPr')
                        if dr is not None and dr.get('sz'): sz = int(dr.get('sz')) / 100
                if ptxt:
                    text.append(ptxt)
                    avail = max(w - lins - rins, 0.1)
                    per = sz * 1.0 / 72.0  # approx inch per CJK char
                    lines = max(1, math.ceil(cjk_w(ptxt) * per / avail))
                    tot += lines * sz * 1.45 / 72.0
            if text:
                need = tot + tins + bins
                out.append((x, y, w, h, need, anchor, autofit, ' / '.join(text)[:50]))

for i in range(1, 16):
    root = ET.fromstring(z.read(f'ppt/slides/slide{i}.xml'))
    tree = root.find(P + 'cSld').find(P + 'spTree')
    out = []
    walk(list(tree), out=out)
    flags = [(round(x,1), round(y,1), round(w,1), round(h,2), round(need,2), anchor, autofit, txt)
             for (x, y, w, h, need, anchor, autofit, txt) in out if need > h * 1.02 + 0.08]
    if flags:
        print(f'--- slide {i} possible overflow ({len(flags)}/{len(out)})')
        for f in flags:
            print('   ', f)
