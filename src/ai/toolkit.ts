// What the assistant's schematic tools (tools.ts) and board tools
// (boardTools.ts) share.
import type Anthropic from '@anthropic-ai/sdk';
import type { Project } from '../core/types';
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
}

export function newToolContext(): ToolContext {
  return { project: doc.generation, sheetId: ui.get().sheetId, changed: false, made: new Map(), loose: new Set(), cursor: null };
}

/** A problem the model can act on. Its message is passed on as it is. */
export class ToolError extends Error {}

/** The person opened another project since the turn began: nothing more may be written. */
export const projectGone = (ctx: ToolContext): boolean => doc.generation !== ctx.project;

/** Change the design. The chat loop commits everything from one turn as one undo step. */
export function edit(ctx: ToolContext, fn: (d: Project) => void): void {
  if (projectGone(ctx)) throw new ToolError('The person opened another project while this was running, so nothing was changed.');
  doc.update(fn, { transient: true });
  ctx.changed = true;
}

export type Handler = (input: Input, ctx: ToolContext) => unknown | Promise<unknown>;
