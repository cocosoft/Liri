# -*- coding: utf-8 -*-
import zipfile, sys, io, re
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
p = r'C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx'
z = zipfile.ZipFile(p)
s = z.read('ppt/slides/slide4.xml').decode('utf-8')
i = s.find('fontScale')
print(s[max(0, i-600):i+200])
print('---- insets for small labels (slide 5/6/8/14)')
for n in (5, 6, 8, 14, 10, 11, 12):
    t = z.read(f'ppt/slides/slide{n}.xml').decode('utf-8')
    print(n, re.findall(r'<a:bodyPr[^>]*>', t)[:6])
