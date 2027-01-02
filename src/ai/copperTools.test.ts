// The copper between two pins said piece by piece, tracks and vias changed and moved where they
// lie, and several vias put down at once: through the tools, as an assistant uses them.
import { beforeEach, describe, expect, it } from 'vitest';
import { doc } from '../core/store';
import { newProject } from '../core/project';
import type { FootprintDef, Track, Via } from '../core/types';
import { analyzeConnectivity, copperItems } from '../core/board';
import { runDrc } from '../core/drc';
import { neckAmps, trackAmps, viaAmps, widthOn } from '../core/ampacity';
import { primPointGap } from '../core/shapes';
import { pointInFill, zoneFills } from '../core/zones';
import { describeCall, executeTool, newToolContext, TOOLS, type ToolContext } from './tools';
import { COPPER_TOOLS } from './copperTools';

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

const row = (w: number, h: number, n = 1, pitch = 0): FootprintDef => ({
  id: `ROW_${w}x${h}_${n}_${pitch}`, name: `ROW_${w}x${h}_${n}_${pitch}`, graphics: [], smd: true,
  pads: Array.from({ length: n }, (_, i) => ({ number: `${i + 1}`, type: 'smd' as const, shape: 'rect' as const, x: (i - (n - 1) / 2) * pitch, y: 0, w, h })),
});
const PIN: FootprintDef = { id: 'PIN', name: 'PIN', graphics: [], smd: false, pads: [{ number: '1', type: 'thru', shape: 'circle', x: 0, y: 0, w: 1.6, h: 1.6, drill: 0.8 }] };
/** Two figures, as the answers give currents. */
const two = (a: number): number => Number(a.toPrecision(2));
const trackOf = (id: string): Track => doc.get().board.tracks.find((t) => t.id === id)!;
const viaOf = (id: string): Via => doc.get().board.vias.find((v) => v.id === id)!;
const openOf = (net: string): number => analyzeConnectivity(doc.get()).ratsnest.filter((r) => r.net === net).length;
const errors = (): string[] => runDrc(doc.get()).filter((v) => v.severity === 'error' && v.code !== 'unrouted').map((v) => v.message);
const joined = (a: string, b: string): boolean => {
  const c = analyzeConnectivity(doc.get()), at = (label: string) => c.cluster.get(c.items.find((i) => i.label === label)!.key);
  return at(a) === at(b);
};
const lay = (t: Partial<Track> & Pick<Track, 'id' | 'x1' | 'y1' | 'x2' | 'y2'>): void => doc.update((d) => { d.board.tracks.push({ net: 'VBUS', layer: 'F.Cu', width: 0.25, ...t }); });
const drill = (v: Partial<Via> & Pick<Via, 'id' | 'x' | 'y'>): void => doc.update((d) => { d.board.vias.push({ net: 'VBUS', dia: 0.6, drill: 0.3, ...v }); });

interface Between {
  net: string; joined: boolean; way: Record<string, unknown>[]; length_of_tracks_mm: number;
  this_way_carries_a: number | string; all_ways_together_carry_a: number | string; other_ways?: string;
  held_back_by?: { what: string; ids: string[]; at: number[]; layer: string; to_carry_it?: string };
  asked_about_a?: number; enough?: boolean; says?: string;
  from_is_joined_to?: string[]; to_is_joined_to?: string[]; open_connections_of_net?: string[]; note?: string;
}
const between = (from: string, to: string, more: Record<string, unknown> = {}): Promise<Between> => call<Between>('copper_between', { from, to, ...more });

/**
 * A board of 40 x 30 mm, two layers. J1 and F1 are single pads of 2 x 2 on VBUS, 30 mm apart on y = 10, joined by a
 * track that is wide on the front at both ends (t1, t4) and thin on the back between two vias (v1, t2, t3, v2).
 * C1 lies below, its pad 1 on VBUS and joined to nothing yet, its pad 2 on GND. R1 above carries two signals, one
 * of which goes on to R2 in the corner; H1 is a VBUS pin with a hole, N1 a pad that is on no net. VBUS is stated
 * to carry 5 A.
 */
beforeEach(async () => {
  doc.load(newProject('test'));
  ctx = newToolContext();
  ctx.sheetId = doc.get().sheets[0].id;
  doc.update((d) => {
    const put = (ref: string, x: number, y: number, nets: string[], o: { w?: number; h?: number; pitch?: number } = {}) => {
      const fp = row(o.w ?? 1, o.h ?? 1, nets.length, o.pitch ?? 0);
      d.footprints[fp.id] = fp;
      d.board.components.push({ id: `c-${ref}`, ref, value: '', footprintId: fp.id, x, y, rot: 0, side: 'top', padNets: Object.fromEntries(nets.map((n, i) => [`${i + 1}`, n])) });
    };
    put('J1', 5, 10, ['VBUS'], { w: 2, h: 2 });
    put('F1', 35, 10, ['VBUS'], { w: 2, h: 2 });
    put('C1', 20, 20, ['VBUS', 'GND'], { pitch: 2 });
    put('R1', 20, 5, ['SIG', 'SIG2'], { pitch: 2 });
    put('N1', 5, 25, ['']);
    put('R2', 37, 3, ['SIG']);
    d.footprints.PIN = PIN;
    d.board.components.push({ id: 'c-H1', ref: 'H1', value: '', footprintId: 'PIN', x: 36, y: 26, rot: 0, side: 'top', padNets: { 1: 'VBUS' } });
    d.board.rules.netCurrents = { VBUS: 5 };
  });
  await call('set_board_outline', { shape: 'rectangle', width: 40, height: 30 });
  lay({ id: 't1', width: 1.85, x1: 5, y1: 10, x2: 15, y2: 10 });
  drill({ id: 'v1', x: 15, y: 10 });
  lay({ id: 't2', layer: 'B.Cu', width: 0.5, x1: 15, y1: 10, x2: 20, y2: 10 });
  lay({ id: 't3', layer: 'B.Cu', width: 0.5, x1: 20, y1: 10, x2: 25, y2: 10 });
  drill({ id: 'v2', x: 25, y: 10 });
  lay({ id: 't4', width: 1.85, x1: 25, y1: 10, x2: 35, y2: 10 });
});

