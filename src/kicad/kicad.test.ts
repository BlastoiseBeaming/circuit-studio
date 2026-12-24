// Opening KiCad files. Nothing here was made by KiCad itself (none is installed where
// these tests were written): the files are written out by hand the way KiCad writes
// them, and by this program's own KiCad export.
import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import { sampleProject } from '../core/sample';
import { outlineToPoly, polyArea } from '../core/geom';
import { padHole, padPrim, placedPads, primGap } from '../core/shapes';
import { exportKicadPcb } from '../fab/kicad';
import { findFootprint } from '../library';
import type { Project } from '../core/types';
import { readBoard } from './board';
import type { Notes } from './footprint';
import { boardFile, driverSheet, kicadParts, PRO, restart, rootSheet } from './sample';
import { flag, kid, kids, num, points, prop, readSx, str } from './sexpr';

/** What was left out or changed while reading, as a list of sentences. */
function noting(): Notes & { list: string[] } {
  const list: string[] = [];
  return { list, add: (what) => void (list.includes(what) || list.push(what)) };
}

describe('KiCad text format', () => {
  it('reads nested lists, quoted texts and their escapes', () => {
    const root = readSx('\uFEFF(kicad_pcb (version 20240108)\n  (title "My \\"board\\" \\\\ one\\ntwo")\n  (net 0 "") (at 1.5 -2 90)\n (empty) (hide yes))\n');
    expect(root[0]).toBe('kicad_pcb');
    expect(str(kid(root, 'version'))).toBe('20240108');
    expect(str(kid(root, 'title'))).toBe('My "board" \\ one\ntwo');
    expect(kids(root, 'net')).toEqual([['net', '0', '']]);
    expect([num(kid(root, 'at'), 1), num(kid(root, 'at'), 2), num(kid(root, 'at'), 3), num(kid(root, 'at'), 4, 7)]).toEqual([1.5, -2, 90, 7]);
    expect(kid(root, 'empty')).toEqual(['empty']);
    expect(kid(root, 'nothing')).toBeUndefined();
  });

  it('tells a switch written as a word from one written as a list, and from a text of the same letters', () => {
    expect(flag(readSx('(fp_text reference "R1" (at 0 0) hide)'), 'hide', 3)).toBe(true);
    expect(flag(readSx('(property "Reference" "R1" (hide yes))'), 'hide', 3)).toBe(true);
    expect(flag(readSx('(property "Reference" "R1" (hide no))'), 'hide', 3)).toBe(false);
    expect(flag(readSx('(fp_text user "hide" (at 0 0))'), 'hide', 3)).toBe(false);
    expect(points(readSx('(polygon (pts (xy 1 2) (xy 3 4.5)))'))).toEqual([1, 2, 3, 4.5]);
    expect(prop(readSx('(symbol (property "Value" "10k") (property "Footprint" "R:0603"))'), 'Footprint')).toBe('R:0603');
  });

  it('says what is wrong with a file that is cut off or is something else', () => {
    expect(() => readSx('(kicad_pcb (version 1)')).toThrow(/cut off/);
    expect(() => readSx('(a "never closed')).toThrow(/not closed/);
    expect(() => readSx('{"format":"circuit-studio"}')).toThrow(/not a KiCad file/);
    expect(() => readSx('(a) (b)')).toThrow(/after the end/);
    expect(() => readSx('(a))')).toThrow(/no opening/);
  });
});

/** Where every pad of a board is, with its net: what has to be the same however a part is described. */
function copper(p: Project): string[] {
  return p.board.components.flatMap((c) => placedPads(c, findFootprint(p, c.footprintId), p.board.copperLayers).map((pad) =>
    `${c.ref}.${pad.pad.number} ${pad.x.toFixed(3)},${pad.y.toFixed(3)} ${pad.pad.type} ${c.side} ${c.padNets[pad.pad.number] ?? '-'}`)).sort();
}

describe('KiCad board, read back from this program\'s own export', () => {
  const project = produce(sampleProject(), (d) => {
    d.board.zones.push({ id: 'z', net: 'GND', layer: 'B.Cu', pts: [1, 1, 39, 1, 39, 29, 1, 29], relief: 'none', clearance: 0.3 });
    const r1 = d.board.components.find((c) => c.ref === 'R1')!;
    r1.side = 'bottom';
    r1.rot = 45;
    const u1 = d.board.components.find((c) => c.ref === 'U1')!;
    u1.side = 'bottom';
    u1.rot = 90;
    d.board.graphics.push({ id: 'g1', kind: 'text', layer: 'F.SilkS', x: 10, y: 5, text: 'Blinker', size: 1.2 }, { id: 'g2', kind: 'line', layer: 'B.SilkS', x1: 2, y1: 2, x2: 8, y2: 2, width: 0.2 });
  });
  const notes = noting();
  const read = readBoard(readSx(exportKicadPcb(project).content), notes);
  const back: Project = { ...project, footprints: read.footprints, board: read.board };

  it('puts every pad where it was, on its side and on its net', () => {
    expect(back.board.components.map((c) => c.ref).sort()).toEqual(project.board.components.map((c) => c.ref).sort());
    expect(copper(back)).toEqual(copper(project));
    for (const c of back.board.components) {
      const was = project.board.components.find((k) => k.ref === c.ref)!;
      expect([c.value, c.side], c.ref).toEqual([was.value, was.side]);
      expect(findFootprint(back, c.footprintId)!.smd, c.ref).toBe(findFootprint(project, was.footprintId)!.smd);
    }
  });

  it('keeps tracks, vias, pours, the outline and the printing', () => {
    const b = back.board, was = project.board;
    const line = (t: { x1: number; y1: number; x2: number; y2: number }) => [t.x1, t.y1, t.x2, t.y2].map((v) => +v.toFixed(4));
    expect(b.tracks.map((t) => [t.net, t.layer, t.width, ...line(t)])).toEqual(was.tracks.map((t) => [t.net, t.layer, t.width, ...line(t)]));
    expect(b.vias.map((v) => [v.net, +v.x.toFixed(4), +v.y.toFixed(4), v.dia, v.drill])).toEqual(was.vias.map((v) => [v.net, +v.x.toFixed(4), +v.y.toFixed(4), v.dia, v.drill]));
    expect(b.zones.map((z) => [z.net, z.layer, z.pts, z.relief, z.clearance])).toEqual(was.zones.map((z) => [z.net, z.layer, z.pts, z.relief, z.clearance]));
    expect([b.thickness, b.copperLayers]).toEqual([was.thickness, was.copperLayers]);
    // The rounded corners stay arcs, and the shape is the same.
    expect(b.outline.pts.filter((p) => p.bulge).length).toBe(was.outline.pts.filter((p) => p.bulge).length);
    expect(Math.abs(polyArea(outlineToPoly(b.outline, 0.001)))).toBeCloseTo(Math.abs(polyArea(outlineToPoly(was.outline, 0.001))), 3);
    expect(b.graphics.map(({ id: _id, ...g }) => g)).toEqual(was.graphics.map(({ id: _id, ...g }) => g));
    expect(notes.list).toEqual([]);
  });
});

import { buildNetlist, componentPins } from '../core/netlist';
import { openKicad, readKicadParts } from './open';

/** Every net with its pins: "NAME: R1.1 U1.3". */
const nets = (p: Project): string[] => buildNetlist(p).netlist.nets.map((n) => `${n.name}: ${n.pins.map((k) => `${k.ref}.${k.pin}`).join(' ')}`).sort();
const pinAt = (p: Project, ref: string, pin: string, unit?: number): [number, number] => {
  for (const s of p.sheets) for (const c of s.components) {
    if (c.ref !== ref || (unit !== undefined && c.unit !== unit)) continue;
    const k = componentPins(p, c).find((q) => q.pin.number === pin);
    if (k) return [+k.x.toFixed(4), +k.y.toFixed(4)];
  }
  throw new Error(`${ref}.${pin} not found`);
};

