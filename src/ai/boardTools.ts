// The assistant's tools for the PCB: board outline, placement, pours, routing
// and the board check. Like the schematic tools they go through the helpers the
// editor itself uses.
import type Anthropic from '@anthropic-ai/sdk';
import type { BoardComponent, CopperLayer, OutlinePath, Project, Zone } from '../core/types';
import { copperItems, analyzeConnectivity, courtyardBBox, syncBoard } from '../core/board';
import { DRIFT_CODES, runDrc, viasInPads } from '../core/drc';
import { copperLayers, primBBox } from '../core/shapes';
import { type BBox, bboxOverlap, circleOutline, outlineBBox, outlineToPoly, pointInPoly, rectOutline, rotatePt, polyBBox, selfCrossing } from '../core/geom';
import { buildNetlist } from '../core/netlist';
import { strokeWidth, textWidth } from '../core/strokeFont';
import { applyLabels, tidyLabels } from '../core/labels';
import { planeLayers, zoneFills } from '../core/zones';
import { doc } from '../core/store';
import { uid } from '../core/ids';
import { findFootprint, findSymbol } from '../library';
import { isGroundNetName } from '../core/build';
import { amount, belowStated, currentParts, groundParts, idlePads, schematicHeat, trackWidthOf } from '../core/heat';
import { acceptWarnings, bringBack, warningKey, warningName } from '../core/accept';
import { copperOf } from '../core/ampacity';
import { keepoutAreas } from '../core/keepout';
import { moveOfPart, moveWithTracks } from '../pcb/follow';
import { applyPlacement, type Edge, edgeSpots, isOnBoard, opensOntoBoard, suggestBoardSize } from '../pcb/autoplace';
import { FINE_PITCH_RULES, routeBudget, tooFineForRules, type AutorouteResult } from '../pcb/autoroute';
import { applyLayout } from '../pcb/autolayout';
import { whyOpen } from '../pcb/room';
import { layoutInBackground, placeInBackground, routeInBackground } from '../pcb/background';
import { coversBoard, edit, type Handler, num, obj, pourLine, str, ToolError, withPlace } from './toolkit';
import { arrangeLoose } from './draw';
import { boardStates, when } from './boardStates';

/** Open connections that are asked why they are open, at most: each takes a tenth of a second. */
const BOXED_ASKED = 16;