describe('the copper between two pads', () => {
  it('is said piece by piece, with what each carries and what holds the current back', async () => {
    const before = doc.get();
    const r = await between('J1.1', 'F1.1');
    expect(doc.get()).toBe(before);
    const rules = before.board.rules;
    const via = two(viaAmps(0.3)), thin = two(trackAmps(rules, 'B.Cu', 0.5));
    expect(r).toMatchObject({ net: 'VBUS', joined: true, length_of_tracks_mm: 30 });
    expect(r.way).toEqual([
      { pad: 'J1.1', on: 'F.Cu' },
      { track: { layer: 'F.Cu', width_mm: 1.85, length_mm: 10, pieces: 1, ids: ['t1'], carries_a: expect.any(Number) } },
      { via: 'v1', at: [15, 10], size: '0.6/0.3', carries_a: via },
      { track: { layer: 'B.Cu', width_mm: 0.5, length_mm: 10, pieces: 2, ids: ['t2', 't3'], carries_a: thin } },
      { via: 'v2', at: [25, 10], size: '0.6/0.3', carries_a: via },
      { track: { layer: 'F.Cu', width_mm: 1.85, length_mm: 10, pieces: 1, ids: ['t4'], carries_a: expect.any(Number) } },
      { pad: 'F1.1', on: 'F.Cu' },
    ]);
    // A wide track that ends on a pad carries at least what its width does.
    expect((r.way[1].track as { carries_a: number }).carries_a).toBeGreaterThanOrEqual(two(trackAmps(rules, 'F.Cu', 1.85)));
    // One via is the least of it, and one via is all there is.
    expect(via).toBeLessThan(thin);
    expect(r.this_way_carries_a).toBe(via);
    expect(r.all_ways_together_carry_a).toBe(via);
    expect(r.other_ways).toBeUndefined();
    expect(r.held_back_by).toEqual({ what: 'a single via of 0.30 mm', ids: ['v1'], at: [15, 10], layer: 'all layers', to_carry_it: 'Put 3 vias side by side' });
    expect(r).toMatchObject({ asked_about_a: 5, enough: false });
    expect(r.says).toBe(`5 A are stated for VBUS, and the copper between the two is good for about ${via} A: too thin for that. check_board warns about VBUS too.`);
    // And so it does.
    expect(runDrc(before).filter((v) => v.code === 'track-current')).toHaveLength(1);
    expect(describeCall('copper_between', { from: 'J1.1', to: 'F1.1' })).toBe('Following the copper from J1.1 to F1.1');
  });

  it('goes the other way just the same', async () => {
    const r = await between('F1.1', 'J1.1');
    expect(r.way.map((s) => Object.keys(s)[0])).toEqual(['pad', 'track', 'via', 'track', 'via', 'track', 'pad']);
    expect(r.way[0]).toEqual({ pad: 'F1.1', on: 'F.Cu' });
    expect((r.way[3].track as { ids: string[] }).ids).toEqual(['t3', 't2']);
  });

  it('takes pieces of one width for one run, and says of a run what its weakest piece carries', async () => {
    // The thin way on the back with its second piece made wider: two runs now.
    doc.update((d) => { d.board.tracks.find((t) => t.id === 't3')!.width = 1; });
    const r = await between('J1.1', 'F1.1');
    expect(r.way.slice(3, 5)).toEqual([
      { track: { layer: 'B.Cu', width_mm: 0.5, length_mm: 5, pieces: 1, ids: ['t2'], carries_a: expect.any(Number) } },
      { track: { layer: 'B.Cu', width_mm: 1, length_mm: 5, pieces: 1, ids: ['t3'], carries_a: expect.any(Number) } },
    ]);
    // A thin track from the pad in two pieces: the first is short and on the pad, which takes its heat, so it
    // carries far more than its width says; the run is good for what the second carries, which is what the width says.
    doc.update((d) => {
      d.board.tracks = d.board.tracks.filter((t) => t.id !== 't1');
      d.board.tracks.push({ id: 'n1', net: 'VBUS', layer: 'F.Cu', width: 0.5, x1: 5, y1: 10, x2: 7, y2: 10 }, { id: 'n2', net: 'VBUS', layer: 'F.Cu', width: 0.5, x1: 7, y1: 10, x2: 15, y2: 10 });
    });
    const thin = await between('J1.1', 'F1.1');
    expect(thin.way[1]).toEqual({ track: { layer: 'F.Cu', width_mm: 0.5, length_mm: 10, pieces: 2, ids: ['n1', 'n2'], carries_a: two(trackAmps(doc.get().board.rules, 'F.Cu', 0.5)) } });
  });

  it('names a pin with a hole as being on all layers', async () => {
    lay({ id: 'h1', x1: 35, y1: 10, x2: 36, y2: 26 });
    const r = await between('J1.1', 'H1.1');
    expect(r.way[r.way.length - 1]).toEqual({ pad: 'H1.1', on: 'all layers' });
    // The two tracks that meet on F1 touch each other: the way does not have to go through that pad, and does not name it.
    expect(r.way.filter((s) => 'pad' in s).map((s) => s.pad)).toEqual(['J1.1', 'H1.1']);
  });

  it('counts ways side by side together, and walks along the one that carries most', async () => {
    // The thin pieces on the back made as wide as the front, and two more vias at either end: all three touch both wide tracks.
    doc.update((d) => { for (const t of d.board.tracks) if (t.layer === 'B.Cu') t.width = 1.85; });
    for (const [id, x, y] of [['v3', 15, 11], ['v4', 15, 9], ['v5', 25, 11], ['v6', 25, 9]] as const) drill({ id, x, y });
    const r = await between('J1.1', 'F1.1');
    const wide = two(trackAmps(doc.get().board.rules, 'B.Cu', 1.85));
    // One way goes through one via at either end; together the three carry more than the track between them.
    expect(r.this_way_carries_a).toBe(two(viaAmps(0.3)));
    expect(3 * viaAmps(0.3)).toBeGreaterThan(wide);
    expect(r.all_ways_together_carry_a).toBe(wide);
    expect(r.other_ways).toMatch(/ways side by side add up/);
    expect(r.held_back_by).toMatchObject({ what: 'a track only 1.85 mm wide', layer: 'B.Cu' });
    // It is enough, so nothing is said about what would carry it.
    expect(r.held_back_by!.to_carry_it).toBeUndefined();
    expect(r).toMatchObject({ enough: true });
    expect(r.says).toBe(`5 A are stated for VBUS, and the copper between the two is good for about ${wide} A: enough.`);
    expect(runDrc(doc.get()).filter((v) => v.code === 'track-current')).toEqual([]);
  });

  it('says why the check is silent about two pads that fall short, each time as it is', async () => {
    interface Said { says: string }
    const said = async (from: string, to: string): Promise<string> => (await call<Said>('copper_between', { from, to })).says;
    const lead = /^5 A are stated for VBUS, and the copper between the two is good for about [\d.]+ A: too thin for that\. check_board warns about VBUS, but of another place, and says nothing of this one: /;
    // A connector on the net by two pins 10 mm apart: the wide track comes to its pin 2, and a thin one goes on to pin 1.
    doc.update((d) => {
      const fp = row(2, 2, 2, 10);
      d.footprints[fp.id] = fp;
      d.board.components.push({ id: 'c-J9', ref: 'J9', value: '', footprintId: fp.id, x: 30, y: 24, rot: 0, side: 'top', padNets: { 1: 'VBUS', 2: 'VBUS' } });
    });
    lay({ id: 'w9', width: 1.85, x1: 35, y1: 10, x2: 35, y2: 24 });
    lay({ id: 'n9', width: 0.25, x1: 35, y1: 24, x2: 25, y2: 24 });
    // The check warns about the net (the vias between J1 and F1), and not of this: the two pins share the current.
    expect(runDrc(doc.get()).filter((v) => v.code === 'track-current').map((v) => v.ids)).toEqual([[expect.stringMatching(/^v[12]$/)]]);
    const shared = await said('F1.1', 'J9.1');
    expect(shared).toMatch(lead);
    expect(shared.replace(lead, '')).toBe('J9 is on VBUS by 2 pins (J9.1, J9.2), which share the 5 A that go through it. The check holds the copper to all of them together to that, and other copper carries the rest to the other; to one pin alone that is about 2.5 A.');
    // From one pin of that connector to the other: nothing is asked of that copper at all.
    expect((await said('J9.1', 'J9.2')).replace(lead, '')).toBe('the two are pins of J9, which share what goes through it, and the check holds the copper from one pin of a part to another to nothing.');
    // A pad the current does not go through for certain: as before.
    lay({ id: 'c9', width: 0.25, x1: 25, y1: 24, x2: 19, y2: 20 });
    expect((await said('F1.1', 'C1.1')).replace(lead, '')).toMatch(/^it judges the copper between the pads a current goes through for certain, and does not count both of these among them\./);
    // A fuse that passes 1 A of the net's 5 on to a net of its own, on a thin track: for its 1 A that is enough.
    doc.update((d) => {
      const fp = row(1, 1, 2, 2);
      d.footprints[fp.id] = fp;
      d.board.components.push({ id: 'c-F2', ref: 'F2', value: '', footprintId: fp.id, x: 12, y: 26, rot: 0, side: 'top', padNets: { 1: 'OUT1', 2: 'VBUS' } });
      d.board.rules.netCurrents = { VBUS: 5, OUT1: 1 };
    });
    lay({ id: 'f9', width: 0.25, x1: 25, y1: 24, x2: 13, y2: 26 });
    expect((await said('F1.1', 'F2.2')).replace(lead, '')).toBe("what goes through F2 is 1 A of the net's 5, which is what the check holds the copper between these two to, and for that it is enough.");
    // And where the check has nothing against the net at all, it is said so.
    doc.update((d) => { d.board.tracks = d.board.tracks.map((t) => (t.id === 't2' || t.id === 't3' ? { ...t, layer: 'F.Cu' as const, width: 1.85 } : t)); });
    expect(runDrc(doc.get()).filter((v) => v.code === 'track-current')).toEqual([]);
    expect(await said('J9.1', 'J9.2')).toMatch(/too thin for that\. check_board has no warning about VBUS: the two are pins of J9/);
  });

  it('is held against a current that is given, or against none', async () => {
    const via = two(viaAmps(0.3));
    const easy = await between('J1.1', 'F1.1', { amps: 1 });
    expect(easy).toMatchObject({ asked_about_a: 1, enough: true });
    expect(easy.says).toBe(`1 A were asked about, and the copper between the two is good for about ${via} A: enough.`);
    expect(easy.held_back_by!.to_carry_it).toBeUndefined();
    // A little more than it is good for is what the board check lets pass, and it is said so.
    const near = await between('J1.1', 'F1.1', { amps: 2 });
    expect(via).toBeLessThan(2);
    expect(near).toMatchObject({ asked_about_a: 2, enough: true });
    expect(near.says).toMatch(/a little short, within what the board check lets pass/);
    expect(near.held_back_by!.to_carry_it).toBe('Put 2 vias side by side');
    // Two pads of a net that has no current stated, asked about for 3 A: too thin, and the check, which knows of
    // no current there, says nothing of it though it does warn about another net. The answer says both.
    lay({ id: 'sig', net: 'SIG', width: 0.2, x1: 19, y1: 5, x2: 19, y2: 3 });
    lay({ id: 'sig2', net: 'SIG', width: 0.2, x1: 19, y1: 3, x2: 37, y2: 3 });
    expect(runDrc(doc.get()).some((v) => v.code === 'track-current' && v.message.startsWith('VBUS'))).toBe(true);
    const quiet = await between('R1.1', 'R2.1', { amps: 3 });
    expect(quiet).toMatchObject({ asked_about_a: 3, enough: false });
    expect(quiet.says).toMatch(/^3 A were asked about, and the copper between the two is good for about [\d.]+ A: too thin for that\. check_board has no warning about SIG: it judges the copper between the pads a current goes through for certain, and does not count both of these among them\. If the current does go this way, mend it all the same; set_pin_use says of a pin that it carries the current\.$/);
    // With no current stated and none given there is nothing to hold it against: the figures stand by themselves.
    doc.update((d) => { d.board.rules.netCurrents = {}; });
    const bare = await between('J1.1', 'F1.1');
    expect(bare.this_way_carries_a).toBe(via);
    expect(bare.held_back_by).toEqual({ what: 'a single via of 0.30 mm', ids: ['v1'], at: [15, 10], layer: 'all layers' });
    for (const k of ['asked_about_a', 'enough', 'says'] as const) expect(bare[k], k).toBeUndefined();
    expect(await fails('copper_between', { from: 'J1.1', to: 'F1.1', amps: 0 })).toMatch(/amps is the current to hold the copper against/);
    expect(await fails('copper_between', { from: 'J1.1', to: 'F1.1', amps: -3 })).toMatch(/amps is the current/);
  });

  it('says what each is joined to where no copper leads from the one to the other', async () => {
    const r = await between('J1.1', 'C1.1');
    expect(r).toMatchObject({ net: 'VBUS', joined: false, from_is_joined_to: ['F1.1'], to_is_joined_to: [] });
    expect(r.open_connections_of_net!.length).toBe(openOf('VBUS'));
    expect(r.open_connections_of_net!.join(' ')).toMatch(/C1\.1/);
    expect(r.note).toMatch(/No copper leads from the one to the other yet/);
    expect(r.way).toBeUndefined();
  });

  it('goes through a pour, and says how wide that is at its narrowest on the way', async () => {
    // An area on the back that takes in both vias: the current has the pour beside the thin track now.
    const a = await call<{ id: string }>('add_copper_area', { net: 'VBUS', layer: 'B.Cu', box: [13, 8, 27, 12] });
    const r = await between('J1.1', 'F1.1');
    expect(r.way.map((s) => Object.keys(s)[0])).toEqual(['pad', 'track', 'via', 'pour', 'via', 'track', 'pad']);
    // 4 mm wide: more than the 1.85 mm that 5 A asks for on that layer, and nothing narrower is on the way.
    expect(r.way[3]).toEqual({ pour: 'VBUS', id: a.id, layer: 'B.Cu', narrowest_mm: '1.85 or more', carries_a: 'any current' });
    expect(r.length_of_tracks_mm).toBe(20);
    // The vias hold it back as before.
    expect(r.held_back_by!.what).toBe('a single via of 0.30 mm');
    // With no current to go by it looks as far as 3 mm.
    doc.update((d) => { d.board.rules.netCurrents = {}; });
    const bare = (await between('J1.1', 'F1.1')).way[3];
    expect(bare).toMatchObject({ narrowest_mm: '3 or more' });
    // And says nothing of what the pour carries: that is reckoned for a current.
    expect(bare.carries_a).toBeUndefined();
    doc.update((d) => { d.board.rules.netCurrents = { VBUS: 5 }; });
    // A signal up the back that ends 1.2 mm short of the upper edge of the area: less half its width and the
    // clearance round its end, 0.875 mm of copper are left to get past it, said as 0.85.
    lay({ id: 's1', net: 'SIG', layer: 'B.Cu', x1: 20, y1: 9.2, x2: 20, y2: 29 });
    const cut = await between('J1.1', 'F1.1');
    const neck = cut.way.find((s) => 'pour' in s)!;
    expect(neck.narrowest_mm).toBe(0.85);
    // A pinch as short as the end of a track is round: it carries many times what a long strip of 0.85 mm would,
    // and the vias go on holding the current back.
    expect(neck.carries_a as number).toBeGreaterThan(10);
    expect(neck.carries_a as number).toBeLessThanOrEqual(33);
    expect(cut.held_back_by!.what).toBe('a single via of 0.30 mm');
    // Asked about a current, the pour is reckoned for that one.
    expect((await between('J1.1', 'F1.1', { amps: 1 })).way.find((s) => 'pour' in s)!.carries_a).toBe('any current');
  });

  it('measures the piece of the pour the way goes through, where the pour is in several', async () => {
    // An area on the back cut in two by a signal, with two pads of the net on the back in either half.
    doc.update((d) => {
      d.board.tracks = [];
      d.board.vias = [];
      d.footprints[row(1, 1).id] = row(1, 1);
      for (const [ref, x, y] of [['K1', 12, 21], ['K2', 17, 25], ['K3', 23, 21], ['K4', 28, 25]] as const) d.board.components.push({ id: `c-${ref}`, ref, value: '', footprintId: row(1, 1).id, x, y, rot: 0, side: 'bottom', padNets: { 1: 'VBUS' } });
    });
    lay({ id: 's1', net: 'SIG', layer: 'B.Cu', x1: 20, y1: 15, x2: 20, y2: 29 });
    const a = await call<{ id: string; in_pieces: unknown[] }>('add_copper_area', { net: 'VBUS', layer: 'B.Cu', box: [10, 19, 30, 27] });
    expect(a.in_pieces).toHaveLength(2);
    for (const [from, to] of [['K1.1', 'K2.1'], ['K3.1', 'K4.1']]) {
      const r = await between(from, to);
      expect(r.way, from).toEqual([{ pad: from, on: 'B.Cu' }, { pour: 'VBUS', id: a.id, layer: 'B.Cu', narrowest_mm: '1.85 or more', carries_a: 'any current' }, { pad: to, on: 'B.Cu' }]);
    }
    // From one half to the other there is no copper.
    expect((await between('K1.1', 'K3.1')).joined).toBe(false);
  });

  it('says so where nothing but pads and a pour lies between, and judges that by the pour', async () => {
    doc.update((d) => { d.board.tracks = []; d.board.vias = []; });
    await call('add_copper_area', { net: 'VBUS', around: ['J1', 'F1'] });
    const r = await between('J1.1', 'F1.1');
    expect(r.way.map((s) => Object.keys(s)[0])).toEqual(['pad', 'pour', 'pad']);
    expect(r).toMatchObject({ this_way_carries_a: 'any current', all_ways_together_carry_a: 'any current', length_of_tracks_mm: 0, enough: true });
    expect(r.held_back_by).toBeUndefined();
    expect(r.says).toBe('5 A are stated for VBUS. Nothing but pads and pours lies between the two, and the pour has the copper across for that current everywhere between them.');
    // A pinch in it, 0.95 mm of copper between the ends of two tracks: short, so it carries far more than 5 A, and
    // it is named as what holds a current back all the same.
    lay({ id: 's1', net: 'SIG', x1: 20, y1: 1, x2: 20, y2: 9.2 });
    lay({ id: 's2', net: 'SIG', x1: 20, y1: 10.8, x2: 20, y2: 29 });
    const cut = await between('J1.1', 'F1.1');
    expect(cut.way[1]).toMatchObject({ pour: 'VBUS', layer: 'F.Cu', narrowest_mm: 0.95 });
    expect(cut.way[1].carries_a).toBe(cut.all_ways_together_carry_a);
    expect(cut.all_ways_together_carry_a as number).toBeGreaterThan(20);
    // The way is the pour and nothing else: it carries what the pour does, not "any current" beside a figure for all ways.
    expect(cut).toMatchObject({ this_way_carries_a: cut.all_ways_together_carry_a, enough: true });
    expect(cut.other_ways).toBeUndefined();
    expect(cut.held_back_by).toMatchObject({ what: 'the VBUS pour on F.Cu, which has only 0.95 mm of copper across there', ids: [doc.get().board.zones[0].id], layer: 'F.Cu' });
    expect(cut.held_back_by!.to_carry_it).toBeUndefined();
    expect(Math.hypot(cut.held_back_by!.at[0] - 20, cut.held_back_by!.at[1] - 10)).toBeLessThan(0.6);
    expect(cut.says).toBe(`5 A are stated for VBUS, and the copper between the two is good for about ${cut.all_ways_together_carry_a} A: enough.`);
    expect(runDrc(doc.get()).filter((v) => v.code === 'track-current')).toEqual([]);
    // With no current to go by the pour is taken as it was: one place that carries whatever comes.
    doc.update((d) => { d.board.rules.netCurrents = {}; });
    const bare = await between('J1.1', 'F1.1');
    expect(bare).toMatchObject({ this_way_carries_a: 'any current', all_ways_together_carry_a: 'any current' });
    expect(bare.held_back_by).toBeUndefined();
    doc.update((d) => { d.board.rules.netCurrents = { VBUS: 5 }; });
    // A strip of 1 mm from the one pad to the other, 28 mm between them, is too long for its shortness to help (its
    // middle is 14 widths from either pad: 33.1 A / 15): it carries its share by its width, 5 A x 1 / 1.85. The
    // pour is what holds the current back, and it is said as a thin track is.
    doc.update((d) => { d.board.tracks = []; d.board.zones = []; });
    const strip = await call<{ id: string }>('add_copper_area', { net: 'VBUS', along: [5, 10, 35, 10], width: 1, layer: 'F.Cu' });
    const thin = await between('J1.1', 'F1.1');
    const good = two(5 / widthOn(doc.get().board.rules, 'F.Cu', 5));
    expect(good).toBe(2.8);
    expect(neckAmps(1, 15)).toBeLessThan(2.3);
    expect(thin.way[1]).toEqual({ pour: 'VBUS', id: strip.id, layer: 'F.Cu', narrowest_mm: 1, carries_a: good });
    // One way never carries more than all of them: the pour is the way, and the way carries what the pour does.
    expect(thin).toMatchObject({ this_way_carries_a: good, all_ways_together_carry_a: good, enough: false });
    expect(thin.other_ways).toBeUndefined();
    expect(thin.held_back_by).toMatchObject({ what: 'the VBUS pour on F.Cu, which has only 1.00 mm of copper across there for about 28 mm', ids: [strip.id], layer: 'F.Cu', to_carry_it: 'It takes about 1.85 mm across in all: widen the copper there, move what cuts into it, or lay a track or vias beside it' });
    expect(thin.says).toBe('5 A are stated for VBUS, and the copper between the two is good for about 2.8 A: too thin for that. check_board warns about VBUS too.');
    expect(runDrc(doc.get()).filter((v) => v.code === 'track-current')).toHaveLength(1);
    // Asked about a current it is good for, it is enough. (The pour is then reckoned for that current: a strip of
    // 1 mm is wider than a track for 2 A, and no narrow place at all.)
    expect(await between('J1.1', 'F1.1', { amps: 2 })).toMatchObject({ enough: true, all_ways_together_carry_a: 'any current' });
    // Half as long, and its shortness does help: 33.1 A / (7 + 1).
    doc.update((d) => { d.board.components.find((c) => c.ref === 'F1')!.x = 21; });
    const half = await call<{ id: string }>('add_copper_area', { net: 'VBUS', along: [5, 10, 21, 10], width: 1, layer: 'F.Cu', instead_of: strip.id });
    const nearer = await between('J1.1', 'F1.1');
    expect(nearer.way[1]).toEqual({ pour: 'VBUS', id: half.id, layer: 'F.Cu', narrowest_mm: 1, carries_a: two(neckAmps(1, 8)) });
    expect(nearer).toMatchObject({ all_ways_together_carry_a: 4.1, enough: true });
    expect(nearer.says).toBe('5 A are stated for VBUS, and the copper between the two is good for about 4.1 A: a little short, within what the board check lets pass (it speaks up at twice the warming that is aimed at).');
    expect(runDrc(doc.get()).filter((v) => v.code === 'track-current')).toEqual([]);
    doc.update((d) => { d.board.zones = []; });
    expect(runDrc(doc.get()).filter((v) => v.code === 'track-current')).toEqual([]);
  });

  it('refuses two pads that no copper should join', async () => {
    expect(await fails('copper_between', { from: 'J1.1', to: 'J1.1' })).toBe('from and to are the same pad.');
    expect(await fails('copper_between', { from: 'J1.1', to: 'R1.1' })).toBe('J1.1 is on VBUS and R1.1 on SIG: no copper should lead from the one to the other.');
    expect(await fails('copper_between', { from: 'J1.1', to: 'N1.1' })).toMatch(/J1\.1 is on VBUS and N1\.1 on no net/);
    expect(await fails('copper_between', { from: 'N1.1', to: 'J1.1' })).toMatch(/N1\.1 is not connected to anything in the schematic/);
    expect(await fails('copper_between', { from: 'J1.9', to: 'F1.1' })).toMatch(/J1 has no pad "9"/);
    expect(await fails('copper_between', { from: 'Q7.1', to: 'F1.1' })).toMatch(/There is no part Q7 on the board/);
  });
});

