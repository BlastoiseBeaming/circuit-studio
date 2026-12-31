// A wide track that changes layer through one small via has its narrowest place there: the wall
// of the hole is all the copper there is. So where a track wider than one via stands in for
// changes layer, or drops into a pour, more vias are set beside the first, as many as the width
// asks for and as there is room for, each joined to the first by a short piece on the layers
// the first one joins. None of them goes onto a solder pad, of its own net or not: the solder
// would run down the hole. And a via that has others beside it already (the router gives the
// trunk of a known current its whole group at once) counts them.
import type { CopperLayer, Project, Track, Via } from '../core/types';
import { analyzeConnectivity, copperItems } from '../core/board';
import { boardHoles } from '../core/drc';
import { copperLayers, primGap, primPointGap, trackPrim, viaPrim } from '../core/shapes';
import { pointInFill, zoneFills } from '../core/zones';
import type { AutorouteResult } from './autoroute';
import { HEAT_PAD, roomOn } from './powerCopper';

/** The width of track one via stands in for, mm: the wall of its hole, which is plated thinner than the foil is thick. */
export const viaCarries = (drill: number): number => Math.PI * drill * 0.7;
/** How many vias a track of this width wants where it changes layer. */
export const viasFor = (width: number, drill: number): number => Math.min(MOST, Math.max(1, Math.ceil(width / viaCarries(drill) - 1e-9)));
/** Most vias for one change of layer. */
const MOST = 4;
/** A via of the same net within this many pitches stands beside this one: a group of six is two by three of them. */
const BESIDE = 3;


export function moreVias(project: Project, result: AutorouteResult): AutorouteResult {
  const { rules, zones } = project.board;
  if (!result.vias.some((v) => result.tracks.some((t) => t.net === v.net && viasFor(t.width, v.drill) > 1))) return result;
  let { tracks, vias } = result;
  const on = (): Project => ({ ...project, board: { ...project.board, tracks: [...project.board.tracks, ...tracks], vias: [...project.board.vias, ...vias] } });
  const fits = roomOn(project);
  const everyLayer = copperLayers(project.board.copperLayers);
  const pours = zones.filter((z) => !z.keepout);
  const fills = pours.length ? zoneFills(on()) : null;
  let items = copperItems(on()), holes = boardHoles(on());
  // Solder pads: the same ones the rule check minds a via on. Large heat pads are no concern.
  const solder = items.filter((it) => it.kind === 'pad' && it.layers.length === 1 && Math.min(it.bbox.x2 - it.bbox.x1, it.bbox.y2 - it.bbox.y1) < HEAT_PAD);
  const round = (v: number): number => Math.round(v * 1000) / 1000;
  for (const v of result.vias) {
    // One that was set beside another is not a place to start from again.
    if (v.id.includes('+')) continue;
    const here = (x: number, y: number): boolean => Math.hypot(x - v.x, y - v.y) < 0.01;
    const ends = [...project.board.tracks, ...tracks].filter((t) => t.net === v.net && (here(t.x1, t.y1) || here(t.x2, t.y2)));
    const widthOn = new Map<CopperLayer, number>();
    for (const t of ends) widthOn.set(t.layer, Math.max(widthOn.get(t.layer) ?? 0, t.width));
    // What the via leads to on the layers no track of its meets it on: a pour of its net.
    const into = pours.filter((z) => z.net === v.net && !widthOn.has(z.layer) && pointInFill(fills!.get(z.id) ?? [], v.x, v.y) >= 0);
    if (!widthOn.size || (widthOn.size < 2 && !into.length)) continue;
    // No more current comes through than the narrower of the tracks brings.
    const want = viasFor(Math.min(...widthOn.values()), v.drill);
    if (want < 2) continue;
    const pitch = Math.max(v.dia, v.drill + rules.minHoleGap) + 0.02;
    let have = 1 + [...project.board.vias, ...vias].filter((o) => o !== v && o.net === v.net && Math.hypot(o.x - v.x, o.y - v.y) < pitch * BESIDE).length;
    if (have >= want) continue;
    // Along the tracks that meet here first, where the copper is anyway, then across them, then round about.
    const along = ends.map((t) => (here(t.x1, t.y1) ? [t.x2 - v.x, t.y2 - v.y] : [t.x1 - v.x, t.y1 - v.y])).filter(([x, y]) => Math.hypot(x, y) > 1e-6).map(([x, y]) => [x / Math.hypot(x, y), y / Math.hypot(x, y)]);
    const ways = [...along, ...along.flatMap(([x, y]) => [[-y, x], [y, -x]]), ...Array.from({ length: 8 }, (_, a) => [Math.cos((a * Math.PI) / 4), Math.sin((a * Math.PI) / 4)])];
    for (const [dx, dy] of ways) {
      if (have >= want) break;
      const q: Via = { id: `${v.id}+${have}`, net: v.net, x: round(v.x + dx * pitch), y: round(v.y + dy * pitch), dia: v.dia, drill: v.drill };
      const links: Track[] = [...widthOn.keys()].map((layer) => ({ id: `${q.id}${layer}`, net: v.net, layer, width: v.dia, x1: v.x, y1: v.y, x2: q.x, y2: q.y }));
      const hole = { pts: [q.x, q.y], r: q.drill / 2 };
      const room = !solder.some((pad) => primPointGap(pad.prim, q.x, q.y) < q.drill / 2) && fits(viaPrim(q), q.net, everyLayer, items) && links.every((t) => fits(trackPrim(t), t.net, [t.layer], items)) &&
        holes.every((h) => primGap(hole, h.prim) >= rules.minHoleGap - 5e-4) && into.every((z) => pointInFill(fills!.get(z.id) ?? [], q.x, q.y) >= 0);
      if (!room) continue;
      vias = [...vias, q];
      tracks = [...tracks, ...links];
      have++;
      items = copperItems(on());
      holes = boardHoles(on());
    }
  }
  if (vias === result.vias) return result;
  // A via set beside another may stand where a pour of another net was only a strip. Nothing that was
  // joined may come apart for it: of the vias set, in their order, as many are kept as leave all joined.
  if (pours.length) {
    const extra = vias.slice(result.vias.length), links = tracks.slice(result.tracks.length);
    const first = (n: number): { tracks: Track[]; vias: Via[] } => {
      const kept = extra.slice(0, n), ids = new Set(kept.flatMap((q) => everyLayer.map((l) => `${q.id}${l}`)));
      return { tracks: [...result.tracks, ...links.filter((t) => ids.has(t.id))], vias: [...result.vias, ...kept] };
    };
    const open = (c: { tracks: Track[]; vias: Via[] }): number => analyzeConnectivity({ ...project, board: { ...project.board, tracks: [...project.board.tracks, ...c.tracks], vias: [...project.board.vias, ...c.vias] } }).ratsnest.length;
    const before = open(result);
    if (open({ tracks, vias }) > before) {
      let lo = 0, hi = extra.length;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (open(first(mid)) <= before) lo = mid;
        else hi = mid;
      }
      ({ tracks, vias } = first(lo));
    }
  }
  return { ...result, tracks, vias };
}