export const BOARD_TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: 'update_board',
    description: 'Bring the PCB in line with the schematic: adds footprints for new components (parked to the right of the board until they are placed), updates nets, removes deleted parts. Call it after any schematic change and before laying out. Returns what changed, parts that could not be carried over because they have no footprint, and a board size that would fit everything.',
    input_schema: obj({}),
  },
  {
    name: 'get_board',
    description: 'Read the PCB: outline and size, design rules, every part with its position, rotation, side and the box it occupies, which parts are still parked off the board, copper pours, net track widths and the number of unrouted connections. Board coordinates are millimetres with X to the right and Y DOWN; a rectangular board has its top-left corner at 0,0.',
    input_schema: obj({}),
  },
  {
    name: 'get_net',
    description: 'Read one net of the board: its pads (with the value of their part, place and layer), which of them its current goes through for certain and which take none of it, its stated current and the width of new tracks, the copper laid for it (tracks by layer and width with their length, vias, pours), and the connections of it that are still open. Far shorter than get_design and get_board when one net or one pin is in question: give the net, or a pad to ask about the net it is on.',
    input_schema: obj({ net: str('Name of the net'), pad: str('Instead of net: a pad on it, e.g. "U3.14"') }),
  },
  {
    name: 'set_board_outline',
    description: 'Set the shape and size of the board. The top-left corner of the shape\'s extent is at 0,0. Parts already placed stay where they are, so set this before placing parts.',
    input_schema: obj({
      shape: { type: 'string', enum: ['rectangle', 'circle', 'polygon'] },
      width: num('rectangle: width in mm'),
      height: num('rectangle: height in mm'),
      corner_radius: num('rectangle: corner radius in mm, default 0'),
      diameter: num('circle: diameter in mm'),
      points: { type: 'array', items: { type: 'number' }, description: 'polygon: corner coordinates in order as a flat list x1, y1, x2, y2, ... in mm' },
    }, ['shape']),
  },
  {
    name: 'place_part',
    description: 'Put one part at a chosen place on the board. Either give x and y (the part\'s own origin, normally its centre), or give edge to set it against a board edge: a connector is turned so its opening faces outward and sits flush with the edge, and the nearest free spot to `along` is used. Use this for parts whose position matters (connectors, buttons, displays, mounting holes), then auto_place for the rest. Returns where it ended up and any problem it causes.',
    input_schema: obj({
      ref: str('Reference designator, e.g. "J1"'),
      x: num('X of the part origin in mm'),
      y: num('Y of the part origin in mm (down is positive)'),
      edge: { type: 'string', enum: ['left', 'right', 'top', 'bottom'], description: 'Board edge to set the part against, instead of x and y' },
      along: num('With edge: position along that edge in mm (Y for left and right, X for top and bottom). Default: the middle'),
      rotation: num('Rotation in degrees, counter-clockwise. Default: unchanged, or chosen automatically with edge'),
      side: { type: 'string', enum: ['top', 'bottom'], description: 'Side of the board, default unchanged' },
    }, ['ref']),
  },
  {
    name: 'auto_place',
    description: 'Place parts automatically: keeps connected parts close, puts each bypass capacitor beside the chip supply pin it serves, groups the parts of a switching regulator tightly round its chip, sends mounting holes to the corners and connectors to the edges, with no overlaps. By default it places only the parts still parked off the board and leaves placed ones alone. Returns the positions and any part that did not fit.',
    input_schema: obj({
      refs: { type: 'array', items: { type: 'string' }, description: 'Place only these parts (they are moved even if already on the board)' },
      rearrange: { type: 'boolean', description: 'Move every part, including placed ones, except those in keep' },
      keep: { type: 'array', items: { type: 'string' }, description: 'With rearrange: parts that must not move' },
      spacing: num('Minimum gap between parts in mm. Default: chosen from the room available (0.4 to 1.2)'),
      seed: num('Any whole number; a different one gives a different arrangement, useful when routing the first one left connections open'),
    }),
  },
  {
    name: 'auto_layout',
    description: 'Place the parts and route the board in one go, trying several arrangements and keeping the one with the fewest open connections. This is the best way to finish a board: whether everything can be routed depends on the arrangement. It replaces all existing tracks; if what it finds is worse than the board as it stands (more parts off the board, or more connections open), the board is left as it was and the answer says so. By default it moves only the parts still parked off the board. Set the outline, the design rules, net widths and copper pours first, and put connectors where they belong with place_part. Takes up to two minutes.',
    input_schema: obj({
      rearrange: { type: 'boolean', description: 'Move every part, including placed ones, except those in keep' },
      keep: { type: 'array', items: { type: 'string' }, description: 'With rearrange: parts that must not move' },
      spacing: num('Minimum gap between parts in mm. Default: chosen from the room available'),
      seed: num('Any whole number; a different one tries a different set of arrangements'),
      even_if_worse: { type: 'boolean', description: 'Take the new layout even when it leaves more open than the board as it stands' },
    }),
  },
  {
    name: 'set_design_rules',
    description: 'Change the board-wide design rules: clearance between copper of different nets, default track width, via size, how many copper layers the board has, and how thick their copper is. The defaults (0.2 clearance, 0.25 tracks, 0.6/0.3 vias, two layers, 1 oz copper outside and 0.5 oz inside) suit most boards. A chip with 0.4 mm pitch pads (the RP2040, for example) needs clearance 0.15 and track width 0.2 to be routed, which the usual manufacturers make at no extra cost. Four layers add In1.Cu and In2.Cu inside the board, usually poured as ground and supply. Set the rules before routing. The copper thickness is what the board will be ordered with: it decides how much current a track is good for, so do not raise it to make a warning go away unless the person orders it that way.',
    input_schema: obj({
      clearance: num('Minimum gap between copper of different nets, mm'),
      track_width: num('Default track width, mm'),
      via_diameter: num('Via pad diameter, mm'),
      via_drill: num('Via hole diameter, mm'),
      copper_layers: { type: 'number', enum: [2, 4], description: 'Number of copper layers: 2 (F.Cu, B.Cu) or 4 (with In1.Cu and In2.Cu between them)' },
      copper_oz: num('Finished copper of the outside layers in ounces: 1 is usual (0.035 mm), 2 for high currents'),
      inner_copper_oz: num('Copper of the layers inside a four-layer board in ounces: 0.5 is what is made unless 1 or 2 is ordered'),
    }),
  },
  {
    name: 'set_net_width',
    description: 'Set the track width the router uses for given nets, for example wider tracks for supply nets that carry current (calculate track_width gives the width for a current). Not needed for the nets of a switching regulator, whose tracks the router sizes itself as far as there is room. Set it before autoroute: tracks already laid keep their width. The router narrows a wide track by itself for the last stretch to a pad that is too small for it; where that stretch would carry high current, use a copper pour instead.',
    input_schema: obj({
      nets: { type: 'array', items: { type: 'string' }, description: 'Net names, e.g. ["VBUS", "+5V"]' },
      width: num('Track width in mm'),
    }, ['nets', 'width']),
  },
  {
    name: 'set_net_current',
    description: 'State the most a supply net has to deliver, in amps. The checks then work out how hot regulators and diodes get and whether the copper is wide enough, both on that net and on ground where the current comes back, and the router sizes new tracks of that net for it and gives the ground pads it comes back through vias enough. Give it for the output of every regulator and for supplies that feed motors, LEDs or connectors; the current on the input side of a regulator follows from its output by itself. Use 0 to take a figure back. If you do not know the figure, ask or say what you assumed.',
    input_schema: obj({
      nets: { type: 'array', items: { type: 'string' }, description: 'Net names, e.g. ["+3V3"]' },
      amps: num('Largest current in amps'),
    }, ['nets', 'amps']),
  },
  {
    name: 'set_pin_use',
    description: 'Say what a pin on a supply net is for, where the check cannot tell by itself: "sense" for a pin that only measures or takes next to nothing (the input of a current-sense amplifier, a feedback or enable pin, a header pin that only passes a voltage on for reference), so that no wide copper has to lead to it; "power" for a pin of a chip or module that the whole current of its net goes through; "auto" takes a mark back. check_board judges the copper of supply nets by it (its track-current warnings name the parts it took the current to go through). Use it when such a warning names a pin that carries no real current, or when one that does is not judged. Connectors, fuses, beads, coils, measuring resistors, power transistors and the power pins of regulators are known without being told.',
    input_schema: obj({
      pins: { type: 'array', items: { type: 'string' }, description: 'Pins as REF.PIN by pin number, e.g. ["U5.3", "U5.4"]' },
      use: { type: 'string', enum: ['sense', 'power', 'auto'], description: 'sense: only measures. power: carries its net\'s current. auto: let the check work it out again' },
    }, ['pins', 'use']),
  },
  {
    name: 'add_copper_pour',
    description: 'Add a copper pour (plane) covering the whole board on one copper layer, connected to one net, typically GND on the bottom layer. The pour keeps clear of other nets automatically and connects every pad and via of its net that it reaches, which removes most ground routing. Run update_board first so the parts are on the board. For copper over a part of the board only, in any shape, use add_copper_area.',
    input_schema: obj({
      net: str('Net the pour connects to, e.g. "GND"'),
      layer: { type: 'string', enum: ['F.Cu', 'B.Cu', 'In1.Cu', 'In2.Cu'], description: 'Copper layer, default B.Cu' },
      relief: { type: 'string', enum: ['through-hole', 'all', 'none'], description: 'Which pads get thermal relief spokes, so they can be soldered without the pour drawing the heat away. Default through-hole. Use none for a pour that carries high current into through-hole terminals or cools a part.' },
    }, ['net']),
  },
  {
    name: 'add_copper_free_area',
    description: 'Reserve a rectangle on the board where no copper may be on any layer: pours flow round it, the router stays out and no part is placed in it. For antennas drawn on the board, capacitive sensors, or the gap between circuits that must stay apart. Radio modules imported from the supplier bring one for their antenna by themselves.',
    input_schema: obj({ x1: num('Left edge in mm'), y1: num('Top edge in mm (down is positive)'), x2: num('Right edge in mm'), y2: num('Bottom edge in mm') }, ['x1', 'y1', 'x2', 'y2']),
  },
  {
    name: 'remove_copper_pour',
    description: 'Remove copper pours and copper areas: the one with a given id (get_board lists them), or all those of a net, on one layer or on all.',
    input_schema: obj({ id: str('Id of the one pour or area to remove'), net: str('Net whose pours and areas go'), layer: { type: 'string', enum: ['F.Cu', 'B.Cu', 'In1.Cu', 'In2.Cu'], description: 'With net: only this layer (optional)' } }),
  },
  {
    name: 'autoroute',
    description: 'Route the unrouted connections on the board automatically. It respects the clearance rules and leaves any connection it cannot route cleanly. Place the parts and add the copper pours first: parts still parked beside the outline cannot be routed. Returns how many connections were routed and which remain; of those, which have an end that is boxed in (no track gets away from it as the board stands, so no other seed closes it: make room there first) and what shuts it in; and which solder pads got a via on them for want of another place. Where a current is stated for a net (set_net_current), the parts it goes through are joined first, by copper that carries it: full width, vias enough side by side, narrow only right at a pad. One that could only be made too thin is left open and says so (add_copper_area then gives it the room a track does not have), and the ground pads of those parts get vias of their own into the ground pour. With again it takes the tracks off first (all, or those of the given nets) and routes afresh, and the board keeps the new routing only if that leaves fewer connections open than before: otherwise it stays exactly as it was, so trying again never makes a board worse, and the answer still says which connections that routing left open and which of their ends were boxed in: an end that is open in every try wants room made, not another seed. The same board with the same seed comes out the same every time, unless the answer says the clock stopped it. A large board can take a few minutes.',
    input_schema: obj({
      nets: { type: 'array', items: { type: 'string' }, description: 'Route only these nets (optional)' },
      again: { type: 'boolean', description: 'Take the existing tracks and vias off and route afresh; kept only if fewer connections stay open than now' },
      seed: num('Any whole number: another order of routing, for another try with again. Default: the usual order'),
      use_plane_layers: { type: 'boolean', description: 'On a four-layer board: let tracks onto an inner layer that is poured all over (a ground or supply plane). Left out, such layers stay whole, as they should; give it only when the outer layers cannot hold the rest, and say that the planes get cut' },
    }),
  },
  {
    name: 'clear_routing',
    description: 'Delete tracks and vias, for all nets or only the given ones. Use it before routing again after parts were moved. It also deletes tracks the person drew, so ask first if the board had routing you did not make.',
    input_schema: obj({ nets: { type: 'array', items: { type: 'string' }, description: 'Only these nets (optional)' } }),
  },
  {
    name: 'tidy_labels',
    description: 'Move the printed part references (R1, C3...) clear of pads, parts, vias and each other, reading upright. auto_place and auto_layout already do this; run it again after moving parts by hand or routing. Says how many labels there are, how many of them it moved this time and of which parts (none when all stood well already), and any label there was no room for, which is then not printed.',
    input_schema: obj({}),
  },
  {
    name: 'add_board_text',
    description: 'Print text on the silkscreen, for example connector labels, polarity or the board name. If the same text is already on that side it is moved instead. Returns the area it covers and what it runs into.',
    input_schema: obj({
      text: str('The text, plain ASCII'),
      x: num('X of the text centre in mm'),
      y: num('Y of the text centre in mm'),
      size: num('Letter height in mm, default 1, at least 0.8 to print legibly'),
      rotation: num('Rotation in degrees, counter-clockwise, default 0'),
      side: { type: 'string', enum: ['top', 'bottom'], description: 'Default top' },
      remove: { type: 'boolean', description: 'Remove this text instead of placing it; x and y are then not needed' },
    }, ['text']),
  },
  {
    name: 'check_board',
    description: 'Run the design rule check on the board and list what is left to do: shorts, clearance and edge problems, overlapping parts, unrouted connections, and schematic parts that are missing from the board or still parked beside it. Run it after laying out the board and fix what it reports. Every warning ends with a name in brackets, for accept_warnings. short_of_the_stated_current lists the copper that carries less than the current stated for its net and that the check still lets pass, each place with what would bring it to the full current: no need to ask copper_between pair by pair for that. ground_judged_for names the parts whose way back through ground was held to their current, so that no warning about a ground pin can be told from a ground pin that was never looked at.',
    input_schema: obj({}),
  },
  {
    name: 'accept_warnings',
    description: 'Set warnings of check_board aside as looked into and harmless here, with the reason: they are then listed apart and no longer counted. Only for a warning you have understood and that does no harm on this board (a via in the pad of a part soldered by hand, a thin track to a pin that turns out to carry next to nothing), never to make a board look finished, and never for something the person should decide: ask them then. Tell the person what you accepted and why. Errors cannot be accepted. A warning comes back by itself when the copper it is about is laid anew. For a pin that only measures, set_pin_use is the better answer: it corrects the cause.',
    input_schema: obj({
      warnings: { type: 'array', items: { type: 'string' }, description: 'The names check_board gives in brackets, e.g. ["w1x9k2ab"]' },
      reason: str('Why they are harmless here, in a sentence the person will read'),
      bring_back: { type: 'boolean', description: 'True to make accepted warnings count again instead' },
    }, ['warnings']),
  },
];

