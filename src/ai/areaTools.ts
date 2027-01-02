// The assistant's tool for copper areas: a piece of pour of any shape, on one layer, for one
// net. A person draws a pour corner by corner; a tool says what the copper is to take in (pads
// with a margin round them, a line with a width, a box, or the corners), and is told what came
// of it: how much copper, what it joins and what it does not reach, how wide it is at its
// narrowest, and what it still waits for. That answer is the point: a pour "keeps clear of
// other nets by itself", so what is left of an outline is never what was drawn.
import type Anthropic from '@anthropic-ai/sdk';
import type { CopperLayer, Project, Zone } from '../core/types';
import { analyzeConnectivity, copperItems, type CopperItem } from '../core/board';
import { isGroundNetName } from '../core/build';
import { outlineAlong, outlineAround } from '../core/areaShapes';
import { widthOn } from '../core/ampacity';
import { netCopper, throughPour, withPourWidths } from '../core/flow';
import { amount, belowStated, LEEWAY, thinTracks } from '../core/heat';
import { bboxOverlap, outlineBBox, pointInPoly, polyArea, polyBBox, selfCrossing } from '../core/geom';
import { primGap, primOutline } from '../core/shapes';
import { narrowestBetween, pointInFill, unfedFills, zoneFills, type ZoneFill } from '../core/zones';
import { doc } from '../core/store';
import { uid } from '../core/ids';
import { edit, type Handler, type Input, num, obj, str, ToolError } from './toolkit';
import { knownNet, layerOf, padsNamed } from './routeTools';

const LAYER = { type: 'string', enum: ['F.Cu', 'B.Cu', 'In1.Cu', 'In2.Cu'] };
/** How far an outline stands off the pads it goes round unless told, mm. */
const MARGIN = 0.5;
/** The most corners an outline may have. */
const CORNERS = 400;
/** Names in a list of the answer, at most. */
const MOST = 20;
/** Shapes and corners beyond which the narrowest place of a piece is not looked for: a plane over a whole board is not what this is for. */
const NARROW_SHAPES = 60, NARROW_CORNERS = 6000;

export const AREA_TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: 'add_copper_area',
    description: 'Put a piece of copper of any shape on one layer for one net: where a heavy current has no room for a track that is wide enough, to join pads that lie close together, or to take the heat off a part. Say the shape one way: around (the pads it is to take in, with a margin round them), along (a line of points with a width: a wide track that takes what room there is), box, or points (the corners of any outline). Like a pour over the whole board it keeps clear of other nets by itself and joins every pad, track and via of its net that it reaches; inside a larger pour of another net it keeps its place and that pour flows round it. The answer says what copper came of it, which pads and vias it joins (and which pads through a track that runs from them into it: the copper stops short of a pin between close neighbours) and how many pieces of track it lies over, which pads in it the copper does not reach and what is in the way, whether it came out in one piece, how wide it is at its narrowest between what it joins, what current the copper carries past that place as check_board reckons it (all ways round together; a short pinch carries far more than a long strip of its width), and what check_board makes of the copper of the whole net with the area in it (check_board_on_this_net): an area laid beside a thin track is judged together with the track. On a layer where nothing of its net is yet it has no copper until a via of its net lands in it: place_via at the pads that lie over it (several side by side for amps), or autoroute, which brings them down into it. remove_copper_pour with its id takes it away again.',
    input_schema: obj({
      net: str('Net the copper belongs to, e.g. "+5V"'),
      layer: { ...LAYER, description: 'Copper layer. Not needed with around when the pads named are surface-mount pads on one side' },
      around: { type: 'array', items: { type: 'string' }, description: 'Pads the area is to take in, e.g. ["Q1.2", "L1.1"]; a part alone, e.g. "J1", stands for all its pads on this net. The outline goes round all of them without a dent' },
      margin: num(`around: how far the outline stands off the pads, in mm. Default ${MARGIN}`),
      along: { type: 'array', items: { type: 'number' }, description: 'A line the area follows, as a flat list x1, y1, x2, y2, ... in mm. Needs width' },
      width: num('along: width of the strip in mm'),
      box: { type: 'array', items: { type: 'number' }, description: 'A rectangle [x1, y1, x2, y2] in mm' },
      points: { type: 'array', items: { type: 'number' }, description: 'Corners of any outline in order, as a flat list x1, y1, x2, y2, ... in mm' },
      relief: { type: 'string', enum: ['none', 'through-hole', 'all'], description: 'Which pads are joined by thin spokes instead of solid copper, so that they can be soldered. Default none: an area is there to carry current or heat. through-hole where pins in it are soldered by hand' },
      instead_of: str('Id of an area to take away in the same step, for trying another shape. The same shape in place of itself asks again what has come of it, after the board around it changed'),
    }, ['net']),
  },
];

