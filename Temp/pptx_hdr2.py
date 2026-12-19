# -*- coding: utf-8 -*-
import zipfile, sys, io, re
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
p = r'C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx'
z = zipfile.ZipFile(p)
for i in (10, 11, 12):
    s = z.read(f'ppt/slides/slide{i}.xml').decode('utf-8')
    for m in re.finditer('管理体系落地工作情况', s):
        print(i, 'occurrence at', m.start(), '| context:', re.sub(r'\s+', ' ', s[m.start()-120:m.start()+60])[-160:])
    print()