describe('the figures of one answer about the copper between two pads', () => {
  /** What the steps of a way carry, the least of them: what the way carries. */
  const least = (r: Between): number => Math.min(...r.way.map((s) => (s.track as { carries_a?: number } | undefined)?.carries_a ?? (s.carries_a as number | undefined) ?? Infinity).filter((a) => typeof a === 'number'));

  it('are figures of the same copper: no way carries more than all ways together', async () => {
    // Wide at both ends and thin in the middle, with a narrow area laid over the thin piece, as somebody does who
    // wants more copper there. The area begins and ends on short pieces of 1.5 mm, which do not carry 5 A themselves,
    // far from any pad: it carries its share by its width and no more. (With the pour taken to carry anything, the
    // way through it used to come out at what the wide ends carry, more than all ways together.)
    doc.update((d) => { d.board.tracks = []; d.board.vias = []; });
    lay({ id: 'w1', width: 1.85, x1: 5, y1: 10, x2: 14, y2: 10 });
    lay({ id: 'a', width: 1.5, x1: 14, y1: 10, x2: 18, y2: 10 });
    lay({ id: 'w2', width: 0.5, x1: 18, y1: 10, x2: 22, y2: 10 });
    lay({ id: 'b', width: 1.5, x1: 22, y1: 10, x2: 26, y2: 10 });
    lay({ id: 'w3', width: 1.85, x1: 26, y1: 10, x2: 35, y2: 10 });
    // The pieces of 1.5 mm are too far from the pads to be helped by them, and carry less than 5 A.
    const g = copperItems(doc.get());
    expect(trackAmps(doc.get().board.rules, 'F.Cu', 1.5)).toBeLessThan(5);
    expect(neckAmps(1, 8 / 1.85 + 4 / 1.5)).toBeLessThan(5);
    expect(g.filter((i) => i.kind === 'track')).toHaveLength(5);
    // The thin piece carries a little more than its width says: it is the end of a neck that begins at a pad.
    const rules = doc.get().board.rules, thin = Math.max(trackAmps(rules, 'F.Cu', 0.5), neckAmps(1, 8 / 1.85 + 4 / 1.5 + 4 / 0.5));
    const bare = await between('J1.1', 'F1.1');
    expect(bare).toMatchObject({ this_way_carries_a: two(thin), all_ways_together_carry_a: two(thin) });
    const area = await call<{ id: string }>('add_copper_area', { net: 'VBUS', layer: 'F.Cu', along: [17.7, 10, 22.3, 10], width: 0.9 });
    const r = await between('J1.1', 'F1.1');
    // The area carries 5 A x 0.9 / 1.85 beside the track.
    const share = (5 * 0.9) / widthOn(rules, 'F.Cu', 5);
    expect(r.all_ways_together_carry_a).toBe(two(thin + share));
    expect(r.this_way_carries_a as number).toBeLessThanOrEqual(r.all_ways_together_carry_a as number);
    expect(r.this_way_carries_a).toBe(two(Math.max(thin, share)));
    expect(r.this_way_carries_a).toBe(least(r));
    expect(r.other_ways).toMatch(/ways side by side add up/);
    // The way is the better of the two, the pour or the track: here the pour, said once with the width it has
    // there, however many narrow places of it the way goes through.
    expect(share).toBeGreaterThan(thin);
    expect(r.way.map((q) => Object.keys(q)[0])).toEqual(['pad', 'track', 'track', 'pour', 'track', 'track', 'pad']);
    expect(r.way[3]).toEqual({ pour: 'VBUS', id: area.id, layer: 'F.Cu', narrowest_mm: 0.9, carries_a: two(share) });
    // With a narrower area the track is the better way, and the way is the track.
    const less = await call<{ id: string }>('add_copper_area', { net: 'VBUS', layer: 'F.Cu', along: [17.7, 10, 22.3, 10], width: 0.6, instead_of: area.id });
    const by = await between('J1.1', 'F1.1');
    expect((5 * 0.6) / widthOn(rules, 'F.Cu', 5)).toBeLessThan(thin);
    expect(by.way.map((q) => Object.keys(q)[0])).toEqual(['pad', 'track', 'track', 'track', 'track', 'track', 'pad']);
    expect(by.this_way_carries_a).toBe(two(thin));
    expect(by.this_way_carries_a).toBe(least(by));
    expect(by.all_ways_together_carry_a as number).toBeGreaterThan(by.this_way_carries_a as number);
    expect(less.id).not.toBe(area.id);
    expect(r.held_back_by!.ids).toEqual(expect.arrayContaining([area.id, 'w2']));
    expect(r.held_back_by!.what).toMatch(/^the VBUS pour on F\.Cu, which has only 0\.90 mm of copper across there.*beside a track or via$/);
  });

  it('say where a short piece at a pad carries more than its width would, and give no figure of hundreds of amperes', async () => {
    doc.update((d) => { d.board.tracks = []; d.board.vias = []; });
    // The pad of J1 ends at x = 6: 1.2 mm of a 0.25 mm track clear of it, then wide all the way (the round end of
    // the wide track stops short of the pad).
    lay({ id: 's1', width: 0.25, x1: 5, y1: 10, x2: 7.2, y2: 10 });
    lay({ id: 's2', width: 1.85, x1: 7.2, y1: 10, x2: 35, y2: 10 });
    const r = await between('J1.1', 'F1.1');
    const rules = doc.get().board.rules;
    expect(r.way.map((q) => Object.keys(q)[0])).toEqual(['pad', 'track', 'track', 'pad']);
    const first = r.way[1].track as { carries_a: number; short_at_a_pad?: boolean };
    expect(first.short_at_a_pad).toBe(true);
    expect(first.carries_a).toBeGreaterThan(1.5 * trackAmps(rules, 'F.Cu', 0.25));
    // The long wide one carries what its width says, or a little more for the pad at its end: nothing to remark on.
    expect((r.way[2].track as { short_at_a_pad?: boolean }).short_at_a_pad).toBeUndefined();
    // A piece with a tenth of a millimetre clear of the pad, before a thin track: hundreds of amperes by the rule.
    doc.update((d) => {
      Object.assign(d.board.tracks.find((t) => t.id === 's1')!, { x2: 6.12, width: 0.5 });
      Object.assign(d.board.tracks.find((t) => t.id === 's2')!, { x1: 6.12, width: 0.2 });
    });
    const tiny = await between('J1.1', 'F1.1');
    expect(neckAmps(0.5, 0.12)).toBeGreaterThan(100);
    expect(tiny.way.map((q) => Object.keys(q)[0])).toEqual(['pad', 'track', 'track', 'pad']);
    expect((tiny.way[1].track as { carries_a: unknown }).carries_a).toBe('100 or more');
    expect(typeof tiny.this_way_carries_a).toBe('number');
  });

  it('hold ground to what comes back through the two parts, as the board check does', async () => {
    // Two connectors that bring VBUS in, each with a ground pad, and a thin track between the two ground pads.
    doc.update((d) => {
      for (const [ref, x] of [['J2', 8], ['J3', 32]] as const) d.board.components.push({ id: `c-${ref}`, ref, value: '', footprintId: row(1, 1, 2, 2).id, x, y: 26, rot: 0, side: 'top', padNets: { 1: 'VBUS', 2: 'GND' } });
      d.footprints[row(1, 1, 2, 2).id] = row(1, 1, 2, 2);
    });
    lay({ id: 'g1', net: 'GND', width: 0.3, x1: 9, y1: 26, x2: 33, y2: 26 });
    const r = await between('J2.2', 'J3.2');
    expect(r.asked_about_a).toBeGreaterThan(0);
    expect(r.enough).toBe(false);
    expect(r.says).toBe(`${r.asked_about_a} A come back through J2 and J3, which is what check_board holds the copper of GND to there, and the copper between the two is good for about ${r.all_ways_together_carry_a} A: too thin for that. check_board warns about GND too.`);
    expect(runDrc(doc.get()).filter((v) => v.code === 'track-current' && v.message.startsWith('GND:'))).toHaveLength(1);
    // A current that is given counts before that.
    expect((await between('J2.2', 'J3.2', { amps: 0.2 })).says).toMatch(/^0\.2 A were asked about, .*: enough\.$/);
    // Between pads that no known current comes back through nothing is asked: with a pour on the way it says so.
    doc.update((d) => { d.board.components.push({ id: 'c-C2', ref: 'C2', value: '', footprintId: row(1, 1, 2, 2).id, x: 20, y: 24, rot: 0, side: 'top', padNets: { 1: 'SIG2', 2: 'GND' } }); });
    await call('add_copper_area', { net: 'GND', layer: 'F.Cu', box: [19.5, 19, 22.5, 25] });
    const quiet = await between('C1.2', 'C2.2');
    expect(quiet.asked_about_a).toBeUndefined();
    expect(quiet.way.map((s) => Object.keys(s)[0])).toEqual(['pad', 'pour', 'pad']);
    expect(quiet.says).toBe('No current is stated for GND, so its pours were taken to carry anything. Give amps to have them looked into.');
  });
});

