// The part of the rule check that knows what a switching regulator needs. A board
// can pass every clearance rule and still whistle, radiate or ripple because its
// input capacitor sits two centimetres from the chip. These are warnings: the
// limits are rules of thumb from the layout sections of such chips' datasheets,
// set where a layout is clearly poor rather than where it stops being ideal.
import type { Project, Violation } from './types';
import { outlineToPoly, pointInPoly } from './geom';
import { primGap, primPointGap } from './shapes';
import { candidatePairs, copperItems, type CopperItem, courtyardBBox, sharesLayer } from './board';
import { pointInFill, zoneFills } from './zones';
import { carried, netCopper } from './flow';
import { findSwitchers, type Switcher } from './switcher';
import { findFootprint } from '../library';

/** Gap from the capacitor to the two pins its current flows through, both added up, mm. */
const LOOP_MAX = 7;
/** Gap from the chip to the other parts on its switch node, and from the feedback pin to its resistors, mm. */
const NEAR_MAX = 6;
/** Total track length of a switch node, mm. */
const SWITCH_TRACK_MAX = 20;
/** A feedback track closer than NOISY mm to a switch node for longer than NOISY_RUN mm picks up its edges. */
const NOISY = 0.8, NOISY_RUN = 1.5;
/** Narrower than THIN mm, a track is no place for a converter's current, except for a short stretch beside a pad. */
const THIN = 0.4, THIN_RUN = 3;
const BULK = 0.9e-6;

const mm = (v: number): string => `${v.toFixed(1)} mm`;

/**
 * A via through which a switch node changes layer: the switched current comes to it on one layer and leaves it
 * on another, on its way between the pads of the parts it goes through. Or the node's copper wanders off from
 * it and ends at no pad, which is as bad.
 *
 * Not a via on a branch that leads from the node to some other pad and no further, which is how the capacitor a
 * chip makes its gate supply with is joined, or a test point: such a branch carries pulses of charge and none
 * of the switched current, and it is so whether its via stands on the branch or on the node's own wide copper.
 * (Told by the ways there are from the via, no two through the same place, and not by cutting leaves off: a via
 * beside a pad with a stub to it makes a ring that has no leaf.)
 */
function viaOnTheWay(project: Project, net: string, items: CopperItem[], power: string[]): CopperItem | undefined {
  const g = netCopper(project, net, items);
  const pads = g.places.map((pl, i) => (pl.item?.kind === 'pad' ? i : -1)).filter((i) => i >= 0);
  const live = new Set(pads.filter((i) => power.some((ref) => g.places[i].item!.label.startsWith(`${ref}.`))));
  /** How many ways lead from some places to others, no two through the same place and none through those shut. */
  const ways = (from: number[], to: number[], shut: number[] = []): number =>
    carried({ net, at: g.at, places: g.places.map((pl, i) => ({ ...pl, amps: shut.includes(i) ? 0 : 1 })) }, from, to).amps;
  const layersOf = (i: number): string[] => g.places[i].item?.layers ?? [project.board.zones.find((z) => z.id === g.places[i].pour?.zone)?.layer ?? ''];
  const sameLayer = (a: number, b: number): boolean => layersOf(a).length === 1 && layersOf(b).length === 1 && layersOf(a)[0] === layersOf(b)[0];
  /**
   * Whether two things that touch the via lead on to the current's pads by ways of their own, each to another
   * pad. One that is such a pad is there already; the other then has to get to another one without it.
   */
  const bothLead = (v: number, a: number, b: number): boolean => {
    const own = [a, b].filter((x) => live.has(x)), rest = [a, b].filter((x) => !live.has(x));
    return own.length + (rest.length ? ways(rest, [...live].filter((k) => k !== v && !own.includes(k)), [v, ...own]) : 0) >= 2;
  };
  return g.places.find((pl, v) => {
    if (pl.item?.kind !== 'via') return false;
    const around = pl.next;
    // Copper that goes on from it and leads to no pad: the node gone astray. (A via that nothing goes on from
    // takes nothing anywhere: the rule check calls it loose.)
    const astray = (n: number): boolean => ways([n], pads, [v]) < 1;
    return around.some(astray) || around.some((a, i) => around.slice(i + 1).some((b) => !sameLayer(a, b) && bothLead(v, a, b)));
  })?.item ?? undefined;
}

