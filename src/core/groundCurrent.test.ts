// The way back: what goes out on a supply comes back on ground, through the ground pads of the parts it
// went through, and the copper between those has to carry it. Which parts those are, how much each brings,
// and what the board check says. Figures are worked out by hand.
import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import type { DesignRules, PinType, PinUse, Project, SymbolDef, Track, Via, Zone } from './types';
import { neckAmps, trackAmps, viaAmps, widthOn } from './ampacity';
import { copperItems, syncBoard } from './board';
import { addComponent, connectPinToNet } from './build';
import { runDrc } from './drc';
import { rectOutline } from './geom';
import { BIG_PIECE, netCopper, withPourWidths } from './flow';
import { boardHeat, groundParts } from './heat';
import { newProject } from './project';
import { sectionWork } from './section';
import { zoneFills } from './zones';
import { findSymbol } from '../library';
import { SUPPLIES, stepDown, stepUp } from '../examples/supplies';
import { findSwitchers } from './switcher';

const stepDownDiode = SUPPLIES['step-down with a diode'];

type Row = [symbol: string, ref: string, value: string, footprint: string, nets: Record<string, string>, at: [number, number]];
interface Laid {
  currents?: Record<string, number>;
  layers?: 2 | 4;
  rules?: Partial<DesignRules>;
  /** Marks on pins, as REF.PIN. */
  use?: Record<string, PinUse>;
  symbols?: SymbolDef[];
}
type Spot = [number, number];
interface Copper { tracks?: Track[]; vias?: Via[]; zones?: Zone[] }

/** Parts on a board of 100 x 60 mm at the places given, and the copper `lay` puts between their pads. */
function board(rows: Row[], o: Laid, lay: (at: (pad: string) => Spot) => Copper): Project {
  const placed = produce(newProject(), (d) => {
    const sid = d.sheets[0].id;
    for (const s of o.symbols ?? []) d.symbols[s.id] = s;
    rows.forEach(([symbolId, ref, value, footprintId, nets], i) => {
      const c = addComponent(d, sid, { symbolId, ref, value, footprintId, x: 50 + (i % 6) * 40, y: 50 + Math.floor(i / 6) * 40 });
      for (const [pin, net] of Object.entries(nets)) connectPinToNet(d, sid, c.id, pin, net);
      const marks = Object.entries(o.use ?? {}).filter(([k]) => k.startsWith(`${ref}.`));
      if (marks.length) c.pinUse = Object.fromEntries(marks.map(([k, v]) => [k.slice(ref.length + 1), v]));
    });
    d.board.rules = { ...d.board.rules, ...o.rules, netCurrents: o.currents ?? {} };
    d.board.copperLayers = o.layers ?? 2;
    d.board.outline = rectOutline(0, 0, 100, 60, 0);
    syncBoard(d);
    for (const [, ref, , , , at] of rows) Object.assign(d.board.components.find((c) => c.ref === ref)!, { x: at[0], y: at[1], rot: 0 });
  });
  const pads = copperItems(placed);
  const at = (label: string): Spot => {
    const it = pads.find((i) => i.kind === 'pad' && i.label === label);
    if (!it) throw new Error(`no pad ${label}`);
    return [it.x, it.y];
  };
  return produce(placed, (d) => {
    const c = lay(at);
    d.board.tracks = c.tracks ?? [];
    d.board.vias = c.vias ?? [];
    d.board.zones = c.zones ?? [];
  });
}

const line = (id: string, net: string, a: Spot, b: Spot, width: number, layer: Track['layer'] = 'F.Cu'): Track => ({ id, net, layer, width, x1: a[0], y1: a[1], x2: b[0], y2: b[1] });
const hole = (id: string, net: string, at: Spot, drill = 0.3): Via => ({ id, net, x: at[0], y: at[1], dia: drill + 0.3, drill });
const conn = (ref: string, net: string, at: Spot): Row => ['Conn_01x02', ref, net, 'PinHeader_1x02_P2.54', { '1': net, '2': 'GND' }, at];
const thin = (p: Project) => boardHeat(p, copperItems(p)).filter((v) => v.code === 'track-current');
const texts = (p: Project): string[] => thin(p).map((v) => v.message);
/** A chip in a SOT-23-5 whose pins are called what the test says. */
const chip = (id: string, pins: Record<string, [name: string, type?: PinType]>): SymbolDef => {
  const base = findSymbol(newProject(), 'Opamp_SOT23-5')!;
  return { ...base, id, name: id, pins: base.pins.map((p) => ({ ...p, name: pins[p.number]?.[0] ?? `P${p.number}`, type: pins[p.number]?.[1] ?? 'unspecified' })) };
};

/** What the check says about ground, and about anything. */
const back = (p: Project): string[] => texts(p).filter((m) => m.startsWith('GND'));
const returning = (p: Project) => groundParts(p).flatMap((g) => g.parts.map((q) => [q.ref, q.pins.join(' '), Number(q.amps.toFixed(2))]));