describe('a track or via changed where it lies', () => {
  it('gives a run of track another width, and nothing else about it changes', async () => {
    const before = [trackOf('t2'), trackOf('t3')];
    const r = await call<Record<string, unknown>>('change_copper', { ids: ['t2', 't3'], width: 1.85 });
    expect(r).toEqual({ tracks_changed: 2, width_was: [0.5], width_now: 1.85, a_track_that_wide_carries_a: { 'B.Cu': two(trackAmps(doc.get().board.rules, 'B.Cu', 1.85)) } });
    for (const t of before) expect(trackOf(t.id)).toEqual({ ...t, width: 1.85 });
    expect(doc.get().board.tracks.map((t) => t.id)).toEqual(['t1', 't2', 't3', 't4']);
    expect(trackOf('t1').width).toBe(1.85);
    expect(errors()).toEqual([]);
    // The undo tool takes it back as one change.
    await call('undo');
    expect([trackOf('t2'), trackOf('t3')]).toEqual(before);
    expect(describeCall('change_copper', { ids: ['t2', 't3'], width: 1 })).toBe('Changing 2 pieces of copper');
    expect(describeCall('change_copper', { ids: ['t2'], width: 1 })).toBe('Changing 1 piece of copper');
  });

  it('leaves what is that wide already as it is, and says how many', async () => {
    const r = await call<Record<string, unknown>>('change_copper', { ids: ['t1', 't2', 't2'], width: 1.85 });
    expect(r).toMatchObject({ tracks_changed: 1, width_was: [0.5], left_as_they_were: 1 });
    expect(await fails('change_copper', { ids: ['t1', 't4'], width: 1.85 })).toBe('They are that already: there is nothing to change.');
  });

  it('changes nothing where a piece would then touch another net or break a rule, and says which', async () => {
    // A signal on the back, 1 mm below the second thin piece.
    lay({ id: 's1', net: 'SIG', layer: 'B.Cu', x1: 21, y1: 11, x2: 25, y2: 11 });
    const said = await fails('change_copper', { ids: ['t2', 't3'], width: 1.85 });
    expect(said).toMatch(/^Not changed, nothing was changed: at 1\.85 mm the piece t3 from \(20, 10\) to \(25, 10\) on B\.Cu would touch a track on B\.Cu of SIG, which is nearest at \(25, 11\)/);
    // The other piece by itself has room; and a width that keeps the clearance is taken for both.
    expect((await call<{ tracks_changed: number }>('change_copper', { ids: ['t2'], width: 1.85 })).tracks_changed).toBe(1);
    expect((await call<{ tracks_changed: number }>('change_copper', { ids: ['t2', 't3'], width: 1.3 })).tracks_changed).toBe(2);
    expect(await fails('change_copper', { ids: ['t3'], width: 1.4 })).toMatch(/would be 0\.17 mm from a track on B\.Cu of SIG, and the rule is 0\.2 mm/);
    // What the quick test cannot see the rule check does: a piece that would come too near the edge of the board.
    lay({ id: 'e1', x1: 35, y1: 10, x2: 39, y2: 10 });
    expect(await fails('change_copper', { ids: ['e1'], width: 1.85 })).toMatch(/^Not changed, nothing was changed: .*edge/);
    expect(errors()).toEqual([]);
  });

  it('gives vias another size, where a hole of that size can have its ring', async () => {
    const r = await call<Record<string, unknown>>('change_copper', { ids: ['v1', 'v2'], diameter: 1, drill: 0.6 });
    expect(r).toEqual({ vias_changed: 2, size_now: ['1/0.6'], a_via_like_that_carries_a: two(viaAmps(0.6)) });
    expect(viaOf('v1')).toEqual({ id: 'v1', net: 'VBUS', x: 15, y: 10, dia: 1, drill: 0.6 });
    // Followed from pad to pad, each via is named by its own size and carries what its own hole does.
    expect((await between('J1.1', 'F1.1')).way[2]).toEqual({ via: 'v1', at: [15, 10], size: '1/0.6', carries_a: two(viaAmps(0.6)) });
    // One of the two alone: the other figure stays.
    await call('change_copper', { ids: ['v2'], drill: 0.5 });
    expect(viaOf('v2')).toMatchObject({ dia: 1, drill: 0.5 });
    // Tracks and vias in one call, each by its own figure.
    const both = await call<Record<string, unknown>>('change_copper', { ids: ['t2', 'v1'], width: 0.8, diameter: 0.9 });
    expect(both).toMatchObject({ tracks_changed: 1, vias_changed: 1, size_now: ['0.9/0.6'] });
    expect(await fails('change_copper', { ids: ['v1'], diameter: 0.7 })).toMatch(/A 0\.6 mm hole needs a diameter of at least 0\.86 mm/);
    expect(await fails('change_copper', { ids: ['v1'], drill: 0.1 })).toMatch(/drill must be between 0\.2 and 3 mm/);
    expect(await fails('change_copper', { ids: ['v1'], diameter: 7, drill: 2 })).toMatch(/at most 6 mm/);
    expect(await fails('change_copper', { ids: ['v1'], diameter: 0.9, drill: 0.6 })).toBe('They are that already: there is nothing to change.');
    // A via beside a pad of another net cannot grow into it.
    drill({ id: 'v9', x: 20, y: 6.3 });
    expect((await call<{ vias_changed: number }>('change_copper', { ids: ['v9'], diameter: 1.4, drill: 0.8 })).vias_changed).toBe(1);
    expect(await fails('change_copper', { ids: ['v9'], diameter: 1.6 })).toMatch(/^Not changed, nothing was changed: at 1\.6 mm the via v9 at \(20, 6\.3\) would be 0\.14 mm from pad R1\.\d of SIG\d?, and the rule is 0\.2 mm/);
  });

  it('is not stopped by what was wrong with a piece before', async () => {
    // Two vias whose holes are too near each other: an error that was there, and that a wider ring has nothing to do with.
    drill({ id: 'a1', x: 30, y: 20 });
    drill({ id: 'a2', x: 30.4, y: 20 });
    expect(errors().join(' ')).toMatch(/a drill needs/);
    const r = await call<{ vias_changed: number }>('change_copper', { ids: ['a1'], diameter: 0.8 });
    expect(r.vias_changed).toBe(1);
    // A larger hole makes it another, worse error, and that is refused.
    expect(await fails('change_copper', { ids: ['a1'], drill: 0.5 })).toMatch(/^Not changed, nothing was changed: A via \(VBUS\) and a via \(VBUS\) run into each other/);
  });

  it('wants to know what to change, and of what', async () => {
    expect(await fails('change_copper', { ids: [] })).toMatch(/Give ids/);
    expect(await fails('change_copper', { ids: ['t2', 'nope'], width: 1 })).toBe('There is no track or via "nope" on the board. look_at_board gives the ids of what is there now.');
    expect(await fails('change_copper', { ids: ['t2'] })).toBe('Say what to change: width for tracks, diameter and drill for vias.');
    expect(await fails('change_copper', { ids: ['v1'], width: 1 })).toBe('width is for tracks, and none of these ids is a track.');
    expect(await fails('change_copper', { ids: ['t2'], diameter: 1 })).toBe('diameter and drill are for vias, and none of these ids is a via.');
    expect(await fails('change_copper', { ids: ['t2'], drill: 0.4 })).toBe('diameter and drill are for vias, and none of these ids is a via.');
    expect(await fails('change_copper', { ids: ['t2'], width: 0.05 })).toMatch(/width must be between 0\.127 mm .* and 10 mm/);
    expect(await fails('change_copper', { ids: ['t2'], width: 11 })).toMatch(/width must be between/);
  });
});

