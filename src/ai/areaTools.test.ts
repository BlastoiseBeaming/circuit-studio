// Copper areas through the tools: the shape as it is said, and what the answer says came of it.
import { beforeEach, describe, expect, it } from 'vitest';
import { doc } from '../core/store';
import { newProject } from '../core/project';
import type { FootprintDef, Zone } from '../core/types';
import { analyzeConnectivity, copperItems } from '../core/board';
import { runDrc } from '../core/drc';
import { polyArea, polyBBox, pointInPoly } from '../core/geom';
import { widthOn } from '../core/ampacity';
import { pointInFill, unfedFills, zoneFills } from '../core/zones';
import { describeCall, executeTool, newToolContext, TOOLS, type ToolContext } from './tools';
import { AREA_TOOLS } from './areaTools';

let ctx: ToolContext;

async function call<T = Record<string, unknown>>(name: string, input: unknown = {}): Promise<T> {
  const out = await executeTool(name, input, ctx);
  if (out.isError) throw new Error(`${name} failed: ${out.content}`);
  return JSON.parse(out.content) as T;
}
async function fails(name: string, input: unknown = {}): Promise<string> {
  const before = doc.get();
  const out = await executeTool(name, input, ctx);
  expect(out.isError, `${name} ${JSON.stringify(input)} should fail, got ${out.content}`).toBe(true);
  expect(out.content, 'a refusal in words, not a crash').not.toMatch(/failed:|undefined|NaN/);
  expect(doc.get(), 'a refused call changes nothing').toBe(before);
  return out.content;
}

interface Answer {
  id: string; net: string; layer: string; corners: number; extent: number[]; took_away?: string;
  copper_mm2: number; joins?: string[]; joins_by_a_track?: string[]; vias_in_it?: number;
  in_pieces?: { copper_mm2: number; joins: string[]; joins_by_a_track?: string[]; vias_in_it?: number; tracks_in_it?: number }[]; pieces_note?: string;
  not_reached?: string[]; pads_over_it_on_another_layer?: string[]; flows_round?: string[]; gives_way_to?: string[]; keeps_its_place_in?: string[];
  tracks_in_it?: number; check_board_on_this_net?: string | string[];
  short_of_its_current_before?: string[]; short_of_its_current_now?: string | string[];
  narrowest_between_what_it_joins_mm?: number | string; narrow_on_the_way_to?: string[]; for_its_current?: string;
  waits_for?: string; no_copper?: string; unrouted_connections: number; open_on_this_net?: number;
}
const area = (input: Record<string, unknown>): Promise<Answer> => call<Answer>('add_copper_area', input);

const row = (w: number, h: number, n = 1, pitch = 0): FootprintDef => ({
  id: `ROW_${w}x${h}_${n}_${pitch}`, name: `ROW_${w}x${h}_${n}_${pitch}`, graphics: [], smd: true,
  pads: Array.from({ length: n }, (_, i) => ({ number: `${i + 1}`, type: 'smd' as const, shape: 'rect' as const, x: (i - (n - 1) / 2) * pitch, y: 0, w, h })),
});
const PIN: FootprintDef = { id: 'PIN', name: 'PIN', graphics: [], smd: false, pads: [{ number: '1', type: 'thru', shape: 'circle', x: 0, y: 0, w: 1.6, h: 1.6, drill: 0.8 }] };

const zone = (id: string): Zone => doc.get().board.zones.find((z) => z.id === id)!;
const fillOf = (id: string) => zoneFills(doc.get()).get(id) ?? [];
const joined = (a: string, b: string): boolean => {
  const c = analyzeConnectivity(doc.get()), at = (label: string) => c.cluster.get(c.items.find((i) => i.label === label)!.key);
  return at(a) === at(b);
};
const errors = (): string[] => runDrc(doc.get()).filter((v) => v.severity === 'error' && v.code !== 'unrouted').map((v) => v.message);
const track = (id: string, net: string, x1: number, y1: number, x2: number, y2: number, layer: 'F.Cu' | 'B.Cu' = 'F.Cu', width = 0.25) => doc.update((d) => { d.board.tracks.push({ id, net, layer, width, x1, y1, x2, y2 }); });

/**
 * A board of 30 x 20 mm, two layers. J1 and F1 are single pads of 2 x 2 on VBUS, 20 mm apart on y = 10. C1 lies
 * below the line between them, its pad 1 on VBUS and its pad 2 on GND. R1 above carries two signals. B1 is a VBUS
 * pad on the back, B2 a signal pad on the back under the line from J1 to F1, H1 a VBUS pin with a hole in the
 * corner. VBUS is stated to carry 5 A.
 */
beforeEach(async () => {
  doc.load(newProject('test'));
  ctx = newToolContext();
  ctx.sheetId = doc.get().sheets[0].id;
  doc.update((d) => {
    const put = (ref: string, x: number, y: number, nets: string[], o: { w?: number; h?: number; pitch?: number; side?: 'top' | 'bottom' } = {}) => {
      const fp = row(o.w ?? 1, o.h ?? 1, nets.length, o.pitch ?? 0);
      d.footprints[fp.id] = fp;
      d.board.components.push({ id: `c-${ref}`, ref, value: '', footprintId: fp.id, x, y, rot: 0, side: o.side ?? 'top', padNets: Object.fromEntries(nets.map((n, i) => [`${i + 1}`, n])) });
    };
    put('J1', 5, 10, ['VBUS'], { w: 2, h: 2 });
    put('F1', 25, 10, ['VBUS'], { w: 2, h: 2 });
    put('C1', 15, 13, ['VBUS', 'GND'], { pitch: 2 });
    put('R1', 15, 5, ['SIG', 'SIG2'], { pitch: 2 });
    put('B1', 15, 16.5, ['VBUS'], { side: 'bottom' });
    put('B2', 20, 10, ['SIG'], { side: 'bottom' });
    d.footprints.PIN = PIN;
    d.board.components.push({ id: 'c-H1', ref: 'H1', value: '', footprintId: 'PIN', x: 27, y: 3, rot: 0, side: 'top', padNets: { 1: 'VBUS' } });
    d.board.rules.netCurrents = { VBUS: 5 };
  });
  await call('set_board_outline', { shape: 'rectangle', width: 30, height: 20 });
});