describe('the parts a current comes back through', () => {
  /** A supply of 3 A comes in at J1 and goes to pin 5 of a chip by a track of 1 mm; pin 2 of either is ground. */
  const fed = (more: Row[] = [], o: Partial<Laid> = {}, nets: Record<string, string> = { '5': 'RAIL', '2': 'GND' }) => board(
    [conn('J1', 'RAIL', [10, 30]), ['Chip', 'U1', 'X', 'SOT-23-5', nets, [50, 30]], ...more],
    { currents: { RAIL: 3 }, symbols: [chip('Chip', { '5': ['VCC'], '4': ['VOUT'], '2': ['GND', 'power_in'] })], ...o },
    (at) => ({ tracks: [line('t', 'RAIL', at('J1.1'), at('U1.5'), 1)] }),
  );

  it('are the connector it came in by and the chip that uses it up', () => {
    expect(groundParts(fed())).toEqual([{ net: 'GND', parts: [{ ref: 'J1', pins: ['J1.2'], amps: 3 }, { ref: 'U1', pins: ['U1.2'], amps: 3 }] }]);
    // Nothing joins the two ground pads yet: an open connection, which is said elsewhere.
    expect(texts(fed())).toEqual([]);
  });

  it('are not a chip that has a second supply: it may be handing the first one on', () => {
    // Pin 4 on another supply: a power switch, a charger. Its ground pin carries what it uses itself.
    expect(returning(fed([], {}, { '5': 'RAIL', '4': '+5V', '2': 'GND' }))).toEqual([['J1', 'J1.2', 3]]);
    // A pin on a signal is no second supply.
    expect(returning(fed([], {}, { '5': 'RAIL', '4': 'SIG', '2': 'GND' }))).toEqual([['J1', 'J1.2', 3], ['U1', 'U1.2', 3]]);
  });

  it('are several chips together where one part brings their current: nothing says how they share', () => {
    const two = fed([['Chip', 'U2', 'X', 'SOT-23-5', { '5': 'RAIL', '2': 'GND' }, [50, 40]], ['Chip', 'U10', 'X', 'SOT-23-5', { '5': 'RAIL', '2': 'GND' }, [50, 50]]]);
    expect(groundParts(two)[0].parts).toEqual([{ ref: 'J1', pins: ['J1.2'], amps: 3 }, { ref: 'U1+U2+U10', pins: ['U1.2', 'U2.2', 'U10.2'], amps: 3 }]);
    // One of them with a second supply, and nothing is certain of any of them.
    const mixed = fed([['Chip', 'U2', 'X', 'SOT-23-5', { '5': 'RAIL', '4': '+3V3', '2': 'GND' }, [50, 40]]]);
    expect(returning(mixed)).toEqual([['J1', 'J1.2', 3]]);
  });

  it('are not the chips where two parts carry the net\'s current between them: it may never reach a chip', () => {
    const p = fed([conn('J2', 'RAIL', [90, 30])]);
    expect(returning(p)).toEqual([['J1', 'J1.2', 3], ['J2', 'J2.2', 3]]);
    // Unless somebody said of the chip's supply pin that it carries the current: then it comes back through the chip.
    expect(returning(fed([conn('J2', 'RAIL', [90, 30])], { use: { 'U1.5': 'power' } }))).toEqual([['J1', 'J1.2', 3], ['J2', 'J2.2', 3], ['U1', 'U1.2', 3]]);
    // Not through a chip with a second supply, whatever was said of its pin.
    expect(returning(fed([conn('J2', 'RAIL', [90, 30])], { use: { 'U1.5': 'power' } }, { '5': 'RAIL', '4': '+5V', '2': 'GND' }))).toEqual([['J1', 'J1.2', 3], ['J2', 'J2.2', 3]]);
  });

  it('are a fuse or a coil that stands in the way back', () => {
    // The connector's return pin is not called ground: a fuse joins it to ground, and the supply's current comes back through the fuse.
    const p = board(
      [['Conn_01x02', 'J1', 'in', 'PinHeader_1x02_P2.54', { '1': 'RAIL', '2': 'RTN' }, [10, 30]], ['F', 'F1', '5A', 'R_1206', { '1': 'RTN', '2': 'GND' }, [30, 30]], conn('J2', 'RAIL', [70, 30])],
      { currents: { RAIL: 3, RTN: 3 } }, () => ({}),
    );
    expect(returning(p)).toEqual([['F1', 'F1.2', 3], ['J2', 'J2.2', 3]]);
  });

  it('leave out a ground pin that somebody said only measures, and a chip whose supply pin was said to', () => {
    expect(returning(fed([], { use: { 'U1.2': 'sense' } }))).toEqual([['J1', 'J1.2', 3]]);
    expect(returning(fed([], { use: { 'U1.5': 'sense' } }))).toEqual([['J1', 'J1.2', 3]]);
    expect(returning(fed([], { use: { 'J1.2': 'sense' } }))).toEqual([['U1', 'U1.2', 3]]);
  });

  it('take the most of what goes through a connector on its supplies, and nothing below 0.3 A', () => {
    const p = board(
      [['Conn_01x04', 'J1', 'in', 'PinHeader_1x04_P2.54', { '1': 'A', '2': 'B', '3': 'GND', '4': 'GND' }, [10, 30]], conn('J2', 'A', [60, 20]), conn('J3', 'B', [60, 40])],
      { currents: { A: 4, B: 2 } }, () => ({}),
    );
    expect(returning(p)).toEqual([['J1', 'J1.3 J1.4', 4], ['J2', 'J2.2', 4], ['J3', 'J3.2', 2]]);
    expect(returning(produce(p, (d) => { d.board.rules.netCurrents = { A: 0.2, B: 0.25 }; }))).toEqual([]);
  });

  it('are a transistor that switches a load to ground, by its source, and a resistor that measures the current on its way back', () => {
    // Q_NMOS_GSD: 1 gate, 2 source, 3 drain. The load's current goes through the transistor and a resistor of 10 milliohms.
    const p = board(
      [conn('J1', 'LOAD', [10, 30]), ['Q_NMOS_GSD', 'Q1', 'AO3400', 'SOT-23', { '1': 'GATE', '2': 'LOW', '3': 'LOAD' }, [40, 30]], ['R', 'R1', '10m', 'R_1206', { '1': 'LOW', '2': 'GND' }, [60, 30]]],
      { currents: { LOAD: 3, LOW: 3 } }, () => ({}),
    );
    expect(returning(p)).toEqual([['J1', 'J1.2', 3], ['R1', 'R1.2', 3]]);
    // The same resistor from ground to a net that no current is stated for measures nothing that is known.
    expect(returning(produce(p, (d) => { d.board.rules.netCurrents = { LOAD: 3 }; }))).toEqual([['J1', 'J1.2', 3]]);
    // Two of them side by side share it.
    const two = produce(p, (d) => { d.board.components.push({ ...d.board.components.find((k) => k.ref === 'R1')!, id: 'c-R2', ref: 'R2', x: 60, y: 40 }); });
    expect(returning(two)).toEqual([['J1', 'J1.2', 3], ['R1', 'R1.2', 1.5], ['R2', 'R2.2', 1.5]]);
    // The transistor straight to ground.
    const straight = board(
      [conn('J1', 'LOAD', [10, 30]), ['Q_NMOS_GSD', 'Q1', 'AO3400', 'SOT-23', { '1': 'GND', '2': 'GND', '3': 'LOAD' }, [40, 30]]],
      { currents: { LOAD: 3 } }, () => ({}),
    );
    // Its gate is on ground too, and carries nothing.
    expect(returning(straight)).toEqual([['J1', 'J1.2', 3], ['Q1', 'Q1.2', 3]]);
    // A resistor of 10 ohms to ground is a load, not a measure; and a capacitor carries none of it.
    const others = board(
      [conn('J1', 'RAIL', [10, 30]), ['R', 'R1', '10', 'R_1206', { '1': 'RAIL', '2': 'GND' }, [40, 30]], ['C', 'C1', '100u', 'C_1206', { '1': 'RAIL', '2': 'GND' }, [60, 30]]],
      { currents: { RAIL: 3 } }, () => ({}),
    );
    expect(returning(others)).toEqual([['J1', 'J1.2', 3]]);
  });

  it('are a capacitor that stores energy, sharing with its like, and no linear regulator', () => {
    const caps = board(
      [conn('J1', 'RAIL', [10, 30]), ['C', 'C1', '1F 5.5V', 'C_1206', { '1': 'RAIL', '2': 'GND' }, [40, 30]], ['C', 'C2', '1F 5.5V', 'C_1206', { '1': 'RAIL', '2': 'GND' }, [60, 30]]],
      { currents: { RAIL: 3 } }, () => ({}),
    );
    expect(returning(caps)).toEqual([['J1', 'J1.2', 3], ['C1', 'C1.2', 1.5], ['C2', 'C2.2', 1.5]]);
    // Regulator_SOT23-5: 1 VIN, 2 GND, 5 VOUT. What goes in at its input goes out at its output.
    const ldo = board(
      [conn('J1', '+5V', [10, 30]), ['Regulator_SOT23-5', 'U1', 'AP2112K', 'SOT-23-5', { '1': '+5V', '2': 'GND', '3': '+5V', '5': '+3V3' }, [50, 30]], conn('J2', '+3V3', [90, 30])],
      { currents: { '+3V3': 0.6 } }, () => ({}),
    );
    expect(returning(ldo)).toEqual([['J1', 'J1.2', 0.6], ['J2', 'J2.2', 0.6]]);
  });

  it('are where the loop of a switching regulator closes, with the coil\'s current for the time it goes that way', () => {
    const at = (p: Project, ref: RegExp) => groundParts(p)[0].parts.filter((q) => ref.test(q.ref)).map((q) => [q.pins.join(' '), q.amps]);
    // 5 V down to 3.3 V at 2 A: the coil's 2 A go round by ground while the switch is off, 34 % of the time. What
    // warms copper is the effective value: 2 A x the root of 0.34.
    const down = produce(stepDown(), (d) => { d.board.rules.netCurrents = { VBUCK: 2 }; });
    expect(at(down, /^U/)).toEqual([['U1.2', 2 * Math.sqrt(1 - 3.3 / 5)]]);
    // The connectors: 2 A go out, and 2 A x 3.3 V / (5 V x 0.9) come in.
    expect(returning(down)).toEqual([['J2', 'J2.2', 2], ['J1', 'J1.2', 1.47], ['U1', 'U1.2', 1.17]]);
    // Through the pin the loop closes by, not through every pin of the chip that is on ground: here pin 5 is put there too.
    const twoPins = produce(down, (d) => { d.board.components.find((k) => k.ref === 'U1')!.padNets['5'] = 'GND'; });
    expect(at(twoPins, /^U/)).toEqual([['U1.2', 2 * Math.sqrt(1 - 3.3 / 5)]]);
    // With a diode to catch the coil's current, the loop closes through the diode, and the chip's ground pin is quiet.
    const caught = produce(stepDownDiode(), (d) => { d.board.rules.netCurrents = { '+5V': 2 }; });
    expect(at(caught, /^D/)).toEqual([['D1.2', 2 * Math.sqrt(1 - 5 / 12)]]);
    expect(at(caught, /^U/)).toEqual([]);
    // No current stated for the output: nothing is known, and nothing is said of the converter.
    expect(at(produce(stepDown(), (d) => { d.board.rules.netCurrents = { '+5V': 2 }; }), /^U/)).toEqual([]);
    // Stepping up, the switch takes the input's current to ground while it is on. From a battery whose voltage no
    // name says, nothing is known; called +3V7, it is 2 A x 5 V / (3.7 V x 0.9) for 26 % of the time.
    const up = produce(stepUp(), (d) => { d.board.rules.netCurrents = { '+5V': 2 }; });
    expect(at(up, /^U/)).toEqual([]);
    const named = JSON.parse(JSON.stringify(up).replaceAll('"VBAT"', '"+3V7"')) as Project;
    const leg = at(named, /^U/);
    expect(leg).toHaveLength(1);
    expect(leg[0][0]).toBe('U1.2');
    expect(leg[0][1]).toBeCloseTo(((2 * 5) / (3.7 * 0.9)) * Math.sqrt(1 - 3.7 / 5), 6);
  });
});