describe('KiCad schematic', () => {
  restart();
  const opened = openKicad([{ name: 'demo.kicad_sch', text: rootSheet() }, { name: 'driver.kicad_sch', text: driverSheet() }]);
  const p = opened.project;

  it('puts every pin where KiCad has it, however the symbol is turned and mirrored', () => {
    // Worked out by KiCad's rule from the pins of the symbol: B (-5.08, 0), E (2.54, -5.08), C (2.54, 5.08), Y up.
    expect(pinAt(p, 'R1', '1')).toEqual([100, 56.19]);
    expect(pinAt(p, 'R1', '2')).toEqual([100, 63.81]);
    // Turned a quarter: the cathode comes out below, the anode above.
    expect(pinAt(p, 'D1', '1')).toEqual([100, 74.93]);
    expect(pinAt(p, 'D1', '2')).toEqual([100, 67.31]);
    // Mirrored left to right.
    expect([pinAt(p, 'Q1', '1'), pinAt(p, 'Q1', '3'), pinAt(p, 'Q1', '2')]).toEqual([[135.08, 60], [127.46, 54.92], [127.46, 65.08]]);
    // Turned a quarter, then mirrored top to bottom.
    expect([pinAt(p, 'Q2', '1'), pinAt(p, 'Q2', '3'), pinAt(p, 'Q2', '2')]).toEqual([[150, 54.92], [144.92, 62.54], [155.08, 62.54]]);
    // Turned three quarters.
    expect([pinAt(p, 'Q3', '1'), pinAt(p, 'Q3', '3'), pinAt(p, 'Q3', '2')]).toEqual([[150, 84.92], [155.08, 92.54], [144.92, 92.54]]);
    // Turned half and mirrored left to right, which is the same as mirrored top to bottom.
    expect([pinAt(p, 'Q4', '1'), pinAt(p, 'Q4', '3'), pinAt(p, 'Q4', '2')]).toEqual([[124.92, 90], [132.54, 95.08], [132.54, 84.92]]);
  });

  it('joins what the wires, names, supply symbols and sheets join in KiCad, and nothing else', () => {
    expect(nets(p)).toEqual([
      '+5V: R1.1 U1.8',
      'A_OUT: R3.2 R4.1',
      'B_OUT: R5.2',
      'BASE: Q1.1',
      'Driver A/MID: R2.2 R3.1',
      'Driver B/MID: R4.2 R5.1',
      'GND: D1.1 U1.4 U2.7',
      'Net-(D1-A): D1.2 R1.2',
      'Net-(R901-Pad1): R901.1',
      'Net-(R901-Pad2): R901.2',
      'Net-(U2-A): U2.1',
      'Net-(U2-Y): U2.2',
      'OUT1: U1.1 U1.2',
      'Q1C: Q1.3', 'Q1E: Q1.2', 'Q2B: Q2.1', 'Q2C: Q2.3', 'Q2E: Q2.2', 'Q3B: Q3.1', 'Q3C: Q3.3', 'Q3E: Q3.2', 'Q4B: Q4.1', 'Q4C: Q4.3', 'Q4E: Q4.2',
      'SIG: R2.1 U1.3',
      'VCC: U2.14',
    ].sort());
    // No net is left with two names by the joints between sheets.
    expect(buildNetlist(p).nameConflicts).toEqual([]);
  });

  it('makes a sheet for every place a sheet is used, each with its own references', () => {
    expect(p.sheets.map((s) => s.name)).toEqual(['demo', 'Driver A', 'Driver B']);
    expect(p.sheets.map((s) => s.components.filter((c) => !c.ref.startsWith('#')).map((c) => c.ref).sort())).toEqual([
      ['D1', 'Q1', 'Q2', 'Q3', 'Q4', 'R1', 'R901', 'U1', 'U1', 'U2'], ['R2', 'R3'], ['R4', 'R5'],
    ]);
    expect(p.sheets[0].texts.map((t) => t.text).sort()).toEqual(['Indicator LED', 'Sheet: Driver A', 'Sheet: Driver B']);
    expect(p.sheets[0].noConnects.map((n) => [n.x, n.y])).toEqual([[65.08, 60]]);
    expect(p.sheets[0].junctions.map((j) => [j.x, j.y])).toEqual([[115, 110]]);
    expect(p.name).toBe('demo');
  });

  it('keeps the units of a chip apart and under one reference', () => {
    const u1 = p.sheets[0].components.filter((c) => c.ref === 'U1');
    expect(u1.map((c) => c.unit)).toEqual([1, 3]);
    const sym = p.symbols[u1[0].symbolId];
    expect(sym.units).toBe(3);
    // The other way of drawing a logic gate is not a unit, and its pins are no pins of the part.
    expect(sym.pins.map((k) => `${k.number}/${k.unit}`).sort()).toEqual(['1/1', '2/1', '3/1', '4/3', '5/2', '6/2', '7/2', '8/3']);
    expect(componentPins(p, u1[0]).map((k) => k.pin.number).sort()).toEqual(['1', '2', '3']);
    expect(componentPins(p, u1[1]).map((k) => k.pin.number).sort()).toEqual(['4', '8']);
    expect(buildNetlist(p).netlist.components.find((c) => c.ref === 'U1')!.compIds).toHaveLength(2);
  });

  it('turns symbols the right way up and keeps what they are', () => {
    const r = p.symbols['kicad:Device:R'];
    expect(r).toMatchObject({ name: 'R', refPrefix: 'R', hidePinNumbers: true, source: 'kicad', description: 'Resistor', keywords: ['R', 'res', 'resistor'] });
    // Pin 1 is the upper one: above the middle on a page where Y runs down, pointing down into the body.
    expect(r.pins.map((k) => [k.number, k.x, k.y, k.dir, k.length, k.type])).toEqual([['1', 0, -3.81, 270, 1.27, 'passive'], ['2', 0, 3.81, 90, 1.27, 'passive']]);
    expect(r.shapes).toEqual([{ kind: 'rect', x: -1.016, y: -2.54, w: 2.032, h: 5.08, width: 0.254 }]);
    const led = p.symbols['kicad:Device:LED'];
    expect(led.hidePinNames).toBe(true);
    expect(led.shapes[1]).toMatchObject({ kind: 'line', fill: 'solid' });
    // An arc from (1.27, 1.27) through (2.54, 0) to (1.27, -1.27), Y up: half a circle bulging right.
    expect(led.shapes[2]).toMatchObject({ kind: 'arc', cx: 1.27, cy: 0, r: 1.27 });
    const arc = led.shapes[2] as { a0: number; a1: number };
    expect((((arc.a1 - arc.a0) % 360) + 360) % 360).toBeCloseTo(180, 6);
    expect(((arc.a0 % 360) + 360) % 360).toBeCloseTo(270, 6);
    expect(p.symbols['kicad:power:GND']).toMatchObject({ power: true, refPrefix: '#PWR' });
    expect(p.symbols['kicad:Amplifier_Operational:LM358'].shapes[0]).toMatchObject({ kind: 'line', fill: 'body', unit: 1 });
    // Only what is placed comes along.
    expect(Object.keys(p.symbols).sort()).toEqual(['kicad:Amplifier_Operational:LM358', 'kicad:Device:LED', 'kicad:Device:Q_NPN_BEC', 'kicad:Device:R', 'kicad:Old:Gate', 'kicad:power:+5V', 'kicad:power:GND']);
  });

  it('says what it left out or took differently, each thing once', () => {
    const said = opened.notes.join('\n');
    expect(said).toMatch(/Buses \(groups of wires/);
    expect(said).toMatch(/Names of buses/);
    expect(said).toMatch(/Hidden supply pins.*\(2 times\)/);
    expect(said).toMatch(/Parts without a number in KiCad, numbered from 901/);
    expect(said).toMatch(/No board was among the files/);
    expect(said).toMatch(/Footprints taken from this program's own library.*R_0603 for Resistor_SMD:R_0603_1608Metric/);
    expect(opened.read).toBe('the schematic (3 sheets, 14 parts)');
    // The flag that only quiets KiCad's check would have joined +5V and GND.
    expect(p.sheets[0].components.some((c) => c.value === 'PWR_FLAG')).toBe(false);
  });

  it('gives parts the footprints of this program where KiCad\'s were not opened, and the part number they carry', () => {
    const by = (ref: string) => p.sheets.flatMap((s) => s.components).find((c) => c.ref === ref)!;
    expect([by('R1').footprintId, by('D1').footprintId, by('Q1').footprintId, by('U1').footprintId, by('R4').footprintId]).toEqual(['R_0603', 'LED_0603', 'SOT-23', 'SOIC-8', 'R_0603']);
    expect(by('U2').footprintId).toBeUndefined();
    expect(by('R1').part).toEqual({ supplier: 'LCSC', sku: 'C23138' });
    expect(by('R1').props).toEqual({ LCSC: 'C23138' });
    expect(p.footprints.R_0603.pads).toHaveLength(2);
  });

  it('reads one sheet alone, and says which sheets are missing', () => {
    const alone = openKicad([{ name: 'demo.kicad_sch', text: rootSheet() }]);
    expect(alone.project.sheets.map((s) => s.name)).toEqual(['Sheet 1']);
    expect(alone.notes.join('\n')).toMatch(/Sheets whose file was not opened along with the others.*driver\.kicad_sch/);
    expect(alone.project.sheets[0].texts.map((t) => t.text)).toContain('Sheet "Driver A" (driver.kicad_sch) was not opened');
    expect(() => openKicad([{ name: 'x.kicad_sch', text: '(kicad_pcb (version 1))' }])).toThrow(/not a KiCad schematic/);
    expect(() => openKicad([{ name: 'x.kicad_sch', text: '(kicad_sch (version 1) (uuid "u") (lib_symbols)' }])).toThrow(/x\.kicad_sch: .*cut off/);
    expect(() => openKicad([{ name: 'notes.txt', text: 'hello' }])).toThrow(/none of these files/);
  });
});

describe('KiCad board', () => {
  restart();
  const notes = noting();
  const read = readBoard(readSx(boardFile()), notes, JSON.parse(PRO));
  const b = read.board;
  const part = (ref: string) => b.components.find((c) => c.ref === ref)!;
  /** Pad positions on the sheet of paper, as KiCad counts: before the board was moved to the origin. */
  const pads = (ref: string): Record<string, [number, number]> => Object.fromEntries(placedPads(part(ref), read.footprints[part(ref).footprintId]).map((k) => [k.pad.number || 'hole', [+(k.x + 100).toFixed(4), +(k.y + 80).toFixed(4)] as [number, number]]));

  it('puts the board at the origin and keeps its shape: a rounded corner and a round hole', () => {
    expect(b.outline.pts).toHaveLength(5);
    const xs = b.outline.pts.map((v) => v.x), ys = b.outline.pts.map((v) => v.y);
    expect([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]).toEqual([0, 0, 40, 30]);
    expect(b.outline.pts.filter((v) => v.bulge)).toHaveLength(1);
    // 40 x 30 less the corner that a 2 mm radius takes off.
    expect(Math.abs(polyArea(outlineToPoly(b.outline, 0.0005)))).toBeCloseTo(1200 - (4 - Math.PI), 2);
    expect(b.cutouts).toHaveLength(1);
    expect(Math.abs(polyArea(outlineToPoly(b.cutouts[0], 0.0005)))).toBeCloseTo(Math.PI * 4, 2);
    expect(b.cutouts[0].pts.map((v) => [v.x, v.y])).toEqual(expect.arrayContaining([[28, 5], [32, 5]]));
    expect([b.thickness, b.copperLayers]).toEqual([1.2, 2]);
    expect(read.title).toBe('Demo board');
  });

  it('puts the pads of a turned part where KiCad has them', () => {
    // R1 at (110, 90) turned 90: local (-0.825, 0) turned a quarter counter-clockwise is (0, 0.825).
    expect(pads('R1')).toEqual({ 1: [110, 90.825], 2: [110, 89.175] });
    expect(part('R1')).toMatchObject({ side: 'top', rot: 90, value: '330', padNets: { 1: '+5V', 2: 'Net-(D1-A)' } });
    // The pad angle in the file was the part's angle, so the pad itself is not turned.
    expect(read.footprints[part('R1').footprintId].pads.map((k) => [k.number, k.x, k.y, k.w, k.h, k.shape, k.rratio, k.rot])).toEqual([['1', -0.825, 0, 0.8, 0.95, 'roundrect', 0.25, undefined], ['2', 0.825, 0, 0.8, 0.95, 'roundrect', 0.25, undefined]]);
    // J1 at (105, 105) turned half: pad 2 at local (2.54, 0) lies to the left.
    expect(pads('J1')).toMatchObject({ 1: [105, 105], 2: [102.46, 105], 3: [99.92, 105], hole: [107.54, 105], 4: [105, 107] });
  });

  it('reads a part on the back the way KiCad keeps it, as the same footprint as on the front', () => {
    // U1 at (125, 100) on the back, angle 90. KiCad holds pad 1 at local (-2.475, +1.905): flipped top to bottom.
    // Turned a quarter counter-clockwise that is (1.905, 2.475) from the part.
    expect(pads('U1')['1']).toEqual([126.905, 102.475]);
    expect(pads('U1')['4']).toEqual([123.095, 102.475]);
    expect(pads('U1')['5']).toEqual([123.095, 97.525]);
    expect(pads('U1')['8']).toEqual([126.905, 97.525]);
    expect(part('U1').side).toBe('bottom');
    // Front and back share one footprint, described as seen from the top: pad 1 top left.
    expect(part('U1').footprintId).toBe(part('U3').footprintId);
    expect(Object.keys(read.footprints).filter((k) => k.includes('SOIC'))).toEqual(['kicad:Package_SO:SOIC-8_3.9x4.9mm_P1.27mm']);
    const def = read.footprints[part('U1').footprintId];
    expect([def.pads[0].x, def.pads[0].y, def.pads[4].x, def.pads[4].y]).toEqual([-2.475, -1.905, 2.475, 1.905]);
    expect(def.pads.every((k) => !k.rot)).toBe(true);
    expect(pads('U3')['1']).toEqual([130.525, 94.095]);
    // D1 on the back at 270: pad 1 at local (-0.825, 0) turned three quarters is (0, -0.825).
    expect(pads('D1')).toEqual({ 1: [110, 99.175], 2: [110, 100.825] });
    expect(part('D1').footprintId).toBe('kicad:LED_SMD:LED_0603_1608Metric');
    // Nets that only say a pad is unconnected are not nets.
    expect(part('U1').padNets).toEqual({ 1: '/OUT1', 2: '/OUT1', 3: '/SIG', 4: 'GND', 8: '+5V' });
    expect(part('U3').padNets).toEqual({});
  });

  it('reads holes, slots and odd pads', () => {
    const def = read.footprints[part('J1').footprintId];
    const pad = (n: string) => def.pads.find((k) => k.number === n)!;
    expect(def.smd).toBe(false);
    expect(pad('1')).toMatchObject({ type: 'thru', shape: 'rect', w: 1.7, h: 1.7, drill: 1 });
    // A slot along the long side of its pad.
    expect(pad('2')).toMatchObject({ type: 'thru', shape: 'oval', w: 1.2, h: 2.4, drill: 0.6, slotLength: 1.6 });
    // A slot lying across a round pad: the pad is turned so that the slot runs along it.
    expect(pad('3')).toMatchObject({ shape: 'circle', drill: 0.6, slotLength: 1.6, rot: 90 });
    expect(def.pads.filter((k) => k.type === 'npth')).toMatchObject([{ number: '', drill: 1.1 }]);
    // The opening in the paste stencil is no pad; the drawn pad is read as its basic shape, without paste.
    expect(def.pads).toHaveLength(5);
    expect(pad('4')).toMatchObject({ type: 'smd', shape: 'rect', w: 0.5, h: 0.5, noPaste: true });
    expect(notes.list).toContain('pads with a drawn shape, taken as their basic shape');
    // A mounting hole has no reference in KiCad; here every part needs one.
    expect(b.components.map((c) => c.ref).sort()).toEqual(['D1', 'H1', 'J1', 'R1', 'R9', 'U1', 'U3']);
    expect(notes.list).toContain('parts without a reference, given one');
  });

  it('keeps the drawings of a footprint, and each part\'s own label', () => {
    const def = read.footprints[part('R1').footprintId];
    expect(def.graphics.filter((g) => g.kind === 'line' && g.layer === 'fab')).toHaveLength(2);
    expect(def.graphics.find((g) => g.kind === 'poly')).toMatchObject({ layer: 'courtyard', pts: [-1.48, -0.73, 1.48, -0.73, 1.48, 0.73, -1.48, 0.73] });
    // Reference and value are written with what stands for them, so every part shows its own.
    expect(def.graphics.filter((g) => g.kind === 'text').map((g) => g.kind === 'text' && [g.layer, g.text, g.x, g.y, g.rot])).toEqual([['fab', '%V', 0, 1.43, 270], ['fab', '%R', 0, 0, undefined], ['silk', '%R', 0, -1.43, 270]]);
    expect(def).toMatchObject({ name: 'R_0603_1608Metric', description: 'chip part', keywords: ['resistor', 'led'], smd: true, source: 'kicad' });
    expect(def.model!.solids.length).toBeGreaterThan(0);
    // R9 is the same footprint with its label moved; D1 has its label switched off.
    expect(part('R9').footprintId).toBe(part('R1').footprintId);
    expect(part('R1').label).toBeUndefined();
    expect(part('R9').label).toEqual({ x: 0, y: -3, rot: 90, size: 1, fixed: true });
    expect(part('D1').label).toBeUndefined();
    expect(read.footprints[part('D1').footprintId].graphics.some((g) => g.kind === 'text' && g.layer === 'silk')).toBe(false);
    expect(part('R9').part).toEqual({ supplier: 'LCSC', sku: 'C21189' });
    // An arc drawn from (-1, 0) through (0, -1) to (1, 0): the upper half of a circle.
    const arc = read.footprints[part('J1').footprintId].graphics.find((g) => g.kind === 'arc')!;
    expect(arc).toMatchObject({ kind: 'arc', layer: 'silk', cx: 0, cy: 0, r: 1, a0: 0, a1: 180 });
    expect(read.footprints[part('J1').footprintId].graphics.find((g) => g.kind === 'circle')).toMatchObject({ layer: 'fab', r: 1.5 });
    expect(read.pins.get('U1')).toMatchObject({ names: { 1: 'P1', 8: 'P8' }, types: { 8: 'power_in', 1: 'input' } });
  });

  it('reads tracks, a curved track, vias and pours', () => {
    const on = (x: number, y: number) => [+(x - 100).toFixed(4), +(y - 80).toFixed(4)];
    expect(b.tracks.slice(0, 3).map((t) => [t.net, t.layer, t.width, t.x1, t.y1, t.x2, t.y2])).toEqual([
      ['+5V', 'F.Cu', 0.4, ...on(110, 89.175), ...on(110, 85)], ['+5V', 'F.Cu', 0.4, ...on(110, 85), ...on(105, 85)], ['Net-(D1-A)', 'F.Cu', 0.25, ...on(110, 90.825), ...on(110, 95)],
    ]);
    // The quarter circle of radius 1 round (111, 95) becomes short straight pieces that stay on it.
    const curve = b.tracks.slice(3);
    expect(curve.length).toBeGreaterThan(3);
    expect([curve[0].x1, curve[0].y1]).toEqual(on(110, 95));
    expect([curve[curve.length - 1].x2, curve[curve.length - 1].y2]).toEqual(on(111, 96));
    for (const t of curve) {
      expect(t).toMatchObject({ net: 'Net-(D1-A)', layer: 'F.Cu', width: 0.25 });
      for (const [x, y] of [[t.x1, t.y1], [t.x2, t.y2]]) expect(Math.hypot(x - 11, y - 15)).toBeCloseTo(1, 4);
    }
    for (let i = 1; i < curve.length; i++) expect([curve[i].x1, curve[i].y1]).toEqual([curve[i - 1].x2, curve[i - 1].y2]);
    // The board has two layers: a track on an inner one cannot be kept.
    expect(b.tracks.some((t) => t.layer !== 'F.Cu' && t.layer !== 'B.Cu')).toBe(false);
    expect(notes.list).toContain('tracks on layers this program does not have');
    expect(b.vias.map((v) => [v.net, v.x, v.y, v.dia, v.drill])).toEqual([['Net-(D1-A)', 11, 16, 0.6, 0.3], ['GND', 15, 16, 0.45, 0.2]]);
    expect(notes.list).toContain('vias that do not go through the whole board, taken as going through');
    expect(b.zones.map((z) => [z.net, z.layer, z.relief, z.clearance, z.keepout, z.pts.length / 2])).toEqual([
      ['GND', 'F.Cu', 'none', 0.3, undefined, 4], ['GND', 'B.Cu', 'none', 0.3, undefined, 4], ['+5V', 'B.Cu', 'all', 0.2, undefined, 4], ['', 'F.Cu', undefined, undefined, true, 4],
    ]);
    expect(b.zones[0].pts).toEqual([0, 0, 40, 0, 40, 30, 0, 30]);
    expect(b.zones.every((z) => z.filled === undefined)).toBe(true);
  });

  it('keeps the printing and leaves other drawings out', () => {
    expect(b.graphics.filter((g) => g.kind === 'text')).toMatchObject([{ layer: 'F.SilkS', text: 'Demo v1', x: 20, y: 28, size: 1.5 }]);
    const lines = b.graphics.filter((g) => g.kind === 'line');
    expect(lines).toHaveLength(4);
    expect(lines.every((g) => g.layer === 'B.SilkS' && g.kind === 'line' && g.width === 0.15)).toBe(true);
    expect(new Set(b.graphics.map((g) => g.id)).size).toBe(b.graphics.length);
  });

  it('takes the design rules from the project file, and never rules the board already breaks', () => {
    expect(b.rules).toMatchObject({ clearance: 0.18, trackWidth: 0.3, viaDia: 0.7, viaDrill: 0.35, minAnnular: 0.1, minHoleGap: 0.3, edgeClearance: 0.4 });
    // 0.15 by the file, and the thinnest track is 0.25; the smallest via hole is 0.2, below the file's 0.25.
    expect(b.rules.minTrackWidth).toBe(0.15);
    expect(b.rules.minDrill).toBe(0.2);
    // Without the project file: what the board itself mostly uses.
    const bare = readBoard(readSx(boardFile()), noting()).board.rules;
    expect([bare.trackWidth, bare.clearance]).toEqual([0.25, 0.2]);
    expect(bare.minTrackWidth).toBeLessThanOrEqual(0.25);
  });

  it('gives a board a rectangle to work on when no edge was drawn', () => {
    const n = noting();
    const text = boardFile().split('\n').filter((l) => !l.includes('"Edge.Cuts") (uuid')).join('\n');
    const r = readBoard(readSx(text), n).board;
    expect(r.outline.pts).toHaveLength(4);
    expect(r.cutouts).toEqual([]);
    expect(n.list).toContain('no board edge was drawn: a rectangle round everything stands in for it');
    // Everything still lies inside it.
    const w = Math.max(...r.outline.pts.map((v) => v.x)), h = Math.max(...r.outline.pts.map((v) => v.y));
    for (const c of r.components) expect(c.x > 0 && c.x < w && c.y > 0 && c.y < h, c.ref).toBe(true);
  });
});

import { syncBoard } from '../core/board';
import { runDrc } from '../core/drc';
import { runErc } from '../core/netlist';

describe('KiCad design: schematic and board together', () => {
  restart();
  const opened = openKicad([
    { name: 'C:\\work\\demo\\demo.kicad_pro', text: PRO }, { name: 'demo.kicad_sch', text: rootSheet() }, { name: 'driver.kicad_sch', text: driverSheet() }, { name: 'demo.kicad_pcb', text: boardFile() },
  ]);
  const p = opened.project;
  const part = (ref: string) => p.board.components.find((c) => c.ref === ref)!;
  const placedAs = (ref: string) => p.sheets.flatMap((s) => s.components).find((c) => c.ref === ref)!;

  it('is one project, named after its files, with the rules of the project file', () => {
    expect(p.name).toBe('demo');
    expect(p.format).toBe('circuit-studio');
    expect(opened.read).toBe('the schematic (3 sheets, 14 parts) and the board (7 parts, 11 track pieces, 2 vias, 4 pours)');
    expect(p.board.rules.clearance).toBe(0.18);
    expect(opened.notes.join('\n')).not.toMatch(/No project file/);
  });

  it('gives the board the net names of the schematic, so that the two agree', () => {
    // KiCad calls a net named by a plain label "/SIG"; the schematic read here calls it "SIG".
    expect(part('U1').padNets).toEqual({ 1: 'OUT1', 2: 'OUT1', 3: 'SIG', 4: 'GND', 8: '+5V' });
    expect(part('R1').padNets).toEqual({ 1: '+5V', 2: 'Net-(D1-A)' });
    expect(p.board.tracks.map((t) => t.net)).toEqual(expect.arrayContaining(['+5V', 'Net-(D1-A)']));
    expect(new Set(p.board.zones.map((z) => z.net))).toEqual(new Set(['GND', '+5V', '']));
    const names = new Set(buildNetlist(p).netlist.nets.map((n) => n.name));
    for (const c of p.board.components) for (const n of Object.values(c.padNets)) expect(names.has(n), `${c.ref} ${n}`).toBe(true);
  });

  it('gives every part of the schematic the footprint it has on the board', () => {
    for (const ref of ['R1', 'D1', 'U1']) expect(placedAs(ref).footprintId, ref).toBe(part(ref).footprintId);
    // Not on this board, but of a kind that is: the board's footprint of that kind.
    expect(placedAs('R4').footprintId).toBe('kicad:Resistor_SMD:R_0603_1608Metric');
    // Of a kind the board does not have: this program's own.
    expect(placedAs('Q1').footprintId).toBe('SOT-23');
    for (const c of p.sheets.flatMap((s) => s.components)) if (c.footprintId) expect(p.footprints[c.footprintId], c.ref).toBeTruthy();
    expect(p.symbols['kicad:Amplifier_Operational:LM358'].defaultFootprint).toBe('kicad:Package_SO:SOIC-8_3.9x4.9mm_P1.27mm');
  });

  it('says which parts the board has that the schematic does not', () => {
    expect(opened.notes.join('\n')).toMatch(/Parts that are on the board but not in the schematic.*H1, J1, R9, U3|Parts that are on the board but not in the schematic.*R9, U3, J1, H1/);
  });

  it('can be checked like any design, without the checks failing on what was read', () => {
    expect(() => runErc(p)).not.toThrow();
    expect(() => runDrc(p)).not.toThrow();
    // Everything in it is plain data, as a project has to be.
    expect(JSON.parse(JSON.stringify(p))).toEqual(p);
  });
});

describe('KiCad board without its schematic', () => {
  restart();
  const opened = openKicad([{ name: 'demo.kicad_pcb', text: boardFile() }]);
  const p = opened.project;

  it('draws a schematic from the connections of the board', () => {
    // Every net of the board is a named net of the schematic with the same pins, and there is no other.
    const got = buildNetlist(p).netlist.nets.filter((n) => n.named).map((n) => `${n.name}: ${n.pins.map((k) => `${k.ref}.${k.pin}`).join(' ')}`).sort();
    const want: Record<string, string[]> = {};
    for (const c of p.board.components) for (const [pad, net] of Object.entries(c.padNets)) (want[net] ??= []).push(`${c.ref}.${pad}`);
    expect(got).toEqual(Object.entries(want).map(([n, pins]) => `${n}: ${pins.sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).join(' ')}`).sort());
    // Plain two-pad parts get their usual symbol, chips a box with the pin names the board knows.
    const by = (ref: string) => p.sheets[0].components.find((c) => c.ref === ref)!;
    expect([by('R1').symbolId, by('D1').symbolId, by('H1').symbolId]).toEqual(['R', 'LED', 'MountingHole']);
    expect(by('U1').symbolId).toBe(by('U3').symbolId);
    expect(p.symbols[by('U1').symbolId].pins.map((k) => `${k.number}=${k.name}`).sort()).toEqual(['1=P1', '2=P2', '3=P3', '4=P4', '5=P5', '6=P6', '7=P7', '8=P8']);
    expect(p.symbols[by('U1').symbolId].pins.find((k) => k.number === '8')!.type).toBe('power_in');
    expect([by('R1').value, by('R1').footprintId, by('R9').part]).toEqual(['330', 'kicad:Resistor_SMD:R_0603_1608Metric', { supplier: 'LCSC', sku: 'C21189' }]);
    expect(opened.notes.join('\n')).toMatch(/No schematic was among the files/);
    expect(opened.notes.join('\n')).toMatch(/No project file/);
  });

  it('leaves the board as it is when it is updated from that schematic', () => {
    let report: ReturnType<typeof syncBoard> | undefined;
    const after = produce(p, (d) => {
      report = syncBoard(d);
    });
    expect(report).toMatchObject({ added: [], removed: [], updated: [] });
    expect(after.board.components.map((c) => [c.ref, c.padNets, c.x, c.y])).toEqual(p.board.components.map((c) => [c.ref, c.padNets, c.x, c.y]));
    expect(after.board.tracks).toEqual(p.board.tracks);
  });

  it('leaves no pin dangling for the check to complain about', () => {
    expect(runErc(p).filter((v) => v.severity === 'error')).toEqual([]);
  });
});

describe('KiCad part files', () => {
  const parts = readKicadParts(kicadParts());

  it('reads every symbol of a library, also one that is derived from another', () => {
    expect(parts.symbols.map((s) => s.id)).toEqual(['kicad:Op:LM358', 'kicad:Op:LM2904', 'kicad:Op:R']);
    const [a, b] = parts.symbols;
    expect(b.pins).toEqual(a.pins);
    expect(b.shapes).toEqual(a.shapes);
    expect(b).toMatchObject({ name: 'LM2904', defaultValue: 'LM2904', description: 'Dual op-amp for cars', units: 3, refPrefix: 'U' });
    expect(a.name).toBe('LM358');
  });

  it('reads a footprint file, and knows a symbol\'s usual footprint where it can', () => {
    expect(parts.footprints).toHaveLength(1);
    const fp = parts.footprints[0];
    expect(fp).toMatchObject({ id: 'kicad:Custom_SO8', name: 'Custom_SO8', smd: true, source: 'kicad' });
    // In a footprint file a pad's angle is its own.
    expect(fp.pads.map((k) => [k.number, k.x, k.y, k.rot])).toEqual([['1', -2.475, -1.905, undefined], ['2', 2.475, 1.905, 45]]);
    expect(fp.graphics.find((g) => g.kind === 'text' && g.layer === 'silk')).toMatchObject({ text: '%R', y: -3.4 });
    // Among the files; in this program's own library; nowhere.
    expect(parts.symbols.map((s) => s.defaultFootprint)).toEqual(['SOIC-8', 'kicad:Custom_SO8', undefined]);
    expect(() => readKicadParts([{ name: 'x.kicad_sym', text: '(kicad_pcb)' }])).toThrow(/neither symbols nor a footprint/);
  });
});

describe('KiCad files of older versions', () => {
  it('reads a board of KiCad 5: unquoted words, modules, arcs given by their centre, rules in the file', () => {
    const text = `(kicad_pcb (version 20171130) (host pcbnew 5.1.9)
      (general (thickness 1.6))
      (layers (0 F.Cu signal) (31 B.Cu signal) (37 F.SilkS user) (44 Edge.Cuts user))
      (net 0 "") (net 1 +5V) (net 2 GND)
      (net_class Default "This is the default net class." (clearance 0.25) (trace_width 0.3) (via_dia 0.8) (via_drill 0.4) (add_net +5V) (add_net GND))
      (module Resistors_SMD:R_0603 (layer F.Cu) (tedit 58E0A804) (tstamp 5A1B2C3D) (at 110 90 90)
        (descr "Resistor SMD 0603")
        (fp_text reference R1 (at 0 -1.45 90) (layer F.SilkS) (effects (font (size 1 1) (thickness 0.15))))
        (fp_text value 10k (at 0 1.5 90) (layer F.Fab) hide (effects (font (size 1 1) (thickness 0.15))))
        (fp_line (start -0.8 0.4) (end 0.8 0.4) (layer F.Fab) (width 0.1))
        (fp_arc (start 0 0) (end 1 0) (angle 90) (layer F.SilkS) (width 0.12))
        (pad 1 smd rect (at -0.75 0 90) (size 0.5 0.9) (layers F.Cu F.Paste F.Mask) (net 1 +5V))
        (pad 2 smd rect (at 0.75 0 90) (size 0.5 0.9) (layers F.Cu F.Paste F.Mask) (net 2)))
      (gr_line (start 100 80) (end 130 80) (layer Edge.Cuts) (width 0.15))
      (gr_line (start 130 80) (end 130 98) (layer Edge.Cuts) (width 0.15))
      (gr_arc (start 128 98) (end 130 98) (angle 90) (layer Edge.Cuts) (width 0.15))
      (gr_line (start 128 100) (end 100 100) (layer Edge.Cuts) (width 0.15))
      (gr_line (start 100 100) (end 100 80) (layer Edge.Cuts) (width 0.15))
      (segment (start 110 89.25) (end 110 85) (width 0.3) (layer F.Cu) (net 2))
      (via (at 110 85) (size 0.8) (drill 0.4) (layers F.Cu B.Cu) (net 2)))`;
    const notes = noting();
    const { board, footprints } = readBoard(readSx(text), notes);
    expect(notes.list).toEqual([]);
    const r1 = board.components[0];
    expect(r1).toMatchObject({ ref: 'R1', value: '10k', rot: 90, side: 'top', footprintId: 'kicad:Resistors_SMD:R_0603', padNets: { 1: '+5V', 2: 'GND' } });
    expect(placedPads(r1, footprints[r1.footprintId]).map((k) => [+k.x.toFixed(3), +k.y.toFixed(3)])).toEqual([[10, 10.75], [10, 9.25]]);
    // Clockwise on screen from (1, 0) by a quarter: to (0, 1), below. Counter-clockwise that is from 270 to 0 degrees.
    expect(footprints[r1.footprintId].graphics.find((g) => g.kind === 'arc')).toMatchObject({ cx: 0, cy: 0, r: 1, a0: 270, a1: 0 });
    expect(footprints[r1.footprintId].graphics.some((g) => g.kind === 'text' && g.text === '%V')).toBe(false);
    // The corner at the bottom right is rounded with radius 2 round (128, 98).
    expect(board.outline.pts.filter((v) => v.bulge)).toHaveLength(1);
    expect(Math.abs(polyArea(outlineToPoly(board.outline, 0.0005)))).toBeCloseTo(30 * 20 - (4 - Math.PI), 2);
    expect(board.rules).toMatchObject({ clearance: 0.25, trackWidth: 0.3, viaDia: 0.8, viaDrill: 0.4 });
    expect(board.tracks).toMatchObject([{ net: 'GND', layer: 'F.Cu', width: 0.3, x1: 10, y1: 9.25, x2: 10, y2: 5 }]);
  });
});

import { chip, id, LIB, placed, ROOT, sheetOf, wire } from './sample';
import { frameBox } from '../schematic/frames';

describe('KiCad files: cases the small design does not have', () => {
  const boardOf = (items: string[], netNames: string[] = []): string =>
    `(kicad_pcb (version 20240108) (generator "pcbnew") (general (thickness 1.6)) (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))
     (net 0 "") ${netNames.map((n, i) => `(net ${i + 1} "${n}")`).join(' ')}
     (gr_rect (start 100 80) (end 140 110) (stroke (width 0.1) (type default)) (fill none) (layer "Edge.Cuts") (uuid "${id()}"))
     ${items.join('\n')})`;
  /** A part with one pad that lies askew: at (0.5, 0.3) turned 45 degrees in the library. */
  const skew = (ref: string, at: string, side: 'F' | 'B', local: string): string => `(footprint "Test:Skew" (layer "${side}.Cu") (uuid "${id()}") (at ${at})
    (property "Reference" "${ref}" (at 0 -2 0) (layer "${side}.SilkS") (uuid "${id()}") (effects (font (size 1 1) (thickness 0.15))))
    (property "Value" "skew" (at 0 2 0) (layer "${side}.Fab") (hide yes) (uuid "${id()}") (effects (font (size 1 1) (thickness 0.15))))
    (attr smd) (pad "1" smd rect (at ${local}) (size 2 0.5) (layers "${side}.Cu" "${side}.Mask") (uuid "${id()}")))`;

  it('reads the angle of a pad on the back as KiCad keeps it', () => {
    // On the front, turned 30: the pad's angle in the file is the part's plus its own, 75.
    // On the back at 90: KiCad flipped the part top to bottom, which negates the pad's Y and its angle: 90 - 45.
    const notes = noting();
    const { board, footprints } = readBoard(readSx(boardOf([skew('X1', '110 90 30', 'F', '0.5 0.3 75'), skew('X2', '120 90 90', 'B', '0.5 -0.3 45')])), notes);
    expect(Object.keys(footprints)).toEqual(['kicad:Test:Skew']);
    expect(footprints['kicad:Test:Skew'].pads).toMatchObject([{ x: 0.5, y: 0.3, w: 2, h: 0.5, rot: 45, noPaste: true }]);
    expect(board.components.map((c) => [c.ref, c.side, c.rot])).toEqual([['X1', 'top', 30], ['X2', 'bottom', 270]]);
    // Where the middle of the pad is: X2 at (20, 10) on the board, local (0.5, -0.3) turned a quarter counter-clockwise.
    const [pad] = placedPads(board.components[1], footprints['kicad:Test:Skew']);
    expect([+pad.x.toFixed(4), +pad.y.toFixed(4)]).toEqual([19.7, 9.5]);
  });

  it('gives each part of the schematic the board\'s own copy of its footprint, also one that was changed there', () => {
    const line = `(fp_line (start -1 -1) (end 1 -1) (stroke (width 0.1) (type solid)) (layer "F.SilkS") (uuid "${id()}"))`;
    const pcb = boardOf([
      chip('Resistor_SMD:R_0603_1608Metric', 'R1', '1k', [110, 90, 0], 'F', '(net 1 "A")', '(net 2 "B")'),
      chip('Resistor_SMD:R_0603_1608Metric', 'R2', '1k', [120, 90, 0], 'F', '(net 2)', '(net 1 "A")', '0 -1.43 0', false, line),
    ], ['A', 'B']);
    const sch = sheetOf(ROOT, 'two', [LIB.R, LIB.Q], [
      placed({ lib: 'Device:R', ref: 'R1', value: '1k', at: [100, 60], fp: 'Resistor_SMD:R_0603_1608Metric' }),
      placed({ lib: 'Device:R', ref: 'R2', value: '1k', at: [110, 60], fp: 'Resistor_SMD:R_0603_1608Metric' }),
      // A transistor given a two-pad footprint: its third pin has no pad there.
      placed({ lib: 'Device:Q_NPN_BEC', ref: 'Q1', value: 'BC817', at: [130, 60], fp: 'Resistor_SMD:R_0402_1005Metric' }),
      // A part KiCad was told to keep off the board.
      placed({ lib: 'Device:R', ref: 'R3', value: 'logo', at: [120, 60], fp: 'Resistor_SMD:R_0603_1608Metric', offBoard: true }),
    ]);
    const { project: p, notes } = openKicad([{ name: 'two.kicad_sch', text: sch }, { name: 'two.kicad_pcb', text: pcb }]);
    const by = (ref: string) => p.sheets[0].components.find((c) => c.ref === ref)!;
    expect([by('R1').footprintId, by('R2').footprintId]).toEqual(['kicad:Resistor_SMD:R_0603_1608Metric', 'kicad:Resistor_SMD:R_0603_1608Metric#2']);
    expect(p.footprints['kicad:Resistor_SMD:R_0603_1608Metric#2'].graphics.some((g) => g.kind === 'line' && g.layer === 'silk')).toBe(true);
    expect(by('Q1').footprintId).toBeUndefined();
    expect(notes.join('\n')).toMatch(/Parts left without a footprint.*Q1 \(Resistor_SMD:R_0402_1005Metric\)/);
    expect(by('R3').footprintId).toBeUndefined();
    // A pad's net given by its number alone is looked up in the board's list.
    expect(p.board.components.find((c) => c.ref === 'R2')!.padNets).toEqual({ 1: 'B', 2: 'A' });
  });

  it('turns a mirrored symbol the way KiCad does when it is also turned a quarter', () => {
    // Turned a quarter counter-clockwise, then mirrored left to right as it lies: B below, C to the right, E to the left.
    const sch = sheetOf(ROOT, 'q', [LIB.Q], [placed({ lib: 'Device:Q_NPN_BEC', ref: 'Q5', value: 'BC817', at: [170, 110, 90], mirror: 'y' }), placed({ lib: 'Device:Q_NPN_BEC', ref: 'Q6', value: 'BC817', at: [170, 140, 270], mirror: 'x' })]);
    const { project: p } = openKicad([{ name: 'q.kicad_sch', text: sch }]);
    expect([pinAt(p, 'Q5', '1'), pinAt(p, 'Q5', '3'), pinAt(p, 'Q5', '2')]).toEqual([[170, 115.08], [175.08, 107.46], [164.92, 107.46]]);
    // Turned three quarters, then mirrored top to bottom: the same picture.
    expect([pinAt(p, 'Q6', '1'), pinAt(p, 'Q6', '3'), pinAt(p, 'Q6', '2')]).toEqual([[170, 145.08], [175.08, 137.46], [164.92, 137.46]]);
  });

  it('takes the wire that only led to a power flag away with the flag', () => {
    const flag = (x: number, y: number): string => placed({ lib: 'power:PWR_FLAG', ref: '#FLG01', value: 'PWR_FLAG', at: [x, y] });
    const sch = sheetOf(ROOT, 'flags', [LIB.R, LIB.FLAG], [
      placed({ lib: 'Device:R', ref: 'R1', value: '1k', at: [100, 60] }), placed({ lib: 'Device:R', ref: 'R2', value: '1k', at: [100, 70] }),
      wire(100, 63.81, 100, 66.19),
      // A flag on a stub of its own, off the middle of the wire between the two resistors.
      wire(100, 65, 105, 65), flag(105, 65), `(junction (at 100 65) (diameter 0) (color 0 0 0 0) (uuid "${id()}"))`,
      // A flag that sits right on a pin, and one at the end of a wire that goes on to a pin: nothing to take away.
      flag(100, 56.19), wire(100, 73.81, 100, 78), flag(100, 73.81),
      // A flag where a wire turns a corner: both pieces of the wire stay.
      wire(120, 60, 125, 60), wire(125, 60, 125, 65), flag(125, 60),
    ]);
    const { project: p, notes } = openKicad([{ name: 'flags.kicad_sch', text: sch }]);
    expect(p.sheets[0].wires.map((w) => [w.x1, w.y1, w.x2, w.y2])).toEqual([[100, 63.81, 100, 66.19], [100, 73.81, 100, 78], [120, 60, 125, 60], [125, 60, 125, 65]]);
    expect(nets(p)).toContain('Net-(R1-Pad2): R1.2 R2.1');
    expect(notes.join('\n')).toMatch(/Power flags, left out.*\(4 times\)/);
  });

  it('reads a hole that is not in the middle of its pad, as on hand-soldered transistor footprints', () => {
    // Pad 2 of KiCad's TO-92_HandSolder: the hole at (1.27, -1.27), the copper set off by (0, -0.4). On Q203 of the
    // demo "complex_hierarchy" the part is turned half a turn at (151.765, 123.825).
    const to92 = (ref: string, at: string, a: number): string => `(footprint "complex_hierarchy:TO-92_HandSolder" (layer "F.Cu") (uuid "${id()}") (at ${at})
      (property "Reference" "${ref}" (at 0 -4 0) (layer "F.SilkS") (uuid "${id()}") (effects (font (size 1 1) (thickness 0.15))))
      (attr through_hole)
      (pad "1" thru_hole rect (at 0 0${a ? ` ${a}` : ''}) (size 1.1 1.8) (drill 0.75 (offset 0 0.4)) (layers "*.Cu" "*.Mask") (uuid "${id()}"))
      (pad "2" thru_hole roundrect (at 1.27 -1.27${a ? ` ${a}` : ''}) (size 1.1 1.8) (drill 0.75 (offset 0 -0.4)) (layers "*.Cu" "*.Mask") (roundrect_rratio 0.25) (uuid "${id()}")))`;
    const notes = noting();
    const { board, footprints } = readBoard(readSx(boardOf([to92('Q203', '151.765 123.825 180', 180), to92('Q201', '131.445 115.316', 0)])), notes);
    expect(Object.keys(footprints)).toHaveLength(1);
    const def = footprints['kicad:complex_hierarchy:TO-92_HandSolder'];
    // The pad is where its copper is; the hole says how far it is from the middle.
    expect(def.pads.map((k) => [k.number, k.x, k.y, k.holeX, k.holeY, k.rot])).toEqual([['1', 0, 0.4, undefined, -0.4, undefined], ['2', 1.27, -1.67, undefined, 0.4, undefined]]);
    const q203 = board.components.find((c) => c.ref === 'Q203')!;
    const pad2 = def.pads[1];
    const hole = padHole(q203, pad2)!, copper = placedPads(q203, def)[1];
    // On the sheet of paper: hole at the part less (1.27, -1.27), copper 0.4 further down.
    expect([+(hole.pts[0] + 100).toFixed(4), +(hole.pts[1] + 80).toFixed(4)]).toEqual([150.495, 125.095]);
    expect([+(copper.x + 100).toFixed(4), +(copper.y + 80).toFixed(4)]).toEqual([150.495, 125.495]);
    expect(notes.list).toEqual([]);
    // Between the copper of the two pads there is now the room the footprint was drawn with.
    const gap = primGap(padPrim(q203, def.pads[0]), padPrim(q203, pad2));
    expect(gap).toBeGreaterThan(0.25);
  });

  it('leaves teardrops out instead of taking them for pours', () => {
    const zone = (extra: string): string => `(zone (net 1) (net_name "A") (layer "F.Cu") (uuid "${id()}") ${extra} (hatch full 0.1) (connect_pads yes (clearance 0)) (min_thickness 0.0254)
      (fill yes (thermal_gap 0.5) (thermal_bridge_width 0.5)) (polygon (pts (xy 105 85) (xy 106 85) (xy 106 86))))`;
    const notes = noting();
    const { board } = readBoard(readSx(boardOf([zone('(name "$teardrop_padvia$") (priority 30006) (attr (teardrop (type padvia)))'), zone('')], ['A'])), notes);
    expect(board.zones).toHaveLength(1);
    expect(notes.list).toEqual(['teardrops (the widening of a track where it meets a pad or a via), left out']);
  });

  it('never sets a rule the tracks on the board already break, and opens one board at a time', () => {
    const seg = (y: number, width: number): string => `(segment (start 105 ${y}) (end 110 ${y}) (width ${width}) (layer "F.Cu") (net 1) (uuid "${id()}"))`;
    // Most tracks are 0.3 wide, which becomes the usual width; one is thinner than anything the rules would allow.
    const pcb = boardOf([seg(85, 0.3), seg(87, 0.3), seg(89, 0.09)], ['A']);
    expect(readBoard(readSx(pcb), noting()).board.rules).toMatchObject({ trackWidth: 0.3, minTrackWidth: 0.09 });
    expect(() => openKicad([{ name: 'a.kicad_pcb', text: pcb }, { name: 'b.kicad_pcb', text: pcb }])).toThrow(/2 boards/);
  });

  it('agrees with a real KiCad file: three symbols of KiCad\'s demo "complex_hierarchy", pins on the ends of its wires', () => {
    // Positions, angles and pins as they stand in ampli_ht.kicad_sch of KiCad 9; the wires are the ones drawn there.
    const pin = (type: string, at: string, length: number, name: string, number: string): string => `(pin ${type} line (at ${at}) (length ${length}) (name "${name}" ${'(effects (font (size 1.27 1.27)))'}) (number "${number}" ${'(effects (font (size 1.27 1.27)))'}))`;
    const lib = (name: string, pins: string[]): string => `(symbol "complex_hierarchy:${name}" (exclude_from_sim no) (in_bom yes) (on_board yes) (property "Reference" "X" (at 0 0 0) (effects (font (size 1.27 1.27)))) (property "Value" "${name}" (at 0 0 0) (effects (font (size 1.27 1.27)))) (symbol "${name}_1_1" ${pins.join(' ')}))`;
    const sch = sheetOf(ROOT, 'ampli', [
      lib('MPSA92', [pin('input', '-5.08 0 0', 5.08, 'B', '2'), pin('passive', '2.54 5.08 270', 2.54, 'C', '3'), pin('passive', '2.54 -5.08 90', 2.54, 'E', '1')]),
      lib('CONN_2', [pin('passive', '-8.89 2.54 0', 6.35, 'P1', '1'), pin('passive', '-8.89 -2.54 0', 6.35, 'PM', '2')]),
      lib('R', [pin('passive', '0 3.81 270', 1.27, '~', '1'), pin('passive', '0 -3.81 90', 1.27, '~', '2')]),
    ], [
      placed({ lib: 'complex_hierarchy:MPSA92', ref: 'Q201', value: 'MPSA92', at: [198.12, 83.82, 0], mirror: 'x' }),
      placed({ lib: 'complex_hierarchy:CONN_2', ref: 'P201', value: 'CONN_2', at: [34.29, 53.34, 0], mirror: 'y' }),
      placed({ lib: 'complex_hierarchy:R', ref: 'R202', value: '1K', at: [82.55, 50.8, 270] }),
    ]);
    const { project: p } = openKicad([{ name: 'ampli.kicad_sch', text: sch }]);
    // Wire ends of the real file next to each part.
    const ends = { Q201: [[193.04, 83.82], [200.66, 78.74], [200.66, 88.9]], P201: [[43.18, 50.8], [43.18, 55.88]], R202: [[78.74, 50.8], [86.36, 50.8]] };
    for (const [ref, want] of Object.entries(ends)) {
      const got = p.sheets[0].components.filter((c) => c.ref === ref).flatMap((c) => componentPins(p, c).map((k) => [+k.x.toFixed(4), +k.y.toFixed(4)]));
      expect(got.sort(), ref).toEqual([...want].sort());
    }
    // The base is on the left, where its wire comes from: mirror x does not swap left and right, mirror y does.
    expect(pinAt(p, 'Q201', '2')).toEqual([193.04, 83.82]);
    expect(pinAt(p, 'P201', '1')[0]).toBe(43.18);
  });
});

import { rectOutline } from '../core/geom';
import { newProject } from '../core/project';
import { boardHoles } from '../view3d/assembly';

describe('KiCad: boxes drawn round sections of a sheet', () => {
  const stroke = '(stroke (width 0) (type dash))';
  const rectangle = (x1: number, y1: number, x2: number, y2: number): string => `(rectangle (start ${x1} ${y1}) (end ${x2} ${y2}) ${stroke} (fill (type none)) (uuid "${id()}"))`;
  const text = (words: string, x: number, y: number, size = 1.27): string => `(text "${words}" (exclude_from_sim no) (at ${x} ${y} 0) (effects (font (size ${size} ${size})) (justify left bottom)) (uuid "${id()}"))`;
  const textBox = (words: string, x: number, y: number, w: number, h: number): string =>
    `(text_box "${words}" (exclude_from_sim no) (at ${x} ${y} 0) (size ${w} ${h}) (margins 0.9525 0.9525 0.9525 0.9525) ${stroke} (fill (type none)) (effects (font (size 1.27 1.27)) (justify left top)) (uuid "${id()}"))`;
  const line = (...pts: number[]): string => `(polyline (pts ${Array.from({ length: pts.length / 2 }, (_, i) => `(xy ${pts[i * 2]} ${pts[i * 2 + 1]})`).join(' ')}) ${stroke} (uuid "${id()}"))`;
  const r = (ref: string, x: number, y: number): string => placed({ lib: 'Device:R', ref, value: '1k', at: [x, y] });
  const open = (items: string[]) => openKicad([{ name: 'boxes.kicad_sch', text: sheetOf(ROOT, 'boxes', [LIB.R], items) }]);
  const told = (p: Project) => p.sheets[0].frames.map((f) => ({ title: f.title, ...(f.note ? { note: f.note } : {}), parts: (f.parts ?? []).map((i) => p.sheets[0].components.find((c) => c.id === i)!.ref).sort() }));

  it('makes a frame of a rectangle with the parts inside it, and takes the text at its top for the title', () => {
    const { project: p, notes } = open([
      r('R1', 100, 60), r('R2', 110, 60), r('R9', 200, 60),
      rectangle(90, 50, 125, 75), text('Divider', 91, 53, 2), text('1 % parts', 91, 73),
    ]);
    expect(told(p)).toEqual([{ title: 'Divider', parts: ['R1', 'R2'] }]);
    // The title is the frame's now; the other text stays a note where it was.
    expect(p.sheets[0].texts.map((t) => [t.text, t.x, t.y])).toEqual([['1 % parts', 91, 73]]);
    expect(notes.join('\n')).not.toMatch(/drawings/i);
    // It is a frame like any other: drawn round its parts, wherever they go.
    const box = frameBox(p, p.sheets[0], p.sheets[0].frames[0]);
    expect(box.x1).toBeGreaterThan(90);
    expect(box.x2).toBeLessThan(125);
    expect(box.x1).toBeLessThan(100 - 1.016);
  });

  it('takes a text just above a box for its title as well, and the bigger of two texts', () => {
    const above = open([r('R1', 100, 60), rectangle(90, 50, 125, 75), text('Sensor input', 90, 48.5, 2.5)]);
    expect(told(above.project)).toEqual([{ title: 'Sensor input', parts: ['R1'] }]);
    expect(above.project.sheets[0].texts).toEqual([]);
    // The bigger text is the title, also when a smaller one stands above it.
    const { project: p } = open([r('R1', 100, 65), rectangle(90, 50, 125, 75), text('small print', 91, 52), text('Sensor input', 91, 56, 2.5)]);
    expect(told(p)).toEqual([{ title: 'Sensor input', parts: ['R1'] }]);
    expect(p.sheets[0].texts.map((t) => t.text)).toEqual(['small print']);
    // A text at the bottom of a box is a note, not its title; one beside the box is none of its business.
    const low = open([r('R1', 100, 60), rectangle(90, 50, 125, 75), text('see page 2', 91, 74), text('beside', 130, 52)]);
    expect(told(low.project)).toEqual([{ title: '', parts: ['R1'] }]);
    expect(low.project.sheets[0].texts.map((t) => t.text).sort()).toEqual(['beside', 'see page 2']);
  });

  it('reads a box drawn as four lines, or as one line that comes round, like older files have them', () => {
    const { project: p, notes } = open([
      r('R1', 100, 110), r('R2', 160, 110),
      line(90, 100, 120, 100), line(120, 125, 120, 100), line(120, 125, 90, 125), line(90, 125, 90, 100), text('Old style', 90, 98),
      line(150, 100, 180, 100, 180, 125, 150, 125, 150, 100), text('One stroke', 151, 103),
    ]);
    expect(told(p)).toEqual([{ title: 'Old style', parts: ['R1'] }, { title: 'One stroke', parts: ['R2'] }]);
    expect(notes.join('\n')).not.toMatch(/drawings/i);
  });

  it('reads a text box with parts in it as a frame: its first line the title, the rest what it does', () => {
    const { project: p } = open([r('R3', 160, 60), textBox('Load\\nDraws 10 mA.\\nNever more.', 150, 45, 30, 30)]);
    expect(told(p)).toEqual([{ title: 'Load', note: 'Draws 10 mA. Never more.', parts: ['R3'] }]);
    expect(p.sheets[0].texts).toEqual([]);
  });

  it('keeps a text box without parts as a box with its lines of text in it', () => {
    const { project: p } = open([r('R1', 100, 60), textBox('Remember:\\nuse 1 % resistors', 20, 20, 40, 12)]);
    const [f] = p.sheets[0].frames;
    expect(f).toMatchObject({ title: '', x: 20, y: 20, w: 40, h: 12 });
    expect(f.parts).toBeUndefined();
    const lines = p.sheets[0].texts;
    expect(lines.map((t) => t.text)).toEqual(['Remember:', 'use 1 % resistors']);
    for (const t of lines) {
      expect(t.x).toBeGreaterThan(20);
      expect(t.y).toBeGreaterThan(20);
      expect(t.y).toBeLessThan(32);
    }
    expect(lines[1].y).toBeGreaterThan(lines[0].y + 1.27);
  });

  it('gives a part to the smallest box it lies in, and the box round the boxes what is left', () => {
    const { project: p } = open([
      r('R1', 100, 60), r('R2', 160, 60), r('R5', 170, 110),
      rectangle(85, 40, 190, 130), text('Whole board', 86, 45, 3),
      rectangle(90, 50, 125, 75), text('Left', 91, 53, 2),
      rectangle(150, 50, 185, 75), text('Right', 151, 53, 2),
    ]);
    expect(told(p)).toEqual([{ title: 'Left', parts: ['R1'] }, { title: 'Right', parts: ['R2'] }, { title: 'Whole board', parts: ['R5'] }]);
    expect(p.sheets[0].texts).toEqual([]);
    // No part is in two frames.
    const all = p.sheets[0].frames.flatMap((f) => f.parts ?? []);
    expect(new Set(all).size).toBe(all.length);
  });

  it('keeps a box round nothing as a plain box where it was, and says that other drawings were left out', () => {
    const { project: p, notes } = open([
      r('R1', 100, 60), rectangle(50, 80, 20, 60),
      `(circle (center 30 30) (radius 4) ${stroke} (fill (type none)) (uuid "${id()}"))`, line(10, 10, 40, 10, 40, 15), line(200, 10, 230, 40),
      // A triangle comes round to where it began, and is no box.
      line(60, 10, 80, 10, 70, 25, 60, 10),
    ]);
    const [f] = p.sheets[0].frames;
    expect(p.sheets[0].frames).toHaveLength(1);
    expect(f).toMatchObject({ title: '', x: 20, y: 60, w: 30, h: 20 });
    expect(f.parts).toBeUndefined();
    expect(notes.join('\n')).toMatch(/Drawings on a sheet that are not boxes or text.*left out/);
    expect(notes.filter((n) => /drawings on a sheet/i.test(n))).toHaveLength(1);
    // Each kind by itself is said too: a circle, a line that leads nowhere.
    for (const one of [`(circle (center 30 30) (radius 4) ${stroke} (fill (type none)) (uuid "${id()}"))`, `(arc (start 10 10) (mid 15 5) (end 20 10) ${stroke} (fill (type none)) (uuid "${id()}"))`, line(200, 10, 230, 40)]) {
      const alone = open([r('R1', 100, 60), one]);
      expect(alone.project.sheets[0].frames).toEqual([]);
      expect(alone.notes.join('\n')).toMatch(/Drawings on a sheet/);
    }
  });

  it('does not take the lines of a text box for the title of the box round it', () => {
    const { project: p } = open([r('R1', 100, 70), rectangle(85, 40, 130, 80), textBox('Remember:\\nuse 1 % resistors', 87, 42, 40, 12)]);
    expect(told(p)).toEqual([{ title: '', parts: [] }, { title: '', parts: ['R1'] }]);
    expect(p.sheets[0].texts.map((t) => t.text)).toEqual(['Remember:', 'use 1 % resistors']);
  });

  it('changes nothing about the circuit, and a sheet without boxes has no frames', () => {
    const items = [r('R1', 100, 60), r('R2', 100, 70), wire(100, 63.81, 100, 66.19)];
    const plain = open(items), boxed = open([...items, rectangle(90, 50, 125, 80), text('Pair', 91, 53)]);
    expect(plain.project.sheets[0].frames).toEqual([]);
    expect(nets(boxed.project)).toEqual(nets(plain.project));
    expect(told(boxed.project)).toEqual([{ title: 'Pair', parts: ['R1', 'R2'] }]);
  });
});

describe('a hole that is off the middle of its pad', () => {
  const project = produce(newProject('offset'), (d) => {
    d.board.outline = rectOutline(0, 0, 30, 20, 0);
    d.footprints.OFF = {
      id: 'OFF', name: 'OFF', smd: false, graphics: [],
      pads: [
        { number: '1', type: 'thru', shape: 'rect', x: 0, y: 0.4, w: 1.1, h: 1.8, drill: 0.75, holeY: -0.4 },
        { number: '2', type: 'thru', shape: 'roundrect', x: 1.27, y: -1.67, w: 1.1, h: 1.8, drill: 0.75, holeY: 0.4, rratio: 0.25 },
        // A pad turned 30 degrees, its hole half a millimetre along the pad's own long axis.
        { number: '3', type: 'thru', shape: 'rect', x: 4, y: 0, w: 2.4, h: 1.4, drill: 0.7, holeX: 0.5, rot: 30 },
        { number: '4', type: 'thru', shape: 'circle', x: -4, y: 0, w: 1.6, h: 1.6, drill: 0.8 },
      ],
    };
    d.board.components.push({ id: 'a', ref: 'Q1', value: 'x', footprintId: 'OFF', x: 10, y: 10, rot: 0, side: 'top', padNets: {} });
    d.board.components.push({ id: 'b', ref: 'Q2', value: 'x', footprintId: 'OFF', x: 20, y: 10, rot: 200, side: 'bottom', padNets: {} });
  });
  const holesOf = (p: Project, ref: string): number[][] => {
    const c = p.board.components.find((k) => k.ref === ref)!;
    return p.footprints[c.footprintId].pads.map((pad) => padHole(c, pad)!.pts.map((v) => +v.toFixed(4)));
  };

  it('is drilled where the hole is, not where the middle of the copper is', () => {
    // Q1 at (10, 10), not turned. Pad 3: the middle of the copper at (14, 10), the hole 0.5 along an axis turned 30 degrees counter-clockwise.
    expect(holesOf(project, 'Q1')).toEqual([[10, 10], [11.27, 8.73], [+(14 + 0.5 * Math.cos(Math.PI / 6)).toFixed(4), 9.75], [6, 10]]);
    const drilled = boardHoles(project).map((h) => [+h.x.toFixed(4), +h.y.toFixed(4)]);
    for (const at of [...holesOf(project, 'Q1'), ...holesOf(project, 'Q2')]) expect(drilled).toContainEqual(at);
    // The copper has not moved.
    const q1 = project.board.components[0];
    expect(placedPads(q1, project.footprints.OFF).map((k) => [k.x, k.y])).toEqual([[10, 10.4], [11.27, 8.33], [14, 10], [6, 10]]);
  });

  it('leaves less copper on the side it is nearer to, and the check knows', () => {
    // 1.1 x 1.8 with a 0.75 hole: 0.175 at the sides; in the middle 0.525 above and below, moved by 0.4 only 0.125.
    const rings = runDrc(project).filter((v) => v.code === 'annular').map((v) => v.message);
    expect(rings).toHaveLength(4);
    expect(rings[0]).toMatch(/Q1 pad 1 has a 0\.125 mm copper ring/);
    const centred = produce(project, (d) => {
      for (const pad of d.footprints.OFF.pads) {
        delete pad.holeX;
        delete pad.holeY;
      }
    });
    expect(runDrc(centred).filter((v) => v.code === 'annular')).toEqual([]);
  });

  it('goes to KiCad and comes back in the same place, on the front and on the back', () => {
    const text = exportKicadPcb(project).content;
    // KiCad places a pad by its hole and gives the copper's distance from it.
    expect(text).toContain('(pad "2" thru_hole roundrect (at 1.27 -1.27) (size 1.1 1.8) (drill 0.75 (offset 0 -0.4))');
    const read = readBoard(readSx(text), noting());
    const back: Project = { ...project, footprints: read.footprints, board: read.board };
    for (const ref of ['Q1', 'Q2']) {
      expect(holesOf(back, ref), ref).toEqual(holesOf(project, ref));
      const was = project.board.components.find((c) => c.ref === ref)!, now = back.board.components.find((c) => c.ref === ref)!;
      const at = (p: Project, c: typeof was) => placedPads(c, p.footprints[c.footprintId]).map((k) => [+k.x.toFixed(4), +k.y.toFixed(4)]);
      expect(at(back, now), ref).toEqual(at(project, was));
    }
  });
});