describe('a copper area round pads', () => {
  it('takes them in with the margin, on the layer they are on, and joins them', async () => {
    const before = analyzeConnectivity(doc.get()).ratsnest.length;
    const r = await area({ net: 'VBUS', around: ['J1.1', 'F1.1'] });
    const z = zone(r.id);
    expect(z).toMatchObject({ net: 'VBUS', layer: 'F.Cu', relief: 'none' });
    expect(r).toMatchObject({ net: 'VBUS', layer: 'F.Cu', corners: z.pts.length / 2 });
    // The two pads reach from 4 to 26 and from 9 to 11; half a millimetre round that.
    expect(r.extent).toEqual([3.5, 8.5, 26.5, 11.5]);
    expect(polyBBox(z.pts)).toMatchObject({ x1: 3.5, y1: 8.5, x2: 26.5, y2: 11.5 });
    // Nothing is in its way here: the copper is the outline.
    expect(r.copper_mm2).toBeCloseTo(Math.abs(polyArea(z.pts)), 0);
    // A box of 23 x 3 less its four rounded corners.
    expect(r.copper_mm2).toBeGreaterThan(68.6);
    expect(r.copper_mm2).toBeLessThan(23 * 3 - (4 - Math.PI) * 0.25 + 0.01);
    expect(r.joins).toEqual(['J1.1', 'F1.1']);
    expect(joined('J1.1', 'F1.1')).toBe(true);
    expect(r.unrouted_connections).toBe(before - 1);
    // The capacitor, the pad on the back and the pin are still to be joined.
    expect(r.open_on_this_net).toBe(3);
    expect(errors()).toEqual([]);
    for (const k of ['in_pieces', 'not_reached', 'flows_round', 'waits_for', 'no_copper', 'gives_way_to', 'keeps_its_place_in', 'pads_over_it_on_another_layer', 'vias_in_it', 'took_away'] as const) expect(r[k], k).toBeUndefined();
    expect(describeCall('add_copper_area', { net: 'VBUS', around: ['J1.1'] })).toBe('Adding a VBUS copper area');
    expect(describeCall('add_copper_area', { net: 'VBUS', layer: 'B.Cu', box: [1, 1, 2, 2] })).toBe('Adding a VBUS copper area on B.Cu');
  });

  it('takes a part alone for all its pads on the net, and stands off as far as it is told', async () => {
    const r = await area({ net: 'VBUS', around: ['J1', 'C1'], margin: 1.5 });
    expect(r.joins).toEqual(['J1.1', 'C1.1']);
    // The capacitor's other pad is ground: the copper flows round it.
    expect(r.flows_round).toEqual(['GND: 1 piece of copper']);
    expect(pointInFill(fillOf(r.id), 16, 13)).toBe(-1);
    expect(r.extent).toEqual([2.5, 7.5, 16, 15]);
    // No margin at all is the pads' own outline.
    const tight = await area({ net: 'VBUS', around: ['F1.1'], margin: 0 });
    expect(tight.extent).toEqual([23.99, 8.99, 26.01, 11.01]);
    expect(tight.joins).toEqual(['F1.1']);
    // A part with two pads under one number: both are taken in, and the pad is named once.
    doc.update((d) => {
      const twin = row(1, 1, 2, 3);
      d.footprints.TWIN = { ...twin, id: 'TWIN', name: 'TWIN', pads: twin.pads.map((q) => ({ ...q, number: '1' })) };
      d.board.components.push({ id: 'c-X1', ref: 'X1', value: '', footprintId: 'TWIN', x: 8, y: 17, rot: 0, side: 'top', padNets: { 1: 'VBUS' } });
    });
    const twin = await area({ net: 'VBUS', around: ['X1'] });
    expect(twin.extent).toEqual([5.5, 16, 10.5, 18]);
    expect(twin.joins).toEqual(['X1.1']);
  });

  it('cuts a long list short and says how many more there are', async () => {
    doc.update((d) => {
      d.footprints[row(0.5, 0.5).id] = row(0.5, 0.5);
      for (let i = 0; i < 22; i++) d.board.components.push({ id: `c-K${i}`, ref: `K${i}`, value: '', footprintId: row(0.5, 0.5).id, x: 3 + i, y: 18, rot: 0, side: 'top', padNets: { 1: 'VBUS' } });
    });
    const r = await area({ net: 'VBUS', layer: 'B.Cu', box: [2, 17, 26, 19] });
    expect(r.pads_over_it_on_another_layer).toHaveLength(21);
    expect(r.pads_over_it_on_another_layer!.slice(18)).toEqual(['K18.1', 'K19.1', 'and 2 more']);
    // On their own layer they are joined, all 22, and the list is as short.
    const front = await area({ net: 'VBUS', layer: 'F.Cu', box: [2, 17, 26, 19] });
    expect(front.joins).toHaveLength(21);
    expect(front.joins![20]).toBe('and 2 more');
  });

  it('wants the layer said where the pads do not say it', async () => {
    expect(await fails('add_copper_area', { net: 'VBUS', around: ['J1.1', 'B1.1'] })).toMatch(/both sides of the board: say the layer/);
    expect(await fails('add_copper_area', { net: 'VBUS', around: ['H1.1'] })).toMatch(/have holes and are on every layer: say the layer/);
    // A pin with a hole decides nothing, the pad beside it does.
    expect((await area({ net: 'VBUS', around: ['H1.1', 'F1.1'] })).layer).toBe('F.Cu');
    // Said, it is taken: the pad on the back is in the copper, the one on the front lies over it.
    const r = await area({ net: 'VBUS', around: ['J1.1', 'B1.1'], layer: 'B.Cu' });
    expect(r.layer).toBe('B.Cu');
    expect(r.joins).toEqual(['B1.1']);
    expect(r.pads_over_it_on_another_layer).toEqual(['J1.1']);
    expect(joined('J1.1', 'B1.1')).toBe(false);
  });

  it('refuses pads that are not there or not on the net', async () => {
    expect(await fails('add_copper_area', { net: 'VBUS', around: ['R1.1'] })).toBe('R1.1 is on SIG, not on VBUS: an area joins only pads of its own net.');
    expect(await fails('add_copper_area', { net: 'VBUS', around: ['Q9'] })).toBe('There is no part Q9 on the board.');
    expect(await fails('add_copper_area', { net: 'VBUS', around: ['R1'] })).toBe('R1 has no pad on VBUS.');
    expect(await fails('add_copper_area', { net: 'VBUS', around: ['J1.7'] })).toMatch(/J1 has no pad "7"/);
    expect(await fails('add_copper_area', { net: 'VBUS', around: [] })).toMatch(/around needs the pads to take in/);
    expect(await fails('add_copper_area', { net: 'VBUS', around: ['J1'], margin: 11 })).toMatch(/0 to 10 mm/);
    expect(await fails('add_copper_area', { net: 'VBUS', around: ['J1'], margin: -1 })).toMatch(/0 to 10 mm/);
  });
});

