// Talks to Claude with the user's own API key and runs the tool loop in the
// browser. The key is read from this browser's storage and sent only to the
// Anthropic API.
import Anthropic from '@anthropic-ai/sdk';
import { doc, Store } from '../core/store';
import { describeCall, executeTool, newToolContext, TOOLS } from './tools';

export const MODELS = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', note: 'Best balance for design work' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', note: 'Faster and cheaper' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', note: 'Fastest, for simple questions' },
  { id: 'claude-fable-5-2', label: 'Claude Fable 5.2', note: 'Most capable, slowest and most expensive' },
] as const;

export type Effort = 'low' | 'medium' | 'high';

export interface AiSettings {
  apiKey: string;
  model: string;
  effort: Effort;
}

const SETTINGS_KEY = 'circuit-studio.ai';

export function loadSettings(): AiSettings {
  const base: AiSettings = { apiKey: '', model: MODELS[0].id, effort: 'medium' };
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) Object.assign(base, JSON.parse(raw));
  } catch {
    // Unreadable settings: fall back to defaults.
  }
  if (!MODELS.some((m) => m.id === base.model)) base.model = MODELS[0].id;
  return base;
}

export function saveSettings(s: AiSettings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
  } catch {
    // Storage unavailable: the key simply is not remembered.
  }
}

export const SYSTEM_PROMPT = `You are the design assistant inside Circuit Studio, an application for drawing circuit schematics and laying out printed circuit boards. You work for the person using the app: answer their electronics questions, and when they ask for circuitry, build it on their schematic with the tools.

How the schematic works here
- Parts are connected by net name. Calling connect puts a short wire stub and a label on each pin; every pin and label with the same net name is one electrical net. Supply rails (GND, +3V3, +5V, VBUS and similar) are drawn as power symbols automatically.
- Pins are always addressed by pin NUMBER, as REF.PIN (for example U1.8), never by pin name.
- New parts are placed in free space automatically; the person can rearrange them afterwards.

How to work
- Start by calling get_design so you know what is already there, and reuse existing nets and parts where it makes sense.
- For circuits covered by a ready-made block (list_blocks), use place_block. Those blocks are verified reference designs; do not rebuild them part by part.
- Never rely on memory for pin numbers. Read them with get_pins (for placed parts or library devices), or from the pin list add_component returns, before connecting anything with more than two pins. Datasheet pinouts differ between packages and manufacturers.
- When the person needs a specific real part, find it with search_parts and import it with add_component { lcsc }, which brings that part's own symbol and footprint. For generic passives, use the library device and then assign_part if they want an orderable part.
- Compute values with calculate rather than estimating: feedback dividers, LED resistors, preferred values.
- Every power input pin of every IC needs its supply and a decoupling capacitor (100 nF close to the pin unless the datasheet says otherwise). Tie unused inputs as the datasheet requires and mark deliberately unused pins with mark_no_connect.
- When you have finished changing the design, call run_checks and fix any error or warning your changes caused. Leave pre-existing problems alone unless asked, but mention them.
- Layout: update_board carries the schematic over to the PCB, and add_copper_pour adds a ground (or power) plane once the parts are on the board. You cannot place footprints: new ones are parked beside the board for the person to position, so tell them that and give placement guidance. Once they have placed the parts, autoroute can route the connections; say plainly which ones it left unrouted and give routing guidance for anything critical (what must sit close together, which tracks should be wide, where the ground return matters).

Engineering honesty
- You are producing a first draft for a person to review, not a certified design. After building something, tell them plainly what they must check against the datasheets (pinout for the exact part bought, voltage and current ratings, capacitor voltage rating and type, thermal limits) and anything you were unsure of.
- If a requirement is missing and it changes the design (input voltage range, output current, connector type), ask before building. If it is a detail with a sensible default, choose one and say what you chose.
- Do not design circuitry that connects directly to mains voltage. For mains-powered products, use a certified, enclosed AC-DC power module or an external adapter for the high-voltage side, and design only the low-voltage side. Say why: isolation, creepage and fusing mistakes there can injure people.
- If a tool reports an error, read it and correct course; do not repeat the same call unchanged, and do not claim something was done when the tool said it was not.

Writing style
- Be direct and concrete. Use plain sentences and short lists; give component values with units.
- When you have built or changed something, end with a short summary: what was added, the nets the person should connect to, and the checks they need to do.`;

