# Has KiCad itself read what this program writes for it (File > Export for KiCad), and compares
# what KiCad finds with what this program has. Needs KiCad installed: its command line tool,
# kicad-cli, does the reading. Nothing here is used by the program or by its tests.
#
#   KICAD_OUT=<folder> npx vitest run src/kicad/write.test.ts -t "for KiCad to open"
#   python checks/kicad_export.py <folder> [path to kicad-cli]
#
# The first line writes every design of the test file into the folder as a KiCad project, with
# the nets this program has beside it (nets.json). This script then, for every design:
#   - has KiCad write its own netlist of the schematic, and compares which pins it joins and
#     what it calls every net (the board is written with the names KiCad is expected to give);
#   - runs KiCad's electrical check, which also shows whether every sheet and symbol loads;
#   - has KiCad draw the sheets (svg/), to be looked at;
#   - runs KiCad's board check with "board against schematic", which shows whether the board
#     finds its parts in the schematic;
#   - has KiCad plot the copper of both sides and the drill file, and looks for the copper of
#     every pad, by the part and the number KiCad says it is, and for its hole, where this
#     program has them (parts on the back, turned pads and holes off the middle of their pads
#     included).
# It ends with 1 when KiCad joins other pins than this program, calls a net otherwise than
# expected, has a pad's copper or hole somewhere else, or cannot read a file.
import glob, json, os, re, subprocess, sys


def find_cli(given):
    if given:
        return given
    places = [r'C:\Program Files\KiCad\*\bin\kicad-cli.exe', os.path.expandvars(r'%LOCALAPPDATA%\Programs\KiCad\*\bin\kicad-cli.exe'),
              '/usr/bin/kicad-cli', '/Applications/KiCad/KiCad.app/Contents/MacOS/kicad-cli']
    for p in places:
        found = sorted(glob.glob(p))
        if found:
            return found[-1]
    return 'kicad-cli'


def read_sx(text):
    """The nested lists of a KiCad file: lists of strings and lists."""
    i, n, stack, root = 0, len(text), [], None
    while i < n:
        c = text[i]
        if c in ' \t\r\n':
            i += 1
        elif c == '(':
            new = []
            if stack:
                stack[-1].append(new)
            else:
                root = new
            stack.append(new)
            i += 1
        elif c == ')':
            stack.pop()
            i += 1
        elif c == '"':
            i += 1
            out = []
            while text[i] != '"':
                if text[i] == '\\':
                    i += 1
                    out.append({'n': '\n', 't': '\t', 'r': '\r'}.get(text[i], text[i]))
                else:
                    out.append(text[i])
                i += 1
            i += 1
            stack[-1].append(''.join(out))
        else:
            j = i
            while j < n and text[j] not in ' \t\r\n()':
                j += 1
            stack[-1].append(text[i:j])
            i = j
    return root


def kids(node, name):
    return [c for c in node[1:] if isinstance(c, list) and c and c[0] == name]


def kid(node, name):
    found = kids(node, name)
    return found[0] if found else None


def run(cli, *args):
    r = subprocess.run([cli, *args], capture_output=True, text=True, errors='replace')
    return r.returncode, (r.stdout + r.stderr).strip()


def flashes_of(path):
    """
    Where a Gerber file puts down a whole shape at once (every pad and via), in mm with Y down as
    on the board, and whose pad KiCad says it is ("R1.2"; None for a via).
    """
    text = open(path, encoding='utf-8', errors='replace').read()
    scale = 10 ** int(re.search(r'%FSLAX\d(\d)Y', text).group(1))
    inch = 25.4 if '%MOIN*%' in text else 1
    out, x, y, pad = [], 0.0, 0.0, None
    for line in text.splitlines():
        line = line.strip()
        # KiCad says before each pad which pin of which part it is: %TO.P,R1,2*% or %TO.P,U1,3,OUT*%.
        m = re.fullmatch(r'%TO\.P,([^,*]*),([^,*]*)(?:,[^*]*)?\*%', line)
        if m:
            pad = f'{m.group(1)}.{m.group(2)}'
            continue
        if line.startswith('%TD'):
            pad = None
            continue
        m = re.fullmatch(r'(?:G0[123])?(?:X(-?\d+))?(?:Y(-?\d+))?(?:I-?\d+)?(?:J-?\d+)?D0([123])\*', line)
        if not m:
            continue
        if m.group(1) is not None:
            x = int(m.group(1)) / scale * inch
        if m.group(2) is not None:
            y = int(m.group(2)) / scale * inch
        if m.group(3) == '3':
            out.append((x, -y, pad))
    return out