describe('a copper area along a line, in a box, or by its corners', () => {
  it('follows a line at the width given', async () => {
    const r = await area({ net: 'VBUS', layer: 'F.Cu', along: [5, 10, 12, 10, 12, 3, 20, 3, 20, 10, 25, 10], width: 2.5 });
    expect(r.joins).toEqual(['J1.1', 'F1.1']);
    const b = polyBBox(zone(r.id).pts);
    expect(b.x1).toBeCloseTo(3.75, 1);
    expect(b.y1).toBeCloseTo(1.75, 1);
    expect(b.x2).toBeCloseTo(26.25, 1);
    expect(b.y2).toBeCloseTo(11.25, 1);
    // The strip is as wide as it was made, less what its rounded corners are drawn short by.
    expect(r.narrowest_between_what_it_joins_mm).toBe(2.45);
    expect(r.for_its_current).toBe('5 A asks for 1.85 mm of copper on F.Cu: it is that wide everywhere between what it joins.');
    // The space inside the detour stays free.
    expect(pointInFill(fillOf(r.id), 16, 8)).toBe(-1);
    expect(await fails('add_copper_area', { net: 'VBUS', layer: 'F.Cu', along: [1, 1, 5, 5] })).toMatch(/along needs width/);
    expect(await fails('add_copper_area', { net: 'VBUS', layer: 'F.Cu', along: [1, 1, 5, 5], width: 0.05 })).toMatch(/along needs width/);
    expect(await fails('add_copper_area', { net: 'VBUS', layer: 'F.Cu', along: [1, 1], width: 2 })).toMatch(/along has to be a flat list of numbers .* 2 points or more/);
    expect(await fails('add_copper_area', { net: 'VBUS', layer: 'F.Cu', along: [1, 1, 5], width: 2 })).toMatch(/flat list/);
  });

  it('is the box or the corners it was given', async () => {
    const box = await area({ net: 'VBUS', layer: 'F.Cu', box: [3, 8, 27, 12] });
    expect(zone(box.id).pts).toEqual([3, 8, 27, 8, 27, 12, 3, 12]);
    expect(box.corners).toBe(4);
    expect(box.joins).toEqual(['J1.1', 'F1.1']);
    // Corners are kept to the micron.
    const shape = await area({ net: 'VBUS', layer: 'F.Cu', points: [12.00049, 11.5, 18, 11.49951, 15, 15] });
    expect(zone(shape.id).pts).toEqual([12, 11.5, 18, 11.5, 15, 15]);
    expect(shape.joins).toEqual(['C1.1']);
    // Asked for, the pads in it get spokes; left alone they are solid.
    expect(zone(box.id).relief).toBe('none');
    const spoked = await area({ net: 'VBUS', layer: 'B.Cu', box: [25, 1, 29, 5], relief: 'through-hole' });
    expect(zone(spoked.id).relief).toBeUndefined();
    expect(spoked.joins).toEqual(['H1.1']);
    expect(zone((await area({ net: 'VBUS', layer: 'B.Cu', box: [24, 1, 29, 5], relief: 'all' })).id).relief).toBe('all');
  });

  it('refuses a shape that is none, lies nowhere, or is there already', async () => {
    expect(await fails('add_copper_area', { net: 'VBUS', layer: 'F.Cu', box: [5, 5, 3, 8] })).toMatch(/x1 < x2 and y1 < y2/);
    expect(await fails('add_copper_area', { net: 'VBUS', layer: 'F.Cu', box: [5, 5, 8] })).toMatch(/flat list|x1 < x2/);
    expect(await fails('add_copper_area', { net: 'VBUS', layer: 'F.Cu', box: [1, 1, 5, 5, 9, 9] })).toMatch(/x1 < x2 and y1 < y2/);
    expect(await fails('add_copper_area', { net: 'VBUS', layer: 'F.Cu', points: [1, 1, 5, 5, 5, 1, 1, 5] })).toMatch(/crosses itself/);
    expect(await fails('add_copper_area', { net: 'VBUS', layer: 'F.Cu', points: [1, 1, 5, 5] })).toMatch(/3 points or more/);
    expect(await fails('add_copper_area', { net: 'VBUS', layer: 'F.Cu', points: [1, 1, 5, 5, 'x', 2] })).toMatch(/every item of "points" must be number/);
    expect(await fails('add_copper_area', { net: 'VBUS', layer: 'F.Cu', points: [1, 1, 5, 5, 5, 1, 9] })).toMatch(/flat list of numbers/);
    expect(await fails('add_copper_area', { net: 'VBUS', layer: 'F.Cu', points: [1, 1, 3, 3, 5, 5] })).toMatch(/too small to hold copper/);
    expect(await fails('add_copper_area', { net: 'VBUS', layer: 'F.Cu', box: [1, 1, 1.2, 9] })).toMatch(/too small to hold copper/);
    expect(await fails('add_copper_area', { net: 'VBUS', layer: 'F.Cu', box: [1, 1, 9, 1.2] })).toMatch(/too small to hold copper/);
    const round = Array.from({ length: 401 }, (_, i) => [15 + 8 * Math.cos((i * 2 * Math.PI) / 401), 10 + 8 * Math.sin((i * 2 * Math.PI) / 401)]).flat();
    expect(await fails('add_copper_area', { net: 'VBUS', layer: 'F.Cu', points: round })).toBe('The outline has 401 corners; 400 is the most.');
    await area({ net: 'VBUS', layer: 'F.Cu', points: round.slice(2) });
    expect(await fails('add_copper_area', { net: 'VBUS', layer: 'F.Cu', box: [100, 100, 105, 105] })).toMatch(/lies off the board, at \[100, 100, 105, 105\]/);
    expect(await fails('add_copper_area', { net: 'VBUS', box: [1, 1, 5, 5] })).toBe('Say the layer the copper goes on.');
    expect(await fails('add_copper_area', { net: 'VBUS', layer: 'In1.Cu', box: [1, 1, 5, 5] })).toMatch(/2 copper layers, so there is no In1.Cu/);
    expect(await fails('add_copper_area', { net: 'NOPE', layer: 'F.Cu', box: [1, 1, 5, 5] })).toMatch(/No pad on the board is on net "NOPE"/);
    // One way of saying the shape, and one only.
    expect(await fails('add_copper_area', { net: 'VBUS', layer: 'F.Cu' })).toMatch(/Say the shape one way/);
    expect(await fails('add_copper_area', { net: 'VBUS', around: ['J1'], box: [1, 1, 5, 5] })).toMatch(/Say the shape one way/);
    const first = await area({ net: 'VBUS', layer: 'F.Cu', box: [3, 8, 27, 12] });
    expect(await fails('add_copper_area', { net: 'VBUS', layer: 'F.Cu', box: [3, 8, 27, 12] })).toBe(`There is that very area already: ${first.id}.`);
    // The same box on the other layer, or for another net, is another area.
    await area({ net: 'VBUS', layer: 'B.Cu', box: [3, 8, 27, 12] });
    await area({ net: 'GND', layer: 'F.Cu', box: [3, 8, 27, 12] });
    expect(doc.get().board.zones).toHaveLength(4);
  });
});