// --------------------------------------------------------------- helpers

const mm = (v: number): number => Math.round(v * 100) / 100;
const boxText = (b: BBox): [number, number, number, number] => [mm(b.x1), mm(b.y1), mm(b.x2), mm(b.y2)];
const boxOf = (p: Project, c: BoardComponent): BBox => courtyardBBox(c, findFootprint(p, c.footprintId));

const strings = (v: unknown): string[] => (Array.isArray(v) ? (v as string[]).map((s) => s.trim()).filter(Boolean) : []);

function boardPart(p: Project, ref: string): BoardComponent {
  const c = p.board.components.find((k) => k.ref === ref);
  if (c) return c;
  const drawn = p.sheets.some((s) => s.components.some((k) => k.ref === ref));
  throw new ToolError(drawn ? `${ref} is on the schematic but not on the board. Run update_board first; a part without a footprint needs one first (edit_component).` : `There is no part ${ref} on the board.`);
}

function needParts(p: Project): void {
  if (!p.board.components.length) throw new ToolError('The board has no parts yet. Run update_board first.');
}

const boardNets = (p: Project): Set<string> => new Set(p.board.components.flatMap((c) => Object.values(c.padNets)).filter(Boolean));

function knownNets(p: Project, names: string[]): void {
  const nets = boardNets(p);
  const bad = names.filter((n) => !nets.has(n));
  if (bad.length) throw new ToolError(`No pad on the board is on net ${bad.map((n) => `"${n}"`).join(', ')}. Run update_board first, or check the net names with get_design.`);
}

/** Schematic parts that never made it to the board. Power symbols are not parts. */
function missingParts(p: Project): string[] {
  const on = new Set(p.board.components.map((c) => c.ref));
  return buildNetlist(p).netlist.components.filter((c) => !on.has(c.ref)).map((c) => (c.footprintId ? `${c.ref} (run update_board)` : `${c.ref} ${c.value}: no footprint chosen yet`));
}

/** Placing and routing run in the background; the person may have edited the board meanwhile. */
function unchangedSince(p: Project): void {
  if (doc.get().board !== p.board) throw new ToolError('The person changed the board while this was running, so the result was dropped. Read the board again with get_board before going on.');
}

const parkedParts = (p: Project): string[] => p.board.components.filter((c) => !isOnBoard(p, c)).map((c) => c.ref);

/** Tracks that were laid for a part's nets before it moved no longer meet its pads. */
function staleRouting(p: Project, refs: Iterable<string>): string | null {
  const moved = new Set(refs);
  const nets = new Set(p.board.components.filter((c) => moved.has(c.ref)).flatMap((c) => Object.values(c.padNets)).filter(Boolean));
  const hit = new Set([...p.board.tracks, ...p.board.vias].filter((t) => nets.has(t.net)).map((t) => t.net));
  return hit.size ? `Tracks already laid for ${[...hit].join(', ')} may no longer fit the moved parts: run clear_routing for those nets and autoroute again.` : null;
}

const inward = (p: Project, ref: string): string => (findFootprint(p, boardPart(p, ref).footprintId)?.keepouts?.length
  ? `${ref} is a radio module and its antenna is over the board, where it hardly works: use place_part with edge, which seats it with the antenna beyond the edge`
  : `${ref} opens onto the board, not over an edge, so nothing can be plugged in: use place_part with edge`);

/** What is wrong with where this part sits, in words. */
function placementProblems(p: Project, ref: string): string[] {
  const c = boardPart(p, ref);
  const out = runDrc(p).filter((v) => v.code !== 'unrouted' && !DRIFT_CODES.has(v.code) && v.ids?.includes(c.id)).map((v) => v.message);
  if (!isOnBoard(p, c)) out.unshift(`${ref} is outside the board outline`);
  if (opensOntoBoard(p, c)) out.unshift(inward(p, ref));
  return [...new Set(out)].slice(0, 12);
}

const extentOf = (pts: number[]): number[] => {
  const xs = pts.filter((_, i) => i % 2 === 0), ys = pts.filter((_, i) => i % 2 === 1);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
};
const wholeBoard = (b: BBox): number[] => [b.x1 - 1, b.y1 - 1, b.x2 + 1, b.y1 - 1, b.x2 + 1, b.y2 + 1, b.x1 - 1, b.y2 + 1];

// -------------------------------------------------------------- handlers

/** One open connection, with the reason where the router left it open on purpose. */
const openLine = (f: AutorouteResult['failed'][number]): string => `${f.net}: ${f.from} to ${f.to}${f.why ? ` (left open: ${f.why})` : ''}`;
/** The ground pads that got fewer vias of their own than what comes back through them takes, each with how many it has of how many. */
const shortOfVias = (r: AutorouteResult): string => {
  const list = (r.groundLack ?? r.ungrounded!.map((label) => ({ label, have: 0, count: 0 }))).slice(0, 12), one = list.length === 1;
  const each = list.map((q) => (q.count ? `${q.label} (${q.have || 'none'} of ${q.count})` : q.label)).join(', ');
  return `${each}: ${one ? 'this ground pad of a part that carries a current has' : 'these ground pads of parts that carry a current have'} fewer vias of ${one ? 'its' : 'their'} own into the ground pour than what comes back through ${one ? 'it' : 'them'} takes (in brackets: how many ${one ? 'it has' : 'each has'}, of how many): there was no room beside ${one ? 'it' : 'them'} for more. via_room says where a via fits near a pad and place_vias puts it there; check_board says whether the copper falls short as it stands.`;
};
/** What the router has to say about currents: connections it would not make too thin, and power parts short of ground vias of their own. */
const forCurrent = (r: AutorouteResult): Record<string, string | number> => ({
  ...(r.groundVias ? { ground_vias_added: r.groundVias, ground_vias_are: 'Vias from the ground pads of parts that carry a current into the ground pour, beside each pad: what comes in through such a part goes back that way. They are counted in the vias, and are no connection that was open.' } : {}),
  ...(r.failed.some((f) => f.why) ? { left_open_for_current: 'Where a current is stated, the router joins the parts it goes through by copper that carries it, or not at all: a thin track there would look finished and overheat. Make room (move the parts closer together or other parts out of the way), give the net a copper area that takes in the pads to be joined (add_copper_area; on another layer where theirs is full, and autoroute brings them down into it), or route it by hand; check_board judges what you lay.' } : {}),
  ...(r.ungrounded?.length ? { short_of_ground_vias: shortOfVias(r) } : {}),
});

