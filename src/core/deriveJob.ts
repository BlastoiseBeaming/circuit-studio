// The work derive.ts hands out: from a board, the fills of its pours and the connections still
// open; from a project, the checks. Plain data in, plain data out, so that it can run in a
// worker (deriveWorker.ts) or, where there are none, in place.
import type { Board, Project, Violation } from './types';
import { analyzeConnectivity, type RatLine } from './board';
import { runDrc } from './drc';
import { runErc } from './netlist';
import { type ZoneFill, zoneFills } from './zones';

/** The project comes in pieces, each only when it has changed: the board changes with every track, the rest seldom. */
export interface DeriveJob {
  seq: number;
  board?: Board;
  footprints?: Project['footprints'];
  rest?: Omit<Project, 'board' | 'footprints'>;
  /** Fills and open connections, or the checks (the board's only with `drc`). */
  want: 'copper' | 'checks';
  drc?: boolean;
  /** Whoever asks has none of the fills sent before: send every one. */
  all?: boolean;
}

export type DeriveReply =
  /** A fill that is as it was sent last comes as null. */
  | { seq: number; want: 'copper'; fills: [string, ZoneFill | null][]; ratsnest: RatLine[] }
  | { seq: number; want: 'checks'; erc: Violation[]; drc: Violation[] | null }
  | { seq: number; error: string };

export class Deriver {
  private project: Project | null = null;
  /** The fills as they were sent last, by zone. */
  private sent = new Map<string, ZoneFill>();

  answer(job: DeriveJob): DeriveReply {
    try {
      const was = this.project;
      const board = job.board ?? was?.board, footprints = job.footprints ?? was?.footprints, rest = job.rest ?? was;
      if (!board || !footprints || !rest) throw new Error('asked for work before the whole project was sent');
      // A new object only when a piece came: the fills are remembered by the board they are of.
      const project = job.board || job.footprints || job.rest || !was ? { ...rest, board, footprints } : was;
      this.project = project;
      if (job.want === 'checks') return { seq: job.seq, want: 'checks', erc: runErc(project), drc: job.drc ? runDrc(project) : null };
      if (job.all) this.sent.clear();
      const fills = zoneFills(project);
      const out: [string, ZoneFill | null][] = [];
      for (const [id, fill] of fills) out.push([id, this.sent.get(id) === fill ? null : fill]);
      this.sent = new Map(fills);
      return { seq: job.seq, want: 'copper', fills: out, ratsnest: analyzeConnectivity(project).ratsnest };
    } catch (err) {
      return { seq: job.seq, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