const mm = (v: number): number => Math.round(v * 100) / 100;
const um = (v: number): number => Math.round(v * 1000) / 1000;
const strings = (v: unknown): string[] => (Array.isArray(v) ? (v as unknown[]).map((s) => String(s).trim()).filter(Boolean) : []);

/** A flat list of coordinates, or a complaint that says what was expected. */
function flat(v: unknown, what: string, points: number): number[] {
  // That it is a list of numbers the tool's schema has seen to.
  const list = v as number[];
  if (list.length < points * 2 || list.length % 2) throw new ToolError(`${what} has to be a flat list of numbers x1, y1, x2, y2, ... in mm, with ${points} points or more.`);
  return list;
}

const copperOf = (fill: ZoneFill): number => fill.reduce((a, [outer, ...holes]) => a + Math.abs(polyArea(outer)) - holes.reduce((h, ring) => h + Math.abs(polyArea(ring)), 0), 0);
const few = (list: string[]): string[] => (list.length > MOST ? [...list.slice(0, MOST), `and ${list.length - MOST} more`] : list);
const unique = (list: string[]): string[] => [...new Set(list)];

/**
 * What came of a copper area: its copper, what it joins, what it leaves out and why, how wide it
 * is at its narrowest between what it joins, and what it waits for where it has no copper yet.
 */
