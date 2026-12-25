// The ids KiCad keeps for everything in its files (UUIDs), made from this
// program's own ids. The same thing gets the same id every time, so a design
// that is exported again still fits the one KiCad already has: the board finds
// its parts in the schematic by these ids.
import type { FootprintDef, Project, Sheet } from '../core/types';
import { findSymbol } from '../library';

/** The library KiCad is told the symbols and footprints of a design come from. */
export const LIB = 'CircuitStudio';
/** A footprint's name in that library. The schematic and the board have to name it alike. */
export const footprintName = (fp: Pick<FootprintDef, 'id' | 'name'>): string => (fp.name || fp.id).replace(/[^\w.+-]/g, '_');

/** 128 bits out of a text, as four numbers (cyrb128). */
function mix(text: string): [number, number, number, number] {
  let h1 = 1779033703, h2 = 3144134277, h3 = 1013904242, h4 = 2773480762;
  for (let i = 0; i < text.length; i++) {
    const k = text.charCodeAt(i);
    h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
    h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
    h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
    h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
  }
  h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
  h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
  h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
  h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
  h1 ^= h2 ^ h3 ^ h4;
  return [h1 >>> 0, (h2 ^ h1) >>> 0, (h3 ^ h1) >>> 0, (h4 ^ h1) >>> 0];
}

/** The id of a thing in KiCad's files: the same for the same words, in the form of a UUID. */
export function kicadId(...what: string[]): string {
  const hex = mix(what.join('\u0001')).map((n) => n.toString(16).padStart(8, '0')).join('');
  // The two places a UUID says what kind it is: "made at random" (4) and the usual layout (8 to b).
  const kind = '89ab'[parseInt(hex[16], 16) & 3];
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${kind}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** The first sheet is the one KiCad opens; the others hang below it as boxes drawn on it. */
export const rootId = (project: Pick<Project, 'sheets'>): string => kicadId('root', project.sheets[0]?.id ?? '');
/** The box on the first sheet that stands for another sheet. */
export const sheetBoxId = (sheet: Sheet): string => kicadId('sheet', sheet.id);
export const symbolUuid = (componentId: string): string => kicadId('symbol', componentId);

/**
 * Where KiCad's board looks for each part in the schematic: "/" and the id of its symbol, with
 * the id of its sheet's box in front when it is not on the first sheet. By reference. A part
 * drawn as several units is found by the first of them.
 */
export function symbolPaths(project: Project): Map<string, string> {
  const first = new Map<string, { unit: number; path: string }>();
  project.sheets.forEach((sheet, i) => {
    for (const c of sheet.components) {
      const unit = c.unit ?? 1, had = first.get(c.ref);
      if ((had && had.unit <= unit) || findSymbol(project, c.symbolId)?.power) continue;
      first.set(c.ref, { unit, path: `${i ? `/${sheetBoxId(sheet)}` : ''}/${symbolUuid(c.id)}` });
    }
  });
  return new Map([...first].map(([ref, f]) => [ref, f.path]));
}
