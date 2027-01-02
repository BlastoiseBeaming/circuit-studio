// More of the assistant's tools for copper laid by hand: what copper there is between two pins
// and what it carries, a track or via changed where it lies, a point of the copper moved, and
// several vias put down at once. Like the tools of routeTools.ts they change nothing that the
// hand routing of the editor or the rule check would refuse, and say what is in the way instead.
import type Anthropic from '@anthropic-ai/sdk';
import type { CopperLayer, Project, Track, Via } from '../core/types';
import { analyzeConnectivity, copperItems, type CopperItem } from '../core/board';
import { boardHoles, runDrc, viasInPads } from '../core/drc';
import { BIG_PIECE, bestWay, carried, netCopper, type NetCopper, throughPour, withPourWidths } from '../core/flow';
import { currentParts, groundParts, LEEWAY, narrowPlace, thinTracks, trackWidthOf } from '../core/heat';
import { isGroundNetName } from '../core/build';
import { trackAmps, viaAmps, widthOn } from '../core/ampacity';
import { copperLayers, type Prim, primGap, trackPrim, viaPrim } from '../core/shapes';
import { narrowestBetween, zoneFills } from '../core/zones';
import { doc } from '../core/store';
import { uid } from '../core/ids';
import { inTheWay, tooNear } from '../pcb/handRoute';
import { viaSites } from '../pcb/room';
import { heatPad, roomOn, VIA_GAP, viaSpots } from '../pcb/powerCopper';
import { edit, type Handler, type Input, num, obj, str, ToolError, withPlace } from './toolkit';
import { knownNet, openOf, padsNamed, restsOn } from './routeTools';

/** Names or ids in a list of an answer, at most. */
const MOST = 12;
/** Vias in one call, at most. */
const MOST_VIAS = 40;
/** Two ends of copper are at one point when they are no further apart than this, mm. */
const JOINED = 0.01;
/** How far beyond a pad a via that is asked for beside it may stand when the places right beside it are taken, mm. */
const FURTHER = 1.2;
/** A via moved no further than this, mm, is joined to where it stood by a short piece when its tracks cannot come along. */
const BRIDGED = 1.5;
/** A pour of more corners than this is not measured for its narrowest place: it would take seconds. */
const MEASURED = 20000;

export const COPPER_TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: 'copper_between',
    description: 'Follow the copper from one pad to another pad of the same net and say what it is made of and what it carries: the way that carries most, piece by piece (tracks with layer, width, length and ids, vias, pads, and pours with how wide they are at their narrowest on the way and how much copper they have across by all the ways round their holes together; a piece that lies on a pad, or beside the way, is not on it and is not listed), what that way carries by itself, what all ways together carry (ways side by side add up, and no one way carries more than all of them), and the place that holds the current back, with what would clear it: a track, vias, or a pour where it has too little copper across, as check_board judges it. A piece marked short_at_a_pad carries more than a track of its width would: it is short and ends on a pad, which takes its heat. Use it when check_board says copper is too thin for its current, to see where; before and after widening something; and to ask about a copper area again. On a ground net it holds the copper to what comes back through the two parts, as check_board does, where that is known. Where the copper is too thin it says whether check_board warns about the net as well: the check judges the copper between the pads a current goes through for certain, which the two asked about need not be. Where the two are not joined it says what each is joined to. It changes nothing.',
    input_schema: obj({
      from: str('Pad to start at, e.g. "J1.1"'),
      to: str('Pad to end at, e.g. "U3.8"'),
      amps: num('Current to hold the copper against, in A. Default: what is stated for the net (set_net_current)'),
    }, ['from', 'to']),
  },
  {
    name: 'change_copper',
    description: 'Change tracks and vias where they lie, without removing and drawing them again: the width of one or several pieces of track (copper_between gives the ids of a whole run), or the diameter and drill of vias. Nothing is changed if any of them would then touch another net, come nearer to it than the clearance, or break another rule: the answer says which piece and what is in the way.',
    input_schema: obj({
      ids: { type: 'array', items: { type: 'string' }, description: 'Ids of the track pieces and vias to change' },
      width: num('New width in mm for the tracks among them'),
      diameter: num('New pad diameter in mm for the vias among them'),
      drill: num('New hole diameter in mm for the vias among them'),
    }, ['ids']),
  },
  {
    name: 'move_copper',
    description: 'Move a via, or one end of a piece of track, to another point. What else of the same net ends at the old point comes along (the pieces that meet in a corner, the tracks that end on a via), so the copper stays joined; with alone only the one thing moves. A via moved a short way whose tracks cannot come along (a long one would swing into something) is joined to where it stood by a short piece on each of their layers instead, and the answer says so; of a via it also says whether its hole is clear of the solder pads now, which is what takes it off a pad for check_board. Nothing is moved if the copper would then touch another net, come too near it, or break another rule. A pad does not move: an end taken off a pad leaves that connection open, and the answer says so.',
    input_schema: obj({
      id: str('Id of the via or the piece of track'),
      end: { type: 'string', enum: ['start', 'end'], description: 'For a track: which of its ends, as look_at_board lists them (from is the start, to the end)' },
      x: num('X of the new point in mm'),
      y: num('Y of the new point in mm'),
      alone: { type: 'boolean', description: 'Move only this, and leave what meets it where it is' },
    }, ['id', 'x', 'y']),
  },
  {
    name: 'place_vias',
    description: 'Put several vias down in one go. Either at points you give, or beside a solder pad: then the places are found for you, as near the pad as there is room (inside it where it is a large pad for heat), each joined to the pad by a short track, which is what a pad that carries amps into a pour or onto another layer needs; where nothing is free right beside it, a little further off, or between it and the next pad of its net with the hole clear of the solder. Each via is placed only where it keeps every rule; those that cannot be are named with what is in the way, and the others are placed all the same.',
    input_schema: obj({
      points: { type: 'array', items: { type: 'number' }, description: 'Where the vias go, as a flat list x1, y1, x2, y2, ... in mm. Needs net' },
      net: str('Net of the vias. Not needed with beside'),
      beside: str('Instead of points: a solder pad to give vias of its own, e.g. "Q1.2"'),
      count: num('With beside: how many. Default 2, at most 12'),
      diameter: num('Pad diameter in mm, for these vias only. Default: the board rule'),
      drill: num('Hole diameter in mm, for these vias only. Default: the board rule'),
    }),
  },
  {
    name: 'via_room',
    description: 'Find where a via fits near a pad or a point, on every layer at once: a via needs room on all of them, and look_at_board shows one. Answers with the places there are, the nearest first, each with how much room it has to spare and, asked at a pad, whether a straight track from the pad reaches it; places whose hole would be in a solder pad come last and are marked. Where none fits it says where one comes nearest to fitting, by how much it falls short, and what is in the way on which layer, with its id. Asked about a point, it also says what stands in the way at that very point. To move a via that is there (off a solder pad, say) give its id as moving: it is then not in its own way, and each place says how move_copper gets the via there: with what ends on it coming along, by a short piece from where it stands, or not at all (then the tracks have to be laid anew from there). Use it before route_track with via_at_end, place_via and move_copper instead of trying places one by one, and when autoroute or look_at_board says an end is boxed in. It changes nothing.',
    input_schema: obj({
      at: str('A pad to look round, e.g. "U3.14": the via is of its net'),
      x: num('Instead of at: X of the point in mm. Needs net'),
      y: num('Instead of at: Y of the point in mm'),
      net: str('Net of the via. Not needed with at or moving'),
      moving: str('Id of a via that is to be moved (off a solder pad, say): it is not counted as being in its own way, and without at, x and y the places are looked for round where it stands'),
      radius: num('How far from the pad or point to look, in mm. Default 1.5, at most 5'),
      diameter: num('Pad diameter of the via in mm. Default: the board rule'),
      drill: num('Hole diameter of the via in mm. Default: the board rule'),
    }),
  },
];