export function switcherProblems(project: Project, items: CopperItem[] = copperItems(project)): Violation[] {
  const switchers = findSwitchers(project);
  if (!switchers.length) return [];
  const outline = outlineToPoly(project.board.outline, 0.05);
  const placed = new Set(project.board.components.filter((c) => pointInPoly(c.x, c.y, outline)).map((c) => c.ref));
  const pads = new Map<string, CopperItem[]>();
  for (const it of items) if (it.kind === 'pad') pads.set(it.label, [...(pads.get(it.label) ?? []), it]);
  // A regulator still parked beside the board has no layout to judge yet.
  return switchers.filter((s) => placed.has(s.chip) && placed.has(s.inductor)).flatMap((s) => check(project, s, items, pads, placed));
}

function check(project: Project, s: Switcher, items: CopperItem[], pads: Map<string, CopperItem[]>, placed: Set<string>): Violation[] {
  const { board } = project;
  const out: Violation[] = [];
  const idOf = new Map(board.components.map((c) => [c.ref, c.id]));
  const ids = (...refs: string[]): string[] => refs.map((r) => idOf.get(r)!).filter(Boolean);
  const padsOf = (ref: string, numbers: string[]): CopperItem[] => numbers.flatMap((n) => pads.get(`${ref}.${n}`) ?? []);
  const gap = (a: CopperItem[], b: CopperItem[]): number => Math.min(Infinity, ...a.flatMap((p) => b.map((q) => primGap(p.prim, q.prim))));
  const warn = (code: string, message: string, at: { x: number; y: number } | undefined, refs: string[], layer?: CopperItem['layers'][number]): void => {
    out.push({ severity: 'warning', code, message, ...(at ? { x: at.x, y: at.y } : {}), ...(layer ? { layer } : {}), ids: ids(...refs) });
  };
  const chipPads = (net: string): CopperItem[] => items.filter((i) => i.kind === 'pad' && i.net === net && i.label.startsWith(`${s.chip}.`));
  const partPads = (ref: string, net: string): CopperItem[] => items.filter((i) => i.kind === 'pad' && i.net === net && i.label.startsWith(`${ref}.`));

  // ---- the capacitor that feeds the chopped current
  for (const h of s.hot) {
    const supply = padsOf(h.at.ref, h.at.pads), ground = padsOf(h.ground.ref, h.ground.pads);
    const near = h.caps
      .filter((c) => c.farads > BULK && placed.has(c.ref))
      .map((c) => ({ c, a: gap(padsOf(c.ref, [c.pad]), supply), b: gap(padsOf(c.ref, [c.groundPad]), ground) }))
      .sort((p, q) => p.a + p.b - (q.a + q.b))[0];
    if (!near || near.a + near.b <= LOOP_MAX) continue;
    const pin = (p: typeof h.at): string => `${p.ref}.${p.pads[0]}`;
    warn('hot-loop', `${near.c.ref}, the closest large capacitor on ${h.net}, is ${mm(near.a)} from ${pin(h.at)} and its ground side ${mm(near.b)} from ${pin(h.ground)}. ${s.chip} switches the current in that loop on and off, so it makes noise by its size: put the capacitor right at both pins. The two distances come to ${mm(near.a + near.b)} together, and the check is content from ${LOOP_MAX} mm down`,
      supply[0], [near.c.ref, h.at.ref]);
  }

  // ---- the switch node
  for (const net of s.switchNets) {
    const pin = chipPads(net);
    const far = [s.inductor, s.diode].filter((r): r is string => !!r && placed.has(r)).map((ref) => ({ ref, d: gap(pin, partPads(ref, net)) })).filter((q) => q.d < Infinity && q.d > NEAR_MAX).sort((a, b) => b.d - a.d)[0];
    const tracks = items.filter((i) => i.kind === 'track' && i.net === net);
    const length = tracks.reduce((a, t) => a + Math.hypot(t.prim.pts[2] - t.prim.pts[0], t.prim.pts[3] - t.prim.pts[1]), 0);
    const via = viaOnTheWay(project, net, items, [s.chip, s.inductor, s.diode].filter((r): r is string => !!r));
    if (far) warn('switch-node', `${far.ref} is ${mm(far.d)} from ${pin[0].label}. The net between them (${net}) swings between supply and ground at every switching edge and should be short: move ${far.ref} next to the chip`, pin[0], [far.ref, s.chip]);
    else if (length > SWITCH_TRACK_MAX) warn('switch-node', `The tracks of ${net} add up to ${mm(length)}. This net swings between supply and ground at every switching edge and should be short`, tracks[0], [s.chip], tracks[0].layers[0]);
    if (via) warn('switch-node', `${net} changes layer through a via. The switch node should stay on one side of the board, over unbroken ground`, via, [s.chip]);
  }

  // ---- the feedback net
  if (s.feedback) {
    const { net, parts } = s.feedback;
    const pin = chipPads(net);
    const d = Math.min(Infinity, ...parts.filter((r) => placed.has(r)).map((r) => gap(pin, partPads(r, net))));
    if (pin.length && d < Infinity && d > NEAR_MAX) warn('feedback', `The nearest feedback part is ${mm(d)} from ${pin[0].label}. That pin is sensitive, so ${parts.filter((r) => /^R/i.test(r)).join(' and ')} belong right beside it`, pin[0], [s.chip, ...parts]);
    const loud = items.filter((i) => s.switchNets.includes(i.net) && !i.label.startsWith(`${s.chip}.`));
    const coil = board.components.find((c) => c.ref === s.inductor)!;
    const under = courtyardBBox(coil, findFootprint(project, coil.footprintId));
    let run = 0;
    let worst: CopperItem | undefined;
    for (const t of items) {
      if (t.kind !== 'track' || t.net !== net) continue;
      const [x1, y1, x2, y2] = t.prim.pts;
      const len = Math.hypot(x2 - x1, y2 - y1), n = Math.max(1, Math.ceil(len / 0.25));
      for (let k = 0; k < n; k++) {
        const x = x1 + ((x2 - x1) * (k + 0.5)) / n, y = y1 + ((y2 - y1) * (k + 0.5)) / n;
        if (!(x > under.x1 && x < under.x2 && y > under.y1 && y < under.y2) && !loud.some((l) => primPointGap(l.prim, x, y) - t.prim.r < NOISY)) continue;
        run += len / n;
        worst ??= t;
      }
    }
    if (worst && run > NOISY_RUN) warn('feedback', `The feedback track (${net}) runs ${mm(run)} beside the switch node or below ${s.inductor} and will pick up its noise. Lead it round the other side of the chip`, worst, [s.chip], worst.layers[0]);
  }

  // ---- copper for the current
  if (!board.tracks.length) return out;
  const ends: { net: string; from: CopperItem[]; to: CopperItem[] }[] = [];
  const nearest = (from: CopperItem[], to: CopperItem[][]): CopperItem[] => to.filter((t) => t.length).sort((a, b) => gap(from, a) - gap(from, b))[0] ?? [];
  for (const net of s.switchNets) ends.push({ net, from: chipPads(net), to: partPads(s.inductor, net) });
  for (const h of s.hot) ends.push({ net: h.net, from: padsOf(h.at.ref, h.at.pads), to: nearest(padsOf(h.at.ref, h.at.pads), h.caps.filter((c) => c.farads > BULK).map((c) => padsOf(c.ref, [c.pad]))) });
  if (s.smooth) {
    const coil = padsOf(s.inductor, [s.smooth.pad]);
    ends.push({ net: s.smooth.net, from: coil, to: nearest(coil, s.smooth.caps.filter((c) => c.farads > BULK).map((c) => padsOf(c.ref, [c.pad]))) });
  }
  // Where the current enters and leaves the board.
  const source = (net: string): CopperItem[] => (s.smooth?.net === net ? padsOf(s.inductor, [s.smooth.pad]) : s.hot.filter((h) => h.net === net).flatMap((h) => padsOf(h.at.ref, h.at.pads)));
  for (const net of [s.input, s.output]) {
    for (const c of board.components) if (/^(J|P|CN|CON|USB|USBC|X|F|FB)\d/i.test(c.ref) && placed.has(c.ref)) ends.push({ net, from: source(net), to: partPads(c.ref, net) });
  }
  const thin = thinRun(project, items);
  const said = new Set<string>();
  for (const e of ends) {
    // A width chosen by the person for this net is their decision.
    if (board.rules.netWidths?.[e.net] !== undefined || !e.from.length || !e.to.length || said.has(e.net)) continue;
    const r = thin(e.net, e.from, e.to);
    if (!r || r.length <= THIN_RUN) continue;
    said.add(e.net);
    warn('thin-power', `${e.from[0].label} and ${e.to[0].label} are joined by ${mm(r.length)} of track only ${r.width.toFixed(2)} mm wide, and this is where the regulator's current flows. Make ${e.net} at least ${THIN} mm wide, better 0.8 mm`, r.at, [s.chip], r.at.layers[0]);
  }
  const fills = zoneFills(project);
  if (!board.zones.some((z) => z.net === s.ground && (fills.get(z.id) ?? []).length)) {
    warn('ground-plane', `${s.chip} is a switching regulator and there is no copper pour on ${s.ground}. Its return currents need a plane: add a ${s.ground} pour, at least on the side opposite the chip`, chipPads(s.ground)[0], [s.chip]);
  }
  return out;
}

