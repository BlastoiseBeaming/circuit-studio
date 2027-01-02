// A pin that measures a current across a resistor is led to the pad of that resistor by a track of its own, and
// nothing else of the net is joined to that track: what the router lays, and what the rule check says of it.
import { describe, expect, it } from 'vitest';
import { produce } from 'immer';
import type { PinType, PinUse, Project, SymbolDef, Track, Zone } from '../core/types';
import { analyzeConnectivity, copperItems, syncBoard } from '../core/board';
import { addComponent, connectPinToNet } from '../core/build';
import { runDrc } from '../core/drc';
import { rectOutline } from '../core/geom';
import { newProject } from '../core/project';
import { senseJoints } from '../core/sense';
import { findSwitchers } from '../core/switcher';
import { primGap, trackPrim } from '../core/shapes';
import { findSymbol } from '../library';
import { stepDown } from '../examples/supplies';
import { applyPlacement, autoplace } from './autoplace';
import { autoroute, type AutorouteResult } from './autoroute';

type Row = [symbol: string, ref: string, value: string, footprint: string, nets: Record<string, string>, at: [number, number], rot?: number];
interface Laid { currents?: Record<string, number>; symbols?: SymbolDef[]; tracks?: Track[]; zones?: Zone[]; size?: [number, number]; use?: Record<string, PinUse> }

/** Parts on a board at the places given, with nothing routed but what is handed in. */
function board(rows: Row[], o: Laid = {}): Project {
  return produce(newProject(), (d) => {
    const sid = d.sheets[0].id;
    for (const s of o.symbols ?? []) d.symbols[s.id] = s;
    rows.forEach(([symbolId, ref, value, footprintId, nets], i) => {
      const c = addComponent(d, sid, { symbolId, ref, value, footprintId, x: 50 + (i % 6) * 40, y: 50 + Math.floor(i / 6) * 40 });
      for (const [pin, net] of Object.entries(nets)) connectPinToNet(d, sid, c.id, pin, net);
      const marks = Object.entries(o.use ?? {}).filter(([k]) => k.startsWith(`${ref}.`));
      if (marks.length) c.pinUse = Object.fromEntries(marks.map(([k, v]) => [k.slice(ref.length + 1), v]));
    });
    d.board.rules = { ...d.board.rules, netCurrents: o.currents ?? {} };
    d.board.outline = rectOutline(0, 0, o.size?.[0] ?? 60, o.size?.[1] ?? 40, 0);
    syncBoard(d);
    for (const [, ref, , , , at, rot] of rows) Object.assign(d.board.components.find((c) => c.ref === ref)!, { x: at[0], y: at[1], rot: rot ?? 0 });
    d.board.tracks = o.tracks ?? [];
    d.board.zones = o.zones ?? [];
  });
}
const conn = (ref: string, net: string, at: [number, number]): Row => ['Conn_01x02', ref, net, 'PinHeader_1x02_P2.54', { '1': net, '2': 'GND' }, at];
/** A chip in a SOT-23-5 whose pins are called what the test says. */
const chip = (id: string, pins: Record<string, [name: string, type?: PinType]>): SymbolDef => {
  const base = findSymbol(newProject(), 'Opamp_SOT23-5')!;
  return { ...base, id, name: id, pins: base.pins.map((p) => ({ ...p, name: pins[p.number]?.[0] ?? `P${p.number}`, type: pins[p.number]?.[1] ?? 'unspecified' })) };
};
const AMP = chip('Amp', { '1': ['OUT', 'output'], '2': ['GND', 'power_in'], '3': ['IN+'], '4': ['IN-'], '5': ['VS', 'power_in'] });
const amp = (ref: string, at: [number, number], rot = 0): Row => ['Amp', ref, 'INA', 'SOT-23-5', { '3': 'IN', '4': 'OUT', '5': '+3V3', '2': 'GND', '1': `SIG_${ref}` }, at, rot];
const apply = (p: Project, r: AutorouteResult): Project =>
  produce(p, (d) => {
    d.board.tracks.push(...r.tracks);
    d.board.vias.push(...r.vias);
  });
const traced = (p: Project, opts: Parameters<typeof autoroute>[1] = {}): { r: AutorouteResult; lines: string[]; done: Project } => {
  const lines: string[] = [];
  const r = autoroute(p, { ...opts, trace: (l) => lines.push(l) });
  return { r, lines, done: apply(p, r) };
};
const said = (p: Project, code: string): string[] => runDrc(p).filter((v) => v.code === code).map((v) => v.message);
const errors = (p: Project): string[] => runDrc(p).filter((v) => v.severity === 'error').map((v) => v.message);
const joined = (p: Project, a: string, b: string): boolean => {
  const c = analyzeConnectivity(p), at = (label: string) => c.cluster.get(c.items.find((i) => i.label === label)!.key);
  return at(a) === at(b);
};
const padOf = (p: Project, label: string) => copperItems(p).find((i) => i.kind === 'pad' && i.label === label)!;
/** The pieces of new track of a net that end in the middle of a pad: each route that arrives on it has one. */
const endsOn = (p: Project, r: AutorouteResult, label: string): Track[] => {
  const pad = padOf(p, label), at = (x: number, y: number): boolean => Math.hypot(x - pad.x, y - pad.y) < 1e-6;
  return r.tracks.filter((t) => t.net === pad.net && pad.layers.includes(t.layer) && (at(t.x1, t.y1) || at(t.x2, t.y2)));
};

/**
 * 3 A come in at J1, go through a measuring resistor of 10 milliohms and leave at J2. The amplifier that measures
 * across the resistor stands 12 mm to the left of it, right above the track the current comes by.
 */