const um = (v: number): number => Math.round(v * 1000) / 1000;
const mm = (v: number): number => Math.round(v * 100) / 100;
const strings = (v: unknown): string[] => (Array.isArray(v) ? (v as unknown[]).map((s) => String(s).trim()).filter(Boolean) : []);
const few = (list: string[]): string[] => (list.length > MOST ? [...list.slice(0, MOST), `and ${list.length - MOST} more`] : list);
const unique = <T,>(list: T[]): T[] => [...new Set(list)];
const at = (it: { x: number; y: number }): [number, number] => [um(it.x), um(it.y)];
/** A current for an answer: two figures are all that is known of it. */
const amps = (a: number): number => Number(a.toPrecision(2));
/**
 * What a piece of copper carries, for an answer. A piece a fraction of a millimetre long between two pads comes
 * out at hundreds of amperes by the rule for short necks: true as far as the rule goes, and a figure nobody
 * should build on.
 */
const shown = (a: number): number | string => (!Number.isFinite(a) ? 'any current' : a >= 100 ? '100 or more' : amps(a));

/**
 * What the rule check has against a board after a change that it did not have before it, of the
 * errors that name one of the pieces changed. (A piece that broke a rule already is not made the
 * reason for refusing a change that has nothing to do with it.)
 */
function newErrors(before: Project | null, next: Project, ids: Set<string>): { errors: string[]; warnings: string[] } {
  const named = (p: Project) => runDrc(p).filter((v) => v.code !== 'unrouted' && v.ids?.some((id) => ids.has(id)));
  const was = new Set(before ? named(before).map((v) => v.message) : []);
  const found = named(next).filter((v) => !was.has(v.message));
  return { errors: unique(found.filter((v) => v.severity === 'error').map((v) => v.message)), warnings: unique(found.filter((v) => v.severity === 'warning' && !v.accepted).map(withPlace)).slice(0, 6) };
}

/** The size of new vias: the board's rule, or what was asked for where that can be made. */
function viaSize(p: Project, input: Input): { dia: number; drill: number } {
  const rules = p.board.rules;
  const dia = input.diameter === undefined ? rules.viaDia : Number(input.diameter), drill = input.drill === undefined ? rules.viaDrill : Number(input.drill);
  ringed(p, dia, drill);
  return { dia, drill };
}
function ringed(p: Project, dia: number, drill: number): void {
  const rules = p.board.rules;
  if (!(drill >= rules.minDrill - 1e-9 && drill <= 3)) throw new ToolError(`drill must be between ${rules.minDrill} and 3 mm.`);
  if (!((dia - drill) / 2 >= rules.minAnnular - 1e-9 && dia <= 6)) throw new ToolError(`A ${drill} mm hole needs a diameter of at least ${mm(drill + 2 * rules.minAnnular)} mm (a copper ring of ${rules.minAnnular} mm round it), and at most 6 mm.`);
}

/** The pads that a set of places of a net's copper hangs together with. */
function padsReached(g: NetCopper, from: number[]): string[] {
  const seen = new Uint8Array(g.places.length), todo = [...from];
  for (const i of from) seen[i] = 1;
  while (todo.length) for (const k of g.places[todo.pop()!].next) if (!seen[k]) (seen[k] = 1, todo.push(k));
  return unique(g.places.filter((pl, i) => seen[i] && pl.item?.kind === 'pad').map((pl) => pl.item!.label));
}

