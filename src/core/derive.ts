// What follows from a board and takes time to work out: the fills of its pours, the connections
// still open, and the checks. On a board of 3000 tracks and four pours the fills take a tenth
// of a second after one track and half a second from nothing, the rule check as long again.
// Worked out in place, as it was, that froze the page after every click (three seconds then,
// before the fills were made in squares).
//
// So a worker does it (deriveWorker.ts), and the page shows what is known meanwhile: the fills
// and the open connections of the board as it was a moment ago, until those of the board as it
// is come in. One job at a time and always for the newest state, so while a part is dragged the
// worker gets the board as it is whenever it has finished the one before. The checks wait until
// nothing has changed for a moment.
//
// Only the board editor shows fills that may be a moment old. Whatever else asks for fills
// (`zoneFills`: the fabrication files, the 3D view, the assistant's tools, the tests) gets
// them worked out there and then, for the board it asks about.
import type { Board, Project } from './types';
import type { RatLine } from './board';
import { type DeriveJob, type DeriveReply, Deriver } from './deriveJob';
import { doc, Store, ui, useStore, type View } from './store';
import { rememberFills, type ZoneFill } from './zones';

export interface Copper {
  /** The board these were worked out for: the one on screen, or one a moment older. Null: nothing is known yet. */
  board: Board | null;
  /** By zone. A fill that has not changed is the same object as before. */
  fills: Map<string, ZoneFill>;
  ratsnest: RatLine[];
}

const NOTHING: Copper = { board: null, fills: new Map(), ratsnest: [] };
export const copper = new Store<Copper>(NOTHING);
export const useCopper = <S,>(selector: (c: Copper) => S): S => useStore(copper, selector);

/** How long nothing has to change before the checks run, ms. */
const CHECK_PAUSE = 350;

interface Asked {
  project: Project;
  /** Which project was open: `doc.generation`. Answers for one that has been left are dropped. */
  generation: number;
  /** The board editor is on screen: it shows fills and open connections. */
  copper: boolean;
  /** The board is on screen in some way: its check is worth running. */
  drc: boolean;
}

let asked: Asked | null = null;
let busy: (Asked & { seq: number; want: DeriveJob['want'] }) | null = null;
let seq = 0;
/** What the answers that have come in were for. */
let copperOf: Project | null = null;
let checksOf: { project: Project; drc: boolean } | null = null;
/** What the worker has of the project, piece by piece. */
let has: { board?: Board; footprints?: Project['footprints']; rest?: Omit<Project, 'board' | 'footprints'> } = {};
/** The page holds none of the fills the worker thinks it has sent. */
let forgot = true;
let checkAt = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

let worker: Worker | null | undefined;
let inPlace: Deriver | null = null;

function post(job: DeriveJob): void {
  if (worker === undefined) {
    worker = null;
    if (typeof Worker !== 'undefined') {
      try {
        worker = new Worker(new URL('./deriveWorker.ts', import.meta.url), { type: 'module' });
        worker.onmessage = (e: MessageEvent<DeriveReply>) => took(e.data);
        worker.onerror = () => {
          // It could not be started, or broke: go on in place, from nothing.
          worker?.terminate();
          worker = null;
          has = {};
          forgot = true;
          busy = null;
          pump();
        };
      } catch {
        worker = null;
      }
    }
  }
  if (worker) worker.postMessage(job);
  else setTimeout(() => took((inPlace ??= new Deriver()).answer(job)), 0);
}

const sameFields = (a: object | undefined, b: object): boolean => !!a && Object.keys(b).length === Object.keys(a).length && Object.entries(b).every(([k, v]) => (a as Record<string, unknown>)[k] === v);

function send(want: DeriveJob['want'], now: Asked): void {
  const { project } = now;
  const job: DeriveJob = { seq: ++seq, want };
  if (has.board !== project.board) job.board = has.board = project.board;
  if (has.footprints !== project.footprints) job.footprints = has.footprints = project.footprints;
  const { board: _board, footprints: _footprints, ...rest } = project;
  if (!sameFields(has.rest, rest)) job.rest = has.rest = rest;
  if (want === 'checks') job.drc = now.drc;
  else if (forgot) {
    job.all = true;
    forgot = false;
  }
  busy = { ...now, seq, want };
  post(job);
}

function pump(): void {
  if (busy || !asked) return;
  const { project } = asked;
  if (asked.copper && !(copperOf && copperOf.board === project.board && copperOf.footprints === project.footprints)) send('copper', asked);
  else if (Date.now() >= checkAt && !(checksOf && checksOf.project === project && (checksOf.drc || !asked.drc))) send('checks', asked);
}

function took(reply: DeriveReply): void {
  const job = busy;
  if (!job || reply.seq !== job.seq) return;
  busy = null;
  const current = job.generation === doc.generation;
  if ('error' in reply) {
    console.error(`Could not work out the ${job.want === 'copper' ? 'copper fills' : 'checks'}: ${reply.error}`);
    // Not again for the same state: it would fail the same way.
    if (job.want === 'copper') copperOf = job.project;
    else checksOf = { project: job.project, drc: job.drc };
  } else if (reply.want === 'copper') {
    copperOf = job.project;
    if (current) {
      const was = copper.get().fills, fills = new Map<string, ZoneFill>();
      for (const [id, fill] of reply.fills) fills.set(id, fill ?? was.get(id) ?? []);
      copper.set({ board: job.project.board, fills, ratsnest: reply.ratsnest });
      // Whoever asks for the fills of this very board gets them without working them out again.
      rememberFills(job.project, fills);
    } else forgot = true;
  } else {
    checksOf = { project: job.project, drc: job.drc };
    if (current) ui.patch(reply.drc ? { erc: reply.erc, drc: reply.drc } : { erc: reply.erc });
  }
  pump();
}

/** Keep fills, open connections and checks up to date with this project, as it is shown now. Call on every change. */
export function follow(project: Project, view: View): void {
  const generation = doc.generation;
  if (asked && asked.generation !== generation) {
    // Another project: nothing that is known belongs to it.
    copper.set(NOTHING);
    forgot = true;
  }
  asked = { project, generation, copper: view === 'pcb', drc: view !== 'schematic' && view !== 'sim' };
  checkAt = Date.now() + CHECK_PAUSE;
  clearTimeout(timer);
  timer = setTimeout(pump, CHECK_PAUSE + 5);
  pump();
}

import.meta.hot?.dispose(() => {
  clearTimeout(timer);
  worker?.terminate();
});
