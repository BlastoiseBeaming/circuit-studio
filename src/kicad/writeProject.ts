// A design as the files of one KiCad project, to go on with in KiCad: the
// project file with the design rules, the schematic (writeSchematic.ts), its
// symbols and its footprints as libraries with the tables that tell KiCad where
// they are, and the board (fab/kicad.ts) when there is one. The files belong
// in one folder; the footprints are in a folder of their own inside it.
import { strToU8, zipSync } from 'fflate';
import type { Project } from '../core/types';
import { exportKicadPcb, kicadFootprintFile } from '../fab/kicad';
import { findFootprint } from '../library';
import { footprintName, LIB } from './ids';
import type { KicadFile } from './open';
import { writeKicadSchematic } from './writeSchematic';

export interface KicadProject {
  /** The name of the KiCad project and of its files. */
  base: string;
  files: KicadFile[];
  /** What could not be written as it is here, a sentence each. */
  warnings: string[];
}

/** A project's name as a file name. KiCad keeps the references of the parts under this name, so the files have to keep it. */
export function kicadBase(name: string): string {
  return name.trim().replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[_.]+|[_.]+$/g, '') || 'design';
}

/** The project file: KiCad's settings as JSON. Only the design rules are said; KiCad fills in the rest. */
function projectFile(project: Project, base: string): string {
  const r = project.board.rules;
  const pro = {
    board: {
      design_settings: {
        meta: { version: 2 },
        rules: {
          min_clearance: r.clearance,
          min_copper_edge_clearance: r.edgeClearance,
          min_hole_to_hole: r.minHoleGap,
          min_through_hole_diameter: r.minDrill,
          min_track_width: r.minTrackWidth,
          min_via_annular_width: r.minAnnular,
          min_via_diameter: Math.round(Math.min(r.viaDia, r.viaDrill + 2 * r.minAnnular) * 1e4) / 1e4,
        },
      },
    },
    meta: { filename: `${base}.kicad_pro`, version: 1 },
    net_settings: {
      // What new tracks and vias are made with, and the gap they keep.
      classes: [{
        bus_width: 12, clearance: r.clearance, diff_pair_gap: 0.25, diff_pair_via_gap: 0.25, diff_pair_width: 0.2, line_style: 0,
        microvia_diameter: 0.3, microvia_drill: 0.1, name: 'Default', pcb_color: 'rgba(0, 0, 0, 0.000)', schematic_color: 'rgba(0, 0, 0, 0.000)',
        track_width: r.trackWidth, via_diameter: r.viaDia, via_drill: r.viaDrill, wire_width: 6,
      }],
      meta: { version: 3 },
      net_colors: null,
      netclass_assignments: null,
      netclass_patterns: [],
    },
  };
  return `${JSON.stringify(pro, null, 2)}\n`;
}

/** The table that tells KiCad where the symbols of the design are kept: beside the project. */
const libraryTable = (base: string): string =>
  `(sym_lib_table\n  (version 7)\n  (lib (name "${LIB}")(type "KiCad")(uri "\${KIPRJMOD}/${base}.kicad_sym")(options "")(descr "The symbols of this design"))\n)\n`;

/** The table that tells KiCad where the footprints of the design are kept: in a folder beside the project. */
const footprintTable = (base: string): string =>
  `(fp_lib_table\n  (version 7)\n  (lib (name "${LIB}")(type "KiCad")(uri "\${KIPRJMOD}/${base}.pretty")(options "")(descr "The footprints of this design"))\n)\n`;

/** Every footprint the design uses, on the board or named by a part of the schematic, as files of a KiCad footprint library. */
function footprintFiles(project: Project, base: string): KicadFile[] {
  const ids = [...project.board.components.map((c) => c.footprintId), ...project.sheets.flatMap((s) => s.components.map((c) => c.footprintId))];
  const out = new Map<string, KicadFile>();
  for (const id of ids) {
    const fp = findFootprint(project, id);
    if (!fp || out.has(footprintName(fp).toLowerCase())) continue;
    out.set(footprintName(fp).toLowerCase(), { name: `${base}.pretty/${footprintName(fp)}.kicad_mod`, text: kicadFootprintFile(fp) });
  }
  return [...out.values()];
}

/** Everything KiCad needs to open the design: project file, schematic, symbols, footprints, and the board when it has parts. */
export function exportKicadProject(project: Project): KicadProject {
  const base = kicadBase(project.name);
  const sch = writeKicadSchematic(project, base);
  const files: KicadFile[] = [
    { name: `${base}.kicad_pro`, text: projectFile(project, base) },
    ...sch.files,
    { name: `${base}.kicad_sym`, text: sch.library },
    { name: 'sym-lib-table', text: libraryTable(base) },
  ];
  const footprints = footprintFiles(project, base);
  if (footprints.length) files.push({ name: 'fp-lib-table', text: footprintTable(base) }, ...footprints);
  const warnings = [...sch.warnings];
  if (project.board.components.length) {
    const pcb = exportKicadPcb(project);
    files.push({ name: `${base}.kicad_pcb`, text: pcb.content });
    warnings.push(...pcb.warnings);
  }
  return { base, files, warnings };
}

/** The files in one folder, as a zip. */
export function zipKicadProject(p: KicadProject): Uint8Array<ArrayBuffer> {
  const entries: Record<string, Uint8Array> = {};
  for (const f of p.files) entries[`${p.base}/${f.name}`] = strToU8(f.text);
  return zipSync(entries, { level: 6 }) as Uint8Array<ArrayBuffer>;
}