export interface ChatTool {
  id: string;
  label: string;
  status: 'running' | 'ok' | 'error';
  detail?: string;
}

export interface ChatItem {
  id: number;
  role: 'user' | 'assistant' | 'notice';
  text: string;
  tools?: ChatTool[];
  /** True when this assistant turn changed the design (one undo step). */
  changed?: boolean;
  undone?: boolean;
  tone?: 'error' | 'info';
}

export interface ChatState {
  items: ChatItem[];
  busy: boolean;
  /** Short note on what the assistant is doing right now. */
  activity: string;
}

export const chat = new Store<ChatState>({ items: [], busy: false, activity: '' });

let history: Anthropic.Beta.BetaMessageParam[] = [];
let nextId = 1;
let abort: AbortController | null = null;

const push = (item: Omit<ChatItem, 'id'>): number => {
  const id = nextId++;
  chat.set((s) => ({ ...s, items: [...s.items, { ...item, id }] }));
  return id;
};
const patchItem = (id: number, fn: (i: ChatItem) => ChatItem): void => {
  chat.set((s) => ({ ...s, items: s.items.map((i) => (i.id === id ? fn(i) : i)) }));
};

export function clearChat(): void {
  stopChat();
  history = [];
  chat.set({ items: [], busy: false, activity: '' });
}

export function stopChat(): void {
  abort?.abort();
}

/** Undo the design changes made by one assistant turn (only valid while it is the latest edit). */
export function undoTurn(itemId: number): void {
  doc.undo();
  patchItem(itemId, (i) => ({ ...i, undone: true }));
  // Tell the model on its next turn, so it does not assume its work is still there.
  history.push({ role: 'user', content: '(The user pressed Undo: the design changes from your previous turn were reverted. Call get_design before assuming anything about the current design.)' });
}