export const boardHandlers: Record<string, Handler> = {
  async update_board(_input, ctx) {
    // The placer reads from the drawing which capacitor belongs to which chip, so that comes first.
    await arrangeLoose(ctx);
    let report = { added: [] as string[], updated: [] as string[], removed: [] as string[], warnings: [] as string[] };
    edit(ctx, (d) => {
      report = syncBoard(d);
    });
    const p = doc.get();
    const size = suggestBoardSize(p);
    const bb = outlineBBox(p.board.outline);
    return {
      ...report,
      board_size_mm: [mm(bb.x2 - bb.x1), mm(bb.y2 - bb.y1)],
      size_that_fits_everything_mm: [size.width, size.height],
      parked_off_board: parkedParts(p),
      unrouted_connections: analyzeConnectivity(p).ratsnest.length,
      note: 'Parked parts sit to the right of the outline until place_part or auto_place puts them on the board.',
    };
  },

  get_net(input) {
    const p = doc.get();
    needParts(p);
    const { rules } = p.board;
    const items = copperItems(p);
    let net = typeof input.net === 'string' ? input.net.trim() : '';
    const padName = typeof input.pad === 'string' ? input.pad.trim() : '';
    if (padName) {
      const pad = items.find((it) => it.kind === 'pad' && it.label === padName);
      if (!pad) throw new ToolError(`There is no pad ${padName} on the board. Pads are named REF.NUMBER, e.g. U1.5.`);
      if (!pad.net) throw new ToolError(`${padName} is not connected to anything in the schematic: it is on no net.`);
      if (net && net !== pad.net) throw new ToolError(`${padName} is on ${pad.net}, not on ${net}.`);
      net = pad.net;
    }
    if (!net) throw new ToolError('Give net (its name), or pad (a pad on it).');
    const own = items.filter((it) => it.net === net);
    if (!own.length) throw new ToolError(`No pad and no copper on the board is on net "${net}". Check the name with get_design, or run update_board.`);
    const MOST = 80;
    const mm2 = (v: number): number => Math.round(v * 100) / 100, um = (v: number): number => Math.round(v * 1000) / 1000;
    const pads = own.filter((it) => it.kind === 'pad'), values = new Map(p.board.components.map((c) => [c.ref, c.value]));
    const refOf = (label: string): string => label.slice(0, label.lastIndexOf('.'));
    // Who carries its current, as the board check has it: on a supply the parts it goes through, on ground those it comes back through.
    const through = currentParts(p, items).find((q) => q.net === net), back = groundParts(p, items).find((q) => q.net === net);
    const none = [...idlePads(p, items)].filter((k) => k.startsWith(`${net}|`)).map((k) => k.slice(net.length + 1));
    const tracks = p.board.tracks.filter((t) => t.net === net), vias = p.board.vias.filter((v) => v.net === net);
    const runs = new Map<string, { layer: CopperLayer; width_mm: number; pieces: number; length: number }>();
    for (const t of tracks) {
      const key = `${t.layer}|${t.width}`, had = runs.get(key) ?? { layer: t.layer, width_mm: mm2(t.width), pieces: 0, length: 0 };
      had.pieces++;
      had.length += Math.hypot(t.x2 - t.x1, t.y2 - t.y1);
      runs.set(key, had);
    }
    const fills = zoneFills(p);
    const open = analyzeConnectivity(p, items).ratsnest.filter((r) => r.net === net);
    const amps = rules.netCurrents?.[net];
    return {
      net,
      ...(amps ? { stated_current_a: amps } : {}),
      width_of_new_tracks_mm: mm2(trackWidthOf(rules, net)),
      ...(rules.netWidths?.[net] !== undefined ? { width_was_set: true } : {}),
      pads: pads.slice(0, MOST).map((it) => ({ pad: it.label, value: values.get(refOf(it.label)) ?? '', at: [um(it.x), um(it.y)], on: it.layers.length > 1 ? 'all layers' : it.layers[0] })),
      ...(pads.length > MOST ? { pads_in_all: pads.length } : {}),
      ...(through ? {
        current_goes_through: through.parts.filter((q) => q.sure).map((q) => `${q.ref} (pin ${q.pins.join(', ')}): ${amount(q.amps)}`),
        ...(through.parts.some((q) => !q.sure) ? { and_may_go_to: through.parts.filter((q) => !q.sure).map((q) => `${q.ref} (pin ${q.pins.join(', ')})`) } : {}),
      } : {}),
      ...(back ? { current_comes_back_through: back.parts.map((q) => `${q.ref.replace(/\+/g, ', ')} (${q.pins.join(', ')}): ${amount(q.amps)}${q.atMost ? ' at most' : ''}`) } : {}),
      ...(none.length ? { take_none_of_it: none.slice(0, MOST) } : {}),
      copper: {
        tracks: tracks.length,
        by_layer_and_width: [...runs.values()].sort((a, b) => b.length - a.length).map((q) => ({ layer: q.layer, width_mm: q.width_mm, pieces: q.pieces, length_mm: mm2(q.length) })),
        vias: vias.length,
        pours: p.board.zones.filter((z) => !z.keepout && z.net === net).map((z) => pourLine(p, z, fills)),
      },
      open_connections: open.slice(0, 40).map((r) => `${r.from} at (${um(r.x1)}, ${um(r.y1)}) to ${r.to} at (${um(r.x2)}, ${um(r.y2)})`),
      ...(open.length > 40 ? { open_in_all: open.length } : {}),
    };
  },

  async get_board() {
    const p = doc.get();
    const saved = (await boardStates.list(doc.generation)).states;
    const b = p.board;
    const bb = outlineBBox(b.outline);
    const fills = zoneFills(p);
    const missing = missingParts(p);
    return {
      outline: { extent: boxText(bb), width: mm(bb.x2 - bb.x1), height: mm(bb.y2 - bb.y1), corners: b.outline.pts.length, cutouts: b.cutouts.map((c) => boxText(outlineBBox(c))) },
      copper_layers: b.copperLayers,
      rules: { clearance: b.rules.clearance, track_width: b.rules.trackWidth, edge_clearance: b.rules.edgeClearance, via: `${b.rules.viaDia}/${b.rules.viaDrill}`, net_widths: b.rules.netWidths ?? {}, net_currents_a: b.rules.netCurrents ?? {}, copper_oz: b.copperLayers === 4 ? { outside: copperOf(b.rules).outer, inside: copperOf(b.rules).inner } : { outside: copperOf(b.rules).outer } },
      parts: b.components.map((c) => ({
        ref: c.ref, value: c.value, footprint: c.footprintId, x: mm(c.x), y: mm(c.y), rotation: c.rot, ...(c.side === 'bottom' ? { side: 'bottom' } : {}), box: boxText(boxOf(p, c)),
        ...(isOnBoard(p, c) ? {} : { parked: true }),
      })),
      ...(missing.length ? { missing_from_board: missing } : {}),
      copper_free_areas: keepoutAreas(p).map((a) => ({ ...(a.ref ? { of: a.ref } : {}), box: boxText(polyBBox(a.pts)) })),
      pours: b.zones.filter((z) => !z.keepout).map((z) => pourLine(p, z, fills)),
      tracks: b.tracks.length,
      vias: b.vias.length,
      unrouted_connections: analyzeConnectivity(p).ratsnest.length,
      ...(saved.length ? { saved_board_states: saved.map((k) => ({ name: k.name, saved_at: when(k.at), tracks: k.board.tracks.length, vias: k.board.vias.length })) } : {}),
      key: 'box is [x1, y1, x2, y2], the space the part needs, in mm; Y points down',
    };
  },

  set_board_outline(input, ctx) {
    const need = (k: string, min: number, max: number): number => {
      const v = Number(input[k]);
      if (!Number.isFinite(v) || v < min || v > max) throw new ToolError(`A ${input.shape} needs ${k} between ${min} and ${max} mm.`);
      return v;
    };
    let outline: OutlinePath;
    if (input.shape === 'rectangle') {
      const w = need('width', 3, 500), h = need('height', 3, 500);
      const r = input.corner_radius === undefined ? 0 : need('corner_radius', 0, Math.min(w, h) / 2);
      outline = rectOutline(0, 0, w, h, r);
    } else if (input.shape === 'circle') {
      const r = need('diameter', 5, 500) / 2;
      outline = circleOutline(r, r, r);
    } else {
      const pts = Array.isArray(input.points) ? (input.points as number[]) : [];
      if (pts.length < 6 || pts.length % 2 || pts.some((v) => !Number.isFinite(v))) throw new ToolError('A polygon needs points: at least three corners as x1, y1, x2, y2, ...');
      if (selfCrossing(pts)) throw new ToolError('The edges of that polygon cross each other. Give the corners in order round the outline.');
      const x0 = Math.min(...pts.filter((_, i) => i % 2 === 0)), y0 = Math.min(...pts.filter((_, i) => i % 2 === 1));
      const ext = [Math.max(...pts.filter((_, i) => i % 2 === 0)) - x0, Math.max(...pts.filter((_, i) => i % 2 === 1)) - y0];
      if (Math.min(...ext) < 3 || Math.max(...ext) > 500) throw new ToolError('The polygon must be between 3 and 500 mm in each direction.');
      outline = { pts: Array.from({ length: pts.length / 2 }, (_, i) => ({ x: pts[i * 2] - x0, y: pts[i * 2 + 1] - y0 })) };
    }
    const before = doc.get();
    const old = outlineBBox(before.board.outline), next = outlineBBox(outline);
    const wasOn = new Set(before.board.components.filter((c) => isOnBoard(before, c)).map((c) => c.ref));
    edit(ctx, (d) => {
      d.board.outline = outline;
      // Pours drawn over the whole board go on covering it.
      for (const z of d.board.zones) {
        const [x1, y1, x2, y2] = extentOf(z.pts);
        if (z.pts.length === 8 && x1 <= old.x1 && y1 <= old.y1 && x2 >= old.x2 && y2 >= old.y2) z.pts = wholeBoard(next);
      }
      // Parts still parked keep clear of a board that grew towards them.
      const parked = d.board.components.filter((c) => !wasOn.has(c.ref));
      if (parked.length) {
        const left = Math.min(...parked.map((c) => boxOf(before, before.board.components.find((k) => k.ref === c.ref)!).x1));
        const shift = next.x2 + 6 - left;
        if (shift > 0) for (const c of parked) c.x = Math.round((c.x + shift) * 20) / 20;
      }
    });
    const p = doc.get();
    const off = p.board.components.filter((c) => wasOn.has(c.ref) && !isOnBoard(p, c)).map((c) => c.ref);
    return {
      extent: boxText(next), width: mm(next.x2 - next.x1), height: mm(next.y2 - next.y1),
      ...(off.length ? { now_outside_the_board: off, note: 'These parts were placed for the old outline: place them again.' } : {}),
    };
  },

  place_part(input, ctx) {
    const p = doc.get();
    const ref = String(input.ref).trim();
    const c = boardPart(p, ref);
    if (!findFootprint(p, c.footprintId)) throw new ToolError(`${ref} has no usable footprint, so it cannot be placed.`);
    const side = (input.side as 'top' | 'bottom' | undefined) ?? c.side;
    const rotation = input.rotation === undefined ? undefined : (((Number(input.rotation) % 360) + 360) % 360);
    const moved: BoardComponent = { ...c, side };
    let spot: { x: number; y: number; rot: number } | null = null;
    if (input.edge !== undefined) {
      if (input.x !== undefined || input.y !== undefined) throw new ToolError('Give either edge (with along) or x and y, not both.');
      const edge = input.edge as Edge;
      const bb = outlineBBox(p.board.outline);
      const upright = edge === 'left' || edge === 'right';
      const along = input.along === undefined ? (upright ? (bb.y1 + bb.y2) / 2 : (bb.x1 + bb.x2) / 2) : Number(input.along);
      const smd = (k: BoardComponent): boolean => findFootprint(p, k.footprintId)?.pads.every((q) => q.type === 'smd') ?? false;
      const others = p.board.components.filter((k) => k.ref !== ref && isOnBoard(p, k) && !(k.side !== side && smd(k) && smd(c))).map((k) => boxOf(p, k));
      for (const s of edgeSpots(p, moved, edge, along, 0.6, rotation)) {
        const b = boxOf(p, { ...moved, ...s });
        if (others.some((o) => bboxOverlap(o, b, 0.2))) continue;
        spot = s;
        break;
      }
      if (!spot) throw new ToolError(`${ref} does not fit anywhere along the ${edge} edge. Use another edge, a larger board, or move what is there.`);
    } else {
      if (input.x === undefined || input.y === undefined) throw new ToolError('Give x and y, or an edge.');
      spot = { x: Number(input.x), y: Number(input.y), rot: rotation ?? c.rot };
    }
    const at = spot;
    // On the same side the tracks come along. What cannot be kept tidy that way is open again afterwards.
    const follow = side === c.side && !c.locked && p.board.tracks.length + p.board.vias.length > 0;
    const next = follow ? moveWithTracks(p, [c.id], moveOfPart(c, at)).board : null;
    edit(ctx, (d) => {
      if (next) Object.assign(d.board, { tracks: next.tracks, vias: next.vias });
      Object.assign(d.board.components.find((k) => k.ref === ref)!, { x: at.x, y: at.y, rot: at.rot, side });
    });
    const now = doc.get();
    const problems = placementProblems(now, ref);
    const own = new Set(Object.values(c.padNets));
    const lost = follow ? analyzeConnectivity(now).ratsnest.filter((r) => own.has(r.net)).length - analyzeConnectivity(p).ratsnest.filter((r) => own.has(r.net)).length : 0;
    const stale = follow ? (lost > 0 ? `Its tracks were moved along, but ${lost} connection${lost === 1 ? '' : 's'} had no clean way to the new place and ${lost === 1 ? 'is' : 'are'} open: run autoroute.` : null) : staleRouting(now, [ref]);
    return { ref, x: mm(at.x), y: mm(at.y), rotation: at.rot, side, box: boxText(boxOf(now, boardPart(now, ref))), ...(problems.length ? { problems } : {}), ...(stale ? { routing: stale } : {}) };
  },

  async auto_place(input, ctx) {
    const p = doc.get();
    needParts(p);
    const keep = strings(input.keep), only = strings(input.refs);
    for (const r of [...keep, ...only]) boardPart(p, r);
    if (only.length && input.rearrange) throw new ToolError('Give either refs or rearrange, not both.');
    if (keep.length && !input.rearrange) throw new ToolError('keep only makes sense with rearrange: without it, parts already on the board are never moved.');
    const spacing = input.spacing === undefined ? undefined : Number(input.spacing);
    if (spacing !== undefined && !(spacing >= 0 && spacing <= 20)) throw new ToolError('spacing must be between 0 and 20 mm.');
    const refs = only.length ? only : input.rearrange ? p.board.components.map((c) => c.ref).filter((r) => !keep.includes(r)) : undefined;
    const r = await placeInBackground(p, { refs, spacing, seed: input.seed === undefined ? undefined : Math.round(Number(input.seed)) });
    unchangedSince(p);
    if (!r.placed.length && !r.unplaced.length) return { placed: [], note: 'Every part is already on the board. Use rearrange or refs to move parts.' };
    if (r.placed.length) {
      edit(ctx, (d) => {
        applyPlacement(d, r.placed);
        applyLabels(d, tidyLabels(d, r.placed.map((m) => m.ref)));
      });
    }
    const now = doc.get();
    const size = suggestBoardSize(now);
    const stale = staleRouting(now, r.placed.map((m) => m.ref));
    const missing = missingParts(now);
    const facing = now.board.components.filter((c) => opensOntoBoard(now, c)).map((c) => inward(now, c.ref));
    return {
      placed: r.placed.map((m) => ({ ref: m.ref, x: mm(m.x), y: mm(m.y), rotation: m.rot })),
      ...(r.unplaced.length ? { did_not_fit: r.unplaced, hint: `The board has no free spot left for these. About ${size.width} x ${size.height} mm would hold everything; set_board_outline changes the size.` } : {}),
      ...(facing.length ? { problems: facing } : {}),
      ...(missing.length ? { missing_from_board: missing } : {}),
      ...(stale ? { routing: stale } : {}),
      unrouted_connections: analyzeConnectivity(now).ratsnest.length,
      next: 'Add the ground pour if there is none, then autoroute.',
    };
  },

  async auto_layout(input, ctx) {
    const p = doc.get();
    needParts(p);
    const keep = strings(input.keep);
    for (const r of keep) boardPart(p, r);
    if (keep.length && !input.rearrange) throw new ToolError('keep only makes sense with rearrange: without it, parts already on the board are never moved.');
    const spacing = input.spacing === undefined ? undefined : Number(input.spacing);
    if (spacing !== undefined && !(spacing >= 0 && spacing <= 20)) throw new ToolError('spacing must be between 0 and 20 mm.');
    const refs = input.rearrange ? p.board.components.map((c) => c.ref).filter((r) => !keep.includes(r)) : undefined;
    const r = await layoutInBackground(p, { refs, spacing, seed: input.seed === undefined ? undefined : Math.round(Number(input.seed)) });
    unchangedSince(p);
    if (!r) throw new ToolError('No arrangement was finished in time. Try a larger board, or auto_place and autoroute separately.');
    // Never hand back a worse board than the one that was there: more parts off it, or more connections open.
    const was = { off: parkedParts(p).length, open: analyzeConnectivity(p).ratsnest.length };
    const found = { off: r.place.unplaced.length, open: r.route.failed.length };
    if (!input.even_if_worse && (found.off > was.off || (found.off === was.off && found.open > was.open))) {
      return {
        kept: 'the board as it was',
        because: `The best arrangement found leaves ${found.open} connection${found.open === 1 ? '' : 's'} open${found.off ? ` and ${found.off} part${found.off === 1 ? '' : 's'} off the board` : ''}; the board as it stands has ${was.open} open${was.off ? ` and ${was.off} off the board` : ''}.`,
        next: 'Another seed tries other arrangements; more room (set_board_outline, spacing) helps most. even_if_worse takes the new layout regardless.',
      };
    }
    edit(ctx, (d) => {
      applyLayout(d, r);
      applyLabels(d, tidyLabels(d));
    });
    const now = doc.get();
    const fine = r.route.failed.length ? tooFineForRules(now) : [];
    const facing = now.board.components.filter((c) => opensOntoBoard(now, c)).map((c) => inward(now, c.ref));
    const missing = missingParts(now);
    const size = suggestBoardSize(now);
    return {
      placed: r.place.placed.map((m) => ({ ref: m.ref, x: mm(m.x), y: mm(m.y), rotation: m.rot })),
      ...(r.place.unplaced.length ? { did_not_fit: r.place.unplaced, hint: `About ${size.width} x ${size.height} mm would hold everything; set_board_outline changes the size.` } : {}),
      tracks_added: r.route.tracks.length, vias: r.route.vias.length,
      still_unrouted: r.route.failed.slice(0, 40).map(openLine),
      ...forCurrent(r.route),
      ...(fine.length ? { rules_too_coarse: `${fine.join(', ')} has pads at 0.4 mm pitch or finer. set_design_rules { clearance: ${FINE_PITCH_RULES.clearance}, track_width: ${FINE_PITCH_RULES.trackWidth} } and run this again.` } : {}),
      ...(facing.length ? { problems: facing } : {}),
      ...(missing.length ? { missing_from_board: missing } : {}),
      next: 'check_board, then look at get_board for anything that ought to sit elsewhere.',
    };
  },

  set_design_rules(input, ctx) {
    const rules = doc.get().board.rules;
    const pick = (k: string, now: number): number => (input[k] === undefined ? now : Number(input[k]));
    const next = { clearance: pick('clearance', rules.clearance), trackWidth: pick('track_width', rules.trackWidth), viaDia: pick('via_diameter', rules.viaDia), viaDrill: pick('via_drill', rules.viaDrill) };
    const copper = { ...(input.copper_oz === undefined ? {} : { copperOz: Number(input.copper_oz) }), ...(input.inner_copper_oz === undefined ? {} : { innerCopperOz: Number(input.inner_copper_oz) }) };
    if (Object.values(copper).some((oz) => !(oz >= 0.25 && oz <= 6))) throw new ToolError('Copper is ordered in ounces: 0.5, 1 or 2 as a rule, between 0.25 and 6 here.');
    if (!(next.clearance >= 0.1 && next.clearance <= 5)) throw new ToolError('clearance must be between 0.1 and 5 mm.');
    if (!(next.trackWidth >= rules.minTrackWidth && next.trackWidth <= 10)) throw new ToolError(`track_width must be between ${rules.minTrackWidth} mm (the minimum in the design rules) and 10 mm.`);
    if (!(next.viaDrill >= rules.minDrill && next.viaDrill <= 3)) throw new ToolError(`via_drill must be between ${rules.minDrill} and 3 mm.`);
    const board = doc.get().board;
    const layers = input.copper_layers === undefined ? board.copperLayers : Number(input.copper_layers);
    if (layers !== 2 && layers !== 4) throw new ToolError('copper_layers must be 2 or 4.');
    if (layers === 2 && board.copperLayers === 4) {
      // Copper on a layer that is no longer there would stay in the project and count for nothing.
      const inside = (l: string): boolean => l.startsWith('In');
      const tracks = board.tracks.filter((t) => inside(t.layer)).length, pours = board.zones.filter((z) => !z.keepout && inside(z.layer)).length;
      if (tracks || pours) throw new ToolError(`There is copper on the inner layers (${[tracks ? `${tracks} piece${tracks === 1 ? '' : 's'} of track` : '', pours ? `${pours} pour${pours === 1 ? '' : 's'}` : ''].filter(Boolean).join(' and ')}). Take it away first (clear_routing, remove_copper_pour), or keep four layers.`);
    }
    if (!((next.viaDia - next.viaDrill) / 2 >= rules.minAnnular - 1e-9)) throw new ToolError(`That via leaves a copper ring of ${mm((next.viaDia - next.viaDrill) / 2)} mm; it needs at least ${rules.minAnnular} mm, so via_diameter of ${mm(next.viaDrill + 2 * rules.minAnnular)} or more.`);
    edit(ctx, (d) => {
      Object.assign(d.board.rules, next, copper);
      d.board.copperLayers = layers;
    });
    const laid = doc.get().board.tracks.length, cu = copperOf(doc.get().board.rules);
    return {
      clearance: next.clearance, track_width: next.trackWidth, via: `${next.viaDia}/${next.viaDrill}`, copper_layers: layers,
      copper_oz: layers === 4 ? { outside: cu.outer, inside: cu.inner } : { outside: cu.outer },
      ...(layers !== board.copperLayers ? { layers: layers === 4 ? 'F.Cu, In1.Cu, In2.Cu, B.Cu. The inner layers are usually poured: add_copper_pour with GND on In1.Cu and the main supply on In2.Cu.' : 'F.Cu, B.Cu' } : {}),
      ...(laid ? { note: 'Tracks already laid are unchanged. clear_routing and autoroute to redo them with the new rules.' } : {}),
    };
  },

  set_net_width(input, ctx) {
    const p = doc.get();
    const nets = strings(input.nets);
    const width = Number(input.width);
    if (!nets.length) throw new ToolError('Give at least one net.');
    knownNets(p, nets);
    if (!(width >= p.board.rules.minTrackWidth) || width > 10) throw new ToolError(`The width must be between ${p.board.rules.minTrackWidth} mm (the minimum in the design rules) and 10 mm.`);
    edit(ctx, (d) => {
      d.board.rules.netWidths = { ...d.board.rules.netWidths, ...Object.fromEntries(nets.map((n) => [n, width])) };
    });
    const laid = nets.filter((n) => p.board.tracks.some((t) => t.net === n));
    return { net_widths: doc.get().board.rules.netWidths, ...(laid.length ? { note: `Tracks already laid on ${laid.join(', ')} keep their old width. clear_routing and autoroute to redo them.` } : {}) };
  },

  set_pin_use(input, ctx) {
    const pins = strings(input.pins), use = String(input.use), p = doc.get();
    if (!pins.length) throw new ToolError('Give at least one pin.');
    if (use !== 'sense' && use !== 'power' && use !== 'auto') throw new ToolError('use is "sense", "power" or "auto".');
    const where = pins.map((text) => {
      const dot = text.lastIndexOf('.'), ref = text.slice(0, dot), pin = text.slice(dot + 1);
      if (dot < 1 || !pin) throw new ToolError(`Write a pin as REF.PIN by its number, like U1.8: "${text}" is not one.`);
      for (const s of p.sheets) for (const c of s.components) if (c.ref === ref && findSymbol(p, c.symbolId)?.pins.some((k) => k.number === pin)) return { sheet: s.id, id: c.id, pin };
      throw new ToolError(`There is no pin ${text}. get_pins lists the pin numbers of a part.`);
    });
    edit(ctx, (d) => {
      for (const w of where) {
        const c = d.sheets.find((s) => s.id === w.sheet)!.components.find((k) => k.id === w.id)!;
        const all = { ...c.pinUse };
        if (use === 'auto') delete all[w.pin];
        else all[w.pin] = use;
        if (Object.keys(all).length) c.pinUse = all;
        else delete c.pinUse;
      }
    });
    return { pins, now: use === 'sense' ? 'only measures: no wide copper has to lead there' : use === 'power' ? 'the current of its net goes through it' : 'worked out by the check again' };
  },

  set_net_current(input, ctx) {
    const nets = strings(input.nets), amps = Number(input.amps);
    if (!nets.length) throw new ToolError('Give at least one net.');
    if (!(amps >= 0 && amps <= 100)) throw new ToolError('The current must be between 0 and 100 A.');
    const known = new Set(buildNetlist(doc.get()).netlist.nets.map((n) => n.name));
    for (const n of nets) {
      if (!known.has(n)) throw new ToolError(`There is no net "${n}". Nets: ${[...known].slice(0, 40).join(', ')}.`);
      if (isGroundNetName(n)) throw new ToolError('Ground needs no figure: give the currents of the supplies.');
    }
    edit(ctx, (d) => {
      const all = { ...d.board.rules.netCurrents };
      for (const n of nets) {
        if (amps > 0) all[n] = amps;
        else delete all[n];
      }
      d.board.rules.netCurrents = all;
    });
    const p = doc.get();
    const hot = schematicHeat(p).map((v) => v.message);
    return { net_currents: p.board.rules.netCurrents, ...(hot.length ? { too_hot: hot } : {}) };
  },

  add_copper_pour(input, ctx) {
    const p = doc.get();
    const net = String(input.net).trim();
    const layer = (typeof input.layer === 'string' ? input.layer : 'B.Cu') as CopperLayer;
    if (!copperLayers(p.board.copperLayers).includes(layer)) throw new ToolError(`The board has ${p.board.copperLayers} copper layers, so there is no ${layer}.`);
    knownNets(p, [net]);
    if (p.board.zones.some((z) => !z.keepout && z.net === net && z.layer === layer && coversBoard(p, z))) throw new ToolError(`There is already a ${net} pour on ${layer}.`);
    const id = uid('z');
    edit(ctx, (d) => {
      d.board.zones.push({ id, net, layer, pts: wholeBoard(outlineBBox(p.board.outline)), ...(input.relief && input.relief !== 'through-hole' ? { relief: input.relief as Zone['relief'] } : {}) });
    });
    const now = doc.get();
    const islands = (zoneFills(now).get(id) ?? []).length;
    return {
      net, layer, copper_areas: islands, unrouted_connections: analyzeConnectivity(now).ratsnest.length,
      note: islands
        ? 'Surface-mount pads on the other side still need a via down to the pour; autoroute adds them.'
        : parkedParts(now).length
          ? 'The pour has no copper yet: no pad of this net is on this layer inside the board outline. Place the parts on the board first.'
          : 'The pour has no copper yet because no pad of this net is on this layer. autoroute connects to it with vias where it needs them.',
    };
  },

  add_copper_free_area(input, ctx) {
    const [x1, y1, x2, y2] = [input.x1, input.y1, input.x2, input.y2].map(Number);
    if (![x1, y1, x2, y2].every(Number.isFinite) || x2 - x1 < 0.2 || y2 - y1 < 0.2) throw new ToolError('Give x1 < x2 and y1 < y2, in mm.');
    const id = uid('z');
    edit(ctx, (d) => {
      d.board.zones.push({ id, net: '', layer: 'F.Cu', pts: [x1, y1, x2, y1, x2, y2, x1, y2], keepout: true });
    });
    const inside = runDrc(doc.get()).filter((v) => v.code === 'keepout' && v.ids?.includes(id)).map((v) => v.message);
    return { area: [x1, y1, x2, y2], ...(inside.length ? { copper_in_it: inside.slice(0, 10), note: 'Move these away, or clear_routing and autoroute again.' } : {}) };
  },

  remove_copper_pour(input, ctx) {
    const p = doc.get();
    if (input.id === undefined && input.net === undefined) throw new ToolError('Say which: the id of one pour or area, or the net whose pours go.');
    const net = String(input.net ?? '').trim();
    const hit = p.board.zones.filter((z) => !z.keepout && (input.id !== undefined ? z.id === String(input.id) : z.net === net && (input.layer === undefined || z.layer === input.layer)));
    if (!hit.length) throw new ToolError(input.id !== undefined ? `There is no pour or area with the id ${String(input.id)}. get_board lists them.` : `There is no ${net} pour${input.layer ? ` on ${input.layer}` : ''}.`);
    const ids = new Set(hit.map((z) => z.id));
    edit(ctx, (d) => {
      d.board.zones = d.board.zones.filter((z) => !ids.has(z.id));
    });
    return { removed: hit.map((z) => `${z.net} on ${z.layer}${coversBoard(p, z) ? '' : ` (the area ${z.id})`}`), unrouted_connections: analyzeConnectivity(doc.get()).ratsnest.length };
  },

  async autoroute(input, ctx) {
    const p = doc.get();
    needParts(p);
    const parked = parkedParts(p);
    if (parked.length === p.board.components.length) throw new ToolError('No part is on the board yet, so there is nothing to route. Use place_part and auto_place first.');
    const nets = strings(input.nets);
    if (nets.length) knownNets(p, nets);
    const seed = input.seed === undefined ? undefined : Math.round(Number(input.seed));
    if (seed !== undefined && !Number.isFinite(seed)) throw new ToolError('seed must be a whole number.');
    // Routing afresh starts from the board without the tracks in question, and is compared with the board as it stands.
    const again = input.again === true;
    const off = (net: string): boolean => again && (!nets.length || nets.includes(net));
    const start: Project = again ? { ...p, board: { ...p.board, tracks: p.board.tracks.filter((t) => !off(t.net)), vias: p.board.vias.filter((v) => !off(v.net)) } } : p;
    const was = analyzeConnectivity(p).ratsnest.length;
    const planes = [...planeLayers(p.board).keys()];
    const usePlanes = input.use_plane_layers === true;
    const r = await routeInBackground(start, { nets: nets.length ? nets : undefined, timeBudgetMs: routeBudget(start), seed, ...(usePlanes ? { usePlanes } : {}) });
    unchangedSince(p);
    const fine = r.failed.length ? tooFineForRules(p) : [];
    const next: Project = { ...start, board: { ...start.board, tracks: [...start.board.tracks, ...r.tracks], vias: [...start.board.vias, ...r.vias] } };
    const after = analyzeConnectivity(next), open = after.ratsnest.length;
    const clock = r.byClock ? { stopped_by_the_clock: 'The router ran out of time, so another run may come out differently; what it had by then is what is reported.' } : {};
    // Why what is left is left: an end that no track gets away from stays open whatever the order of the
    // connections, and is the first thing to know about it. (The line from one end to the other says nothing of it.)
    const left = after.ratsnest.filter((q) => !nets.length || nets.includes(q.net)).slice(0, BOXED_ASKED);
    const boxed = [...new Set(left.flatMap((q) => whyOpen(next, after.items, q, { usePlanes, cluster: after.cluster })))];
    if (again && open >= was) {
      // What the routing that was not kept left open, and which of those ends were shut in: a pin that is open in
      // every try is open for a reason that no other order mends.
      return {
        kept: 'the board as it was', open_connections: was, the_new_routing_left_open: open,
        it_left_open: r.failed.slice(0, 40).map(openLine),
        ...(boxed.length ? { of_those_boxed_in: boxed.map((q) => q.split(' is boxed in')[0]) } : {}),
        ...clock,
        hint: 'Another seed takes the connections in another order, which does not help an end that is open in every try. To finish single connections by hand: look_at_board at one end, then route_track and place_via.',
      };
    }
    if (again || r.tracks.length || r.vias.length) {
      edit(ctx, (d) => {
        d.board.tracks = next.board.tracks;
        d.board.vias = next.board.vias;
      });
    }
    // Vias the router could only put on a solder pad: the check warns of each, and one routing is better than another by them.
    const made = new Set(r.vias.map((v) => v.id)), onPads = [...new Set(viasInPads(after.items).filter((q) => made.has(q.via.id)).map((q) => q.pad.label))];
    return {
      // Pieces of copper, not connections: one connection can take several ways, and the ground vias are none.
      tracks_added: r.tracks.length, vias_added: r.vias.length,
      ...(again ? { kept: 'the new routing' } : {}),
      // Both of the whole board, whichever nets were asked for: what was laid need not be what the count fell by.
      open_connections_before: was, open_connections: open,
      still_unrouted: r.failed.slice(0, 40).map(openLine),
      ...(boxed.length ? { boxed_in: boxed, boxed_in_means: 'These ends stay open whatever seed is tried: no track gets away from them as the board stands. Make room there first (via_room says where a via fits and what it lacks), then autoroute the net again.' } : {}),
      ...(onPads.length ? { vias_on_solder_pads: onPads.slice(0, 30), vias_on_solder_pads_means: 'The router found no other place for these vias. check_board warns of each; move_copper takes one off its pad where via_room finds room.' } : {}),
      ...forCurrent(r),
      ...clock,
      ...(parked.length ? { parked_parts_cannot_be_routed: parked } : {}),
      ...(fine.length ? { rules_too_coarse: `${fine.join(', ')} has pads at 0.4 mm pitch or finer. clear_routing, then set_design_rules { clearance: ${FINE_PITCH_RULES.clearance}, track_width: ${FINE_PITCH_RULES.trackWidth} } and autoroute again.` } : {}),
      ...(r.failed.length ? { hint: 'Ways to get the rest through: look_at_board at one end of an open connection and finish it with route_track and place_via; move the parts involved further apart; autoroute with again and another seed, which keeps the better of the two; or clear_routing and auto_place with rearrange and another seed, then route again.' } : {}),
      ...(r.failed.length && planes.length && !usePlanes ? { planes_kept_whole: `${planes.join(' and ')} ${planes.length === 1 ? 'is a plane' : 'are planes'} and got no tracks. use_plane_layers lets the router onto ${planes.length === 1 ? 'it' : 'them'} for what is left, which cuts ${planes.length === 1 ? 'it' : 'them'} up: a last resort.` } : {}),
    };
  },

  clear_routing(input, ctx) {
    const p = doc.get();
    const nets = strings(input.nets);
    const gone = (net: string): boolean => !nets.length || nets.includes(net);
    const tracks = p.board.tracks.filter((t) => gone(t.net)).length, vias = p.board.vias.filter((v) => gone(v.net)).length;
    if (tracks + vias) {
      edit(ctx, (d) => {
        d.board.tracks = d.board.tracks.filter((t) => !gone(t.net));
        d.board.vias = d.board.vias.filter((v) => !gone(v.net));
      });
    }
    return { tracks_removed: tracks, vias_removed: vias, unrouted_connections: analyzeConnectivity(doc.get()).ratsnest.length };
  },

  tidy_labels(_input, ctx) {
    needParts(doc.get());
    const r = tidyLabels(doc.get());
    // How many labels were looked at says nothing of what was done: how many stand elsewhere now does.
    const before = new Map(doc.get().board.components.map((c) => [c.id, JSON.stringify(c.label ?? null)]));
    edit(ctx, (d) => applyLabels(d, r));
    const moved = doc.get().board.components.filter((c) => JSON.stringify(c.label ?? null) !== before.get(c.id)).map((c) => c.ref);
    return { labels: r.labels.size, moved: moved.length, ...(moved.length ? { moved_labels_of: moved.slice(0, 40) } : {}), ...(r.hidden.length ? { not_printed_for_lack_of_room: r.hidden } : {}) };
  },

  add_board_text(input, ctx) {
    const p = doc.get();
    const text = String(input.text).trim();
    if (!text) throw new ToolError('The text is empty.');
    const layer = input.side === 'bottom' ? 'B.SilkS' as const : 'F.SilkS' as const;
    const same = p.board.graphics.find((g) => g.kind === 'text' && g.text === text && g.layer === layer);
    if (input.remove) {
      if (!same) throw new ToolError(`"${text}" is not printed on that side.`);
      edit(ctx, (d) => {
        d.board.graphics = d.board.graphics.filter((g) => g.id !== same.id);
      });
      return { removed: text };
    }
    if (input.x === undefined || input.y === undefined) throw new ToolError('Give x and y for the centre of the text.');
    const size = input.size === undefined ? 1 : Number(input.size);
    if (!(size >= 0.5 && size <= 20)) throw new ToolError('size must be between 0.5 and 20 mm.');
    const x = Number(input.x), y = Number(input.y), rot = ((Number(input.rotation ?? 0) % 360) + 360) % 360;
    edit(ctx, (d) => {
      const g = { id: same?.id ?? uid('g'), layer, kind: 'text' as const, text, x, y, size, rot };
      const at = d.board.graphics.findIndex((k) => k.id === g.id);
      if (at >= 0) d.board.graphics[at] = g;
      else d.board.graphics.push(g);
    });
    // The box the letters cover, and what lies under it.
    const hw = textWidth(text, size) / 2 + strokeWidth(size) / 2, hh = size / 2 + strokeWidth(size) / 2;
    const corners = [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(([cx, cy]) => rotatePt(cx, cy, rot)).map((q) => ({ x: x + q.x, y: y + q.y }));
    const box: BBox = { x1: Math.min(...corners.map((q) => q.x)), y1: Math.min(...corners.map((q) => q.y)), x2: Math.max(...corners.map((q) => q.x)), y2: Math.max(...corners.map((q) => q.y)) };
    const poly = outlineToPoly(p.board.outline, 0.05);
    const copper: CopperLayer = layer === 'F.SilkS' ? 'F.Cu' : 'B.Cu';
    const pads = copperItems(p).filter((it) => it.kind === 'pad' && it.layers.includes(copper) && bboxOverlap(primBBox(it.prim), box, 0)).map((it) => it.label);
    const problems = [
      ...(corners.some((q) => !pointInPoly(q.x, q.y, poly)) ? ['runs over the board edge'] : []),
      ...(pads.length ? [`prints over pads ${[...new Set(pads)].slice(0, 8).join(', ')}: ink on a pad is removed, so part of the text would be missing`] : []),
      ...(size < 0.8 ? ['letters under 0.8 mm may not print legibly'] : []),
    ];
    return { text, box: boxText(box), ...(problems.length ? { problems } : {}) };
  },

  check_board() {
    const p = doc.get();
    needParts(p);
    const v = runDrc(p);
    const parked = parkedParts(p), missing = missingParts(p);
    // A part still parked beside the board fails every edge test; say it once instead.
    const ids = new Set(p.board.components.filter((c) => parked.includes(c.ref)).map((c) => c.id));
    const real = v.filter((x) => x.code !== 'unrouted' && x.code !== 'not-on-board' && (DRIFT_CODES.has(x.code) || !x.ids?.some((id) => ids.has(id))));
    const facing = p.board.components.filter((c) => opensOntoBoard(p, c)).map((c) => inward(p, c.ref));
    const unrouted = v.filter((x) => x.code === 'unrouted').map((x) => x.message.replace(/^Unrouted: /, ''));
    const at = withPlace;
    // Warnings that were accepted are set aside: they neither count nor stand among the rest.
    const set = real.filter((x) => x.accepted), open = real.filter((x) => !x.accepted);
    // Whose way back through ground was judged: without this, no warning about a ground pin reads the same
    // whether its copper was found good or was never looked at.
    const back = groundParts(p).flatMap((g) => g.parts.map((q) => `${q.ref.replace(/\+/g, ', ')}: ${amount(q.amps)}${q.atMost ? ' at most' : ''}`));
    // Copper that carries less than the current stated for it and still as much as the check lets pass: no warning,
    // but where the board is nearest to one, and nobody should have to ask pair by pair to find it.
    const warned = new Set(v.filter((x) => x.code === 'track-current').map(warningKey));
    const short = belowStated(p, copperItems(p)).filter((x) => !warned.has(warningKey(x)));
    return {
      ready: !open.length && !facing.length && !unrouted.length && !parked.length && !missing.length,
      errors: open.filter((x) => x.severity === 'error').slice(0, 40).map(at),
      warnings: [...facing, ...open.filter((x) => x.severity === 'warning').slice(0, 40).map((x) => `${at(x)} [${warningName(x)}]`)],
      ...(set.length ? { accepted_warnings: set.slice(0, 40).map((x) => `${x.message} [${warningName(x)}] Accepted: ${x.accepted!.note || 'no reason given'}`) } : {}),
      unrouted: unrouted.slice(0, 40),
      ...(unrouted.length > 40 ? { unrouted_total: unrouted.length } : {}),
      ...(parked.length ? { parked_off_board: parked } : {}),
      ...(missing.length ? { missing_from_board: missing } : {}),
      ...(short.length ? { short_of_the_stated_current: short.slice(0, 30).map(at), short_means: 'No warnings: the check speaks up only where copper carries less than about three quarters of its current (it then runs twice as warm as a track is laid out for), and a board with these is ready. They are the places nearest to a warning, each with what would bring it to the full current: worth doing where there is room.' } : {}),
      ...(back.length ? { ground_judged_for: back.slice(0, 30), ground_judged_means: 'The copper between the ground pads of these parts was held to what comes back through them. The ground pins of other parts were not judged: nothing certain is known of their current (set_pin_use on a supply pin says that a chip carries it).' } : {}),
    };
  },

  accept_warnings(input, ctx) {
    const p = doc.get();
    needParts(p);
    const all = runDrc(p).filter((x) => x.severity === 'warning'), names = strings(input.warnings), back = input.bring_back === true;
    if (!names.length) throw new ToolError('Name the warnings: check_board gives each one a name in brackets.');
    const reason = String(input.reason ?? '').trim();
    if (!back && reason.length < 8) throw new ToolError('Say why these warnings are harmless here: the person reads the reason beside them.');
    const found = names.map((n) => all.find((x) => warningName(x) === n.replace(/^\[|\]$/g, '')));
    const unknown = names.filter((_, i) => !found[i]);
    if (unknown.length) throw new ToolError(`No warning is called ${unknown.join(', ')}. Run check_board again: a warning changes its name when the copper it is about changes. Errors cannot be accepted.`);
    // Accepting again gives a warning its new reason; only what was accepted can be brought back.
    const which = found.map((x) => x!).filter((x) => !back || !!x.accepted);
    edit(ctx, (d) => {
      if (back) bringBack(d.board, which);
      else acceptWarnings(d.board, all, which, reason);
    });
    const left = runDrc(doc.get()).filter((x) => x.severity === 'warning');
    return { [back ? 'count_again' : 'accepted']: which.map((x) => x.message), warnings_left: left.filter((x) => !x.accepted).length, accepted_in_all: left.filter((x) => x.accepted).length };
  },
};