describe('what came of an area', () => {
  it('is said piece by piece where another net cuts it apart', async () => {
    track('cut', 'SIG', 10, 2, 10, 18);
    const r = await area({ net: 'VBUS', around: ['J1', 'F1', 'C1.1'] });
    expect(r.joins).toBeUndefined();
    expect(r.in_pieces).toHaveLength(2);
    // The larger piece first.
    expect(r.in_pieces![0].joins).toEqual(['F1.1', 'C1.1']);
    expect(r.in_pieces![1].joins).toEqual(['J1.1']);
    expect(r.in_pieces![0].copper_mm2).toBeGreaterThan(r.in_pieces![1].copper_mm2);
    expect(r.in_pieces![0].copper_mm2 + r.in_pieces![1].copper_mm2).toBeCloseTo(r.copper_mm2, 1);
    expect(r.pieces_note).toMatch(/came out in 2 pieces that do not touch each other/);
    expect(r.flows_round).toEqual(['GND: 1 piece of copper', 'SIG: 1 piece of copper']);
    expect(joined('J1.1', 'F1.1')).toBe(false);
    expect(joined('C1.1', 'F1.1')).toBe(true);
    // Each piece is wide enough in itself, and that is all that is said of the current.
    expect(r.for_its_current).toMatch(/each piece is that wide between what it joins, but the pieces are not joined to each other/);
    expect(errors()).toEqual([]);
  });

  it('names the pads in it that the copper does not get to, and what is in the way', async () => {
    // A pad of 0.12 mm between two tracks at the clearance: what is left for copper beside it is thinner than a pour may be.
    doc.update((d) => {
      d.footprints.SLIM = { ...row(0.12, 1), id: 'SLIM', name: 'SLIM' };
      d.board.components.push({ id: 'c-P1', ref: 'P1', value: '', footprintId: 'SLIM', x: 10, y: 10, rot: 0, side: 'top', padNets: { 1: 'VBUS' } });
    });
    const off = 0.06 + doc.get().board.rules.clearance + 0.125;
    track('left', 'SIG', 10 - off, 7, 10 - off, 13);
    track('right', 'SIG2', 10 + off, 7, 10 + off, 13);
    const r = await area({ net: 'VBUS', layer: 'F.Cu', box: [8, 8.5, 12, 11.5] });
    expect(r.not_reached).toEqual(['P1.1: a track of SIG is 0.2 mm from it']);
    // So there is nothing of its net in the copper, and no copper: said for what it is, not as if no pad were there.
    expect(r.copper_mm2).toBe(0);
    expect(r.joins).toBeUndefined();
    expect(r.waits_for).toMatch(/^No copper yet: it does not get to the pads of VBUS that lie in it \(not_reached says what is in the way\)/);
    expect(errors()).toEqual([]);
    // With nothing of another net near, it is the board that allows no copper there.
    doc.update((d) => { d.board.components.find((c) => c.ref === 'P1')!.x = 0.2; });
    const edge = await area({ net: 'VBUS', layer: 'F.Cu', box: [0, 8.5, 2, 11.5] });
    expect(edge.not_reached).toEqual(["P1.1: no copper may be there (the board's edge or a copper-free area)"]);
  });

  it('keeps its place in a larger pour of another net, and gives way to a smaller one', async () => {
    await call('add_copper_pour', { net: 'GND', layer: 'F.Cu' });
    const plane = doc.get().board.zones[0].id;
    expect(pointInFill(fillOf(plane), 15, 10)).toBeGreaterThanOrEqual(0);
    const r = await area({ net: 'VBUS', around: ['J1', 'F1'] });
    expect(r.keeps_its_place_in).toEqual(['the GND pour, which flows round it']);
    expect(r.gives_way_to).toBeUndefined();
    expect(pointInFill(fillOf(plane), 15, 10)).toBe(-1);
    expect(pointInFill(fillOf(r.id), 15, 10)).toBe(0);
    expect(r.joins).toEqual(['J1.1', 'F1.1']);
    expect(errors()).toEqual([]);
    // A smaller area of a third net in the middle of it: that one stays, and this copper is in two pieces now.
    doc.update((d) => { d.board.components.find((c) => c.ref === 'R1')!.y = 10; });
    const small = await area({ net: 'SIG', layer: 'F.Cu', box: [13, 8, 14.6, 12] });
    expect(small.keeps_its_place_in).toEqual(['the GND pour, which flows round it', 'the VBUS pour, which flows round it']);
    const again = await area({ net: 'VBUS', around: ['J1', 'F1'], margin: 0.6, instead_of: r.id });
    expect(again.gives_way_to).toEqual([`the SIG pour ${small.id}, which is smaller and keeps its place`]);
    expect(again.in_pieces).toHaveLength(2);
    // An area in the far corner meets the plane and nothing else; one on the back meets nothing at all.
    const far = await area({ net: 'SIG2', layer: 'F.Cu', box: [27, 17, 29, 19] });
    expect(far.keeps_its_place_in).toEqual(['the GND pour, which flows round it']);
    expect(far.gives_way_to).toBeUndefined();
    const back = await area({ net: 'VBUS', layer: 'B.Cu', box: [3, 8, 27, 12] });
    expect(back.keeps_its_place_in).toBeUndefined();
    expect(back.gives_way_to).toBeUndefined();
    // Copper of its own net is nothing it has to keep clear of, and neither is an area where no copper may be.
    const same = await area({ net: 'GND', layer: 'F.Cu', box: [1, 1, 4, 4] });
    expect(same.keeps_its_place_in).toBeUndefined();
    await call('add_copper_free_area', { x1: 20, y1: 15, x2: 26, y2: 19 });
    const beside = await area({ net: 'SIG2', layer: 'F.Cu', box: [21, 16, 25, 18], instead_of: far.id });
    expect(beside.keeps_its_place_in).toEqual(['the GND pour, which flows round it']);
    expect(beside.gives_way_to).toBeUndefined();
    expect(beside.no_copper).toMatch(/No copper can be here/);
  });

  it('measures its narrowest place between what it joins, and holds that against the current of the net', async () => {
    // Two tracks from above and below leave 1.6 mm between their ends on the line from J1 to F1:
    // less the half width of each end and the clearance round it, 0.95 mm of copper.
    track('up', 'SIG', 10, 2, 10, 9.2);
    track('down', 'SIG', 10, 10.8, 10, 18);
    const r = await area({ net: 'VBUS', around: ['J1', 'F1', 'C1.1'] });
    expect(r.joins).toEqual(['J1.1', 'F1.1', 'C1.1']);
    expect(r.flows_round).toEqual(['GND: 1 piece of copper', 'SIG: 2 pieces of copper']);
    expect(r.narrowest_between_what_it_joins_mm).toBe(0.9);
    expect(r.narrow_on_the_way_to).toEqual(['J1.1']);
    // A pinch that short loses its heat into the wide copper on either side, as a short piece of track does into a
    // pad: it carries many times what a long strip of 0.95 mm would (2.6 A), though never more than the 33 A that
    // copper lets through where it opens out again.
    const short = /^5 A asks for 1\.85 mm of copper on F\.Cu\. This narrows to about 0\.9 mm on the way to J1\.1, but the narrow place is short or has ways round it: the copper there is good for about (\d+) A, as the board check reckons it\.$/.exec(r.for_its_current!);
    expect(Number(short?.[1])).toBeGreaterThan(20);
    expect(Number(short?.[1])).toBeLessThanOrEqual(33);
    expect(runDrc(doc.get()).filter((v) => v.code === 'track-current')).toEqual([]);
    // A hole in the middle of a wide place is two ways round, each narrow and each a little longer than the pinch
    // was: together they carry more than the one did, and no more than twice what copper lets through one.
    doc.update((d) => { d.board.tracks = [{ id: 'mid', net: 'SIG', layer: 'F.Cu', width: 0.25, x1: 10, y1: 9.9, x2: 10, y2: 10.1 }]; });
    const round = await area({ net: 'VBUS', around: ['J1', 'F1'], instead_of: r.id });
    expect(round.narrowest_between_what_it_joins_mm).toBe(1.05);
    const two = /is short or has ways round it: the copper there is good for about (\d+) A, as the board check reckons it\.$/.exec(round.for_its_current!);
    expect(Number(two?.[1])).toBeGreaterThan(1.3 * Number(short?.[1]));
    expect(Number(two?.[1])).toBeLessThanOrEqual(66);
    expect(runDrc(doc.get()).filter((v) => v.code === 'track-current')).toEqual([]);
    // A strip of 1 mm all the 18 mm from the one pad to the other is another matter: its middle is 9 widths from
    // either pad, which with the width it takes to open out makes 10, and 33.1 A / 10 is all it carries.
    doc.update((d) => { d.board.tracks = []; });
    const strip = await area({ net: 'VBUS', along: [5, 10, 25, 10], width: 1, layer: 'F.Cu', instead_of: round.id });
    expect(strip.joins).toEqual(['J1.1', 'F1.1']);
    expect(strip.narrowest_between_what_it_joins_mm).toBe(0.95);
    expect(strip.for_its_current).toBe('5 A asks for 1.85 mm of copper on F.Cu. This narrows to about 0.95 mm on the way to F1.1, and the copper there is good for about 3.3 A: too little, and check_board warns of it. Widen the area there, or move what cuts into it (look_at_board shows it).');
    // And the board check does warn, though there is no track on the board: the connector and the fuse are joined by the strip.
    const warned = runDrc(doc.get()).filter((v) => v.code === 'track-current');
    // The answer passes on what the check says about the net, in the check's own words.
    expect(strip.check_board_on_this_net).toEqual(warned.map((v) => v.message));
    expect(warned.map((v) => v.message)).toEqual(['VBUS: up to 5 A go through J1.1, and the copper between it and F1.1 is good for about 3.3 A: the VBUS pour on F.Cu, which has only 1.00 mm of copper across there for about 18 mm. It takes about 1.55 mm across in all: widen the copper there, move what cuts into it, or lay a track or vias beside it']);
    expect(warned[0]).toMatchObject({ severity: 'warning', layer: 'F.Cu', ids: [strip.id] });
    expect(Math.hypot(warned[0].x! - 15, warned[0].y! - 10)).toBeLessThan(1);
    // What it asks for does clear it.
    const wider = await area({ net: 'VBUS', along: [5, 10, 25, 10], width: 1.55, layer: 'F.Cu', instead_of: strip.id });
    expect(wider.for_its_current).toMatch(/^5 A asks for 1\.85 mm of copper on F\.Cu\. This narrows to about 1\.5 mm on the way to F1\.1, but the narrow place is short or has ways round it: the copper there is good for about 4\.\d A, as the board check reckons it\.$/);
    expect(runDrc(doc.get()).filter((v) => v.code === 'track-current')).toEqual([]);
    doc.update((d) => { d.board.zones = []; });
    track('up', 'SIG', 10, 2, 10, 9.2);
    track('down', 'SIG', 10, 10.8, 10, 18);
    // Without a current stated the width is still said, and nothing is made of it.
    doc.update((d) => { d.board.rules.netCurrents = {}; });
    const plain = await area({ net: 'VBUS', around: ['J1', 'F1', 'C1.1'], margin: 0.6 });
    expect(plain.narrowest_between_what_it_joins_mm).toBe(0.9);
    expect(plain.for_its_current).toBeUndefined();
  });

  it('says the narrowest of all its pieces, whichever comes first', async () => {
    // Cut in two at x = 17. The larger piece, on the left, has the tighter neck: 1 mm between the ends of two
    // tracks, 0.35 mm of copper (said as 0.3: widths are given in steps of 0.05, never more than there is).
    // The piece on the right has one of 1.6 mm, 0.95 mm of copper.
    doc.update((d) => {
      d.footprints[row(1, 1).id] = row(1, 1);
      for (const [ref, x] of [['L1', 13], ['R9', 19.5]] as const) d.board.components.push({ id: `c-${ref}`, ref, value: '', footprintId: row(1, 1).id, x, y: 10, rot: 0, side: 'top', padNets: { 1: 'VBUS' } });
    });
    track('cut', 'SIG', 17, 2, 17, 18);
    track('a', 'SIG', 9, 2, 9, 9.5);
    track('b', 'SIG', 9, 10.5, 9, 18);
    track('c', 'SIG2', 22, 2, 22, 9.2);
    track('d', 'SIG2', 22, 10.8, 22, 18);
    const r = await area({ net: 'VBUS', layer: 'F.Cu', box: [3, 8, 27, 12] });
    expect(r.in_pieces!.map((q) => q.joins)).toEqual([['J1.1', 'L1.1'], ['F1.1', 'R9.1']]);
    expect(r.narrowest_between_what_it_joins_mm).toBe(0.3);
    expect(r.narrow_on_the_way_to).toEqual(['L1.1']);
    // 0.35 mm, but over a third of a millimetre: still good for more than the net carries.
    expect(r.for_its_current).toMatch(/^5 A asks for 1\.85 mm of copper on F\.Cu\. This narrows to about 0\.3 mm on the way to L1\.1, but the narrow place is short or has ways round it: the copper there is good for about \d\d A, as the board check reckons it\.$/);
  });

  it('holds it against what the current asks for on the layer it is on', async () => {
    // Inside a board of four layers the copper is thinner and loses its heat worse: the same 5 A ask for far more of it.
    doc.update((d) => { d.board.copperLayers = 4; });
    await call('place_via', { x: 5, y: 10, net: 'VBUS' });
    await call('place_via', { x: 25, y: 10, net: 'VBUS' });
    const inner = Math.ceil(widthOn(doc.get().board.rules, 'In1.Cu', 5) * 20 - 1e-9) / 20;
    expect(inner).toBeGreaterThan(4);
    const r = await area({ net: 'VBUS', layer: 'In1.Cu', box: [3, 8, 27, 12] });
    expect(r.vias_in_it).toBe(2);
    expect(r.joins).toEqual([]);
    // A strip of 4 mm where 9.45 mm are asked for, with no pad in it and nothing wider at either end to take its
    // heat: it carries its share by its width, 5 A x 3.95 / 9.45.
    // The check warns about the net, but of the single via at either end, which carries less still: the answer
    // says which it is, and does not claim a warning about the area that the check does not give.
    expect(r.for_its_current).toBe(`5 A asks for ${inner} mm of copper on In1.Cu. This narrows to about 3.95 mm on the way to via at (25, 10), and the copper there is good for about 2.1 A: too little where the net's current has to get through there. check_board warns about VBUS as it is, of a place that holds the current back more (check_board_on_this_net): once that is mended, this may be next.`);
    expect(r.check_board_on_this_net).toEqual(['VBUS: up to 5 A go through J1.1, and the copper between it and F1.1 is good for about 1.9 A: a single via of 0.30 mm. Put 3 vias side by side']);
    expect(r.check_board_on_this_net).toEqual(runDrc(doc.get()).filter((v) => v.code === 'track-current').map((v) => v.message));
    // On the back 1.85 mm would do, but the signal pad there leaves 1.3 mm either side of it.
    const outer = await area({ net: 'VBUS', layer: 'B.Cu', box: [3, 8, 27, 12] });
    expect(outer.joins).toEqual([]);
    expect(outer.flows_round).toEqual(['SIG: 1 piece of copper']);
    expect(outer.narrow_on_the_way_to).toEqual(['via at (25, 10)']);
    // Either side of the pad, and short: more than enough.
    expect(outer.for_its_current).toMatch(/^5 A asks for 1\.85 mm of copper on B\.Cu\. This narrows to about 1\.25 mm on the way to via at \(25, 10\), but the narrow place is short or has ways round it: the copper there is good for about \d\d A, as the board check reckons it\.$/);
  });

  it('says what the copper of the net was short of its current by before, and what it is short by now', async () => {
    // Wide at both ends and 0.5 mm between: good for 2 A of the 5.
    track('w1', 'VBUS', 5, 10, 7, 10, 'F.Cu', 1.85);
    track('w2', 'VBUS', 7, 10, 23, 10, 'F.Cu', 0.5);
    track('w3', 'VBUS', 23, 10, 25, 10, 'F.Cu', 1.85);
    const before = 'VBUS: up to 5 A go through J1.1, and the copper between it and F1.1 is good for about 2 A: a track only 0.50 mm wide. Make it about 1.85 mm wide, or use a copper pour';
    // An area that has nothing to do with the thin piece: the same as before, and it is said so.
    const aside = await area({ net: 'VBUS', layer: 'F.Cu', box: [3, 14, 7, 18] });
    expect(aside.short_of_its_current_before).toEqual([before]);
    expect(aside.short_of_its_current_now).toMatch(/^The same: this area changed nothing about it\./);
    // A strip of 0.5 mm over it: the check is content with the two together, and they are still short of the 5 A.
    const along = [6.5, 10, 23.5, 10];
    const some = await area({ net: 'VBUS', layer: 'F.Cu', along, width: 0.5, instead_of: aside.id });
    expect(some.check_board_on_this_net).toBe('Nothing against the copper of VBUS for its 5 A as the board stands now.');
    expect(some.short_of_its_current_before).toEqual([before]);
    expect(some.short_of_its_current_now).toEqual([expect.stringMatching(/^VBUS: up to 5 A go through J1\.1, and the copper between it and F1\.1 is good for about [34]\.\d A: the VBUS pour on F\.Cu, which has only 0\.50 mm of copper across there/)]);
    // Wide enough, nothing is short any more. (What it is put in place of was short: that is the "before".)
    const full = await area({ net: 'VBUS', layer: 'F.Cu', along, width: 2.2, instead_of: some.id });
    expect(full.short_of_its_current_before).toEqual(some.short_of_its_current_now);
    expect(full.short_of_its_current_now).toBe('Nothing: the copper of VBUS carries its current in full now.');
    // And where nothing was short, nothing is said of it: another area on top.
    const more = await area({ net: 'VBUS', layer: 'F.Cu', box: [3, 14, 7, 18] });
    expect('short_of_its_current_before' in more).toBe(false);
    expect('short_of_its_current_now' in more).toBe(false);
    // A net with no current stated is not asked about.
    track('s1', 'SIG', 5, 3, 12, 3);
    expect('short_of_its_current_before' in (await area({ net: 'SIG', layer: 'F.Cu', along: [4, 3, 13, 3], width: 1 }))).toBe(false);
  });

  it('counts the tracks it lies over as joined, and says what the board check makes of the net with it', async () => {
    // Wide at both ends and 0.5 mm between: too thin for the 5 A of the net, and the check says so.
    track('w1', 'VBUS', 5, 10, 7, 10, 'F.Cu', 1.85);
    track('w2', 'VBUS', 7, 10, 23, 10, 'F.Cu', 0.5);
    track('w3', 'VBUS', 23, 10, 25, 10, 'F.Cu', 1.85);
    const thin = (): string[] => runDrc(doc.get()).filter((v) => v.code === 'track-current').map((v) => v.message);
    expect(thin()).toEqual(['VBUS: up to 5 A go through J1.1, and the copper between it and F1.1 is good for about 2 A: a track only 0.50 mm wide. Make it about 1.85 mm wide, or use a copper pour']);
    // A narrow area over the thin piece, from the one wide track to the other, takes in no pad and no via. It
    // joins the tracks all the same, and with them it is enough for the check.
    const along = [6.5, 10, 23.5, 10];
    const r = await area({ net: 'VBUS', layer: 'F.Cu', along, width: 0.8 });
    expect(r.joins).toEqual([]);
    // The two pads that the wide tracks lead to from inside it are joined through those, and are said to be.
    expect(r.joins_by_a_track).toEqual(['J1.1', 'F1.1']);
    expect(r.not_reached).toBeUndefined();
    expect(r.vias_in_it).toBeUndefined();
    expect(r.tracks_in_it).toBe(3);
    expect(thin()).toEqual([]);
    expect(r.check_board_on_this_net).toBe('Nothing against the copper of VBUS for its 5 A as the board stands now.');
    // A track of the net on the other side of the board, right under the area, is not in it.
    track('under', 'VBUS', 12, 10, 18, 10, 'B.Cu', 0.5);
    expect((await area({ net: 'VBUS', layer: 'F.Cu', along, width: 0.8, instead_of: r.id })).tracks_in_it).toBe(3);
    doc.update((d) => { d.board.tracks = d.board.tracks.filter((t) => t.id !== 'under'); });
    // Narrower, it is not enough over that length: the answer passes on what the check says, which names the area and the track beside it.
    const less = await area({ net: 'VBUS', layer: 'F.Cu', along, width: 0.3, instead_of: doc.get().board.zones[0].id });
    expect(less.tracks_in_it).toBe(3);
    expect(thin()).toHaveLength(1);
    expect(less.check_board_on_this_net).toEqual(thin());
    expect(thin()[0]).toMatch(/the VBUS pour on F\.Cu, which has only 0\.30 mm of copper across there.*beside a track or via/);
    // A net with no current stated is not judged, and nothing is said of the check.
    track('s1', 'SIG', 5, 3, 12, 3);
    const sig = await area({ net: 'SIG', layer: 'F.Cu', along: [4, 3, 13, 3], width: 1 });
    expect(sig.tracks_in_it).toBe(1);
    // That track leads to no pad: nothing is joined through it. And a pad that lies in the copper itself is
    // joined by the copper and not named a second time for the track that ends on it.
    expect(sig.joins_by_a_track).toBeUndefined();
    const whole = await area({ net: 'VBUS', layer: 'F.Cu', along: [5, 10, 23.5, 10], width: 0.8, instead_of: doc.get().board.zones.find((z) => z.net === 'VBUS')!.id });
    expect(whole.joins).toEqual(['J1.1']);
    expect(whole.joins_by_a_track).toEqual(['F1.1']);
    expect(sig.check_board_on_this_net).toBeUndefined();
  });

  it('names a pad that a track joins to it where the copper itself stops short of the pad', async () => {
    // The pin of a chip between two pins of other nets, 0.4 mm apart: no copper of an area fits between them,
    // so the pad's own middle is bare. A track leads from the pad out into the area.
    doc.update((d) => {
      const fp = row(0.25, 1, 3, 0.4);
      d.footprints[fp.id] = fp;
      d.board.components.push({ id: 'c-U7', ref: 'U7', value: '', footprintId: fp.id, x: 15, y: 15, rot: 0, side: 'top', padNets: { 1: 'SIG', 2: 'VBUS', 3: 'SIG2' } });
    });
    track('stub', 'VBUS', 15, 15, 15, 17.5, 'F.Cu', 0.15);
    const r = await area({ net: 'VBUS', layer: 'F.Cu', box: [13, 14, 17, 18.5] });
    expect(pointInFill(fillOf(r.id), 15, 15)).toBe(-1);
    expect(r.joins).toEqual([]);
    expect(r.joins_by_a_track).toEqual(['U7.2']);
    expect(r.tracks_in_it).toBe(1);
    // It lies in the outline and is not in the copper, and is not among what the area leaves out.
    expect(r.not_reached).toBeUndefined();
    expect(joined('U7.2', 'J1.1')).toBe(false);
    // An area in two pieces, each with a track that leads to a pad: each piece names its own.
    track('cut', 'SIG', 15, 7, 15, 13);
    track('w1', 'VBUS', 5, 10, 7, 10, 'F.Cu', 0.5);
    track('w3', 'VBUS', 23, 10, 25, 10, 'F.Cu', 0.5);
    const halves = await area({ net: 'VBUS', layer: 'F.Cu', along: [6.5, 10, 23.5, 10], width: 0.8 });
    expect(halves.in_pieces).toHaveLength(2);
    expect(halves.in_pieces!.map((q) => q.joins_by_a_track).sort()).toEqual([['F1.1'], ['J1.1']]);
    expect(halves.in_pieces!.map((q) => q.tracks_in_it)).toEqual([1, 1]);
    await call('remove_copper_pour', { id: halves.id });
    // Without the track it is left out, and said to be.
    doc.update((d) => { d.board.tracks = d.board.tracks.filter((t) => t.id !== 'stub'); });
    const bare = await area({ net: 'VBUS', layer: 'F.Cu', box: [13, 14, 17, 18.5], instead_of: r.id });
    expect(bare.joins_by_a_track).toBeUndefined();
    expect(bare.not_reached).toHaveLength(1);
    expect(bare.not_reached![0]).toMatch(/^U7\.2: /);
  });

  it('is judged like a short piece of track where it ends on copper that carries the current', async () => {
    // The same narrow area, 0.3 mm wide, between the ends of two wide tracks 3 mm apart and nothing else: a track
    // of that width and length between two pads would be a short neck, and so is this. (Laid from the end of a
    // trunk to a pin, such an area used to count as a strip with nothing at either end: 0.8 A.)
    track('w1', 'VBUS', 5, 10, 13.5, 10, 'F.Cu', 1.85);
    track('w3', 'VBUS', 16.5, 10, 25, 10, 'F.Cu', 1.85);
    const r = await area({ net: 'VBUS', layer: 'F.Cu', along: [13.3, 10, 16.7, 10], width: 0.3 });
    expect(r.tracks_in_it).toBe(2);
    expect(runDrc(doc.get()).filter((v) => v.code === 'track-current')).toEqual([]);
    expect(r.check_board_on_this_net).toBe('Nothing against the copper of VBUS for its 5 A as the board stands now.');
    // Ten times as long, its shortness no longer helps, and it carries its share by its width: 5 A x 0.3 / 1.85.
    doc.update((d) => {
      d.board.tracks.find((t) => t.id === 'w1')!.x2 = 8;
      d.board.tracks.find((t) => t.id === 'w3')!.x1 = 22;
    });
    const long = await area({ net: 'VBUS', layer: 'F.Cu', along: [7.8, 10, 22.2, 10], width: 0.3, instead_of: r.id });
    expect(long.check_board_on_this_net).toEqual([expect.stringMatching(/^VBUS: up to 5 A go through J1\.1, and the copper between it and F1\.1 is good for about 1\.\d A: the VBUS pour on F\.Cu, which has only 0\.30 mm of copper across there for about 1[34] mm\./)]);
    // Between tracks that do not carry the current themselves, the short one is not helped either.
    doc.update((d) => {
      Object.assign(d.board.tracks.find((t) => t.id === 'w1')!, { x2: 13.5, width: 1 });
      Object.assign(d.board.tracks.find((t) => t.id === 'w3')!, { x1: 16.5, width: 1 });
    });
    const weak = await area({ net: 'VBUS', layer: 'F.Cu', along: [13.3, 10, 16.7, 10], width: 0.3, instead_of: long.id });
    expect((weak.check_board_on_this_net as string[])[0]).toMatch(/is good for about 0\.8\d? A: the VBUS pour on F\.Cu, which has only 0\.30 mm of copper across there/);
  });

  it('passes on what the check says of its own net, and nothing of any other', async () => {
    // Two connectors bring the supply in, each with a ground pin: thin copper on the supply and thin copper back.
    doc.update((d) => {
      const fp = row(1, 1, 2, 2);
      d.footprints[fp.id] = fp;
      for (const [ref, x] of [['J2', 6], ['J3', 24]] as const) d.board.components.push({ id: `c-${ref}`, ref, value: '', footprintId: fp.id, x, y: 17, rot: 0, side: 'top', padNets: { 1: 'VBUS', 2: 'GND' } });
    });
    track('v', 'VBUS', 5, 17, 23, 17, 'B.Cu', 0.3);
    track('g', 'GND', 7, 17, 25, 17, 'F.Cu', 0.3);
    doc.update((d) => { d.board.vias.push({ id: 'va', net: 'VBUS', x: 5, y: 17, dia: 0.6, drill: 0.3 }, { id: 'vb', net: 'VBUS', x: 23, y: 17, dia: 0.6, drill: 0.3 }); });
    const all = runDrc(doc.get()).filter((v) => v.code === 'track-current').map((v) => v.message);
    const supply = all.filter((m) => m.startsWith('VBUS')), back = all.filter((m) => m.startsWith('GND'));
    expect(supply.length).toBeGreaterThan(0);
    expect(back).toHaveLength(1);
    // An area of the supply is told of the supply, an area of ground of ground.
    const power = await area({ net: 'VBUS', layer: 'F.Cu', box: [3, 8, 7, 12] });
    expect(power.check_board_on_this_net).toEqual(supply);
    const ground = await area({ net: 'GND', layer: 'F.Cu', box: [12, 12.2, 18, 13.8] });
    expect(ground.check_board_on_this_net).toEqual(back);
  });

  it('says so where nothing is narrow, and nothing at all of one pad alone', async () => {
    const wide = await area({ net: 'VBUS', layer: 'F.Cu', box: [3, 6, 27, 14.4] });
    // One and a half times what 5 A asks for is as far as it looks.
    expect(wide.narrowest_between_what_it_joins_mm).toBe('2.78 or more');
    expect(wide.narrow_on_the_way_to).toBeUndefined();
    expect(wide.for_its_current).toMatch(/it is that wide everywhere between what it joins/);
    // A track of the net that ends in it is no pad: one pad is still one pad, with no way to measure.
    track('stub', 'VBUS', 14, 13, 14, 14.2);
    const one = await area({ net: 'VBUS', around: ['C1.1'], margin: 1 });
    expect(one.joins).toEqual(['C1.1']);
    expect(one.narrowest_between_what_it_joins_mm).toBeUndefined();
    expect(one.for_its_current).toBeUndefined();
    // A via of the net in it is somewhere the current comes in: counted, and measured to.
    doc.update((d) => { d.board.vias.push({ id: 'v1', net: 'VBUS', x: 22, y: 7, dia: 0.6, drill: 0.3 }); });
    const fed = await area({ net: 'VBUS', layer: 'F.Cu', box: [21, 6, 27, 11.5] });
    expect(fed.joins).toEqual(['F1.1']);
    expect(fed.vias_in_it).toBe(1);
    expect(fed.narrowest_between_what_it_joins_mm).toBe('2.78 or more');
    // Without a current it looks as far as 3 mm; with a small one, as far as one and a half.
    doc.update((d) => { d.board.rules.netCurrents = {}; });
    expect((await area({ net: 'VBUS', layer: 'F.Cu', box: [3, 6, 27, 14.3] })).narrowest_between_what_it_joins_mm).toBe('3 or more');
    doc.update((d) => { d.board.rules.netCurrents = { VBUS: 0.5 }; });
    const light = await area({ net: 'VBUS', layer: 'F.Cu', box: [3, 6, 27, 14.2] });
    expect(light.narrowest_between_what_it_joins_mm).toBe('1.5 or more');
    expect(light.for_its_current).toMatch(/^0\.5 A asks for 0\.\d+ mm of copper on F\.Cu: it is that wide everywhere/);
  });
});

