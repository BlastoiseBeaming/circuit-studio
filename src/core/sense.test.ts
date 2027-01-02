// A pin that measures a current across a small resistor: which pins those are, and what the board check
// says when the copper of one joins its net somewhere else than at the resistor's own pad. Figures by hand.
import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import type { FootprintDef, PinType, PinUse, Project, SymbolDef, Track, Via, Zone } from './types';
import { copperItems, syncBoard } from './board';
import { addComponent, connectPinToNet } from './build';
import { runDrc } from './drc';
import { rectOutline } from './geom';
import { sensePoints } from './heat';
import { newProject } from './project';
import { SHARED, senseJoints, senseProblems } from './sense';
import { primGap } from './shapes';
import { zoneFills } from './zones';
import { findSymbol } from '../library';

type Row = [symbol: string, ref: string, value: string, footprint: string, nets: Record<string, string>, at: [number, number]];
interface Laid { currents?: Record<string, number>; use?: Record<string, PinUse>; symbols?: SymbolDef[]; footprints?: FootprintDef[]; layers?: 2 | 4 }
type Spot = [number, number];
interface Copper { tracks?: Track[]; vias?: Via[]; zones?: Zone[] }

/** Parts on a board of 100 x 60 mm at the places given, and the copper `lay` puts between their pads. */
function board(rows: Row[], o: Laid, lay: (at: (pad: string) => Spot) => Copper = () => ({})): Project {
  const placed = produce(newProject(), (d) => {
    const sid = d.sheets[0].id;
    for (const s of o.symbols ?? []) d.symbols[s.id] = s;
    for (const f of o.footprints ?? []) d.footprints[f.id] = f;
    rows.forEach(([symbolId, ref, value, footprintId, nets], i) => {
      const c = addComponent(d, sid, { symbolId, ref, value, footprintId, x: 50 + (i % 6) * 40, y: 50 + Math.floor(i / 6) * 40 });
      for (const [pin, net] of Object.entries(nets)) connectPinToNet(d, sid, c.id, pin, net);
      const marks = Object.entries(o.use ?? {}).filter(([k]) => k.startsWith(`${ref}.`));
      if (marks.length) c.pinUse = Object.fromEntries(marks.map(([k, v]) => [k.slice(ref.length + 1), v]));
    });
    d.board.rules = { ...d.board.rules, netCurrents: o.currents ?? {} };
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
const conn = (ref: string, net: string, at: Spot): Row => ['Conn_01x02', ref, net, 'PinHeader_1x02_P2.54', { '1': net, '2': 'GND' }, at];
/** A chip in a SOT-23-5 whose pins are called what the test says. */
const chip = (id: string, pins: Record<string, [name: string, type?: PinType]>): SymbolDef => {
  const base = findSymbol(newProject(), 'Opamp_SOT23-5')!;
  return { ...base, id, name: id, pins: base.pins.map((p) => ({ ...p, name: pins[p.number]?.[0] ?? `P${p.number}`, type: pins[p.number]?.[1] ?? 'unspecified' })) };
};
const AMP = chip('Amp', { '1': ['OUT', 'output'], '2': ['GND', 'power_in'], '3': ['IN+'], '4': ['IN-'], '5': ['VS', 'power_in'] });

/**
 * 3 A come in at J1, go through a measuring resistor of 10 milliohms and leave at J2, by tracks of 1 mm along
 * y = 30: from x = 10 to the middle of pad 1 at 37.04, and from the middle of pad 2 at 42.96 to 80. The pads are
 * 1.32 wide. An amplifier above measures across the resistor with its pins 3 and 4.
 */
const measured = (lay: (at: (pad: string) => Spot) => Track[] = () => [], more: Row[] = [], o: Partial<Laid> = {}, value = '10m', nets: Record<string, string> = { '3': 'IN', '4': 'OUT', '5': '+3V3', '2': 'GND', '1': 'SIG' }): Project =>
  board(
    [conn('J1', 'IN', [10, 31.27]), ['R', 'R1', value, 'R_2512', { '1': 'IN', '2': 'OUT' }, [40, 30]], conn('J2', 'OUT', [80, 31.27]), ['Amp', 'U1', 'INA', 'SOT-23-5', nets, [40, 20]], ...more],
    { currents: { IN: 3, OUT: 3 }, symbols: [AMP], ...o },
    (at) => ({ tracks: [line('in', 'IN', at('J1.1'), at('R1.1'), 1), line('out', 'OUT', at('R1.2'), at('J2.1'), 1), ...lay(at)] }),
  );
const said = (p: Project): string[] => senseProblems(p, copperItems(p)).map((v) => v.message);

/** What a track of this width and length resists with on the outside of the board, ohms: 17.2 nOhm m over 35 um of copper. */
const ohmsOfTrack = (width: number, length: number): number => (1.72e-8 * length * 1e-3) / (width * 1e-3 * 1.378 * 0.0254e-3);

describe('the pins that measure a current across a resistor', () => {
  it('are those of a chip with a pin that measures on either side of a small resistor in the way of a supply', () => {
    expect(sensePoints(measured())).toEqual([
      { net: 'IN', pin: 'U1.3', resistor: 'R1', pad: 'R1.1', ohms: 0.01 },
      { net: 'OUT', pin: 'U1.4', resistor: 'R1', pad: 'R1.2', ohms: 0.01 },
    ]);
  });

  it('are none where the resistor is no measuring resistor: a link of no ohms, more than an ohm, or no value that can be read', () => {
    for (const value of ['0', '0R', '2R2', '10k', 'link']) expect(sensePoints(measured(undefined, [], {}, value)), value).toEqual([]);
    expect(sensePoints(measured(undefined, [], {}, '1R')).length).toBe(2);
    expect(sensePoints(measured(undefined, [], {}, 'R010')).map((q) => q.ohms)).toEqual([0.01, 0.01]);
  });

  it('are none where no current is stated for either side of the resistor', () => {
    expect(sensePoints(measured(undefined, [], { currents: {} }))).toEqual([]);
    expect(sensePoints(measured(undefined, [], { currents: { IN: 0.1, OUT: 0.1 } }))).toEqual([]);
    expect(sensePoints(measured(undefined, [], { currents: { OUT: 3 } })).length).toBe(2);
    // A current stated for some other net of the board says nothing of this resistor.
    expect(sensePoints(measured(undefined, [], { currents: { '+3V3': 3 } }))).toEqual([]);
  });

  it('need the chip to measure on both sides, or the other side to be ground', () => {
    // Only pin 3 on the resistor: a chip that merely looks at the rail.
    expect(sensePoints(measured(undefined, [], {}, '10m', { '3': 'IN', '4': 'OTHER', '5': '+3V3', '2': 'GND', '1': 'SIG' }))).toEqual([]);
    // A resistor in the way back to ground, measured by one pin against ground.
    const low = board(
      [conn('J1', 'RAIL', [10, 30]), ['R', 'R1', '50m', 'R_2512', { '1': 'LOW', '2': 'GND' }, [40, 30]], ['Amp', 'U1', 'INA', 'SOT-23-5', { '3': 'LOW', '5': '+3V3', '2': 'GND' }, [40, 20]]],
      { currents: { LOW: 2 }, symbols: [AMP] },
    );
    expect(sensePoints(low)).toEqual([{ net: 'LOW', pin: 'U1.3', resistor: 'R1', pad: 'R1.1', ohms: 0.05 }]);
    // With its other input on ground: the pin on ground is not asked about (ground is everywhere, and mostly a pour).
    const both = board(
      [conn('J1', 'RAIL', [10, 30]), ['R', 'R1', '50m', 'R_2512', { '1': 'LOW', '2': 'GND' }, [40, 30]], ['Amp', 'U1', 'INA', 'SOT-23-5', { '3': 'LOW', '4': 'GND', '5': '+3V3', '2': 'GND' }, [40, 20]]],
      { currents: { LOW: 2 }, symbols: [AMP] },
    );
    expect(sensePoints(both).map((q) => q.pin)).toEqual(['U1.3']);
  });

  it('are not the supply pin of the chip, nor a pin somebody marked as carrying the current; a pin marked as measuring is one', () => {
    // The amplifier takes its own supply from the measured rail: pin 5, a power input, is no pin that measures.
    const own = measured(undefined, [], {}, '10m', { '3': 'IN', '4': 'OUT', '5': 'IN', '2': 'GND', '1': 'SIG' });
    expect(sensePoints(own).map((q) => q.pin)).toEqual(['U1.3', 'U1.4']);
    expect(sensePoints(measured(undefined, [], { use: { 'U1.3': 'power' } })).map((q) => q.pin)).toEqual([]);
    const marked = measured(undefined, [], { use: { 'U1.5': 'sense' } }, '10m', { '3': 'X', '4': 'OUT', '5': 'IN', '2': 'GND', '1': 'SIG' });
    expect(sensePoints(marked).map((q) => q.pin)).toEqual(['U1.5', 'U1.4']);
  });

  it('belong at the pad of the resistor that is nearest, where it has several on the net', () => {
    // Nothing in the library has two pads on one net; the second chip stands on the other side and gets the same pads.
    const two = measured(undefined, [['Amp', 'U2', 'INA', 'SOT-23-5', { '3': 'IN', '4': 'OUT', '5': '+3V3', '2': 'GND', '1': 'SIG2' }, [40, 40]]]);
    expect(sensePoints(two).map((q) => `${q.pin}>${q.pad}`)).toEqual(['U1.3>R1.1', 'U1.4>R1.2', 'U2.3>R1.1', 'U2.4>R1.2']);
  });
});

describe('a pin that measures, joined to its net', () => {
  it('at the pad of the resistor by a track of its own is as it should be', () => {
    const p = measured((at) => [line('a', 'IN', at('U1.3'), at('R1.1'), 0.2), line('b', 'OUT', at('U1.4'), at('R1.2'), 0.2)]);
    expect(senseJoints(p, copperItems(p))).toEqual([]);
    expect(said(p)).toEqual([]);
  });

  it('on the track of the current some way before the pad measures that copper too, and the check says how much', () => {
    // Pin 3 comes onto the 1 mm track from J1 at x = 30, slanting: its middle line is in the copper of that track,
    // within half a millimetre of y = 30, from x = 30 + 0.5 * 8.86 / 9.05 = 30.49 on. The pad of R1 begins at
    // 37.04 - 0.66 = 36.38: 5.89 mm of track are measured with the resistor, 2.9 milliohms beside its 10.
    const p = measured((at) => [line('a', 'IN', at('U1.3'), [30, 30], 0.2), line('b', 'OUT', at('U1.4'), at('R1.2'), 0.2)]);
    const [j, ...more] = senseJoints(p, copperItems(p));
    expect(more).toEqual([]);
    expect(j.point.pin).toBe('U1.3');
    expect(j.pour).toBe(false);
    expect(Math.abs(j.length - 5.89)).toBeLessThan(0.05);
    expect(j.ohms).toBeCloseTo(ohmsOfTrack(1, j.length), 9);
    expect(ohmsOfTrack(1, 5.89)).toBeCloseTo(0.002894, 5);
    expect(Math.hypot(j.x - 30.49, j.y - 30)).toBeLessThan(0.05);
    expect(j.item.id).toBe('in');
    expect(said(p)).toEqual([expect.stringMatching(/^U1\.3 measures the current through R1 by the voltage across it, and its copper joins IN about 5\.9 mm of track before the pad of the resistor: about 2\.9 mΩ of copper that the current goes through are measured with the 10 mΩ of R1, which reads up to 29 % too much\. Lead it to R1\.1 by a track of its own that joins nothing else of IN on the way$/)]);
    const [v] = runDrc(p).filter((q) => q.code === 'sense-point');
    expect(v.severity).toBe('warning');
    expect(v.ids).toEqual([p.board.components.find((k) => k.ref === 'U1')!.id, p.board.components.find((k) => k.ref === 'R1')!.id]);
    expect([Math.round(v.x! * 10) / 10, v.y, v.layer]).toEqual([30.5, 30, 'F.Cu']);
  });

  it('goes by the part whose current it shares most copper with, whichever comes first', () => {
    // A second connector feeds the resistor from below, by a track of its own that ends in the pad's middle. The pin
    // is on the track from J1 as before, 5.89 mm before the pad. With what comes in below it shares nothing: its
    // way to that connector leads over the pad. (The connector below is the first part of the net that is asked.)
    const p = board(
      [conn('J0', 'IN', [37.04, 39.27]), conn('J1', 'IN', [10, 31.27]), ['R', 'R1', '10m', 'R_2512', { '1': 'IN', '2': 'OUT' }, [40, 30]], conn('J2', 'OUT', [80, 31.27]), ['Amp', 'U1', 'INA', 'SOT-23-5', { '3': 'IN', '4': 'OUT', '5': '+3V3', '2': 'GND', '1': 'SIG' }, [40, 20]]],
      { currents: { IN: 3, OUT: 3 }, symbols: [AMP] },
      (at) => ({ tracks: [line('below', 'IN', at('J0.1'), at('R1.1'), 1), line('in', 'IN', at('J1.1'), at('R1.1'), 1), line('out', 'OUT', at('R1.2'), at('J2.1'), 1), line('a', 'IN', at('U1.3'), [30, 30], 0.2), line('b', 'OUT', at('U1.4'), at('R1.2'), 0.2)] }),
    );
    const [j, ...more] = senseJoints(p, copperItems(p));
    expect(more).toEqual([]);
    expect(Math.abs(j.length - 5.89)).toBeLessThan(0.05);
    expect(j.item.id).toBe('in');
    // On the track from below instead, 5 mm under the pad's middle, 3.35 under its rim: the other way round.
    const q = board(
      [conn('J0', 'IN', [37.04, 39.27]), conn('J1', 'IN', [10, 31.27]), ['R', 'R1', '10m', 'R_2512', { '1': 'IN', '2': 'OUT' }, [40, 30]], conn('J2', 'OUT', [80, 31.27]), ['Amp', 'U1', 'INA', 'SOT-23-5', { '3': 'IN', '4': 'OUT', '5': '+3V3', '2': 'GND', '1': 'SIG' }, [30, 40]]],
      { currents: { IN: 3, OUT: 3 }, symbols: [AMP] },
      (at) => ({ tracks: [line('below', 'IN', at('J0.1'), at('R1.1'), 1), line('in', 'IN', at('J1.1'), at('R1.1'), 1), line('out', 'OUT', at('R1.2'), at('J2.1'), 1), line('a', 'IN', at('U1.3'), [37.04, 35], 0.2)] }),
    );
    const [k, ...rest] = senseJoints(q, copperItems(q));
    expect(rest.map((v) => v.point.pin)).toEqual([]);
    expect(k.item.id).toBe('below');
    expect(Math.abs(k.length - (5 - 1.65))).toBeLessThan(0.6);
  });

  it('says nothing of copper that adds less than a fiftieth to the resistor', () => {
    // 0.2 milliohms are a fiftieth of 10: that is 0.41 mm of the 1 mm track. The joint is at 36.38 - d.
    const joined = (d: number) => measured((at) => [line('a1', 'IN', at('U1.3'), [36.38 - d, 24], 0.2), line('a2', 'IN', [36.38 - d, 24], [36.38 - d, 30], 0.2), line('b', 'OUT', at('U1.4'), at('R1.2'), 0.2)]);
    expect(ohmsOfTrack(1, 0.407)).toBeCloseTo(SHARED * 0.01, 6);
    expect(said(joined(0.25))).toEqual([]);
    expect(senseJoints(joined(0.25), copperItems(joined(0.25))).map((j) => j.point.pin)).toEqual(['U1.3']);
    expect(said(joined(0.6)).length).toBe(1);
    // The same copper beside a resistor of 50 milliohms is a hundredth of it.
    const big = measured((at) => [line('a1', 'IN', at('U1.3'), [35.78, 24], 0.2), line('a2', 'IN', [35.78, 24], [35.78, 30], 0.2), line('b', 'OUT', at('U1.4'), at('R1.2'), 0.2)], [], {}, '50m');
    expect(said(big)).toEqual([]);
  });

  it('may have a capacitor, a test point and another pin that measures on its own track', () => {
    const p = measured(
      (at) => [
        line('a', 'IN', at('U1.3'), at('R1.1'), 0.2), line('b', 'OUT', at('U1.4'), at('R1.2'), 0.2),
        // A filter capacitor between the two lines, a second amplifier on them, and a test point on one.
        line('c1', 'IN', at('C1.1'), at('U1.3'), 0.2), line('c2', 'OUT', at('C1.2'), at('U1.4'), 0.2),
        line('d1', 'IN', at('U2.3'), at('U1.3'), 0.2), line('d2', 'OUT', at('U2.4'), at('U1.4'), 0.2),
        line('e', 'IN', at('TP1.1'), at('U2.3'), 0.2),
      ],
      [
        ['C', 'C1', '100n', 'C_0603', { '1': 'IN', '2': 'OUT' }, [40, 24]],
        ['Amp', 'U2', 'INA', 'SOT-23-5', { '3': 'IN', '4': 'OUT', '5': '+3V3', '2': 'GND', '1': 'SIG2' }, [40, 12]],
        ['TestPoint', 'TP1', 'TP', 'PinHeader_1x01_P2.54', { '1': 'IN' }, [30, 12]],
      ],
    );
    expect(sensePoints(p).length).toBe(4);
    expect(senseJoints(p, copperItems(p))).toEqual([]);
  });

  it('on the pad of another part the current goes through measures all the copper between', () => {
    // Pin 3 is led to the connector's own pin: the whole track from there to the resistor is measured.
    const p = measured((at) => [line('a', 'IN', at('U1.3'), at('J1.1'), 0.2), line('b', 'OUT', at('U1.4'), at('R1.2'), 0.2)]);
    const [j] = senseJoints(p, copperItems(p));
    // The thin track slants down to the connector's pin and comes into the copper of the 1 mm track where it is
    // within half a millimetre of y = 30: at x = 10 + 0.5 * 28.86 / 9.05 = 11.59. From there to where the pad of
    // the resistor begins, 36.38: 24.79 mm, 12.2 milliohms. (The half millimetre across to the middle of the wide
    // track is on the pin's way to the pad and on its way to the connector alike, and no part of the current's.)
    expect(Math.abs(j.length - 24.79)).toBeLessThan(0.05);
    expect(Math.abs(j.ohms - ohmsOfTrack(1, 24.79))).toBeLessThan(0.00002);
    expect(Math.hypot(j.x - 11.59, j.y - 30)).toBeLessThan(0.05);
    expect(said(p)[0]).toMatch(/about 25 mm of track before the pad of the resistor: about 12 mΩ of copper that the current goes through are measured with the 10 mΩ of R1, which reads up to 12\d % too much/);
  });

  it('beside the track of the current for its last stretch shares that track from where the two come together', () => {
    // The pin's own track comes down to y = 29.3 at x = 33 and runs on to the pad's middle, into the copper of the
    // 1 mm track beside it: its middle line is within half a millimetre of y = 30 from x = 33 + 4.04 * 0.2 / 0.7 = 34.15
    // on. From there the current's own track is the way of least resistance: half a millimetre across to its middle
    // and 2.23 mm along it, 1.1 milliohms, where the thin track itself would be 5.5. The 2.23 mm are what is shared.
    const p = measured((at) => [line('a1', 'IN', at('U1.3'), [33, 29.3], 0.2), line('a2', 'IN', [33, 29.3], at('R1.1'), 0.2), line('b', 'OUT', at('U1.4'), at('R1.2'), 0.2)]);
    const [j, ...more] = senseJoints(p, copperItems(p));
    expect(more).toEqual([]);
    expect(Math.abs(j.length - 2.23)).toBeLessThan(0.06);
    expect(Math.abs(j.ohms - ohmsOfTrack(1, 2.23))).toBeLessThan(0.00003);
    expect(ohmsOfTrack(0.2, 2.23)).toBeCloseTo(0.00548, 5);
    expect(Math.hypot(j.x - 34.15, j.y - 30)).toBeLessThan(0.1);
    expect(j.item.id).toBe('in');
    expect(said(p).length).toBe(1);
    // A piece of track that hangs on the pin's track before that and ends blind is no way the current comes by:
    // nothing changes. (It leaves the second piece of the pin's track 0.45 mm along it, before the wide track comes
    // on, and runs beside the first piece, 0.2 mm from it: it touches nothing else, the wide track neither.)
    const cap = measured((at) => [line('a1', 'IN', at('U1.3'), [33, 29.3], 0.2), line('a2', 'IN', [33, 29.3], at('R1.1'), 0.2), line('b', 'OUT', at('U1.4'), at('R1.2'), 0.2), line('c', 'IN', [33.45, 29.378], [34.6, 27.74], 0.2)]);
    const piece = (id: string) => copperItems(cap).find((i) => i.id === id)!;
    expect(primGap(piece('c').prim, piece('a1').prim)).toBeGreaterThan(0.2);
    expect(primGap(piece('c').prim, piece('in').prim)).toBeGreaterThan(0.02);
    expect(primGap(piece('c').prim, piece('a2').prim)).toBeLessThan(0);
    const [k, ...rest] = senseJoints(cap, copperItems(cap));
    expect(rest).toEqual([]);
    expect(k.length).toBeCloseTo(j.length, 9);
    expect([k.x, k.y]).toEqual([j.x, j.y]);
  });

  it('may meet the track of the current on the pad itself, from any side, and a hair before it', () => {
    // From the far side, and from right above: each ends in the pad's middle, where the 1 mm track ends too.
    for (const from of [[39.5, 30], [37.04, 26], [37.04, 33]] as Spot[]) {
      const p = measured((at) => [line('a1', 'IN', at('U1.3'), from, 0.2), line('a2', 'IN', from, at('R1.1'), 0.2), line('b', 'OUT', at('U1.4'), at('R1.2'), 0.2)]);
      expect(senseJoints(p, copperItems(p)), String(from)).toEqual([]);
    }
    // The current comes by a track of 2.4 mm whose round end stands out past the pad on every side; the pin's track
    // comes into it 0.54 mm before the pad, from the far side. None of the current goes through that end: it is
    // across it that the pin's way leads, to the middle of the pad, and on to the connector as well.
    const wide = board(
      [conn('J1', 'IN', [10, 31.27]), ['R', 'R1', '10m', 'R_2512', { '1': 'IN', '2': 'OUT' }, [40, 30]], ['Amp', 'U1', 'INA', 'SOT-23-5', { '3': 'IN', '4': 'OUT', '5': '+3V3', '2': 'GND', '1': 'SIG' }, [40, 20]]],
      { currents: { IN: 3, OUT: 3 }, symbols: [AMP] },
      (at) => ({ tracks: [line('in', 'IN', at('J1.1'), at('R1.1'), 2.4), line('a1', 'IN', at('U1.3'), [39.5, 30], 0.2), line('a2', 'IN', [39.5, 30], at('R1.1'), 0.2)] }),
    );
    expect(senseJoints(wide, copperItems(wide))).toEqual([]);
    expect(said(wide)).toEqual([]);
  });

  it('counts the vias the current goes through on the way, by the wall of their holes', () => {
    // The current comes along the back of the board and up through one via, 4 mm before the pad's middle.
    const p = board(
      [conn('J1', 'IN', [10, 31.27]), ['R', 'R1', '10m', 'R_2512', { '1': 'IN', '2': 'OUT' }, [40, 30]], ['Amp', 'U1', 'INA', 'SOT-23-5', { '3': 'IN', '4': 'OUT', '5': '+3V3', '2': 'GND', '1': 'SIG' }, [40, 20]]],
      { currents: { IN: 3, OUT: 3 }, symbols: [AMP] },
      (at) => ({
        tracks: [line('back', 'IN', at('J1.1'), [33.04, 30], 1, 'B.Cu'), line('up', 'IN', [33.04, 30], at('R1.1'), 1), line('a', 'IN', at('U1.3'), at('J1.1'), 0.2)],
        vias: [{ id: 'v', net: 'IN', x: 33.04, y: 30, dia: 0.6, drill: 0.3 }],
      }),
    );
    const [j] = senseJoints(p, copperItems(p));
    // The wall of a 0.3 mm hole through 1.6 mm of board, 18 um thick: 1.62 milliohms.
    const via = (1.72e-8 * 1.6e-3) / (Math.PI * 0.3e-3 * 18e-6);
    expect(via).toBeCloseTo(0.001622, 5);
    expect(p.board.thickness).toBe(1.6);
    // 23.04 mm on the back less the 0.85 on the connector's pad and the 0.3 in the copper of the via, and 4 mm on
    // the front less the 0.3 in the via and the 0.66 on the resistor's pad: the via itself counts by its hole.
    expect(Math.abs(j.length - (23.04 - 0.85 - 0.3 + 4 - 0.3 - 0.66))).toBeLessThan(0.1);
    expect(j.ohms).toBeCloseTo(ohmsOfTrack(1, j.length) + via, 9);
  });

  it('in a pour of its net instead of at the pad is said without a figure: what a pour drops is not worked out', () => {
    const zone: Zone = { id: 'z', net: 'IN', layer: 'F.Cu', pts: [5, 26, 38, 26, 38, 34, 5, 34] } as Zone;
    const p = board(
      [conn('J1', 'IN', [10, 31.27]), ['R', 'R1', '10m', 'R_2512', { '1': 'IN', '2': 'OUT' }, [40, 30]], ['Amp', 'U1', 'INA', 'SOT-23-5', { '3': 'IN', '4': 'OUT', '5': '+3V3', '2': 'GND', '1': 'SIG' }, [40, 20]]],
      { currents: { IN: 3, OUT: 3 }, symbols: [AMP] },
      (at) => ({ tracks: [line('a', 'IN', at('U1.3'), [30, 28], 0.2)], zones: [zone] }),
    );
    const [j] = senseJoints(p, copperItems(p));
    expect([j.point.pin, j.pour, j.ohms]).toEqual(['U1.3', true, 0]);
    expect(said(p)).toEqual(['U1.3 measures the current through R1 by the voltage across it, and its copper joins the IN pour, not the pad of the resistor: what the pour drops between the two is measured with the resistor. Lead it to R1.1 by a track of its own that joins nothing else of IN on the way']);
    // Led to the pad itself, which lies in the pour, it still is in the pour all the way: a pour has no track of one's own.
    const atPad = produce(p, (d) => { d.board.tracks = [line('a', 'IN', [38.86, 20.95], [37.04, 30], 0.2)]; });
    expect(said(atPad).length).toBe(1);
    // A patch of the net's copper round the pad that nothing else of the net lies in is the pad, a little larger:
    // a pour is what hangs on it, and on this one nothing does.
    const patch = produce(atPad, (d) => { d.board.zones = [{ ...zone, pts: [35.5, 26.5, 38.4, 26.5, 38.4, 33, 35.5, 33] }]; });
    expect(senseJoints(patch, copperItems(patch))).toEqual([]);
    // And a patch on the pin's own track, half way to the pad, that the current comes nowhere near: the pin's own copper still.
    const own = produce(measured((at) => [line('a1', 'IN', at('U1.3'), [38.86, 25], 0.2), line('a2', 'IN', [38.86, 25], at('R1.1'), 0.2), line('b', 'OUT', at('U1.4'), at('R1.2'), 0.2)]), (d) => {
      d.board.zones = [{ ...zone, pts: [37.9, 24, 39.9, 24, 39.9, 26, 37.9, 26] }];
    });
    expect(zoneFills(own).get('z')?.length).toBe(1);
    expect(senseJoints(own, copperItems(own))).toEqual([]);
  });

  it('counts each piece of the current\'s track at its own width, and the step from one onto the next at the wider', () => {
    // The track of the current is 1 mm wide as far as x = 33 and 0.4 mm from there to the pad. The pin comes onto
    // it at x = 30 as at first: its middle line is in the copper of the wide piece from 30.49 on.
    // On the pin's way to the pad the wide piece is left where the copper of the thin one begins, 0.2 mm before
    // its end, and those 0.2 mm across to the thin piece's first point count at the wider width: 2.31 + 0.2 mm
    // at 1 mm and 3.38 mm at 0.4. The current's own way from the pad is left where the copper of the wide piece
    // begins, half a millimetre after the thin piece's first point: 2.88 mm at 0.4, and 0.5 + 2.51 at 1 mm. What
    // is shared is the mean of the two, 5.89 mm either way.
    const p = board(
      [conn('J1', 'IN', [10, 31.27]), ['R', 'R1', '10m', 'R_2512', { '1': 'IN', '2': 'OUT' }, [40, 30]], conn('J2', 'OUT', [80, 31.27]), ['Amp', 'U1', 'INA', 'SOT-23-5', { '3': 'IN', '4': 'OUT', '5': '+3V3', '2': 'GND', '1': 'SIG' }, [40, 20]]],
      { currents: { IN: 3, OUT: 3 }, symbols: [AMP] },
      (at) => ({ tracks: [line('wide', 'IN', at('J1.1'), [33, 30], 1), line('thin', 'IN', [33, 30], at('R1.1'), 0.4), line('out', 'OUT', at('R1.2'), at('J2.1'), 1), line('a', 'IN', at('U1.3'), [30, 30], 0.2), line('b', 'OUT', at('U1.4'), at('R1.2'), 0.2)] }),
    );
    const [j, ...more] = senseJoints(p, copperItems(p));
    expect(more).toEqual([]);
    expect(Math.abs(j.length - 5.89)).toBeLessThan(0.05);
    const there = ohmsOfTrack(1, 2.31 + 0.2) + ohmsOfTrack(0.4, 3.38), back = ohmsOfTrack(0.4, 2.88) + ohmsOfTrack(1, 0.5 + 2.51);
    expect(there).toBeCloseTo(0.005386, 5);
    expect(back).toBeCloseTo(0.005018, 5);
    expect(Math.abs(j.ohms - (there + back) / 2)).toBeLessThan(0.00003);
  });

  it('takes a track for the pour only as far as it lies in it: a patch round the connector does not shorten what is shared', () => {
    // The pin on the track of the current 5.89 mm before the pad, as at first, and a patch of the net's copper round
    // the connector's pin, 6 mm square: the track from there to the resistor lies in it for 3 mm and is track for
    // the other 24. (Taken for the pour all along, that track would cost the current nothing, and half of what is
    // shared would be gone.)
    const p = produce(measured((at) => [line('a', 'IN', at('U1.3'), [30, 30], 0.2), line('b', 'OUT', at('U1.4'), at('R1.2'), 0.2)]), (d) => {
      d.board.zones = [{ id: 'z', net: 'IN', layer: 'F.Cu', pts: [7, 27, 13, 27, 13, 33, 7, 33] } as Zone];
    });
    expect(zoneFills(p).get('z')?.length).toBe(1);
    const [j, ...more] = senseJoints(p, copperItems(p));
    expect(more).toEqual([]);
    expect(j.pour).toBe(false);
    expect(Math.abs(j.length - 5.89)).toBeLessThan(0.05);
    expect(j.ohms).toBeCloseTo(ohmsOfTrack(1, j.length), 9);
    // With the pin's own track led into that patch instead, it is in the pour the current comes through: said so,
    // and the 23.4 mm of track from the patch to the resistor besides.
    const inIt = produce(p, (d) => { d.board.tracks = d.board.tracks.map((t) => (t.id === 'a' ? { ...t, x2: 12, y2: 28 } : t)); });
    const [k, ...rest] = senseJoints(inIt, copperItems(inIt));
    expect(rest).toEqual([]);
    expect(k.pour).toBe(true);
    expect(Math.abs(k.length - (36.38 - 13))).toBeLessThan(0.1);
    expect(said(inIt)[0]).toMatch(/joins the IN pour, not the pad of the resistor: what the pour drops between the two is measured with the resistor, and about 1[12] mΩ of track and vias besides\./);
    // A patch that the track of the current merely runs through, from x = 20 to 24 (its middle lies in it, neither
    // end does), and the pin on that track at x = 16, before the patch: shared are the 4 mm of track up to the
    // patch, the patch, and the 12.38 mm from it to the pad.
    const through = produce(measured((at) => [line('a1', 'IN', at('U1.3'), [16, 26], 0.2), line('a2', 'IN', [16, 26], [16, 30], 0.2), line('b', 'OUT', at('U1.4'), at('R1.2'), 0.2)]), (d) => {
      d.board.zones = [{ id: 'z', net: 'IN', layer: 'F.Cu', pts: [20, 28, 24, 28, 24, 32, 20, 32] } as Zone];
    });
    expect(zoneFills(through).get('z')?.length).toBe(1);
    const [m, ...others] = senseJoints(through, copperItems(through));
    expect(others).toEqual([]);
    expect(m.pour).toBe(true);
    expect(Math.abs(m.length - (4 + 36.38 - 24))).toBeLessThan(0.15);
  });

  it('counts a chip as somewhere the current goes where the check does: with one part and chips alone on the net', () => {
    // Behind the resistor the current goes to a chip's supply pin and nowhere else; pin 4 is joined at that pin.
    const load: Row = ['Chip', 'U9', 'X', 'SOT-23-5', { '5': 'OUT', '2': 'GND' }, [70, 30]];
    const CHIP = chip('Chip', { '5': ['VCC', 'power_in'], '2': ['GND', 'power_in'] });
    const lay = (to: 'U9.5' | 'R1.2') => board(
      [conn('J1', 'IN', [10, 31.27]), ['R', 'R1', '10m', 'R_2512', { '1': 'IN', '2': 'OUT' }, [40, 30]], ['Amp', 'U1', 'INA', 'SOT-23-5', { '3': 'IN', '4': 'OUT', '5': '+3V3', '2': 'GND', '1': 'SIG' }, [40, 20]], load],
      { currents: { IN: 3, OUT: 3 }, symbols: [AMP, CHIP] },
      (at) => ({ tracks: [line('in', 'IN', at('J1.1'), at('R1.1'), 1), line('out', 'OUT', at('R1.2'), at('U9.5'), 1), line('a', 'IN', at('U1.3'), at('R1.1'), 0.2), line('b', 'OUT', at('U1.4'), at(to), 0.2)] }),
    );
    expect(said(lay('R1.2'))).toEqual([]);
    expect(said(lay('U9.5'))).toEqual([expect.stringMatching(/^U1\.4 measures the current through R1 .* Lead it to R1\.2 by a track of its own/)]);
  });

  it('is not asked about while it is not joined to the resistor at all', () => {
    const p = measured((at) => [line('a', 'IN', at('U1.3'), [38.86, 24], 0.2)]);
    expect(senseJoints(p, copperItems(p))).toEqual([]);
  });

  it('has for its own what hangs on the rest by one place, though it be two little pieces side by side at the pin', () => {
    // From the pin two ways to (38.5, 23), which come together there, and one track from there on.
    const loop = (to: Spot) => measured((at) => [
      line('p1', 'IN', at('U1.3'), [38.5, 23], 0.2), line('p2', 'IN', at('U1.3'), [39.4, 22], 0.2), line('p3', 'IN', [39.4, 22], [38.5, 23], 0.2),
      line('a', 'IN', [38.5, 23], to, 0.2), line('b', 'OUT', at('U1.4'), at('R1.2'), 0.2),
    ]);
    expect(senseJoints(loop([37.04, 30]), copperItems(loop([37.04, 30])))).toEqual([]);
    // Led onto the track of the current at x = 30 instead, it comes into its copper at x = 30 + 0.5 * 8.5 / 7 = 30.61
    // and shares the 5.77 mm from there, as without the two ways.
    const [j, ...more] = senseJoints(loop([30, 30]), copperItems(loop([30, 30])));
    expect(more).toEqual([]);
    expect(Math.abs(j.length - 5.77)).toBeLessThan(0.05);
    expect(Math.hypot(j.x - 30.61, j.y - 30)).toBeLessThan(0.05);
  });

  it('counts a via for its hole only where the way changes layer in it', () => {
    // The current comes by two thin pieces that do not reach each other, and a via joins them: both on the front.
    const flat = (layer: Track['layer']) => board(
      [conn('J1', 'IN', [10, 31.27]), ['R', 'R1', '10m', 'R_2512', { '1': 'IN', '2': 'OUT' }, [40, 30]], ['Amp', 'U1', 'INA', 'SOT-23-5', { '3': 'IN', '4': 'OUT', '5': '+3V3', '2': 'GND', '1': 'SIG' }, [40, 20]]],
      { currents: { IN: 3, OUT: 3 }, symbols: [AMP] },
      (at) => ({
        tracks: [line('in1', 'IN', at('J1.1'), [32.8, 30], 0.15, layer), line('in2', 'IN', [33.2, 30], at('R1.1'), 0.15), line('a', 'IN', at('U1.3'), at('J1.1'), 0.2)],
        vias: [{ id: 'v', net: 'IN', x: 33, y: 30, dia: 0.6, drill: 0.3 }],
      }),
    );
    const on = (p: Project) => senseJoints(p, copperItems(p))[0];
    const via = (1.72e-8 * 1.6e-3) / (Math.PI * 0.3e-3 * 18e-6), front = on(flat('F.Cu')), back = on(flat('B.Cu'));
    // The same length of track either way (the ring of the via counts for neither): with the first piece on the
    // back the way goes through the hole, and that is all the difference.
    expect(Math.abs(front.length - back.length)).toBeLessThan(0.01);
    expect(back.ohms - front.ohms).toBeCloseTo(via, 9);
    expect(front.ohms).toBeCloseTo(ohmsOfTrack(0.15, front.length), 9);
  });

  it('on a via the current goes through, right at the pad, measures the hole: said as a via, not as so many mm of track', () => {
    // The current comes along the back and up through a via in the pad of the resistor; the pin's track comes along
    // the back too and ends on the ring of that via, clear of the other track (which is narrower than the ring).
    const p = board(
      [conn('J1', 'IN', [10, 31.27]), ['R', 'R1', '10m', 'R_2512', { '1': 'IN', '2': 'OUT' }, [40, 30]], ['Amp', 'U1', 'INA', 'SOT-23-5', { '3': 'IN', '4': 'OUT', '5': '+3V3', '2': 'GND', '1': 'SIG' }, [40, 20]]],
      { currents: { IN: 3, OUT: 3 }, symbols: [AMP] },
      (at) => ({
        tracks: [line('back', 'IN', at('J1.1'), at('R1.1'), 0.4, 'B.Cu'), line('a', 'IN', at('U1.3'), [38.86, 24], 0.2), line('s', 'IN', [38.86, 24], [37.39, 30], 0.2, 'B.Cu')],
        vias: [{ id: 'v', net: 'IN', x: 37.04, y: 30, dia: 0.6, drill: 0.3 }, { id: 'w', net: 'IN', x: 38.86, y: 24, dia: 0.6, drill: 0.3 }],
      }),
    );
    const [j] = senseJoints(p, copperItems(p));
    expect(j.item.id).toBe('v');
    expect(j.length).toBe(0);
    expect(j.ohms).toBeCloseTo((1.72e-8 * 1.6e-3) / (Math.PI * 0.3e-3 * 18e-6), 9);
    expect(said(p)).toEqual(['U1.3 measures the current through R1 by the voltage across it, and its copper joins IN a via before the pad of the resistor: about 1.6 mΩ of copper that the current goes through are measured with the 10 mΩ of R1, which reads up to 16 % too much. Lead it to R1.1 by a track of its own that joins nothing else of IN on the way']);
  });

  it('counts copper inside the board at its own thickness: half an ounce there is twice the ohms', () => {
    // The current comes along In1 and up through a via 4 mm before the pad's middle; the pin is led to the connector.
    const inner = (layer: Track['layer']) => board(
      [conn('J1', 'IN', [10, 31.27]), ['R', 'R1', '10m', 'R_2512', { '1': 'IN', '2': 'OUT' }, [40, 30]], ['Amp', 'U1', 'INA', 'SOT-23-5', { '3': 'IN', '4': 'OUT', '5': '+3V3', '2': 'GND', '1': 'SIG' }, [40, 20]]],
      { currents: { IN: 3, OUT: 3 }, symbols: [AMP], layers: 4 },
      (at) => ({
        tracks: [line('deep', 'IN', at('J1.1'), [33.04, 30], 1, layer), line('up', 'IN', [33.04, 30], at('R1.1'), 1), line('a', 'IN', at('U1.3'), at('J1.1'), 0.2)],
        vias: [{ id: 'v', net: 'IN', x: 33.04, y: 30, dia: 0.6, drill: 0.3 }],
      }),
    );
    const of = (p: Project) => senseJoints(p, copperItems(p))[0];
    const back = of(inner('B.Cu')), deep = of(inner('In1.Cu'));
    expect(deep.length).toBeCloseTo(back.length, 6);
    // 21.89 mm of it lie on the layer in question: as much again in ohms where the copper is half as thick.
    expect(deep.ohms - back.ohms).toBeCloseTo(ohmsOfTrack(1, 23.04 - 0.85 - 0.3), 5);
  });

  it('is judged on the side of the resistor no current was stated for too: what goes through the resistor is on both', () => {
    // 3 A are stated for IN alone. Pin 4, on OUT, is led to the connector the current leaves by.
    const p = measured((at) => [line('a', 'IN', at('U1.3'), at('R1.1'), 0.2), line('b', 'OUT', at('U1.4'), at('J2.1'), 0.2)], [], { currents: { IN: 3 } });
    expect(sensePoints(p).map((q) => q.pin)).toEqual(['U1.3', 'U1.4']);
    expect(said(p)).toEqual([expect.stringMatching(/^U1\.4 measures the current through R1 .*its copper joins OUT about \d+ mm of track before the pad of the resistor/)]);
  });
});

describe('a measuring resistor with two pads on a side', () => {
  // Four pads in a square of 4 mm: 1 and 3 on the left, 2 and 4 on the right. 1 and 3 are one end of the resistor.
  const R4: FootprintDef = {
    id: 'R4', name: 'R4', graphics: [], smd: true,
    pads: [['1', -2, -2], ['2', 2, -2], ['3', -2, 2], ['4', 2, 2]].map(([number, x, y]) => ({ number: number as string, type: 'smd' as const, shape: 'rect' as const, x: x as number, y: y as number, w: 1.2, h: 1.2 })),
  };
  const base = findSymbol(newProject(), 'Opamp_SOT23-5')!;
  const SHUNT4: SymbolDef = { ...base, id: 'Shunt4', name: 'Shunt4', refPrefix: 'R', pins: base.pins.slice(0, 4).map((p, i) => ({ ...p, number: `${i + 1}`, name: `${i + 1}`, type: 'passive' as PinType })) };
  const four = (lay: (at: (pad: string) => Spot) => Track[]) => board(
    [conn('J1', 'IN', [10, 29.27]), ['Shunt4', 'R1', '10m', 'R4', { '1': 'IN', '3': 'IN', '2': 'OUT', '4': 'OUT' }, [40, 30]], conn('J2', 'OUT', [80, 29.27]), ['Amp', 'U1', 'INA', 'SOT-23-5', { '3': 'IN', '4': 'OUT', '5': '+3V3', '2': 'GND', '1': 'SIG' }, [40, 40]]],
    { currents: { IN: 3, OUT: 3 }, symbols: [AMP, SHUNT4], footprints: [R4] },
    (at) => ({ tracks: [line('in', 'IN', at('J1.1'), at('R1.1'), 1), line('out', 'OUT', at('R1.2'), at('J2.1'), 1), ...lay(at)] }),
  );

  it('has the pin belong at the pad that is nearer to it, and the other pad of that side is the resistor too', () => {
    // The amplifier stands below: its pins are nearest pads 3 and 4, and the current comes in and leaves by 1 and 2.
    const p = four((at) => [line('a', 'IN', at('U1.3'), at('R1.3'), 0.2), line('b', 'OUT', at('U1.4'), at('R1.4'), 0.2)]);
    expect(sensePoints(p).map((q) => `${q.pin}>${q.pad}`)).toEqual(['U1.3>R1.3', 'U1.4>R1.4']);
    // Pads 1 and 3 are joined by nothing but the resistor itself here: the pin at pad 3 has a track of its own.
    expect(senseJoints(p, copperItems(p))).toEqual([]);
    // With the two pads of a side joined by copper, what hangs on the pin's pad is the resistor's other pad: no
    // part the current goes through, and nothing is said.
    const tied = four((at) => [line('a', 'IN', at('U1.3'), at('R1.3'), 0.2), line('b', 'OUT', at('U1.4'), at('R1.4'), 0.2), line('t', 'IN', at('R1.1'), at('R1.3'), 0.5)]);
    expect(said(tied)).toEqual([]);
  });
});
