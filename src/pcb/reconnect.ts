// The second half of moving a part with its tracks (follow.ts): what stretching could not keep connected.
import type { Project } from '../core/types';
import { analyzeConnectivity } from '../core/board';
import { doc, setStatus } from '../core/store';
import { toast } from '../ui/dialogs';
import { routeInBackground } from './background';

/** Connections a move has cost, where no tidy stretch of track would do: let the autorouter close them, as part of the same edit. */
export async function reconnect(before: Project): Promise<void> {
  const p = doc.get();
  const had = new Set(analyzeConnectivity(before).ratsnest.map((r) => r.net));
  const lost = analyzeConnectivity(p).ratsnest.filter((r) => !had.has(r.net));
  if (!lost.length) return;
  const many = (n: number): string => `${n} connection${n === 1 ? '' : 's'}`;
  setStatus(`Finding a new way for ${many(lost.length)}…`);
  let closed = 0;
  try {
    const r = await routeInBackground(p, { nets: [...new Set(lost.map((l) => l.net))], timeBudgetMs: 8000 });
    // Something else was changed meanwhile: what is open stays open.
    if (doc.get().board !== p.board) return;
    closed = lost.length - r.failed.length;
    if (r.tracks.length || r.vias.length) {
      doc.amend((d) => {
        d.board.tracks.push(...r.tracks);
        d.board.vias.push(...r.vias);
      });
    }
  } catch {
    // The connections are shown as open, like any others.
  } finally {
    setStatus('');
  }
  if (closed < lost.length) toast(`${many(lost.length - closed)} had no clean way to this place and ${lost.length - closed === 1 ? 'is' : 'are'} open now. Move the part a little further, or route by hand.`, 'info');
}
