// The assistant's tools for copper laid by hand, and for getting back to an earlier state:
// a look at one region of the board (what is there, as lists and as a small picture), a track
// along given points, a via, taking pieces away again, undoing its own last changes, and
// keeping a board state to return to.
//
// A track or via is put down only where the rule check has nothing against it. What a person
// may force with Shift an assistant may not: it gets told what is in the way instead.
import type Anthropic from '@anthropic-ai/sdk';
import type { CopperLayer, Project, Track, Via } from '../core/types';
import { analyzeConnectivity, boardPolygons, copperItems, type CopperItem } from '../core/board';
import { DRIFT_CODES, runDrc } from '../core/drc';
import { type BBox, bboxOverlap, pointInPoly, pointPolyEdgeDist, polyBBox } from '../core/geom';
import { trackWidthOf } from '../core/heat';
import { keepoutAreas } from '../core/keepout';
import { copperLayers, primGap, primPointGap, trackPrim, viaPrim } from '../core/shapes';
import { pointInFill, unfedFills, zoneFills, type ZoneFill } from '../core/zones';
import { doc } from '../core/store';
import { uid } from '../core/ids';
import { inTheWay, tooNear } from '../pcb/handRoute';
import { whyOpen } from '../pcb/room';
import { isOnBoard } from '../pcb/autoplace';
import { edit, type Handler, type Input, num, obj, pourLine, projectGone, str, takeable, takeBack, ToolError, withPlace } from './toolkit';
import { boardStates, when } from './boardStates';

const LAYER = { type: 'string', enum: ['F.Cu', 'B.Cu', 'In1.Cu', 'In2.Cu'] };

export const ROUTE_TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: 'look_at_board',
    description: 'Look closely at one region of the board: every pad there with its net, position and size, every piece of track and via with its id, the pours, the connections still open, and a small picture of one layer in letters (lists: false gives the picture without the lists). Of an open connection that ends there it says when that end is boxed in: no track gets away from it, and what shuts it in (boxed_in). Use it to see what blocks a connection the router left open, and to find the coordinates for route_track and place_via; via_room finds where a via fits on all layers. Coordinates are mm with Y down.',
    input_schema: obj({
      at: str('What to centre on: a part ("U3") or one of its pads ("U3.14")'),
      x: num('Instead of at: X of the centre in mm'),
      y: num('Instead of at: Y of the centre in mm'),
      radius: num('Half the width of the square looked at, in mm. Default 4, at most 25. A small one reads best'),
      layer: { ...LAYER, description: 'Layer of the picture. Default: the layer of the pad named in at, else F.Cu' },
      nets: { type: 'array', items: { type: 'string' }, description: 'List only the pads, tracks and vias of these nets. The picture shows everything all the same' },
      picture: { type: 'boolean', description: 'false leaves the picture out and gives the lists only' },
      lists: { type: 'boolean', description: 'false leaves the lists of pads, tracks, vias and pours out and gives the picture, the open connections and what boxes them in: enough to see where there is room' },
    }),
  },
  {
    name: 'route_track',
    description: 'Draw a track by hand on one layer, along the points given, for connections the router left open. It starts at the pad named in from (if any), passes through points, and ends at the pad named in to (if any); the pieces between are straight, so give a corner point for every bend (45 degree bends are usual). Nothing is placed if any piece would touch another net, come nearer than the clearance to it, or break another rule: the answer then says what is in the way and where, and look_at_board there shows the room there is. To change layer end the track with via_at_end and go on from that point on the other layer. Returns the ids of the pieces, what each end touches, and how many connections of the net are still open.',
    input_schema: obj({
      from: str('Pad to start at, e.g. "U3.14"'),
      to: str('Pad to end at, e.g. "R7.1"'),
      points: { type: 'array', items: { type: 'number' }, description: 'Points on the way in order, as a flat list x1, y1, x2, y2, ... in mm. Without from and to they are the whole track' },
      layer: { ...LAYER, description: 'Layer of the track. Not needed when it starts or ends on a surface-mount pad' },
      net: str('Net of the track. Not needed with from or to'),
      width: num('Width in mm for this track only, for example a thin branch of a wide supply net that only senses a voltage. Default: the width of the net'),
      via_at_end: { type: 'boolean', description: 'Put a via at the last point' },
    }),
  },
  {
    name: 'place_via',
    description: 'Put one via on the board: a plated hole that joins the copper of its net on all layers at that point, for changing layer by hand or for tying a track or pad to a pour on another layer. A supply track that carries amps wants several vias side by side, or a larger one (diameter and drill). Nothing is placed where it would come too near another net or another hole.',
    input_schema: obj({
      x: num('X in mm'),
      y: num('Y in mm'),
      net: str('Net of the via. Not needed when it lands on copper of one net'),
      diameter: num('Pad diameter in mm, for this via only. Default: the board rule'),
      drill: num('Hole diameter in mm, for this via only. Default: the board rule'),
    }, ['x', 'y']),
  },
  {
    name: 'remove_copper',
    description: 'Take away single pieces of track and vias: those with the given ids (look_at_board and route_track give them), or everything of one net that reaches into a box. For clearing whole nets there is clear_routing. It removes what the person drew as well, so on a board they worked on say first what you take away.',
    input_schema: obj({
      ids: { type: 'array', items: { type: 'string' }, description: 'Ids of track pieces and vias' },
      net: str('Instead of ids: take away copper of this net'),
      x1: num('With net: left edge of the box in mm'),
      y1: num('With net: top edge of the box'),
      x2: num('With net: right edge of the box'),
      y2: num('With net: bottom edge of the box'),
    }),
  },
  {
    name: 'undo',
    description: 'Take back what your own last tool call changed (or the last few), on the schematic or the board. It works only while nothing else has changed the design since: once the person has edited or undone something, their work is on top and this refuses. To return to an earlier board after several attempts, save_board before and restore_board after are the surer way.',
    input_schema: obj({ steps: num('How many of your changes to take back, newest first. Default 1') }),
  },
  {
    name: 'save_board',
    description: 'Remember the board as it is now (placement, tracks, vias, pours, outline, rules) under a name, so that restore_board can bring it back. Do it before trying something that may come out worse: another arrangement, routing again. States are kept in the browser beside the project, the last 12 of them: they are still there after the page was reloaded or the program closed (get_board lists them). They are not in the project file or its backup copies.',
    input_schema: obj({ name: str('A name to find it by, e.g. "16 open". Default: numbered') }),
  },
  {
    name: 'restore_board',
    description: 'Put the board back to a state remembered with save_board, also one from an earlier day (get_board lists what is kept). The schematic is not touched. The person can undo this like any other change.',
    input_schema: obj({ name: str('Name of the state. Default: the one saved last') }),
  },
];