export const copperHandlers: Record<string, Handler> = {
  copper_between(input) {
    const p = doc.get();
    const { rules } = p.board;
    const items = copperItems(p);
    const fromName = String(input.from ?? '').trim(), toName = String(input.to ?? '').trim();
    const from = padsNamed(p, items, fromName), to = padsNamed(p, items, toName);
    if (fromName === toName) throw new ToolError('from and to are the same pad.');
    const net = from[0].net;
    if (!net) throw new ToolError(`${fromName} is not connected to anything in the schematic, so no copper leads from it.`);
    if (to[0].net !== net) throw new ToolError(`${fromName} is on ${net} and ${toName} on ${to[0].net || 'no net'}: no copper should lead from the one to the other.`);
    const stated = rules.netCurrents?.[net];
    let asked = input.amps === undefined ? stated : Number(input.amps);
    if (asked !== undefined && !(asked > 0 && asked <= 1000)) throw new ToolError('amps is the current to hold the copper against: more than 0, in A.');
    // On ground nothing is stated: what the board check holds the copper to is what comes back through the two parts.
    const labels = new Set([...from, ...to].map((it) => it.label));
    const returning = asked === undefined && isGroundNetName(net) ? (groundParts(p, items).find((q) => q.net === net)?.parts ?? []).filter((q) => q.pins.some((l) => labels.has(l))) : [];
    if (returning.length) asked = Math.max(...returning.map((q) => q.amps));

    const g = netCopper(p, net, items);
    const a = from.map((it) => g.at.get(it)!), b = to.map((it) => g.at.get(it)!);
    // With the pours looked into, as the board check does: the way, what it carries and what all ways carry are
    // figures of one and the same copper. (A pour that carries anything made a way through it look better than
    // all the ways together.)
    const fills = zoneFills(p);
    const fine = withPourWidths(p, g, asked ?? 0, [...from, ...to]);
    const way = bestWay(fine, a, b);
    if (!way) {
      const open = analyzeConnectivity(p, items).ratsnest.filter((r) => r.net === net);
      return {
        net, from: fromName, to: toName, joined: false,
        from_is_joined_to: few(padsReached(g, a).filter((l) => l !== fromName)),
        to_is_joined_to: few(padsReached(g, b).filter((l) => l !== toName)),
        open_connections_of_net: open.slice(0, MOST).map((r) => `${r.from} to ${r.to}`),
        note: 'No copper leads from the one to the other yet. Close an open connection of the net between the two lots (route_track, place_via, add_copper_area, autoroute).',
      };
    }

    // The way piece by piece: tracks that follow each other on a layer at one width are one run, and the places
    // of one piece of a pour that follow each other are that pour once.
    const steps: Record<string, unknown>[] = [];
    /** What the way carries, piece for piece in a row: its thinnest. */
    let chain = Infinity;
    let run: { layer: CopperLayer; width: number; length: number; ids: string[]; amps: number } | null = null;
    const flush = (): void => {
      // A short run at a pad carries far more than a track of its width: the pad takes its heat. Said where it
      // makes half as much again, or the figure would not be believed.
      const short = run && run.amps > trackAmps(rules, run.layer, run.width) * 1.5;
      if (run) steps.push({ track: { layer: run.layer, width_mm: mm(run.width), length_mm: mm(run.length), pieces: run.ids.length, ids: few(run.ids), carries_a: shown(run.amps), ...(short ? { short_at_a_pad: true } : {}) } });
      run = null;
    };
    const samePour = (x: number, y: number): boolean => !fine.places[x].item && !fine.places[y].item && fine.places[x].pour!.zone === fine.places[y].pour!.zone && fine.places[x].pour!.piece === fine.places[y].pour!.piece;
    for (let k = 0; k < way.places.length; k++) {
      const i = way.places[k], pl = fine.places[i], it = pl.item;
      if (it?.kind === 'track') {
        const width = 2 * it.prim.r, length = Math.hypot(it.prim.pts[2] - it.prim.pts[0], it.prim.pts[3] - it.prim.pts[1]);
        chain = Math.min(chain, pl.amps);
        // Two pieces that follow each other are on one layer: what tells a run from the next is the width.
        if (run && Math.abs(run.width - width) < 1e-6) {
          run.length += length;
          run.ids.push(it.id);
          run.amps = Math.min(run.amps, pl.amps);
        } else {
          flush();
          run = { layer: it.layers[0], width, length, ids: [it.id], amps: pl.amps };
        }
        continue;
      }
      flush();
      if (it?.kind === 'pad') steps.push({ pad: it.label, on: it.layers.length > 1 ? 'all layers' : it.layers[0] });
      else if (it) {
        chain = Math.min(chain, pl.amps);
        steps.push({ via: it.id, at: at(it), size: `${mm(2 * it.prim.r)}/${it.drill ?? rules.viaDrill}`, carries_a: shown(pl.amps) });
      } else {
        // A piece of a pour, from what comes before it on the way to what comes after.
        let last = k;
        while (last + 1 < way.places.length && samePour(i, way.places[last + 1])) last++;
        const before = way.places[k - 1], after = way.places[last + 1];
        const zone = p.board.zones.find((z) => z.id === pl.pour!.zone)!, region = (fills.get(zone.id) ?? [])[pl.pour!.piece];
        const corners = region.reduce((n, ring) => n + ring.length / 2, 0);
        const step: Record<string, unknown> = { pour: zone.net, id: zone.id, layer: zone.layer };
        if (asked) {
          // How wide it is at its narrowest on this way, as the check took it apart, and what it carries from the
          // one to the other by all the ways round its holes, a short pinch for more than a long strip of its width.
          const necks = way.places.slice(k, last + 1).map((q) => fine.places[q].neck).filter((q) => !!q);
          const wide = Math.ceil(widthOn(rules, zone.layer, asked) * 20 - 1e-9) / 20;
          step.narrowest_mm = necks.length ? Math.floor(Math.min(...necks.map((q) => q!.width)) * 20 + 1e-9) / 20
            : corners > BIG_PIECE ? `${wide} or more round the two pads; a pour this large is not looked into further away` : `${wide} or more`;
          const through = throughPour(fine, pl.pour!, [before], [after]);
          chain = Math.min(chain, through);
          step.carries_a = shown(through);
        } else if (corners > MEASURED) step.narrowest_mm = 'not measured: the pour is too large a shape';
        else {
          const ends = [fine.places[before].item, fine.places[after].item].filter((q): q is CopperItem => !!q).map((q): Prim => q.prim);
          const got = narrowestBetween(region, ends, 3);
          step.narrowest_mm = got.apart.length ? Math.floor(got.width * 20 + 1e-9) / 20 : '3 or more';
        }
        steps.push(step);
        k = last;
      }
    }
    flush();

    // What gets across by every way at once, and where it is held back.
    const all = carried(fine, a, b);
    const free = !Number.isFinite(all.amps);
    // What one way carries is its thinnest place: never more than all ways together, which go through the same places.
    const alone = chain;
    const thin = free ? null : narrowPlace(p, fine, all.narrow, asked ?? all.amps);
    /**
     * Why the check says nothing of these two where the copper between them falls short of the net's current: said
     * as it is. `none` is what the check does say: nothing about the net, or something about another place of it.
     */
    const silent = (want: number, none: string): string => {
      // The parts the check holds the copper of this net to, each with its pads on the net and what goes through it.
      const parts = isGroundNetName(net)
        ? (groundParts(p, items).find((q) => q.net === net)?.parts ?? []).map((q) => ({ ref: q.ref.replace(/\+/g, ', '), pads: q.pins, amps: q.amps }))
        : (currentParts(p, items).find((q) => q.net === net)?.parts ?? []).map((q) => ({ ref: q.ref, pads: q.pins.map((n) => `${q.ref}.${n}`), amps: q.amps }));
      const of = (list: CopperItem[]) => parts.find((q) => list.some((it) => q.pads.includes(it.label)));
      const A = of(from), B = of(to);
      if (!A || !B) return `${none}: it judges the copper between the pads a current goes through for certain, and does not count both of these among them. If the current does go this way, mend it all the same; set_pin_use says of a pin that it carries the current.`;
      if (A === B) return `${none}: the two are pins of ${A.ref}, which share what goes through it, and the check holds the copper from one pin of a part to another to nothing.`;
      // Several pins of a part share its current: the check holds the copper to all of them together to it.
      const q = [A, B].find((t) => new Set(t.pads).size > 1);
      if (q) {
        const pins = [...new Set(q.pads)];
        return `${none}: ${q.ref} is on ${net} by ${pins.length} pins (${pins.slice(0, 6).join(', ')}), which share the ${amps(q.amps)} A that go through it. The check holds the copper to all of them together to that, and other copper carries the rest to the other${pins.length > 2 ? 's' : ''}; to one pin alone that is about ${amps(q.amps / pins.length)} A.`;
      }
      const need = Math.min(want, A.amps, B.amps);
      if (need < want) return `${none}: what goes through ${A.amps <= B.amps ? A.ref : B.ref} is ${amps(need)} A of the net's ${amps(want)}, which is what the check holds the copper between these two to, and for that it is enough.`;
      return `${none}: it counts every way the current has between all the parts it goes through, and other copper than what lies between these two carries what is missing here.`;
    };
    const says = ((): string | undefined => {
      if (!asked) return steps.some((q) => 'pour' in q) ? `No current is stated for ${net}, so its pours were taken to carry anything. Give amps to have them looked into.` : undefined;
      const what = returning.length
        ? `${asked} A come back through ${[...new Set(returning.map((q) => q.ref.replace(/\+/g, ', ')))].join(' and ')}, which is what check_board holds the copper of ${net} to there`
        : `${asked} A ${input.amps === undefined ? `are stated for ${net}` : 'were asked about'}`;
      if (free) return `${what}. Nothing but pads and pours lies between the two, and the pour has the copper across for that current everywhere between them.`;
      if (all.amps >= asked) return `${what}, and the copper between the two is good for about ${amps(all.amps)} A: enough.`;
      if (all.amps * LEEWAY >= asked) return `${what}, and the copper between the two is good for about ${amps(all.amps)} A: a little short, within what the board check lets pass (it speaks up at twice the warming that is aimed at).`;
      // Whether the check says so too: it holds the copper to a current between the pads that current goes through
      // for certain, which these two need not be. What is said here is said of these two whatever the check does.
      // (It used to say "and check_board says so" of ground pads that the check never looked at.)
      // And where it warns about the net, whether of copper between these two or of another place: its warnings name
      // the narrow place (one of them, where several in a row are as narrow).
      const between = new Set([...(thin?.ids ?? []), ...way.places.flatMap((i) => fine.places[i].item?.id ?? fine.places[i].pour?.zone ?? [])]);
      const warnings = thinTracks(p, items, net), here = warnings.some((v) => v.ids?.some((id) => between.has(id)));
      return `${what}, and the copper between the two is good for about ${amps(all.amps)} A: too thin for that. ${here
        ? `check_board warns about ${net} too.`
        : silent(asked, warnings.length ? `check_board warns about ${net}, but of another place, and says nothing of this one` : `check_board has no warning about ${net}`)}`;
    })();
    return {
      net, from: fromName, to: toName, joined: true,
      way: steps,
      length_of_tracks_mm: mm(way.length),
      this_way_carries_a: shown(alone),
      all_ways_together_carry_a: shown(all.amps),
      ...(!free && all.amps > alone * (1 + 1e-9) ? { other_ways: 'There is more copper between the two than this one way: ways side by side add up.' } : {}),
      ...(thin ? { held_back_by: { what: thin.what, ids: few(thin.ids), at: at(thin), layer: all.narrow.every((i) => fine.places[i].item?.kind === 'via') ? 'all layers' : thin.layer, ...(asked && all.amps < asked ? { to_carry_it: thin.fix } : {}) } } : {}),
      ...(asked ? { asked_about_a: asked, enough: free || all.amps * LEEWAY >= asked } : {}),
      ...(says ? { says } : {}),
    };
  },

  change_copper(input, ctx) {
    const p = doc.get();
    const b = p.board, rules = b.rules;
    const ids = unique(strings(input.ids));
    if (!ids.length) throw new ToolError('Give ids: the ids of the track pieces and vias to change (look_at_board, route_track and copper_between give them).');
    const known = new Set([...b.tracks, ...b.vias].map((q) => q.id));
    const bad = ids.filter((id) => !known.has(id));
    if (bad.length) throw new ToolError(`There is no track or via ${bad.map((id) => `"${id}"`).join(', ')} on the board. look_at_board gives the ids of what is there now.`);
    const width = input.width === undefined ? undefined : Number(input.width);
    const dia = input.diameter === undefined ? undefined : Number(input.diameter), drill = input.drill === undefined ? undefined : Number(input.drill);
    if (width === undefined && dia === undefined && drill === undefined) throw new ToolError('Say what to change: width for tracks, diameter and drill for vias.');
    const tracks = b.tracks.filter((t) => ids.includes(t.id)), vias = b.vias.filter((v) => ids.includes(v.id));
    if (width !== undefined && !tracks.length) throw new ToolError('width is for tracks, and none of these ids is a track.');
    if ((dia !== undefined || drill !== undefined) && !vias.length) throw new ToolError('diameter and drill are for vias, and none of these ids is a via.');
    if (width !== undefined && !(width >= rules.minTrackWidth - 1e-9 && width <= 10)) throw new ToolError(`width must be between ${rules.minTrackWidth} mm (the minimum in the design rules) and 10 mm.`);
    const newTracks = width === undefined ? [] : tracks.filter((t) => Math.abs(t.width - width) > 1e-9).map((t): Track => ({ ...t, width }));
    const newVias = dia === undefined && drill === undefined ? [] : vias.map((v): Via => ({ ...v, dia: dia ?? v.dia, drill: drill ?? v.drill })).filter((v, i) => v.dia !== vias[i].dia || v.drill !== vias[i].drill);
    for (const v of newVias) ringed(p, v.dia, v.drill);
    if (!newTracks.length && !newVias.length) throw new ToolError('They are that already: there is nothing to change.');

    const changed = new Set([...newTracks, ...newVias].map((q) => q.id));
    // The quick test looks at other nets only, so the pieces as they were are not in their own way.
    const others = copperItems(p);
    for (const t of newTracks) {
      const hit = inTheWay(others, t.net, [{ prim: trackPrim(t), layers: [t.layer] }], rules.clearance);
      if (hit) throw new ToolError(`Not changed, nothing was changed: at ${width} mm the piece ${t.id} from (${um(t.x1)}, ${um(t.y1)}) to (${um(t.x2)}, ${um(t.y2)}) on ${t.layer} ${tooNear(hit, rules.clearance)}, which is nearest at (${um(hit.x)}, ${um(hit.y)}). Leave that piece out, move what is in the way, or take a width that fits.`);
    }
    for (const v of newVias) {
      const hit = inTheWay(others, v.net, [{ prim: viaPrim(v), layers: 'all' }], rules.clearance);
      if (hit) throw new ToolError(`Not changed, nothing was changed: at ${v.dia} mm the via ${v.id} at (${um(v.x)}, ${um(v.y)}) ${tooNear(hit, rules.clearance)}, which is nearest at (${um(hit.x)}, ${um(hit.y)}).`);
    }
    const put = (board: Project['board']): Project['board'] => ({ ...board, tracks: board.tracks.map((t) => newTracks.find((n) => n.id === t.id) ?? t), vias: board.vias.map((v) => newVias.find((n) => n.id === v.id) ?? v) });
    const next: Project = { ...p, board: put(b) };
    const judged = newErrors(p, next, changed);
    if (judged.errors.length) throw new ToolError(`Not changed, nothing was changed: ${judged.errors.slice(0, 4).join('; ')}.`);
    edit(ctx, (d) => {
      d.board = put(d.board);
    });
    return {
      ...(newTracks.length ? {
        tracks_changed: newTracks.length, width_was: unique(tracks.filter((t) => changed.has(t.id)).map((t) => t.width)).sort((x, y) => x - y), width_now: width,
        a_track_that_wide_carries_a: Object.fromEntries(unique(newTracks.map((t) => t.layer)).map((l) => [l, amps(trackAmps(rules, l, width!))])),
      } : {}),
      ...(newVias.length ? { vias_changed: newVias.length, size_now: unique(newVias.map((v) => `${v.dia}/${v.drill}`)), a_via_like_that_carries_a: amps(viaAmps(Math.min(...newVias.map((v) => v.drill)))) } : {}),
      ...(changed.size < ids.length ? { left_as_they_were: ids.length - changed.size } : {}),
      ...(judged.warnings.length ? { warnings: judged.warnings } : {}),
    };
  },

  move_copper(input, ctx) {
    const p = doc.get();
    const b = p.board, rules = b.rules;
    const id = String(input.id ?? '').trim();
    const x = Number(input.x), y = Number(input.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new ToolError('x and y must be numbers, in mm.');
    const via = b.vias.find((v) => v.id === id), track = b.tracks.find((t) => t.id === id);
    if (!via && !track) throw new ToolError(`There is no track or via "${id}" on the board. look_at_board gives the ids of what is there now.`);
    if (track && input.end !== 'start' && input.end !== 'end') throw new ToolError('For a track say which end: "start" or "end" (look_at_board lists a piece from its start to its end).');
    const net = (via ?? track)!.net;
    const [ox, oy] = via ? [via.x, via.y] : input.end === 'start' ? [track!.x1, track!.y1] : [track!.x2, track!.y2];
    if (Math.hypot(x - ox, y - oy) < 1e-6) throw new ToolError('It is there already.');

    // What ends at the old point: with a via there, the tracks of every layer; without one, those of the track's own layer.
    const here = (px: number, py: number): boolean => Math.hypot(px - ox, py - oy) <= JOINED;
    const hub = via ?? (input.alone ? undefined : b.vias.find((v) => v.net === net && here(v.x, v.y)));
    const along = input.alone ? [] : b.tracks.filter((t) => t.net === net && t.id !== id && (hub || t.layer === track!.layer) && (here(t.x1, t.y1) || here(t.x2, t.y2)));
    const moved = (t: Track, first: boolean, second: boolean): Track => ({ ...t, ...(first ? { x1: x, y1: y } : {}), ...(second ? { x2: x, y2: y } : {}) });
    const newTracks = [
      ...(track ? [moved(track, input.end === 'start', input.end === 'end')] : []),
      ...along.map((t) => moved(t, here(t.x1, t.y1), here(t.x2, t.y2))),
    ];
    const newVias = hub ? [{ ...hub, x, y }] : [];
    const flat = newTracks.find((t) => Math.hypot(t.x2 - t.x1, t.y2 - t.y1) < 1e-6);
    if (flat) throw new ToolError(`Not moved, nothing was changed: the piece ${flat.id} would have no length left. Take it away with remove_copper first, or move to another point.`);

    // The quick test looks at other nets only, so the pieces as they were are not in their own way.
    const others = copperItems(p);
    /** The board with these pieces changed and these added, or in words why it may not be. */
    const tried = (tracksNow: Track[], viasNow: Via[], added: Track[]): { next: Project; warnings: string[]; put: (board: Project['board']) => Project['board'] } | string => {
      for (const t of tracksNow) {
        const hit = inTheWay(others, net, [{ prim: trackPrim(t), layers: [t.layer] }], rules.clearance);
        if (hit) return `the piece ${t.id} from (${um(t.x1)}, ${um(t.y1)}) to (${um(t.x2)}, ${um(t.y2)}) on ${t.layer} ${tooNear(hit, rules.clearance)}, which is nearest at (${um(hit.x)}, ${um(hit.y)})`;
      }
      for (const v of viasNow) {
        const hit = inTheWay(others, net, [{ prim: viaPrim(v), layers: 'all' }], rules.clearance);
        if (hit) return `the via at (${um(x)}, ${um(y)}) ${tooNear(hit, rules.clearance)}, which is nearest at (${um(hit.x)}, ${um(hit.y)}) on ${hit.item.layers.length > 1 ? 'all layers' : hit.item.layers[0]}`;
      }
      const put = (board: Project['board']): Project['board'] => ({ ...board, tracks: [...board.tracks.map((t) => tracksNow.find((n) => n.id === t.id) ?? t), ...added], vias: board.vias.map((v) => viasNow.find((n) => n.id === v.id) ?? v) });
      const next: Project = { ...p, board: put(b) };
      const judged = newErrors(p, next, new Set([...tracksNow, ...viasNow, ...added].map((q) => q.id)));
      if (judged.errors.length) return judged.errors.slice(0, 4).join('; ');
      return { next, warnings: judged.warnings, put };
    };
    let done = tried(newTracks, newVias, []);
    // A via drags whatever ends on it along, and a long piece swings about its far end for a move of a fraction of
    // a millimetre. Where that is what stands in the way, the pieces stay as they are and a short piece on each
    // of their layers joins the old place to the new.
    let bridges: Track[] = [];
    if (typeof done === 'string' && via && Math.hypot(x - ox, y - oy) <= BRIDGED + 1e-9) {
      // What is said when neither will do is why the first did not: that is what the move was asked as.
      const stretched = done;
      bridges = unique(along.map((t) => t.layer)).map((layer): Track => ({ id: uid('t'), net, layer, width: Math.min(via.dia, ...along.filter((t) => t.layer === layer).map((t) => t.width)), x1: ox, y1: oy, x2: x, y2: y }));
      done = tried([], newVias, bridges);
      if (typeof done === 'string') [done, bridges] = [stretched, []];
    }
    if (typeof done === 'string') throw new ToolError(`Not moved, nothing was changed: ${done}. look_at_board there shows what room there is${hub ? '; via_room with moving finds where the via fits' : ''}.`);
    const { next, warnings, put } = done;
    const before = openOf(p, net), now = openOf(next, net);
    edit(ctx, (d) => {
      d.board = put(d.board);
    });
    // Whether the hole of a via that was moved is clear of the solder pads now: what the warning about it asks for.
    const holeIn = hub ? viasInPads(copperItems(next)).find((q) => q.via.id === hub.id)?.pad.label : undefined;
    return {
      moved: { ...(newVias.length ? { via: newVias[0].id } : {}), ...(newTracks.length && !bridges.length ? { track_ends: newTracks.map((t) => t.id) } : {}) },
      net, from: [um(ox), um(oy)], to: [um(x), um(y)],
      ...(bridges.length ? { joined_by: bridges.map((t) => `${t.id} on ${t.layer}`), joined_by_means: 'What ended on the via would have swung into something had it come along: it stays where it was, and a short piece on each of its layers joins the old place to the new.' } : {}),
      ...(hub ? { hole: holeIn ? `in pad ${holeIn}: check_board warns of it` : 'clear of every solder pad' } : {}),
      open_connections_of_net: { before, now },
      ...(now > before ? { note: 'The copper came apart by this: something it was joined to at the old point stayed behind (a pad does not move, and with alone nothing else does).' } : {}),
      ...(warnings.length ? { warnings } : {}),
    };
  },

  place_vias(input, ctx) {
    const p = doc.get();
    const b = p.board, rules = b.rules;
    const items = copperItems(p);
    const { dia, drill } = viaSize(p, input);
    const byPoints = input.points !== undefined, beside = typeof input.beside === 'string' ? input.beside.trim() : '';
    if (byPoints === !!beside) throw new ToolError('Give either points (with net), or beside (a solder pad) with count.');
    const holes = boardHoles(p).map((h) => ({ prim: h.prim, label: h.label }));
    const refused: { at: [number, number]; why: string }[] = [];
    const vias: Via[] = [], tracks: Track[] = [];
    let net: string;

    /** The hole of another via or pin that a new hole would stand too near, in words. */
    const holeInTheWay = (v: Via): string | null => {
      const hole: Prim = { pts: [v.x, v.y], r: v.drill / 2 };
      const hit = holes.find((h) => primGap(h.prim, hole) < rules.minHoleGap - 5e-4);
      return hit ? `its hole would be ${mm(Math.max(0, primGap(hit.prim, hole)))} mm from ${hit.label}, and the rule is ${rules.minHoleGap} mm` : null;
    };
    const take = (v: Via, t: Track | null): void => {
      vias.push(v);
      if (t) tracks.push(t);
      holes.push({ prim: { pts: [v.x, v.y], r: v.drill / 2 }, label: 'another of these vias' });
    };

    if (byPoints) {
      const flat = (input.points as unknown[]).map(Number);
      if (flat.length < 2 || flat.length % 2 || flat.some((v) => !Number.isFinite(v))) throw new ToolError('points must be x1, y1, x2, y2, ...: an even count of numbers, in mm.');
      if (flat.length / 2 > MOST_VIAS) throw new ToolError(`That is ${flat.length / 2} vias; ${MOST_VIAS} is the most in one go.`);
      net = typeof input.net === 'string' ? input.net.trim() : '';
      if (!net) throw new ToolError('Give the net of the vias.');
      knownNet(p, net);
      for (let i = 0; i < flat.length; i += 2) {
        const v: Via = { id: uid('v'), net, x: flat[i], y: flat[i + 1], dia, drill };
        const hit = inTheWay(items, net, [{ prim: viaPrim(v), layers: 'all' }], rules.clearance);
        const why = hit ? `it ${tooNear(hit, rules.clearance)}, which is nearest at (${um(hit.x)}, ${um(hit.y)}) on ${hit.item.layers.length > 1 ? 'all layers' : hit.item.layers[0]}` : holeInTheWay(v);
        if (why) refused.push({ at: at(v), why });
        else take(v, null);
      }
    } else {
      const pads = padsNamed(p, items, beside);
      const pad = pads[0];
      if (!pad.net) throw new ToolError(`${beside} is not connected to anything in the schematic, so a via beside it would join nothing.`);
      if (pad.layers.length > 1) throw new ToolError(`${beside} has a hole and is on every layer already: it needs no via.`);
      if (typeof input.net === 'string' && input.net.trim() && input.net.trim() !== pad.net) throw new ToolError(`${beside} is on ${pad.net}, not on ${input.net.trim()}.`);
      net = pad.net;
      const count = input.count === undefined ? 2 : Math.round(Number(input.count));
      if (!(count >= 1 && count <= 12)) throw new ToolError('count must be between 1 and 12.');
      const fits = roomOn(p), all = copperLayers(b.copperLayers), inside = heatPad(pad);
      const solder = items.filter((it) => it.kind === 'pad' && it.layers.length === 1);
      // The short track to the pad: as wide as the net's tracks where that is no wider than the via, and thinner where it has to be.
      const widths = unique([Math.min(dia, trackWidthOf(rules, net)), 0.6, 0.5, 0.4, 0.3, 0.25]).filter((w) => w <= dia + 1e-9 && w >= rules.minTrackWidth - 1e-9).sort((m, n) => n - m);
      /** A via there, with its short track to the pad where it is not in it: if both have room on their layers. */
      const put = (x: number, y: number): void => {
        const v: Via = { id: uid('v'), net, x, y, dia, drill };
        if (holeInTheWay(v) || !fits(viaPrim(v), net, all, items)) return;
        const ends = { x1: pad.x, y1: pad.y, x2: x, y2: y };
        const width = inside ? 0 : widths.find((w) => fits(trackPrim({ ...ends, width: w }), net, pad.layers, items));
        if (width !== undefined) take(v, inside ? null : { id: uid('t'), net, layer: pad.layers[0], width, ...ends });
      };
      for (const q of viaSpots(pad, rules, dia, drill)) {
        if (vias.length >= count) break;
        // Off the solder of every other pad.
        if (!solder.some((it) => it !== pad && primGap(it.prim, { pts: [q.x, q.y], r: dia / 2 }) < VIA_GAP)) put(q.x, q.y);
      }
      // Where the places right beside the pad are taken: wherever else near it a via fits on every layer with its
      // hole clear of the solder and a straight track from the pad reaches it. Between the pads of one net in a
      // row there is such room (the via lies on both, its hole between them), and beside any one of them there
      // may be none.
      if (vias.length < count && !inside) {
        const reach = Math.hypot(pad.bbox.x2 - pad.bbox.x1, pad.bbox.y2 - pad.bbox.y1) / 2 + FURTHER;
        for (const q of viaSites(p, items, net, pad.x, pad.y, reach, { dia, drill }, 40).sites) {
          if (vias.length >= count) break;
          if (!q.inPad) put(q.x, q.y);
        }
      }
    }

    // The rule check has the last word on what the quick tests let through; what it refuses goes, and the rest is asked about again.
    let warnings: string[] = [];
    for (let round = 0; round < 4 && vias.length; round++) {
      const next: Project = { ...p, board: { ...b, tracks: [...b.tracks, ...tracks], vias: [...b.vias, ...vias] } };
      const fresh = new Set([...vias, ...tracks].map((q) => q.id));
      const found = runDrc(next).filter((v) => v.code !== 'unrouted' && v.ids?.some((id) => fresh.has(id)));
      const errors = found.filter((v) => v.severity === 'error');
      warnings = unique(found.filter((v) => v.severity === 'warning' && !v.accepted).map(withPlace)).slice(0, 6);
      if (!errors.length) break;
      for (const e of errors) {
        for (const v of vias.filter((q) => e.ids!.includes(q.id) || tracks.some((t) => e.ids!.includes(t.id) && t.x2 === q.x && t.y2 === q.y))) {
          refused.push({ at: at(v), why: e.message });
          vias.splice(vias.indexOf(v), 1);
          const t = tracks.findIndex((k) => k.x2 === v.x && k.y2 === v.y);
          if (t >= 0) tracks.splice(t, 1);
        }
      }
    }
    if (!vias.length) {
      throw new ToolError(byPoints
        ? `None placed, nothing was changed: ${refused.slice(0, 4).map((r) => `at (${r.at[0]}, ${r.at[1]}) ${r.why}`).join('; ')}.`
        : `None placed, nothing was changed: there is no room for a via of ${dia} mm beside ${beside} that keeps every rule on all layers. look_at_board there shows what is in the way; a smaller via (diameter, drill) may fit.`);
    }
    const before = openOf(p, net);
    edit(ctx, (d) => {
      d.board.vias.push(...vias);
      d.board.tracks.push(...tracks);
    });
    const next = doc.get();
    const nextItems = copperItems(next), fills = zoneFills(next);
    const first = vias[0];
    const joins = Object.fromEntries(copperLayers(b.copperLayers).map((l) => [l, restsOn(nextItems.filter((it) => it.id !== first.id), fills, next, net, l, first.x, first.y, dia / 2)] as const).filter(([, on]) => on));
    return {
      placed: vias.map((v) => ({ via: v.id, at: at(v) })), net, size: `${dia}/${drill}`,
      ...(tracks.length ? { joined_to_the_pad_by: tracks.map((t) => t.id) } : {}),
      together_they_carry_a: amps(vias.length * viaAmps(drill)),
      the_first_joins: Object.keys(joins).length ? joins : 'nothing yet: draw a track to it',
      ...(refused.length ? { not_placed: refused.slice(0, MOST) } : {}),
      ...(!byPoints && vias.length < (input.count === undefined ? 2 : Math.round(Number(input.count))) ? { note: `There was room for ${vias.length} only.` } : {}),
      open_connections_of_net: { before, now: openOf(next, net) },
      ...(warnings.length ? { warnings } : {}),
    };
  },

  via_room(input) {
    const p = doc.get();
    const { rules } = p.board;
    const items = copperItems(p);
    const name = typeof input.at === 'string' ? input.at.trim() : '';
    let net = typeof input.net === 'string' ? input.net.trim() : '';
    let pad: CopperItem | null = null, cx: number, cy: number;
    // A via that is to be moved: it is of its own net, and is not in its own way.
    const movingId = typeof input.moving === 'string' ? input.moving.trim() : '';
    const moving = movingId ? p.board.vias.find((v) => v.id === movingId) : undefined;
    if (movingId && !moving) throw new ToolError(`There is no via "${movingId}" on the board. look_at_board gives the ids of what is there now.`);
    if (moving && net && net !== moving.net) throw new ToolError(`The via ${movingId} is on ${moving.net}, not on ${net}.`);
    if (moving) net = moving.net;
    if (name) {
      pad = padsNamed(p, items, name)[0];
      if (!pad.net) throw new ToolError(`${name} is not connected to anything in the schematic, so no via belongs at it.`);
      if (net && net !== pad.net) throw new ToolError(`${name} is on ${pad.net}, not on ${net}.`);
      [net, cx, cy] = [pad.net, pad.x, pad.y];
    } else if (moving && input.x === undefined && input.y === undefined) {
      [cx, cy] = [moving.x, moving.y];
    } else {
      [cx, cy] = [Number(input.x), Number(input.y)];
      if (input.x === undefined || input.y === undefined || !Number.isFinite(cx) || !Number.isFinite(cy)) throw new ToolError('Give at (a pad such as "U3.14"), or x and y with the net, or moving (a via).');
      if (!net) throw new ToolError('Give the net of the via.');
    }
    knownNet(p, net);
    const radius = input.radius === undefined ? 1.5 : Number(input.radius);
    if (!(radius >= 0.2 && radius <= 5)) throw new ToolError('radius must be between 0.2 and 5 mm.');
    const size = input.diameter === undefined && input.drill === undefined && moving ? { dia: moving.dia, drill: moving.drill } : viaSize(p, input);
    const { sites, nearest, there } = viaSites(p, items, net, cx, cy, radius, size, 12, moving?.id);
    // From a pad: whether a straight track on its layer reaches the place, at the widest of the usual widths that fits.
    const widths = unique([trackWidthOf(rules, net), rules.trackWidth, rules.minTrackWidth]).sort((a, b) => b - a);
    const straight = (q: { x: number; y: number }): string => {
      const layer = pad!.layers[0];
      let last: ReturnType<typeof inTheWay> = null;
      for (const width of widths) {
        last = inTheWay(items, net, [{ prim: trackPrim({ x1: pad!.x, y1: pad!.y, x2: q.x, y2: q.y, width }), layers: [layer] }], rules.clearance);
        if (!last) return `a ${mm(width)} mm track on ${layer} reaches it`;
      }
      return `no: at ${mm(widths[widths.length - 1])} mm it ${tooNear(last!, rules.clearance)}`;
    };
    // For a via that is to be moved: how move_copper would get it to a place, by the test it makes first (the rule check has the last word there).
    const carried = (q: { x: number; y: number }): string => {
      const v = moving!, here = (px: number, py: number): boolean => Math.hypot(px - v.x, py - v.y) <= JOINED;
      const along = p.board.tracks.filter((t) => t.net === net && (here(t.x1, t.y1) || here(t.x2, t.y2)));
      if (!along.length) return 'nothing ends on it: it moves by itself';
      const clear = (t: Pick<Track, 'layer' | 'width' | 'x1' | 'y1' | 'x2' | 'y2'>): boolean => !inTheWay(items, net, [{ prim: trackPrim(t), layers: [t.layer] }], rules.clearance);
      const stretched = along.map((t) => ({ ...t, ...(here(t.x1, t.y1) ? { x1: q.x, y1: q.y } : {}), ...(here(t.x2, t.y2) ? { x2: q.x, y2: q.y } : {}) }));
      if (stretched.every((t) => Math.hypot(t.x2 - t.x1, t.y2 - t.y1) > 1e-6 && clear(t))) return 'what ends on it comes along';
      const on = unique(along.map((t) => t.layer));
      const short = Math.hypot(q.x - v.x, q.y - v.y) <= BRIDGED + 1e-9;
      if (short && on.every((layer) => clear({ layer, width: Math.min(v.dia, ...along.filter((t) => t.layer === layer).map((t) => t.width)), x1: v.x, y1: v.y, x2: q.x, y2: q.y }))) return `by a short piece on ${on.join(' and ')} from where it stands`;
      return `no: what ends on it would run into something on the way there, and ${short ? 'so would a short piece from where it stands' : `it is more than ${BRIDGED} mm off, too far for a short piece from where it stands`}. Take the via there alone and lay its tracks anew`;
    };
    const placed = (o: { what: string; layer: string; id?: string; x: number; y: number }): string => `${o.what}${o.layer === 'all layers' ? '' : ` on ${o.layer}`}${o.id && /^a (track|via)/.test(o.what) ? ` (${o.id})` : ''}, nearest at (${um(o.x)}, ${um(o.y)})`;
    return {
      net, around: pad ? pad.label : [um(cx), um(cy)], radius_mm: radius, via: `${size.dia}/${size.drill}`,
      ...(moving ? { moving: moving.id } : {}),
      // The very point that was asked about: what stands in the way there may be another thing than at the place
      // that comes nearest to fitting.
      ...(pad ? {} : { at_the_point: there.slack >= 0 ? `a via fits there, with ${um(Math.floor(there.slack * 1000 + 1e-9) / 1000)} mm to spare` : { short_by_mm: um(Math.ceil(-there.slack * 1000 - 1e-9) / 1000), in_the_way: there.by ? placed(there.by) : 'nothing that can be named' } }),
      fits: sites.map((q) => ({
        at: [um(q.x), um(q.y)], from_there_mm: mm(q.far), to_spare_mm: um(Math.floor(q.spare * 1000 + 1e-9) / 1000),
        ...(q.inPad ? { in_pad: q.inPad } : {}),
        ...(pad && !(q.inPad === pad.label) ? { straight_from_the_pad: straight(q) } : {}),
        ...(moving ? { move_copper_gets_it_there: carried(q) } : {}),
      })),
      ...(sites.some((q) => q.inPad) ? { in_pad_means: 'The hole would be in that solder pad: allowed, and check_board warns of it. Take such a place only where there is no other.' } : {}),
      ...(!sites.length ? {
        none: nearest
          ? { nearest_to_fitting: [um(nearest.x), um(nearest.y)], from_there_mm: mm(nearest.far), short_by_mm: um(Math.ceil(nearest.short * 1000 - 1e-9) / 1000), in_the_way: placed(nearest.by) }
          : 'No place was looked at: the point is off the board.',
        says: nearest
          ? `No via of ${size.dia}/${size.drill} fits within ${radius} mm. It comes nearest to fitting at (${um(nearest.x)}, ${um(nearest.y)}), where it is ${um(Math.ceil(nearest.short * 1000 - 1e-9) / 1000)} mm short of room: ${placed(nearest.by)}. Move or narrow that (move_copper, change_copper), look further off with a larger radius, or take a smaller via if the rules allow one.`
          : undefined,
      } : {}),
    };
  },
};

/** One line for the chat transcript and the status bar. */
export function describeCopperCall(name: string, i: Input): string | null {
  switch (name) {
    case 'copper_between': return `Following the copper from ${String(i.from ?? '')} to ${String(i.to ?? '')}`;
    case 'change_copper': return `Changing ${Array.isArray(i.ids) ? i.ids.length : 0} piece${Array.isArray(i.ids) && i.ids.length === 1 ? '' : 's'} of copper`;
    case 'move_copper': return 'Moving a piece of copper';
    case 'via_room': return `Looking for room for a via ${i.at ? `at ${String(i.at)}` : `of ${String(i.net ?? '')}`}`;
    case 'place_vias': return i.beside ? `Placing vias beside ${String(i.beside)}` : `Placing ${Array.isArray(i.points) ? i.points.length / 2 : 0} vias${i.net ? ` of ${String(i.net)}` : ''}`;
    default: return null;
  }
}
