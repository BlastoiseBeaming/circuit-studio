// Fabrication outputs: Gerber layers, Excellon drill files, bill of materials
// and component placement list, all in one coordinate frame (coords.ts).
import { strToU8, zipSync } from 'fflate';
import type { Project } from '../core/types';
import { fpToWorld, outlineToPoly, pointInPoly } from '../core/geom';
import { copperLayers } from '../core/shapes';
import { buildNetlist } from '../core/netlist';
import { findFootprint } from '../library';
import { type BomRow, bomCsv, generateBom, isLcscSku, naturalCompare } from './bom';
import { fabFrame, outlineUsable } from './coords';
import { cplCsv, generateCpl } from './cpl';
import { drillHoles, excellon } from './drill';
import type { Turns } from './orientation';
import { type FabContext, type Placed, layerSpecs, plotLayer } from './gerber';

export interface FabFile {
  name: string;
  content: string;
  description: string;
}

export interface FabPackage {
  files: FabFile[];
  /** Things a fabricator would reject or the user should know about. */
  warnings: string[];
}

export { type BomRow, generateBom, bomCsv } from './bom';
export { type CplRow, generateCpl, cplCsv, placementRotation } from './cpl';
export { type FabFrame, fabFrame } from './coords';
export { lookUpTurns, turnsNeeded, type Turns } from './orientation';
export { type TextStrokes, footprintTextStrokes, boardTextStrokes, footprintText, MASK_EXPANSION, NPTH_MASK_OVERSIZE, EDGE_WIDTH } from './gerber';

/** Project name made safe for a file name. */
export function fileBase(name: string): string {
  const s = name.trim().replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[_.]+|[_.]+$/g, '');
  return s || 'board';
}

const list = (items: string[], max = 8): string =>
  items.length <= max ? items.join(', ') : `${items.slice(0, max).join(', ')} and ${items.length - max} more`;

/** Problems that are visible in the design itself, before any file is written. */
function designWarnings(ctx: FabContext, bom: BomRow[]): void {
  const { project, warnings } = ctx;
  const board = project.board;
  const layers = copperLayers(board.copperLayers);

  // Copper the stack-up has no layer for.
  const strayTracks = board.tracks.filter((t) => !layers.includes(t.layer)).length;
  if (strayTracks) warnings.push(`${strayTracks} track(s) are on inner layers but the board has ${board.copperLayers} copper layers; they are not in any file.`);
  for (const z of board.zones) {
    const where = `Copper zone on ${z.layer}${z.net ? ` (net ${z.net})` : ''}`;
    if (!layers.includes(z.layer)) warnings.push(`${where} is on a layer this ${board.copperLayers}-layer board does not have; it is not in any file.`);
    else if (!z.filled || !z.filled.length) warnings.push(`${where} has not been filled; the Gerber has no copper for it.`);
  }

  // Parts and copper off the board.
  if (ctx.frame.fromOutline) {
    const outline = outlineToPoly(board.outline, 0.01);
    const cutouts = board.cutouts.filter(outlineUsable).map((c) => outlineToPoly(c, 0.01));
    const onBoard = (x: number, y: number): boolean => pointInPoly(x, y, outline) && !cutouts.some((c) => pointInPoly(x, y, c));
    const offParts = ctx.placed
      .filter(({ comp, fp }) => !onBoard(comp.x, comp.y) || fp.pads.some((pad) => {
        const p = fpToWorld(comp, pad.x, pad.y);
        return !onBoard(p.x, p.y);
      }))
      .map(({ comp }) => comp.ref)
      .sort(naturalCompare);
    if (offParts.length) warnings.push(`Outside the board outline (or in a cutout): ${list(offParts)}.`);
    const offTracks = board.tracks.filter((t) => layers.includes(t.layer) && (!onBoard(t.x1, t.y1) || !onBoard(t.x2, t.y2))).length;
    const offVias = board.vias.filter((v) => !onBoard(v.x, v.y)).length;
    if (offTracks || offVias) warnings.push(`${offTracks} track(s) and ${offVias} via(s) reach outside the board outline.`);
  }

  // Reference designators must be unique for the BOM and placement files to make sense.
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const c of board.components) (seen.has(c.ref) ? dup : seen).add(c.ref);
  if (dup.size) warnings.push(`Duplicate reference designators on the board: ${list([...dup].sort(naturalCompare))}.`);

  // Schematic parts that never made it onto the board.
  try {
    const missing = buildNetlist(project).netlist.components
      .filter((nc) => !seen.has(nc.ref))
      .map((nc) => nc.ref)
      .sort(naturalCompare);
    if (missing.length) warnings.push(`In the schematic but not on the board (no footprint, or the board was not synced): ${list(missing)}.`);
  } catch {
    // A broken schematic must not stop the board from being exported.
  }

  const noSku = bom.filter((r) => !isLcscSku(r.supplier, r.sku)).length;
  if (noSku) warnings.push(`${noSku} of ${bom.length} BOM line(s) have no LCSC part number; JLCPCB assembly needs one for every part it places.`);
}