export function areaReport(p: Project, z: Zone): Record<string, unknown> {
  const { rules } = p.board;
  const fill = zoneFills(p).get(z.id) ?? [], dry = unfedFills(p).get(z.id) ?? [];
  const items = copperItems(p);
  const own = items.filter((it) => it.net === z.net && it.kind !== 'track');
  const here = (it: CopperItem): boolean => it.layers.includes(z.layer);
  // The tracks that run into its copper or through it, which can only be tracks of its net (it keeps clear of all
  // others): it joins those too. (An area laid over a thin track to give it more copper used to say that it joined nothing.)
  const tracks = items.filter((it) => it.kind === 'track' && here(it));
  const ends = (it: CopperItem): [number, number][] => [[it.x, it.y], [it.prim.pts[0], it.prim.pts[1]], [it.prim.pts[2], it.prim.pts[3]]];
  const name = (it: CopperItem): string => (it.kind === 'pad' ? it.label : `via at (${um(it.x)}, ${um(it.y)})`);
  const inOutline = (it: CopperItem): boolean => pointInPoly(it.x, it.y, z.pts);

  // Piece by piece, the largest first: the pads and vias of the net that sit in its copper.
  // And the pads such a track leads to from inside the copper, though their own middle is not in it: at a pin
  // of a fine-pitch chip the copper keeps clear of the neighbours and stops short of the pad, and the track
  // that runs from the pad into it is what joins the two. (That used to read as an area that joined nothing.)
  const pieces = fill
    .map((region, k) => {
      const held = own.filter((it) => here(it) && pointInFill(fill, it.x, it.y) === k);
      const inIt = tracks.filter((it) => ends(it).some(([x, y]) => pointInFill(fill, x, y) === k));
      const led = own.filter((it) => it.kind === 'pad' && here(it) && !held.includes(it) && inIt.some((t) => primGap(it.prim, t.prim) <= 0.005));
      return { region, k, mm2: copperOf([region]), held, tracks: inIt.length, led };
    })
    .sort((a, b) => b.mm2 - a.mm2);
  const padsOf = (held: CopperItem[]): string[] => unique(held.filter((it) => it.kind === 'pad').map(name));
  const joined = pieces.flatMap((q) => [...q.held, ...q.led]);

  // Pads of the net on this layer that the outline takes in and the copper does not get to, with the nearest thing in the way.
  const foreign = items.filter((it) => it.net !== z.net && here(it));
  const missed = unique(own.filter((it) => it.kind === 'pad' && here(it) && inOutline(it) && !joined.includes(it)).map((it) => {
    let near: CopperItem | null = null, gap = 1;
    for (const o of foreign) {
      const g = primGap(it.prim, o.prim);
      if (g < gap) [near, gap] = [o, g];
    }
    return near ? `${name(it)}: ${near.kind === 'pad' ? near.label : `a ${near.kind}`} of ${near.net || 'no net'} is ${mm(gap)} mm from it` : `${name(it)}: no copper may be there (the board's edge or a copper-free area)`;
  }));

  // Pads on another layer that lie over the copper, or over where it would be: each needs a via to get into it.
  const over = unique(own.filter((it) => it.kind === 'pad' && !here(it) && (pointInFill(fill, it.x, it.y) >= 0 || pointInFill(dry, it.x, it.y) >= 0)).map(name));

  // What of other nets lies in it on this layer, wholly or in part: the copper flows round each of them.
  const inside = new Map<string, number>();
  const reaches = (it: CopperItem): boolean => {
    const spots = primOutline(it.prim, 2);
    // A track may cross it with both its ends outside: looked at every quarter of a millimetre along it.
    if (it.prim.pts.length === 4) {
      const [x1, y1, x2, y2] = it.prim.pts, n = Math.ceil(Math.hypot(x2 - x1, y2 - y1) / 0.25);
      for (let i = 1; i < n; i++) spots.push(x1 + ((x2 - x1) * i) / n, y1 + ((y2 - y1) * i) / n);
    }
    for (let i = 0; i < spots.length; i += 2) if (pointInPoly(spots[i], spots[i + 1], z.pts)) return true;
    return false;
  };
  for (const it of foreign) if (reaches(it)) inside.set(it.net || '(no net)', (inside.get(it.net || '(no net)') ?? 0) + 1);

  // Pours of other nets on this layer that it meets: the smaller outline keeps its place.
  const size = Math.abs(polyArea(z.pts)), box = polyBBox(z.pts);
  const meets = p.board.zones.filter((o) => !o.keepout && o.layer === z.layer && o.net !== z.net && bboxOverlap(polyBBox(o.pts), box, 0));
  const yields = meets.filter((o) => Math.abs(polyArea(o.pts)) < size).map((o) => `the ${o.net} pour ${o.id}, which is smaller and keeps its place`);
  const wins = meets.filter((o) => Math.abs(polyArea(o.pts)) >= size).map((o) => o.net);

  // How wide the copper is at its narrowest between what one piece joins.
  const amps = rules.netCurrents?.[z.net] ?? 0;
  // To the twentieth of a millimetre, as the width of a track for that current is.
  const need = amps ? Math.ceil(widthOn(rules, z.layer, amps) * 20 - 1e-9) / 20 : 0;
  const most = need ? Math.max(1, need) * 1.5 : 3;
  let narrow: { width: number; cut: string[]; piece: number; off: CopperItem[]; rest: CopperItem[] } | null = null, measured = false;
  for (const q of pieces) {
    if (q.held.length < 2 || q.held.length > NARROW_SHAPES || q.region.reduce((n, ring) => n + ring.length / 2, 0) > NARROW_CORNERS) continue;
    measured = true;
    const got = narrowestBetween(q.region, q.held.map((it) => it.prim), most);
    if (!got.apart.length || (narrow && got.width >= narrow.width)) continue;
    const off = new Set(got.apart);
    narrow = { width: got.width, cut: unique(got.apart.map((i) => name(q.held[i]))), piece: q.k, off: q.held.filter((_, i) => off.has(i)), rest: q.held.filter((_, i) => !off.has(i)) };
  }
  const width = narrow ? Math.floor(narrow.width * 20 + 1e-9) / 20 : 0;
  // What the area carries past that place, as the board check reckons it: all ways round it together, and a
  // short pinch for more than a long strip of its width.
  let good = Infinity;
  if (narrow) {
    const copper = withPourWidths(p, netCopper(p, z.net, items), amps, [...narrow.off, ...narrow.rest]), places = (list: CopperItem[]): number[] => list.map((it) => copper.at.get(it)!);
    good = throughPour(copper, { zone: z.id, piece: narrow.piece }, places(narrow.off), places(narrow.rest));
  }

  const waiting = !fill.length && dry.length > 0;
  const open = analyzeConnectivity(p).ratsnest;
  // What the board check makes of the net's copper now, all of it: the area may be a way beside tracks, and what
  // it carries by itself is then not what decides. (Nothing comes of asking where no current is known.)
  const said = fill.length ? thinTracks(p, items, z.net) : [];
  const inIt = (q: { held: CopperItem[]; tracks: number; led: CopperItem[] }): Record<string, unknown> => ({
    joins: few(padsOf(q.held)),
    ...(q.led.length ? { joins_by_a_track: few(padsOf(q.led)) } : {}),
    ...(q.held.some((it) => it.kind === 'via') ? { vias_in_it: q.held.filter((it) => it.kind === 'via').length } : {}),
    ...(q.tracks ? { tracks_in_it: q.tracks } : {}),
  });
  return {
    copper_mm2: mm(copperOf(fill)),
    ...(pieces.length === 1 ? inIt(pieces[0]) : {}),
    ...(pieces.length > 1 ? {
      in_pieces: pieces.slice(0, 8).map((q) => ({ copper_mm2: mm(q.mm2), ...inIt(q) })),
      pieces_note: `The copper came out in ${pieces.length} pieces that do not touch each other: other nets' copper cuts through. Only what is in one piece is joined by it.`,
    } : {}),
    ...(missed.length ? { not_reached: few(missed) } : {}),
    ...(over.length ? { pads_over_it_on_another_layer: few(over) } : {}),
    ...(inside.size ? { flows_round: [...inside].slice(0, 12).map(([net, n]) => `${net}: ${n} ${n === 1 ? 'piece' : 'pieces'} of copper`) } : {}),
    ...(yields.length ? { gives_way_to: yields } : {}),
    ...(wins.length ? { keeps_its_place_in: unique(wins).map((net) => `the ${net} pour, which flows round it`) } : {}),
    ...(measured ? { narrowest_between_what_it_joins_mm: narrow ? width : `${mm(most)} or more` } : {}),
    ...(narrow ? { narrow_on_the_way_to: few(narrow.cut) } : {}),
    ...(need && measured ? {
      for_its_current: narrow && good * LEEWAY < amps
        ? said.some((v) => v.ids?.includes(z.id))
          ? `${amps} A asks for ${mm(need)} mm of copper on ${z.layer}. This narrows to about ${width} mm on the way to ${narrow.cut.slice(0, 3).join(', ')}, and the copper there is good for about ${amount(good)}: too little, and check_board warns of it. Widen the area there, or move what cuts into it (look_at_board shows it).`
          : said.length
            ? `${amps} A asks for ${mm(need)} mm of copper on ${z.layer}. This narrows to about ${width} mm on the way to ${narrow.cut.slice(0, 3).join(', ')}, and the copper there is good for about ${amount(good)}: too little where the net's current has to get through there. check_board warns about ${z.net} as it is, of a place that holds the current back more (check_board_on_this_net): once that is mended, this may be next.`
            : `${amps} A asks for ${mm(need)} mm of copper on ${z.layer}. This narrows to about ${width} mm on the way to ${narrow.cut.slice(0, 3).join(', ')}, and the copper there is good for about ${amount(good)} by itself: too little if the net's current had to get through there alone. check_board has nothing against it as the board stands: other copper carries the current beside it, or the current does not go that way.`
        : narrow && narrow.width < need
          ? `${amps} A asks for ${mm(need)} mm of copper on ${z.layer}. This narrows to about ${width} mm on the way to ${narrow.cut.slice(0, 3).join(', ')}, but the narrow place is short or has ways round it: the copper there is good for ${Number.isFinite(good) ? `about ${amount(good)}` : 'that current'}, as the board check reckons it.`
          : pieces.length === 1 ? `${amps} A asks for ${mm(need)} mm of copper on ${z.layer}: it is that wide everywhere between what it joins.` : `${amps} A asks for ${mm(need)} mm of copper on ${z.layer}: each piece is that wide between what it joins, but the pieces are not joined to each other.`,
    } : {}),
    ...(waiting ? {
      waits_for: over.length
        ? `No copper yet: nothing of ${z.net} is on ${z.layer} in it, and a pour that touches nothing of its net is left out. It becomes copper when a via of ${z.net} lands in it: place_via at the pads over it${amps > 1 ? ' (several side by side: one via does not carry amps)' : ''}, or autoroute, which brings them down into it.`
        : missed.length
          ? `No copper yet: it does not get to the pads of ${z.net} that lie in it (not_reached says what is in the way), and a pour that touches nothing of its net is left out. It becomes copper when a track or via of ${z.net} ends in it.`
          : `No copper yet: no pad of ${z.net} lies in it or over it. It becomes copper when a track or via of ${z.net} ends in it.`,
    } : {}),
    ...(fill.length && (amps > 0 || said.length) ? {
      check_board_on_this_net: said.length
        ? said.slice(0, 3).map((v) => v.message)
        : `Nothing against the copper of ${z.net}${amps > 0 ? ` for its ${amps} A` : ''} as the board stands now.`,
    } : {}),
    ...(!fill.length && !dry.length ? { no_copper: 'No copper can be here: the outline is off the board, in a copper-free area, or wholly within the clearance of other nets.' } : {}),
    unrouted_connections: open.length,
    ...(open.some((r) => r.net === z.net) ? { open_on_this_net: open.filter((r) => r.net === z.net).length } : {}),
  };
}