describe('an area on a layer where nothing of its net is', () => {
  it('has no copper and says what it waits for', async () => {
    const r = await area({ net: 'VBUS', layer: 'B.Cu', box: [3, 7, 27, 15] });
    expect(r.copper_mm2).toBe(0);
    expect(r.pads_over_it_on_another_layer).toEqual(['J1.1', 'F1.1', 'C1.1']);
    // They lie over it, on the other side: nothing the copper failed to get to.
    expect(r.not_reached).toBeUndefined();
    expect(r.waits_for).toMatch(/^No copper yet: nothing of VBUS is on B\.Cu in it.*place_via at the pads over it \(several side by side: one via does not carry amps\), or autoroute/);
    expect(r.no_copper).toBeUndefined();
    expect(r.joins).toBeUndefined();
    expect(fillOf(r.id)).toEqual([]);
    const pours = (await call<{ pours: Record<string, unknown>[] }>('get_board')).pours;
    expect(pours).toEqual([{ id: r.id, net: 'VBUS', layer: 'B.Cu', covers: [3, 7, 27, 15], has_copper: false, waits_for: 'a via or track of VBUS to land in it' }]);
    // The picture of the back shows where the copper would be.
    const look = await call<{ picture: { rows: string[]; key: string; mm_per_character: number; top_left: number[] }; pours: Record<string, unknown>[] }>('look_at_board', { x: 15, y: 10, radius: 9, layer: 'B.Cu' });
    const at = (x: number, y: number): string => look.picture.rows[Math.floor((y - look.picture.top_left[1]) / look.picture.mm_per_character)][Math.floor((x - look.picture.top_left[0]) / look.picture.mm_per_character)];
    expect(at(10, 10)).toBe('~');
    expect(at(10, 5)).toBe('.');
    expect(look.picture.key).toMatch(/~ a pour or area that has no copper there yet/);
    // It lies on the back: the front shows nothing of it.
    expect((await call<{ picture: { rows: string[] } }>('look_at_board', { x: 15, y: 10, radius: 9, layer: 'F.Cu' })).picture.rows.join('')).not.toMatch(/~/);
    expect(look.pours).toEqual([{ ...pours[0], copper_at_centre: false }]);
    // A lighter net is not told about amps.
    doc.update((d) => { d.board.rules.netCurrents = { VBUS: 0.5 }; });
    expect((await area({ net: 'VBUS', layer: 'B.Cu', box: [3, 7, 27, 14] })).waits_for).toMatch(/place_via at the pads over it, or autoroute/);
  });

  it('is copper once a via of its net lands in it', async () => {
    const r = await area({ net: 'VBUS', layer: 'B.Cu', box: [3, 7, 27, 15] });
    await call('place_via', { x: 5, y: 10, net: 'VBUS' });
    expect(pointInFill(fillOf(r.id), 15, 10)).toBe(0);
    expect(unfedFills(doc.get()).has(r.id)).toBe(false);
    const pours = (await call<{ pours: Record<string, unknown>[] }>('get_board')).pours;
    expect(pours).toEqual([{ id: r.id, net: 'VBUS', layer: 'B.Cu', covers: [3, 7, 27, 15], has_copper: true }]);
    const look = await call<{ picture: { rows: string[] } }>('look_at_board', { x: 15, y: 10, radius: 3, layer: 'B.Cu' });
    expect(look.picture.rows.join('')).not.toMatch(/~/);
    expect(look.picture.rows.join('')).toMatch(/^a+$/);
    // The second via joins the two parts through it.
    await call('place_via', { x: 25, y: 10, net: 'VBUS' });
    expect(joined('J1.1', 'F1.1')).toBe(true);
  });

  it('waits for nothing once any of it is copper, though a part of it is cut off and still bare', async () => {
    track('wall', 'SIG', 15, 5, 15, 17, 'B.Cu');
    await call('place_via', { x: 5, y: 10, net: 'VBUS' });
    const r = await area({ net: 'VBUS', layer: 'B.Cu', box: [3, 7, 27, 15] });
    expect(pointInFill(fillOf(r.id), 8, 10)).toBe(0);
    expect(pointInFill(fillOf(r.id), 25, 12)).toBe(-1);
    expect(unfedFills(doc.get()).get(r.id)).toHaveLength(1);
    expect(r.vias_in_it).toBe(1);
    expect(r.waits_for).toBeUndefined();
    expect(r.no_copper).toBeUndefined();
    // The pads over it are named, over its copper and over the bare part alike: each needs its via.
    expect(r.pads_over_it_on_another_layer).toEqual(['J1.1', 'F1.1', 'C1.1']);
    const line = (await call<{ pours: Record<string, unknown>[] }>('get_board')).pours[0];
    expect(line).toEqual({ id: r.id, net: 'VBUS', layer: 'B.Cu', covers: [3, 7, 27, 15], has_copper: true });
  });

  it('is reached by the router, by vias enough for the current', async () => {
    // A signal across the front between the two parts: the supply has to go round, or under.
    track('cut', 'SIG', 10, 0.5, 10, 19.5);
    const r = await area({ net: 'VBUS', layer: 'B.Cu', box: [3, 7, 27, 15] });
    const routed = await call<{ still_unrouted: string[] }>('autoroute', { nets: ['VBUS'] });
    expect(routed.still_unrouted).toEqual([]);
    expect(pointInFill(fillOf(r.id), 15, 10)).toBe(0);
    for (const pad of ['F1.1', 'C1.1', 'B1.1', 'H1.1']) expect(joined('J1.1', pad), pad).toBe(true);
    // 5 A through each of the two large pads: three vias beside each, and no track of the supply across the board.
    const vias = doc.get().board.vias.filter((v) => v.net === 'VBUS');
    for (const x of [5, 25]) expect(vias.filter((v) => Math.hypot(v.x - x, v.y - 10) < 2.5), `at ${x}`).toHaveLength(3);
    // The supply gets past the signal through the area alone: no track of it crosses that line.
    expect(doc.get().board.tracks.filter((t) => t.net === 'VBUS').every((t) => (t.x1 - 10) * (t.x2 - 10) > 0)).toBe(true);
    expect(errors()).toEqual([]);
    expect(runDrc(doc.get()).filter((v) => v.code === 'track-current').map((v) => v.message)).toEqual([]);
  });

  it('says so where there can be no copper at all, or where no pad of the net is near', async () => {
    await call('add_copper_free_area', { x1: 1, y1: 1, x2: 8, y2: 5 });
    const none = await area({ net: 'VBUS', layer: 'B.Cu', box: [2, 2, 7, 4] });
    expect(none.no_copper).toMatch(/No copper can be here/);
    expect(none.waits_for).toBeUndefined();
    expect((await call<{ pours: Record<string, unknown>[] }>('get_board')).pours).toEqual([{ id: none.id, net: 'VBUS', layer: 'B.Cu', covers: [2, 2, 7, 4], has_copper: false }]);
    const lone = await area({ net: 'VBUS', layer: 'B.Cu', box: [18, 15, 28, 19] });
    expect(lone.waits_for).toBe('No copper yet: no pad of VBUS lies in it or over it. It becomes copper when a track or via of VBUS ends in it.');
    expect(lone.pads_over_it_on_another_layer).toBeUndefined();
  });
});