const measured = (more: Row[] = [], o: Laid = {}): Project =>
  board([conn('J1', 'IN', [6, 21.27]), ['R', 'R1', '10m', 'R_2512', { '1': 'IN', '2': 'OUT' }, [36, 20]], conn('J2', 'OUT', [54, 21.27]), amp('U1', [22, 16]), ...more], { currents: { IN: 3, OUT: 3 }, symbols: [AMP], ...o });

const wall = (id: string, layer: Track['layer'], x1: number, y1: number, x2: number, y2: number, width = 0.25): Track => ({ id, net: 'WALL', layer, width, x1, y1, x2, y2 });
const thinOn = (p: Project, r: AutorouteResult, label: string): number => endsOn(p, r, label).filter((t) => t.width <= 0.25 + 1e-9).length;

describe('a pin that measures across a resistor', () => {
  it('is led to the pad of the resistor, though other copper of its net is nearer', () => {
    // From pin 3 of the amplifier the track of the current is 3 mm away and the pad of the resistor 12.
    const p = measured();
    const { r, lines, done } = traced(p);
    expect(r.failed).toEqual([]);
    expect(errors(done)).toEqual([]);
    expect(lines.filter((l) => l.includes('no way of its own'))).toEqual([]);
    expect(senseJoints(done, copperItems(done))).toEqual([]);
    expect(said(done, 'sense-point')).toEqual([]);
    expect(joined(done, 'U1.3', 'R1.1')).toBe(true);
    expect(joined(done, 'U1.4', 'R1.2')).toBe(true);
    // One thin track of its own on each pad, beside the wide one the current comes by.
    expect([thinOn(done, r, 'R1.1'), thinOn(done, r, 'R1.2')]).toEqual([1, 1]);
    expect(endsOn(done, r, 'R1.1').some((t) => t.width >= 0.9)).toBe(true);
  });

  it('takes along what hangs on it and carries none of the current: a capacitor between the two lines', () => {
    // The capacitor stands beside the amplifier; the two are joined first, and then go to the resistor together.
    const p = measured([['C', 'C1', '100n', 'C_0603', { '1': 'IN', '2': 'OUT' }, [22, 13.5]]]);
    const { r, lines, done } = traced(p);
    expect(r.failed).toEqual([]);
    expect(errors(done)).toEqual([]);
    expect(lines.filter((l) => l.includes('no way of its own'))).toEqual([]);
    expect(senseJoints(done, copperItems(done))).toEqual([]);
    expect(joined(done, 'C1.1', 'R1.1')).toBe(true);
    expect([thinOn(done, r, 'R1.1'), thinOn(done, r, 'R1.2')]).toEqual([1, 1]);
  });

  it('has a track of its own beside that of another chip that measures across the same resistor', () => {
    const p = measured([amp('U2', [30, 30])]);
    const { r, done } = traced(p);
    expect(r.failed).toEqual([]);
    expect(errors(done)).toEqual([]);
    expect(senseJoints(done, copperItems(done))).toEqual([]);
    expect([thinOn(done, r, 'R1.1'), thinOn(done, r, 'R1.2')]).toEqual([2, 2]);
  });

  it('is kept off by what is laid after it: the supply pin of a chip does not end on its track', () => {
    // Behind the resistor the current goes to two chips, so nothing there is laid first. The supply pin of U8 is
    // 17.8 mm from the nearest pad of the net, which is the amplifier's pin: its turn comes after the amplifier's
    // own 16.1 mm, and the thin track to the resistor is then the nearest copper of the net by far.
    const CHIP = chip('Chip', { '5': ['VCC', 'power_in'], '2': ['GND', 'power_in'] });
    const load = (ref: string, at: [number, number]): Row => ['Chip', ref, 'X', 'SOT-23-5', { '5': 'OUT', '2': 'GND' }, at];
    const p = board(
      [conn('J1', 'IN', [6, 21.27]), ['R', 'R1', '10m', 'R_2512', { '1': 'IN', '2': 'OUT' }, [36, 20]], amp('U1', [22, 16]), load('U8', [30, 2]), load('U9', [50, 34])],
      { currents: { IN: 3 }, symbols: [AMP, CHIP] },
    );
    const { r, lines, done } = traced(p);
    const order = lines.filter((l) => l.startsWith('OUT ') && l.includes('routed with')).map((l) => l.split(':')[0]);
    expect(order[0]).toBe('OUT U1.4 > R1.2');
    expect(order.length).toBe(3);
    expect(r.failed).toEqual([]);
    expect(errors(done)).toEqual([]);
    expect(joined(done, 'U8.5', 'R1.2')).toBe(true);
    expect(joined(done, 'U9.5', 'R1.2')).toBe(true);
    // The check counts the chips as where the current goes: one of them on the pin's track would be said.
    expect(senseJoints(done, copperItems(done))).toEqual([]);
    expect(said(done, 'sense-point')).toEqual([]);
  });

  it('is laid again after the copper of the current, which comes first whenever it is laid', () => {
    // An ampere: its tracks are laid in their turn, by their length, and the one from J3 (13.7 mm from the nearest
    // pad of the net, which is the amplifier's pin) comes after the amplifier's own 12.5 mm. To it the pin's track
    // is not there; when it stands, the pin's track is taken out and laid anew, round it. And so again for J1.
    const p = board(
      [conn('J1', 'IN', [6, 21.27]), ['R', 'R1', '10m', 'R_2512', { '1': 'IN', '2': 'OUT' }, [36, 20]], conn('J2', 'OUT', [54, 21.27]), amp('U1', [22, 16]), conn('J3', 'IN', [27, 6.27])],
      { currents: { IN: 1, OUT: 1 }, symbols: [AMP] },
    );
    const { r, lines, done } = traced(p);
    const order = lines.filter((l) => l.startsWith('IN') && (l.includes('routed with') || l.includes('taken out'))).map((l) => l.split(':')[0]);
    // (An open connection is named by the two pads, or pieces of copper, that lie nearest each other.)
    expect(order).toEqual(['IN U1.3 > R1.1', 'IN track on F.Cu > J3.1', 'IN', 'IN U1.3 > R1.1', 'IN J1.1 > U1.3', 'IN', 'IN U1.3 > R1.1']);
    expect(lines.filter((l) => l.includes('taken out'))[0]).toBe('IN: the track of the pin that measures there taken out, to be laid again round the copper of the current');
    expect(r.failed).toEqual([]);
    expect(errors(done)).toEqual([]);
    expect(joined(done, 'J3.1', 'J1.1')).toBe(true);
    expect(senseJoints(done, copperItems(done))).toEqual([]);
    expect(said(done, 'sense-point')).toEqual([]);
  });

  it('is laid again in the same round when it was taken out, though it is the same connection as before', () => {
    // The amplifier stands right above the resistor, so the pin's nearest copper is the pad of the resistor before
    // the track of the current is laid and after. An ampere: the pin's 3 mm are laid first, the 27 mm of the current
    // after them, the pin's track is taken out, and asked for again at once.
    const p = board(
      [conn('J1', 'IN', [6, 21.27]), ['R', 'R1', '10m', 'R_2512', { '1': 'IN', '2': 'OUT' }, [36, 20]], conn('J2', 'OUT', [54, 21.27]), amp('U1', [34.2, 16])],
      { currents: { IN: 1, OUT: 1 }, symbols: [AMP] },
    );
    const { r, lines, done } = traced(p);
    const order = lines.filter((l) => /^(IN|OUT|round)/.test(l)).map((l) => l.replace(/: routed with.*/, ''));
    expect(order.filter((l) => l.startsWith('IN'))).toEqual(['IN U1.3 > R1.1', 'IN J1.1 > track on F.Cu', 'IN: the track of the pin that measures there taken out, to be laid again round the copper of the current', 'IN U1.3 > R1.1']);
    expect(order.filter((l) => l.startsWith('round'))).toEqual(['round 1: 0 open']);
    expect(r.failed).toEqual([]);
    expect(errors(done)).toEqual([]);
    expect(senseJoints(done, copperItems(done))).toEqual([]);
  });

  it('keeps out of a pour of its net on the way: in the pour it would be joined to all of it', () => {
    // A band of the net's copper lies across the way from the amplifier to the resistor, fed by the track of the current.
    const band: Zone = { id: 'z', net: 'IN', layer: 'F.Cu', pts: [26, 8, 30, 8, 30, 32, 26, 32] } as Zone;
    const p = measured([], { zones: [band] });
    const { r, lines, done } = traced(p);
    expect(r.failed).toEqual([]);
    expect(errors(done)).toEqual([]);
    expect(lines.filter((l) => l.includes('no way of its own'))).toEqual([]);
    expect(senseJoints(done, copperItems(done))).toEqual([]);
    expect(joined(done, 'U1.3', 'R1.1')).toBe(true);
    // No piece of the pin's track lies in the band on the front: it goes through the other side of the board.
    // (The check would not say it here: to it a pour is joined by what ends in it, and the wide track only crosses.)
    const thin = r.tracks.filter((t) => t.net === 'IN' && t.width < 0.5);
    const inBand = (t: Track): boolean => t.layer === 'F.Cu' && Array.from({ length: 21 }, (_, k) => k / 20).some((k) => { const x = t.x1 + (t.x2 - t.x1) * k, y = t.y1 + (t.y2 - t.y1) * k; return x > 26 && x < 30 && y > 8 && y < 32; });
    expect(thin.length).toBeGreaterThan(0);
    expect(thin.filter(inBand)).toEqual([]);
    expect(thin.some((t) => t.layer === 'B.Cu')).toBe(true);
  });

  it('joins its net where it is nearest when there is no way of its own to the pad, and the check says what that measures', () => {
    // The pad of the resistor is fenced in on the front but for a gap the track of the current fills, and under it the back is taken.
    const fence = [
      wall('top', 'F.Cu', 31.4, 17.4, 34.6, 17.4), wall('bottom', 'F.Cu', 31.4, 22.6, 34.6, 22.6), wall('right', 'F.Cu', 34.6, 17.4, 34.6, 22.6),
      wall('left1', 'F.Cu', 31.4, 17.4, 31.4, 19.1), wall('left2', 'F.Cu', 31.4, 20.9, 31.4, 22.6),
      wall('under', 'B.Cu', 30, 20, 36, 20, 6),
    ];
    const p = measured([], { tracks: fence });
    const { r, lines, done } = traced(p);
    expect(lines.filter((l) => l.includes('no way of its own'))).toEqual(['IN U1.3 > R1.1: no way of its own to the pad of the resistor it measures across, joining the net where it is nearest']);
    expect(r.failed).toEqual([]);
    expect(errors(done)).toEqual([]);
    expect(joined(done, 'U1.3', 'R1.1')).toBe(true);
    expect(said(done, 'sense-point')).toEqual([expect.stringMatching(/^U1\.3 measures the current through R1 .* its copper joins IN about \d+(\.\d)? mm of track before the pad of the resistor/)]);
  });

  it('is joined like any other pad where no resistor is measured across: the nearest copper of the net will do', () => {
    // The same board with a resistor of 10 ohms: the pins are inputs still, and take none of the current.
    const p = board([conn('J1', 'IN', [6, 21.27]), ['R', 'R1', '10R', 'R_2512', { '1': 'IN', '2': 'OUT' }, [36, 20]], conn('J2', 'OUT', [54, 21.27]), amp('U1', [22, 16])], { currents: { IN: 3, OUT: 3 }, symbols: [AMP] });
    const { r, done } = traced(p);
    expect(r.failed).toEqual([]);
    expect(thinOn(done, r, 'R1.1')).toBe(0);
  });

  it('is not joined by the copper of the current on its way to the pin beside it, and gets its track all the same', () => {
    // A chip that passes the current on by its pin 5 and measures it with pin 4 right beside, 1.9 mm below; the
    // resistor lies straight below the two. The 0.9 mm track from pin 5 to the resistor would run down over pin 4.
    const MON = chip('Mon', { '5': ['VOUT', 'power_out'], '4': ['IN+'], '3': ['IN-'], '2': ['GND', 'power_in'] });
    const p = board(
      [conn('J1', 'IN', [6, 11.27]), ['Mon', 'U2', 'MON', 'SOT-23-5', { '5': 'IN', '4': 'IN', '3': 'OUT', '2': 'GND' }, [20, 10]], ['R', 'R1', '10m', 'R_2512', { '1': 'IN', '2': 'OUT' }, [24.1, 22]], conn('J2', 'OUT', [44, 23.27])],
      { currents: { IN: 3, OUT: 3 }, symbols: [MON], use: { 'U2.5': 'power' } },
    );
    expect([padOf(p, 'U2.5'), padOf(p, 'U2.4'), padOf(p, 'R1.1')].map((q) => [q.x, q.y].map((v) => Math.round(v * 100) / 100))).toEqual([[21.14, 9.05], [21.14, 10.95], [21.14, 22]]);
    const { r, lines, done } = traced(p);
    expect(r.failed).toEqual([]);
    expect(errors(done)).toEqual([]);
    expect(lines.filter((l) => l.includes('no way of its own'))).toEqual([]);
    expect(joined(done, 'U2.5', 'R1.1')).toBe(true);
    expect(joined(done, 'U2.4', 'R1.1')).toBe(true);
    // Nothing of the current's copper touches pin 4: its own track is all that leads from it.
    expect(senseJoints(done, copperItems(done))).toEqual([]);
    expect(said(done, 'sense-point')).toEqual([]);
    // (Ground has no pour here and is joined by thin tracks: what the check says of that is another matter.)
    expect(said(done, 'track-current').filter((m) => !m.startsWith('GND'))).toEqual([]);
    // The wide track goes round the pin at its full width: none of it is nearer than the clearance to the pin's pad.
    const pin = padOf(done, 'U2.4');
    const wide = r.tracks.filter((t) => t.net === 'IN' && t.width >= 0.9);
    expect(wide.length).toBeGreaterThan(3);
    for (const t of wide) expect(primGap(trackPrim(t), pin.prim), `${t.x1},${t.y1} to ${t.x2},${t.y2}`).toBeGreaterThan(0.1);
  });

  it('comes onto a pad that the copper of the current covers all over, right at the pad', () => {
    // A resistor in 0603: the 0.9 mm track of the current is as wide as its pad and ends in the middle of it.
    const p = board(
      [conn('J1', 'IN', [6, 21.27]), ['R', 'R1', '10m', 'R_0603', { '1': 'IN', '2': 'OUT' }, [36, 20]], conn('J2', 'OUT', [54, 21.27]), amp('U1', [22, 16])],
      { currents: { IN: 3, OUT: 3 }, symbols: [AMP] },
    );
    const { r, lines, done } = traced(p);
    expect(r.failed).toEqual([]);
    expect(errors(done)).toEqual([]);
    expect(lines.filter((l) => l.includes('no way of its own'))).toEqual([]);
    expect(said(done, 'sense-point')).toEqual([]);
    expect([thinOn(done, r, 'R1.1'), thinOn(done, r, 'R1.2')]).toEqual([1, 1]);
  });

  it('has a track of another net taken out of its way to the pad, which is then laid round it', () => {
    // No current is stated behind the resistor, so nothing there is laid first: the shortest goes first. The pad
    // there is fenced in but for a gap on the right, which the track from J2 takes, and an opening above that one
    // track gets through; the back is taken under it. A signal of 4 mm runs past the opening from one small part
    // to another: laid first, it shuts the opening to the pin's track.
    const fence = [
      wall('top1', 'F.Cu', 37.3, 17.4, 38.4, 17.4), wall('top2', 'F.Cu', 39.6, 17.4, 40.6, 17.4), wall('bottom', 'F.Cu', 37.3, 22.6, 40.6, 22.6), wall('left', 'F.Cu', 37.3, 17.4, 37.3, 22.6),
      wall('right1', 'F.Cu', 40.6, 17.4, 40.6, 19.1), wall('right2', 'F.Cu', 40.6, 20.9, 40.6, 22.6),
      wall('under', 'B.Cu', 36, 20, 42, 20, 6),
    ];
    const p = board(
      [conn('J1', 'IN', [6, 21.27]), ['R', 'R1', '10m', 'R_2512', { '1': 'IN', '2': 'OUT' }, [36, 20]], conn('J2', 'OUT', [54, 21.27]), amp('U1', [22, 16]),
        ['R', 'R8', '10k', 'R_0603', { '2': 'SIG2' }, [36.2, 16.55]], ['R', 'R9', '10k', 'R_0603', { '1': 'SIG2' }, [41.8, 16.55]]],
      { currents: { IN: 3 }, symbols: [AMP], tracks: fence },
    );
    const { r, lines, done } = traced(p);
    const order = lines.filter((l) => /^(SIG2|OUT) /.test(l)).map((l) => l.replace(/ with .*/, ''));
    expect(order.slice(0, 4)).toEqual(['SIG2 R8.2 > R9.1: routed', 'OUT J2.1 > R1.2: routed', 'OUT U1.4 > R1.2: boxed in, ripping up SIG2', 'OUT U1.4 > R1.2: routed']);
    expect(lines.filter((l) => l.includes('no way of its own'))).toEqual([]);
    expect(errors(done)).toEqual([]);
    expect(said(done, 'sense-point')).toEqual([]);
    expect(senseJoints(done, copperItems(done))).toEqual([]);
    expect(joined(done, 'U1.4', 'R1.2')).toBe(true);
    expect(joined(done, 'R8.2', 'R9.1')).toBe(true);
    expect(r.failed).toEqual([]);
  });

  it('is no reason to lay the copper of the current thin, where somebody joined the pin to it already', () => {
    // A thin track from the connector to the pin was on the board before. The connector still gets its 0.9 mm to the
    // resistor; the pin stays as it was joined, and the check says what that measures.
    const old: Track = { id: 'old', net: 'IN', layer: 'F.Cu', width: 0.2, x1: 6, y1: 20, x2: 20.8625, y2: 16.95 };
    const p = measured([], { tracks: [old] });
    const { r, done } = traced(p);
    expect(r.failed).toEqual([]);
    expect(errors(done)).toEqual([]);
    expect(endsOn(done, r, 'R1.1').map((t) => t.width)).toEqual([0.9]);
    expect(said(done, 'track-current').filter((m) => !m.startsWith('GND'))).toEqual([]);
    expect(said(done, 'sense-point')).toEqual([expect.stringMatching(/^U1\.3 measures the current through R1 /)]);
  });

  it('shares a small pad with what is laid after it: on the pad the two may meet', () => {
    // A resistor in 0603, and behind it two chips, so that nothing there is laid first: the pin's track is on the
    // pad when the chips' supply comes to it, and there is no part of that pad it is not near.
    const CHIP = chip('Chip', { '5': ['VCC', 'power_in'], '2': ['GND', 'power_in'] });
    const load = (ref: string, at: [number, number]): Row => ['Chip', ref, 'X', 'SOT-23-5', { '5': 'OUT', '2': 'GND' }, at];
    const p = board(
      [conn('J1', 'IN', [6, 21.27]), ['R', 'R1', '10m', 'R_0603', { '1': 'IN', '2': 'OUT' }, [36, 20]], amp('U1', [22, 16]), load('U8', [30, 2]), load('U9', [50, 34])],
      { currents: { IN: 3 }, symbols: [AMP, CHIP] },
    );
    const { r, lines, done } = traced(p);
    expect(lines.filter((l) => l.startsWith('OUT ') && l.includes('routed with'))[0]).toMatch(/^OUT U1\.4 > R1\.2: /);
// One round on the ordinary grid, and nothing narrowed to get onto the pad beside the pin's track.
    expect(lines.filter((l) => l.startsWith('OUT ') && l.includes('routed with')).map((l) => l.split(':')[0])).toEqual(['OUT U1.4 > R1.2', 'OUT track on F.Cu > U8.5', 'OUT R1.2 > U9.5']);
    expect([...new Set(r.tracks.filter((t) => t.net === 'OUT').map((t) => t.width))]).toEqual([0.25]);
    expect(endsOn(done, r, 'R1.2')).toHaveLength(3);
    expect(r.failed).toEqual([]);
    expect(errors(done)).toEqual([]);
    expect(joined(done, 'U8.5', 'R1.2')).toBe(true);
    expect(joined(done, 'U9.5', 'R1.2')).toBe(true);
    // (On the other side of the resistor the wide track of the current covers the pad and a hair more: the pin's
    // track there meets it a tenth of a millimetre before the pad, which the check lets pass.)
    expect(senseJoints(done, copperItems(done)).filter((j) => j.point.net === 'OUT')).toEqual([]);
    expect(said(done, 'sense-point')).toEqual([]);
  });

  it('takes its capacitor along when the chips behind the resistor are nearer to it than to each other', () => {
    // The capacitor beside the amplifier is joined to the pin first (3 mm). A chip that is fed from behind the
    // resistor stands 5.6 mm from the pin: its connection names the pin, and is the pin's to its resistor instead.
    const CHIP = chip('Chip', { '5': ['VCC', 'power_in'], '2': ['GND', 'power_in'] });
    const load = (ref: string, at: [number, number]): Row => ['Chip', ref, 'X', 'SOT-23-5', { '5': 'OUT', '2': 'GND' }, at];
    const p = board(
      [conn('J1', 'IN', [6, 21.27]), ['R', 'R1', '10m', 'R_2512', { '1': 'IN', '2': 'OUT' }, [36, 20]], amp('U1', [22, 16]),
        ['C', 'C1', '100n', 'C_0603', { '1': 'OUT', '2': 'GND' }, [27, 16.95]], load('U8', [23.56, 12.5]), load('U9', [23.56, 21.5])],
      { currents: { IN: 3 }, symbols: [AMP, CHIP] },
    );
    expect([padOf(p, 'U1.4'), padOf(p, 'C1.1'), padOf(p, 'U8.5'), padOf(p, 'U9.5')].map((q) => [q.x, q.y].map((v) => Math.round(v * 100) / 100))).toEqual([[23.14, 16.95], [26.18, 16.95], [24.7, 11.55], [24.7, 20.55]]);
    const { r, lines, done } = traced(p);
    const order = lines.filter((l) => l.startsWith('OUT ') && l.includes('routed with')).map((l) => l.split(':')[0]);
    expect(order.slice(0, 2)).toEqual(['OUT C1.1 > U1.4', 'OUT U1.4 > R1.2']);
    expect(r.failed).toEqual([]);
    expect(errors(done)).toEqual([]);
    expect(joined(done, 'C1.1', 'R1.2')).toBe(true);
    expect(joined(done, 'U8.5', 'U9.5')).toBe(true);
    // The chips are where the current goes: on the pin's track, or on the capacitor's, they would be said.
    expect(senseJoints(done, copperItems(done))).toEqual([]);
  });

  it('is passed by the copper of the current at a narrower width, where that is all there is room for beside it', () => {
    // The chip with its pins 5 and 4 again. A wall stands 0.9 mm to the right of them and the back is taken, so the
    // way from pin 5 down to the resistor leads past pin 4 through 0.8 mm, or under the chip between pins 3 and 4.
    const MON = chip('Mon', { '5': ['VOUT', 'power_out'], '4': ['IN+'], '3': ['IN-'], '2': ['GND', 'power_in'] });
    const p = board(
      [conn('J1', 'IN', [6, 11.27]), ['Mon', 'U2', 'MON', 'SOT-23-5', { '5': 'IN', '4': 'IN', '3': 'OUT', '2': 'GND' }, [20, 10]], ['R', 'R1', '10m', 'R_2512', { '1': 'IN', '2': 'OUT' }, [24.1, 22]], conn('J2', 'OUT', [44, 23.27])],
      { currents: { IN: 3, OUT: 3 }, symbols: [MON], use: { 'U2.5': 'power' }, tracks: [wall('side', 'F.Cu', 22.7, 6, 22.7, 13), wall('under', 'B.Cu', 14, 10, 28, 10, 12)] },
    );
    const { r, lines, done } = traced(p);
    expect(r.failed).toEqual([]);
    expect(errors(done)).toEqual([]);
    expect(lines.filter((l) => l.includes('no way of its own'))).toEqual([]);
    expect(joined(done, 'U2.5', 'R1.1')).toBe(true);
    expect(senseJoints(done, copperItems(done))).toEqual([]);
    expect(said(done, 'track-current').filter((m) => !m.startsWith('GND'))).toEqual([]);
    // Narrow beside the pin, wide where there is room again.
    const pin = padOf(done, 'U2.4'), mine = r.tracks.filter((t) => t.net === 'IN');
    expect(mine.some((t) => t.width < 0.9 && primGap(trackPrim(t), pin.prim) < 0.5)).toBe(true);
    expect(mine.some((t) => t.width >= 0.9 && t.y1 > 14 && t.y2 > 14)).toBe(true);
    for (const t of mine.filter((q) => q.width >= 0.5)) expect(primGap(trackPrim(t), pin.prim), `${t.width} mm at ${t.x1},${t.y1}`).toBeGreaterThan(0);

    // The way under the chip shut as well, and the wall a little further off: 1.075 mm between pin 4 and the wall.
    // At 0.4 mm from the pin there is room for the whole 0.9 mm as far as the wall goes, and it would lie on the pin.
    const gap = board(
      [conn('J1', 'IN', [6, 11.27]), ['Mon', 'U2', 'MON', 'SOT-23-5', { '5': 'IN', '4': 'IN', '3': 'OUT', '2': 'GND' }, [20.05, 10]], ['R', 'R1', '10m', 'R_2512', { '1': 'IN', '2': 'OUT' }, [24.1, 22]], conn('J2', 'OUT', [44, 23.27])],
      { currents: { IN: 3, OUT: 3 }, symbols: [MON], use: { 'U2.5': 'power' }, tracks: [wall('side', 'F.Cu', 23.05, 6, 23.05, 13), wall('between', 'F.Cu', 20.05, 10.5, 20.05, 11.4), wall('under', 'B.Cu', 14, 10, 28, 10, 12)] },
    );
    const beside = padOf(gap, 'U2.4');
    expect(Math.round(beside.bbox.x2 * 1000) / 1000).toBe(21.85);
    const past = traced(gap);
    expect(past.r.failed).toEqual([]);
    expect(errors(past.done)).toEqual([]);
    expect(joined(past.done, 'U2.5', 'R1.1')).toBe(true);
    expect(senseJoints(past.done, copperItems(past.done))).toEqual([]);
    const laid = past.r.tracks.filter((t) => t.net === 'IN');
    expect(laid.some((t) => t.width < 0.5 && Math.abs(t.x1 - 22.25) < 1e-6 && Math.abs(t.x2 - 22.25) < 1e-6 && Math.min(t.y1, t.y2) < 10.95 && Math.max(t.y1, t.y2) > 10.95)).toBe(true);
    for (const t of laid.filter((q) => q.width >= 0.5)) expect(primGap(trackPrim(t), beside.prim), `${t.width} mm at ${t.x1},${t.y1}`).toBeGreaterThan(0);
  });

  it('with a capacitor that was joined to it before waits for the turn of all the pads, and then goes to its resistor', () => {
    // A thin track from the pin to a capacitor was on the board before. Among the parts the current goes through
    // that track is a piece of the net's copper to be joined like any other: it is left for later.
    const link: Track[] = [[20.8625, 16.95, 19.8, 16.95], [19.8, 16.95, 19.8, 13.5], [19.8, 13.5, 21.2, 13.5]].map(([x1, y1, x2, y2], i) => ({ id: `f${i}`, net: 'IN', layer: 'F.Cu' as const, width: 0.2, x1, y1, x2, y2 }));
    const p = measured([['C', 'C1', '100n', 'C_0603', { '1': 'IN', '2': 'GND' }, [22, 13.5]]], { tracks: link });
    expect(joined(p, 'U1.3', 'C1.1')).toBe(true);
    const { r, lines, done } = traced(p);
    expect(r.failed).toEqual([]);
    expect(errors(done)).toEqual([]);
    expect(lines.filter((l) => l.includes('no way of its own'))).toEqual([]);
    expect(joined(done, 'C1.1', 'R1.1')).toBe(true);
    expect(endsOn(done, r, 'R1.1').map((t) => t.width).sort()).toEqual([0.25, 0.9]);
    expect(senseJoints(done, copperItems(done))).toEqual([]);
    // The capacitor that hangs on the pin stands right on the straight way of the current from J1 to the resistor:
    // the wide track goes round it. Over its pad, the capacitor and the pin would be joined to the current there.
    const across: Track[] = [[20.8625, 16.95, 16.5, 16.95], [16.5, 16.95, 14, 19.45], [14, 19.45, 14, 20]].map(([x1, y1, x2, y2], i) => ({ id: `f${i}`, net: 'IN', layer: 'F.Cu' as const, width: 0.2, x1, y1, x2, y2 }));
    const onTheWay = measured([['C', 'C1', '100n', 'C_0603', { '1': 'IN', '2': 'GND' }, [14, 20.825], 270]], { tracks: across });
expect(['C1.1', 'C1.2', 'J1.1'].map((q) => [padOf(onTheWay, q).x, padOf(onTheWay, q).y].map((v) => Math.round(v * 100) / 100))).toEqual([[14, 20], [14, 21.65], [6, 20]]);
    expect(joined(onTheWay, 'U1.3', 'C1.1')).toBe(true);
    const past = traced(onTheWay);
    expect(past.r.failed).toEqual([]);
    expect(errors(past.done)).toEqual([]);
    expect(joined(past.done, 'J1.1', 'R1.1')).toBe(true);
    expect(joined(past.done, 'C1.1', 'R1.1')).toBe(true);
    expect(past.lines.filter((l) => l.includes('no way of its own'))).toEqual([]);
    expect(senseJoints(past.done, copperItems(past.done))).toEqual([]);
  });

  it('gives way to the copper of the current that is laid after it and has no other way, and is laid again as it can be', () => {
    // An ampere, so the pin's track is laid first (12.5 mm against 27). The pad is fenced in but for a gap that one
    // track gets through: the pin's track takes it, the current's copper has to come through it too, and does. The
    // pin's track is laid again afterwards: there is no way of its own left, and the check says what it measures now.
    const fence = [
      wall('top', 'F.Cu', 31.4, 17.4, 34.6, 17.4), wall('bottom', 'F.Cu', 31.4, 22.6, 34.6, 22.6), wall('right', 'F.Cu', 34.6, 17.4, 34.6, 22.6),
      wall('left1', 'F.Cu', 31.4, 17.4, 31.4, 19.5), wall('left2', 'F.Cu', 31.4, 20.5, 31.4, 22.6),
      wall('under', 'B.Cu', 30, 20, 36, 20, 6),
    ];
    const p = board(
      [conn('J1', 'IN', [6, 21.27]), ['R', 'R1', '10m', 'R_2512', { '1': 'IN', '2': 'OUT' }, [36, 20]], conn('J2', 'OUT', [54, 21.27]), amp('U1', [22, 16])],
      { currents: { IN: 1, OUT: 1 }, symbols: [AMP], tracks: fence },
    );
    const { r, lines, done } = traced(p);
    const order = lines.filter((l) => l.startsWith('IN') && (l.includes('routed with') || l.includes('taken out') || l.includes('no way of its own'))).map((l) => l.replace(/: routed with.*/, ''));
    expect(order.slice(0, 4)).toEqual([
      'IN U1.3 > R1.1', 'IN J1.1 > U1.3', 'IN: the track of the pin that measures there taken out, to be laid again round the copper of the current',
      'IN U1.3 > R1.1: no way of its own to the pad of the resistor it measures across, joining the net where it is nearest',
    ]);
    expect(r.failed).toEqual([]);
    expect(errors(done)).toEqual([]);
    expect(joined(done, 'J1.1', 'R1.1')).toBe(true);
    expect(joined(done, 'U1.3', 'R1.1')).toBe(true);
    expect(said(done, 'sense-point')).toHaveLength(1);
  });
  it('may touch the end of a wide track beside the pad that track ends on: none of the current goes through that end', () => {
    // 5 A, so the copper of the current is 1.85 mm wide. The resistor lies across, and the wide track comes along
    // its pad, which is 1.3 mm wide: half a millimetre of copper stands out past the rim on the side the pin comes
    // from, and the pin's track comes onto the pad through it.
    const wide = board(
      [conn('J1', 'IN', [6, 18.23]), ['R', 'R1', '10m', 'R_2512', { '1': 'IN', '2': 'OUT' }, [36, 20], 90], conn('J2', 'OUT', [54, 24.31]), amp('U1', [36, 11])],
      { currents: { IN: 5, OUT: 5 }, symbols: [AMP] },
    );
    const rim = padOf(wide, 'R1.1').bbox;
    expect([rim.x1, rim.y1, rim.x2, rim.y2].map((v) => Math.round(v * 1000) / 1000)).toEqual([34.325, 22.3, 37.675, 23.625]);
    const a = traced(wide);
    expect(a.r.failed).toEqual([]);
    expect(errors(a.done)).toEqual([]);
    expect(a.lines.filter((l) => l.includes('no way'))).toEqual([]);
    const over = a.r.tracks.filter((t) => t.net === 'IN' && t.width > 1.8 && Math.max(t.x1, t.x2) > rim.x1).map((t) => rim.y1 - (Math.min(t.y1, t.y2) - t.width / 2));
    expect(Math.max(...over)).toBeCloseTo(0.725, 3);
    expect(joined(a.done, 'U1.3', 'R1.1')).toBe(true);
    expect(senseJoints(a.done, copperItems(a.done))).toEqual([]);

    // A resistor in 0603 at 5 A: the end of the wide track lies over the whole pad and beyond it all round. There
    // is no way onto that pad but through copper of the current, and right beside the pad that is the pad.
    const small = board(
      [conn('J1', 'IN', [6, 21.27]), ['R', 'R1', '10m', 'R_0603', { '1': 'IN', '2': 'OUT' }, [36, 20]], conn('J2', 'OUT', [54, 21.27]), amp('U1', [22, 16])],
      { currents: { IN: 5, OUT: 5 }, symbols: [AMP] },
    );
    const b = traced(small);
    expect(b.r.failed).toEqual([]);
    expect(errors(b.done)).toEqual([]);
    expect(b.lines.filter((l) => l.includes('no way'))).toEqual([]);
    expect(b.lines.filter((l) => l.startsWith('round'))).toEqual(['round 1: 0 open']);
    expect(joined(b.done, 'U1.3', 'R1.1')).toBe(true);
    expect(senseJoints(b.done, copperItems(b.done))).toEqual([]);
  });

  it('changes layer clear of copper of its net inside the board: a via goes through every layer', () => {
    // Four layers. The pin is fenced in on the front, so its track has to go down, and a thin track of the net that
    // hangs on J1 runs right below the fence on the first layer inside. A via over that track would join the pin
    // to it, though the pin's track is on neither layer there.
    const fence = [wall('left', 'F.Cu', 18.5, 14.3, 18.5, 19), wall('bottom', 'F.Cu', 18.5, 19, 22, 19), wall('right', 'F.Cu', 22, 14.3, 22, 19), wall('top', 'F.Cu', 18.5, 14.3, 22, 14.3)];
    const inside: Track[] = [[6, 20, 8, 18], [8, 18, 26, 18]].map(([x1, y1, x2, y2], i) => ({ id: `in${i}`, net: 'IN', layer: 'In1.Cu' as const, width: 0.2, x1, y1, x2, y2 }));
    const p = produce(measured([], { tracks: [...fence, ...inside] }), (d) => { d.board.copperLayers = 4; });
    expect(errors(produce(p, (d) => { d.board.tracks = d.board.tracks.filter((t) => t.net === 'WALL'); })).filter((m) => !/not connected|unrouted|to route/i.test(m))).toEqual([]);
    const { r, lines, done } = traced(p);
    expect(r.failed).toEqual([]);
    expect(errors(done)).toEqual([]);
    expect(lines.filter((l) => l.includes('no way'))).toEqual([]);
    expect(joined(done, 'U1.3', 'R1.1')).toBe(true);
    expect(senseJoints(done, copperItems(done))).toEqual([]);
  });

  it('on the net of a switching regulator is none of its power parts: it waits for them, and then goes to its resistor', () => {
    // A step-down converter, and behind its bead a measuring resistor with an amplifier across it. To the converter
    // every chip on its output is a part that takes current, and is joined to the others first and wide.
    const bare = produce(stepDown([44, 28]), (d) => {
      const sid = d.sheets[0].id;
      d.symbols[AMP.id] = AMP;
      const put = (symbolId: string, ref: string, value: string, footprintId: string, nets: Record<string, string>): void => {
        const c = addComponent(d, sid, { symbolId, ref, value, footprintId, x: 260 + d.sheets[0].components.length * 10, y: 120 });
        for (const [pin, net] of Object.entries(nets)) connectPinToNet(d, sid, c.id, pin, net);
      };
      put('R', 'R9', '10m', 'R_1206', { '1': '+3V3', '2': 'LOAD' });
      put('Conn_01x02', 'J3', 'LOAD', 'PinHeader_1x02_P2.54', { '1': 'LOAD', '2': 'GND' });
      put('Amp', 'U2', 'INA', 'SOT-23-5', { '3': '+3V3', '4': 'LOAD', '5': '+5V', '2': 'GND', '1': 'SIG' });
      d.board.rules.netCurrents = { '+3V3': 2, LOAD: 2 };
      syncBoard(d);
    });
    expect(findSwitchers(bare).map((q) => q.chip)).toEqual(['U1']);
    const arranged = (seed: number): Project => produce(bare, (d) => applyPlacement(d, autoplace(bare, { seed }).placed));
    for (const seed of [3, 6]) {
      const { r, done } = traced(arranged(seed));
      expect(r.failed, `arrangement ${seed}`).toEqual([]);
      expect(errors(done), `arrangement ${seed}`).toEqual([]);
      expect(senseJoints(done, copperItems(done)), `arrangement ${seed}`).toEqual([]);
    }
    // A large capacitor of the converter's output that somebody joined to the pin: the copper of the current comes
    // to it all the same, among the first, and the pin goes to its resistor when its own turn comes.
    const p0 = arranged(3), pin = padOf(p0, 'U2.3'), bulk = padOf(p0, 'C7.1');
    expect([pin.x, pin.y, bulk.x, bulk.y].map((v) => Math.round(v * 100) / 100)).toEqual([19.55, 19.11, 19.59, 16.5]);
    const linked = produce(p0, (d) => { d.board.tracks.push({ id: 'link', net: '+3V3', layer: 'F.Cu', width: 0.2, x1: pin.x, y1: pin.y, x2: bulk.x, y2: bulk.y }); });
    expect(joined(linked, 'U2.3', 'C7.1')).toBe(true);
    const { r, lines, done } = traced(linked);
    expect(r.failed).toEqual([]);
    expect(lines.filter((l) => l.startsWith('round'))).toEqual(['round 1: 0 open']);
    expect(errors(done)).toEqual([]);
    expect(joined(done, 'C7.1', 'FB1.2')).toBe(true);
    expect(said(done, 'sense-point')).toEqual([]);
  });
});
