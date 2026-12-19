# -*- coding: utf-8 -*-
import zipfile, sys, io, re
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
p = r'C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx'
z = zipfile.ZipFile(p)
for i in (1, 5, 10, 14):
    s = z.read(f'ppt/slides/slide{i}.xml').decode('utf-8')
    m = re.search(r'<p:pic>(?:(?!</p:pic>).)*?</p:pic>', s, re.S)
    print('slide', i, 'first pic:', re.sub(r'\s+', ' ', m.group(0))[:520] if m else None)
    print()
print('descr total bytes:', sum(len(x) for i in range(1,16) for x in re.findall(r'descr="([^"]*)"', z.read(f'ppt/slides/slide{i}.xml').decode('utf-8'))))
import os
print('file:', os.path.getsize(p))
# slide 6 labels vs notes
print('slide6 labels:', re.findall(r'<a:t>([^<]{1,6})</a:t>', z.read('ppt/slides/slide6.xml').decode('utf-8')))
print('slide6 notes mentions 三书:', '三书' in z.read('ppt/notesSlides/notesSlide6.xml').decode('utf-8'))
print('slide14 三书:', '三书' in z.read('ppt/slides/slide14.xml').decode('utf-8'))
print('any slide define 三书:', [i for i in range(1,16) if '三书' in z.read(f'ppt/slides/slide{i}.xml').decode('utf-8')])
