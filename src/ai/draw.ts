// Turns what the assistant connected by name into a drawn schematic: keeps track
// of the parts added in a turn, and has them arranged and wired when the turn
// ends or a board is about to be made from them.
import { doc } from '../core/store';
import { getSheet } from '../core/build';
import { findSymbol } from '../library';
import { arrangeInBackground } from '../pcb/background';
import { applyArranged } from '../schematic/arrange';
import { edit, TIDYING, type ToolContext, ToolError } from './toolkit';

/** Note that parts were added to the current sheet, so that they get arranged and wired. */
export function addedParts(ctx: ToolContext, refs: string[]): void {
  ctx.made.set(ctx.sheetId, new Set([...(ctx.made.get(ctx.sheetId) ?? []), ...refs]));
  ctx.loose.add(ctx.sheetId);
}
/** A connection of a part added in this turn changed: its sheet has to be drawn again. */
export function rewired(ctx: ToolContext, sheetId: string, ref: string): void {
  if (ctx.made.get(sheetId)?.has(ref)) ctx.loose.add(sheetId);
}

/**
 * Arrange and wire what was added to a sheet in this turn, or all of it. A sheet
 * that held nothing before is the assistant's own work and is always done whole.
 */
export async function arrange(ctx: ToolContext, sheetId: string, everything: boolean): Promise<{ arranged: number; wired_nets: string[]; joined_by_name: string[] } | null> {
  const p = doc.get();
  const sheet = getSheet(p, sheetId);
  const refs = sheet.components.filter((c) => !findSymbol(p, c.symbolId)?.power).map((c) => c.ref);
  const made = ctx.made.get(sheet.id) ?? new Set<string>();
  const r = await arrangeInBackground(p, sheet.id, everything || refs.every((x) => made.has(x)) ? {} : { refs: refs.filter((x) => made.has(x)) });
  if (doc.get().sheets !== p.sheets) throw new ToolError('The schematic was changed while it was being arranged, so the result was dropped.');
  ctx.loose.delete(sheet.id);
  if (!r) return null;
  edit(ctx, (d) => applyArranged(d, r));
  ctx.cursor = null;
  return { arranged: r.refs.length, wired_nets: r.wired, joined_by_name: r.tagged };
}

/** Called when a turn is over: nothing the assistant added stays behind as loose parts. */
export async function arrangeLoose(ctx: ToolContext): Promise<void> {
  const tool = ctx.tool;
  ctx.tool = TIDYING;
  try {
    for (const id of [...ctx.loose]) if (doc.get().sheets.some((s) => s.id === id)) await arrange(ctx, id, false);
  } finally {
    ctx.tool = tool;
  }
}
