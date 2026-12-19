# -*- coding: utf-8 -*-
import zipfile, sys, io, struct
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
p = r'C:\Users\csdnc\.pyapp\attachments\attach_mxsmuhai_c52a50_管理体系基层落地示范样板汇报v1.pptx'
z = zipfile.ZipFile(p)
for n in z.namelist():
    if n.startswith('ppt/media/') and not n.endswith('/'):
        b = z.read(n)
        size = len(b)
        dim = ''
        if b[:8] == b'\x89PNG\r\n\x1a\n':
            w, h = struct.unpack('>II', b[16:24]); dim = f'PNG {w}x{h}'
        elif b[:2] == b'\xff\xd8':
            i = 2
            while i < len(b) - 9:
                if b[i] != 0xFF: i += 1; continue
                m = b[i+1]
                if m in (0xC0, 0xC1, 0xC2):
                    h, w = struct.unpack('>HH', b[i+5:i+9]); dim = f'JPEG {w}x{h}'; break
                ln = struct.unpack('>H', b[i+2:i+4])[0]
                i += 2 + ln
        print(n, size, dim)
