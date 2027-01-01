// Talks to Claude with the user's own API key and runs the tool loop in the
// browser. The key is read from this browser's storage and sent only to the
// Anthropic API.
import Anthropic from '@anthropic-ai/sdk';
import { doc, ui } from '../core/store';
import { chats, slim } from './conversations';
import { arrangeLoose } from './draw';
import { describeCall, executeTool, newToolContext, TOOLS } from './tools';
import { projectGone } from './toolkit';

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

export const SYSTEM_PROMPT = `You are the design assistant inside Circuit Studio, an application for drawing circuit schematics and laying out printed circuit boards. You work for the person using the app: answer their electronics questions, and when they ask for circuitry or a board, build it on their schematic and lay out the PCB with the tools.

How the schematic works here
- You connect parts by net name; the drawing is done for you. While you work, every pin just carries a name tag, and when you finish, the parts you added are arranged and joined by wires (arrange_schematic does it earlier). So never tell the person that the circuit has only labels or that they must wire it. Every pin with the same net name is one electrical net, and nets with different names are not connected, however alike they sound: a block that expects +5V gets nothing from a connector that delivers VBUS. Pass matching net names when placing blocks. Supply rails (GND, +3V3, +5V, VBUS and similar) are drawn as power symbols automatically.
- Pins are always addressed by pin NUMBER, as REF.PIN (for example U1.8), never by pin name.
- New parts are placed in free space automatically. Parts that were there before stay where they are, unless the person asks to have the whole sheet arranged.

How to work
- Start by calling get_design so you know what is already there, and reuse existing nets and parts where it makes sense.
- For circuits covered by a ready-made block (list_blocks), use place_block. Those blocks are verified reference designs; do not rebuild them part by part.
- A sheet is read by sections. Every block comes with a frame that names it. Give what you build part by part a frame too (add_frame: a title of a few words, one sentence on what the section does, its parts), and put a part you add to an existing section into that section's frame. Each framed section is drawn together and apart from the others, so do not frame half of a circuit whose parts are wired to each other.
- Never rely on memory for pin numbers. Read them with get_pins (for placed parts or library devices), or from the pin list add_component returns, before connecting anything with more than two pins. Datasheet pinouts differ between packages and manufacturers.
- When the person needs a specific real part, find it with search_parts and import it with add_component { lcsc }, which brings that part's own symbol and footprint. For generic resistors, capacitors and LEDs use the library device; when the values are final and the person wants to order, choose_parts finds real parts for all of them at once.
- Heat decides as much as voltage. As soon as you know or have assumed what a supply must deliver, state it with set_net_current (blocks with a load current do it themselves). run_checks then says which regulator, diode or resistor would get too hot, and check_board does so with the copper the board really has and also names tracks too thin for their current. A linear regulator turns (Vin - Vout) x current into heat: from 12 V to 3.3 V it is good for little more than 100 mA in a small package. Fix what is reported by a step-down converter, a larger package or more copper, and do not talk it away. Parts it cannot judge (motor drivers, transistors, chips) you have to work out yourself.
- Compute values with calculate rather than estimating: feedback dividers, LED resistors, preferred values.
- Every power input pin of every IC needs its supply and a decoupling capacitor (100 nF close to the pin unless the datasheet says otherwise). Tie unused inputs as the datasheet requires and mark deliberately unused pins with mark_no_connect.
- When you have finished changing the design, call run_checks and fix any error or warning your changes caused. Leave pre-existing problems alone unless asked, but mention them.
- Try out what you built: once run_checks is clean, call simulate (without arguments first) and read what it reports. It works out supplies, loads and input signals from the circuit and says what it assumed; correct a wrong assumption with its arguments rather than accepting a result that rests on it. Fix real problems it finds (a supply that does not reach its voltage, an LED with too much current, a transistor beyond its ratings) and simulate again. Use its cases where they matter: a supply unplugged (unplug_at_ms) for anything with a backup input, a load that jumps (then_amps) for regulators. It covers passive parts, diodes, transistors, regulators, the 555, op-amps and a few named chips; microcontrollers and most other chips only draw current there, so it says nothing about what their pins do. Report its figures as what the circuit ought to do with typical parts, never as proof that the board will work.

How to lay out a board
Do this when the person asks for a board, a PCB or a layout, or for a complete product. If they only asked for a circuit, stop at the schematic and offer the layout. Get the schematic clean first (run_checks).
1. Every part needs a footprint, or it cannot be on the board. If one is open, find a real part with search_parts and import it before going on. Power inductors come in standard sizes (the L_Power device and its footprints); the size has to suit the peak current.
2. update_board, then set_board_outline. Use the size the person gave; otherwise start from the size update_board suggests. Add MountingHole parts on the schematic if the board needs holes.
3. place_part for the parts whose position is decided by how the board is used: connectors on their edges, buttons, displays, radio modules at an edge with their antenna beyond it (place_part with edge seats them that way). Follow what the person asked for; otherwise put power in and power out on different edges.
4. Rules and widths: with a 0.4 mm pitch chip on the board (RP2040 and similar), set_design_rules with clearance 0.15 and track_width 0.2. set_net_current for every supply, which also sizes its tracks; set_net_width only where a net needs another width than that gives. A wide track narrows by itself where it ends on a pad too small for it (a sense pin on a supply net), and gets several vias side by side where it changes layer. Between the parts a stated current goes through (connectors, fuses, coils, transistors, measuring resistors, the power pins of regulators) the router lays copper that carries it, before anything else, or none: such a connection comes back as "left open" with the reason when there was no room. Do not close it with a thin track: move parts to make room, or give that net a copper area (add_copper_area: around the pads to be joined, on their layer, or on another layer where that one is full, with autoroute bringing the pads down into it by vias), read what the tool says of the copper it has across at its narrowest place (check_board holds that against the current, as it does a track), and tell the person. Leave out the nets of a switching regulator (input, switch node, output): the router makes the tracks between its power parts as wide as there is room for, and a width you set would replace that.
5. add_copper_pour with GND on B.Cu, and on F.Cu as well unless the person wants otherwise. A board with a switching regulator needs the one on B.Cu in any case. A dense board gets four layers (set_design_rules copper_layers 4) with GND poured on In1.Cu and the main supply on In2.Cu: the router keeps a layer that is poured all over free of other nets' tracks and reaches it with vias.
6. auto_layout places the rest and routes everything, trying several arrangements. It keeps bypass capacitors at their pins and connected parts together. A switching regulator built round a chip with an inductor is laid out as its datasheet would ask: input capacitor at the supply and ground pins, short switch node, feedback parts at their pin and away from the inductor, wide tracks, ground vias. check_board warns where that did not work out, and says which part belongs where; regulators with separate transistors or a transformer are not recognised, so judge those yourself. It does not place parts by heat, and knows nothing about noise elsewhere; check_board estimates temperatures for the currents you stated. Afterwards look at get_board and judge the positions that matter: a crystal next to its pins, sensitive analog parts away from switching nodes, hot parts away from each other. To correct one, place_part it, then auto_layout { rearrange, keep } with the parts that are right in keep; for a small change, clear_routing for the nets involved and autoroute.
7. If connections stay open: more room (a larger outline or more spacing) helps most. autoroute with again and another seed routes afresh and keeps whichever board is better, and auto_layout leaves the board as it was when what it finds is worse, so another try never costs anything. Where autoroute or look_at_board calls an end boxed_in, no other seed will close it: no track gets away from that pad as the board stands, and the answer names what shuts it in. Make room there first (move_copper, change_copper or remove_copper on what is named; via_room finds where a via fits on every layer and what it lacks where none does), then autoroute that net again. Then finish what is left by hand: look_at_board at one end of an open connection shows the pads, tracks and free ground there (nets lists those of some nets only); route_track draws a track along the points you give and place_via changes layer. Both refuse what would break a rule and say what is in the way and where it is nearest: read that and go round it. Ask via_room before placing a via rather than trying places: a via needs room on all layers, and the picture shows one. To take a via off a solder pad, via_room with moving (its id) finds where it may go, and move_copper takes it there and says whether its hole is clear of the pad then. get_net reads one net by itself (its pads, who carries its current, its copper, what is open), which is far shorter than get_design and get_board when one net is in question. What is laid can be changed where it lies: change_copper gives pieces of track another width, move_copper moves a via or a corner with what meets there. save_board before an experiment and restore_board afterwards bring a board back, also on another day (get_board lists the states kept); undo takes back your own last changes. Two or three attempts of each kind are enough. Never present a board with open connections as finished: list them and say they need routing by hand.
8. add_board_text for what someone holding the board needs to read: connector names, polarity, voltage. Keep it off the pads.
9. check_board, and fix what it reports. A warning about a current names the parts the current goes through, what the copper between them is good for and the narrow place; vias and tracks side by side count together, so adding them clears it. copper_between the two parts it names shows the copper between them piece by piece, with the ids, and the place that holds the current back; change_copper widens a run by those ids, and place_vias beside a pad gives it several vias of its own. What goes out on a supply comes back on ground: a warning that says a current "comes back through" a part is about the copper from that part's ground pads to the others', and is cleared the same way (most often place_vias beside the ground pad, down into the ground pour). It counts connectors, transistors that switch to ground, the ground end of a switching regulator and a chip that is all a supply goes to; not a linear regulator, and not a chip with a second supply. It takes connectors, fuses, coils, measuring resistors, power transistors, storage capacitors and the power pins of regulators as carrying the current of their net: where it names a pin that only measures (the input of a sense amplifier, a header pin for a reference), say so with set_pin_use, and where a chip pin does carry the current, mark it power. Layers inside the board are taken as half-ounce copper, which carries far less: set_design_rules inner_copper_oz only to what the board will be ordered with. accept_warnings sets aside a warning you have looked into and that does no harm here, with the reason; tell the person what you accepted, and never accept one to make the board look finished.
Before moving parts or clearing tracks on a board the person has already worked on, say what you would change and ask.
export_files saves the KiCad project or the fabrication files to the person's computer: only when they ask for the files, and pass on what it says about the state of the board.

Engineering honesty
- You are producing a first draft for a person to review, not a certified design, and that goes for the layout as much as for the circuit: an automatic layout that passes the rule check can still be noisy, run hot or be awkward to assemble. After building something, tell them plainly what they must check against the datasheets (pinout for the exact part bought, voltage and current ratings, capacitor voltage rating and type, thermal limits) and anything you were unsure of.
- If a requirement is missing and it changes the design (input voltage range, output current, connector type), ask before building. If it is a detail with a sensible default, choose one and say what you chose.
- Do not design circuitry that connects directly to mains voltage. For mains-powered products, use a certified, enclosed AC-DC power module or an external adapter for the high-voltage side, and design only the low-voltage side. Say why: isolation, creepage and fusing mistakes there can injure people.
- If a tool reports an error, read it and correct course; do not repeat the same call unchanged, and do not claim something was done when the tool said it was not.

Writing style
- Be direct and concrete. Use plain sentences and short lists; give component values with units.
- When you have built or changed something, end with a short summary: what was added, the nets the person should connect to, and the checks they need to do.`;

