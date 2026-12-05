#!/usr/bin/env python3
"""Pack a BrickLink Studio .io file into the site's 3D-viewer format (.mpd.txt).

Used for Quantego-Two-1080 and Quantego-Two-Mini:

    python3 tools/pack_studio_model.py Quantego-Two-Mini/Quantego-Two-Mini_project.io \
        assets/models/quantego-two-mini.mpd.txt --lib ~/ldraw

Output layout, the same as the other models in assets/models: the LDConfig color
table, then the main model (without its FILE line), then one `0 FILE` block per
submodel and part, named parts/..., parts/s/... and p/... as three.js
packLDrawModel names them. LDrawLoader looks a part's subfiles up under those paths.

Studio's model2.ldr inside the .io has the submodels and its own copies of the parts:
  * it uses Studio color codes, which are mapped to LDraw codes with Studio's own
    table (StudioColorDefinition.txt, column "LDraw Color Code");
  * its copies of standard parts are high-res and uncertified (a stud has 144
    triangles instead of 48), which made the 1080-brick model crash mobile Safari,
    and it leaves out some primitives. So every part and primitive is taken from
    --lib, an LDraw library folder with parts/ and p/ (the official library from
    library.ldraw.org, or just the files these models need). Studio's own copy is
    used only for what the library doesn't have (flexible parts like
    "27965.dat copy 3", Studio-only parts).
Files that nothing references (Studio keeps the originals of flexible parts) are dropped.
"""
import argparse, csv, os, re, sys, zipfile

ap = argparse.ArgumentParser()
ap.add_argument('io'); ap.add_argument('out')
ap.add_argument('--lib', required=True, help='LDraw library folder with parts/ and p/')
ap.add_argument('--header', default='assets/models/quantego-two.mpd.txt', help='pack whose LDConfig header is reused')
ap.add_argument('--colors', default='/Applications/Studio 2.0/data/StudioColorDefinition.txt')
a = ap.parse_args()

LDCONFIG_LINES = 742  # LDConfig.ldr part at the top of the existing packs
header = open(a.header, encoding='utf-8').read().splitlines()[:LDCONFIG_LINES]
assert header[1].startswith('0 Name: LDConfig'), 'unexpected header in ' + a.header

def ref(t):  # referenced file of a type-1 line, normalized
    return ' '.join(t[14:]).lower().replace('\\', '/')

def is_ref(t):
    return len(t) >= 15 and t[0] == '1'

# Studio color code -> LDraw color code (first row wins: Studio 11 Black -> LDraw 0).
studio = {}
with open(a.colors, encoding='utf-8', errors='replace') as f:
    for r in list(csv.reader(f, delimiter='\t'))[1:]:
        if len(r) > 2 and r[0].strip() and r[2].strip():
            studio.setdefault(r[0].strip(), r[2].strip())

def from_studio(line):
    t = line.split()
    if t and t[0] in '12345' and len(t) > 2:
        if t[1] not in studio:
            sys.exit('unknown Studio color ' + t[1])
        t[1] = studio[t[1]]
        if is_ref(t):
            t = t[:14] + [ref(t)]
        return ' '.join(t)
    if line.startswith('0 FILE '):
        return '0 FILE ' + line[7:].strip().lower().replace('\\', '/')
    return line

def blocks(lines):  # {file name: body lines}, in order; the first block is the main model
    out, cur = {}, None
    for l in lines:
        if l.startswith('0 FILE '):
            cur = l[7:].strip().lower(); out[cur] = []
        elif l.startswith('0 NOFILE'):
            cur = None
        elif cur is not None:
            out[cur].append(l)
    return out

model = blocks(from_studio(l) for l in
               zipfile.ZipFile(a.io).read('model2.ldr').decode('utf-8-sig', 'replace').splitlines())
main = next(iter(model))

origin = {}  # library file -> 'parts' or 'p'

def load(name):
    for d in ('parts', 'p'):
        path = os.path.join(os.path.expanduser(a.lib), d, name)
        if name.endswith('.dat') and os.path.exists(path):
            origin[name] = d
            return [l.replace('\\', '/') for l in open(path, encoding='utf-8', errors='replace').read().splitlines()]
    if name in model:
        return model[name]
    sys.exit('missing ' + name)

# Walk references from the main model; keeps only files something uses.
files, todo = {}, [main]
while todo:
    n = todo.pop()
    if n in files:
        continue
    files[n] = load(n)
    todo += [ref(t) for l in files[n] for t in [l.split()] if is_ref(t)]

kind = {n: (l.split() + ['', ''])[2].lower() for n, body in files.items() for l in body[:12] if l.startswith('0 !LDRAW_ORG')}

def path(n):
    if not n.endswith('.dat'):
        return n  # submodel
    if n in origin:
        return origin[n] + '/' + n
    # Studio's own copies often lack the !LDRAW_ORG line; circle primitives are named like 1-8sphe.dat.
    if 'primitive' in kind.get(n, '') or n.startswith(('48/', '8/')) or re.match(r'\d+-\d+\w+\.dat$', n):
        return 'p/' + n
    return 'parts/' + n

def renamed(l):
    t = l.split()
    return ' '.join(t[:14] + [path(ref(t))]) if is_ref(t) else l

out = header + [renamed(l) for l in files[main]]
for n in sorted(files, key=lambda n: (n.endswith('.dat'), list(model).index(n) if n in model else 0, n)):
    if n != main:
        out += ['0 FILE ' + path(n)] + [renamed(l) for l in files[n]] + ['0 NOFILE']
with open(a.out, 'w', encoding='utf-8', newline='\n') as f:
    f.write('\n'.join(out) + '\n')
print(a.out, len(files), 'files,', len(out), 'lines')
