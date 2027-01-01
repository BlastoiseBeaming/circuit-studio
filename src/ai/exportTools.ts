// The assistant's tool for handing the design out as files: the KiCad project and the fabrication
// package, made by the same code as File > Export for KiCad and the Fabrication page, and saved the
// way they save them (the browser puts the zip into its downloads folder). The answer says what
// is in the file and what is still wrong with the design, because files of an unfinished board
// can be made like any others.
import type Anthropic from '@anthropic-ai/sdk';
import { analyzeConnectivity } from '../core/board';
import { runDrc } from '../core/drc';
import { withZoneFills } from '../core/zones';
import { doc } from '../core/store';
import { isOnBoard } from '../pcb/autoplace';
import { fetchLcscPart } from '../parts/easyeda';
import { type Handler, type Input, obj, ToolError } from './toolkit';

export const EXPORT_TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: 'export_files',
    description: 'Save the design as files on the person\'s computer, as the File menu and the Fabrication page do. "kicad": the whole design as a KiCad project in one zip (schematic, symbols, footprints, design rules, and the board when it has parts). "fabrication": what a board house needs in one zip (Gerber layers, drill files, parts list, placement list). The browser puts the zip into its downloads folder. Use it only when the person asks for the files. The answer names the file and what is in it, and says what the checks still have against the design: files of an unfinished board can be made, and should not be ordered.',
    input_schema: obj({ what: { type: 'string', enum: ['kicad', 'fabrication'], description: 'Which files' } }, ['what']),
  },
];

/** How a file gets to the person: through the browser's download, unless a test says otherwise. */
export const exporting = {
  async save(name: string, data: Uint8Array<ArrayBuffer>, mime: string): Promise<void> {
    const { downloadBlob } = await import('../ui/dialogs');
    downloadBlob(name, data, mime);
  },
};

const WHERE = "the browser's downloads folder";
/** File names listed in an answer, at most. */
const MOST = 40;

export const exportHandlers: Record<string, Handler> = {
  async export_files(input) {
    const p = doc.get();
    if (input.what === 'kicad') {
      const { exportKicadProject, zipKicadProject } = await import('../kicad/writeProject');
      const out = exportKicadProject(p);
      const name = `${out.base}-kicad.zip`;
      await exporting.save(name, zipKicadProject(out), 'application/zip');
      const sheets = out.files.filter((f) => f.name.endsWith('.kicad_sch')).length, board = out.files.some((f) => f.name.endsWith('.kicad_pcb'));
      return {
        saved: name, in: WHERE, project: p.name,
        holds: `the schematic (${sheets} sheet${sheets === 1 ? '' : 's'}), its symbols and footprints${board ? ', and the board' : '; no board, because the board has no parts yet'}`,
        files: out.files.slice(0, MOST).map((f) => f.name),
        ...(out.files.length > MOST ? { and_more_files: out.files.length - MOST } : {}),
        to_open_it: `Unzip it and open ${out.base}.kicad_pro in KiCad 7 or later.`,
        ...(out.warnings.length ? { said_while_writing: out.warnings.slice(0, 6) } : {}),
      };
    }
    if (!p.board.components.length) throw new ToolError('There is no board yet, so there is nothing to make: update_board puts the parts on it.');
    const { fileBase, generateFab, lookUpTurns, zipFab } = await import('../fab');
    // The turn of some parts on the placement list depends on the supplier's own drawing of that part number: asked for as the page does. A part the supplier does not answer for comes back without one, and is named in the warnings.
    const turns = await lookUpTurns(p, fetchLcscPart);
    const pkg = generateFab(withZoneFills(p), turns);
    const name = `${fileBase(p.name)}-fabrication.zip`;
    await exporting.save(name, zipFab(pkg), 'application/zip');
    const drc = runDrc(p);
    const errors = drc.filter((v) => v.severity === 'error' && v.code !== 'unrouted').length, open = analyzeConnectivity(p).ratsnest.length;
    const warnings = drc.filter((v) => v.severity === 'warning' && !v.accepted).length, parked = p.board.components.filter((c) => !isOnBoard(p, c)).length;
    const ready = !errors && !open && !parked;
    return {
      saved: name, in: WHERE, project: p.name,
      files: pkg.files.slice(0, MOST).map((f) => `${f.name}: ${f.description}`),
      ...(pkg.warnings.length ? { said_while_writing: pkg.warnings.slice(0, 8) } : {}),
      board_check: { errors, open_connections: open, ...(parked ? { parts_not_on_the_board: parked } : {}), warnings },
      ready_to_order: ready,
      note: ready
        ? `The board check has no error and nothing is left to route${warnings ? `; it has ${warnings} warning${warnings === 1 ? '' : 's'} (check_board lists them)` : ''}. The person should still look the files over in the board house's viewer before ordering.`
        : 'These are files of an unfinished board: check_board says what is wrong. Tell the person so; they should not be ordered as they are.',
    };
  },
};

export function describeExportCall(name: string, i: Input): string | null {
  return name === 'export_files' ? (i.what === 'kicad' ? 'Saving the design as a KiCad project' : 'Saving the fabrication files') : null;
}