/**
 * Finds the widest way through the copper of a net from one pad to another: how
 * much thin track has to be crossed even on the best path. Null when the two are
 * not joined at all. Pours and pads count as wide.
 */
function thinRun(project: Project, items: CopperItem[]) {
  const graphs = new Map<string, { nodes: CopperItem[]; next: number[][] }>();
  const build = (net: string) => {
    const nodes = items.filter((i) => i.net === net);
    const index = new Map(nodes.map((n, i) => [n, i]));
    const next: number[][] = nodes.map(() => []);
    candidatePairs(nodes, 0.01, (a, b) => {
      if (!sharesLayer(a, b) || primGap(a.prim, b.prim) > 0.005) return;
      next[index.get(a)!].push(index.get(b)!);
      next[index.get(b)!].push(index.get(a)!);
    });
    // Everything in one island of a pour is joined by it.
    const fills = project.board.zones.length ? zoneFills(project) : null;
    for (const z of project.board.zones) {
      if (z.net !== net) continue;
      const islands = new Map<number, number[]>();
      nodes.forEach((n, i) => {
        if (!n.layers.includes(z.layer)) return;
        const k = pointInFill(fills?.get(z.id) ?? [], n.x, n.y);
        if (k >= 0) islands.set(k, [...(islands.get(k) ?? []), i]);
      });
      for (const isle of islands.values()) {
        for (const i of isle.slice(1)) {
          next[isle[0]].push(i);
          next[i].push(isle[0]);
        }
      }
    }
    return { nodes, next };
  };
  return (net: string, from: CopperItem[], to: CopperItem[]): { length: number; width: number; at: CopperItem } | null => {
    let g = graphs.get(net);
    if (!g) graphs.set(net, (g = build(net)));
    const { nodes, next } = g;
    const isThin = (n: CopperItem): boolean => n.kind === 'track' && 2 * n.prim.r < THIN - 1e-6;
    const cost = (n: CopperItem): number => (isThin(n) ? Math.hypot(n.prim.pts[2] - n.prim.pts[0], n.prim.pts[3] - n.prim.pts[1]) : 0);
    const dist = nodes.map(() => Infinity), back = nodes.map(() => -1), done = nodes.map(() => false);
    for (const f of from) dist[nodes.indexOf(f)] = 0;
    for (;;) {
      let i = -1;
      for (let k = 0; k < nodes.length; k++) if (!done[k] && dist[k] < Infinity && (i < 0 || dist[k] < dist[i])) i = k;
      if (i < 0) return null;
      done[i] = true;
      if (to.includes(nodes[i])) {
        const thin: CopperItem[] = [];
        for (let k = i; k >= 0; k = back[k]) if (isThin(nodes[k])) thin.push(nodes[k]);
        if (!thin.length) return { length: 0, width: THIN, at: nodes[i] };
        return { length: dist[i], width: Math.min(...thin.map((t) => 2 * t.prim.r)), at: thin.reduce((a, t) => (cost(t) > cost(a) ? t : a)) };
      }
      for (const k of next[i]) {
        const d = dist[i] + cost(nodes[k]);
        if (d < dist[k]) {
          dist[k] = d;
          back[k] = i;
        }
      }
    }
  };
}
