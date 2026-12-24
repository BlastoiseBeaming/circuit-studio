// Whole files made by KiCad itself. They are not part of this program: point KICAD_FILES at a
// folder that holds the files of one design, and this opens them and measures how well what was
// read hangs together. Without the folder nothing runs.
//
//   KICAD_FILES=/path/to/design npx vitest run src/kicad/real.test.ts
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { analyzeConnectivity } from '../core/board';
import { runDrc } from '../core/drc';
import { pointOnSeg } from '../core/geom';
import { buildNetlist, componentPins, runErc } from '../core/netlist';
import { isKicadFile, openKicad } from './open';

const dir = process.env.KICAD_FILES;
const tally = (codes: string[]): string => [...codes.reduce((m, c) => m.set(c, (m.get(c) ?? 0) + 1), new Map<string, number>())].sort((a, b) => b[1] - a[1]).map(([c, n]) => `${c} x${n}`).join(', ') || 'none';

describe.skipIf(!dir)('a design made by KiCad', () => {
  const files = dir ? readdirSync(dir).filter(isKicadFile).map((name) => ({ name, text: readFileSync(join(dir, name), 'utf8') })) : [];
  const t0 = Date.now();
  const opened = dir ? openKicad(files) : null;
  const p = opened?.project;
  const say = (...lines: string[]): void => console.log(lines.join('\n'));

  it('opens', () => {
    say(`files: ${files.map((f) => f.name).join(', ')}`, `read in ${Date.now() - t0} ms: ${opened!.read}`, ...opened!.notes.map((n) => `  - ${n}`));
    expect(p!.sheets.length).toBeGreaterThan(0);
    expect(JSON.parse(JSON.stringify(p))).toEqual(p);
  });

  it('has its pins where its wires end', () => {
    // A pin in the wrong place hangs in the air. In a finished design nearly every pin touches a
    // wire, a name, a mark that it is left open, or another pin.
    let pins = 0;
    const loose: string[] = [];
    for (const sheet of p!.sheets) {
      const placed = sheet.components.flatMap((c) => componentPins(p!, c));
      const spots = [...sheet.labels, ...sheet.junctions, ...sheet.noConnects];
      for (const k of placed) {
        if (k.symbol.power) continue;
        pins++;
        const hit = sheet.wires.some((w) => pointOnSeg(k.x, k.y, w.x1, w.y1, w.x2, w.y2, 1e-3)) || spots.some((s) => Math.abs(s.x - k.x) < 1e-3 && Math.abs(s.y - k.y) < 1e-3)
          || placed.some((o) => o !== k && Math.abs(o.x - k.x) < 1e-3 && Math.abs(o.y - k.y) < 1e-3);
        if (!hit) loose.push(`${sheet.name}: ${k.comp.ref}.${k.pin.number} (${k.pin.name}) at ${k.x}, ${k.y}`);
      }
    }
    say(`pins: ${pins}, touching nothing: ${loose.length}`, ...loose.slice(0, 25).map((l) => `  - ${l}`));
    expect(loose.length / Math.max(1, pins)).toBeLessThan(0.05);
  });

  it('has a board that agrees with its schematic, pad for pad', () => {
    if (!p!.board.components.length || !files.some((f) => /\.kicad_sch$/i.test(f.name))) return;
    // The board carries KiCad's own record of what is joined to what. The schematic's nets are worked
    // out here from the wires that were read. Where both are read right, they say the same.
    const { netlist } = buildNetlist(p!);
    const multi = new Set(netlist.nets.filter((n) => n.pins.length > 1 || n.named).map((n) => n.name));
    let pads = 0;
    const differ: string[] = [];
    const refs = new Set(netlist.components.map((c) => c.ref));
    for (const c of p!.board.components) {
      if (!refs.has(c.ref)) continue;
      const fp = p!.footprints[c.footprintId];
      for (const number of new Set(fp.pads.filter((k) => k.number && k.type !== 'npth').map((k) => k.number))) {
        const onBoard = c.padNets[number] ?? '';
        const s = netlist.pinNet[`${c.ref}.${number}`];
        const inSch = s && multi.has(s) ? s : '';
        if (!onBoard && !inSch) continue;
        pads++;
        if (onBoard !== inSch) differ.push(`${c.ref}.${number}: board "${onBoard}", schematic "${inSch}"`);
      }
    }
    say(`connected pads: ${pads}, differing: ${differ.length}`, ...differ.slice(0, 40).map((l) => `  - ${l}`));
    expect(differ.length / Math.max(1, pads)).toBeLessThan(0.03);
  });

  it('has a board whose copper joins what it should and nothing else', () => {
    if (!p!.board.components.length) return;
    const b = p!.board;
    const conn = analyzeConnectivity(p!);
    const drc = runDrc(p!);
    say(`board: ${b.components.length} parts, ${b.tracks.length} tracks, ${b.vias.length} vias, ${b.zones.length} zones, ${Object.keys(p!.footprints).length} footprints, outline of ${b.outline.pts.length} points, ${b.cutouts.length} cutouts`,
      `still to route: ${conn.ratsnest.length}`,
      `board check: errors: ${tally(drc.filter((v) => v.severity === 'error').map((v) => v.code))}`,
      `             warnings: ${tally(drc.filter((v) => v.severity === 'warning').map((v) => v.code))}`,
      ...drc.filter((v) => v.code === 'short' || v.code === 'clearance').slice(0, 12).map((v) => `  - ${v.code}: ${v.message}`),
      `schematic check: ${tally(runErc(p!).map((v) => `${v.severity}:${v.code}`))}`);
    // Copper of two nets that touches is the surest sign of a part read in the wrong place.
    expect(drc.filter((v) => v.code === 'short').length).toBe(0);
  });
});
