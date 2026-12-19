# -*- coding: utf-8 -*-
import zipfile, re, sys, io
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
p = r'C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx'
z = zipfile.ZipFile(p)
for i in (3, 9, 13):
    s = z.read(f'ppt/slides/slide{i}.xml').decode('utf-8')
    print('=== slide', i)
    # find text runs with color
    for m in re.finditer(r'<a:t>([^<]+)</a:t>', s):
        seg = s[max(0, m.start()-600):m.start()]
        cols = re.findall(r'srgbClr val="([0-9A-Fa-f]{6})"', seg)
        print('  ', m.group(1)[:30], cols[-2:])
print('=== placeholders text extracted')
for i in range(1, 16):
    s = z.read(f'ppt/slides/slide{i}.xml').decode('utf-8')
    hits = re.findall(r'(贴成效图片|这里补个图|待补|TODO|待定|XX|xx)', s)
    if hits:
        print(i, len(hits), hits[:10])