// --------------------------------------------------------------- helpers

/** Coordinates to a micron, sizes to a hundredth. */
const um = (v: number): number => Math.round(v * 1000) / 1000;
const mm = (v: number): number => Math.round(v * 100) / 100;
const strings = (v: unknown): string[] => (Array.isArray(v) ? (v as unknown[]).map((s) => String(s).trim()).filter(Boolean) : []);

export const openOf = (p: Project, net?: string): number => {
  const all = analyzeConnectivity(p).ratsnest;
  return net === undefined ? all.length : all.filter((r) => r.net === net).length;
};

/** The board in a few figures, for comparing one state with another. */
const figures = (p: Project): { parts_on_board: number; tracks: number; vias: number; open_connections: number } => ({
  parts_on_board: p.board.components.filter((c) => isOnBoard(p, c)).length, tracks: p.board.tracks.length, vias: p.board.vias.length, open_connections: openOf(p),
});

export function layerOf(p: Project, v: unknown): CopperLayer | undefined {
  if (v === undefined) return undefined;
  if (!copperLayers(p.board.copperLayers).includes(v as CopperLayer)) throw new ToolError(`The board has ${p.board.copperLayers} copper layers, so there is no ${String(v)}.`);
  return v as CopperLayer;
}

export function knownNet(p: Project, net: string): void {
  if (!p.board.components.some((c) => Object.values(c.padNets).includes(net))) throw new ToolError(`No pad on the board is on net "${net}". Check the net names with get_design, or run update_board.`);
}

/** The pads that go by a name like "U3.14"; a part can have several under one number. */
export function padsNamed(p: Project, items: CopperItem[], name: string): CopperItem[] {
  const hit = items.filter((it) => it.kind === 'pad' && it.label === name);
  if (hit.length) return hit;
  const ref = name.split('.')[0];
  throw new ToolError(p.board.components.some((c) => c.ref === ref) ? `${ref} has no pad "${name.slice(ref.length + 1)}". Pads are named REF.NUMBER, e.g. U1.5; look_at_board with at "${ref}" lists them.` : `There is no part ${ref} on the board.`);
}