describe('a point of the copper moved', () => {
  it('takes a via to another place with the tracks that end on it, on every layer', async () => {
    const r = await call<Record<string, unknown>>('move_copper', { id: 'v1', x: 14, y: 10.5 });
    expect(r).toEqual({ moved: { via: 'v1', track_ends: ['t1', 't2'] }, net: 'VBUS', from: [15, 10], to: [14, 10.5], hole: 'clear of every solder pad', open_connections_of_net: { before: openOf('VBUS'), now: openOf('VBUS') } });
    expect(viaOf('v1')).toMatchObject({ x: 14, y: 10.5 });
    expect(trackOf('t1')).toMatchObject({ x1: 5, y1: 10, x2: 14, y2: 10.5 });
    expect(trackOf('t2')).toMatchObject({ x1: 14, y1: 10.5, x2: 20, y2: 10 });
    expect(trackOf('t3')).toMatchObject({ x1: 20, y1: 10 });
    expect(joined('J1.1', 'F1.1')).toBe(true);
    expect(errors()).toEqual([]);
    expect(describeCall('move_copper', { id: 'v1', x: 1, y: 2 })).toBe('Moving a piece of copper');
  });

  it('joins a via moved a short way by a short piece, where the tracks that end on it cannot come along', async () => {
    // A track of another net runs beside the wide one, as near as the rule lets it. Moved 0.4 mm to the side, the
    // via would swing the wide track into it about its far end, 10 mm away.
    lay({ id: 'f', net: 'SIG', x1: 8, y1: 11.3, x2: 13.5, y2: 11.3 });
    expect(errors()).toEqual([]);
    const r = await call<{ moved: Record<string, unknown>; joined_by?: string[]; joined_by_means?: string; hole: string; open_connections_of_net: { before: number; now: number } }>('move_copper', { id: 'v1', x: 15, y: 10.4 });
    expect(r.moved).toEqual({ via: 'v1' });
    expect(r.joined_by).toHaveLength(2);
    expect(r.joined_by!.map((q) => q.split(' on ')[1]).sort()).toEqual(['B.Cu', 'F.Cu']);
    expect(r.joined_by_means).toMatch(/a short piece on each of its layers joins the old place to the new/);
    expect(r.open_connections_of_net.now).toBe(r.open_connections_of_net.before);
    // The tracks are where they were; the via is where it was sent; two short pieces lie between.
    expect(trackOf('t1')).toMatchObject({ x2: 15, y2: 10 });
    expect(trackOf('t2')).toMatchObject({ x1: 15, y1: 10 });
    expect(viaOf('v1')).toMatchObject({ x: 15, y: 10.4 });
    const bridges = doc.get().board.tracks.filter((t) => r.joined_by!.some((q) => q.startsWith(t.id)));
    expect(bridges.map((t) => [t.layer, t.x1, t.y1, t.x2, t.y2, t.width]).sort()).toEqual([['B.Cu', 15, 10, 15, 10.4, 0.5], ['F.Cu', 15, 10, 15, 10.4, 0.6]]);
    expect(joined('J1.1', 'F1.1')).toBe(true);
    expect(errors()).toEqual([]);
    // One undo takes the via and the pieces back together.
    await call('undo');
    expect(viaOf('v1')).toMatchObject({ x: 15, y: 10 });
    expect(doc.get().board.tracks.some((t) => bridges.some((q) => q.id === t.id))).toBe(false);
    // Where the via itself has no room at the new place, the short piece does not help, and what is said is why
    // the move as it was asked would not do.
    lay({ id: 'g', net: 'SIG', layer: 'B.Cu', width: 0.2, x1: 14, y1: 11.6, x2: 16, y2: 11.6 });
    expect(await fails('move_copper', { id: 'v1', x: 15, y: 11.1 })).toMatch(/^Not moved, nothing was changed: the piece t1 from \(5, 10\) to \(15, 11\.1\) on F\.Cu would /);
    // Further than a short way, nothing of the kind is tried: the refusal stands, and names what the track would hit.
    expect(await fails('move_copper', { id: 'v1', x: 15, y: 12 })).toMatch(/^Not moved, nothing was changed: the piece t1 from \(5, 10\) to \(15, 12\) on F\.Cu would (touch|be [\d.]+ mm from) a track on F\.Cu of SIG/);
  });

  it('says of a moved via whether its hole is clear of the solder pads', async () => {
    // A via in the pad of C1.1, joined to nothing else: moved within the pad it is still in it, moved off it is clear.
    // (Another via stays in another pad all the while: what is said is said of the one that moved.)
    drill({ id: 'p', x: 19, y: 20 });
    drill({ id: 'stays', net: 'SIG', x: 37, y: 3 });
    expect(runDrc(doc.get()).filter((v) => v.code === 'via-in-pad')).toHaveLength(2);
    const still = await call<{ hole: string }>('move_copper', { id: 'p', x: 19.1, y: 20 });
    expect(still.hole).toBe('in pad C1.1: check_board warns of it');
    const off = await call<{ hole: string }>('move_copper', { id: 'p', x: 18.2, y: 20 });
    expect(off.hole).toBe('clear of every solder pad');
    expect(runDrc(doc.get()).filter((v) => v.code === 'via-in-pad')).toHaveLength(1);
    // The end of a track has no hole to speak of.
    expect((await call<{ hole?: string }>('move_copper', { id: 't4', end: 'start', x: 25, y: 10.2, alone: true })).hole).toBeUndefined();
  });

  it('takes a corner along: the pieces of the layer that meet there', async () => {
    const r = await call<{ moved: Record<string, unknown> }>('move_copper', { id: 't2', end: 'end', x: 20, y: 12 });
    expect(r.moved).toEqual({ track_ends: ['t2', 't3'] });
    expect(trackOf('t2')).toMatchObject({ x1: 15, y1: 10, x2: 20, y2: 12 });
    expect(trackOf('t3')).toMatchObject({ x1: 20, y1: 12, x2: 25, y2: 10 });
    expect(joined('J1.1', 'F1.1')).toBe(true);
    // The start of a piece as well as its end, and the via that sits there with it.
    const back = await call<{ moved: Record<string, unknown> }>('move_copper', { id: 't3', end: 'end', x: 26, y: 10 });
    expect(back.moved).toEqual({ via: 'v2', track_ends: ['t3', 't4'] });
    expect(trackOf('t4')).toMatchObject({ x1: 26, y1: 10, x2: 35, y2: 10 });
    expect(joined('J1.1', 'F1.1')).toBe(true);
  });

  it('leaves a track of another layer where it is when no via joins the two there', async () => {
    // A piece on the front that happens to end over the corner on the back.
    lay({ id: 'f9', x1: 20, y1: 10, x2: 20, y2: 14 });
    const r = await call<{ moved: Record<string, unknown> }>('move_copper', { id: 't2', end: 'end', x: 20, y: 11 });
    expect(r.moved).toEqual({ track_ends: ['t2', 't3'] });
    expect(trackOf('f9')).toMatchObject({ x1: 20, y1: 10 });
  });

  it('takes along nothing of another net, though it ends at the very point', async () => {
    // A signal that ends on the corner, and a via of it there: a short already, and not this net's to move.
    lay({ id: 's1', net: 'SIG', layer: 'B.Cu', x1: 20, y1: 10, x2: 20, y2: 14 });
    drill({ id: 'x1', net: 'SIG', x: 20, y: 10 });
    const r = await call<{ moved: Record<string, unknown> }>('move_copper', { id: 't2', end: 'end', x: 18, y: 8 });
    expect(r.moved).toEqual({ track_ends: ['t2', 't3'] });
    expect(trackOf('s1')).toMatchObject({ x1: 20, y1: 10, x2: 20, y2: 14 });
    expect(viaOf('x1')).toMatchObject({ x: 20, y: 10 });
  });

  it('moves the one thing only when told to, and says when the copper came apart by it', async () => {
    const before = openOf('VBUS');
    const r = await call<{ moved: Record<string, unknown>; open_connections_of_net: unknown; note?: string }>('move_copper', { id: 't2', end: 'end', x: 20, y: 12, alone: true });
    expect(r.moved).toEqual({ track_ends: ['t2'] });
    expect(trackOf('t3')).toMatchObject({ x1: 20, y1: 10 });
    expect(r.open_connections_of_net).toEqual({ before, now: before + 1 });
    expect(r.note).toMatch(/The copper came apart by this/);
    expect(joined('J1.1', 'F1.1')).toBe(false);
    // A via moved alone leaves its tracks behind.
    const lone = await call<{ moved: Record<string, unknown> }>('move_copper', { id: 'v2', x: 25, y: 13, alone: true });
    expect(lone.moved).toEqual({ via: 'v2' });
    expect(trackOf('t4')).toMatchObject({ x1: 25, y1: 10 });
  });

  it('cannot take a pad along: an end moved off its pad leaves that connection open', async () => {
    const before = openOf('VBUS');
    const r = await call<{ open_connections_of_net: unknown; note?: string }>('move_copper', { id: 't1', end: 'start', x: 5, y: 14 });
    expect(trackOf('t1')).toMatchObject({ x1: 5, y1: 14, x2: 15, y2: 10 });
    expect(r.open_connections_of_net).toEqual({ before, now: before + 1 });
    expect(r.note).toMatch(/a pad does not move/);
    // Moved within the pad it stays joined, and nothing is said.
    await call('undo');
    const within = await call<{ open_connections_of_net: unknown; note?: string }>('move_copper', { id: 't1', end: 'start', x: 5.5, y: 10.5 });
    expect(within.open_connections_of_net).toEqual({ before, now: before });
    expect(within.note).toBeUndefined();
  });

  it('moves nothing where the copper would then touch another net, have no length, or break a rule', async () => {
    expect(await fails('move_copper', { id: 'v1', x: 19.2, y: 6 })).toMatch(/^Not moved, nothing was changed: .* would (touch|be 0\.\d+ mm from) pad R1\.1 of SIG/);
    // A via by itself, with nothing of a track to be refused before it.
    expect(await fails('move_copper', { id: 'v1', x: 19.2, y: 5.7, alone: true })).toMatch(/^Not moved, nothing was changed: the via at \(19\.2, 5\.7\) would touch pad R1\.1 of SIG, which is nearest at \(19\.2, 5\.5\) on F\.Cu\. look_at_board there shows what room there is; via_room with moving finds where the via fits\.$/);
    expect(await fails('move_copper', { id: 't2', end: 'end', x: 15, y: 10 })).toMatch(/^Not moved, nothing was changed: the piece t2 would have no length left/);
    expect(await fails('move_copper', { id: 'v1', x: 15, y: 10 })).toBe('It is there already.');
    expect(await fails('move_copper', { id: 't2', x: 20, y: 12 })).toMatch(/For a track say which end: "start" or "end"/);
    expect(await fails('move_copper', { id: 'nope', x: 20, y: 12 })).toMatch(/There is no track or via "nope" on the board/);
    expect(await fails('move_copper', { id: 'v1', x: 'a', y: 12 })).toMatch(/must be number/);
    // Off the board: the rule check refuses it.
    expect(await fails('move_copper', { id: 'v2', x: 39.9, y: 10 })).toMatch(/^Not moved, nothing was changed: .*edge/);
    // Too near another hole: the same.
    drill({ id: 'v7', x: 25, y: 14 });
    expect(await fails('move_copper', { id: 'v7', x: 25, y: 10.4 })).toMatch(/^Not moved, nothing was changed: .*below the 0\.250 mm a drill needs/);
  });
});

