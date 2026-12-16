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
  sheetId: string;
  /** Set once any tool has edited the design in this turn. */
  changed: boolean;
  /** Where the next automatically placed part goes. */
  cursor: { x0: number; x: number; y: number; rowH: number } | null;
}

export function newToolContext(): ToolContext {
  return { sheetId: ui.get().sheetId, changed: false, cursor: null };
}

/** A problem the model can act on. Its message is passed on as it is. */
export class ToolError extends Error {}

/** Change the design. The chat loop commits everything from one turn as one undo step. */
export function edit(ctx: ToolContext, fn: (d: Project) => void): void {
  doc.update(fn, { transient: true });
  ctx.changed = true;
}

export type Handler = (input: Input, ctx: ToolContext) => unknown | Promise<unknown>;
