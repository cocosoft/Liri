# -*- coding: utf-8 -*-
import zipfile, re, sys, io
import xml.etree.ElementTree as ET
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
p = r'C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx'
z = zipfile.ZipFile(p)
A = '{http://schemas.openxmlformats.org/drawingml/2006/main}'
P = '{http://schemas.openxmlformats.org/presentationml/2006/main}'

print('== notes ==')
for i in range(1, 16):
    n = f'ppt/notesSlides/notesSlide{i}.xml'
    root = ET.fromstring(z.read(n))
    t = ''.join(x.text or '' for x in root.iter(A + 't')).strip()
    print(i, repr(t[:500]))

print('== shapes per slide (text, font size, picture) ==')
for i in range(1, 16):
    n = f'ppt/slides/slide{i}.xml'
    root = ET.fromstring(z.read(n))
    pics = len(list(root.iter(P + 'pic')))
    shapes = list(root.iter(P + 'sp'))
    print(f'--- slide {i}: shapes={len(shapes)} pics={pics}')
    for sp in shapes:
        txt = ''.join(t.text or '' for t in sp.iter(A + 't')).strip().replace('\n', ' ')
        sizes = set()
        for r in sp.iter(A + 'rPr'):
            if r.get('sz'):
                sizes.add(int(r.get('sz')) / 100)
        if txt:
            print('  ', sorted(sizes), '|', txt[:160])
    # placeholders prompts
    for sp in shapes:
        ph = sp.find('.//' + P + 'ph')
        if ph is not None:
            txt = ''.join(t.text or '' for t in sp.iter(A + 't')).strip()
            if not txt:
                print('   [empty placeholder]', ph.get('type'), ph.get('idx'))

print('== slide rels (images per slide) ==')
for i in range(1, 16):
    try:
        rels = z.read(f'ppt/slides/_rels/slide{i}.xml.rels').decode('utf-8')
        imgs = re.findall(r'Target="\.\./media/([^"]+)"', rels)
        print(i, imgs)
    except KeyError:
        print(i, 'no rels')

print('== theme fonts ==')
th = z.read('ppt/theme/theme1.xml').decode('utf-8')
print(re.findall(r'<a:latin typeface="([^"]*)"[^>]*/>', th)[:6])
print(re.findall(r'<a:ea typeface="([^"]*)"[^>]*/>', th)[:6])