describe('several vias at once', () => {
  interface Placed { placed: { via: string; at: number[] }[]; net: string; size: string; joined_to_the_pad_by?: string[]; together_they_carry_a: number; the_first_joins: unknown; not_placed?: { at: number[]; why: string }[]; note?: string; open_connections_of_net: { before: number; now: number }; warnings?: string[] }

  it('go down at the points given, each where it keeps every rule', async () => {
    // Beside the two that are there, touching the wide tracks on the front; one on a pad of another net; two too near each other.
    const r = await call<Placed>('place_vias', { net: 'VBUS', points: [15, 11, 15, 9, 19, 5, 30, 20, 30.5, 20, 25.4, 10] });
    expect(r.placed.map((q) => q.at)).toEqual([[15, 11], [15, 9], [30, 20]]);
    expect(r).toMatchObject({ net: 'VBUS', size: '0.6/0.3', together_they_carry_a: two(3 * viaAmps(0.3)), the_first_joins: { 'F.Cu': 'a track' } });
    expect(r.not_placed).toEqual([
      { at: [19, 5], why: expect.stringMatching(/^it would touch pad R1\.1 of SIG, which is nearest at \(19, 5\) on F\.Cu$/) },
      { at: [30.5, 20], why: 'its hole would be 0.2 mm from another of these vias, and the rule is 0.25 mm' },
      // Its own net's via is no copper in its way, but the hole of that one is.
      { at: [25.4, 10], why: expect.stringMatching(/^its hole would be 0\.1 mm from .*via.*, and the rule is 0\.25 mm$/) },
    ]);
    expect(doc.get().board.vias.map((v) => [v.x, v.y])).toEqual([[15, 10], [25, 10], [15, 11], [15, 9], [30, 20]]);
    expect(doc.get().board.vias.slice(2).every((v) => v.net === 'VBUS' && v.dia === 0.6 && v.drill === 0.3 && v.id === r.placed.find((q) => q.at[0] === v.x && q.at[1] === v.y)!.via)).toBe(true);
    expect(r.joined_to_the_pad_by).toBeUndefined();
    expect(errors()).toEqual([]);
    // One call is one change for the undo tool.
    await call('undo');
    expect(doc.get().board.vias).toHaveLength(2);
    expect(describeCall('place_vias', { net: 'VBUS', points: [1, 2, 3, 4] })).toBe('Placing 2 vias of VBUS');
  });

  it('can be of a size of their own', async () => {
    const r = await call<Placed>('place_vias', { net: 'VBUS', points: [30, 20, 32, 20], diameter: 1, drill: 0.6 });
    expect(r).toMatchObject({ size: '1/0.6', together_they_carry_a: two(2 * viaAmps(0.6)), the_first_joins: 'nothing yet: draw a track to it' });
    expect(doc.get().board.vias.slice(2).map((v) => [v.dia, v.drill])).toEqual([[1, 0.6], [1, 0.6]]);
    expect(await fails('place_vias', { net: 'VBUS', points: [30, 24], diameter: 0.5, drill: 0.4 })).toMatch(/A 0\.4 mm hole needs a diameter of at least/);
  });

  it('change nothing when none of them can be placed, and say why', async () => {
    const said = await fails('place_vias', { net: 'VBUS', points: [19, 5, 21, 5] });
    expect(said).toMatch(/^None placed, nothing was changed: at \(19, 5\) it would touch pad R1\.1 of SIG.*; at \(21, 5\) it would touch pad R1\.2 of SIG2/);
    // What only the rule check sees: a via off the board.
    expect(await fails('place_vias', { net: 'VBUS', points: [39.9, 15] })).toMatch(/^None placed, nothing was changed: at \(39\.9, 15\) .*edge/);
  });

  it('want points with a net, or a pad to stand beside, and not both', async () => {
    expect(await fails('place_vias', {})).toBe('Give either points (with net), or beside (a solder pad) with count.');
    expect(await fails('place_vias', { points: [1, 2], net: 'VBUS', beside: 'C1.1' })).toBe('Give either points (with net), or beside (a solder pad) with count.');
    expect(await fails('place_vias', { points: [1, 2, 3], net: 'VBUS' })).toMatch(/an even count of numbers/);
    expect(await fails('place_vias', { points: [], net: 'VBUS' })).toMatch(/an even count of numbers/);
    expect(await fails('place_vias', { points: [10, 20] })).toBe('Give the net of the vias.');
    expect(await fails('place_vias', { points: [10, 20], net: 'NOPE' })).toMatch(/No pad on the board is on net "NOPE"/);
    expect(await fails('place_vias', { points: Array.from({ length: 82 }, (_, i) => i), net: 'VBUS' })).toBe('That is 41 vias; 40 is the most in one go.');
  });

  it('find their own places beside a solder pad, and are joined to it', async () => {
    // Another pad of the same net right below: copper of its own net is not in a via's way, but solder is.
    doc.update((d) => {
      d.footprints[row(1, 1).id] = row(1, 1);
      d.board.components.push({ id: 'c-K9', ref: 'K9', value: '', footprintId: row(1, 1).id, x: 19, y: 21.4, rot: 0, side: 'top', padNets: { 1: 'VBUS' } });
    });
    const r = await call<Placed>('place_vias', { beside: 'C1.1', count: 3 });
    expect(r.placed).toHaveLength(3);
    expect(r).toMatchObject({ net: 'VBUS', size: '0.6/0.3', together_they_carry_a: two(3 * viaAmps(0.3)) });
    expect(r.joined_to_the_pad_by).toHaveLength(3);
    expect(r.note).toBeUndefined();
    const items = copperItems(doc.get()), pad = items.find((i) => i.label === 'C1.1')!;
    const solder = items.filter((i) => i.kind === 'pad' && i.layers.length === 1);
    for (const q of r.placed) {
      const v = viaOf(q.via);
      // Clear of the pad by what keeps the solder on it, no further off than counts as its own, and on no other pad.
      const gap = primPointGap(pad.prim, v.x, v.y) - v.dia / 2;
      expect(gap).toBeGreaterThanOrEqual(0.1 - 1e-9);
      expect(gap).toBeLessThanOrEqual(1.2);
      expect(solder.every((s) => primPointGap(s.prim, v.x, v.y) - v.dia / 2 >= 0.1 - 1e-9)).toBe(true);
    }
    // Each has its short track from the middle of the pad, on the pad's layer, of the net.
    for (const id of r.joined_to_the_pad_by!) {
      const t = trackOf(id);
      expect(t).toMatchObject({ net: 'VBUS', layer: 'F.Cu', x1: 19, y1: 20 });
      expect(r.placed.some((q) => q.at[0] === t.x2 && q.at[1] === t.y2)).toBe(true);
      expect(t.width).toBeLessThanOrEqual(0.6);
    }
    expect(errors()).toEqual([]);
    // The nearest places first: asked for again, the next ones are further off.
    const far = (q: { via: string }): number => primPointGap(pad.prim, viaOf(q.via).x, viaOf(q.via).y);
    const more = await call<Placed>('place_vias', { beside: 'C1.1', count: 1 });
    expect(far(more.placed[0])).toBeGreaterThanOrEqual(Math.max(...r.placed.map(far)) - 1e-9);
    // Two unless told how many.
    doc.update((d) => { d.board.vias = d.board.vias.slice(0, 2); d.board.tracks = d.board.tracks.slice(0, 4); });
    expect((await call<Placed>('place_vias', { beside: 'C1.1' })).placed).toHaveLength(2);
    // Small ones get a track no wider than they are, though the net's tracks are.
    doc.update((d) => { d.board.vias = d.board.vias.slice(0, 2); d.board.tracks = d.board.tracks.slice(0, 4); });
    const small = await call<Placed>('place_vias', { beside: 'C1.1', count: 2, diameter: 0.46, drill: 0.2 });
    expect(small.joined_to_the_pad_by).toHaveLength(2);
    for (const id of small.joined_to_the_pad_by!) expect(trackOf(id).width).toBeLessThanOrEqual(0.46);
    // Larger ones stand off the pad by their own size, and their track is no wider than the net's.
    doc.update((d) => { d.board.vias = d.board.vias.slice(0, 2); d.board.tracks = d.board.tracks.slice(0, 4); });
    const big = await call<Placed>('place_vias', { beside: 'C1.1', count: 2, diameter: 1.2, drill: 0.7 });
    expect(big.size).toBe('1.2/0.7');
    for (const q of big.placed) {
      const v = viaOf(q.via);
      expect(v).toMatchObject({ dia: 1.2, drill: 0.7 });
      expect(primPointGap(pad.prim, v.x, v.y) - 0.6).toBeGreaterThanOrEqual(0.1 - 1e-9);
      expect(solder.every((s) => primPointGap(s.prim, v.x, v.y) - 0.6 >= 0.1 - 1e-9)).toBe(true);
    }
    expect(errors()).toEqual([]);
    expect(describeCall('place_vias', { beside: 'C1.1', count: 3 })).toBe('Placing vias beside C1.1');
  });

  it('go into a pad that is large enough to be there for the heat, with no track', async () => {
    const r = await call<Placed>('place_vias', { beside: 'F1.1', count: 2 });
    expect(r.joined_to_the_pad_by).toBeUndefined();
    const pad = copperItems(doc.get()).find((i) => i.label === 'F1.1')!.bbox;
    for (const q of r.placed) {
      const v = viaOf(q.via);
      expect(v.x - v.dia / 2).toBeGreaterThanOrEqual(pad.x1);
      expect(v.x + v.dia / 2).toBeLessThanOrEqual(pad.x2);
      expect(v.y - v.dia / 2).toBeGreaterThanOrEqual(pad.y1);
      expect(v.y + v.dia / 2).toBeLessThanOrEqual(pad.y2);
    }
    expect(doc.get().board.tracks).toHaveLength(4);
    expect(r.the_first_joins).toMatchObject({ 'F.Cu': 'pad F1.1' });
    expect(errors()).toEqual([]);
    // More than it holds: the rest are not put beside it, where no track would join them.
    await call('undo');
    const more = await call<Placed>('place_vias', { beside: 'F1.1', count: 12 });
    expect(more.placed.length).toBeLessThan(12);
    for (const q of more.placed) {
      const v = viaOf(q.via);
      expect(v.x - v.dia / 2).toBeGreaterThanOrEqual(pad.x1);
      expect(v.x + v.dia / 2).toBeLessThanOrEqual(pad.x2);
      expect(v.y - v.dia / 2).toBeGreaterThanOrEqual(pad.y1);
      expect(v.y + v.dia / 2).toBeLessThanOrEqual(pad.y2);
    }
    expect(doc.get().board.tracks).toHaveLength(4);
  });

  it('bring a pad down into an area on the other side that waited for its copper', async () => {
    const a = await call<{ id: string; waits_for?: string }>('add_copper_area', { net: 'VBUS', layer: 'B.Cu', box: [15, 17, 25, 23] });
    expect(a.waits_for).toMatch(/No copper yet/);
    const r = await call<Placed>('place_vias', { beside: 'C1.1', count: 2 });
    expect(r.the_first_joins).toEqual({ 'F.Cu': 'a track', 'B.Cu': 'the VBUS pour' });
    expect(pointInFill(zoneFills(doc.get()).get(a.id)!, 20, 22)).toBe(0);
    expect(r.warnings).toBeUndefined();
  });

  it('say how many there was room for, and that there was none', async () => {
    // Signals close by on three sides of the pad, on both layers: the only room left is between it and the ground pad of its own part.
    for (const layer of ['F.Cu', 'B.Cu'] as const) {
      lay({ id: `a${layer}`, net: 'SIG', layer, x1: 17.9, y1: 18.9, x2: 17.9, y2: 21.1 });
      lay({ id: `b${layer}`, net: 'SIG', layer, x1: 17.9, y1: 18.9, x2: 21.5, y2: 18.9 });
      lay({ id: `c${layer}`, net: 'SIG', layer, x1: 17.9, y1: 21.1, x2: 21.5, y2: 21.1 });
    }
    expect(errors()).toEqual([]);
    const r = await call<Placed>('place_vias', { beside: 'C1.1', count: 12 });
    expect(r.placed.length).toBeGreaterThan(0);
    expect(r.placed.length).toBeLessThan(3);
    expect(r.note).toBe(`There was room for ${r.placed.length} only.`);
    expect(r.placed.every((q) => q.at[0] > 19.5 && q.at[0] < 20.5 && q.at[1] > 19.4 && q.at[1] < 20.6)).toBe(true);
    expect(errors()).toEqual([]);
    // With a signal between the two pads as well, there is none.
    doc.update((d) => { d.board.vias = d.board.vias.slice(0, 2); d.board.tracks = d.board.tracks.filter((t) => t.net !== 'VBUS' || ['t1', 't2', 't3', 't4'].includes(t.id)); });
    for (const layer of ['F.Cu', 'B.Cu'] as const) lay({ id: `d${layer}`, net: 'SIG2', layer, x1: 20, y1: 19.4, x2: 20, y2: 20.6 });
    expect(errors()).toEqual([]);
    expect(await fails('place_vias', { beside: 'C1.1', count: 2 })).toMatch(/^None placed, nothing was changed: there is no room for a via of 0\.6 mm beside C1\.1 that keeps every rule on all layers/);
  });

  it('look for room on every layer, and for the track to the pad, before they take a place', async () => {
    // A signal on the back right where the nearest places on the front are: found out at once, not by the rule check afterwards.
    lay({ id: 'b1', net: 'SIG', layer: 'B.Cu', x1: 19.9, y1: 18, x2: 19.9, y2: 22 });
    const r = await call<Placed>('place_vias', { beside: 'C1.1', count: 3 });
    expect(r.placed).toHaveLength(3);
    expect(r.not_placed).toBeUndefined();
    expect(r.placed.every((q) => q.at[0] < 19.9 - 0.125 - 0.2 - 0.3 + 1e-9)).toBe(true);
    expect(errors()).toEqual([]);
    // Closed in above and to the right on both layers, and with a short piece of signal on the front to the left
    // of the pad: a via fits beyond that piece, but its track to the pad would have to cross it. Only below is room.
    doc.update((d) => { d.board.vias = d.board.vias.slice(0, 2); d.board.tracks = d.board.tracks.filter((t) => ['t1', 't2', 't3', 't4'].includes(t.id)); });
    for (const layer of ['F.Cu', 'B.Cu'] as const) {
      lay({ id: `top${layer}`, net: 'SIG', layer, x1: 16, y1: 18.9, x2: 21.5, y2: 18.9 });
      lay({ id: `right${layer}`, net: 'SIG2', layer, x1: 20, y1: 19.4, x2: 20, y2: 20.6 });
    }
    lay({ id: 'bar', net: 'SIG', x1: 18, y1: 19.7, x2: 18, y2: 20.3 });
    expect(errors()).toEqual([]);
    const fenced = await call<Placed>('place_vias', { beside: 'C1.1', count: 12 });
    expect(fenced.placed.length).toBeGreaterThan(0);
    expect(fenced.not_placed).toBeUndefined();
    expect(errors()).toEqual([]);
  });

  it('refuse a pad that needs none, is on no net, or is on another net than was said', async () => {
    expect(await fails('place_vias', { beside: 'H1.1' })).toBe('H1.1 has a hole and is on every layer already: it needs no via.');
    expect(await fails('place_vias', { beside: 'N1.1' })).toMatch(/N1\.1 is not connected to anything in the schematic/);
    expect(await fails('place_vias', { beside: 'C1.1', net: 'GND' })).toBe('C1.1 is on VBUS, not on GND.');
    expect(await fails('place_vias', { beside: 'C1.1', count: 0 })).toBe('count must be between 1 and 12.');
    expect(await fails('place_vias', { beside: 'C1.1', count: 13 })).toBe('count must be between 1 and 12.');
    expect(await fails('place_vias', { beside: 'C1.7' })).toMatch(/C1 has no pad "7"/);
    // The net said with it may be the pad's own.
    expect((await call<Placed>('place_vias', { beside: 'C1.1', net: 'VBUS', count: 1 })).placed).toHaveLength(1);
  });
});

