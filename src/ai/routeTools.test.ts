// Copper laid by hand through the tools, the look at a region, and the ways back: undo and saved states.
import { beforeEach, describe, expect, it } from 'vitest';
import { doc } from '../core/store';
import { newProject } from '../core/project';
import { analyzeConnectivity, copperItems } from '../core/board';
import { runDrc } from '../core/drc';
import { describeCall, executeTool, newToolContext, TOOLS, type ToolContext } from './tools';
import { arrangeLoose } from './draw';
import { ROUTE_TOOLS } from './routeTools';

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
  expect(out.content, 'a refusal in words, not a crash').not.toMatch(/failed:/);
  expect(doc.get(), 'a refused call changes nothing').toBe(before);
  return out.content;
}

const pad = (label: string) => copperItems(doc.get()).find((it) => it.kind === 'pad' && it.label === label)!;
const openOf = (net: string): number => analyzeConnectivity(doc.get()).ratsnest.filter((r) => r.net === net).length;
const errors = (): string[] => runDrc(doc.get()).filter((v) => v.severity === 'error' && v.code !== 'unrouted').map((v) => v.message);

/**
 * A board of 40 x 30 mm. R1 and R2 lie on y = 10 and want joining by net A; a track of net C stands
 * upright between them. R3 is on the back. J1 has holes; its pin 2 and a pour on the back are GND.
 * R4.2 is joined to nothing.
 */
beforeEach(async () => {
  doc.load(newProject('test'));
  ctx = newToolContext();
  ctx.sheetId = doc.get().sheets[0].id;
  doc.update((d) => {
    const part = (ref: string, footprintId: string, x: number, y: number, padNets: Record<string, string>, side: 'top' | 'bottom' = 'top') => d.board.components.push({ id: `c-${ref}`, ref, value: '', footprintId, x, y, rot: 0, side, padNets });
    part('R1', 'R_0603', 10, 10, { 1: 'IN', 2: 'A' });
    part('R2', 'R_0603', 20, 10, { 1: 'A', 2: 'B' });
    part('R3', 'R_0603', 10, 22, { 1: 'A', 2: 'GND' }, 'bottom');
    part('R4', 'R_0603', 30, 22, { 1: 'B' });
    part('J1', 'PinHeader_1x02_P2.54', 32, 9, { 1: 'B', 2: 'GND' });
    d.board.tracks.push({ id: 'wall', net: 'C', layer: 'F.Cu', width: 0.25, x1: 15, y1: 8, x2: 15, y2: 12 });
  });
  await call('set_board_outline', { shape: 'rectangle', width: 40, height: 30 });
  await call('add_copper_pour', { net: 'GND', layer: 'B.Cu' });
});

