# -*- coding: utf-8 -*-
import zipfile, sys, io, re
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
p = r'C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx'
z = zipfile.ZipFile(p)
alltext = ''
for i in range(1, 16):
    s = z.read(f'ppt/slides/slide{i}.xml').decode('utf-8')
    alltext += ''.join(re.findall(r'<a:t>([^<]*)</a:t>', s))
    # notes excluded
for term in ['两个清单', '三书', '六步法', 'M-(13+2)S', 'M-（13+4）S', '基金会', '岭南', '溢出效应', '47', '9名', '17个', '一名董事']:
    print(term, alltext.count(term))
print('---notes')
notes = ''
for i in range(1, 16):
    notes += ''.join(re.findall(r'<a:t>([^<]*)</a:t>', z.read(f'ppt/notesSlides/notesSlide{i}.xml').decode('utf-8')))
for term in ['两个清单', '三书', '47人', '9名', '17个', '岭南', '六步法']:
    print('notes', term, notes.count(term))
print('slide count', len(alltext), 'chars')
