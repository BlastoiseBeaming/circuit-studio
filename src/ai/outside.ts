// Does what an assistant outside the app asks for (through server/bridge.ts
// and the MCP server), with the tools of the assistant inside. Loaded when the
// first such request comes.
//
// The assistant inside works in turns: everything from one turn is one undo
// step, and the parts it added are arranged and wired when the turn ends.
// From outside there are only single calls, so calls that follow each other
// without a long pause are taken as one turn. Each call is closed as soon as
// it is done (the person may press Undo at any moment, and must get what they
// see), and the calls of a turn still add up to one undo step.
import { doc, setStatus, ui, type View } from '../core/store';
import { vault } from '../core/browserVault';
import { newProject } from '../core/project';
import { toast } from '../ui/dialogs';
import { chats } from './conversations';
import { arrangeLoose } from './draw';
import { OUTSIDE_TOOLS, VIEWS } from './outsideTools';
import { describeCall, executeTool, newToolContext, type ToolContext, type ToolOutcome, validateInput } from './tools';
import { projectGone } from './toolkit';

/** A pause this long ends the turn, ms. */
export const TURN_PAUSE = 12_000;
/** Tests do not wait that long: they say how long instead. */
const pause = (): number => (globalThis as { __circuitTurnPause?: number }).__circuitTurnPause ?? TURN_PAUSE;

const PAGES: Record<(typeof VIEWS)[number], View> = { schematic: 'schematic', simulation: 'sim', pcb: 'pcb', '3d': '3d', fabrication: 'fab' };

interface Turn {
  ctx: ToolContext;
  timer: ReturnType<typeof setTimeout> | null;
  /** What Undo led back to right after this turn's first change: while it still does, later changes join that step. */
  step?: ReturnType<typeof doc.undoTarget>;
}
let turn: Turn | null = null;
let running: Promise<unknown> = Promise.resolve();

/** What a call changed becomes part of the turn's one undo step. */
function close(t: Turn): void {
  if (projectGone(t.ctx)) return;
  if (t.step && doc.undoTarget() === t.step) {
    doc.extend();
    return;
  }
  // The first change of the turn, or the person has undone or edited since: a step of its own.
  const was = doc.undoTarget();
  doc.commit();
  if (doc.undoTarget() !== was) t.step = doc.undoTarget();
}

/** The turn is over: what was added is arranged and wired, and all of it becomes one undo step. */
async function endTurn(): Promise<void> {
  const t = turn;
  turn = null;
  if (!t) return;
  if (t.timer) clearTimeout(t.timer);
  if (projectGone(t.ctx)) return;
  try {
    if (t.ctx.loose.size) {
      setStatus('Arranging and wiring what the assistant added…');
      await arrangeLoose(t.ctx);
      ui.patch({ fit: Date.now() });
    }
  } catch {
    // The circuit is complete without it, only less pretty.
  }
  close(t);
  setStatus('');
}

async function appTool(name: string, input: Record<string, unknown>): Promise<unknown> {
  if (name === 'new_project') {
    await endTurn();
    const wanted = String(input.name).trim() || 'Untitled';
    const before = doc.get().name;
    await vault.flush();
    await vault.open(newProject(wanted));
    ui.patch({ selection: [], highlightNet: null, schTool: 'select', placing: null, pcbTool: 'select', drc: [], sheetId: doc.get().sheets[0].id, view: 'schematic' });
    return { project: doc.get().name, kept: `"${before}" is kept under File > Projects in the app` };
  }
  // show_view
  ui.patch({ view: PAGES[input.view as (typeof VIEWS)[number]], fit: Date.now() });
  return { showing: input.view, project: doc.get().name };
}

async function run(tool: string, input: unknown): Promise<ToolOutcome> {
  if (chats.current.busy) return { content: 'The assistant inside Circuit Studio is working on this project right now. Wait until it has finished, then try again.', isError: true };
  const own = OUTSIDE_TOOLS.find((t) => t.name === tool);
  if (own) {
    const bad = validateInput(own.input_schema, input);
    if (bad) return { content: `Invalid input for ${tool}: ${bad}.`, isError: true };
    try {
      return { content: JSON.stringify(await appTool(tool, input as Record<string, unknown>)), isError: false };
    } catch (err) {
      return { content: `${tool} failed: ${err instanceof Error ? err.message : String(err)}`, isError: true };
    }
  }
  if (turn && projectGone(turn.ctx)) turn = null;
  if (!turn) {
    turn = { ctx: newToolContext(), timer: null };
    toast('An assistant outside Circuit Studio is working on this project. Its changes can be undone like any others.', 'info');
  }
  const t = turn;
  if (t.timer) clearTimeout(t.timer);
  t.timer = null;
  setStatus(`Assistant: ${describeCall(tool, input)}…`);
  const out = await executeTool(tool, input, t.ctx);
  close(t);
  setStatus('');
  // Still the same turn, unless the person went to another project meanwhile.
  if (turn === t) t.timer = setTimeout(() => void (running = running.then(endTurn)), pause());
  return out;
}

/** One request from outside. They are done one after the other. */
export function runOutside(call: { tool: string; input: unknown }): Promise<ToolOutcome> {
  const done = running.then(() => run(call.tool, call.input));
  running = done.catch(() => {});
  return done;
}

/** For tests: end the turn now instead of waiting for the pause. */
export const finishOutsideTurn = (): Promise<void> => (running = running.then(endTurn)) as Promise<void>;