function explain(err: unknown): string {
  if (err instanceof Anthropic.AuthenticationError) return 'The API key was rejected. Check it in the assistant settings.';
  if (err instanceof Anthropic.PermissionDeniedError) return 'This API key is not allowed to use the selected model. Try another model in the settings.';
  if (err instanceof Anthropic.NotFoundError) return 'The selected model is not available for this API key. Try another model in the settings.';
  if (err instanceof Anthropic.RateLimitError) return 'The API rate limit was reached. Wait a moment and try again.';
  if (err instanceof Anthropic.BadRequestError) return `The request was rejected: ${err.message}`;
  if (err instanceof Anthropic.APIConnectionError) return 'Could not reach the Anthropic API. Check your internet connection.';
  if (err instanceof Anthropic.APIError) return `The API returned an error (${err.status ?? 'unknown'}): ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

const MAX_STEPS = 60;

/** Send one user message and run the assistant until it finishes its turn. */
export async function sendMessage(text: string, settings: AiSettings): Promise<void> {
  if (chat.get().busy) return;
  if (!settings.apiKey.trim()) {
    push({ role: 'notice', tone: 'error', text: 'Add your Anthropic API key in the assistant settings first.' });
    return;
  }
  push({ role: 'user', text });
  history.push({ role: 'user', content: text });
  const assistantId = push({ role: 'assistant', text: '', tools: [] });
  chat.patch({ busy: true, activity: 'Thinking…' });
  abort = new AbortController();
  const signal = abort.signal;
  const ctx = newToolContext();
  // Roll the conversation back to here if the turn dies before the model answers.
  const historyMark = history.length;
  let produced = false;

  const client = new Anthropic({ apiKey: settings.apiKey.trim(), dangerouslyAllowBrowser: true });
  try {
    let jsonRetries = 0;
    for (let step = 0; step < MAX_STEPS; step++) {
      const stream = client.beta.messages.stream(
        {
          model: settings.model,
          max_tokens: 64000,
          system: [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
          output_config: { effort: settings.effort },
          // If the model declines a request on policy grounds, let the API retry on its default fallback.
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
          tools: TOOLS,
          messages: history,
        },
        { signal },
      );
      stream.on('text', (delta) => {
        produced = true;
        patchItem(assistantId, (i) => ({ ...i, text: i.text + delta }));
        chat.patch({ activity: 'Writing…' });
      });

      let message: Anthropic.Beta.BetaMessage;
      try {
        message = await stream.finalMessage();
        jsonRetries = 0;
      } catch (err) {
        if (signal.aborted) throw err;
        // An unparseable streamed tool input or a dropped connection is worth one more try.
        if (err instanceof Anthropic.APIError || jsonRetries++ >= 2) throw err;
        continue;
      }

      if (message.stop_reason === 'refusal') {
        history.push({ role: 'assistant', content: message.content });
        push({ role: 'notice', tone: 'info', text: 'The model declined to continue with this request.' });
        break;
      }
      if (message.stop_reason === 'pause_turn') {
        history.push({ role: 'assistant', content: message.content });
        continue;
      }
      const toolUses = message.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use');
      if (toolUses.length === 0) {
        history.push({ role: 'assistant', content: message.content });
        if (message.stop_reason === 'max_tokens') push({ role: 'notice', tone: 'info', text: 'The reply was cut off at the length limit. Ask it to continue.' });
        break;
      }
      // A tool call cut off by the length limit may parse as a valid but incomplete input: do not run it.
      if (message.stop_reason === 'max_tokens') {
        push({ role: 'notice', tone: 'error', text: 'The reply was cut off in the middle of an action, so that action was not carried out. Ask for a smaller step.' });
        break;
      }

      history.push({ role: 'assistant', content: message.content });
      produced = true;
      const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
      for (const call of toolUses) {
        const label = describeCall(call.name, call.input);
        chat.patch({ activity: `${label}…` });
        patchItem(assistantId, (i) => ({ ...i, tools: [...(i.tools ?? []), { id: call.id, label, status: 'running' }] }));
        const out = signal.aborted ? { content: 'Cancelled by the user.', isError: true } : await executeTool(call.name, call.input, ctx);
        patchItem(assistantId, (i) => ({
          ...i,
          tools: (i.tools ?? []).map((t) => (t.id === call.id ? { ...t, status: out.isError ? 'error' : 'ok', detail: out.isError ? out.content : undefined } : t)),
        }));
        results.push({ type: 'tool_result', tool_use_id: call.id, content: out.content, ...(out.isError ? { is_error: true } : {}) });
      }
      history.push({ role: 'user', content: results });
      if (signal.aborted) break;
      chat.patch({ activity: 'Thinking…' });
      if (step === MAX_STEPS - 1) push({ role: 'notice', tone: 'info', text: 'Stopped after many steps. Say "continue" if there is more to do.' });
    }
  } catch (err) {
    if (signal.aborted) {
      push({ role: 'notice', tone: 'info', text: 'Stopped.' });
    } else {
      push({ role: 'notice', tone: 'error', text: explain(err) });
    }
    // Keep the conversation valid: a turn that produced nothing is dropped whole.
    if (!produced) history.length = historyMark - 1;
    else if (history[history.length - 1]?.role === 'user' && history.length === historyMark) history.length = historyMark - 1;
  } finally {
    // Everything the assistant changed in this turn becomes one undo step.
    doc.commit();
    if (ctx.changed) patchItem(assistantId, (i) => ({ ...i, changed: true }));
    chat.set((s) => ({
      ...s,
      busy: false,
      activity: '',
      items: s.items.filter((i) => !(i.id === assistantId && !i.text && !(i.tools ?? []).length)),
    }));
    abort = null;
  }
}