const nearest = (cands: CopperItem[], x: number, y: number): CopperItem => cands.reduce((a, b) => (Math.hypot(b.x - x, b.y - y) < Math.hypot(a.x - x, a.y - y) ? b : a));

/** What copper of the net a point of a new piece rests on, in words; null when on nothing. */
export function restsOn(items: CopperItem[], fills: Map<string, ZoneFill>, p: Project, net: string, layer: CopperLayer, x: number, y: number, r: number): string | null {
  const here = { pts: [x, y], r };
  const hit = items.filter((it) => it.net === net && it.layers.includes(layer) && primGap(here, it.prim) <= 0.005);
  const pad = hit.find((it) => it.kind === 'pad');
  if (pad) return `pad ${pad.label}`;
  if (hit.length) return hit[0].kind === 'via' ? 'a via' : 'a track';
  for (const z of p.board.zones) if (!z.keepout && z.net === net && z.layer === layer && pointInFill(fills.get(z.id) ?? [], x, y) >= 0) return `the ${net} pour`;
  return null;
}

/** What the rule check has against new copper, once it is known not to touch other nets. */
function ruled(p: Project, tracks: Track[], vias: Via[]): { next: Project; warnings: string[] } {
  const next: Project = { ...p, board: { ...p.board, tracks: [...p.board.tracks, ...tracks], vias: [...p.board.vias, ...vias] } };
  const ids = new Set([...tracks, ...vias].map((q) => q.id));
  const found = runDrc(next).filter((v) => v.code !== 'unrouted' && v.ids?.some((id) => ids.has(id)));
  const errors = [...new Set(found.filter((v) => v.severity === 'error').map((v) => v.message))];
  if (errors.length) throw new ToolError(`Not placed, nothing was changed: ${errors.slice(0, 4).join('; ')}.`);
  return { next, warnings: [...new Set(found.map(withPlace))].slice(0, 6) };
}

// ------------------------------------------------------------- the picture

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

/** One layer of a window of the board in letters: which net's copper is where. */
function picture(p: Project, items: CopperItem[], fills: Map<string, ZoneFill>, layer: CopperLayer, win: BBox): { layer: CopperLayer; mm_per_character: number; top_left: [number, number]; ruler: { every_characters: number; x_of_columns: number[]; y_of_rows: number[] }; rows: string[]; nets: Record<string, string>; key: string } {
  const span = win.x2 - win.x1;
  const step = Math.max(0.1, Math.ceil(span / 56 / 0.05 - 1e-9) * 0.05);
  const n = Math.max(1, Math.round(span / step));
  const { outline, cutouts } = boardPolygons(p.board);
  const bare = keepoutAreas(p).map((a) => a.pts);
  const edge = p.board.rules.edgeClearance;
  const here = items.filter((it) => it.layers.includes(layer));
  const pours = p.board.zones.filter((z) => !z.keepout && z.layer === layer).map((z) => ({ net: z.net, fill: fills.get(z.id) ?? [] })).filter((z) => z.fill.length);
  // Where a pour would have copper if something of its net touched it.
  const waiting = p.board.zones.filter((z) => !z.keepout && z.layer === layer).flatMap((z) => unfedFills(p).get(z.id) ?? []);
  const letter = new Map<string, string>();
  const letterOf = (net: string): string => {
    if (!net) return '*';
    let l = letter.get(net);
    if (!l) {
      l = LETTERS[letter.size] ?? '+';
      letter.set(net, l);
    }
    return l;
  };
  const rows: string[] = [];
  for (let j = 0; j < n; j++) {
    let row = '';
    const y = win.y1 + (j + 0.5) * step;
    for (let i = 0; i < n; i++) {
      const x = win.x1 + (i + 0.5) * step;
      const off = outline.length >= 6 && (!pointInPoly(x, y, outline) || pointPolyEdgeDist(x, y, outline) < edge || cutouts.some((c) => pointInPoly(x, y, c) || pointPolyEdgeDist(x, y, c) < edge));
      if (off || bare.some((a) => pointInPoly(x, y, a))) {
        row += '#';
        continue;
      }
      const it = here.find((k) => k.bbox.x1 <= x && k.bbox.x2 >= x && k.bbox.y1 <= y && k.bbox.y2 >= y && primPointGap(k.prim, x, y) <= 0);
      if (it) {
        row += letterOf(it.net);
        continue;
      }
      const pour = pours.find((z) => pointInFill(z.fill, x, y) >= 0);
      row += pour ? letterOf(pour.net).toLowerCase() : pointInFill(waiting, x, y) >= 0 ? '~' : '.';
    }
    rows.push(row);
  }
  // Where every tenth character is, so that a place seen in the picture can be read off without counting from the corner.
  const EVERY = 10, marks = Array.from({ length: Math.ceil(n / EVERY) }, (_, k) => k * EVERY);
  return {
    layer, mm_per_character: um(step), top_left: [um(win.x1), um(win.y1)],
    ruler: { every_characters: EVERY, x_of_columns: marks.map((i) => um(win.x1 + (i + 0.5) * step)), y_of_rows: marks.map((j) => um(win.y1 + (j + 0.5) * step)) },
    rows,
    nets: Object.fromEntries([...letter].map(([net, l]) => [l, net])),
    key: 'Capital letter or digit: pad, track or via of that net. Small letter: its pour, which gives way to a track. ~ a pour or area that has no copper there yet: it gets it when a via or track of its own net lands in it. * copper without a net. . free. # no copper allowed (off the board, too near its edge, or a copper-free area). Each character is mm_per_character wide and high; the first one of the first row has its top left corner at top_left. ruler gives the middle of the first character and of every tenth after it: x for the columns, y for the rows.',
  };
}