describe('taking an area away, and the lists of pours', () => {
  it('puts another shape in its place in one step', async () => {
    const first = await area({ net: 'VBUS', around: ['J1', 'F1'] });
    const second = await area({ net: 'VBUS', around: ['J1', 'F1', 'C1.1'], instead_of: first.id });
    expect(second.took_away).toBe(`VBUS on F.Cu (${first.id})`);
    expect(doc.get().board.zones.map((z) => z.id)).toEqual([second.id]);
    expect(second.joins).toEqual(['J1.1', 'F1.1', 'C1.1']);
    expect(await fails('add_copper_area', { net: 'VBUS', around: ['J1'], instead_of: 'nope' })).toMatch(/no pour or area with the id nope/);
    // The same shape in its own place is how to ask again: a track laid across it since has cut it in two.
    const shape = zone(second.id).pts;
    track('cut', 'SIG', 10, 2, 10, 18);
    const asked = await area({ net: 'VBUS', around: ['J1', 'F1', 'C1.1'], instead_of: second.id });
    expect(asked.in_pieces).toHaveLength(2);
    expect(doc.get().board.zones.map((z) => z.id)).toEqual([asked.id]);
    expect(zone(asked.id).pts).toEqual(shape);
    // Without naming it, the same shape is refused as before.
    expect(await fails('add_copper_area', { net: 'VBUS', around: ['J1', 'F1', 'C1.1'] })).toMatch(/that very area already/);
  });

  it('is taken back by the undo tool, an exchange as one change', async () => {
    const first = await area({ net: 'VBUS', around: ['J1', 'F1'] });
    const second = await area({ net: 'VBUS', around: ['J1', 'F1', 'C1.1'], instead_of: first.id });
    expect(doc.get().board.zones.map((z) => z.id)).toEqual([second.id]);
    await call('undo');
    expect(doc.get().board.zones.map((z) => z.id)).toEqual([first.id]);
    await call('undo');
    expect(doc.get().board.zones).toEqual([]);
  });

  it('removes one by its id, or all of a net', async () => {
    await call('add_copper_pour', { net: 'GND', layer: 'B.Cu' });
    const a = await area({ net: 'VBUS', around: ['J1', 'F1'] });
    // The ground pour is on the back: nothing this one has to do with.
    expect(a.keeps_its_place_in).toBeUndefined();
    const b = await area({ net: 'VBUS', layer: 'B.Cu', box: [3, 7, 27, 15] });
    await call('add_copper_free_area', { x1: 1, y1: 1, x2: 3, y2: 3 });
    const gone = await call<{ removed: string[] }>('remove_copper_pour', { id: a.id });
    expect(gone.removed).toEqual([`VBUS on F.Cu (the area ${a.id})`]);
    expect(doc.get().board.zones.filter((z) => !z.keepout).map((z) => z.net)).toEqual(['GND', 'VBUS']);
    expect(await fails('remove_copper_pour', { id: a.id })).toMatch(/no pour or area with the id/);
    expect(await fails('remove_copper_pour', {})).toMatch(/Say which/);
    // An id is one pour whatever net is named with it; the copper-free area is no pour and stays.
    const keepout = doc.get().board.zones.find((z) => z.keepout)!.id;
    expect(await fails('remove_copper_pour', { id: keepout })).toMatch(/no pour or area with the id/);
    expect(await fails('add_copper_area', { net: 'VBUS', around: ['J1'], instead_of: keepout })).toMatch(/no pour or area with the id/);
    expect((await call<{ removed: string[] }>('remove_copper_pour', { net: 'VBUS' })).removed).toEqual([`VBUS on B.Cu (the area ${b.id})`]);
    // With a layer named, only what is on it goes.
    await call('add_copper_pour', { net: 'GND', layer: 'F.Cu' });
    expect((await call<{ removed: string[] }>('remove_copper_pour', { net: 'GND', layer: 'B.Cu' })).removed).toEqual(['GND on B.Cu']);
    expect(doc.get().board.zones.filter((z) => !z.keepout).map((z) => `${z.net} ${z.layer}`)).toEqual(['GND F.Cu']);
    expect(await fails('remove_copper_pour', { net: 'GND', layer: 'B.Cu' })).toMatch(/There is no GND pour on B.Cu/);
    expect((await call<{ removed: string[] }>('remove_copper_pour', { net: 'GND' })).removed).toEqual(['GND on F.Cu']);
    expect(doc.get().board.zones.map((z) => z.id)).toEqual([keepout]);
    expect(describeCall('remove_copper_pour', { id: a.id })).toBe('Removing a copper area');
    expect(describeCall('remove_copper_pour', { net: 'GND' })).toBe('Removing the GND copper pour');
  });

  it('lists a pour over the whole board and an area apart, and lets a plane be poured where an area of its net lies', async () => {
    const a = await area({ net: 'GND', around: ['C1.2'] });
    await call('add_copper_pour', { net: 'GND', layer: 'F.Cu' });
    expect(await fails('add_copper_pour', { net: 'GND', layer: 'F.Cu' })).toMatch(/already a GND pour on F.Cu/);
    const pours = (await call<{ pours: { id: string; covers: unknown; has_copper: boolean }[] }>('get_board')).pours;
    expect(pours.map((q) => q.covers)).toEqual([[15, 12, 17, 14], 'the whole board']);
    expect(pours.map((q) => q.has_copper)).toEqual([true, true]);
    expect(pours[0].id).toBe(a.id);
    // What an area covers is said to the hundredth of a millimetre.
    const fine = await area({ net: 'GND', around: ['C1.2'], margin: 0.333 });
    expect((await call<{ pours: { id: string; covers: unknown }[] }>('get_board')).pours.find((q) => q.id === fine.id)!.covers).toEqual([15.17, 12.17, 16.83, 13.83]);
  });

  it('takes a pour drawn along the edge of the board for one over the whole board, and one that only reaches every edge not', async () => {
    doc.update((d) => {
      d.board.zones.push({ id: 'edge', net: 'GND', layer: 'B.Cu', pts: [0, 0, 30, 0, 30, 20, 0, 20] });
      // An L: its box is larger than the board, and the bottom right corner of the board is not in it.
      d.board.zones.push({ id: 'ell', net: 'VBUS', layer: 'F.Cu', pts: [-1, -1, 31, -1, 31, 10, 15, 10, 15, 21, -1, 21] });
    });
    const pours = (await call<{ pours: { id: string; covers: unknown }[] }>('get_board')).pours;
    expect(pours.map((q) => q.covers)).toEqual(['the whole board', [-1, -1, 31, 21]]);
    expect(await fails('add_copper_pour', { net: 'GND', layer: 'B.Cu' })).toMatch(/already a GND pour on B.Cu/);
    await call('add_copper_pour', { net: 'VBUS', layer: 'F.Cu' });
    expect((await call<{ removed: string[] }>('remove_copper_pour', { id: 'ell' })).removed).toEqual(['VBUS on F.Cu (the area ell)']);
    expect((await call<{ removed: string[] }>('remove_copper_pour', { id: 'edge' })).removed).toEqual(['GND on B.Cu']);
  });

  it('is one of the tools, with the net as the one thing it must be given', () => {
    expect(AREA_TOOLS.map((t) => t.name)).toEqual(['add_copper_area']);
    expect(TOOLS.some((t) => t.name === 'add_copper_area')).toBe(true);
    expect(AREA_TOOLS[0].input_schema.required).toEqual(['net']);
    expect(pointInPoly(0, 0, [1, 1, 2, 1, 2, 2])).toBe(false);
  });
});