describe('a switching regulator whose voltages no name says', () => {
  const at = (p: Project, ref: RegExp) => groundParts(p)[0]?.parts.filter((q) => ref.test(q.ref)).map((q) => [q.pins.join(' '), q.amps]) ?? [];
  const renamed = (p: Project, names: Record<string, string>): Project => {
    let text = JSON.stringify(p);
    for (const [from, to] of Object.entries(names)) text = text.replaceAll(`"${from}"`, `"${to}"`);
    return JSON.parse(text) as Project;
  };

  it('is taken at the whole current of its coil, which is the most its loop can carry', () => {
    // 5 V to 3.3 V at 2 A, known by its names: 1.17 A. With the input called after what it is for, the share of
    // the time is not known, and the coil's 2 A are taken.
    const down = produce(stepDown(), (d) => { d.board.rules.netCurrents = { VBUCK: 2 }; });
    expect(at(down, /^U/)).toEqual([['U1.2', 2 * Math.sqrt(1 - 3.3 / 5)]]);
    expect(at(renamed(down, { '+5V': 'VIN_RAW' }), /^U/)).toEqual([['U1.2', 2]]);
    expect(at(renamed(down, { '+3V3': 'VOUT_CLEAN' }), /^U/)).toEqual([['U1.2', 2]]);
    // Whoever lists the parts is told which figure is the most it can be.
    const flagged = (p: Project) => groundParts(p)[0].parts.filter((q) => q.atMost).map((q) => q.ref);
    expect(flagged(renamed(down, { '+5V': 'VIN_RAW' }))).toEqual(['U1']);
    expect(flagged(down)).toEqual([]);
    // With a diode, through the diode.
    const caught = renamed(produce(stepDownDiode(), (d) => { d.board.rules.netCurrents = { '+5V': 2 }; }), { '+5V': 'VOUT', '+12V': 'VIN' });
    expect(at(caught, /^D/)).toEqual([['D1.2', 2]]);
    expect(at(caught, /^U/)).toEqual([]);
    // Nothing where no current is known for the output of one that steps down.
    expect(at(renamed(produce(stepDown(), (d) => { d.board.rules.netCurrents = { '+5V': 2 }; }), { '+5V': 'VIN_RAW' }), /^U/)).toEqual([]);
  });

  it('that steps up carries what goes into it, and one that does either the more of the two', () => {
    // From a battery: the coil carries the battery's current, where that is stated.
    const up = produce(stepUp(), (d) => { d.board.rules.netCurrents = { '+5V': 2, VBAT: 3 }; });
    expect(at(up, /^U/)).toEqual([['U1.2', 3]]);
    // The output's current alone says nothing of the coil's without the voltages.
    expect(at(produce(stepUp(), (d) => { d.board.rules.netCurrents = { '+5V': 2 }; }), /^U/)).toEqual([]);
    const either = SUPPLIES['step-up/down']();
    const sw = findSwitchers(either)[0];
    const both = renamed(produce(either, (d) => { d.board.rules.netCurrents = { [sw.input]: 1.5, [sw.output]: 2.5 }; }), { [sw.input]: 'SRC', [sw.output]: 'DST' });
    const legs = at(both, /^U/);
    expect(legs).toHaveLength(1);
    expect(legs[0][1]).toBe(2.5);
    const other = renamed(produce(either, (d) => { d.board.rules.netCurrents = { [sw.input]: 4, [sw.output]: 2.5 }; }), { [sw.input]: 'SRC', [sw.output]: 'DST' });
    expect(at(other, /^U/)[0][1]).toBe(4);
  });

  it('says in the warning that the figure is the most it can be, and what would make it exact', () => {
    // The chip's ground pin joined to the two connectors by a thin track.
    const down = renamed(produce(stepDown(), (d) => { d.board.rules.netCurrents = { VBUCK: 2 }; }), { '+5V': 'VIN_RAW' });
    const pad = (label: string) => copperItems(down).find((i) => i.label === label)!;
    const wired = produce(down, (d) => {
      for (const [i, far] of ['J1.2', 'J2.2'].entries()) d.board.tracks.push({ id: `g${i}`, net: 'GND', layer: 'B.Cu', width: 0.2, x1: pad('U1.2').x, y1: pad('U1.2').y, x2: pad(far).x, y2: pad(far).y });
      d.board.vias.push({ id: 'gv', net: 'GND', x: pad('U1.2').x, y: pad('U1.2').y, dia: 1.2, drill: 0.8 });
    });
    const said = back(wired).filter((m) => m.includes('U1.2'));
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/^GND: up to 2 A come back through U1\.2, and the copper between it and .* is good for about [\d.]+ A: a track only 0\.20 mm wide\. Make it about [\d.]+ mm wide, or use a copper pour\. U1 is taken at the whole current of its coil, L1: how much of the time that goes round by ground follows from the voltages, and the name of VIN_RAW does not say its own \(a name like \+5V or 12V0 does\)$/);
    // With the voltage in the name the figure is exact, and nothing is added.
    const exact = renamed(wired, { VIN_RAW: '+5V' });
    expect(back(exact).filter((m) => m.includes('U1.2')).every((m) => !m.includes('whole current'))).toBe(true);
    // Both unknown: both are named.
    const neither = renamed(wired, { '+3V3': 'VOUT_CLEAN' });
    expect(back(neither).find((m) => m.includes('U1.2'))).toMatch(/and the names of VIN_RAW and VBUCK do not say theirs/);
  });
});