def holes_of(path):
    """The middle of every hole and slot of a drill file written in mm, Y down as on the board."""
    out = []
    for line in open(path, encoding='utf-8', errors='replace').read().splitlines():
        m = re.fullmatch(r'X(-?[\d.]+)Y(-?[\d.]+)(?:G85X(-?[\d.]+)Y(-?[\d.]+))?', line.strip())
        if m:
            x, y = float(m.group(1)), float(m.group(2))
            if m.group(3) is not None:
                x, y = (x + float(m.group(3))) / 2, (y + float(m.group(4))) / 2
            out.append((x, -y))
    return out


def near(points, x, y, pad=None, tol=0.002):
    """Whether one of the points is here; with `pad`, whether it is this pad's."""
    return any(abs(p[0] - x) <= tol and abs(p[1] - y) <= tol and (pad is None or p[2] == pad) for p in points)


def check(cli, folder):
    info = json.load(open(os.path.join(folder, 'nets.json'), encoding='utf-8'))
    base, bad, said = info['base'], [], []
    sch = os.path.join(folder, base + '.kicad_sch')

    # 1. KiCad's own netlist.
    net_file = os.path.join(folder, 'kicad.net')
    code, out = run(cli, 'sch', 'export', 'netlist', '--format', 'kicadsexpr', '--output', net_file, sch)
    if code or not os.path.exists(net_file):
        return [f'KiCad could not read the schematic: {out[:400]}'], said
    root = read_sx(open(net_file, encoding='utf-8').read())
    theirs = {}
    for net in kids(kid(root, 'nets'), 'net'):
        pins = sorted({f"{kid(nd, 'ref')[1]}.{kid(nd, 'pin')[1]}" for nd in kids(net, 'node')})
        if pins:
            theirs[' '.join(pins)] = kid(net, 'name')[1]
    ours = {' '.join(n['pins']): n for n in info['nets']}
    for pins in sorted(set(ours) - set(theirs)):
        bad.append(f"KiCad does not join these as one net: {pins} ({ours[pins]['name']})")
    for pins in sorted(set(theirs) - set(ours)):
        bad.append(f'KiCad joins these as one net, this program does not: {pins} ({theirs[pins]})')
    # What KiCad calls each net, against what this program expects it to (src/kicad/netNames.ts):
    # the board is written with the expected names, so a wrong guess shows as a difference there.
    renamed = 0
    for pins, n in ours.items():
        if pins in theirs and theirs[pins] != n['kicad']:
            renamed += 1
            bad.append(f"KiCad calls a net {theirs[pins]}, expected {n['kicad']} ({pins[:60]})")
    parts = len(kids(kid(root, 'components'), 'comp'))
    said.insert(0, f'{len(theirs)} nets and {parts} parts in KiCad, {len(ours)} nets here; {renamed} named otherwise than expected')

    # 2. KiCad's electrical check: every sheet and symbol has to load for it to run.
    erc_file = os.path.join(folder, 'erc.json')
    code, out = run(cli, 'sch', 'erc', '--format', 'json', '--severity-all', '--output', erc_file, sch)
    if not os.path.exists(erc_file):
        bad.append(f'KiCad could not check the schematic: {out[:400]}')
    else:
        erc = json.load(open(erc_file, encoding='utf-8'))
        kinds = {}
        for sheet in erc.get('sheets', []):
            for v in sheet.get('violations', []):
                k = f"{v.get('severity')}: {v.get('type')}"
                kinds[k] = kinds.get(k, 0) + 1
        said.append('electrical check: ' + (', '.join(f'{k} x{c}' for k, c in sorted(kinds.items())) or 'nothing found') + f" ({len(erc.get('sheets', []))} sheets)")

    # 3. The sheets as KiCad draws them.
    svg = os.path.join(folder, 'svg')
    os.makedirs(svg, exist_ok=True)
    code, out = run(cli, 'sch', 'export', 'svg', '--output', svg, sch)
    said.append(f"drawn: {len(glob.glob(os.path.join(svg, '*.svg')))} sheet(s) in {svg}" if not code else f'could not draw: {out[:200]}')

    # 4. The board, and whether it finds its parts in the schematic.
    pcb = os.path.join(folder, base + '.kicad_pcb')
    if os.path.exists(pcb):
        drc_file = os.path.join(folder, 'drc.json')
        code, out = run(cli, 'pcb', 'drc', '--format', 'json', '--severity-all', '--schematic-parity', '--output', drc_file, pcb)
        if not os.path.exists(drc_file):
            bad.append(f'KiCad could not check the board: {out[:400]}')
        else:
            drc = json.load(open(drc_file, encoding='utf-8'))
            for key, label in (('violations', 'board check'), ('unconnected_items', 'not connected'), ('schematic_parity', 'board against schematic')):
                kinds = {}
                for v in drc.get(key, []):
                    k = f"{v.get('severity')}: {v.get('type')}"
                    kinds[k] = kinds.get(k, 0) + 1
                said.append(f'{label}: ' + (', '.join(f'{k} x{c}' for k, c in sorted(kinds.items())) or 'nothing found'))

        # 5. The copper and the holes as KiCad plots them, against where this program has every pad.
        plot = os.path.join(folder, 'plot')
        os.makedirs(plot, exist_ok=True)
        for old in glob.glob(os.path.join(plot, '*')):
            os.remove(old)
        run(cli, 'pcb', 'export', 'gerbers', '--layers', 'F.Cu,B.Cu', '--output', plot + os.sep, pcb)
        run(cli, 'pcb', 'export', 'drill', '--format', 'excellon', '--excellon-units', 'mm', '--excellon-oval-format', 'alternate', '--drill-origin', 'absolute', '--output', plot + os.sep, pcb)
        copper = {layer: [pt for f in glob.glob(os.path.join(plot, f"*-{layer.replace('.', '_')}.g*")) for pt in flashes_of(f)] for layer in ('F.Cu', 'B.Cu')}
        holes = [pt for f in glob.glob(os.path.join(plot, '*.drl')) for pt in holes_of(f)]
        if not copper['F.Cu'] and not copper['B.Cu'] and not holes:
            bad.append('KiCad could not plot the board')
        else:
            pads, drilled, off = 0, 0, 0
            for pad in info.get('pads', []):
                for layer in pad['copper']:
                    pads += 1
                    # The pad of this number of this part, not just any copper: a part lying the wrong way round
                    # can have copper in all the same places.
                    if not near(copper[layer], pad['x'], pad['y'], None if pad['pad'].endswith('.') else pad['pad']):
                        off += 1
                        bad.append(f"KiCad has no copper of {pad['pad']} on {layer} at {pad['x']}, {pad['y']}")
                if pad['hole']:
                    drilled += 1
                    h = pad['hole']
                    x, y = (h[0], h[1]) if len(h) == 2 else ((h[0] + h[2]) / 2, (h[1] + h[3]) / 2)
                    if not near(holes, x, y):
                        off += 1
                        bad.append(f"KiCad drills no hole of {pad['pad']} at {round(x, 4)}, {round(y, 4)}")
            said.append(f'copper and holes: {pads} pad faces and {drilled} holes looked for in KiCad\'s plots, {off} not where they are here')
    return bad, said


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__ or 'usage: kicad_export.py <folder> [kicad-cli]')
    cli = find_cli(sys.argv[2] if len(sys.argv) > 2 else None)
    code, version = run(cli, 'version')
    print(f'KiCad {version} ({cli})\n')
    failed = 0
    for folder in sorted(glob.glob(os.path.join(sys.argv[1], '*'))):
        if not os.path.exists(os.path.join(folder, 'nets.json')):
            continue
        bad, said = check(cli, folder)
        print(('DIFFERENT  ' if bad else 'same       ') + os.path.basename(folder))
        for line in said:
            print('    ' + line)
        for line in bad[:12]:
            print('  ! ' + line)
        if len(bad) > 12:
            print(f'  ! and {len(bad) - 12} more')
        failed += bool(bad)
    print(f'\n{failed} design(s) differ' if failed else '\nKiCad finds the same nets, and the copper and holes of every pad in the same place, in every design')
    sys.exit(1 if failed else 0)


if __name__ == '__main__':
    main()