describe('vias beside a pad that has no room right beside it', () => {
  it('are put where else near it a via fits: between the pads of its net in a row, touching them, the hole clear of the solder', async () => {
    // Five narrow pads in a row, the middle three on ground, with tracks of other nets across both their ends:
    // beside any one of them, clear of its neighbours' solder, there is no place.
    doc.update((d) => {
      const fp = row(0.3, 1.2, 5, 0.65);
      d.footprints[fp.id] = fp;
      d.board.components.push({ id: 'c-U9', ref: 'U9', value: '', footprintId: fp.id, x: 10, y: 24, rot: 0, side: 'top', padNets: { 1: 'SIG', 2: 'GND', 3: 'GND', 4: 'GND', 5: 'SIG2' } });
    });
    lay({ id: 'above', net: 'SIG', x1: 8, y1: 22.95, x2: 12, y2: 22.95 });
    lay({ id: 'below', net: 'SIG2', x1: 8, y1: 25.05, x2: 12, y2: 25.05 });
    expect(errors()).toEqual([]);
    const r = await call<{ placed: { via: string; at: number[] }[]; net: string; not_placed?: unknown[] }>('place_vias', { beside: 'U9.3', count: 2 });
    expect(r.net).toBe('GND');
    expect(r.placed).toHaveLength(2);
    // Between pad 3 and its neighbours of the same net, on the pads with their copper and off them with their
    // holes, each with its short track from the pad.
    for (const q of r.placed) {
      expect(Math.abs(Math.abs(q.at[0] - 10) - 0.325)).toBeLessThan(0.05);
      expect(Math.abs(q.at[1] - 24)).toBeLessThan(0.45);
      expect(doc.get().board.tracks.find((t) => t.x2 === q.at[0] && t.y2 === q.at[1])).toMatchObject({ net: 'GND', layer: 'F.Cu', x1: 10, y1: 24 });
    }
    expect(errors()).toEqual([]);
    expect(runDrc(doc.get()).filter((v) => v.code === 'via-in-pad')).toEqual([]);
    expect(joined('U9.2', 'U9.3') && joined('U9.3', 'U9.4')).toBe(true);
    // Every place the finder has left there is one with its hole in a pad.
    const found = await call<{ fits: { at: number[]; in_pad?: string }[] }>('via_room', { at: 'U9.3', radius: 0.6 });
    expect(found.fits.filter((q) => !q.in_pad).length).toBe(0);
    // None is put with its hole in the solder though more are asked for than there is room for.
    await call('undo');
    const many = await call<{ placed: { at: number[] }[] }>('place_vias', { beside: 'U9.3', count: 12 });
    expect(many.placed.length).toBeGreaterThanOrEqual(2);
    expect(many.placed.length).toBeLessThan(12);
    expect(runDrc(doc.get()).filter((v) => v.code === 'via-in-pad')).toEqual([]);
    expect(errors()).toEqual([]);
    // Asked for beside the first of the three, the room between the other two counts as well: it is further
    // off than the pad is long, and the straight track to it runs over the pad between.
    await call('undo');
    const far = await call<{ placed: { at: number[] }[] }>('place_vias', { beside: 'U9.2', count: 4 });
    expect(far.placed.some((q) => q.at[0] > 10)).toBe(true);
    for (const q of far.placed) expect(doc.get().board.tracks.find((t) => t.x2 === q.at[0] && t.y2 === q.at[1])).toMatchObject({ x1: 9.35, y1: 24 });
    expect(errors()).toEqual([]);
  });
});

