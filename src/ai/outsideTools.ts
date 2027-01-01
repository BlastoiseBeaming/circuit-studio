// What an assistant outside the app is told and given, on top of the tools
// the assistant inside has: the MCP server (server/mcp.mjs) hands this on.
// Kept apart from the tools themselves so that nothing heavy is loaded for it.
import type Anthropic from '@anthropic-ai/sdk';
import { obj, str } from './toolkit';

export const VIEWS = ['schematic', 'simulation', 'pcb', '3d', 'fabrication'] as const;

/** Tools about the app itself: which project is worked on, and what the person is shown. */
export const OUTSIDE_TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: 'app_status',
    description: 'Whether Circuit Studio is open on this computer, which projects its tabs show, and which of them these tools work on. Call it first.',
    input_schema: obj({}),
  },
  {
    name: 'use_project',
    description: 'Choose which open project the tools work on, by name, when more than one tab of Circuit Studio is open. Without it they stay on the project they were first used on (the one the person looked at last at that moment), whichever tab is used afterwards.',
    input_schema: obj({ name: str('Name of the project, as app_status lists it') }, ['name']),
  },
  {
    name: 'new_project',
    description: 'Start a new, empty project in the tab being worked in. The project that was open there is kept and stays listed under File > Projects in the app.',
    input_schema: obj({ name: str('Name for the new project') }, ['name']),
  },
  {
    name: 'show_view',
    description: 'Bring a page of the app to the front, so that the person sees what was done: the schematic, the simulation, the board (pcb), the 3D view or the fabrication files.',
    input_schema: obj({ view: { type: 'string', enum: [...VIEWS], description: 'Which page' } }, ['view']),
  },
];

/** The ones the MCP server answers itself: they are about which page to talk to. */
export const SERVER_TOOLS = ['app_status', 'use_project'];

/**
 * What the MCP server tells the assistant at the start. Claude Code shows it the first 4096
 * characters of this, so it is short and says the most important things first.
 */
export const OUTSIDE_INSTRUCTIONS = `Circuit Studio is a program on this computer for designing electronics: schematic, simulation, board layout, 3D view and fabrication files. These tools work on the project that is open in its browser tab. The person sees every change as you make it and can undo it there, so say what you are doing. The app has to be running with its tab open; if a tool says it is not, ask the person to start it (its desktop icon, or start.cmd in its folder).

Start with app_status, then get_design, and reuse what is already there. get_net reads one net by itself.

Schematic
- Connect parts by net name with connect. Pins are addressed as REF.PIN by pin NUMBER (U1.8), never by name. Every pin with the same net name is one net; names that differ are not connected, however alike they sound. GND, +3V3, +5V, VBUS and the like are supply rails and get power symbols.
- For circuits covered by a ready-made block (list_blocks), use place_block: those are checked reference designs, and each comes with a frame that names it. Give sections you build part by part a frame too (add_frame).
- Never take pin numbers from memory: read them with get_pins, or from what add_component returns.
- A specific real part: search_parts, then add_component with its lcsc number, which brings its own symbol and footprint. Generic resistors, capacitors and LEDs come from the library; choose_parts finds real ones for all of them at the end.
- Compute values with calculate. Every supply pin of every chip needs its supply and a 100 nF capacitor close by; mark pins left open on purpose with mark_no_connect.
- State what each supply must deliver with set_net_current: heat and track widths are judged by it.
- When you have finished changing the schematic: arrange_schematic (it places the new parts and draws the wires), then run_checks and fix what your changes caused, then simulate and read what it assumed. Correct a wrong assumption with its arguments.

Board, only when asked for one
1. update_board, then set_board_outline. 2. place_part for what the use decides: connectors on their edges. 3. set_design_rules (clearance 0.15 and track 0.2 with a 0.4 mm pitch chip) and set_net_current for every supply. 4. add_copper_pour with GND on B.Cu. 5. auto_layout places the rest and routes; it can take a minute. 6. check_board, and fix what it reports; a current warning that names a pin which only measures: set_pin_use; one about a current that "comes back through" a part is about its ground pads (place_vias beside them). accept_warnings sets a harmless warning aside with the reason: say what you accepted. Connections left open: one marked "left open" had no room for copper that carries its current, so make room or give that net copper with add_copper_area, never a thin track; one called boxed_in stays open whatever the seed: make room at that end first (via_room says where a via fits); otherwise autoroute with again and another seed keeps the better board; finish the last by hand with look_at_board, route_track and place_via, which refuse what breaks a rule and say why. copper_between two pads shows the copper between them and what holds a current back; change_copper, move_copper and place_vias mend it. save_board, restore_board and undo bring an earlier state back. Never present a board with open connections as finished. export_files only when the person asks for files.

Honesty
- What you build is a first draft for the person to check against the datasheets: pinout of the exact part, ratings, capacitor voltage, heat. Simulation figures are for typical parts.
- Do not design circuitry connected directly to mains voltage: use a certified supply module for that side.
- If a tool reports an error, read it and change course; do not say something was done when the tool said it was not.

Changes you make without a pause of more than a few seconds are one undo step in the app. show_view brings the page you worked on to the front for the person.`;