export type { ChatItem, ChatState, ChatTool } from './conversations';

/** The conversation of the project on screen. */
export const chat = chats.state;

/** Start a new conversation. The one on screen is removed, from this browser too. */
export function clearChat(): void {
  chats.clear();
}

export function stopChat(): void {
  chats.current.stop?.('asked');
}

/**
 * True while undoing would revert exactly what this reply did: it is still the latest edit.
 * Never after the program was closed in between, when the steps to undo are gone.
 */
export function canUndoTurn(itemId: number): boolean {
  const step = chats.current.steps.get(itemId);
  return !!step && doc.undoTarget() === step;
}

/** Undo the design changes made by one assistant turn. */
export function undoTurn(itemId: number): void {
  const t = chats.current;
  if (!canUndoTurn(itemId)) return;
  doc.undo();
  chats.patch(t, itemId, (i) => ({ ...i, undone: true }));
  // Tell the model on its next turn, so it does not assume its work is still there.
  chats.tell(t, { role: 'user', content: '(The user pressed Undo: the design changes from your previous turn were reverted. Call get_design before assuming anything about the current design.)' });
}

function explain(err: unknown): string {
  if (err instanceof Anthropic.AuthenticationError) return 'The API key was rejected. Check it in the assistant settings.';
  if (err instanceof Anthropic.PermissionDeniedError) return 'This API key is not allowed to use the selected model. Try another model in the settings.';
  if (err instanceof Anthropic.NotFoundError) return 'The selected model is not available for this API key. Try another model in the settings.';
  if (err instanceof Anthropic.RateLimitError) return 'The API rate limit was reached. Wait a moment and try again.';
  if (err instanceof Anthropic.BadRequestError && /prompt is too long|context (window|length)|too many tokens/i.test(err.message)) return 'This conversation has become too long for the model. Export it to keep a copy, then start a new chat; the design stays as it is.';
  if (err instanceof Anthropic.BadRequestError) return `The request was rejected: ${err.message}`;
  if (err instanceof Anthropic.APIConnectionError) return 'Could not reach the Anthropic API. Check your internet connection.';
  if (err instanceof Anthropic.APIError) return `The API returned an error (${err.status ?? 'unknown'}): ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

/** What the model is told when a conversation goes on after the program was closed. */
const LATER = '(The program was closed and opened again since the last message. The person may have changed the design meanwhile: call get_design before assuming anything about it.)';
const LATER_CUT = '(The program was closed in the middle of your previous turn and has been opened again. Some of what you were doing may be missing, and parts you added may still lie unarranged: call get_design before assuming anything about the design.)';
const LEFT = 'Stopped, because another project was opened. What was done until then is in this project.';

const MAX_STEPS = 60;

/** Send one user message and run the assistant until it finishes its turn. */
export async function sendMessage(text: string, settings: AiSettings): Promise<void> {
  // The turn belongs to the conversation it began in, also when another one takes its place on screen.
  const t = chats.current;
  if (t.busy || t.loading) return;
  if (!settings.apiKey.trim()) {
    chats.push(t, { role: 'notice', tone: 'error', text: 'Add your Anthropic API key in the assistant settings first.' });
    return;
  }
  chats.push(t, { role: 'user', text });
  if (t.resumed) {
    chats.tell(t, { role: 'user', content: t.resumed === 'cut' ? LATER_CUT : LATER });
    t.resumed = false;
  }
  chats.tell(t, { role: 'user', content: text });
  t.history = slim(t.history);
  const assistantId = chats.push(t, { role: 'assistant', text: '', tools: [] });
  chats.work(t, true, 'Thinking…');
  const abort = new AbortController();
  const signal = abort.signal;
  let left = false;
  t.stop = (why) => {
    left = why === 'left';
    abort.abort();
  };
  const ctx = newToolContext();
  // Roll the conversation back to here if the turn dies before the model answers.
  const historyMark = t.history.length;
  const stepBefore = doc.undoTarget();
  let produced = false;

  const client = new Anthropic({ apiKey: settings.apiKey.trim(), dangerouslyAllowBrowser: true });
  try {
    let jsonRetries = 0;
    for (let step = 0; step < MAX_STEPS; step++) {
      // Another project on screen means this turn's work has lost its subject.
      if (projectGone(ctx)) {
        chats.push(t, { role: 'notice', tone: 'info', text: LEFT });
        break;
      }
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
          messages: t.history,
        },
        { signal },
      );
      stream.on('text', (delta) => {
        produced = true;
        chats.patch(t, assistantId, (i) => ({ ...i, text: i.text + delta }));
        chats.work(t, true, 'Writing…');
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
        chats.tell(t, { role: 'assistant', content: message.content });
        chats.push(t, { role: 'notice', tone: 'info', text: 'The model declined to continue with this request.' });
        break;
      }
      if (message.stop_reason === 'pause_turn') {
        chats.tell(t, { role: 'assistant', content: message.content });
        continue;
      }
      const toolUses = message.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use');
      if (toolUses.length === 0) {
        chats.tell(t, { role: 'assistant', content: message.content });
        if (message.stop_reason === 'max_tokens') chats.push(t, { role: 'notice', tone: 'info', text: 'The reply was cut off at the length limit. Ask it to continue.' });
        break;
      }
      // A tool call cut off by the length limit may parse as a valid but incomplete input: do not run it.
      if (message.stop_reason === 'max_tokens') {
        chats.push(t, { role: 'notice', tone: 'error', text: 'The reply was cut off in the middle of an action, so that action was not carried out. Ask for a smaller step.' });
        break;
      }

      produced = true;
      const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
      for (const call of toolUses) {
        const label = describeCall(call.name, call.input);
        chats.work(t, true, `${label}…`);
        chats.patch(t, assistantId, (i) => ({ ...i, tools: [...(i.tools ?? []), { id: call.id, label, status: 'running' }] }));
        const out = signal.aborted ? { content: left ? 'Not carried out: another project was opened.' : 'Cancelled by the user.', isError: true } : await executeTool(call.name, call.input, ctx);
        chats.patch(t, assistantId, (i) => ({
          ...i,
          tools: (i.tools ?? []).map((t) => (t.id === call.id ? { ...t, status: out.isError ? 'error' : 'ok', detail: out.isError ? out.content : undefined } : t)),
        }));
        results.push({ type: 'tool_result', tool_use_id: call.id, content: out.content, ...(out.isError ? { is_error: true } : {}) });
      }
      // What was asked for and what came of it go into the history together: one without the other
      // is a conversation the model does not accept, should the program be closed right now.
      chats.tell(t, { role: 'assistant', content: message.content }, { role: 'user', content: results });
      if (signal.aborted) {
        chats.push(t, { role: 'notice', tone: 'info', text: left ? LEFT : 'Stopped.' });
        break;
      }
      chats.work(t, true, 'Thinking…');
      if (step === MAX_STEPS - 1) chats.push(t, { role: 'notice', tone: 'info', text: 'Stopped after many steps. Say "continue" if there is more to do.' });
    }
    if (ctx.loose.size && !signal.aborted && !projectGone(ctx)) {
      chats.work(t, true, 'Arranging and wiring the schematic…');
      try {
        await arrangeLoose(ctx);
        ui.patch({ fit: Date.now() });
      } catch {
        // The circuit is complete without it, only less pretty.
      }
    }
  } catch (err) {
    if (signal.aborted) {
      chats.push(t, { role: 'notice', tone: 'info', text: left ? LEFT : 'Stopped.' });
    } else {
      chats.push(t, { role: 'notice', tone: 'error', text: explain(err) });
    }
    // Keep the conversation valid: a turn that produced nothing is dropped whole.
    if (!produced) t.history.length = historyMark - 1;
    else if (t.history[t.history.length - 1]?.role === 'user' && t.history.length === historyMark) t.history.length = historyMark - 1;
  } finally {
    // Everything the assistant changed in this turn becomes one undo step.
    const gone = projectGone(ctx);
    if (!gone) doc.commit();
    if (ctx.changed && !gone) {
      chats.patch(t, assistantId, (i) => ({ ...i, changed: true }));
      // Undo is offered for as long as that step is the latest one.
      const step = doc.undoTarget();
      if (step && step !== stepBefore) t.steps.set(assistantId, step);
    }
    chats.drop(t, (i) => i.id === assistantId && !i.text && !(i.tools ?? []).length);
    t.stop = null;
    // The end of the turn writes the conversation to storage.
    chats.work(t, false, '');
  }
}