// -------------------------------------------------------------- handlers

export const routeHandlers: Record<string, Handler> = {
  look_at_board(input) {
    const p = doc.get();
    const b = p.board;
    const items = copperItems(p);
    let cx: number, cy: number, pad: CopperItem | undefined, centre: string;
    if (typeof input.at === 'string' && input.at.trim()) {
      const name = input.at.trim();
      const part = b.components.find((c) => c.ref === name);
      if (part) [cx, cy, centre] = [part.x, part.y, name];
      else {
        pad = padsNamed(p, items, name)[0];
        [cx, cy, centre] = [pad.x, pad.y, `pad ${name}`];
      }
    } else {
      if (input.x === undefined || input.y === undefined) throw new ToolError('Give at (a part such as "U3" or a pad such as "U3.14"), or x and y.');
      [cx, cy, centre] = [Number(input.x), Number(input.y), 'the point given'];
      if (!Number.isFinite(cx) || !Number.isFinite(cy)) throw new ToolError('x and y must be numbers, in mm.');
    }
    const radius = input.radius === undefined ? 4 : Number(input.radius);
    if (!(radius >= 0.5 && radius <= 25)) throw new ToolError('radius must be between 0.5 and 25 mm.');
    const layer = layerOf(p, input.layer) ?? (pad && pad.layers.length === 1 ? pad.layers[0] : 'F.Cu');
    const win: BBox = { x1: cx - radius, y1: cy - radius, x2: cx + radius, y2: cy + radius };
    const near = items.filter((it) => bboxOverlap(it.bbox, win, 0));
    // The lists of some nets only, where that was asked: in a crowded place the nets in question are a few among dozens.
    const only = strings(input.nets);
    // A net may have copper and no pad left; one that has neither is a name mistyped.
    for (const net of only) if (!items.some((it) => it.net === net)) knownNet(p, net);
    const listed = only.length ? near.filter((it) => only.includes(it.net)) : near;
    const fills = zoneFills(p);
    const open = analyzeConnectivity(p, items).ratsnest;
    const openEnds = new Set(open.flatMap((r) => [r.from, r.to]));
    const inWin = (x: number, y: number): boolean => x >= win.x1 && x <= win.x2 && y >= win.y1 && y <= win.y2;
    const far = (it: CopperItem): number => Math.hypot(it.x - cx, it.y - cy);
    const byNearness = (a: CopperItem, k: CopperItem): number => far(a) - far(k);
    const pads = listed.filter((it) => it.kind === 'pad').sort(byNearness);
    const tracks = listed.filter((it) => it.kind === 'track').sort(byNearness);
    const vias = listed.filter((it) => it.kind === 'via').sort(byNearness);
    const trackOf = new Map(b.tracks.map((t) => [t.id, t]));
    const viaOf = new Map(b.vias.map((v) => [v.id, v]));
    const MOST = 80;
    const cut = pads.length > MOST || tracks.length > MOST || vias.length > MOST;
    // Of the open connections that end here: which end no track gets away from, and what shuts it in.
    const openHere = open.filter((r) => inWin(r.x1, r.y1) || inWin(r.x2, r.y2));
    const conn = openHere.length ? analyzeConnectivity(p, items) : null;
    const boxed = conn ? [...new Set(openHere.slice(0, 8).flatMap((r) => whyOpen(p, items, r, { cluster: conn.cluster })))] : [];
    const head = { centre: [um(cx), um(cy)], centred_on: centre, window: [um(win.x1), um(win.y1), um(win.x2), um(win.y2)] };
    const ends = {
      open_connections: openHere.map((r) => `${r.net}: ${r.from} at (${um(r.x1)}, ${um(r.y1)}) to ${r.to} at (${um(r.x2)}, ${um(r.y2)})`),
      ...(boxed.length ? { boxed_in: boxed } : {}),
    };
    // The picture by itself: the lists of a crowded region are long, and whoever only wants to see where there is room has no use for them.
    if (input.lists === false) return { ...head, ...ends, picture: picture(p, near, fills, layer, win) };
    return {
      ...head,
      rules: { clearance: b.rules.clearance, track_width: b.rules.trackWidth, via: `${b.rules.viaDia}/${b.rules.viaDrill}`, edge_clearance: b.rules.edgeClearance },
      pads: pads.slice(0, MOST).map((it) => ({
        pad: it.label, net: it.net || '(not connected)', at: [um(it.x), um(it.y)], size: [mm(it.bbox.x2 - it.bbox.x1), mm(it.bbox.y2 - it.bbox.y1)],
        on: it.layers.length > 1 ? 'all layers' : it.layers[0], ...(it.drill ? { hole: it.drill } : {}), ...(openEnds.has(it.label) ? { still_open: true } : {}),
      })),
      tracks: tracks.slice(0, MOST).map((it) => {
        const t = trackOf.get(it.id)!;
        return { id: t.id, net: t.net || '(none)', layer: t.layer, width: mm(t.width), from: [um(t.x1), um(t.y1)], to: [um(t.x2), um(t.y2)] };
      }),
      vias: vias.slice(0, MOST).map((it) => {
        const v = viaOf.get(it.id)!;
        return { id: v.id, net: v.net || '(none)', at: [um(v.x), um(v.y)], size: `${v.dia}/${v.drill}` };
      }),
      pours: b.zones.filter((z) => !z.keepout).map((z) => ({ ...pourLine(p, z, fills), copper_at_centre: pointInFill(fills.get(z.id) ?? [], cx, cy) >= 0 })),
      copper_free_areas: keepoutAreas(p).map((a) => polyBBox(a.pts)).filter((k) => bboxOverlap(k, win, 0)).map((k) => [um(k.x1), um(k.y1), um(k.x2), um(k.y2)]),
      ...ends,
      ...(only.length ? { listed_nets: only } : {}),
      ...(cut ? { note: `Only the ${MOST} nearest of each kind are listed: look at a smaller region for the rest${only.length ? '' : ', or give nets to list those of some nets only'}.` } : {}),
      ...(input.picture === false ? {} : { picture: picture(p, near, fills, layer, win) }),
    };
  },

  route_track(input, ctx) {
    const p = doc.get();
    const b = p.board, rules = b.rules;
    const items = copperItems(p);
    const flat = Array.isArray(input.points) ? (input.points as unknown[]).map(Number) : [];
    if (flat.length % 2 || flat.some((v) => !Number.isFinite(v))) throw new ToolError('points must be x1, y1, x2, y2, ...: an even count of numbers, in mm.');
    const way: { x: number; y: number }[] = Array.from({ length: flat.length / 2 }, (_, i) => ({ x: flat[i * 2], y: flat[i * 2 + 1] }));
    const name = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
    const fromName = name(input.from), toName = name(input.to);
    const fromPads = fromName ? padsNamed(p, items, fromName) : null, toPads = toName ? padsNamed(p, items, toName) : null;
    // Of several pads under one number, the one nearest to where the track goes next.
    const first = way[0] ?? toPads?.[0], last = way[way.length - 1] ?? fromPads?.[0];
    const from = fromPads && (first ? nearest(fromPads, first.x, first.y) : fromPads[0]);
    const to = toPads && (last ? nearest(toPads, last.x, last.y) : toPads[0]);
    for (const [pad, label] of [[from, fromName], [to, toName]] as const) {
      if (pad && !pad.net) throw new ToolError(`${label} is not connected to anything in the schematic, so a track to it would join nothing. If it belongs to a net, connect it there and run update_board.`);
    }
    if (from && to && from.net !== to.net) throw new ToolError(`${fromName} is on ${from.net} and ${toName} on ${to.net}: a track between them would short the two nets.`);
    const net = name(input.net) ?? from?.net ?? to?.net;
    if (!net) throw new ToolError('Give from or to (a pad), or the net of the track.');
    for (const [pad, label] of [[from, fromName], [to, toName]] as const) {
      if (pad && pad.net !== net) throw new ToolError(`${label} is on ${pad.net}, not on ${net}.`);
    }
    knownNet(p, net);
    const smd = [from, to].find((k) => k && k.layers.length === 1);
    const layer = layerOf(p, input.layer) ?? smd?.layers[0];
    if (!layer) throw new ToolError('Give the layer of the track.');
    for (const [pad, label] of [[from, fromName], [to, toName]] as const) {
      if (pad && !pad.layers.includes(layer)) throw new ToolError(`${label} is on ${pad.layers[0]} only, and the track on ${layer}. Draw to a free spot on ${pad.layers[0]}, end there with via_at_end, and go on from that point on ${layer}.`);
    }
    const width = input.width === undefined ? trackWidthOf(rules, net) : Number(input.width);
    if (!(width >= rules.minTrackWidth - 1e-9 && width <= 10)) throw new ToolError(`width must be between ${rules.minTrackWidth} mm (the minimum in the design rules) and 10 mm.`);
    const path = [...(from ? [{ x: from.x, y: from.y }] : []), ...way, ...(to ? [{ x: to.x, y: to.y }] : [])].filter((q, i, all) => i === 0 || Math.hypot(q.x - all[i - 1].x, q.y - all[i - 1].y) > 1e-6);
    if (path.length < 2) throw new ToolError('A track needs at least two different points: from and to, or points.');
    const tracks: Track[] = path.slice(1).map((q, i) => ({ id: uid('t'), net, layer, width, x1: path[i].x, y1: path[i].y, x2: q.x, y2: q.y }));
    const end = path[path.length - 1];
    const vias: Via[] = input.via_at_end ? [{ id: uid('v'), net, x: end.x, y: end.y, dia: rules.viaDia, drill: rules.viaDrill }] : [];
    for (const t of tracks) {
      const hit = inTheWay(items, net, [{ prim: trackPrim(t), layers: [layer] }], rules.clearance);
      if (hit) throw new ToolError(`Not placed, nothing was changed: the piece from (${um(t.x1)}, ${um(t.y1)}) to (${um(t.x2)}, ${um(t.y2)}) on ${layer} ${tooNear(hit, rules.clearance)}, which is nearest at (${um(hit.x)}, ${um(hit.y)}). look_at_board there shows what room there is.`);
    }
    for (const v of vias) {
      const hit = inTheWay(items, net, [{ prim: viaPrim(v), layers: 'all' }], rules.clearance);
      if (hit) throw new ToolError(`Not placed, nothing was changed: the via at the end (${um(v.x)}, ${um(v.y)}) ${tooNear(hit, rules.clearance)}, which is nearest at (${um(hit.x)}, ${um(hit.y)}) on ${hit.item.layers.length > 1 ? 'all layers' : hit.item.layers[0]}. End the track somewhere with room for a via on every layer.`);
    }
    const { next, warnings } = ruled(p, tracks, vias);
    const before = openOf(p, net);
    edit(ctx, (d) => {
      d.board.tracks.push(...tracks);
      d.board.vias.push(...vias);
    });
    const fills = zoneFills(p);
    const start = path[0];
    return {
      net, layer, width: mm(width), pieces: tracks.map((t) => t.id), length_mm: mm(tracks.reduce((s, t) => s + Math.hypot(t.x2 - t.x1, t.y2 - t.y1), 0)),
      ...(vias.length ? { via: vias[0].id } : {}),
      starts_on: restsOn(items, fills, p, net, layer, start.x, start.y, width / 2) ?? 'nothing: this end is loose',
      ends_on: restsOn(items, fills, p, net, layer, end.x, end.y, width / 2) ?? (vias.length ? 'its new via: go on from there on another layer' : 'nothing: this end is loose'),
      open_connections_of_net: { before, now: openOf(next, net) },
      ...(warnings.length ? { warnings } : {}),
    };
  },

  place_via(input, ctx) {
    const p = doc.get();
    const rules = p.board.rules;
    const x = Number(input.x), y = Number(input.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new ToolError('x and y must be numbers, in mm.');
    const items = copperItems(p);
    let net = typeof input.net === 'string' ? input.net.trim() : '';
    if (!net) {
      const under = [...new Set(items.filter((it) => it.net && primPointGap(it.prim, x, y) <= 0).map((it) => it.net))];
      if (under.length !== 1) throw new ToolError(under.length ? `Copper of ${under.join(' and ')} lies at that point: give the net.` : 'No copper lies at that point: give the net of the via.');
      net = under[0];
    }
    knownNet(p, net);
    const dia = input.diameter === undefined ? rules.viaDia : Number(input.diameter), drill = input.drill === undefined ? rules.viaDrill : Number(input.drill);
    if (!(drill >= rules.minDrill - 1e-9 && drill <= 3)) throw new ToolError(`drill must be between ${rules.minDrill} and 3 mm.`);
    if (!((dia - drill) / 2 >= rules.minAnnular - 1e-9 && dia <= 6)) throw new ToolError(`A ${drill} mm hole needs a diameter of at least ${mm(drill + 2 * rules.minAnnular)} mm (a copper ring of ${rules.minAnnular} mm round it), and at most 6 mm.`);
    const via: Via = { id: uid('v'), net, x, y, dia, drill };
    const hit = inTheWay(items, net, [{ prim: viaPrim(via), layers: 'all' }], rules.clearance);
    if (hit) throw new ToolError(`Not placed, nothing was changed: the via ${tooNear(hit, rules.clearance)}, which is nearest at (${um(hit.x)}, ${um(hit.y)}) on ${hit.item.layers.length > 1 ? 'all layers' : hit.item.layers[0]}. A via needs room on every layer.`);
    const { next, warnings } = ruled(p, [], [via]);
    const before = openOf(p, net);
    edit(ctx, (d) => {
      d.board.vias.push(via);
    });
    const fills = zoneFills(p);
    const joins = Object.fromEntries(copperLayers(p.board.copperLayers).map((l) => [l, restsOn(items, fills, p, net, l, x, y, dia / 2)] as const).filter(([, on]) => on));
    return {
      via: via.id, net, at: [um(x), um(y)], size: `${dia}/${drill}`,
      joins: Object.keys(joins).length ? joins : 'nothing yet: draw a track to it',
      open_connections_of_net: { before, now: openOf(next, net) },
      ...(warnings.length ? { warnings } : {}),
    };
  },

  remove_copper(input, ctx) {
    const p = doc.get();
    const b = p.board;
    const ids = strings(input.ids);
    const net = typeof input.net === 'string' ? input.net.trim() : '';
    const corners = [input.x1, input.y1, input.x2, input.y2];
    const boxed = corners.some((v) => v !== undefined);
    if (!ids.length && !net) throw new ToolError('Give ids (look_at_board and route_track give them), or a net with a box x1, y1, x2, y2.');
    if (ids.length && (net || boxed)) throw new ToolError('Give either ids, or a net with a box, not both.');
    let gone: Set<string>;
    if (ids.length) {
      const known = new Set([...b.tracks, ...b.vias].map((q) => q.id));
      const bad = ids.filter((id) => !known.has(id));
      if (bad.length) throw new ToolError(`There is no track or via ${bad.map((id) => `"${id}"`).join(', ')} on the board. look_at_board gives the ids of what is there now.`);
      gone = new Set(ids);
    } else {
      const [x1, y1, x2, y2] = corners.map(Number);
      if (boxed && !([x1, y1, x2, y2].every(Number.isFinite) && x2 > x1 && y2 > y1)) throw new ToolError('The box needs all of x1 < x2 and y1 < y2, in mm.');
      const box: BBox | null = boxed ? { x1, y1, x2, y2 } : null;
      gone = new Set(copperItems(p).filter((it) => it.kind !== 'pad' && it.net === net && (!box || bboxOverlap(it.bbox, box, 0))).map((it) => it.id));
      if (!gone.size) throw new ToolError(`No track or via of ${net} ${box ? 'reaches into that box' : 'is on the board'}.`);
    }
    const tracks = b.tracks.filter((t) => gone.has(t.id)), vias = b.vias.filter((v) => gone.has(v.id));
    edit(ctx, (d) => {
      d.board.tracks = d.board.tracks.filter((t) => !gone.has(t.id));
      d.board.vias = d.board.vias.filter((v) => !gone.has(v.id));
    });
    const nets = [...new Set([...tracks, ...vias].map((q) => q.net))];
    const open = analyzeConnectivity(doc.get()).ratsnest;
    return { tracks_removed: tracks.length, vias_removed: vias.length, of: nets, open_connections_of_these_nets: open.filter((r) => nets.includes(r.net)).length, open_connections: open.length };
  },

  undo(input, ctx) {
    const steps = input.steps === undefined ? 1 : Math.round(Number(input.steps));
    if (!(steps >= 1 && steps <= 20)) throw new ToolError('steps must be between 1 and 20.');
    const taken = takeBack(ctx, steps);
    if (!taken.length) throw new ToolError('There is nothing of yours on top to take back: you have changed nothing since the page was opened, or the person has edited or undone something since your last change. To get an earlier board back use restore_board with a state you saved, or ask the person to press Undo in the app.');
    return {
      taken_back: taken,
      ...(taken.length < steps ? { note: `Only ${taken.length} of ${steps}: below that the design was changed by someone else, or the record ends.` } : {}),
      board_now: figures(doc.get()), could_take_back_more: takeable(),
    };
  },

  async save_board(input, ctx) {
    const p = doc.get(), generation = doc.generation;
    const have = (await boardStates.list(generation)).states;
    // Numbered on from the highest number there is, so that no state is written over unasked.
    const numbered = Math.max(0, ...have.map((k) => Number(/^state (\d+)$/.exec(k.name)?.[1] ?? 0)));
    const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim() : `state ${numbered + 1}`;
    const kept = await boardStates.save(generation, name, p.board, Date.now());
    if (projectGone(ctx)) throw new ToolError('The person opened another project while this was running.');
    // Only so many are kept: what went to make room is said, before somebody counts on it.
    const still = new Set(kept.states.map((k) => k.name)), dropped = have.map((k) => k.name).filter((k) => !still.has(k));
    return {
      saved: name, ...figures(p), states_kept: kept.states.map((k) => k.name),
      ...(dropped.length ? { let_go: dropped, let_go_means: `Only the last ${kept.states.length} states are kept: the oldest went to make room and cannot be restored.` } : {}),
      note: kept.stored
        ? 'Kept in this browser beside the project: it is still there after the page is reloaded.'
        : kept.problem
          ? `Kept until the page is reloaded only: the browser's storage could not be used (${kept.problem}).`
          : 'Kept until the page is reloaded only: this project has nothing in it that the browser keeps yet.',
    };
  },

  async restore_board(input, ctx) {
    const found = await boardStates.list(doc.generation);
    const all = found.states;
    if (!all.length) throw new ToolError(`No board state is kept for this project${found.problem ? ` that could be read: the browser's storage reported "${found.problem}"` : ''}. save_board keeps one; undo takes back your last changes.`);
    const wanted = typeof input.name === 'string' && input.name.trim() ? input.name.trim() : all[all.length - 1].name;
    const state = all.find((k) => k.name === wanted);
    if (!state) throw new ToolError(`There is no saved state "${wanted}". Saved: ${all.map((k) => `"${k.name}"`).join(', ')}.`);
    const before = figures(doc.get());
    edit(ctx, (d) => {
      d.board = state.board;
    });
    const now = doc.get();
    const behind = runDrc(now).filter((v) => DRIFT_CODES.has(v.code)).length;
    return {
      restored: wanted, saved_at: when(state.at), board_was: before, board_now: figures(now),
      ...(behind ? { note: 'The schematic has changed since this state was saved, so the board is behind it: run update_board.' } : {}),
    };
  },
};

/** One line for the chat transcript and the status bar. */
export function describeRouteCall(name: string, i: Input): string | null {
  switch (name) {
    case 'look_at_board': return `Looking at the board${i.at ? ` round ${String(i.at)}` : ''}`;
    case 'route_track': return `Drawing a track${i.from ? ` from ${String(i.from)}` : ''}${i.to ? ` to ${String(i.to)}` : ''}${!i.from && !i.to && i.net ? ` of ${String(i.net)}` : ''}`;
    case 'place_via': return `Placing a via${i.net ? ` of ${String(i.net)}` : ''}`;
    case 'remove_copper': return Array.isArray(i.ids) && i.ids.length ? `Removing ${i.ids.length} piece${i.ids.length === 1 ? '' : 's'} of copper` : `Removing copper of ${String(i.net ?? '')}`;
    case 'undo': return 'Taking back its last change';
    case 'save_board': return 'Remembering the board as it is';
    case 'restore_board': return `Putting the board back${i.name ? ` to "${String(i.name)}"` : ''}`;
    default: return null;
  }
}
