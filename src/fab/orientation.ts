// How a part is turned in JLCPCB's library compared with the footprint on the
// board.
//
// The rotation in a placement file is measured from the way the assembler's own
// library draws the part, and that is not how every footprint here is drawn: a
// SOIC-8 has its rows left and right with pin 1 at the top left, JLCPCB's has
// them above and below. Writing our angle for it would solder the chip a
// quarter-turn out.
//
// JLCPCB's library is EasyEDA's, so the offset is found by laying our pads over
// the pads EasyEDA draws for that LCSC part number. Pads are matched by
// number, except on two-pin parts with named poles (diodes, LEDs, polarised
// capacitors), which are matched by pole: makers do not agree on which end of
// an LED is pin 1.
import type { BoardComponent, FootprintDef, Project, SymbolDef } from '../core/types';
import { rotatePt } from '../core/geom';
import { findFootprint, findSymbol } from '../library';
import { isLcscSku } from './bom';

/** Quarter-turns counter-clockwise, in degrees. */
export type Turn = 0 | 90 | 180 | 270;

export interface Drawing {
  footprint: FootprintDef;
  symbol?: SymbolDef;
}

const MINUS = /^(K|C|CATHODE|-|NEG|NEGATIVE)$/i, PLUS = /^(A|ANODE|\+|POS|POSITIVE)$/i;

/** Pad number -> "+" or "-" for a two-pin part whose symbol names its poles. */
function poles(sym: SymbolDef | undefined): Map<string, string> | null {
  if (!sym || sym.pins.length !== 2) return null;
  const out = new Map<string, string>();
  for (const p of sym.pins) {
    const name = p.name.trim();
    if (MINUS.test(name)) out.set(p.number, '-');
    else if (PLUS.test(name)) out.set(p.number, '+');
  }
  return new Set(out.values()).size === 2 ? out : null;
}

interface Spot { label: string; x: number; y: number }

function spots(d: Drawing, names: Map<string, string> | null): Spot[] {
  const pads = d.footprint.pads.filter((p) => p.type !== 'npth' && p.number);
  const list = pads.map((p) => ({ label: names?.get(p.number) ?? p.number, x: p.x, y: p.y }));
  if (!list.length) return [];
  // Measure from the middle of the pads: the two drawings may have their origins in different places.
  const cx = (Math.min(...list.map((s) => s.x)) + Math.max(...list.map((s) => s.x))) / 2;
  const cy = (Math.min(...list.map((s) => s.y)) + Math.max(...list.map((s) => s.y))) / 2;
  return list.map((s) => ({ ...s, x: s.x - cx, y: s.y - cy }));
}

/**
 * The quarter-turn that takes our drawing of a part to the supplier's, or null
 * when the two do not match well enough to tell (a different package, or
 * different pad names).
 */
export function supplierTurn(ours: Drawing, theirs: Drawing): Turn | null {
  const a = poles(ours.symbol), b = poles(theirs.symbol);
  const named = a && b;
  // One side knows the poles and the other does not: pad numbers would be a guess.
  if (a && !b) return null;
  const mine = spots(ours, named ? a : null), other = spots(theirs, named ? b : null);
  if (mine.length < 2 || other.length < 2) return null;
  const shared = other.filter((s) => mine.some((m) => m.label === s.label));
  if (new Set(shared.map((s) => s.label)).size < 2 || shared.length < other.length * 0.6) return null;
  const size = Math.max(...other.map((s) => Math.hypot(s.x, s.y)));
  const errors = ([0, 90, 180, 270] as Turn[]).map((turn) => {
    const at = mine.map((m) => ({ label: m.label, ...rotatePt(m.x, m.y, turn) }));
    const total = shared.reduce((sum, s) => sum + Math.min(...at.filter((m) => m.label === s.label).map((m) => Math.hypot(m.x - s.x, m.y - s.y))), 0);
    return { turn, error: total / shared.length };
  }).sort((p, q) => p.error - q.error);
  if (errors[0].error > 0.25 * size || errors[1].error < errors[0].error + 0.25 * size) return null;
  return errors[0].turn;
}

