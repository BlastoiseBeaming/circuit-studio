// "Export for KiCad": the design as a KiCad project, in a zip that is saved to
// the computer. Asked for from the File menu and from the Fabrication page.
import { doc } from '../core/store';
import { downloadBlob, toast } from '../ui/dialogs';

export async function saveForKicad(): Promise<void> {
  try {
    const { exportKicadProject, zipKicadProject } = await import('./writeProject');
    const out = exportKicadProject(doc.get());
    downloadBlob(`${out.base}-kicad.zip`, zipKicadProject(out), 'application/zip');
    const sheets = out.files.filter((f) => f.name.endsWith('.kicad_sch')).length, board = out.files.some((f) => f.name.endsWith('.kicad_pcb'));
    toast(`Saved ${out.base}-kicad.zip: the schematic (${sheets} sheet${sheets === 1 ? '' : 's'})${board ? ' and the board' : ''}. Unzip it and open ${out.base}.kicad_pro in KiCad 7 or later.`, 'ok');
    for (const w of out.warnings.slice(0, 3)) toast(w, 'info');
  } catch (err) {
    toast(`Could not write the KiCad files: ${err instanceof Error ? err.message : String(err)}`, 'error');
  }
}
