# -*- coding: utf-8 -*-
import zipfile, sys, io, re
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
p = r'C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx'
z = zipfile.ZipFile(p)
for i in range(1, 16):
    s = z.read(f'ppt/slides/slide{i}.xml').decode('utf-8')
    print(i, 'transition:', '<p:transition' in s, '| timing:', '<p:timing' in s,
          '| fontScale:', re.findall(r'fontScale="(\d+)"', s),
          '| lnSpc:', len(re.findall(r'lnSpc', s)))