/** Key for a looked-up turn: the same number on another footprint is another question. */
export const turnKey = (c: Pick<BoardComponent, 'footprintId' | 'part'>): string => `${c.part?.sku ?? ''}|${c.footprintId}`;

/** Parts whose turn has to be looked up with the supplier, one entry per part number and footprint. */
export function turnsNeeded(project: Project): { key: string; sku: string; drawing: Drawing }[] {
  const out = new Map<string, { key: string; sku: string; drawing: Drawing }>();
  for (const c of project.board.components) {
    const fp = findFootprint(project, c.footprintId);
    if (!fp?.smd || c.dnp || fp.source === 'easyeda' || !isLcscSku(c.part?.supplier ?? '', c.part?.sku ?? '')) continue;
    const key = turnKey(c);
    if (!out.has(key)) out.set(key, { key, sku: c.part!.sku!, drawing: { footprint: fp, symbol: symbolOf(project, c.ref) } });
  }
  return [...out.values()];
}

function symbolOf(project: Project, ref: string): SymbolDef | undefined {
  for (const s of project.sheets) {
    const c = s.components.find((k) => k.ref === ref);
    if (c) return findSymbol(project, c.symbolId);
  }
  return undefined;
}

/** Turns found so far, by turnKey. Null: the supplier has no drawing, or one that does not match. */
export type Turns = ReadonlyMap<string, Turn | null>;

/** Ask the supplier for the drawing of every part that needs it. A part that cannot be read comes back as null. */
export async function lookUpTurns(project: Project, fetchPart: (sku: string) => Promise<Drawing>, known: Turns = new Map()): Promise<Map<string, Turn | null>> {
  const out = new Map(known);
  const todo = turnsNeeded(project).filter((n) => !out.has(n.key));
  for (let i = 0; i < todo.length; i += 6) {
    await Promise.all(todo.slice(i, i + 6).map(async (n) => {
      try {
        out.set(n.key, supplierTurn(n.drawing, await fetchPart(n.sku)));
      } catch {
        out.set(n.key, null);
      }
    }));
  }
  return out;
}

/**
 * Families that EasyEDA draws one way only: every one of 60 catalogue parts
 * measured with supplierTurn on 2026-12-15 gave the same turn. Left out on
 * purpose, because parts of one family came out both ways: SOT-23-5, SOT-23-6
 * and SOT-223 (90 and 180), QFN (0 and 90), LEDs, SMA diodes (0 and 180).
 */
const FAMILY_TURN: [RegExp, Turn][] = [
  [/^SOT-23$/, 180],
  [/^(SOIC|TSSOP|TQFP|LQFP)-/, 90],
  [/^Crystal_SMD_3225-4Pin$/, 0],
];

/**
 * How far the part is turned in the assembler's library. `sure` is false when
 * nothing confirms it, and the person has to look at the assembler's preview.
 */
export function partTurn(project: Project, c: BoardComponent, turns?: Turns): { turn: Turn; sure: boolean } {
  const fp = findFootprint(project, c.footprintId);
  // Imported footprints are the supplier's own drawing.
  if (!fp || fp.source === 'easyeda') return { turn: 0, sure: true };
  const found = turns?.get(turnKey(c));
  if (found !== undefined && found !== null) return { turn: found, sure: true };
  const family = FAMILY_TURN.find(([re]) => re.test(fp.id));
  if (family) return { turn: family[1], sure: true };
  const pads = fp.pads.filter((p) => p.type !== 'npth');
  const polar = !!poles(symbolOf(project, c.ref)) || /^(LED|D|CP)_/.test(fp.id);
  return { turn: 0, sure: pads.length === 2 && !polar };
}
