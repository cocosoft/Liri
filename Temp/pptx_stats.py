# -*- coding: utf-8 -*-
import zipfile, re, sys, io, collections
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
p = r'C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx'
z = zipfile.ZipFile(p)
for i in range(1, 16):
    s = z.read(f'ppt/slides/slide{i}.xml').decode('utf-8')
    print(i, 'fld(sldNum)=', s.count('type="slidenum"'), s.count('slidenum'),
          'sz=', sorted(set(int(x)/100 for x in re.findall(r'sz="(\d+)"', s))),
          'placeholder-text=', len(re.findall(r'>\s*(贴成效图片|【这里补个图】)\s*<', s)))