export const areaHandlers: Record<string, Handler> = {
  add_copper_area(input, ctx) {
    const p = doc.get();
    const net = String(input.net ?? '').trim();
    knownNet(p, net);
    const ways = ['around', 'along', 'box', 'points'].filter((k) => input[k] !== undefined);
    if (ways.length !== 1) throw new ToolError('Say the shape one way: around (pads to take in), along (a line, with width), box ([x1, y1, x2, y2]) or points (the corners).');
    let layer = layerOf(p, input.layer);
    let pts: number[];
    if (ways[0] === 'around') {
      const items = copperItems(p);
      const names = strings(input.around);
      if (!names.length) throw new ToolError('around needs the pads to take in, e.g. ["Q1.2", "L1.1"].');
      const pads = names.flatMap((n) => {
        if (n.includes('.')) return padsNamed(p, items, n);
        const of = items.filter((it) => it.kind === 'pad' && it.label.split('.')[0] === n);
        if (!of.length) throw new ToolError(`There is no part ${n} on the board.`);
        const on = of.filter((it) => it.net === net);
        if (!on.length) throw new ToolError(`${n} has no pad on ${net}.`);
        return on;
      });
      const wrong = pads.find((it) => it.net !== net);
      if (wrong) throw new ToolError(`${wrong.label} is on ${wrong.net || 'no net'}, not on ${net}: an area joins only pads of its own net.`);
      if (!layer) {
        const sides = unique(pads.filter((it) => it.layers.length === 1).map((it) => it.layers[0]));
        if (sides.length !== 1) throw new ToolError(sides.length ? 'The pads named are on both sides of the board: say the layer.' : 'The pads named have holes and are on every layer: say the layer.');
        layer = sides[0] as CopperLayer;
      }
      const margin = input.margin === undefined ? MARGIN : Number(input.margin);
      if (!(margin >= 0 && margin <= 10)) throw new ToolError('margin is how far the outline stands off the pads: 0 to 10 mm.');
      pts = outlineAround(pads.map((it) => it.prim), margin);
    } else if (ways[0] === 'along') {
      const line = flat(input.along, 'along', 2);
      const width = Number(input.width);
      if (!(width >= p.board.rules.minTrackWidth && width <= 50)) throw new ToolError(`along needs width, the width of the strip in mm (${p.board.rules.minTrackWidth} to 50).`);
      pts = outlineAlong(line, width);
    } else if (ways[0] === 'box') {
      const b = flat(input.box, 'box', 2);
      if (b.length !== 4 || !(b[2] > b[0] && b[3] > b[1])) throw new ToolError('box is [x1, y1, x2, y2] with x1 < x2 and y1 < y2, in mm.');
      pts = [b[0], b[1], b[2], b[1], b[2], b[3], b[0], b[3]];
    } else {
      pts = flat(input.points, 'points', 3);
      if (selfCrossing(pts)) throw new ToolError('The outline crosses itself. List the corners in order around the shape.');
    }
    if (!layer) throw new ToolError('Say the layer the copper goes on.');
    if (pts.length / 2 > CORNERS) throw new ToolError(`The outline has ${pts.length / 2} corners; ${CORNERS} is the most.`);
    const box = polyBBox(pts);
    if (Math.abs(polyArea(pts)) < 0.1 || box.x2 - box.x1 < 0.3 || box.y2 - box.y1 < 0.3) throw new ToolError('The area is too small to hold copper: 0.3 mm each way is the least.');
    if (!bboxOverlap(box, outlineBBox(p.board.outline), 0)) throw new ToolError(`The area lies off the board, at [${[box.x1, box.y1, box.x2, box.y2].map(mm).join(', ')}]. Parts parked beside the outline have to be placed first.`);
    const old = input.instead_of === undefined ? undefined : p.board.zones.find((o) => o.id === String(input.instead_of) && !o.keepout);
    if (input.instead_of !== undefined && !old) throw new ToolError(`There is no pour or area with the id ${String(input.instead_of)}. get_board lists them.`);
    // The very shape that is there is refused, unless it is put in its own place: that is how to ask again what has come of it since.
    const twin = p.board.zones.find((o) => o !== old && !o.keepout && o.net === net && o.layer === layer && o.pts.length === pts.length && o.pts.every((v, i) => Math.abs(v - pts[i]) < 1e-6));
    if (twin) throw new ToolError(`There is that very area already: ${twin.id}.`);
    const relief = (['none', 'through-hole', 'all'] as const).find((r) => r === input.relief) ?? 'none';
    const id = uid('z');
    const zone: Zone = { id, net, layer, pts: pts.map(um), ...(relief === 'through-hole' ? {} : { relief }) };
    // What the copper of the net was short of its current by before, to be held against what it is short by now:
    // an area is laid to mend that, and its answer has to say whether it did.
    const stated = p.board.rules.netCurrents?.[net] ?? 0;
    const was = stated > 0 || isGroundNetName(net) ? belowStated(p, copperItems(p), net).map((v) => v.message) : [];
    edit(ctx, (d) => {
      if (old) d.board.zones = d.board.zones.filter((o) => o.id !== old.id);
      d.board.zones.push(zone);
    });
    const now = doc.get();
    const is = was.length ? belowStated(now, copperItems(now), net).map((v) => v.message) : [];
    return {
      id, net, layer, corners: pts.length / 2, extent: [mm(box.x1), mm(box.y1), mm(box.x2), mm(box.y2)],
      ...(old ? { took_away: `${old.net} on ${old.layer} (${old.id})` } : {}),
      ...areaReport(now, zone),
      ...(was.length ? {
        short_of_its_current_before: was.slice(0, 3),
        short_of_its_current_now: is.length
          ? is.join('|') === was.join('|') ? 'The same: this area changed nothing about it. The copper that holds the current back does not lie in it, or does not end in it (a piece of track counts from the pad it ends on to where it comes into the copper of the area).' : is.slice(0, 3)
          : `Nothing: the copper of ${net} carries its current in full now.`,
      } : {}),
    };
  },
};

export function describeAreaCall(name: string, i: Input): string | null {
  return name === 'add_copper_area' ? `Adding a ${i.net ?? ''} copper area${i.layer ? ` on ${i.layer}` : ''}` : null;
}