describe('room for a via', () => {
  interface Room {
    net: string; around: string | number[]; radius_mm: number; via: string;
    fits: { at: [number, number]; from_there_mm: number; to_spare_mm: number; in_pad?: string; straight_from_the_pad?: string; move_copper_gets_it_there?: string }[];
    in_pad_means?: string; none?: { nearest_to_fitting: number[]; from_there_mm: number; short_by_mm: number; in_the_way: string } | string; says?: string;
    moving?: string; at_the_point?: string | { short_by_mm: number; in_the_way: string };
  }
  const room = (input: Record<string, unknown>): Promise<Room> => call<Room>('via_room', input);

  it('is found round a pad, the nearest place first, and a via put there is taken', async () => {
    const before = doc.get();
    const r = await room({ at: 'C1.1' });
    expect(doc.get()).toBe(before);
    const rules = before.board.rules;
    expect(r).toMatchObject({ net: 'VBUS', around: 'C1.1', radius_mm: 1.5, via: `${rules.viaDia}/${rules.viaDrill}` });
    expect(r.none).toBeUndefined();
    // Clear of the pad first, the nearest first; the one or two in the pad come last and are marked.
    const off = r.fits.filter((q) => !q.in_pad), inPad = r.fits.filter((q) => q.in_pad);
    expect(off.length).toBeGreaterThan(3);
    expect(r.fits.slice(0, off.length)).toEqual(off);
    for (let i = 1; i < off.length; i++) expect(off[i].from_there_mm).toBeGreaterThanOrEqual(off[i - 1].from_there_mm);
    expect(inPad.length).toBeGreaterThan(0);
    expect(inPad[0]).toMatchObject({ at: [19, 20], in_pad: 'C1.1', from_there_mm: 0 });
    expect(inPad[0].straight_from_the_pad).toBeUndefined();
    expect(r.in_pad_means).toMatch(/check_board warns of it/);
    // From the pad a straight track reaches the first place, at the width of the net where that fits.
    // The widest of the usual widths that fits is said: here the 1.85 mm that the net's 5 A ask for.
    expect(off[0].straight_from_the_pad).toBe('a 1.85 mm track on F.Cu reaches it');
    expect(off[0].to_spare_mm).toBeGreaterThanOrEqual(0);
    // What it promises holds: the via is placed there, and the track to it.
    const [x, y] = off[0].at;
    await call('place_via', { x, y, net: 'VBUS' });
    const width = Number(/^a ([\d.]+) mm/.exec(off[0].straight_from_the_pad!)![1]);
    await call('route_track', { from: 'C1.1', points: [x, y], width });
    expect(errors()).toEqual([]);
    expect(runDrc(doc.get()).filter((v) => v.code === 'via-in-pad')).toEqual([]);
    expect(describeCall('via_room', { at: 'C1.1' })).toBe('Looking for room for a via at C1.1');
    expect(describeCall('via_room', { x: 1, y: 2, net: 'VBUS' })).toBe('Looking for room for a via of VBUS');
  });

  it('says what a via is short of where none fits, and what is in the way on which layer', async () => {
    // A wide track of another net on the back under the point: the front shows nothing of it.
    lay({ id: 'under', net: 'SIG', layer: 'B.Cu', width: 3, x1: 8, y1: 24, x2: 16, y2: 24 });
    const r = await room({ x: 12, y: 24, net: 'VBUS', radius: 1 });
    expect(r.around).toEqual([12, 24]);
    expect(r.fits).toEqual([]);
    const none = r.none as Exclude<Room['none'], string | undefined>;
    expect(none.in_the_way).toMatch(/^a track of SIG on B\.Cu \(under\), nearest at \(12, 2[34]\)$/);
    expect(none.short_by_mm).toBeGreaterThan(0);
    expect(r.says).toBe(`No via of ${r.via} fits within 1 mm. It comes nearest to fitting at (${none.nearest_to_fitting.join(', ')}), where it is ${none.short_by_mm} mm short of room: ${none.in_the_way}. Move or narrow that (move_copper, change_copper), look further off with a larger radius, or take a smaller via if the rules allow one.`);
    // The net of that track may go there, and so may the other net once the track is narrow.
    expect((await room({ x: 12, y: 24, net: 'SIG', radius: 1 })).fits[0]).toMatchObject({ at: [12, 24], from_there_mm: 0 });
    expect((await room({ x: 12, y: 24, net: 'SIG', radius: 1 })).fits[0].straight_from_the_pad).toBeUndefined();
    await call('change_copper', { ids: ['under'], width: 0.3 });
    const now = await room({ x: 12, y: 24, net: 'VBUS', radius: 1 });
    expect(now.fits.length).toBeGreaterThan(0);
    await call('place_via', { x: now.fits[0].at[0], y: now.fits[0].at[1], net: 'VBUS' });
    // A larger via needs more room: the nearest place for it is further off.
    const big = await room({ x: 12, y: 24, net: 'VBUS', radius: 2, diameter: 1.2, drill: 0.6 });
    expect(big.via).toBe('1.2/0.6');
    expect(big.fits[0].from_there_mm).toBeGreaterThan(now.fits[0].from_there_mm);
  });

  it('says of a pad that no straight track reaches a place, and why', async () => {
    const free = await room({ at: 'C1.1', radius: 2.5 });
    expect(free.fits.filter((q) => !q.in_pad).every((q) => /reaches it$/.test(q.straight_from_the_pad!))).toBe(true);
    // A track of another net round the pad on its own layer, half a millimetre off: inside it a via fits only in
    // the pad, and to the places beyond it no track gets straight.
    for (const [i, [x1, y1, x2, y2]] of [[18, 19, 20, 19], [20, 19, 20, 21], [20, 21, 18, 21], [18, 21, 18, 19]].entries()) lay({ id: `fence${i}`, net: 'SIG', x1, y1, x2, y2 });
    expect(errors()).toEqual([]);
    const r = await room({ at: 'C1.1', radius: 2.5 });
    const off = r.fits.filter((q) => !q.in_pad);
    expect(off.length).toBeGreaterThan(0);
    for (const q of off) {
      expect(Math.max(Math.abs(q.at[0] - 19), Math.abs(q.at[1] - 20))).toBeGreaterThan(1.5);
      expect(q.straight_from_the_pad).toMatch(/^no: at [\d.]+ mm it would touch a track on F\.Cu of SIG$/);
    }
    expect(r.fits.filter((q) => q.in_pad).length).toBeGreaterThan(0);
  });

  it('says of a via that is to be moved how move_copper gets it to each place', async () => {
    // A track of 10 mm ends on the via m. A track of another net stands beside the middle of it and on down the
    // board: the long track cannot swing downwards past it, and upwards it can.
    lay({ id: 'long', x1: 2, y1: 22, x2: 12, y2: 22 });
    drill({ id: 'm', x: 12, y: 22 });
    lay({ id: 'o', net: 'SIG', width: 0.2, x1: 7, y1: 22.55, x2: 7, y2: 24.5 });
    expect(errors()).toEqual([]);
    const how = async (x: number, y: number): Promise<string> => {
      const r = await room({ moving: 'm', x, y, radius: 0.2 });
      expect(r.fits[0].at).toEqual([x, y]);
      return r.fits[0].move_copper_gets_it_there!;
    };
    expect(await how(12, 21)).toBe('what ends on it comes along');
    // A millimetre down, the track would cross the other net; a short piece from where the via stands does not.
    expect(await how(12, 23)).toBe('by a short piece on F.Cu from where it stands');
    // 2.2 mm down is further than a short piece goes.
    expect(await how(12, 24.2)).toBe('no: what ends on it would run into something on the way there, and it is more than 1.5 mm off, too far for a short piece from where it stands. Take the via there alone and lay its tracks anew');
    // And where the short piece would run into something too: a via of the other net right below.
    drill({ id: 'b', net: 'SIG', x: 12, y: 22.7 });
    expect(await how(12, 23.5)).toBe('no: what ends on it would run into something on the way there, and so would a short piece from where it stands. Take the via there alone and lay its tracks anew');
    // What it says is what move_copper then does.
    expect((await call<{ moved: { track_ends?: string[] } }>('move_copper', { id: 'm', x: 12, y: 21 })).moved.track_ends).toEqual(['long']);
  });

  it('leaves a via that is to be moved out of its own way, and says what stands at the very point asked about', async () => {
    // (Another via of the net stands close by all the while: its copper is in nobody's way, and its hole stays in
    // the way of any other hole.)
    drill({ id: 'other', x: 19, y: 21.3, dia: 0.55, drill: 0.25 });
    const clear = await room({ at: 'C1.1', diameter: 0.55, drill: 0.25 });
    expect(clear.fits.length).toBeGreaterThan(0);
    expect(clear.fits.some((q) => Math.hypot(q.at[0] - 19, q.at[1] - 21.3) < 0.45)).toBe(false);
    // A via in the pad, smaller than the board's: nothing fits within half a millimetre of its hole, the pad's own
    // middle least of all.
    drill({ id: 'p', x: 19, y: 20, dia: 0.55, drill: 0.25 });
    const taken = await room({ at: 'C1.1', diameter: 0.55, drill: 0.25 });
    expect(taken.fits.some((q) => Math.hypot(q.at[0] - 19, q.at[1] - 20) < 0.45)).toBe(false);
    expect(clear.fits.some((q) => Math.hypot(q.at[0] - 19, q.at[1] - 20) < 0.45)).toBe(true);
    // Asked where that very via may go, the places are those of the board without it, for a via of its size.
    const moving = await room({ at: 'C1.1', moving: 'p' });
    expect(moving.moving).toBe('p');
    // (Each with how move_copper would get it there: nothing ends on this one.)
    expect(moving.fits.map(({ move_copper_gets_it_there: how, ...q }) => [q, how])).toEqual(clear.fits.map((q) => [q, 'nothing ends on it: it moves by itself']));
    expect(clear.fits.some((q) => 'move_copper_gets_it_there' in q)).toBe(false);
    expect(moving.via).toBe('0.55/0.25');
    expect(moving.at_the_point).toBeUndefined();
    // A size that is given counts before its own.
    expect((await room({ at: 'C1.1', moving: 'p', diameter: 0.6, drill: 0.3 })).via).toBe('0.6/0.3');
    // Without a place, round where it stands: it fits where it is, and is of its own net and size.
    const here = await room({ moving: 'p', radius: 1 });
    expect(here).toMatchObject({ net: 'VBUS', around: [19, 20], moving: 'p', via: '0.55/0.25' });
    expect(here.at_the_point).toMatch(/^a via fits there, with [\d.]+ mm to spare$/);
    // The place the tool names takes it: the hole is clear of the pad then.
    const to = moving.fits.find((q) => !q.in_pad)!;
    expect((await call<{ hole: string }>('move_copper', { id: 'p', x: to.at[0], y: to.at[1] })).hole).toBe('clear of every solder pad');
    expect(await fails('via_room', { moving: 'nope' })).toMatch(/There is no via "nope" on the board/);
    expect(await fails('via_room', { moving: 'p', net: 'GND' })).toBe('The via p is on VBUS, not on GND.');
    // At a point: what is in the way exactly there, which need not be what is in the way where a via nearly fits.
    lay({ id: 'under', net: 'SIG', layer: 'B.Cu', width: 0.2, x1: 8, y1: 24, x2: 16, y2: 24 });
    const spot = await room({ x: 12, y: 24, net: 'VBUS', radius: 1 });
    expect(spot.fits.length).toBeGreaterThan(0);
    expect(spot.at_the_point).toEqual({ short_by_mm: expect.any(Number), in_the_way: 'a track of SIG on B.Cu (under), nearest at (12, 24)' });
    expect((spot.at_the_point as { short_by_mm: number }).short_by_mm).toBeCloseTo(0.6, 2);
  });

  it('refuses what it cannot answer', async () => {
    expect(await fails('via_room', {})).toBe('Give at (a pad such as "U3.14"), or x and y with the net, or moving (a via).');
    expect(await fails('via_room', { x: 5 })).toMatch(/^Give at/);
    expect(await fails('via_room', { x: 5, y: 5 })).toBe('Give the net of the via.');
    expect(await fails('via_room', { x: 5, y: 5, net: 'NOPE' })).toMatch(/No pad on the board is on net "NOPE"/);
    expect(await fails('via_room', { at: 'Q7.1' })).toMatch(/There is no part Q7 on the board/);
    expect(await fails('via_room', { at: 'N1.1' })).toBe('N1.1 is not connected to anything in the schematic, so no via belongs at it.');
    expect(await fails('via_room', { at: 'C1.1', net: 'GND' })).toBe('C1.1 is on VBUS, not on GND.');
    expect(await fails('via_room', { at: 'C1.1', radius: 9 })).toBe('radius must be between 0.2 and 5 mm.');
    expect(await fails('via_room', { at: 'C1.1', radius: 0 })).toMatch(/radius must be/);
    expect(await fails('via_room', { at: 'C1.1', drill: 0.05 })).toMatch(/drill must be between/);
    // Off the board nothing is looked at.
    const off = await room({ x: -5, y: -5, net: 'VBUS', radius: 1 });
    expect(off.fits).toEqual([]);
    expect(off.none).toMatchObject({ in_the_way: expect.stringMatching(/^the edge of the board/) });
  });
});

describe('the tools for copper', () => {
  it('are among the assistant\'s tools', () => {
    expect(COPPER_TOOLS.map((t) => t.name)).toEqual(['copper_between', 'change_copper', 'move_copper', 'place_vias', 'via_room']);
    for (const t of COPPER_TOOLS) expect(TOOLS.some((k) => k.name === t.name), t.name).toBe(true);
    expect(COPPER_TOOLS[0].input_schema.required).toEqual(['from', 'to']);
    expect(COPPER_TOOLS[1].input_schema.required).toEqual(['ids']);
    expect(COPPER_TOOLS[2].input_schema.required).toEqual(['id', 'x', 'y']);
  });
});