describe('a look at one region of the board', () => {
  it('lists the pads with their nets and places, the tracks with their ids, and what is still open', async () => {
    const r = await call<{
      centred_on: string; window: number[]; pads: { pad: string; net: string; at: number[]; size: number[]; on: string; still_open?: boolean; hole?: number }[];
      tracks: { id: string; net: string; layer: string; width: number; from: number[]; to: number[] }[]; open_connections: string[]; rules: { clearance: number };
      pours: { id: string; net: string; layer: string; covers: unknown; has_copper: boolean; copper_at_centre: boolean }[];
    }>('look_at_board', { at: 'R1.2', radius: 6 });
    expect(r.centred_on).toBe('pad R1.2');
    const at = pad('R1.2');
    expect(r.window).toEqual([at.x - 6, at.y - 6, at.x + 6, at.y + 6].map((v) => Math.round(v * 1000) / 1000));
    expect(r.pads.map((q) => q.pad)).toEqual(['R1.2', 'R1.1']);
    expect(r.pads[0]).toMatchObject({ net: 'A', at: [at.x, at.y], on: 'F.Cu', still_open: true });
    expect(r.pads[1]).toMatchObject({ net: 'IN' });
    expect(r.pads[1].still_open).toBeUndefined();
    expect(r.tracks).toEqual([{ id: 'wall', net: 'C', layer: 'F.Cu', width: 0.25, from: [15, 8], to: [15, 12] }]);
    expect(r.open_connections.join('\n')).toMatch(/^A: R1\.2 at \(10\.\d+, 10\) to R2\.1 at \(19\.\d+, 10\)/m);
    expect(r.rules.clearance).toBe(doc.get().board.rules.clearance);
    expect(r.pours).toEqual([{ id: doc.get().board.zones[0].id, net: 'GND', layer: 'B.Cu', covers: 'the whole board', has_copper: true, copper_at_centre: true }]);
  });

  it('centres on a part, or on a point, and says so when it knows neither', async () => {
    const part = await call<{ centre: number[]; pads: { pad: string; hole?: number; on: string }[] }>('look_at_board', { at: 'J1', radius: 3 });
    expect(part.centre).toEqual([32, 9]);
    expect(part.pads.map((q) => q.pad).sort()).toEqual(['J1.1', 'J1.2']);
    expect(part.pads[0]).toMatchObject({ on: 'all layers' });
    expect(part.pads[0].hole).toBeGreaterThan(0.5);
    const point = await call<{ centre: number[]; centred_on: string; pads: unknown[]; open_connections: string[] }>('look_at_board', { x: 5, y: 26, radius: 1 });
    // Nothing is there, and no connection that is open elsewhere on the board is listed for it.
    expect(point).toMatchObject({ centre: [5, 26], centred_on: 'the point given', pads: [], open_connections: [] });
    expect(await fails('look_at_board', { at: 'U9' })).toMatch(/no part U9/);
    expect(await fails('look_at_board', { at: 'R1.7' })).toMatch(/R1 has no pad "7"/);
    expect(await fails('look_at_board', {})).toMatch(/Give at/);
    expect(await fails('look_at_board', { at: 'R1', radius: 40 })).toMatch(/radius/);
    expect(await fails('look_at_board', { at: 'R1', layer: 'In1.Cu' })).toMatch(/2 copper layers/);
  });

  it('draws the layer in letters: a letter for each net, a small one for its pour, # off the board', async () => {
    const front = await call<{ picture: { layer: string; mm_per_character: number; top_left: number[]; rows: string[]; nets: Record<string, string> } }>('look_at_board', { x: 15, y: 10, radius: 2.8 });
    const p = front.picture;
    expect(p.layer).toBe('F.Cu');
    expect(p.top_left).toEqual([12.2, 7.2]);
    expect(p.rows.length).toBe(Math.round(5.6 / p.mm_per_character));
    expect(new Set(p.rows.map((r) => r.length))).toEqual(new Set([p.rows.length]));
    const charAt = (x: number, y: number): string => p.rows[Math.floor((y - p.top_left[1]) / p.mm_per_character)][Math.floor((x - p.top_left[0]) / p.mm_per_character)];
    const letter = charAt(15.01, 10.01);
    expect(p.nets[letter]).toBe('C');
    // The wall is 0.25 wide and runs from y = 8 to 12: copper there and nowhere beside it.
    expect(charAt(15.01, 8.5)).toBe(letter);
    expect(charAt(15.01, 7.5)).toBe('.');
    expect(charAt(15.6, 10.01)).toBe('.');
    expect(charAt(14.4, 10.01)).toBe('.');
    // On the back the pour is everywhere here, in the small letter of its net.
    const back = (await call<{ picture: typeof p }>('look_at_board', { x: 15, y: 10, radius: 2.8, layer: 'B.Cu' })).picture;
    const g = Object.entries(back.nets).find(([, net]) => net === 'GND')![0];
    expect(back.rows.every((r) => r === g.toLowerCase().repeat(r.length))).toBe(true);
    // At the corner of the board: off it and within the edge clearance there is no room for copper.
    const corner = (await call<{ picture: typeof p }>('look_at_board', { x: 0, y: 0, radius: 2 })).picture;
    expect(corner.rows[0]).toMatch(/^#+$/);
    const edge = doc.get().board.rules.edgeClearance;
    const col = Math.floor((edge + 0.5 - corner.top_left[0]) / corner.mm_per_character);
    expect(corner.rows[corner.rows.length - 1][col]).toBe('.');
    expect(corner.rows[corner.rows.length - 1][Math.floor((edge / 2 - corner.top_left[0]) / corner.mm_per_character)]).toBe('#');
    // A pad that hangs on no net is copper all the same.
    const loose = (await call<{ picture: typeof p }>('look_at_board', { at: 'R4.2', radius: 1 })).picture;
    expect(loose.rows.join('')).toContain('*');
    expect((await call<{ picture?: unknown }>('look_at_board', { at: 'R4.2', picture: false })).picture).toBeUndefined();
    // And the picture without the lists: where it is centred, the picture, and what is open there.
    const bare = await call<Record<string, unknown>>('look_at_board', { at: 'R4.2', radius: 1, lists: false });
    expect(Object.keys(bare).sort()).toEqual(['centre', 'centred_on', 'open_connections', 'picture', 'window']);
    expect(bare.picture).toEqual(loose);
    // Centred on a pad on the back, it is the back that is drawn.
    expect((await call<{ picture: typeof p }>('look_at_board', { at: 'R3.1', radius: 1 })).picture.layer).toBe('B.Cu');
  });
});

describe('a look at a crowded region', () => {
  interface Look { pads: { pad: string; net: string }[]; tracks: { id: string; net: string }[]; vias: { id: string; net: string }[]; listed_nets?: string[]; note?: string; picture: { mm_per_character: number; top_left: number[]; rows: string[]; nets: Record<string, string>; ruler: { every_characters: number; x_of_columns: number[]; y_of_rows: number[] } } }

  it('lists the copper of the nets asked for only, and draws everything all the same', async () => {
    await call('place_via', { x: 12, y: 12, net: 'A' });
    const all = await call<Look>('look_at_board', { x: 15, y: 10, radius: 6 });
    expect(new Set(all.pads.map((q) => q.net)).size).toBeGreaterThan(2);
    expect(all.tracks.map((q) => q.id)).toEqual(['wall']);
    expect(all.listed_nets).toBeUndefined();
    const some = await call<Look>('look_at_board', { x: 15, y: 10, radius: 6, nets: ['A'] });
    expect(some.listed_nets).toEqual(['A']);
    expect(some.pads.map((q) => q.pad).sort()).toEqual(['R1.2', 'R2.1']);
    expect(some.tracks).toEqual([]);
    expect(some.vias.map((q) => q.net)).toEqual(['A']);
    expect(some.picture.rows).toEqual(all.picture.rows);
    expect(Object.values(some.picture.nets)).toContain('C');
    const two = await call<Look>('look_at_board', { x: 15, y: 10, radius: 6, nets: ['A', 'C'] });
    expect(two.tracks.map((q) => q.id)).toEqual(['wall']);
    expect(await fails('look_at_board', { x: 15, y: 10, nets: ['NOPE'] })).toMatch(/No pad on the board is on net "NOPE"/);
  });

  it('says where every tenth character of the picture is', async () => {
    const r = await call<Look>('look_at_board', { x: 15, y: 10, radius: 2.8 });
    const p = r.picture, n = p.rows.length;
    expect(p.ruler.every_characters).toBe(10);
    expect(p.ruler.x_of_columns).toHaveLength(Math.ceil(n / 10));
    expect(p.ruler.y_of_rows).toHaveLength(Math.ceil(n / 10));
    // The middle of the first character, and of every tenth after it.
    p.ruler.x_of_columns.forEach((x, k) => expect(x).toBeCloseTo(p.top_left[0] + (k * 10 + 0.5) * p.mm_per_character, 6));
    p.ruler.y_of_rows.forEach((y, k) => expect(y).toBeCloseTo(p.top_left[1] + (k * 10 + 0.5) * p.mm_per_character, 6));
    // The wall of C stands at x = 15: the column the ruler puts nearest to it is where its letter is.
    const letter = Object.entries(p.nets).find(([, net]) => net === 'C')![0];
    const col = Math.round((15 - p.ruler.x_of_columns[0]) / p.mm_per_character);
    expect(p.rows[Math.round((10 - p.ruler.y_of_rows[0]) / p.mm_per_character)][col]).toBe(letter);
  });

  it('says so when more is there than it lists, and how to get at the rest', async () => {
    doc.update((d) => { for (let i = 0; i < 85; i++) d.board.tracks.push({ id: `m${i}`, net: 'C', layer: 'F.Cu', width: 0.2, x1: 14, y1: 8 + i * 0.01, x2: 16, y2: 8 + i * 0.01 }); });
    const all = await call<Look>('look_at_board', { x: 15, y: 10, radius: 6 });
    expect(all.tracks).toHaveLength(80);
    expect(all.note).toBe('Only the 80 nearest of each kind are listed: look at a smaller region for the rest, or give nets to list those of some nets only.');
    const some = await call<Look>('look_at_board', { x: 15, y: 10, radius: 6, nets: ['A'] });
    expect(some.note).toBeUndefined();
    expect((await call<Look>('look_at_board', { x: 15, y: 10, radius: 6, nets: ['C'] })).note).toBe('Only the 80 nearest of each kind are listed: look at a smaller region for the rest.');
  });
});

describe('an end of an open connection that is boxed in', () => {
  /** A track of C round R1.2 on the front, clear of it by more than the rule, and a wide one of C on the back under it. */
  const box = (lid = true): void => doc.update((d) => {
    const ring = [[9.975, 9.075, 11.675, 9.075], [11.675, 9.075, 11.675, 10.925], [11.675, 10.925, 9.975, 10.925], [9.975, 10.925, 9.975, 9.075]];
    ring.forEach(([x1, y1, x2, y2], i) => d.board.tracks.push({ id: `ring${i}`, net: 'C', layer: 'F.Cu', width: 0.25, x1, y1, x2, y2 }));
    if (lid) d.board.tracks.push({ id: 'lid', net: 'C', layer: 'B.Cu', width: 3, x1: 8, y1: 10, x2: 14, y2: 10 });
  });
  interface Look { open_connections: string[]; boxed_in?: string[] }
  interface Routed { tracks_added: number; open_connections: number; still_unrouted: string[]; boxed_in?: string[]; boxed_in_means?: string; vias_on_solder_pads?: string[]; vias_on_solder_pads_means?: string }

  it('is said by the look at the board, with what shuts it in on which layer', async () => {
    // Open, and free to go where it likes: nothing is said of it.
    expect((await call<Look>('look_at_board', { at: 'R1.2' })).boxed_in).toBeUndefined();
    box();
    expect(errors()).toEqual([]);
    const r = await call<Look>('look_at_board', { at: 'R1.2' });
    expect(r.open_connections.some((q) => q.startsWith('A: R1.2 at'))).toBe(true);
    expect(r.boxed_in).toHaveLength(1);
    expect(r.boxed_in![0]).toMatch(/^R1\.2 is boxed in: a 0\.\d+ mm track gets no further than 0\.\d\d mm from it on F\.Cu\. No via fits anywhere it gets to: a track of C on B\.Cu \(lid\) is too near for one\. In its way: a track of C on F\.Cu \(ring\d\)/);
    // Looked at from the other end of the connection, where nothing is shut in, it is said all the same: it is why the connection is open.
    expect((await call<Look>('look_at_board', { at: 'R2.1', radius: 1 })).boxed_in).toEqual(r.boxed_in);
    // A region that no open connection ends in says nothing.
    expect((await call<Look>('look_at_board', { x: 5, y: 26, radius: 1 })).boxed_in).toBeUndefined();
  });

  it('is said by the router for what it leaves open, and is what another seed cannot mend', async () => {
    box();
    const r = await call<Routed>('autoroute', { nets: ['A'] });
    expect(r.still_unrouted.some((q) => q.includes('R1.2'))).toBe(true);
    expect(r.boxed_in).toHaveLength(1);
    expect(r.boxed_in![0]).toMatch(/^R1\.2 is boxed in: /);
    expect(r.boxed_in_means).toMatch(/whatever seed is tried/);
    expect((await call<Look>('look_at_board', { at: 'R1.2' })).boxed_in).toEqual(r.boxed_in);
    // Routed afresh with another seed it comes out no better and is not kept: the answer still says what that
    // routing left open and which of those ends were shut in, so that nobody tries a third seed for it.
    const retry = await call<{ kept: string; the_new_routing_left_open: number; it_left_open: string[]; of_those_boxed_in?: string[]; hint: string }>('autoroute', { nets: ['A'], again: true, seed: 2 });
    expect(retry.kept).toBe('the board as it was');
    // (The figure counts the whole board; the list is of the nets that were routed.)
    expect(retry.it_left_open.length).toBeGreaterThan(0);
    expect(retry.it_left_open.length).toBeLessThanOrEqual(retry.the_new_routing_left_open);
    expect(retry.it_left_open.every((q) => q.startsWith('A: '))).toBe(true);
    expect(retry.it_left_open.some((q) => q.includes('R1.2'))).toBe(true);
    expect(retry.of_those_boxed_in).toEqual(['R1.2']);
    expect(retry.hint).toMatch(/does not help an end that is open in every try/);
    // With the back free a via fits, on the pad and nowhere else: the router takes it, and says that it did.
    await call('remove_copper', { ids: ['lid'] });
    expect((await call<Look>('look_at_board', { at: 'R1.2' })).boxed_in).toBeUndefined();
    const again = await call<Routed>('autoroute', { nets: ['A'] });
    expect(again.boxed_in).toBeUndefined();
    expect(openOf('A')).toBe(0);
    expect(again.vias_on_solder_pads).toEqual(['R1.2']);
    expect(again.vias_on_solder_pads_means).toMatch(/check_board warns of each/);
    expect(runDrc(doc.get()).filter((v) => v.code === 'via-in-pad').map((v) => v.message)).toEqual(['Via in pad R1.2: solder can run down the hole and leave a weak joint. Move it until its hole is clear of the pad (its ring may still touch), or have the via filled']);
    // A routing that puts no via on a pad says nothing of it.
    doc.update((d) => { d.board.tracks = d.board.tracks.filter((t) => t.net !== 'C' && t.net !== 'A'); d.board.vias = []; });
    const plain = await call<Routed>('autoroute', { nets: ['A'] });
    expect(plain.open_connections).toBeLessThan(again.open_connections + 3);
    expect(plain.vias_on_solder_pads).toBeUndefined();
  });
});

describe('a track drawn by hand', () => {
  it('goes from pad to pad along the points given and closes the connection', async () => {
    const r = await call<{ net: string; layer: string; width: number; pieces: string[]; length_mm: number; starts_on: string; ends_on: string; open_connections_of_net: { before: number; now: number }; warnings?: string[] }>(
      'route_track', { from: 'R1.2', to: 'R2.1', points: [12, 10, 15, 13, 18, 10] });
    expect(r).toMatchObject({ net: 'A', layer: 'F.Cu', width: doc.get().board.rules.trackWidth, starts_on: 'pad R1.2', ends_on: 'pad R2.1' });
    expect(r.open_connections_of_net.before - r.open_connections_of_net.now).toBe(1);
    expect(r.warnings).toBeUndefined();
    const laid = doc.get().board.tracks.filter((t) => r.pieces.includes(t.id));
    expect(laid.length).toBe(4);
    expect(laid.map((t) => [t.x1, t.y1, t.x2, t.y2])).toEqual([[pad('R1.2').x, 10, 12, 10], [12, 10, 15, 13], [15, 13, 18, 10], [18, 10, pad('R2.1').x, 10]]);
    expect(r.length_mm).toBeCloseTo(laid.reduce((s, t) => s + Math.hypot(t.x2 - t.x1, t.y2 - t.y1), 0), 2);
    expect(errors()).toEqual([]);
  });

  it('is not placed across another net, and says what is in the way and where', async () => {
    const said = await fails('route_track', { from: 'R1.2', to: 'R2.1' });
    expect(said).toMatch(/nothing was changed/);
    expect(said).toMatch(/would touch a track on F\.Cu of C, which is nearest at \(15, 10\)/);
    // Nearer than the rule allows is refused as well, with the figure.
    const near = await fails('route_track', { net: 'A', layer: 'F.Cu', points: [14.6, 6, 14.6, 14] });
    expect(near).toMatch(/would be 0\.1[45] mm from a track on F\.Cu of C, and the rule is 0\.2 mm/);
    // On the other side of the board the wall is not in the way.
    // It ends amid the ground pour there, which is not its net: on nothing.
    const back = await call<{ ends_on: string }>('route_track', { net: 'A', layer: 'B.Cu', points: [14.6, 6, 14.6, 14] });
    expect(back.ends_on).toMatch(/nothing: this end is loose/);
  });

  it('is not placed where another rule is broken: the board edge, the least width', async () => {
    expect(await fails('route_track', { net: 'A', layer: 'F.Cu', points: [5, 3, 5, 0.1] })).toMatch(/from the board edge/);
    expect(await fails('route_track', { net: 'A', layer: 'F.Cu', points: [5, 3, 5, 6], width: 0.05 })).toMatch(/width must be between/);
    expect(await fails('route_track', { net: 'A', layer: 'F.Cu', points: [5, 3, 5, 6], width: 11 })).toMatch(/width must be between/);
  });

  it('takes a width of its own for one track, and otherwise the width of its net', async () => {
    await call('set_net_width', { nets: ['A'], width: 0.8 });
    const wide = await call<{ width: number; pieces: string[] }>('route_track', { net: 'A', layer: 'F.Cu', points: [4, 20, 8, 20] });
    expect(wide.width).toBe(0.8);
    const thin = await call<{ width: number; pieces: string[] }>('route_track', { net: 'A', layer: 'F.Cu', points: [4, 24, 8, 24], width: 0.2 });
    expect(thin.width).toBe(0.2);
    expect(doc.get().board.tracks.find((t) => t.id === thin.pieces[0])!.width).toBe(0.2);
  });

  it('says so when an end rests on nothing, and what it rests on otherwise', async () => {
    const loose = await call<{ starts_on: string; ends_on: string; warnings: string[] }>('route_track', { from: 'R1.2', points: [12, 10, 12, 14] });
    expect(loose.starts_on).toBe('pad R1.2');
    expect(loose.ends_on).toMatch(/nothing: this end is loose/);
    // With where on the board it is said of: of several pieces laid in one go, which one is meant.
    expect(loose.warnings.join('\n')).toMatch(/ends without reaching anything \(near 12, 14\)/);
    // Going on from that end: now it starts on a track.
    const on = await call<{ starts_on: string; ends_on: string }>('route_track', { net: 'A', layer: 'F.Cu', points: [12, 14, 12, 16], via_at_end: true });
    expect(on.starts_on).toBe('a track');
    expect(on.ends_on).toMatch(/its new via/);
    // And on the back a ground track that ends in the pour rests on the pour.
    const gnd = await call<{ starts_on: string; ends_on: string }>('route_track', { from: 'R3.2', points: [6, 22] });
    expect(gnd).toMatchObject({ starts_on: 'pad R3.2', ends_on: 'the GND pour', layer: 'B.Cu' });
  });

  it('changes layer through a via at its end, and joins a pad on the back that way', async () => {
    const up = await call<{ via: string; pieces: string[] }>('route_track', { from: 'R1.2', points: [12, 10, 12, 20], via_at_end: true });
    const via = doc.get().board.vias.find((v) => v.id === up.via)!;
    expect(via).toMatchObject({ net: 'A', x: 12, y: 20, dia: doc.get().board.rules.viaDia, drill: doc.get().board.rules.viaDrill });
    const before = openOf('A');
    const down = await call<{ layer: string; starts_on: string; ends_on: string; open_connections_of_net: { before: number; now: number } }>('route_track', { to: 'R3.1', points: [12, 20] });
    expect(down).toMatchObject({ layer: 'B.Cu', starts_on: 'a via', ends_on: 'pad R3.1', open_connections_of_net: { before, now: before - 1 } });
    expect(errors()).toEqual([]);
  });

  it('refuses what cannot be: two nets, a pad on another layer, a pad on no net, a net nobody has', async () => {
    expect(await fails('route_track', { from: 'R1.2', to: 'R2.2' })).toMatch(/R1\.2 is on A and R2\.2 on B.*short/);
    expect(await fails('route_track', { from: 'R1.2', net: 'B', points: [12, 10] })).toMatch(/R1\.2 is on A, not on B/);
    expect(await fails('route_track', { from: 'R1.2', layer: 'B.Cu', points: [12, 10] })).toMatch(/R1\.2 is on F\.Cu only.*via_at_end/);
    expect(await fails('route_track', { from: 'R4.2', points: [33, 22] })).toMatch(/R4\.2 is not connected to anything in the schematic/);
    expect(await fails('route_track', { net: 'NOPE', layer: 'F.Cu', points: [1, 1, 2, 2] })).toMatch(/No pad on the board is on net "NOPE"/);
    expect(await fails('route_track', { net: 'A', points: [5, 5, 6, 6] })).toMatch(/Give the layer/);
    expect(await fails('route_track', { points: [5, 5, 6, 6], layer: 'F.Cu' })).toMatch(/Give from or to/);
    expect(await fails('route_track', { net: 'A', layer: 'F.Cu', points: [5, 5, 6] })).toMatch(/even count/);
    expect(await fails('route_track', { net: 'A', layer: 'F.Cu', points: [5, 5, 5, 5] })).toMatch(/at least two different points/);
  });

  it('is not placed when the via at its end has no room on another layer', async () => {
    // The front is empty beside R3, which is on the back: the track fits, its via does not.
    const r3 = pad('R3.2');
    const said = await fails('route_track', { from: 'R1.2', points: [12, 10, r3.x, r3.y - 0.75], via_at_end: true });
    expect(said).toMatch(/the via at the end \(9\.175, 21\.25\) would (touch|be 0\.\d+ mm from) pad R3\.2 of GND.*on B\.Cu.*room for a via on every layer/);
    await call('route_track', { from: 'R1.2', points: [12, 10, r3.x, r3.y - 0.75] });
  });

  it('with a through-hole pad needs to be told the layer, and takes either', async () => {
    expect(await fails('route_track', { from: 'J1.1', points: [28, 9] })).toMatch(/Give the layer/);
    await call('route_track', { from: 'J1.1', points: [28, 9], layer: 'B.Cu' });
    await call('route_track', { from: 'J1.1', points: [28, 7], layer: 'F.Cu' });
  });
});

describe('a via put down by hand', () => {
  it('takes the net of the copper it lands on, and a size of its own', async () => {
    await call('route_track', { from: 'R1.2', points: [12, 10, 12, 20] });
    const r = await call<{ via: string; net: string; size: string; joins: Record<string, string> }>('place_via', { x: 12, y: 20, diameter: 0.9, drill: 0.5 });
    expect(r).toMatchObject({ net: 'A', size: '0.9/0.5', joins: { 'F.Cu': 'a track' } });
    expect(doc.get().board.vias.find((v) => v.id === r.via)).toMatchObject({ net: 'A', dia: 0.9, drill: 0.5 });
    // A ground via from a ground pad's track drops into the pour.
    await call('route_track', { from: 'J1.2', layer: 'F.Cu', points: [35, 11.54] });
    const gnd = await call<{ joins: Record<string, string>; open_connections_of_net: { before: number; now: number } }>('place_via', { x: 35, y: 11.54 });
    expect(gnd.joins).toEqual({ 'F.Cu': 'a track', 'B.Cu': 'the GND pour' });
  });

  it('is not placed too near another net on any layer, nor too near another hole, nor with too thin a ring', async () => {
    expect(await fails('place_via', { x: 5, y: 5 })).toMatch(/No copper lies at that point: give the net/);
    // R3 is on the back: a via of another net beside its pad is refused although the front is empty there.
    const r3 = pad('R3.2');
    expect(await fails('place_via', { x: r3.x, y: r3.y - 0.8, net: 'B' })).toMatch(/would (touch|be 0\.\d+ mm from) pad R3\.2 of GND.*on B\.Cu/);
    await call('place_via', { x: 25, y: 20, net: 'A' });
    expect(await fails('place_via', { x: 25.45, y: 20, net: 'A' })).toMatch(/apart, below the .* a drill needs|run into each other/);
    expect(await fails('place_via', { x: 5, y: 5, net: 'A', diameter: 0.4, drill: 0.3 })).toMatch(/needs a diameter of at least/);
    expect(await fails('place_via', { x: 5, y: 5, net: 'A', drill: 0.05 })).toMatch(/drill must be between/);
    expect(await fails('place_via', { x: 0.2, y: 5, net: 'A' })).toMatch(/board edge/);
    const lone = await call<{ joins: unknown; warnings: string[] }>('place_via', { x: 5, y: 5, net: 'A' });
    expect(lone.joins).toMatch(/nothing yet/);
    // Where copper of two nets lies above each other (a track on the front over a pad on the back) it does not guess.
    await call('route_track', { net: 'A', layer: 'F.Cu', points: [r3.x - 1.5, r3.y, r3.x + 1.5, r3.y] });
    expect(await fails('place_via', { x: r3.x, y: r3.y })).toMatch(/Copper of (A and GND|GND and A) lies at that point: give the net/);
    expect(lone.warnings.join('\n')).toMatch(/connected to nothing \(near 5, 5\)/);
  });
});

describe('taking copper away again', () => {
  it('by id, or everything of a net in a box', async () => {
    const a = await call<{ pieces: string[]; via: string }>('route_track', { from: 'R1.2', points: [12, 10, 12, 20], via_at_end: true });
    const b = await call<{ pieces: string[] }>('route_track', { net: 'A', layer: 'F.Cu', points: [4, 26, 8, 26] });
    const one = await call<{ tracks_removed: number; vias_removed: number; of: string[] }>('remove_copper', { ids: [a.pieces[1], a.via] });
    expect(one).toMatchObject({ tracks_removed: 1, vias_removed: 1, of: ['A'] });
    expect(doc.get().board.tracks.some((t) => t.id === a.pieces[0])).toBe(true);
    expect(doc.get().board.tracks.some((t) => t.id === a.pieces[1])).toBe(false);
    // The box takes what reaches into it and leaves the rest of the net, and other nets, alone.
    const boxed = await call<{ tracks_removed: number }>('remove_copper', { net: 'A', x1: 3, y1: 25, x2: 5, y2: 27 });
    expect(boxed.tracks_removed).toBe(1);
    expect(doc.get().board.tracks.some((t) => t.id === b.pieces[0])).toBe(false);
    expect(doc.get().board.tracks.map((t) => t.id).sort()).toEqual([a.pieces[0], 'wall'].sort());
    expect(await fails('remove_copper', { net: 'A', x1: 3, y1: 25, x2: 5, y2: 27 })).toMatch(/No track or via of A reaches into that box/);
    expect(await fails('remove_copper', { ids: ['nope', 'wall'] })).toMatch(/no track or via "nope"/);
    expect(await fails('remove_copper', {})).toMatch(/Give ids/);
    expect(await fails('remove_copper', { ids: ['wall'], net: 'C' })).toMatch(/not both/);
    expect(await fails('remove_copper', { net: 'C', x1: 3, y1: 2 })).toMatch(/The box needs all of/);
    expect((await call<{ tracks_removed: number }>('remove_copper', { net: 'C' })).tracks_removed).toBe(1);
  });
});

describe('undo', () => {
  it('takes back what the last call changed, or the last few, newest first', async () => {
    const start = doc.get();
    await call('route_track', { net: 'A', layer: 'F.Cu', points: [4, 20, 8, 20] });
    const one = doc.get();
    await call('place_via', { x: 8, y: 20, net: 'A' });
    await call('look_at_board', { at: 'R1' });
    const r = await call<{ taken_back: string[]; could_take_back_more: number; board_now: { tracks: number; vias: number } }>('undo');
    expect(r).toMatchObject({ taken_back: ['place_via'], could_take_back_more: 3, board_now: { tracks: 2, vias: 0 } });
    expect(doc.get()).toBe(one);
    await call('place_via', { x: 8, y: 20, net: 'A' });
    const two = await call<{ taken_back: string[]; note?: string }>('undo', { steps: 2 });
    expect(two.taken_back).toEqual(['place_via', 'route_track']);
    expect(two.note).toBeUndefined();
    expect(doc.get()).toBe(start);
    // Asking for more than there is takes what there is, and says so.
    const rest = await call<{ taken_back: string[]; note: string; could_take_back_more: number }>('undo', { steps: 9 });
    expect(rest.taken_back).toEqual(['add_copper_pour', 'set_board_outline']);
    expect(rest.note).toMatch(/Only 2 of 9/);
    expect(rest.could_take_back_more).toBe(0);
    expect(await fails('undo')).toMatch(/nothing of yours on top to take back/);
    expect(await fails('undo', { steps: 0 })).toMatch(/steps must be/);
  });

  it('leaves alone what the person has changed since', async () => {
    await call('route_track', { net: 'A', layer: 'F.Cu', points: [4, 20, 8, 20] });
    doc.commit();
    doc.update((d) => {
      d.board.components[0].x += 1;
    });
    expect(await fails('undo')).toMatch(/the person has edited or undone something/);
    // The same when the person pressed Undo in the app: what the call left is no longer there.
    doc.undo();
    await call('place_via', { x: 8, y: 20, net: 'A' });
    doc.commit();
    doc.undo();
    expect(await fails('undo')).toMatch(/nothing of yours on top/);
  });

  it('takes the arranging that followed a change back with it', async () => {
    const before = doc.get();
    await call('add_component', { device: 'R', value: '1k' });
    await call('get_design');
    await arrangeLoose(ctx);
    expect(doc.get()).not.toBe(before);
    const r = await call<{ taken_back: string[] }>('undo');
    expect(r.taken_back).toEqual(['add_component']);
    expect(doc.get()).toBe(before);
  });

  it('names a change after the tool that made it, not after the arranging that went before', async () => {
    await call('add_component', { device: 'R', value: '1k' });
    // The person does something in between, so the arranging that update_board begins with stands by itself at first.
    doc.commit();
    doc.update((d) => {
      d.name = 'renamed';
    });
    await call('update_board');
    expect((await call<{ taken_back: string[] }>('undo')).taken_back).toEqual(['update_board']);
  });

  it('forgets what was done in another project', async () => {
    await call('route_track', { net: 'A', layer: 'F.Cu', points: [4, 20, 8, 20] });
    doc.load(newProject('other'));
    ctx = newToolContext();
    expect(await fails('undo')).toMatch(/nothing of yours/);
  });
});

describe('a board state kept to come back to', () => {
  it('is put back whole, under its name or the last one saved', async () => {
    await call('route_track', { from: 'R1.2', to: 'R2.1', points: [12, 10, 15, 13, 18, 10] });
    const good = doc.get().board;
    const saved = await call<{ saved: string; tracks: number; open_connections: number; states_kept: string[] }>('save_board', { name: 'good' });
    expect(saved).toMatchObject({ saved: 'good', tracks: 5, states_kept: ['good'] });
    await call('clear_routing');
    await call('place_part', { ref: 'R1', x: 6, y: 6 });
    const numbered = await call<{ saved: string; states_kept: string[] }>('save_board');
    expect(numbered.saved).toMatch(/^state \d+$/);
    expect(numbered.states_kept).toEqual(['good', numbered.saved]);
    const r = await call<{ restored: string; board_was: { tracks: number }; board_now: { tracks: number; open_connections: number }; note?: string }>('restore_board', { name: 'good' });
    expect(r).toMatchObject({ restored: 'good', board_was: { tracks: 0 }, board_now: { tracks: 5, open_connections: saved.open_connections } });
    expect(r.note).toBeUndefined();
    expect(doc.get().board).toBe(good);
    // Without a name: the one saved last, which is the cleared board.
    expect((await call<{ restored: string; board_now: { tracks: number } }>('restore_board')).board_now.tracks).toBe(0);
    // A restore is a change like any other and can be taken back.
    await call('undo');
    expect(doc.get().board).toBe(good);
    expect(await fails('restore_board', { name: 'nope' })).toMatch(/no saved state "nope". Saved: "good", "state \d+"/);
  });

  it('says which state went to make room when more are saved than are kept', async () => {
    interface Saved { saved: string; states_kept: string[]; let_go?: string[]; let_go_means?: string }
    for (let i = 1; i <= 12; i++) {
      const r = await call<Saved>('save_board', { name: `n${i}` });
      expect(r.let_go, `n${i}`).toBeUndefined();
    }
    const more = await call<Saved>('save_board', { name: 'n13' });
    expect(more.states_kept).toHaveLength(12);
    expect(more.let_go).toEqual(['n1']);
    expect(more.let_go_means).toBe('Only the last 12 states are kept: the oldest went to make room and cannot be restored.');
    expect(await fails('restore_board', { name: 'n1' })).toMatch(/no saved state "n1"/);
    // Saving again under a name that is kept lets nothing go.
    expect((await call<Saved>('save_board', { name: 'n13' })).let_go).toBeUndefined();
  });

  it('belongs to its project, and a name used twice keeps the later state', async () => {
    await call('save_board', { name: 'a' });
    await call('route_track', { net: 'A', layer: 'F.Cu', points: [4, 20, 8, 20] });
    const again = await call<{ states_kept: string[]; tracks: number }>('save_board', { name: 'a' });
    expect(again).toMatchObject({ states_kept: ['a'], tracks: 2 });
    doc.load(newProject('other'));
    ctx = newToolContext();
    expect(await fails('restore_board')).toMatch(/No board state is kept for this project/);
    expect((await call<{ states_kept: string[] }>('save_board', { name: 'b' })).states_kept).toEqual(['b']);
  });

  it('says so when the schematic has moved on since', async () => {
    await call('add_component', { device: 'R', value: '1k' });
    await call('add_component', { device: 'R', value: '2k' });
    await call('connect', { net: 'N', pins: ['R1.1', 'R2.1'] });
    await call('update_board');
    await call('save_board', { name: 'two parts' });
    expect((await call<{ note?: string }>('restore_board')).note).toBeUndefined();
    const more = await call<{ ref: string }>('add_component', { device: 'R', value: '3k' });
    await call('connect', { net: 'N', pins: [`${more.ref}.1`] });
    await call('update_board');
    const r = await call<{ note?: string }>('restore_board', { name: 'two parts' });
    expect(r.note).toMatch(/run update_board/);
  });
});

describe('the tools themselves', () => {
  it('are all offered, described for the transcript, and refuse what their schema does not allow', async () => {
    for (const t of ROUTE_TOOLS) {
      expect(TOOLS.some((k) => k.name === t.name), t.name).toBe(true);
      expect(describeCall(t.name, {}), t.name).not.toBe(t.name);
    }
    expect(describeCall('route_track', { from: 'U1.2', to: 'R3.1' })).toBe('Drawing a track from U1.2 to R3.1');
    expect(describeCall('route_track', { net: 'GND' })).toBe('Drawing a track of GND');
    expect(describeCall('remove_copper', { ids: ['a', 'b'] })).toBe('Removing 2 pieces of copper');
    expect(describeCall('look_at_board', { at: 'U3.4' })).toBe('Looking at the board round U3.4');
    const out = await executeTool('place_via', { x: 1 }, ctx);
    expect(out.isError).toBe(true);
    expect(out.content).toMatch(/Invalid input/);
  });
});
