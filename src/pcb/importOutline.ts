// "Import DXF" action shared by the board editor and the board settings panel.
import { doc, ui } from '../core/store';
import { pickFile, toast } from '../ui/dialogs';
import { parseDxfOutline } from './dxf';

/** Ask for a DXF file and replace the board outline and cutouts with its shapes. */
export async function importDxfOutline(): Promise<boolean> {
  const file = await pickFile('.dxf');
  if (!file) return false;
  try {
    const out = parseDxfOutline(await file.text());
    doc.update((d) => {
      d.board.outline = out.outline;
      d.board.cutouts = out.cutouts;
    });
    const cut = out.cutouts.length;
    toast(`Outline imported: ${out.width} x ${out.height} mm${cut ? `, ${cut} cutout${cut === 1 ? '' : 's'}` : ''}`, 'ok');
    for (const w of out.warnings.slice(0, 3)) toast(w, 'info');
    ui.patch({ fit: Date.now() });
    return true;
  } catch (err) {
    toast(`Could not read that DXF: ${err instanceof Error ? err.message : String(err)}`, 'error');
    return false;
  }
}
