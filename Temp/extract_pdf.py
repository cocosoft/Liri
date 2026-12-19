import sys
from pypdf import PdfReader

def extract(path, out):
    r = PdfReader(path)
    lines = []
    for i, p in enumerate(r.pages, 1):
        lines.append(f"\n===== PAGE {i} =====\n")
        t = p.extract_text() or ""
        lines.append(t)
    with open(out, "w", encoding="utf-8") as f:
        f.write("".join(lines))
    print(out, len(r.pages))

if __name__ == "__main__":
    extract(sys.argv[1], sys.argv[2])
