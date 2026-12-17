// Removes the stubs routing leaves behind. A track may end on another one of its
// net; when that one is ripped up later and comes back elsewhere, the first is
// left pointing at nothing. Such an end connects nothing, so it goes, as far back
// as the next thing it does connect.
import type { Project } from '../core/types';
import { analyzeConnectivity, copperItems } from '../core/board';
import { looseCopper } from '../core/drc';
import type { AutorouteResult } from './autoroute';

export function trimLooseEnds(project: Project, result: AutorouteResult): AutorouteResult {
  let { tracks, vias } = result;
  const on = (t = tracks, v = vias): Project => ({ ...project, board: { ...project.board, tracks: [...project.board.tracks, ...t], vias: [...project.board.vias, ...v] } });
  const open = (p: Project): number => analyzeConnectivity(p).ratsnest.length;
  let before = -1;
  const kept = new Set<string>();
  for (let guard = 0; guard < 200; guard++) {
    const p = on();
    const mine = new Set([...tracks, ...vias].map((c) => c.id));
    const loose = looseCopper(p, copperItems(p)).find((v) => mine.has(v.ids![0]) && !kept.has(v.ids![0]));
    if (!loose) break;
    const id = loose.ids![0];
    if (before < 0) before = open(p);
    const without = { t: tracks.filter((t) => t.id !== id), v: vias.filter((v) => v.id !== id) };
    if (open(on(without.t, without.v)) <= before) {
      tracks = without.t;
      vias = without.v;
      continue;
    }
    kept.add(id);
    const t = tracks.find((k) => k.id === id);
    if (!t || loose.x === undefined) continue;
    // Something joins it along the way: take back only what lies beyond that.
    const first = Math.hypot(t.x1 - loose.x, t.y1 - loose.y!) < Math.hypot(t.x2 - loose.x, t.y2 - loose.y!);
    const cut = (f: number) => {
      const x = first ? t.x1 + (t.x2 - t.x1) * f : t.x2 + (t.x1 - t.x2) * f, y = first ? t.y1 + (t.y2 - t.y1) * f : t.y2 + (t.y1 - t.y2) * f;
      const short = first ? { ...t, x1: x, y1: y } : { ...t, x2: x, y2: y };
      return tracks.map((k) => (k.id === id ? short : k));
    };
    let lo = 0, hi = 1;
    for (let k = 0; k < 10; k++) {
      const mid = (lo + hi) / 2;
      if (open(on(cut(mid), vias)) <= before) lo = mid;
      else hi = mid;
    }
    // Up to where the two centre lines meet, not just until their edges touch.
    tracks = cut(Math.max(0, lo - t.width / 2 / Math.max(0.01, Math.hypot(t.x2 - t.x1, t.y2 - t.y1))));
  }
  return { ...result, tracks, vias };
}