describe('the copper of the way back', () => {
  /** J1 brings 3 A to the chip U1 by a track of 1 mm; `ground` joins pin 2 of the chip to pin 2 of the connector. */
  const loop = (ground: (at: (pad: string) => Spot) => Copper, o: Partial<Laid> = {}) => board(
    [conn('J1', 'RAIL', [10, 30]), ['Chip', 'U1', 'X', 'SOT-23-5', { '5': 'RAIL', '2': 'GND' }, [50, 30]]],
    { currents: { RAIL: 3 }, symbols: [chip('Chip', { '5': ['VCC'], '2': ['GND', 'power_in'] })], ...o },
    (at) => {
      const c = ground(at);
      return { ...c, tracks: [line('t', 'RAIL', at('J1.1'), [at('U1.5')[0], at('J1.1')[1]], 1), line('t2', 'RAIL', [at('U1.5')[0], at('J1.1')[1]], at('U1.5'), 1), ...(c.tracks ?? [])] };
    },
  );
  const by = (width: number) => loop((at) => ({ tracks: [line('g', 'GND', at('U1.2'), [at('U1.2')[0], at('J1.2')[1] + 6], width), line('g2', 'GND', [at('U1.2')[0], at('J1.2')[1] + 6], [at('J1.2')[0], at('J1.2')[1] + 6], width), line('g3', 'GND', [at('J1.2')[0], at('J1.2')[1] + 6], at('J1.2'), width)] }));

  it('has to carry what the supply does: a thin track back is said like a thin track out', () => {
    expect(trackAmps(newProject().board.rules, 'F.Cu', 0.3)).toBeCloseTo(1.36, 2);
    expect(texts(by(0.3))).toEqual(['GND: up to 3 A come back through U1.2, and the copper between it and J1.2 is good for about 1.4 A: a track only 0.30 mm wide. Make it about 0.90 mm wide, or use a copper pour']);
    expect(texts(by(0.9))).toEqual([]);
    // With 1 A stated it is enough as it is.
    expect(texts(produce(by(0.3), (d) => { d.board.rules.netCurrents = { RAIL: 1 }; }))).toEqual([]);
    // A second, small current that comes back through ground elsewhere makes the 3 A no less.
    const second = board(
      [conn('J1', 'RAIL', [10, 30]), ['Chip', 'U1', 'X', 'SOT-23-5', { '5': 'RAIL', '2': 'GND' }, [50, 30]], conn('J2', 'AUX', [90, 20]), conn('J3', 'AUX', [90, 40])],
      { currents: { RAIL: 3, AUX: 0.5 }, symbols: [chip('Chip', { '5': ['VCC'], '2': ['GND', 'power_in'] })] },
      (at) => ({ tracks: [line('g', 'GND', at('U1.2'), [at('U1.2')[0], at('J1.2')[1] + 6], 0.3), line('g2', 'GND', [at('U1.2')[0], at('J1.2')[1] + 6], [at('J1.2')[0], at('J1.2')[1] + 6], 0.3), line('g3', 'GND', [at('J1.2')[0], at('J1.2')[1] + 6], at('J1.2'), 0.3), line('a', 'GND', at('J2.2'), at('J3.2'), 0.3)] }),
    );
    expect(returning(second).map((q) => q[2])).toEqual([3, 3, 0.5, 0.5]);
    expect(back(second)).toEqual(['GND: up to 3 A come back through U1.2, and the copper between it and J1.2 is good for about 1.4 A: a track only 0.30 mm wide. Make it about 0.90 mm wide, or use a copper pour']);
    const said = boardHeat(by(0.3), copperItems(by(0.3))).filter((v) => v.code === 'track-current');
    expect(said[0]).toMatchObject({ severity: 'warning', layer: 'F.Cu' });
    expect(['g', 'g2', 'g3']).toContain(said[0].ids![0]);
  });

  it('is judged through vias into a pour and through the pour: two vias carry what one does not', () => {
    const ground: Zone = { id: 'z', net: 'GND', layer: 'B.Cu', pts: [2, 2, 98, 2, 98, 58, 2, 58] };
    const down = (count: number) => loop((at) => {
      const [x, y] = at('U1.2');
      return { zones: [ground], tracks: [line('stub', 'GND', [x, y], [x, y + 2], 0.6)], vias: Array.from({ length: count }, (_, i) => hole(`v${i}`, 'GND', [x + (i - (count - 1) / 2) * 0.8, y + 2])) };
    });
    // The connector's pin has a hole and sits in the pour on the back; the chip comes down to it by its vias.
    expect(viaAmps(0.3)).toBeCloseTo(1.9, 1);
    expect(texts(down(1))).toEqual(['GND: up to 3 A come back through U1.2, and the copper between it and J1.2 is good for about 1.9 A: a single via of 0.30 mm. Put 2 vias side by side']);
    expect(texts(down(2))).toEqual([]);
  });

  it('is judged where the pad sits in the fill of its own layer and hangs on a strip of it', () => {
    // A strip of ground on the front from the connector's pin along to the chip, up, and in between the chip's
    // pins to its ground pad: 38.6 mm from the one pad to the other.
    const strip = (w: number) => loop(() => {
      const h = w / 2;
      return { zones: [{ id: 'z', net: 'GND', layer: 'F.Cu', relief: 'none', pts: [9.2, 31.27 - h, 47 - h, 31.27 - h, 47 - h, 30 - h, 49.4, 30 - h, 49.4, 30 + h, 47 + h, 30 + h, 47 + h, 31.27 + h, 9.2, 31.27 + h] } as Zone] };
    });
    // 3 A ask for 0.9 mm. At 0.4 mm and that length the strip carries its share by its width: 3 A x 0.4 / 0.91.
    const wide = widthOn(newProject().board.rules, 'F.Cu', 3);
    expect(neckAmps(1, 1 + 38.6 / 0.8)).toBeLessThan((3 / wide) * 0.4);
    expect(back(strip(0.4))).toEqual([`GND: up to 3 A come back through U1.2, and the copper between it and J1.2 is good for about ${Number(((3 / wide) * 0.4).toPrecision(2))} A: the GND pour on F.Cu, which has only 0.40 mm of copper across there for about 39 mm. It takes about 0.90 mm across in all: widen the copper there, move what cuts into it, or lay a track or vias beside it`]);
    // As wide as a track for 3 A, it is no narrow place but between the chip's pins, which is short.
    expect(back(strip(1.2))).toEqual([]);
  });

  describe('in the fill of a whole layer', () => {
    // A plate of ground on the left with the connector's pin in it, and copper from there to the chip's ground
    // pad. With 150 holes for the vias of a signal the plate has some 6000 corners: the fill of a layer, which is
    // looked into round the pads of the parts in question and nowhere else.
    const holes = (): Via[] => Array.from({ length: 160 }, (_, i): Via => hole(`s${i}`, 'SIG', [3.5 + (i % 8) * 2, 4 + Math.floor(i / 8) * 2.7])).filter((v) => Math.hypot(v.x - 10, v.y - 30) > 3);
    /** The plate, and a strip of `w` from it to the chip's pad, 29.5 mm long. */
    const onStrip = (w: number, vias: Via[]) => loop(() => {
      const h = w / 2;
      return { vias, zones: [{ id: 'z', net: 'GND', layer: 'F.Cu', relief: 'none', pts: [2, 2, 20, 2, 20, 31.27 - h, 47 - h, 31.27 - h, 47 - h, 30 - h, 49.4, 30 - h, 49.4, 30 + h, 47 + h, 30 + h, 47 + h, 31.27 + h, 20, 31.27 + h, 20, 58, 2, 58] } as Zone] };
    });
    /** The plate, a strip of 0.4 mm for 14 mm, and a second plate round the chip. */
    const between = (vias: Via[]) => loop(() => ({ vias, zones: [{ id: 'z', net: 'GND', layer: 'F.Cu', relief: 'none', pts: [2, 2, 20, 2, 20, 31.07, 34, 31.07, 34, 22, 56, 22, 56, 40, 34, 40, 34, 31.47, 20, 31.47, 20, 58, 2, 58] } as Zone] }));
    const corners = (p: Project): number => (zoneFills(p).get('z') ?? []).reduce((n, piece) => n + piece.reduce((m, ring) => m + ring.length / 2, 0), 0);
    const cutUp = (p: Project): number => {
      const before = sectionWork.corners;
      texts(p);
      return sectionWork.corners - before;
    };

    it('finds the strip a pad hangs on, by what of it lies within 8 mm of the pad', () => {
      const small = onStrip(0.4, []), big = onStrip(0.4, holes());
      expect(corners(small)).toBeLessThan(BIG_PIECE);
      expect(corners(big)).toBeGreaterThan(BIG_PIECE);
      // Taken apart whole, the strip is 29.5 mm from the plate to the pad, and carries its share by its width.
      const wide = widthOn(newProject().board.rules, 'F.Cu', 3);
      expect(back(small)).toEqual([`GND: up to 3 A come back through U1.2, and the copper between it and J1.2 is good for about ${Number(((3 / wide) * 0.4).toPrecision(2))} A: the GND pour on F.Cu, which has only 0.40 mm of copper across there for about 30 mm. It takes about 0.90 mm across in all: widen the copper there, move what cuts into it, or lay a track or vias beside it`]);
      // Through the window it is a strip that goes on beyond the rim, 9.3 mm from the pad: 33.1 A over the 23
      // widths to there and one more, which is a little more than its share by its width. How long it is nobody looked.
      const seen = neckAmps(1, 1 + 9.3 / 0.4);
      expect(seen).toBeGreaterThan((3 / wide) * 0.4);
      const said = back(big);
      expect(said).toHaveLength(1);
      const read = /^GND: up to 3 A come back through U1\.2, and the copper between it and J1\.2 is good for about (\S+) A: the GND pour on F\.Cu, which has only 0\.40 mm of copper across there\. It takes about (\S+) mm across in all: /.exec(said[0]);
      expect(Number(read?.[1]) / seen).toBeGreaterThan(0.93);
      expect(Number(read?.[1]) / seen).toBeLessThan(1.07);
      // Wide enough, and nothing is said either way.
      expect(back(onStrip(1.2, []))).toEqual([]);
      const ample = onStrip(1.2, holes());
      expect(back(ample)).toEqual([]);
      // For 10 A the same strip is narrow: what was seen of it for 3 A does not serve.
      expect(back(produce(ample, (d) => { d.board.rules.netCurrents = { RAIL: 10 }; }))).toHaveLength(1);
      // And asked about the connector's pin alone, the strip at the chip is not looked at: other windows, another view.
      const items = copperItems(big), pin = items.filter((i) => i.label === 'J1.2');
      const atChip = (near: typeof items): number => withPourWidths(big, netCopper(big, 'GND', items), 3, near).places.filter((q) => q.neck && q.neck.x > 40 && q.neck.width < 0.41).length;
      expect(atChip(items.filter((i) => i.label === 'J1.2' || i.label === 'U1.2'))).toBeGreaterThan(5);
      expect(atChip(pin)).toBe(0);
      // Asked again while the fill is what it was, also of a copy of the project, nothing is cut up a second time.
      expect(back(big)).toEqual(said);
      expect(cutUp(big)).toBe(0);
      expect(cutUp(produce(big, (d) => { d.name = 'a copy'; }))).toBe(0);
      // And with another fill it costs what the windows hold (the one round the connector's pin takes in a third
      // of this plate), not what the plate does.
      const other = cutUp(produce(big, (d) => { d.board.vias.pop(); }));
      expect(other).toBeGreaterThan(0);
      expect(other).toBeLessThan(corners(big) / 2);
    });

    it('looks through one window where the pads of a part lie close together: the copper between them is there once', () => {
      // The connector has two ground pins 2.54 mm apart in the plate: their windows are one, and the chip's pad
      // has its own. Two pieces are cut up, not three.
      const p = board(
        [['Conn_01x04', 'J1', 'in', 'PinHeader_1x04_P2.54', { '1': 'RAIL', '2': 'RAIL', '3': 'GND', '4': 'GND' }, [10, 30]], ['Chip', 'U1', 'X', 'SOT-23-5', { '5': 'RAIL', '2': 'GND' }, [50, 30]]],
        { currents: { RAIL: 3 }, symbols: [chip('Chip', { '5': ['VCC'], '2': ['GND', 'power_in'] })] },
        (at) => ({
          tracks: [line('t', 'RAIL', at('J1.1'), [at('U1.5')[0], at('J1.1')[1]], 1), line('t2', 'RAIL', [at('U1.5')[0], at('J1.1')[1]], at('U1.5'), 1)],
          vias: holes().filter((v) => Math.hypot(v.x - 10, v.y - 30) > 6),
          zones: [{ id: 'z', net: 'GND', layer: 'F.Cu', relief: 'none', pts: [2, 2, 20, 2, 20, 31.07, 47 - 0.2, 31.07, 47 - 0.2, 29.8, 49.4, 29.8, 49.4, 30.2, 47.2, 30.2, 47.2, 31.47, 20, 31.47, 20, 58, 2, 58] }],
        }),
      );
      expect(corners(p)).toBeGreaterThan(BIG_PIECE);
      expect(returning(p)).toEqual([['J1', 'J1.3 J1.4', 3], ['U1', 'U1.2', 3]]);
      const before = sectionWork.pieces;
      expect(back(p)).toHaveLength(1);
      expect(sectionWork.pieces - before).toBe(2);
    });

    it('counts a track that leads from the pad out of the window into the rest of the fill', () => {
      // The strip of 0.4 mm again, and a track of 1 mm from the chip's pad straight into the plate, far from any
      // window: it starts in the copper that is looked at and ends in the rest of the piece.
      const thin = onStrip(0.4, holes());
      expect(back(thin)).toHaveLength(1);
      expect(back(produce(thin, (d) => { d.board.tracks.push(line('over', 'GND', [48.86, 30], [15, 50], 1)); }))).toEqual([]);
    });

    it('looks on through where two windows reach into each other: the rim is that of both together', () => {
      // The connector's two ground pins in a patch of copper, and a strip of 0.4 mm from it up and away to a plate
      // round the chip. The windows round the two pins together reach 8 mm up from the upper pin: 11.4 mm of strip
      // are seen, 33.1 A / (1 + 11.4 / 0.4), though the window of the lower pin ends 2.5 mm sooner.
      const p = board(
        [['Conn_01x04', 'J1', 'in', 'PinHeader_1x04_P2.54', { '1': 'RAIL', '2': 'RAIL', '3': 'GND', '4': 'GND' }, [10, 30]], ['Chip', 'U1', 'X', 'SOT-23-5', { '5': 'RAIL', '2': 'GND' }, [50, 30]]],
        { currents: { RAIL: 10 }, symbols: [chip('Chip', { '5': ['VCC'], '2': ['GND', 'power_in'] })] },
        () => ({
          vias: Array.from({ length: 160 }, (_, i): Via => hole(`s${i}`, 'SIG', [31.5 + (i % 8) * 3, 4 + Math.floor(i / 8) * 2.7])).filter((v) => Math.hypot(v.x - 50, v.y - 30) > 3.5),
          zones: [{ id: 'z', net: 'GND', layer: 'F.Cu', relief: 'none', pts: [9, 30.5, 11, 30.5, 11, 32.3, 12.3, 32.3, 12.3, 14.8, 30, 14.8, 30, 2, 56, 2, 56, 58, 30, 58, 30, 15.2, 12.7, 15.2, 12.7, 32.7, 11, 32.7, 11, 34.6, 9, 34.6] }],
        }),
      );
      expect(corners(p)).toBeGreaterThan(BIG_PIECE);
      expect(returning(p)).toEqual([['J1', 'J1.3 J1.4', 10], ['U1', 'U1.2', 10]]);
      const seen = neckAmps(1, 1 + 11.4 / 0.4);
      expect(seen).toBeGreaterThan((10 / widthOn(p.board.rules, 'F.Cu', 10)) * 0.4);
      const read = /^GND: up to 10 A come back through U1\.2, and the copper between it and J1 is good for about (\S+) A: the GND pour on F\.Cu, which has only 0\.40 mm of copper across there\. /.exec(back(p)[0]);
      expect(Number(read?.[1]) / seen).toBeGreaterThan(0.93);
      expect(Number(read?.[1]) / seen).toBeLessThan(1.09);
    });

    it('takes a layer\'s fill whole where none of the pads in question lies in it, and looks into another net\'s area on a plane\'s layer', () => {
      // A load switched to ground by a transistor and measured by a resistor: both are small parts on the front,
      // joined by a wide ground track there. The fill of the back, which a via of that track feeds, is nobody's business.
      const p = board(
        [['Conn_01x02', 'J1', 'in', 'PinHeader_1x02_P2.54', { '1': 'LOAD', '2': 'RTN' }, [80, 10]], ['Q_NMOS_GSD', 'Q1', 'AO3400', 'SOT-23', { '1': 'GATE', '2': 'GND', '3': 'LOAD' }, [70, 30]], ['R', 'R1', '10m', 'R_1206', { '1': 'RTN', '2': 'GND' }, [85, 30]]],
        { currents: { LOAD: 3, RTN: 3 } },
        (at) => ({
          tracks: [line('g', 'GND', at('Q1.2'), [at('Q1.2')[0], 36], 1), line('g2', 'GND', [at('Q1.2')[0], 36], [at('R1.2')[0], 36], 1), line('g3', 'GND', [at('R1.2')[0], 36], at('R1.2'), 1)],
          vias: [...holes(), hole('down', 'GND', [at('Q1.2')[0], 36])],
          zones: [{ id: 'z', net: 'GND', layer: 'B.Cu', pts: [2, 2, 98, 2, 98, 58, 2, 58] }],
        }),
      );
      expect(corners(p)).toBeGreaterThan(BIG_PIECE);
      expect(returning(p)).toEqual([['Q1', 'Q1.2', 3], ['R1', 'R1.2', 3]]);
      expect(cutUp(produce(p, (d) => { d.board.vias = d.board.vias.filter((v) => v.id !== 's0'); }))).toBe(0);
      expect(texts(p)).toEqual([]);

      // Inside a board whose first inner layer is a ground plane, the supply has an area of its own on that layer:
      // a plate with the holes, and a strip of 0.4 mm from it to the connector's pin. That is no plane, and the strip
      // is seen through the window round the pin: 16.5 A / (1 + 8 / 0.4) with the copper there is inside.
      const area = board(
        [conn('J1', 'RAIL', [10, 30]), ['Chip', 'U1', 'X', 'SOT-23-5', { '5': 'RAIL', '2': 'GND' }, [50, 30]]],
        { currents: { RAIL: 3 }, layers: 4, symbols: [chip('Chip', { '5': ['VCC'], '2': ['GND', 'power_in'] })] },
        (at) => ({
          tracks: [line('up', 'RAIL', [52, 26], at('U1.5'), 1)],
          vias: [...Array.from({ length: 160 }, (_, i): Via => hole(`s${i}`, 'SIG', [31.5 + (i % 8) * 3, 4 + Math.floor(i / 8) * 2.7])).filter((v) => Math.hypot(v.x - 51, v.y - 28) > 4), hole('r1', 'RAIL', [52, 26]), hole('r2', 'RAIL', [52.8, 26])],
          zones: [
            { id: 'g', net: 'GND', layer: 'In1.Cu', pts: [-1, -1, 101, -1, 101, 61, -1, 61] },
            { id: 'z', net: 'RAIL', layer: 'In1.Cu', relief: 'none', pts: [9, 28.53, 30, 28.53, 30, 2, 56, 2, 56, 58, 30, 58, 30, 28.93, 9, 28.93] },
          ],
        }),
      );
      expect(corners(area)).toBeGreaterThan(BIG_PIECE);
      const said = texts(area).filter((m) => m.startsWith('RAIL'));
      expect(said).toHaveLength(1);
      expect(said[0]).toMatch(/^RAIL: up to 3 A go through J1\.1, and the copper from there to U1 is good for about 0\.[78]\d? A: the RAIL pour on In1\.Cu, which has only 0\.40 mm of copper across there inside the board \(0\.5 oz copper\)\. /);
    });

    it('looks round no pin that sits in a plane inside the board: it has its copper there', () => {
      // Four layers, ground all over the first inner one, and the strip on the front as before. The connector's pin
      // has a hole and sits in the plane: one window, round the chip's pad.
      const p = produce(onStrip(0.4, holes()), (d) => {
        d.board.copperLayers = 4;
        d.board.zones.push({ id: 'plane', net: 'GND', layer: 'In1.Cu', pts: [-1, -1, 101, -1, 101, 61, -1, 61] });
      });
      const before = sectionWork.pieces;
      expect(back(p)).toHaveLength(1);
      expect(sectionWork.pieces - before).toBe(1);
    });

    it('does not see a narrow place that lies further from the pads than that', () => {
      // 14 mm of 0.4 mm between two plates: 33.1 A / (1 + 17.5), too little for 3 A, and said so where the piece is
      // taken apart whole. With the holes it is a layer's fill: the strip is 6 mm beyond the chip's window.
      expect(back(between([]))).toEqual(['GND: up to 3 A come back through U1.2, and the copper between it and J1.2 is good for about 1.8 A: the GND pour on F.Cu, which has only 0.40 mm of copper across there for about 14 mm. It takes about 0.70 mm across in all: widen the copper there, move what cuts into it, or lay a track or vias beside it']);
      expect(corners(between(holes()))).toBeGreaterThan(BIG_PIECE);
      expect(back(between(holes()))).toEqual([]);
    });

    it('takes a plane inside the board whole', () => {
      // Ground on an inner layer all over, with the same holes; the chip comes down to it by two vias.
      const plane = loop((at) => {
        const [x, y] = at('U1.2');
        return { zones: [{ id: 'z', net: 'GND', layer: 'In1.Cu', pts: [-1, -1, 101, -1, 101, 61, -1, 61] }], tracks: [line('stub', 'GND', [x, y], [x, y + 2], 0.6)], vias: [...holes(), hole('v0', 'GND', [x - 0.4, y + 2]), hole('v1', 'GND', [x + 0.4, y + 2])] };
      }, { layers: 4 });
      expect(corners(plane)).toBeGreaterThan(BIG_PIECE);
      expect(cutUp(produce(plane, (d) => { d.board.vias = d.board.vias.filter((v) => v.id !== 's0'); }))).toBe(0);
      expect(texts(plane)).toEqual([]);
      // One via is too few, plane or no plane.
      expect(back(produce(plane, (d) => { d.board.vias = d.board.vias.filter((v) => v.id !== 'v1'); }))).toEqual(['GND: up to 3 A come back through U1.2, and the copper between it and J1.2 is good for about 1.9 A: a single via of 0.30 mm. Put 2 vias side by side']);
    });
  });

  it('holds several chips that share a current to it together, and names them', () => {
    // Two chips on the supply, their ground pins joined by a wide track, and that to the connector by 0.3 mm.
    const p = board(
      [conn('J1', 'RAIL', [10, 30]), ['Chip', 'U1', 'X', 'SOT-23-5', { '5': 'RAIL', '2': 'GND' }, [50, 30]], ['Chip', 'U2', 'X', 'SOT-23-5', { '5': 'RAIL', '2': 'GND' }, [50, 40]]],
      { currents: { RAIL: 3 }, symbols: [chip('Chip', { '5': ['VCC'], '2': ['GND', 'power_in'] })] },
      (at) => ({ tracks: [line('g12', 'GND', at('U1.2'), [at('U1.2')[0] - 3, at('U1.2')[1]], 1), line('g12b', 'GND', [at('U1.2')[0] - 3, at('U1.2')[1]], [at('U2.2')[0] - 3, at('U2.2')[1]], 1), line('g12c', 'GND', [at('U2.2')[0] - 3, at('U2.2')[1]], at('U2.2'), 1), line('g', 'GND', [at('U1.2')[0] - 3, at('U1.2')[1]], [at('J1.2')[0] + 4, at('U1.2')[1]], 0.3), line('gj', 'GND', [at('J1.2')[0] + 4, at('U1.2')[1]], at('J1.2'), 0.3)] }),
    );
    expect(back(p)).toEqual(['GND: up to 3 A come back through U1 and U2, and the copper between them and J1.2 is good for about 1.4 A: a track only 0.30 mm wide. Make it about 0.90 mm wide, or use a copper pour']);
  });

  it('names a part once with all that hangs behind one thin piece, and asks for what those parts bring together', () => {
    // Two loads of 2 A each, a connector apiece, whose ground pins hang together on good copper and come back to
    // the supply's connector by one track of 0.5 mm, good for 2 A: the two bring 4 A, and no more than the 4 A
    // that come in.
    const p = board(
      [['Conn_01x04', 'J1', 'in', 'PinHeader_1x04_P2.54', { '1': 'A', '2': 'B', '3': 'GND', '4': 'GND' }, [10, 30]], conn('J2', 'A', [70, 20]), conn('J3', 'B', [70, 40])],
      { currents: { A: 2, B: 2 } },
      (at) => ({ tracks: [line('a', 'A', at('J1.1'), at('J2.1'), 1), line('b', 'B', at('J1.2'), at('J3.1'), 1), line('g23', 'GND', at('J2.2'), at('J3.2'), 2), line('g', 'GND', at('J3.2'), [at('J1.3')[0] + 3, at('J3.2')[1]], 0.5), line('g1', 'GND', [at('J1.3')[0] + 3, at('J3.2')[1]], at('J1.3'), 0.5)] }),
    );
    expect(returning(p)).toEqual([['J1', 'J1.3 J1.4', 2], ['J2', 'J2.2', 2], ['J3', 'J3.2', 2]]);
    expect(trackAmps(p.board.rules, 'F.Cu', 0.5)).toBeCloseTo(1.97, 1);
    // Each alone would find the track enough; what either side brings together is what has to get across, and no
    // more than the most that any one part carries.
    expect(back(p)).toEqual([]);
    const more = produce(p, (d) => { d.board.rules.netCurrents = { A: 3, B: 3 }; });
    expect(back(more)).toEqual(['GND: up to 3 A come back through J1, and the copper between it and J2.2 and J3.2 is good for about 2 A: a track only 0.50 mm wide. Make it about 0.90 mm wide, or use a copper pour']);
  });

  it('comes out of the board check with everything else, and can be accepted', () => {
    const p = by(0.3);
    const said = runDrc(p).filter((v) => v.code === 'track-current');
    expect(said.map((v) => v.message.slice(0, 40))).toEqual(['GND: up to 3 A come back through U1.2, a']);
  });
});