/**
 * Every Gerber, drill, BOM and placement file for the board. `turns` is what
 * lookUpTurns found; without it, parts whose rotation depends on the exact part
 * number are listed in the warnings.
 */
export function generateFab(project: Project, turns?: Turns): FabPackage {
  const warnings: string[] = [];
  const board = project.board;
  const base = fileBase(project.name);
  const frame = fabFrame(project);
  if (!frame.fromOutline) {
    warnings.push('The board has no closed outline: Edge.Cuts is empty and a fabricator cannot cut the board. Coordinates are measured from the extent of the copper instead.');
  }

  const placed: Placed[] = [];
  for (const comp of board.components) {
    const fp = findFootprint(project, comp.footprintId);
    if (fp) placed.push({ comp, fp });
    else warnings.push(`${comp.ref}: footprint "${comp.footprintId}" has no definition; the part is missing from the Gerber, drill and placement files.`);
  }
  const ctx: FabContext = { project, frame, placed, warnings };
  const files: FabFile[] = [];

  // Gerber layers.
  const hasPads = placed.some((p) => p.fp.pads.length > 0);
  for (const spec of layerSpecs(board.copperLayers)) {
    const g = plotLayer(ctx, spec);
    files.push({
      name: `${base}-${spec.layer.replace('.', '_')}.${spec.ext}`,
      content: g.content,
      description: `${spec.description} (${spec.layer}, Gerber X2)`,
    });
    if (g.objects > 0) continue;
    if (spec.layer.endsWith('.Cu')) warnings.push(`${spec.layer} is empty: there is no copper on this layer.`);
    else if (spec.layer.endsWith('.Mask') && hasPads) warnings.push(`${spec.layer} is empty although the board has pads.`);
    // Edge.Cuts is covered by the outline warning; empty paste and silkscreen layers are normal.
  }

  // Drill files.
  const holes = drillHoles(ctx);
  const drills = [
    { plated: true, tag: 'PTH', what: 'Plated holes: vias and through-hole pads' },
    { plated: false, tag: 'NPTH', what: 'Non-plated holes' },
  ];
  for (const d of drills) {
    const name = `${base}-${d.tag}.drl`;
    const content = excellon(holes, d.plated, board.copperLayers, `${project.name} - ${d.what}`);
    if (content) files.push({ name, content, description: `${d.what} (Excellon, mm)` });
    else warnings.push(`${name} was not written: the board has no ${d.plated ? 'plated' : 'non-plated'} holes.`);
  }

  // Assembly files.
  const bom = generateBom(project);
  const cpl = generateCpl(project, turns);
  files.push({ name: `${base}-BOM.csv`, content: bomCsv(bom), description: `Bill of materials, ${bom.length} line(s) (JLCPCB format)` });
  files.push({ name: `${base}-CPL.csv`, content: cplCsv(cpl), description: `Component placement, ${cpl.length} SMD part(s) (JLCPCB format)` });

  designWarnings(ctx, bom);
  const unsure = cpl.filter((r) => r.unconfirmed).map((r) => r.designator);
  if (unsure.length) {
    warnings.push(`Rotation not confirmed for ${list(unsure, 20)}: there is no supplier part number to check it against, or the supplier draws it too differently to compare. If JLCPCB assembles the board, compare pin 1 and polarity of these parts in its placement preview before paying.`);
  }
  return { files, warnings };
}

/**
 * The package as a flat zip archive, ready to upload.
 * (Typed as backed by a plain ArrayBuffer, which fflate always produces, so
 * the result can go straight into a Blob.)
 */
export function zipFab(pkg: FabPackage): Uint8Array<ArrayBuffer> {
  const entries: Record<string, Uint8Array> = {};
  for (const f of pkg.files) entries[f.name] = strToU8(f.content);
  return zipSync(entries, { level: 6 }) as Uint8Array<ArrayBuffer>;
}
