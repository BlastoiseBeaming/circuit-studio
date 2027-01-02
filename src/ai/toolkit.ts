// What the assistant's schematic tools (tools.ts) and board tools
// (boardTools.ts) share.
import type Anthropic from '@anthropic-ai/sdk';
import type { Project, Violation, Zone } from '../core/types';
import { outlineToPoly, pointInPoly, pointPolyEdgeDist, polyBBox } from '../core/geom';
import { unfedFills, zoneFills, type ZoneFill } from '../core/zones';
import { doc, ui } from '../core/store';

export type Schema = Anthropic.Beta.BetaTool['input_schema'];
export type Input = Record<string, unknown>;

export const str = (description: string) => ({ type: 'string', description });
export const num = (description: string) => ({ type: 'number', description });
export const obj = (properties: Record<string, unknown>, required: string[] = []): Schema => ({ type: 'object', properties, required, additionalProperties: false });

export interface ToolContext {
  /** Which project this turn works on (DocStore.generation). */
  project: number;
  sheetId: string;
  /** Set once any tool has edited the design in this turn. */
  changed: boolean;
  /** References of the parts added in this turn, by sheet. */
  made: Map<string, Set<string>>;
  /** Sheets whose new parts still lie about unarranged, each pin with a name tag. */
  loose: Set<string>;
  /** Where the next automatically placed part goes. */
  cursor: { x0: number; x: number; y: number; rowH: number } | null;
  /** The tool call being carried out: its name, and a number that goes up with every call. */
  tool: string;
  call: number;
}

export function newToolContext(): ToolContext {
  return { project: doc.generation, sheetId: ui.get().sheetId, changed: false, made: new Map(), loose: new Set(), cursor: null, tool: '', call: 0 };
}

/**
 * Whether a pour's outline takes in the whole board: a plane, as `add_copper_pour` makes one or as it was
 * drawn along the board's edge, and not an area of a shape of its own. Every corner of the board is in it or on it.
 */
export function coversBoard(p: Project, z: Zone): boolean {
  const edge = outlineToPoly(p.board.outline, 0.05);
  for (let i = 0; i < edge.length; i += 2) if (!pointInPoly(edge[i], edge[i + 1], z.pts) && pointPolyEdgeDist(edge[i], edge[i + 1], z.pts) > 0.01) return false;
  return true;
}

/** A pour in one line of a list: which it is, what it covers, and whether it has copper or still waits for some. */
export function pourLine(p: Project, z: Zone, fills: Map<string, ZoneFill> = zoneFills(p)): Record<string, unknown> {
  const b = polyBBox(z.pts), copper = (fills.get(z.id) ?? []).length > 0, r = (v: number): number => Math.round(v * 100) / 100;
  return {
    id: z.id, net: z.net, layer: z.layer, covers: coversBoard(p, z) ? 'the whole board' : [r(b.x1), r(b.y1), r(b.x2), r(b.y2)], has_copper: copper,
    ...(!copper && (unfedFills(p).get(z.id) ?? []).length ? { waits_for: `a via or track of ${z.net} to land in it` } : {}),
  };
}

/** A problem the model can act on. Its message is passed on as it is. */
export class ToolError extends Error {}

/** What the board check says, with where on the board it says it of: pieces put down several at once are told apart by that. */
export const withPlace = (v: Violation): string => (v.x === undefined ? v.message : `${v.message} (near ${Math.round(v.x * 100) / 100}, ${Math.round((v.y ?? 0) * 100) / 100})`);

/** The person opened another project since the turn began: nothing more may be written. */
export const projectGone = (ctx: ToolContext): boolean => doc.generation !== ctx.project;

// What the assistants changed, call by call, newest last, so that the `undo` tool can take it back.
// The person's own Undo knows nothing of this and needs nothing from it: an entry counts only while
// the design is still exactly what that call left behind.
interface Done {
  tool: string;
  ctx: ToolContext;
  call: number;
  generation: number;
  before: Project;
  after: Project;
}
const KEPT = 40;
let journal: Done[] = [];
/** What a call is named while the schematic is being arranged and wired for it (draw.ts). */
export const TIDYING = 'arranging the schematic';

function note(ctx: ToolContext, before: Project): void {
  const after = doc.get();
  if (after === before) return;
  const top = journal[journal.length - 1];
  // Several edits of one call are one entry, and the arranging that follows a change belongs to that change.
  if (top && top.after === before && top.ctx === ctx && (top.call === ctx.call || ctx.tool === TIDYING)) {
    top.after = after;
    if (top.tool === TIDYING) top.tool = ctx.tool;
  } else journal = [...journal.filter((d) => d.generation === doc.generation), { tool: ctx.tool || 'a change', ctx, call: ctx.call, generation: doc.generation, before, after }].slice(-KEPT);
}

/** Change the design. The chat loop commits everything from one turn as one undo step. */
export function edit(ctx: ToolContext, fn: (d: Project) => void): void {
  if (projectGone(ctx)) throw new ToolError('The person opened another project while this was running, so nothing was changed.');
  const before = doc.get();
  doc.update(fn, { transient: true });
  ctx.changed = true;
  note(ctx, before);
}

/**
 * Take back what the last `steps` tool calls changed, newest first, and say which they were.
 * It stops where the design is no longer what a call left behind: the person has edited or
 * undone something since, and what lies under their work is not the assistant's to take back.
 */
export function takeBack(ctx: ToolContext, steps: number): string[] {
  if (projectGone(ctx)) throw new ToolError('The person opened another project while this was running, so nothing was changed.');
  journal = journal.filter((d) => d.generation === doc.generation);
  const taken: string[] = [];
  while (taken.length < steps) {
    const top = journal[journal.length - 1];
    if (!top || doc.get() !== top.after) break;
    journal.pop();
    doc.update(() => top.before as unknown as void, { transient: true });
    ctx.changed = true;
    taken.push(top.tool);
  }
  return taken;
}

/** How many changes `takeBack` could take back right now. */
export function takeable(): number {
  let n = 0, state = doc.get();
  for (let i = journal.length - 1; i >= 0 && journal[i].generation === doc.generation && journal[i].after === state; i--) {
    state = journal[i].before;
    n++;
  }
  return n;
}

export type Handler = (input: Input, ctx: ToolContext) => unknown | Promise<unknown>;
