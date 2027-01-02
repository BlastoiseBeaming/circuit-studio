# Circuit Studio

Browser-based EDA tool: schematic capture -> simulation -> PCB layout -> 3D view -> fabrication files, with
supplier parts search and an AI assistant. Vite + React 19 + TypeScript, no backend beyond the dev-server proxy.

## Commands

- `npm run dev` — dev server on http://127.0.0.1:5173 (also serves the `/api/fetch` proxy)
- `start.cmd` — what the user's desktop icon runs: starts the dev server and opens the browser, or only
  opens it when the server is up. `NO_OPEN=1` starts it without a browser or message boxes.
- `npm test` — unit tests (vitest, node environment, `src/**/*.test.ts`, `server/**/*.test.ts`)
- `npm run test:ui` — click-through tests in the installed Edge (`e2e/`, Playwright; own server on port
  5199, no outside network, the Anthropic API is played by a script). `UI_BROWSER=chrome` for Chrome.
- `npm run typecheck` — `tsc --noEmit`
- `python checks/kicad_export.py <folder>` — has KiCad itself (its `kicad-cli`, which has to be installed) read the
  designs that `KICAD_OUT=<folder> npx vitest run src/kicad/write.test.ts -t "for KiCad to open"` wrote, and compares
  its nets, their names, its checks, the board, and where it plots the copper and the hole of every pad, with what
  this program has. Run after changing the KiCad export.
- `python checks/sim_reference.py` — reference values for two of the simulator's tests, worked out a second way
  (plain Runge-Kutta, no shared code). Only needed when those tests change.
- `node checks/trial/rig.mjs <a saved .circuit.json>` — a rig for trying the tools on a design as an assistant outside
  the app would: its own server, the page in a hidden Edge, the real MCP server; `node checks/trial/call.mjs <tool>
  '<json>'` then calls one tool (its head says the rest). For a trial by an assistant that is given nothing but the
  tools: see "A trial by a fresh assistant" below.

## Conventions (read `src/core/types.ts` first — it is the source of truth)

- All lengths are **mm**, angles are **degrees**.
- Schematic, symbol, footprint and board space is **Y down**; positive rotation is counter-clockwise on
  screen. Use `rotatePt`, `schToWorld`, `fpToWorld`, `fpRot` from `src/core/geom.ts`; never redo this math.
- Footprints are described as seen from the top. A bottom-side part is mirrored in X at placement.
  Pin 1 is top-left, numbering runs counter-clockwise.
- Outlines are closed vertex lists with DXF-style `bulge` arcs. Use `arcFromBulge` / `outlineToPoly`.
- The 3D / STEP world frame is right-handed: X = board X, Y = **minus** board Y, Z up, board bottom at
  z = 0 (`src/view3d/assembly.ts`).
- Copper shapes (pads, tracks, vias) are reduced to one primitive, `Prim` in `src/core/shapes.ts`
  (point / segment / convex polygon inflated by a radius). Clearance, hit-testing and plotting use it.
- The project is immutable plain JSON. Edit only through `doc.update(draft => ...)` in `src/core/store.ts`
  (immer); that is what gives undo/redo. Use `{ transient: true }` while dragging, then `doc.commit()`.
- Projects are stored by `src/core/vault.ts` (rules, tested without a browser) and `browserVault.ts`
  (IndexedDB, Web Locks, page events): one record per project, one tab per project. To show another
  project go through `vault.open` / `vault.openStored`, never `doc.load`. Work that waits for something
  (network, workers) must check `doc.generation` or the board before it writes: the person may have
  opened another project meanwhile.
- Backup copies are files beside the program folder (`../Circuit Studio backups`, or `CIRCUIT_BACKUPS`), written by
  `server/backup.ts` at the request of `src/core/backup.ts`. Anything that starts a dev server for testing must set
  `CIRCUIT_BACKUPS`, or test projects land in the user's own folder (`playwright.config.ts` does).
- Whatever moves parts on the board goes through `src/pcb/follow.ts` (`moveWithTracks`), so that tracks come along.
- Build designs through `src/core/build.ts` (`addComponent`, `connectPinToNet`, ...) so hand-placed and
  AI-placed parts are made the same way.
- Diodes and LEDs: pin / pad 1 is the **cathode** (KiCad convention).
- Switching regulators are found by `findSwitchers` in `src/core/switcher.ts` (by connections, not part
  numbers). Placer, router, rule check and schematic arranger all go by it: teach it, not each of them. Which pads
  of a chip carry a net's current is `powerPads` there, by pin names: the pins called VIN, VOUT or PGND where there
  are such, else every pin that is no input (enable, mode, sync, power-good; a pin of two uses, "EN/UVLO", is one
  by either name).
- Voltages are read from net names (`src/core/volts.ts`); currents are stated per net in `rules.netCurrents`. Width of
  new tracks: `trackWidthOf` in `src/core/heat.ts`, never `rules.netWidths` directly.
- Simulation (`src/sim`): `planSimulation(project)` works everything out from the schematic as plain data (which part
  is what: `identify.ts`; supplies, loads, input signals, how long to look), `runPlan` / `runResponse` run it,
  `findingsOf` says in words what came out. The page and the assistant both go through `simulate` in `session.ts` (a
  worker in the browser). Only what the person changed is kept, in `project.sim` (`editSim`). Units there are V, A, s,
  F, H; node `'0'` is ground. A new chip gets a model in `chips.ts`, its datasheet figures in `identify.ts`, and is
  recognised in `chip()` of `plan.ts`; switching regulators come from `findSwitchers` like everywhere else.
- The assistant's conversations (`src/ai/conversations.ts`, rules tested without a browser; `browserChats.ts` is the
  browser side): one for each project, kept under the vault's project id in an IndexedDB database of their own
  (`circuit-studio-chat`). A conversation is never part of `Project` (it must not get into undo or the stored
  record); a saved file carries it beside the project under `chat` (`withChat`, `chatIn`, `chats.receive`). An empty
  project without a record has none: what is said there is held under `LOOSE` and becomes the project's once it is kept. A turn works on the `Talk` it began in
  (`chats.push(t, ...)`, `chats.tell(t, ...)` for what goes to the model), never on `chats.current`: its project may
  leave the screen while it runs. Those calls also write to storage; `chat.ts` never has to ask for that.
- KiCad files are read by `src/kicad` (`openKicad` for a design, `readKicadParts` for symbol and footprint files;
  `sexpr.ts` reads the text format). Where KiCad differs from this program, in one place each: a symbol is drawn with
  Y up (`symbol.ts` negates Y; a pin's angle carries over); a placed symbol is turned and THEN mirrored as it lies
  (`schematic.ts`: mirror y = our mirror with minus the angle, mirror x = our mirror with 180 minus the angle); a part
  on the back is stored flipped top to bottom with its angle negated, and pad and text angles in a board file are
  absolute (`footprint.ts`: local Y negated back, part turned half a turn more, which gives the library's footprint as
  seen from the top). Checked against KiCad 9's source (`FOOTPRINT::Flip`, `PAD::Flip`, the board writer,
  `SCH_SYMBOL::SetOrientation`). Whatever is left out goes through `Notes.add` and is shown to the person once.
- KiCad files are written by `src/kicad/writeSchematic.ts` (the schematic, in KiCad 7's format) and `writeProject.ts`
  (the whole KiCad project: project file with the design rules, schematic, symbols and footprints as libraries with
  their tables, and the board from `src/fab/kicad.ts`). The head of `writeSchematic.ts` lists what is turned round on
  the way out, in one place each: every name tag is a global label (a name above a wire is a plain label only on the
  top sheet and only when nothing else carries the name; elsewhere it is a global label on a short stub); wires are cut
  where something stands on them and dots are put by KiCad's own rule (`joinedWires`); one supply symbol for every
  name; the first sheet is the top one and the others hang below it. Ids in the files come from `kicadId` (`ids.ts`):
  the same thing gets the same id every time. Schematic and board have to agree for KiCad: the board names each part's
  symbol (`symbolPaths`), carries the part's fields (`partFields`), and calls every net what KiCad calls it
  (`netNames.ts`); change one side and the other has to follow. `write.test.ts` reads every written design with
  `kicadNets`, which works the nets out of the files by KiCad's rules (stricter than this program's) and shares no
  code with the writer: whatever is changed in the writer has to keep that passing. KiCad itself is asked by
  `checks/kicad_export.py` (see Commands); run it after changing what is written.
- Frames (`src/schematic/frames.ts`): a box round a section of a sheet with a title and a line on what the section
  does, in `Sheet.frames`; a drawing only. A frame with `parts` (component ids; a part is in one frame at most) has no
  place of its own: it is drawn round its parts and round what wires join to them and to no part outside it. Ask
  `frameBox` / `frameLook` / `frameContents` where it is and what is its own, never its `x, y, w, h` (those count only
  for a frame without parts, a plain box). Who is in a frame changes through `addFrameRound`, `putInFrame`, `takeOut`;
  whatever removes parts from a sheet calls `pruneFrames`; what has to fit on the screen or the page is `sheetExtent`.
  The arranger draws the parts of a frame together and apart from everything else (`section` in `makePlan`); a sheet
  without frames comes out exactly as it did before there were frames, and that has to stay so.
- Assistants outside the app (MCP): `server/mcp.mjs` is the MCP server (stdio, plain Node, no packages); it passes
  calls to the app's own server (`server/bridge.ts`, under `/api/bridge`), where the open page asks for work
  (`src/ai/bridge.ts`) and does it with the assistant's tools (`src/ai/outside.ts`). So the tools are the ones of
  `src/ai/tools.ts`, plus four about the app itself (`outsideTools.ts`). The MCP server reads its tool list from
  `server/mcp-tools.json`: after changing a tool or its description run
  `WRITE_MCP_TOOLS=1 npx vitest run server/mcp.test.ts`, or that test fails. Calls that follow each other within
  `TURN_PAUSE` are one turn: one undo step (`doc.extend`), arranged and wired when it ends.
- Copper-free areas come from `keepoutAreas` (`src/core/keepout.ts`): footprints (`keepouts`, antennas) and zones with
  `keepout`. Code that goes over `board.zones` has to skip the latter.
- Copper laid by an assistant (`src/ai/routeTools.ts`: `look_at_board`, `route_track`, `place_via`, `remove_copper`):
  a track or via is put down only when `inTheWay` (the test the editor's hand routing uses) and then the whole rule
  check have nothing against it, and an assistant cannot force one as a person can with Shift. Everything a tool
  changes goes through `edit` in `toolkit.ts`, which also notes it for the `undo` tool (`takeBack`): a tool that
  changed the design another way would be invisible to it. The same holds for the tools of `copperTools.ts`
  (`change_copper`, `move_copper`, `place_vias`), which refuse a change only for what it brings: errors of the rule
  check that name a changed piece and were not there before (`newErrors`). A refusal names what is in the way where
  it is nearest (`InTheWay.x`, `y`), not at the middle of a long track, and a pad or via at its rim towards the
  new copper. A warning a tool passes on carries its place (`withPlace` in `toolkit.ts`).
- Room for copper that is not there yet (`src/pcb/room.ts`): where a via of a net fits near a point, on every layer at
  once (`viaRoomIn`, `viaSites`: the tests the rule check makes of finished copper, asked of a point), and whether a
  track gets away from the end of an open connection at all (`wayOut`, `whyOpen`: spread out over every place a track
  of the ordinary width fits, changing layer where a via does, as far as 2.5 mm). The tool `via_room`, the router's
  answer (`boxed_in`), `look_at_board` and `place_vias` (where nothing is free right beside a pad) go through it:
  nobody tries places for a via one by one. `moving` names a via that is to be moved: it is not in its own way.
- Board states an assistant saves (`save_board` / `restore_board`; `src/ai/boardStates.ts`, rules tested without a
  browser; `browserStates.ts` is the browser side): kept in the browser beside the project, under the vault's project
  id, in a database of their own (`circuit-studio-board-states`), as the conversations are; `core/browserRecords.ts`
  is the storage both use. Never part of `Project`, of a saved file or of a backup copy. A project that has no
  record yet, or storage that refuses, keeps them for as long as the project is on screen (`loose`), and the tool
  says which it was.
- Copper areas: a pour of any shape is a `Zone` like any other, and nothing marks it as an area; what tells a pour over
  the whole board from one is `coversBoard` (`src/ai/toolkit.ts`). A pour that nothing of its net touches has no
  copper (`zoneFills` leaves such pieces out, everywhere: checks, Gerber, 3D); where it would have copper is
  `unfedFills` (`zones.ts`), for whoever has to get into it: the router (`dry` and `unfed` in `autoroute.ts`, sampled
  where pads of the net lie over the piece, and somewhere to arrive only when a pad that is not yet joined to the
  side the search starts from lies over it), the assistant's picture of the board (`~`) and its lists of pours
  (`pourLine`). How wide a piece of fill is between pads is `narrowestBetween` (`zones.ts`): by what a disc of that
  width gets through, which is the pieces of the copper taken back by half the width, never that grown back out
  again (the two sides of a short neck meet again in the middle of it).
- The router is given work, not time: `AutorouteOptions.timeBudgetMs` is counted in steps of the search (`STEP_MS`,
  `TRY_MS`, `ITEM_MS`, `CELL_MS`, `SETUP_MS` in `autoroute.ts`, fitted to one computer), so the same board comes out the
  same however busy the machine is. The clock only steps in at three times that and marks the result `byClock`; whoever
  shows a result says so then. After changing what a round costs, measure and set those figures again: they decide
  how many rounds a board gets (`FLOW_MS`, `DROP_MS`, `AUDIT_MS` are the same for what a known current adds, `FINER`
  what a round on the finer grid is expected to cost). `routeBudget(project)` is the allowance the tool and the
  editor's button give.
- Planes: `planeLayers(board)` in `zones.ts` (an inner layer that one pour covers). The router lays no track of
  another net there unless told to (`usePlanes`), and the rule check warns of tracks that are there (`plane-cut`).
- Current through copper: `src/core/ampacity.ts` says what a piece carries (a track by width, layer and the copper
  the board is ordered with, a via by the wall of its hole, a short piece that ends on a pad by the heat the pad
  takes; a neck of several pieces counts as one, each piece adding its length over its width from the pad on, and
  only for what lies on no pad and in no pour of its net on its layer: under an area the track is the area), in
  amperes, so that pieces side by side add up; `flow.ts` is the copper of one net and how much gets across
  it by all ways at once (`netCopper`, `carried`, which also names the narrow place); `terminalsOf` in `heat.ts` says
  which parts a net's current goes through and how much through each. A new kind of part that carries current is
  taught there, in one place. The copper is `copperOf(rules)` (1 oz outside, 0.5 oz inside unless set): never take
  one ounce for granted. What a person says about a pin (`SchComponent.pinUse`: `sense`, `power`) overrules what is
  worked out. `idlePads` (`heat.ts`) is the other side of it: the pads that carry none of their net's current for
  certain (a pin that measures, a resistor of 100 ohms and more, a test point, a converter's boot capacitor), which
  the router joins by thin links. The check warns only from twice the rise that is aimed at (`LEEWAY`); what is
  short of its stated current within that is `belowStated` (`thinCopper` with next to no leeway), which
  `check_board` lists by itself. What is read of a design for all this (`read` in `heat.ts`) is remembered by the
  project object: a changed project is a new object, so it is never stale.
- A pin that measures a current (`sensePoints`, `sensing` in `heat.ts`): a pin of a chip that measures (by name, by
  kind, or because somebody said so) on one side of a resistor of an ohm or less that stands in the way of a supply
  with a stated current, where the chip has such a pin on the other side too, or the other side is ground. It
  belongs at the resistor's own pad, by copper that shares nothing with the current's. How much is shared is
  `senseJoints` in `src/core/sense.ts`: three ways of least resistance, from the pin to the pad, from the pin to a
  part the current comes from, and from that part to the pad; the first and the last less the second are twice
  what the two ways to the pad have in common (`spread` works the ways out: a track by what of it lies on no pad
  and in no via, a via by its hole where the way changes layer in it, a pour for nothing but flagged, a track in a
  pour only as far as it lies in it). The check warns from 2 % of the resistor on (`sense-point`, `SHARED`). Never
  ask where the pin's own copper ends: see "A third trial" below for what that got wrong. The router
  (`autoroute.ts`) leads such a pin to that pad and to nothing else (`kelvin`): its way keeps off all other copper
  of the net but right at the pad, what is laid after it keeps off it and off the pin (`Route.sense`, `kept`,
  `shy`), the copper of the current comes first whenever it is laid (the pin's track is taken out and laid again
  round it), and a pin with no way of its own is joined like any other (`tapped`), which the check then says.
  Both go by `sensing`: teach it, not each of them.
- Current through a pour: in `netCopper` a piece of a pour is one place that carries anything. Whoever judges a
  current asks `withPourWidths(project, copper, amps)` (`flow.ts`) first, which takes each piece apart into its wide
  parts and the narrow places between them (`pourGraph` in `section.ts`: the piece cut into triangles with every
  corner on its rim, so that each edge across is a place where the copper could be cut; `wide` is the width of a
  track for `amps` on that layer). A narrow place carries what a track there would, by the same two rules: its share
  of `amps` by its width (as much as it has of the wide width), or, where that is more, what its shortness lets
  through (`neckAmps`, counted in widths from the nearest wide copper, pad, or track that carries `amps` by itself,
  `MOUTH` more for opening out). So a
  long strip is judged as a thin track is, and a pinch, the spokes of a pad or the gaps in a row of vias are not
  mistaken for one. All ways round add up, as for tracks. `throughPour` is what one piece carries by itself. The
  check, the router's judgement of a trunk and the tools (`copper_between`, `add_copper_area`) all go through it:
  none works a pour's width out for itself. They hand it the pads they ask about (`near`): a piece of more than
  `BIG_PIECE` corners, the fill of a whole layer, is then looked into only within `ROUND` mm of those pads
  (`fillWithin` in `zones.ts` cuts the windows out; where the copper goes on beyond a window's rim it is the rest
  of the piece, which carries anything), and a plane inside the board (`planeLayers`) is taken whole, with no
  look round a pin that sits in it on any other layer. Cutting up every pour of a big board's ground took three
  times as long as the rest of its check.
- The way back: what goes out on a supply comes back on ground, and the check judges that copper too
  (`groundTerminals` in `heat.ts`; `groundParts(project)` for whoever asks from outside). Only what is certain
  counts: the ground pads of a connector, of a fuse, coil or measuring resistor in the ground's way, of a
  transistor that switches to ground (its channel pins), of a capacitor that stores energy, of the part where a
  switching regulator's loop closes (`HotLoop.ground`, with the coil's current for the share of the time it goes
  that way; where the names of the nets do not say the voltages, the coil's whole current, which is the most it can
  be: the warning says so, and `groundParts` marks it `atMost`), and of the chips that are all one part's current goes
  to, together. Not a linear regulator, and no chip that has a second supply: it may be handing the first one on. Ground is judged like a supply, by the same code
  (`judge` in `thinCopper`), and a new kind of part that sends its current into ground is taught in
  `groundTerminals`, in one place. `drawnTogether` (`flow.ts`) is what keeps that quick: for a question about so
  many amperes, every run of places that carry that much is one place.
- A known current in the router (`autoroute.ts`): the connections between the parts a net's current goes through
  (`currentParts`, the very parts the rule check judges by), and from such a part into the pour of its net, are
  trunks. They are laid first, at `trunkWidth`, on layers whose copper carries the current, through groups of vias
  (`groupShapes`), narrower only where a pad keeps a neck cool, from and to copper the current can reach (`gradeOf`).
  The ground pads a current comes back through (`groundParts`, what the check holds the ground to) get vias of
  their own into the ground pour, as many as carry it. A pad that takes none of the current (`idlePads`), with
  nothing on it yet and nothing else to be joined through it, is joined at the ordinary width whatever the net's
  current or width (`lone`): at the width of the supply such links took the room under the chips they lead to.
  And what branches off such a net to a pad the current does not go through (the supply pin of a chip, a small
  capacitor) is no wider than twice that pad and no thinner than the ordinary width (`branch`), whether the
  net's width follows from its current or was set; the copper between a regulator's own power parts is no branch.
  Each is judged as laid by `flow.ts`, as the check judges it (with the pours looked into: arriving in a pour
  means in its wide copper, or anywhere in it where it has none), and when a round's queue is empty the check
  itself (`thinTracks`) looks at what stands (`audit`); where that names a pour, the connections that ended in it
  come round again with the pour as nowhere to arrive (`Fuss.noPour`: tracks all the way). What cannot be had so
  stays open with `failed[].why`: the router lays no copper for a known current that the check would call too thin. Router and check go by the same functions
  (`ampacity.ts`, `flow.ts`, `heat.ts`): change what the check says about copper and you change what the router lays.
- A connection with no way, in a round of the router (`routeOnce` in `autoroute.ts`): it looks for the cheapest way
  through what this run laid itself, takes those routes out, and is laid next, whatever its turn (`pending`); what
  was taken out comes after it, in its own turn. What closes the two cells beside a slanted step is in the way like
  what closes a cell on the way itself. Where the net has a pour and the fill joins the pad once the track is out,
  nothing is laid, and the connection is asked about again when the track is back. Whatever is laid a second time
  (it ended at other copper of its net than it was after, or it was taken out) starts from its other end (`back`).
  What runs off the grid (the stub out of a narrow pad, the first piece on a pad) is asked of the board itself
  (`onBoard`: `roomOn` with no copper, which knows the edge, the unplated holes and the areas without copper), and
  so is every new piece before a route is kept: the router lays nothing that the rule check calls an error.
- Accepted warnings (`src/core/accept.ts`): a warning of the board check that was looked into is kept in
  `board.accepted` by what it is about (its kind and the ids it names), and `runDrc` marks it (`Violation.accepted`)
  instead of leaving it out. Whoever counts or lists warnings has to set the marked ones apart; errors are never
  marked. A warning gets its name for tools from `warningName`.
- Browser code reaches supplier APIs through `/api/fetch?url=` (allowlist in `server/proxy.ts`).
- What follows from the board and takes time (the fills of its pours, the connections still open, the checks) is worked
  out in a worker: `src/core/derive.ts` asks for it (`follow`, on every change), `deriveJob.ts` is the work (plain data
  in and out; it runs in place where there are no workers), `deriveWorker.ts` the worker. The board editor shows what
  it is told (`useCopper`: fills and open connections that may be a moment behind the board on screen) and must not
  call `zoneFills`, `analyzeConnectivity` or `runDrc` itself: on a big board they take a tenth of a second to seconds.
  `copperItems(project)` is quick, and is what clicks, snapping and the clearance of a track being drawn go by.
  Everything else (fabrication files, 3D, the tools, the tests) calls those functions and gets them for the very board
  it asks about.
- Fills are made in squares of the board and remembered (head of `zones.ts`), by what they were made from written as
  text, so that a copy of the board finds them too (the worker only ever gets copies). Whatever a fill depends on has
  to be in an obstacle's `key`, in `base` or in `fed`, or a fill that is no longer true is kept. `fillWhole` works a
  fill out for the whole board at once: the squares have to add up to it (`zones.test.ts`).
- The board editor draws by parts that are left alone until what they show changes (`LayerCopper`, `ViaDots`,
  `RatLines`, `Footprints` in `pcb/render.tsx`). `PcbEditor`'s own body runs on every mouse move: nothing that grows
  with the board may be worked out there, and the lists and sets handed to those parts have to stay the same objects
  while nothing in them changed.
- The app the user works in is the dev server of the program folder: an edit there loads into their open page, and a
  file named `tsconfig.json` appearing anywhere under that folder reloads it. Vite does not watch `test-results/`:
  while they are using the app, work on what they use in a git worktree there (`git worktree add test-results/work
  -b <branch> main`; tests and builds run in it as they are), and bring it over when it is finished.

## Layout

- `src/core` — types, geometry, store, project storage, netlist + ERC, board sync + ratsnest, DRC
  (`drc.ts`, `switcherCheck.ts`), sample project
- `src/library` — built-in symbols, parametric footprints (with 3D solids), device catalog, own parts (`custom.ts`, `ownParts.ts`)
- `src/schematic`, `src/pcb`, `src/view3d` — the three editors / viewers
- `src/fab` — Gerber, drill, BOM, pick-and-place
- `src/kicad` — opening KiCad schematics, boards, symbol and footprint files, and writing a design as a KiCad project
  (`sample.ts`: a hand-written design, tests only)
- `src/parts` — supplier search and CAD import
- `src/print` — PDF writer and the printed pages
- `src/sim` — circuit simulator: solver, part and chip models, schematic to simulation, the Simulation page
- `src/ai` — assistant chat (kept per project, exported as text or PDF) and design tools
- `src/ui` — shared widgets
- `server` — what runs beside the page in the app's own server (supplier proxy, backup copies, the bridge to
  assistants outside), and the MCP server
- `e2e` — click-through tests
- `checks` — scripts that work out reference values for tests independently

## Status (update this when a stage lands; it is what a resumed session reads first)

Working and verified (unit tests + checked in the browser), as of 2027-01-01. `npm test`: 1583 passing,
`npm run test:ui`: 44 passing.
- Core model, netlist + ERC, board sync, ratsnest, DRC with 0.5 um tolerance (`src/core`)
- DRC also covers (2026-12-16): board against schematic (`boardDrift`: the board keeps its own copy of
  every connection, so a schematic edit used to leave a stale board that passed every check), hole to
  hole spacing (`rules.minHoleGap`, kept by the router too), copper across unplated holes, loose track
  ends and vias, printing over pads or under parts. A net that was only renamed is not a difference.
- Project storage (2026-12-16): File > Projects lists everything kept in the browser; opening or
  starting a project keeps the one that was open; a project is open in one tab at a time; a failed save
  shows in the status bar and is retried; unsaved work is copied to localStorage as the page closes
- Built-in library: ~65 symbols, ~90 parametric footprints with 3D solids (`src/library`). The RP2040
  pinout and the QFN-56 / SOIC-8 / SOT-23 / SOT-223 / 0603 / header footprints were cross-checked
  against supplier data (`parts.test.ts`, "built-in library cross-check").
- Schematic editor: place, wire, labels, power ports, drag with attached wires, copy/paste, undo
- Schematic arranger (`src/schematic/arrange.ts`, 2026-12-16): places the parts of a sheet readably and
  draws the wires, in a worker (`arrangeInBackground`). It returns nothing unless the netlist is the
  same pin for pin and name for name. Grounds, supplies of big chips and links between blocks stay
  names. Runs by itself when an assistant turn ends and before `update_board` (`src/ai/draw.ts`; only
  parts added in that turn unless asked for everything), and from the "Arrange and wire" button.
  `detach.ts` takes one pin off a drawn net. The board placer reads capacitor-to-chip ownership from
  the drawing, edge to edge: after changing the arranger, re-measure layouts (11 of 16 seeds complete).
  Supplies are drawn left to right (the chip is mirrored if its symbol is the other way round), and
  wires keep off references and values.
- PCB editor: placement, 45-degree routing with vias, layers, outline editing with arcs and cutouts,
  DXF outline import (`src/pcb/dxf.ts`), measure, DRC markers, silkscreen text
  drawn with the same stroke font as the Gerbers (`src/core/strokeFont.ts`). A track or via put down by hand is
  refused where it would come closer to another net than the clearance, and says what is in the way; Shift puts it
  there anyway (`src/pcb/handRoute.ts`)
- Copper pours (`src/core/zones.ts`, clipper-lib): fills are DERIVED, never stored. Use
  `zoneFills(project)` / `withZoneFills(project)`; connectivity, DRC, Gerber and 3D all go through them.
  Thermal relief: `Zone.relief`. Pours of different nets may overlap on a
  layer: the smaller outline wins and the larger keeps the rule clearance from its copper.
- Autorouter (`src/pcb/autoroute.ts`): grid maze router with vias, rip-up and reroute, several rounds
  with a shuffled order, keeps only routes that pass the DRC clearance test. Details in item 5 of the
  work queue below. `autoroute(p, { trace })` logs one line per decision. Crossing a pour that covers
  only part of the board is expensive (`SUPPLY_POUR_COST`): it was drawn to carry current. Since 2026-12-26:
  what is joined is kept per net (`plainOf`, `trunkOf`, `filledOf`), routes are ripped up locally (`unlay`), a far
  end that is boxed in is found without searching (`shutIn`), a wide track narrows at a pad too small for it
  (`tight`), what the rounds leave open is tried once more on a 0.05 mm grid round each connection (`closeUp`),
  and a wide track gets several vias where it changes layer (`viaCount.ts`). `seed` gives another order.
  Since 2026-12-30 it knows where a known current goes: see "The router, taught where the current goes" below.
  Since 2027-01-01 a pin that its own copper shut in is laid before that copper comes back: see "A router that
  frees the pins it shut in itself" below; and a pin that measures a current is led to the pad of its resistor,
  which the board check holds it to (`sense-point`): see "A third trial, and what it led to" below.
- Auto-layout (`src/pcb/autolayout.ts`): the RP2040 board (USB-C, regulator, flash, crystal, buttons,
  SWD header; 32 parts, 51 x 34 mm, two layers, clearance 0.15) comes out placed and fully routed in
  about 7 s in the browser. Two arrangements in three are complete (11 of 16; it was 4 before
  2026-12-16), so it tries up to 16, six at a time. What made the difference: a route that ends at another
  pad of its net first is tried again (`retaken`), and fine pins are joined to the ground pad under their
  own chip straight across before anything else (`stub|`). `looseEnds.ts` cuts off stubs left by rip-up.
  Tuning was measured over six arrangements per setting; parts of it that did NOT help: ground pins
  first (with vias), +3V3 pour on top, higher rip-up limits. Do not retry those without a new idea.
- Slotted holes: `Pad.slotLength` + `shapes.padHole`; drill file writes G85, 3D/STEP cut real slots
- Imported parts show the supplier's detailed 3D model (`src/view3d/easyedaMesh.ts`): OBJ fetched per
  model id, centred on the footprint and turned to the quarter-turn where its leads cover the most
  pads (the supplier's stored origin is unreliable). STEP export still uses the simple solids.
- 3D viewer (three.js) with GLB / STL / OBJ export, and STEP export (`src/view3d/step.ts`, exact
  solids, verified by re-importing with OpenCascade in tests, and opened in Autodesk Fusion on
  2026-12-14: the dual USB-C example came in as 31 named components and the board's top-face area
  measured 1551.499 mm2, the value the design gives)
- Fabrication: Gerber X2, Excellon, BOM, placement (`src/fab`), checked with an independent parser
  (tracespace) incl. 56 injected-bug trials; KiCad board export (`src/fab/kicad.ts`, structure tested
  by reading the file back, and read by KiCad 10 itself: see "KiCad export" below)
- Switching regulators (2026-12-16): `src/core/switcher.ts` names the role of each part round a chip with
  an inductor (step-down, step-up, both; with or without a diode): the "hot loop" capacitor and the two
  pads it belongs at, switch node, boot, feedback parts, nets behind a bead. `ownCaps` shares out the
  capacitors of a supply by the rows they are drawn in.
  Placer: pad-to-pad ties (`assignSwitchers`), inductor in front of the switch pin, feedback parts 2.5 mm
  from the inductor. Router: power parts are joined to each other first ("trunk"), 0.5 mm wide, switch
  node on one layer, feedback round the noise; then `powerCopper.ts` widens up to 1 mm where nothing
  suffers and gives the ground pads vias of their own. A width set by the person always wins.
  Warnings in the rule check (`switcherCheck.ts`): `hot-loop`, `switch-node`, `feedback`, `thin-power`,
  `ground-plane`. A chip with the inductor between two of its pins is taken by its pins called VIN and VOUT where it
  has both (2026-12-27: a divider on the input, which sets the voltage the chip starts at, used to make the input
  the output). Auto-layout prefers arrangements without them and tries at least 6 before it accepts
  one that has any. Measured on four test supplies (`src/examples/supplies.ts`, only used by tests):
  loop 4-18 mm before, 3-6 mm now; the old layouts break the new rules 24 times of 24, the new ones never.
  Not recognised: converters with separate transistors, transformers or coupled inductors.
- Supplier parts: JLCPCB/LCSC search (`src/parts/jlcsearch.ts`; value queries like "47k 0603" go to the
  parametric tables via `passives.ts`) and symbol + footprint import (`src/parts/easyeda.ts`)
- AI assistant (`src/ai`): chat with the user's own Anthropic key, tool loop, verified blocks: RP2040
  minimal system, USB-C 5 V input (imports C165948; CC nets are named per connector and `data: no`
  makes it power only, so it can be placed twice), TPS2121 priority power multiplexer (imports
  C485916; pinout, dividers, current limit and land pattern checked against TI datasheet SLVSEA3F),
  TPS54202 buck converter (imports C191884, values checked against the TI datasheet figures), two
  LDOs, indicator LED, and those of `moreBlocks.ts`. Tools are tested offline
  (`tools.test.ts`) and the chat loop against a scripted API (`e2e/assistant.spec.ts`). First live run by the
  user on 2026-12-16 (5 V to 3.3 V switching supply with LED and board): worked, they missed wires in
  the schematic, which led to the arranger. The layout rules for switching regulators came from a review
  of that design (SY8089 step-down converter).

- End-to-end test case (`src/examples/dualUsbC.ts`): a 5 V supply with two power-only USB-C inputs
  and automatic failover. The schematic is drawn through the assistant's tools, the board is placed
  by coordinates, poured and autorouted; ERC and DRC are clean and the copper Gerber is read back
  through tracespace. It is rebuilt on every test run and nothing in the app imports it.
  `WRITE_EXAMPLES=1 npx vitest run src/examples` writes the project, STEP and fabrication zip to
  `examples/`, which is git-ignored (decided by the user on 2026-12-14: boards made with the app are
  not part of the software and stay out of the repository). Open the project with `File > Open`.
  Its passives are generic values with no LCSC part numbers yet, so the BOM is not order-ready.

Circuit simulation (2026-12-17, asked for by the user; `src/sim`):
- Solver of its own, no new dependency (`engine.ts`, `matrix.ts`): node equations as in SPICE, Newton's method, sparse
  LU that keeps its order of elimination, the circuit at rest (plain, then with leaks, with rising supplies, and at
  last by switching it on and waiting: `foundBy`), time steps by TR-BDF2 with error control, events located to the
  moment (`watch`, `at`), small-signal response by frequency.
- Parts (`devices.ts`): R, C with series resistance, L, beads, sources, loads, switches, diodes (LED, Zener, Schottky),
  bipolar transistors, MOSFETs with body diode. Chips (`chips.ts`), by behaviour: linear regulators, op-amps and
  comparators, 555, switching regulators (step-down, step-up, both; peak-current control with soft start, pulse
  skipping, current limit), TPS2121, TP4056, DRV8833. Everything else only draws current.
- `plan.ts` makes a simulation from a schematic without being told anything: supplies from net names and connectors
  (guessed ones are marked), a load on regulator outputs that have none, signals for inputs nothing drives (gates,
  bases, bridge inputs, op-amp inputs), a load on a connector that a transistor switches, how long to look.
- The Simulation page (tab beside Schematic): runs by itself when the circuit or a setting changes; schematic with the
  voltages written on it; curves with a hairline, zoom, one plot per unit (`Plot.tsx`, palette checked with the dataviz
  validator); a click on a wire or part adds its curve; findings in words (`findings.ts`); figures of the curves; CSV.
- Assistant tool `simulate` (`src/ai/simTools.ts`): what was assumed, problems, figures; cases such as a supply
  unplugged or a load that jumps. The settings it uses are kept, so the page shows the same case.
- Checked: against formulas (RC, RLC, dividers, 555 frequency, converter ripple, op-amp gain and bandwidth, filter
  corners), against two nonlinear circuits integrated independently (`checks/sim_reference.py`, within 20 mV), energy
  in and out, a tenth of the allowed error giving the same curves, every ready-made block and the dual USB-C design
  (the second input takes over when the first is unplugged), and by breaking its rules one at a time: 82 deliberate
  mistakes, all noticed by the tests in the end, 10 of them only after tests were added. That also turned up real
  faults, since fixed: regulators in a row found no resting state, the charger stopped at a voltage instead of at a
  tenth of its current, a switched load was counted twice. Speed in the browser: the 555 demo in 12 ms, a 1.5 MHz
  converter for 5 ms (140 000 steps) in 1.5 s.
- When a chip model is changed: its test in `chips.test.ts` states what the datasheet promises; keep it that way.
  Circuits that are hard to start have their own tests in `engine.test.ts`, one for every kind of help.

Done on 2026-12-17 (the user chose these from a list of gaps):
- Backups: every project and the shelf of own parts are copied after a save, at most every 30 s, and on start whatever
  was missed. Copies thin out with age. File > Backups opens one beside the original. The endpoint answers only the
  app's own page.
- Tracks follow a moved part (`src/pcb/follow.ts`): drag, rotate, properties and the assistant's place_part. The first
  pieces travel with the part, the rest is joined with 45 degree pieces, cheapest clean way first; a via that serves
  only the part travels too. What cannot be kept clean is left open, and `reconnect.ts` lets the autorouter close it
  within the same undo step (`doc.amend`). Measured on nine boards, 675 moves of up to 2 mm: 5
  connections lost (284 if the tracks stay behind); at 4 mm 61 in 225. Wide tracks overlap near pads: `brushes` tells
  that from a junction.
- Power inductors `L_Power_*` / `L_Molded_*`, pads measured against 16 real parts; `coilFootprint(uH, A)` picks the size.
- Part editor (New part in the library, "Make my own version" on a placed part): pins from a pasted list, pads from
  datasheet dimensions or by hand. Own parts live in localStorage (`circuit-studio.own-parts`), ids start with `own:`.
  `swapSymbol` changes the symbol of placed parts and refuses if the circuit would not stay the same.
- PDF / print (`src/print`, Ctrl+P): schematic sheets, board sides to scale, parts list. Own writer, standard fonts.
- Heat (`src/core/heat.ts`): regulators, resistors, diodes, and copper too thin for a stated current (for that see
  "The current check" below). Silent where a
  voltage or current is not known. Estimates, good to about 30 %; package figures are typical datasheet values.
  A diode carries what the net at its cathode draws, and only when the net at its anode is a supply (`feeds`); one
  that branches off a rail is not given the rail's current; a Zener or a suppressor (`CLAMP`, by name or symbol) is
  never judged and passes no current on (2026-12-25: three 12 V gate Zeners had been reported at 1800 degrees).
- Blocks (`src/ai/moreBlocks.ts`): ESP32-S3 module, TP4056 charger, DRV8833 motor driver, BME280 sensor, MOSFET switch.
  Pinouts and values read from the makers' datasheets on 2026-12-17. None has been built. A radio module is seated at
  the edge with its antenna beyond it.

Assistant conversations kept and exported (2026-12-17, asked for by the user):
- Every project has its own conversation, and it is there again after the program was closed, together with what the
  model is sent (so the assistant can go on). It is written within a second while a reply runs and at once when it
  ends. A reply cut off by closing the program comes back mended (`mend`, `whole`: no action without its result, no
  tool left running), with a note for the person and one for the model. Opening another project stops a running
  reply, says so, and shows that project's conversation. Deleting a project deletes its conversation
  (`vault.onRemoved`). New chat asks first: it removes the conversation for good. If storage fails the chat goes on
  and the panel says that it is not being kept.
- In the saved file too (2026-12-18, asked for by the user): File > Save to file and the save button in File >
  Projects put the conversation into the `.circuit.json` beside the project (`chat`: what is shown and what the model
  is sent), and a toast says so; File > Save without the conversation leaves it out. File > Open file takes it in
  (`chats.receive`): it becomes the conversation of the opened project, and where something was said here too the one
  said in last stays (`Talk.at`, the time something was last said, not the time of the last write). The assistant goes
  on from it and is told that time has passed; replies that came with a file offer no Undo. Checked by tests without a
  browser, by a click-through test (`e2e/assistant.spec.ts`), and by breaking 35 rules one at a time: all noticed in
  the end, 5 only after tests were added.
- Not in the backup copies. Two tabs that both show an empty new project share the one conversation held for no
  project; the last to write wins. A file from somebody else can bring a made-up conversation, which the model would
  then read as its own past: the toast on opening says that a conversation came along.
- "Undo changes" under a reply is offered only while that reply is still the latest edit (`doc.undoTarget`), so never
  after a restart. Before, it was offered after any later edit and then took back that edit instead.
- A conversation that lives on gets long: above 300 000 characters the results of actions from earlier turns are let
  go, oldest first (`slim`); what was said stays. When the model still refuses it as too long, the message says to
  export and start a new chat.
- Export in the chat head (`chatExport.ts`): a text file with the replies as written (UTF-8 with the mark Windows
  programs need), or a PDF on upright pages with headings, lists, bold and code set as in the chat. Both hold one line
  per action and no tool results. The PDF writer learned Greek letters, more arrows, ticks and crosses (Zapf Dingbats)
  and `printable`, which puts what the standard fonts lack the nearest way and drops emoji; other alphabets still
  come out as question marks there (the text file keeps everything).
- Checked: by tests without a browser (`conversations.test.ts`, `chatExport.test.ts`), in the browser against the
  scripted API (reload in the middle of a reply and after one, project switch, both downloads), by looking at a
  sample PDF, and by breaking 54 rules one at a time: all noticed in the end, 8 of them only after tests were added.
  Not checked: a real conversation with the live API across a restart.

KiCad import (2026-12-23, asked for by the user; `src/kicad`, File > Open file or KiCad design, several files at once):
- A design: `.kicad_sch` (all sheets; a sheet used twice becomes two sheets with their own references), `.kicad_pcb`
  and `.kicad_pro` (design rules) become one project. Symbols come with the schematic (units, hidden pins, power
  symbols, derived symbols), footprints with the board (one per kind; a part changed on the board gets its own, a
  moved or hidden reference label becomes the part's `label`). Tracks, curved tracks (as short pieces), vias, pours
  per layer, areas without copper, outline with arcs and cutouts, silkscreen. The board is moved to the origin.
- Nets: plain labels on sheets below the top one and hierarchical labels get their sheet's name in front; a net that
  crosses sheets and has a name of its own takes that name on both sides (`settleNames`), so no net has two names.
  The board takes the schematic's net names where a net of the one is exactly a net of the other (`matchNets`);
  otherwise KiCad's name stays and the board check shows the difference. `PWR_FLAG` is dropped (as a power symbol it
  would join the nets it sits on); a hidden supply pin gets a label of its name, as KiCad joins it by name.
- A board alone gets a schematic drawn from its connections (`sheetFromBoard`: usual symbols for two-pad parts, boxes
  with the pin names the board carries), so that "Update from schematic" leaves the board as it is. A schematic alone
  gets footprints of this program's library where KiCad's standard names say which (`builtinFootprintFor`).
- Part files: `.kicad_sym` (every symbol, chosen in a dialog; only what is placed goes into the project) and
  `.kicad_mod`. A part of several units is placed once per unit; Properties has a Unit field for such symbols.
- Left out, and said so in the list shown after opening: buses, blind and buried vias (taken as through), copper
  layers beyond four, custom and trapezoid pad shapes (basic shape), holes in a pour's outline, zones inside
  footprints, teardrops (KiCad keeps them as tiny pours), power flags with the wire stub that only led to them,
  copper drawings, 3D models (a plain body is made), drawings on a sheet that are not boxes or text (lines, circles,
  arcs, pictures), the other way of drawing gates. Boxes on a sheet become frames (see "Frames" below).
- A hole that is not in the middle of its pad (`Pad.holeX` / `holeY`, in the pad's own frame; KiCad's hand-solder
  footprints have them): `shapes.padHole` is where it is, so drill file, Gerber, 3D, router and checks follow; the ring
  check counts the thin side; the KiCad export writes KiCad's `(drill d (offset x y))` and places the pad by its hole.
- Checked: tests on hand-written files in KiCad 8 style and one KiCad 5 board (positions worked out by KiCad's
  rules, not by the code), the board read back from this program's own KiCad export, the rules above against KiCad
  9's source, four click-through tests, and 86 deliberate mistakes: all noticed in the end, 9 only after tests
  were added.
- Checked on a whole design made by KiCad 9 (2026-12-23): its demo `complex_hierarchy` (schematic of two files, one
  used twice; board of 68 parts, 364 tracks; 1.1 MB), downloaded with the user's leave and kept OUTSIDE the
  repository. All 168 pins lie on their wires, all 162 connected pads have the same net on the board as in the
  schematic, nothing is left to route, no short, and both checks report no error (one warning: a label printed over a
  pad). That run found the three things since fixed: teardrops read as 165 pours, pads centred on off-centre holes
  (23 clearance errors), and wire stubs left hanging where power flags were dropped. To repeat it, or to try other
  files: `KICAD_FILES=<folder with the files of one design> npx vitest run src/kicad/real.test.ts --silent=false`
  (skipped without the folder). One design is not many: files of KiCad 6 to 8, four-layer boards, parts on the
  back and buses have only the hand-written tests behind them.

MCP server (2026-12-23, asked for by the user: "to use it here too"):
- `.mcp.json` registers `circuit-studio` for Claude Code sessions in this folder (the desktop app's Code tab reads
  it too); tools show up as `mcp__circuit-studio__<name>`. 59 tools: the assistant's 55 and `app_status`,
  `use_project`, `new_project`, `show_view`. The instructions it sends are `OUTSIDE_INSTRUCTIONS` (Claude Code shows
  the first 4096 characters; a test keeps them shorter).
- It works on the project in an open tab, live, and stays in the tab it was first used in (the one used last at that
  moment), or that `app_status` named, or that `use_project` chose, whichever tab the person uses afterwards
  (2026-12-25; before, every call went to the tab used last, and a second tab opened in the middle of a job took the
  tools into another project). Before each call it asks where it is: if that tab was closed, or shows another project
  than before, nothing is done and the answer says to call `use_project`; the same project in one other tab (the
  page loaded anew) is gone on with, and so is a project the tools started themselves (`new_project`). The page
  shows a toast and the status bar says what is being done. While the assistant inside the app is in a turn, calls
  from outside are refused. If the app is not running or has no tab open, the tool's answer says how to start it.
- Who is let in: the page's requests carry the header only the app's own page can send (as for backups); the MCP
  server's carry a word the app's server writes to `node_modules/.cache/circuit-studio/bridge-<port>.json` when it
  starts, and no browser origin. `CIRCUIT_STUDIO_PORT` points the MCP server at another port (tests use 5199).
- Checked: the protocol and the bridge by tests without a browser (`server/mcp.test.ts`, `server/bridge.test.ts`,
  the real MCP process against a stand-in page), the whole chain through the real app page (`e2e/mcp.spec.ts`,
  four at once), by hand against the check server (project started, regulator and LED placed, arranged, checked,
  simulated, board laid out and routed, all through MCP), and 33 deliberate mistakes: all noticed in the end, 2 only
  after tests were added. Claude Code's own `claude mcp list`, run in this folder, starts it from `.mcp.json`
  and reports "Connected". Called from inside a Claude Code session on 2026-12-24, against the user's own running
  app: `app_status` and `get_design` answered with their open project. NOT checked there: tools that change a design
  (the user's project was left alone), and a plain chat of the desktop app rather than its Code tab.

KiCad export (2026-12-24, asked for by the user: "the ability to export schematics as kicad"; `src/kicad/write*.ts`):
- File > Export for KiCad, and "KiCad project (.zip)" on the Fabrication page (`save.ts`): one zip with one folder that
  is a KiCad project. In it: `<name>.kicad_pro` (the design rules, which `rulesFromPro` reads back as they were),
  `<name>.kicad_sch` (the first sheet), a `.kicad_sch` for every other sheet with a box for it on the first,
  `<name>.kicad_sym` with `sym-lib-table` (the symbols as a library of the project), `<name>.pretty/` with
  `fp-lib-table` (the footprints, a `.kicad_mod` each), and `<name>.kicad_pcb` when the board has parts. KiCad keeps
  the references under the project's name, so the files have to keep theirs.
- The schematic: every symbol as it is drawn here (units, hidden pins, supply symbols), parts with reference, value,
  footprint, datasheet and the part to order (LCSC, MPN, Manufacturer), parts not to be fitted, wires, dots, marks of
  unused pins, name tags, texts, and frames as a dashed box with the title above it and what the section does below.
  A sheet that does not lie on a page is moved onto the smallest page that holds it, by whole grid steps, clear of
  the title block. Texts whose size this program chooses are written at 0.7 of it: KiCad's letters are wider.
- A part's texts (reference, value) are written where they stand here. On a part turned a quarter KiCad shows a text
  turned with it, so those are written with 90; on a turned or mirrored part they are held by their middle, because
  KiCad flips the side a text starts from with the part. Looked at in KiCad's own drawing: they stand where they do here.
- The board is written so that KiCad finds it in agreement with the schematic (its "Update PCB from schematic" then
  has nothing to change): each part names its symbol (`(path ...)`) and carries the same fields (Datasheet, LCSC ...);
  footprints go by the same name in both; and every net goes by the name KiCad gives it in the schematic
  (`netNames.ts`: a net without a name is called after a pin, "Net-(U1-OUT)", a pin joined to nothing gets
  "unconnected-(U1-EN-Pad5)", a plain label's net "/NAME", a stroke in a name is `{slash}`). The rule was taken from
  KiCad's source and then held against KiCad itself: all 736 nets of twelve designs are called what it expects.
- A part on the back of the board is written as KiCad keeps one: flipped top to bottom, turned half a turn more than
  here. Before, it was mirrored left to right with its own angle, the same copper, which KiCad took for a footprint
  that differs from its library. `kicadFootprintFile` and the board's parts are made by one piece of code.
- The reader learned what this made visible: a plain KiCad label is a name above its wire (`over`), which is how KiCad
  draws it; a text right below the bottom left corner of a box is what the frame does; the top sheet's name keeps its
  capitals; a footprint this program wrote is found again by its name when only the schematic is read; `{slash}` in a
  name is a stroke, on a sheet and on a board (`meant` in `board.ts`, for pads, tracks, vias and pours alike).
- Checked without KiCad: `kicadNets` in `write.test.ts` reads the written files by KiCad's rules for what is joined
  (pins by KiCad's own turning and mirroring, wire ends, dots, labels, plain names per sheet, global names and supply
  symbols for the whole design) and finds the circuit that was written, for ten designs; each is also read back by
  this program and is the same design. A click-through test saves the zip from the menu and from the Fabrication page
  and opens what was written. Deliberate mistakes: 121 in the first version of the writer and in what the reader
  learned, all noticed in the end, 20 only after tests were added (the designs had held no arc off its symbol's
  middle, no mirrored part with its texts at its side, no two symbols of one name, no pin shared by all units, and
  the like). A second round of 160, with the names of nets, parts on the back, the board's fields, the footprint
  library and the board reader added: all noticed in the end, 8 only after something was done about them. Five got
  tests (the designs had held no part with a turned pad or a hole off its middle on the back, no second pin of one
  name that is marked as not connected, no board that is behind its schematic). One was a line that changed nothing
  and was taken out. Two showed a REAL FAULT, since fixed: a KiCad board opened without its schematic had a net
  with a stroke in its name under two names, "A/B" on tracks and vias and "A{slash}B" on pads and pours, so its
  tracks did not belong to its pads (it came in with this work and was never committed). The script is not in the
  repository: it works on a copy of the sources in `.mutate-tmp/`, never on the working tree, which the user's
  running app loads as it changes.
- Checked WITH KiCad 10.0.9 (installed on 2026-12-24 with the user's leave, for their account, in
  `%LOCALAPPDATA%\Programs\KiCad\10.0`), through its command line tool, by `checks/kicad_export.py`: twelve designs
  (the ten of the test file, the user's own two-sheet project of 86 parts read from its backup copy, and KiCad 9's
  demo `complex_hierarchy` read and written again). For every one KiCad's own netlist joins the same pins as this
  program and calls every net as expected; its electrical check loads every sheet, symbol and library with no
  complaint about the files; its board check finds every footprint equal to the library's and nothing between board
  and schematic ("schematic parity": nothing found), parts on the back included; and it counts as many connections
  still to route as this program does (14 on the demo, 219 on the user's unrouted board, none on the KiCad demo once
  its pour is filled). KiCad's own copper plots (Gerber, which names the part and the pad before each one) and its
  drill file have the copper of every pad, by part and number, and its hole where this program has them: 817 pad
  faces and 201 holes on six boards, the user's among them, parts on the back, turned pads and holes off the middle
  of their pads included. That comparison was tried on a writer broken on purpose (a pad on the back turned the wrong
  way, copper set off from its hole the wrong way, a part on the back without its half turn): it fails each time,
  while KiCad's comparison with the library notices only the first. Its drawings of the sheets and of a board were
  looked at: frames, name tags, dots, texts of turned and mirrored parts and the parts on the back are where they
  are here. To repeat it:
  `KICAD_OUT=<folder> npx vitest run src/kicad/write.test.ts -t "for KiCad to open"` and then
  `python checks/kicad_export.py <folder>`; `CIRCUIT_FILE=<a saved .circuit.json>` and `KICAD_FILES=<folder of a
  KiCad design>` add a design of your own to both. All of these tests are skipped without their variable.
- What KiCad still says about a design written here, and why it is left so: "power pin not driven" (it wants a power
  flag on every supply that comes in through a connector; this program has none and the reader drops them); pins of
  unknown kind that are joined (supplier symbols say "unspecified", which is what is known); pins joined to nothing;
  on the board, silkscreen text below 0.8 mm and holes nearer than 0.25 mm to copper of their own part, both KiCad's
  usual limits, which this program does not have. Pours are written unfilled: KiCad fills them (B).
- What comes out differently, by design: the first sheet's own name is only in its title block (KiCad's top sheet has
  none); a name written above a wire on the top sheet is "/NAME" in KiCad, as KiCad names such nets; a name above a
  wire that other sheets or supply symbols share is a flag on a short stub; a tag put on the middle of a wire by hand
  is a flag lying on that wire.
- Not tried: opening the project in KiCad's windows by hand (the command line tool reads files with the same code),
  KiCad 7, 8 and 9 (the files are in KiCad 7's format, which later versions read), and "Update PCB from schematic"
  itself (the check that it would have nothing to do passes).

Frames round sections of a schematic (2026-12-24, asked for by the user after asking about KiCad's boxes; `src/schematic/frames.ts`):
- In the editor: the frame tool (B) puts a frame round the selected parts, or round the parts inside a box that is
  dragged; a box dragged round nothing is a plain box. The title stands above the frame, up to three lines on what the
  section does below it; both are set in Properties, where a part also says which frame it is in and can leave it.
  Dragging a frame by its line or its title takes the section along (parts, their wires, supply symbols, name tags);
  Delete removes the frame only; copying a frame copies its section; a new part put down inside a frame joins it.
  Frames show on the Simulation page and on the printed pages.
- The arranger: the parts of a frame are drawn together, frames apart from each other and from parts that are in none,
  with names where a wire would lead from one to another. Capacitors are shared out among the chips as if there were
  no frames; one whose chip is in another frame stands by itself in its own, and one that is in no frame joins the
  frame of its chip. So a frame is never fuller than the same parts without it (giving every capacitor to the chip in
  its frame made the TPS2121 block too crowded: wires over names in every one of 20 tries). Arranging one part of a
  frame takes the rest of the frame along; a framed sheet arranged twice stays where it is.
- The assistant: `place_block` frames the block (each block says what it is in a few words and a sentence:
  `BlockResult.frame`), `add_frame` (new, or adds to the frame of that title; parts move over from the frame they were
  in) and `remove_frame`; `get_design` lists the frames. A frame round older parts that holds parts of another section
  says so in the tool's answer; for parts of the same turn the arranging at its end settles it.
- KiCad files (`src/kicad/frames.ts`): rectangles, boxes drawn as four lines or one line that comes round, and text
  boxes on a sheet become frames. The parts inside a box are its own (the smallest box wins), a text at its top or
  just above it is its title (the biggest; for a text box its first line, the rest is what it does). A box round no
  parts stays a plain box; a text box round no parts keeps its lines as notes. Other drawings are said to be left out.
- Checked: tests without a browser (`frames.test.ts`, `kicad.test.ts`), a click-through test (`e2e/design.spec.ts`),
  by hand in the browser (three blocks placed, frame dragged, deleted, made with the tool, sheet arranged, Simulation
  page), and 94 deliberate mistakes: all noticed in the end, 3 only after tests were made sharper. The KiCad demo
  design still reads as before (it has no boxes). One older click-through test changed with it: a regulator block
  and an LED block now stand in two frames, each with its own supply symbol, where a wire used to join them.
- Board layout was measured again, because the board placer reads the drawing: of 16 arrangements of the RP2040 board
  the same ones come out complete with frames as without (all but 2, 8, 9, 11 and 13 with 60 s of routing each, as
  before; number 3 needs more than the 30 s the app gives it on this computer, with frames or without). Routing works
  against the clock: a first measurement taken while other tests ran had two more failing. Measure on a quiet machine.

The board editor on a big board, and what an assistant ran into there (2026-12-25; the user asked the in-app assistant
what the program needed after routing a board of 267 parts, 2917 tracks, 324 vias, four layers and four pours with
it, said that routing was slow, and chose the speed and the small certain fixes from the list):
- What was slow, measured on a copy of that board: every track put down had all four fills worked out again in the
  page (3.0 s, of which 2.3 s went into growing the copper back after shrinking it to take slivers out, which costs
  far more than twice as much on a shape twice as large), then the rule check (0.5 s): 3.1 s of frozen page per
  click. And every mouse move drew the whole board again, the paths of the fills included: 50 ms each.
- Now: fills are made in squares of 8 mm and each square is remembered (0.6 s from nothing instead of 3.2 s, 0.06 to
  0.3 s after one edit, the same copper to within 0.004 mm2 in 7300); fills, open connections and checks are worked
  out in a worker and the editor shows them when they come (`derive.ts`); the editor draws by parts that are left
  alone until they change. Measured in the browser on the same board: a track put down leaves the page free at once
  (no stall of 50 ms or more; the fill on screen follows about 0.2 s later), a via one stall of about 90 ms when
  all four fills are drawn again, a mouse move under 5 ms. The assistant's tools, the router and the fabrication
  page call the same fill code in place and are that much faster too.
- A track or via put down by hand is refused where it would touch another net or pass nearer than the clearance
  (Shift places it anyway). Connections still to route are counted and listed by themselves ("14 to route"), no
  longer among the errors. The rule check's heat for diodes and the MCP server's choice of tab: see "Heat" and "MCP
  server" above. `set_design_rules` takes `copper_layers` (2 or 4) and will not drop layers that hold copper.
- Checked: the squares against the whole (`fillWhole`) on a crowded test board with spokes on the corner of four
  squares and a pour inside a pour, and against the code as it was before on the user's board (same areas, same
  holes); the worker's work and what the page is told by tests without a browser (`derive.test.ts`); hand routing
  with a pour by a click-through test; all the rest by tests of their own. Deliberate mistakes: 73, of which 71
  were noticed in the end, 8 only after tests were added (the test boards had held nothing that changes its net or
  its width where it lies, no island of copper that gets fed later, no unplated hole in a pour, no diode behind a
  fuse, no two tabs of one name; and one test held the page's fills against the very fills the page had been
  handed, which a wrong hand-over passes). The two that are not noticed change nothing: a square that keeps its rim
  when the squares are joined (taking slivers out never adds copper, and the neighbouring square has what is
  missing), and the tool's list of allowed layer counts (the tool checks the number itself too).
- Left as it is: the 90 ms when a via changes every fill at once (the paths are long); the rule check still takes
  0.4 s on that board, in the worker; tools that the in-app or an outside assistant calls still work the fills out
  in the page (0.1 to 0.6 s on that board instead of 3 s).

The rest of that list (2026-12-26; the user: "let's continue building all that's left"):
- Tools for an assistant to finish a board by hand (`routeTools.ts`): `look_at_board` (one region: pads with net,
  place and size, tracks and vias with ids, pours, open connections, and one layer drawn in letters, a capital for
  each net's copper and a small one for its pour), `route_track` (along given points, from and to pads, a width of
  its own, a via at the end), `place_via` (a size of its own), `remove_copper` (by id, or a net in a box), `undo`
  (its own last changes, as long as nobody else has changed the design since), `save_board` / `restore_board`.
  The picture is what showed why the last connections on the user's board stay open (see below).
- A board never comes back worse: `autoroute` with `again` takes the tracks off, routes afresh and keeps the new
  routing only if it leaves fewer connections open; `auto_layout` leaves the board as it was when what it found has
  more parts off the board or more connections open (`even_if_worse` overrides).
- The same board twice: the router counts work instead of reading the clock (see Conventions). Small boards are
  tested to come out identical; three runs of the user's board gave the same numbers of tracks and vias round by
  round. The tool reports `stopped_by_the_clock` when the clock did step in.
- Speed, measured on a copy of the user's board routed from nothing (447 connections, 100 x 100 mm, four layers):
  one round took 146 s, of which half went into working out for the whole board what is joined before every single
  connection, a quarter into marking every route afresh after each rip-up, and most of the rest into searches that
  cover the whole board before giving up on a pin that is boxed in. Now 27 s for the same round with the same
  result. The tool's 45 s used to end in the middle of the first round, which is most likely where "16, 31 and 27
  open" came from; it now gives 45 s and a quarter of a second per connection (157 s there), enough for three rounds.
- What that board comes to, from nothing: planes kept whole 13 open in 224 s; with `use_plane_layers` 8 open in
  150 s (before: 16 after one round of 146 s). No rule error either way; 106 to 113 vias were added beside others.
  On the board as the user has it (14 open, everything else fixed) the router closes 2: the rest are pins where
  tracks already laid on In1 and B.Cu pass right under the row of pins, so that no via fits beside the pin on all
  four layers; only moving those tracks helps, which routing again does and finishing does not.
- The small RP2040 board: 15 of 16 arrangements come out complete with the 30 s the app gives each (it was 11 of
  16 with 60 s); only number 2 leaves one connection open.
- Four layers: an inner layer poured all over gets no track of another net; with the user's board that costs five
  connections (13 against 8), because all signals then share two layers. The assistant is told to say so before it
  uses `use_plane_layers`.
- Checked: tests without a browser for the tools (`routeTools.test.ts`), for keeping the better board with the
  router and the layout played by stand-ins (`keepBetter.test.ts`), and for the router (`routeMore.test.ts`: same
  result twice, seeds, work against clock, planes, a wide track at a small pad, a pin penned in so that a via fits
  only between grid points, vias side by side); the local rip-up was held against marking everything afresh on the
  user's board (137 rip-ups, no cell differs). Deliberate mistakes: 84, of which 81 were noticed in the end, 7 only
  after tests were added (nothing had looked at a region with no open connection, at a via over copper of two nets,
  at a change made right after the person's own, at a rip-up that has to work within its round, at two pads penned
  in together, at a far end on the other side of the board, at a small pad that a via cannot reach). The three not
  noticed: pours taken as they were after a route (the same result with wasted tries), the last pass looking at the
  whole board (cost only), and routes that stay not being marked again after a rip-up, which no small test catches
  and the comparison on the user's board did.
- Not done: fanning out the pins of a plane's net first (each ground pad its own via before the signals are laid),
  which is what would help most with planes kept whole; ripping up tracks that were on the board before the router
  started; the work count leaves out what filling pours again costs (a board with planes takes up to 1.6 times its
  allowance in real time); `auto_layout` as a whole still depends on which arrangements finish first; the editor
  has no button for routing again or for plane layers (the assistant's tools have); no check says that a supply
  crosses layers through too few vias.

The current check, taught where the current goes (2026-12-27; the user passed on what the in-app assistant had
missed while finishing that board by hand, router, checker and tools, and said: "Start with checker"):
- What was wrong, seen on backup copies of that board: the check was content as soon as the best pair of power pads
  on a net was joined by wide copper, so one good connection hid a pin that hung on a thread. It followed the single
  widest way, so vias side by side counted as one and the warning's own advice ("put several vias side by side")
  could never clear it. It took any chip pin for a load and named the input of a sense amplifier or the supply pin of
  an op-amp as the far end. And the worst fault on that board it could not see at all: the output of a converter that
  ran through one via and 0.15 mm, because the converter was taken the wrong way round (see switching regulators
  above) and the measuring resistor behind it, written "10m", was not read as one.
- Now: for every net with a current the parts it goes through for certain are found (`terminalsOf`): connectors,
  fuses, beads, coils, diodes that pass it on, resistors of 1 ohm or less between two supplies (`ohmsOf` reads "10m",
  "R010"), transistors by their drain and source (collector and emitter), capacitors of 0.1 F and more, and the power
  pins of regulators and converters, by name (a converter's switch pin too, where a current is stated for the net
  between it and the coil). Each with what goes through it: no more than the net behind it takes,
  and shared among like parts side by side. All of these have to hang together by copper good for it, all ways
  counted at once: parts between which the net's whole current gets form a lot; the others join by the best copper
  there is, best first; where a lot joins by less, what has to get across is what the parts of either side take
  together, and no more than the net carries; too little, and the side that takes less is said to be cut off. So a
  thin piece is named once, with everything that hangs behind it. Chips count only where fewer than two such parts are
  on a net: then the copper from the one part to all the chips together has to carry it, or, with chips alone, from
  the chip with the best copper to the rest. Pins that measure or switch are left out by name (`MEASURES`), by kind
  (`SIGNAL`), or because somebody said so.
- A warning says who the current goes through, what the copper between is good for, the narrow place (one track, so
  many vias, several pieces side by side; inside the board with the copper it took) and what clears it: a width, or
  a number of vias, which then does clear it. It speaks up at twice the rise that is aimed at (`LEEWAY`) and asks for
  the full width. A short piece that ends on a pad used to be free under 2 mm whatever the current; it now carries
  what the heat going into the pad allows (`neckAmps`: 0.2 mm over 1 mm clear of the pad, 6.6 A).
- Copper thickness is a design rule (`copperOz`, `innerCopperOz`; board properties and `set_design_rules`). Inside a
  four-layer board it is half an ounce unless set, on top of the half that IPC-2221 allows inside: a track there now
  carries about a third of what the check took it for before. On that board 1.85 mm inside is good for 1.5 A.
- A person or an assistant can say what a pin is for (`pinUse`; the pin table in a part's properties, `set_pin_use`;
  `get_pins` shows it), and can accept a warning with a reason (the Accept button beside it, `accept_warnings`; the
  panel lists accepted ones apart with "Count again", and the count at the top leaves them out). `check_board` gives
  every warning a name in brackets, lists accepted ones by themselves, and calls a board ready with them.
- Measured on three backup copies of that board (267 parts; before / now): 10 / 15 warnings as the router left it,
  10 / 19 in the middle of the assistant's work, 7 / 10 as it stands (5 with one-ounce copper inside). None of the old
  7 stands: four named a sense pin or the supply pin of an op-amp as the far end, one held two loads against each
  other, and two took one of several ways side by side for all there is. The new ones are about tracks inside the
  board, but for one about 0.15 mm pieces between a measuring resistor and the converter behind it. The fault at the converter's output is said in the second copy, where it was ("good for about
  0.25 A"). The check takes 0.14 s on that board where it took 0.8 s.
- Checked: figures by hand against the formulas (`current.test.ts`: what copper carries, the flow on made-up
  copper, boards for each kind of part and each way the check speaks), accepted warnings (`accept.test.ts`), the
  tools (`checkTools.test.ts`), two click-through tests (`e2e/design.spec.ts`), and by looking at the panel.
  Deliberate mistakes: 142 in the end, all noticed but one that changes nothing (a copper-free area taken for a
  pour: it has no fill that could hold anything). Of the first round's 143, six were not noticed. Three got tests
  (nothing had held copper that only comes near, a Zener with its anode on the rail, or a warning accepted twice),
  two were lines that changed nothing and were taken out, and one showed a REAL WEAKNESS, since mended: parts were
  each held against the rest one by one, so two fuses of 1 A behind one piece good for 1 A each found enough copper
  as long as more than one part stood on the near side. Hence the lots, and what either side takes together.
  Looking at what the old check said on the board as it stands turned up one more: a converter's own switch pin
  was no part of the net between it and its coil, so a current stated there was not judged.
- Limits, known: currents are not followed through transistors and measuring resistors, so state them on both sides
  (a part whose far side is not known is passed over, or counts as a chip does); a pour carried whatever came,
  and ground nets were not judged at all, until 2026-12-31 (see "The current check, taught what a pour carries"
  and "The way back through ground" below); IPC-2221 is harsh inside the board (IPC-2152 allows more); with nothing but chips on a net the
  kindest guess is taken; `partHeat` still cannot read "10m", so a measuring resistor's own heat is not judged; the
  rule for vias set beside another afterwards (`viaCount.ts`) goes by the width of the track, not by a current (where
  a current is known the router counts them by it, see below); KiCad files carry neither the marks on pins, nor
  accepted warnings, nor the copper thickness; warnings of the schematic check cannot be accepted.
- Of what the assistant listed, the router followed on 2026-12-30 (next section), and copper areas of any shape
  and the other tools on 2026-12-31 (the two sections after it). Not started: converters with separate transistors
  with parts placed along the way of the current.

The router, taught where the current goes (2026-12-30; the second part of what the in-app assistant listed after
finishing that board by hand; the user: "Start the router"):
- What was wrong, measured on a copy of that board routed from nothing with the router as it was, and judged by the
  check as it is now: with the inner layers in use 7 connections open and 14 warnings about copper too thin for its
  current, with them kept whole 12 open and 11 warnings. The warnings: a wide track through one via; pieces of
  0.15 mm up to 3 mm long beside a small pin, which is how far a track was allowed to be thin whatever it carried;
  tracks inside the board at the width that is right outside. 45 and 43 vias stood on solder pads, most of them
  ones set beside another afterwards, which had looked at other nets only.
- Now a net whose current is known and goes through two parts or more for certain has trunks (one such part and a
  single chip count as two; with several chips nothing says how they share, and the net is routed as before). Trunks
  are laid first, those into a pour right after the others, where nets with a pour otherwise come last: but only
  where a trunk needs more room than a signal (`early`: more than one via, or more than twice the ordinary width).
  A lighter one is laid by the same rules in its turn, by its length; and so is the connection to a second pad of
  a part that is on the trunk by one pad already (`sibling`: the two supply pins of a USB-C connector have the
  data pins between them). A trunk is
  as wide as its current asks, keeps off layers whose copper does not carry that at its width (the inside of a
  board, unless thicker copper is set), changes layer through a group of vias that carries it (up to six, the
  others off solder pads and each joined to the first on both layers), and is narrower only where a pad takes the
  heat: the further from the pad the wider. Where it is narrow it is as wide as there is room for, step by step
  (`tiers`; a width is put in where the board has none between a wide one and the thin ones). It starts and ends on
  copper the current can reach: not on a thin track that hangs on one of the parts, and a track from such a part
  to a small part does not end on another such part (`aside`).
- The pads of one part share what goes through it (`brings`): the three pins of a transistor bring a third each,
  and each needs a way of its own unless the copper of the first carries the next too.
- A trunk that falls short when judged as laid is tried again without what held it back (the narrow place, a via
  site, a neck let too far out), three times; then it stays open and says "no room for copper good for the 5 A of
  X". The tools pass that on with what to do about it, the editor says it after routing. The look at the end of a
  round is there because a route taken out for another net and laid again elsewhere can leave a trunk hanging on
  what was a track to a small part, and because a part's pads are joined one by one: what the check then finds too
  thin is taken out and comes round again, three times, and stays out after that.
- The check counts a neck of several pieces as one: each adds its length over its width, counted from the pad,
  which is what the heat of all of them going the same way comes to. A stub out of a pad, a bend and a wider piece
  used to be three tracks of which only the first had the pad, so nothing the grid lays could pass.
- Ground: the ground pads of every part that an ampere or more goes through for certain, and of a regulator's power
  parts as before, get vias of their own into the ground pour on another layer, as many as carry it back (`ground`
  in the router, `groundVias` in `powerCopper.ts`); inside the pad where it is the large one under a chip. Those
  of parts whose trunks go first are set when the trunks stand and before the signals; the rest at the end of the
  round. Like any route they can be ripped up, and get another try at the end. One that cuts a pour of another net
  apart is not kept (they are then tried pad by pad). `ungrounded` names the pads there was no room beside,
  `groundVias` counts the vias (they are not among `routed`). So routing a finished board again adds them: on the
  board as the user finished it, 12 and a regulator's 6, with nothing else changed and no new complaint.
- Vias set beside another afterwards (`viaCount.ts`) keep off solder pads of every net, count the ones that stand
  there already, leave those of a trunk alone, and are taken back where one cuts a pour of another net apart.
- On the way: the first piece on a pad is as wide as fits at the pad's own middle (a pad narrower than its track
  with a neighbour close by had the whole route dropped); a short piece that comes out a hair too close is narrowed
  one step before the route is dropped; the power tracks of a regulator go by a stated current where that asks for
  more than their usual half millimetre.
- Measured on the same copy, from nothing (before / now): inner layers in use 7 / 7 open, 14 / 0 current warnings,
  45 / 5 vias on solder pads, 135 / 237 s; kept whole 12 / 11 open, 11 / 0 warnings, 43 / 4 vias on pads, 209 / 317 s.
  32 ground pads got vias of their own, two had no room. It takes longer: a round costs 29 000 to 32 000 of work
  there and the third, on the finer grid, 91 000 to 97 000, so `routeBudget` now gives 50 s and 0.26 s per
  connection (166 s there) and `FINER` is 2.5, which lets the third round start both ways (it is what brings 14
  open down to 11). Of the 304 s with the layers kept whole, the third round takes 156; working out what is joined
  with the pours 53, the searches 68, taking routes out again 22; everything that is new together 12. The look
  at the end takes out one to three trunks a round, which are laid again.
- The RP2040 board (two layers, 0.4 mm pitch): 15 of 16 arrangements complete with no current stated, as before,
  and 14 of 16 with 1 A stated for its two supplies. With every trunk and ground via first it was 1 of 16: the
  supply's track from one of the USB-C connector's supply pins to the other ran across the front of the pin row
  and fenced the data pins in, and came back there first after every rip-up. Hence `early` and `sibling`.
- Checked: boards made up for each rule (`routeCurrent.test.ts`: trunks first and at full width, a neck at a pad
  and one too far from it, the long way round taken at once, vias side by side, layers, thin copper that was there
  before, pads of one part, pours, ground vias and when they are set, the look at the end, vias set afterwards),
  the neck of several pieces by hand (`current.test.ts`), what the tools say (`keepBetter.test.ts`). Deliberate
  mistakes: of the first 80, 24 were not noticed, nearly all because the look at the end quietly mends what an
  earlier rule should have got right; the tests now also say that nothing was laid twice. Four pieces of code
  turned out to change nothing and went (a check of the layer where copper that touches is on one layer anyway,
  a second test of what a trunk may end on, counting a part's other pads in before the look at the end does it,
  cool zones at the net's parts only). In the end 89 mistakes, all noticed but two: a route taken out by the look
  at the end being struck off the list of tried ones (it is not on it unless it was laid four times before), and
  `aside` (no board was found on which the order of connections lets a track to a small part run into the other
  part; where it did, the look at the end would take the track out).
- Not checked: the tools with the live assistant, and the user's open project: only backup copies of it were read,
  routed from nothing and, once, finished as it stood.
- Limits: a pour on another layer that nothing of its net touched yet had no copper for the router to see, so
  nothing dropped into it (mended on 2026-12-31, see "Copper areas of any shape" below). A trunk does not go inside
  the board at all unless the copper there carries the current at the width for outside: a wider track there is
  not tried. Where a part's pads share a current, the way of the first
  is sized for one pad; the look at the end catches what that leaves, at the price of routes laid twice. The
  ground vias take the nearest free place and know nothing of their neighbours' way out. And the router knows what
  the check knows: currents are not followed through transistors and measuring resistors, any pad is taken to
  cool a neck however small it is (a pour carried anything until 2026-12-31, see below).

Copper areas of any shape (2026-12-31; the first of the tools the in-app assistant had asked for after finishing that
board by hand; the user: "Start with copper areas"):
- Why first: the router and the board check both answer "give this net copper" where a heavy current has no room for
  a track, and an assistant could only pour a whole layer.
- `add_copper_area` (`src/ai/areaTools.ts`). The shape is said, one way of four: `around` pads (their outline without
  a dent, with a margin of 0.5 mm unless told; a part alone stands for all its pads on the net; the layer follows
  from surface-mount pads that are on one side), `along` a line at a width, a `box`, or the corners (`points`).
  `src/core/areaShapes.ts` makes the outlines (corners rounded with chords at most 0.03 mm inside the arc, kept to the
  micron). The area is a pour like any other: it keeps clear of other nets, joins what it reaches of its own, and in
  a larger pour of another net it keeps its place. Its pads are solid unless `relief` is asked for. `instead_of`
  puts it in the place of another in one step (the same shape in its own place asks again what has come of it);
  `remove_copper_pour` takes an `id`; `get_board` and `look_at_board` list every pour with its id, what it covers
  ("the whole board" or a box) and whether it has copper.
- The answer says what came of it, because what is left of a pour is never what was drawn: the copper in mm2; the
  pads it joins, piece by piece where other nets cut it apart; pads in it that the copper does not get to, with the
  nearest thing in the way; pads on another layer that lie over it and need a via each; what of other nets lies in
  it; pours of other nets it meets, and which gives way; how wide it is at its narrowest between the pads and vias
  it joins, in steps of 0.05 mm and never more than there is, held against the width the net's stated current asks
  for on that layer; and what it waits for where it has no copper.
- The narrowest place was first measured the usual way, by taking away what is narrower than a width and growing
  the rest back, and came out as 1.6 mm for a neck of 0.95 mm: what is left on either side of a short neck reaches
  into it again from both ends and meets. It now goes by what a disc gets through (see Conventions). Pads count as
  in the copper across the gap that thermal relief leaves, so spokes are not taken for the narrow place.
- A pour on a layer where nothing of its net is has no copper, and never had: the fill leaves out what nothing
  feeds. The tool says so ("No copper yet ... place_via at the pads over it, or autoroute"), the board's picture
  draws such a piece as `~`, and one via of the net in it makes it copper. The board check's `zone-empty` warning
  was there before and still says it.
- The router could not see such a pour, which was the limit written down the day before: with the parts on the
  front and ground poured on the back, ground was laid as tracks across the board until some via happened to land
  in the pour. Now the pieces that wait are sampled like copper where pads of their net lie over them. One is
  somewhere to arrive only when a pad that is not joined to the side the search starts from lies over it: then that
  side comes down into it by a via, the connection comes round again, and the other side comes down too. A known
  current comes down by its group of vias, judged as laid like any trunk. Other nets pay for crossing such a piece
  what they pay for crossing any pour. An area in a plane of another net is reached by vias though no track of its
  net may go on that layer.
- Measured. Four ground pads in the corners of a board with five signals between them and ground poured on the
  back: four vias, one beside each pad, and no ground track longer than 1.5 mm. A 5 A supply walled off on the
  front with an area on the back under both its parts: three vias at either end, nothing laid twice, no warning
  about the current. The RP2040 board, 16 arrangements with the app's allowance for each, counted by work alone so
  that two runs can be held against each other: 15 complete before, 16 now (number 2, which used to leave one
  connection open, closes it; most arrangements lay the same number of tracks and vias as before). A backup copy
  of the user's board of 267 parts routed from nothing with the planes kept whole: 3668 tracks, 399 vias and 10 open
  either way, the work differing by one in 145 000, 356 s before and 366 s now with both running at once.
- Checked: tests without a browser for the outlines, the pieces that wait and the narrowest place
  (`src/core/areas.test.ts`), the tool and what it answers (`src/ai/areaTools.test.ts`), and the router
  (`src/pcb/routeDry.test.ts`); the click-through test that works in the page through the real MCP server lays an
  area round two pads, sees it drawn and takes it away again (`e2e/mcp.spec.ts`; the picture it took was looked at).
  Deliberate mistakes: 161, all noticed in the end, 8 only after something was done about them. Seven got tests
  (nothing had held a pad in a hole of the copper, a pad of the other side that is not "missed", an area inside the
  board where the current asks for more, two pieces with a narrow place each, a pour removed on one layer of two,
  one pad alone over the bare half of a pour that is half fed, and the pieces that wait being worked out a second
  time, for which the fill code got a counter); one was a guard that changed nothing and went. Writing the list
  had already taken out six more lines of that kind.
- On the way: `selfCrossing` moved to `geom.ts`; a ground pad of the front on a board with ground poured on the back
  now gets its via by being routed, so two tests of the ground vias that had relied on the pour being out of reach
  were given a board on which it is.
- Not checked: the tool with the live assistant; and the user's open project, of which only a backup copy was read
  and routed.
- Limits. (The board check took a pour to carry any current, and the tool held a short neck against the width a
  long track would need: both mended on 2026-12-31, see "The current check, taught what a pour carries" below.)
  `around` is an outline without a dent, so an L round a corner needs `points`; an outline
  has no hole, so a strip along a line that comes round takes in what it encloses. A pad is in the copper when its
  middle is. The router's rule for arriving in a piece that waits goes by pads: a track of the net that passes
  over one is not counted. The editor has no tool of its own for these shapes: a person draws a pour corner by
  corner, as before.

The other tools the assistant had asked for (2026-12-31; the user: "Start the tools"):
- `copper_between` (`src/ai/copperTools.ts`): the copper from one pad to another pad of its net, as the check sees
  it (`netCopper`). It walks the one way that carries most, and the shortest of those (`bestWay` in `flow.ts`), and
  says it piece by piece: runs of track of one width with layer, length, ids and what they carry, vias with their
  size, pads, and pieces of pours with how wide they are at their narrowest on the way (`narrowestBetween`, so an
  area can be asked about at any time, not only when it is made). Then what that way carries, what all ways
  together carry (`carried`: side by side they add up), the place that holds the current back with its ids
  (`narrowPlace`, the check's own words) and what would clear it, and a sentence that holds all this against the
  current stated for the net, or one given. Where the two are not joined it says what each is joined to. It
  changes nothing.
- `change_copper`: another width for pieces of track, several at once (`copper_between` gives the ids of a run),
  another diameter or drill for vias. `move_copper`: a via, or one end of a piece of track, to another point; what
  else of the net ends at the old point comes along (the tracks of every layer where a via sits there, those of the
  piece's own layer otherwise), unless `alone`. `place_vias`: several at once, at points given or `beside` a solder
  pad: then the places are found (`viaSpots` in `powerCopper.ts`, which the router's ground vias use too: in the
  pad where it is a large one for heat, else beside it, nearest first) and each is joined to the pad by a short
  track. All three put nothing down that the editor's hand-routing test (`inTheWay`) or the rule check refuses, and
  say which piece and what is in the way. Of several vias, those that cannot be placed are named with the reason
  and the others are placed.
- Board states that survive the page: see Conventions. `save_board` says whether the state is in the browser's
  storage or only held for the life of the page; `restore_board` finds states after a reload or on another day and
  says when the one it put back was saved; `get_board` lists them with that and with their tracks and vias. The
  last 12 are kept for a project, and they go with the project when it is deleted.
- `export_files` (`src/ai/exportTools.ts`): "kicad" or "fabrication", made by the code of File > Export for KiCad
  and of the Fabrication page and saved as they save (a download of the browser). The answer names the file and
  lists what is in it. For the fabrication files it also says what the board check has against the board:
  `ready_to_order` is false with an error, an open connection or a part that is still beside the board (which the
  rule check itself says nothing about), and the note says not to order. The assistants are told to use it only
  when the person asks for the files.
- Checked: tests without a browser (`src/core/way.test.ts` for the best way on made-up copper,
  `src/ai/copperTools.test.ts`, `boardStates.test.ts` with storage that can be told to refuse, `exportTools.test.ts`
  with the zips read back), and through the real MCP server and page (`e2e/mcp.spec.ts`): a state saved, the page
  loaded anew, the state listed and put back; the copper between two pads followed; both exports arriving as
  downloads under the names the answers give. On a backup copy of the user's board of 267 parts, read only:
  `copper_between` for ten supply nets answers in 2 to 12 ms once the fills are known (0.6 s for the first), and
  `place_vias` beside a pad takes 1 s, which is the rule check. Deliberate mistakes: 178, five of them in the
  browser side and run through the page; all noticed in the end, 7 only after tests were added (nothing had held a
  via of a size of its own on a way, a via of another net at a corner that is moved, a via moved alone onto another
  net, a via smaller than the net's tracks are wide, a part beside a board that is otherwise finished, storage read
  before anything was saved, and the number 12 itself). Writing the list took out four conditions that could not
  change anything.
- Limits. `copper_between` goes from pad to pad, not from a via or a point; it walks one way and gives the figure
  for all ways together, without listing the others; the narrowest passage of a pour of more than 20 000 corners is
  not measured (what it carries is said all the same). `move_copper`
  does not route: what comes along is stretched to the new point in a straight line. `place_vias` with `beside`
  looks no further than 1.2 mm from the pad, and only at solder pads. The states are the browser's: another browser
  or computer does not have them, and a saved file does not carry them. `export_files` saves through the browser,
  so where the zip lands is the browser's setting, and an assistant outside cannot read the files back.
- Not checked: with the live assistant; a project with saved states being deleted in the browser (the rule is
  tested, the hand-over from the project store is not); the states across a real restart of the program (the page
  loaded anew in the click-through test reads the same storage).

The current check, taught what a pour carries (2026-12-31; the user: "Start the check"):
- What was wrong: to the check a pour carried any current, so a supply joined by a thin strip of copper, by an area
  pinched between other nets, or by a plane that a row of tracks cuts nearly through, passed. The area tool said how
  narrow an area was when it was made, and nothing said it afterwards. And a board whose pads were joined by pours
  alone was not looked at for currents at all (the check waited for the first track).
- Now a piece of pour is taken apart, for the current in question, into its wide parts and the narrow places
  between them (see Conventions: `section.ts`, `withPourWidths`), and the flow that the check already works out for
  tracks and vias goes through those. A narrow place carries its share of the current by its width, or what its
  shortness lets through where that is more: 1 mm for 18 mm between two pads carries 3.3 A on an outside layer
  (33.1 A over the 9 widths to its middle and one for opening out), and for 30 mm 2.8 A (5 A x 1 / 1.85). Which of
  the two counts changes at about 25 mm for 5 A outside and at about 60 mm inside a four-layer board with half-ounce
  copper. Ways round a hole add up; the spokes of a pad are four short necks (a 1.7 mm pin on spokes: 95 A);
  wide copper and pads take heat, vias and the corners of a strip do not. A part of a pour counts as wide copper
  when it has room for a square of the wide width and to spare.
- The warning names the pour ("the +5V pour on F.Cu, which has only 1.00 mm of copper across there for about 18 mm
  ... It takes about 1.55 mm across in all: widen the copper there, move what cuts into it, or lay a track or vias
  beside it"), with the pour's id first among its ids, so that a click in the panel selects it and it can be
  accepted like any other. Several narrow places side by side and a track beside the pour are counted and said.
- The tools say the same: `add_copper_area` holds its narrowest place against the current by what the area carries
  past it ("good for about 3.3 A: too little, and check_board warns of it", or "the narrow place is short or has
  ways round it: ... good for about 26 A"), `copper_between` gives a pour on the way a `carries_a` and names a pour
  as what holds the current back. Both ask `throughPour` and `withPourWidths`, never a width of their own.
- The router: a supply connection that ends in a pour is judged with the pour looked into. Where the pour leads
  to wide copper through a strip, that shows as it is laid and the next try lays a track all the way; where the
  whole pour is a strip between two parts, the look at the end of the round finds it as the check would, takes out
  what ended in the strip and lays a track along it (`Fuss.noPour`). Nothing else of the net is taken out, and
  neither is what came down into wide copper: a pour that is wide at both ends and pinched between is its own
  fault, which laying its connections anew would not mend, and is left for the check to say.
- Three faults of the work itself, found before it was finished. The first version judged every narrow place by
  its width alone and called a pinch of 0.95 mm between two track ends good for 2.6 A, where the rule the check
  has for a short piece of track gives 26 A: hence the second rule, so that copper is judged alike as a track
  and as a pour. The cutting-up turned edges round only so many times, which left a strip longer than 60 mm as
  slivers from end to end, "9 mm across" where it was 4: points are now put along the rim one at a time with the
  triangles evened out after each (as many turns as there are triangles, not their square). And the check for a
  board without tracks, above.
- Measured on three backup copies of the board of 267 parts (read only): the same warnings as before on each (12,
  14 and 6 about currents, none about a pour: its pours are wide where the currents go). The check takes 0.86 s
  where it took 0.50 s on the copy whose supply plane has a current stated (0.74 s against 0.39 s after a change),
  and what it took before on the two that have none. Cutting up a plane of 16 000 to 22 000 corners takes 0.2 to
  0.35 s (20 000 to 39 000 places, 80 000 to 120 000 edges turned). That copy routed from nothing: the same board
  as before (10 open, 4273 tracks, 568 vias, the same work counted), in 489 s against 462 s with both running at
  once, 315 s by itself. The small RP2040 board was not measured again: its supplies have no pour, and the new code runs only for a
  net that has both a pour and a stated current.
- Checked: the cutting-up on made-up shapes (`src/core/section.test.ts`: strips, necks, holes with ways round,
  spokes, tips that face each other, a strip of 200 mm), what a pour carries and what the check says, with
  figures worked out by hand from the two rules (`src/core/pourCurrent.test.ts`), the tools
  (`areaTools.test.ts`, `copperTools.test.ts`), the router (`src/pcb/routeDry.test.ts`: a strip between two parts,
  a strip that leads to a plate, a pour pinched between two plates, and what else of the net stands), and through the real MCP
  server and page (`e2e/mcp.spec.ts`: a strip between two connectors, the warning in `check_board` and in the
  panel, a click that selects the pour, and no warning once it is wider; the picture was looked at). Deliberate
  mistakes: of the first 103, 15 were not noticed. Nine got tests (nothing had held a ring given with its first
  corner again, a ring of two corners, something standing in a corner of the copper, a corner piece of a bent
  strip, a part of several triangles that is not wide copper, a sliver whose triangles outgrow the square of the
  wide width, a narrow triangle beside a wide edge, a current of nothing, and two things that lie in two pieces of
  one pour). Four were code that changed nothing and went or got simpler (two conditions on where along a side a
  corner lies, which its distance already says; half of each place between two middles, where the length of the
  next does as well; asking twice whether a neck has its pour, and whether a current is stated). In the end 109,
  all noticed but three that are left in as they are: a turn of an edge into a dent is refused, which the circle
  test already rules out but for rounding; triangles count as one part only across an edge of the wide width,
  which what a triangle lets through already says once the rim has a point every half millimetre; and what cannot
  be found in any triangle hangs on the body of its pour, which nothing in the tests fails to be.
- Not checked: with the live assistant; the user's open project (backup copies only, read and never changed).
- Limits. (Ground nets were not judged: mended the same day, see "The way back through ground" below, which also
  changed how much of a big pour is looked into.) The two rules are those the check has for tracks: the share by width is harsh for a single narrow place (a track of that
  width carries more per millimetre), and the shortness rule takes wide copper and any pad for cool, however small
  the pad. A narrow place never carries more than 33 A on one-ounce copper (16.5 A inside) whatever its width,
  which is what `MOUTH` comes to: right for a slit, harsh for a wide gap between two large areas that carry tens of
  amperes. "Wide copper" is reckoned per current: for 20 A nearly everything on a small board is narrow, and a
  plane is then judged by its share of 12 mm. Lengths are good to the half millimetre the rim is cut up by. The
  router lays a track beside a strip that is too thin; it does not widen the strip, and says nothing when the
  track then has no room either but that the connection stays open. The editor shows the warning and selects the
  pour; it does not draw where in the pour the narrow place is beyond the marker.

The way back through ground (2026-12-31; the user: "Start the ground check"):
- What was missing: the check followed a stated current through the copper of its supply and stopped there. Ground
  nets were not judged at all, so the ground pin of a part that carries 5 A could hang on one via, a thin track or
  a strip of fill, and the board passed.
- Now the check finds, for every ground net, the parts whose current comes back through it for certain, and holds
  the copper between them to it, by the code that judges a supply (see Conventions: "The way back"). A warning
  reads like one about a supply, with "come back through": "GND: up to 3 A come back through U1.2, and the copper
  between it and J1.2 is good for about 1.9 A: a single via of 0.30 mm. Put 2 vias side by side". Chips that
  share what one part brings are named together ("U1 and U2").
- Which parts, and how much: a connector, what goes through it on its supplies (the most of them); a fuse, bead,
  coil or measuring resistor that stands in the ground's way; a transistor that switches a load to ground, by its
  source or emitter, never its gate; a capacitor of 0.1 F and more; the part where a switching regulator's loop
  closes, its own ground pin or the diode that catches the coil's current, with the coil's current times the root
  of the share of the time it goes that way (5 V to 3.3 V at 2 A: 1.17 A; 12 V to 5 V with a diode: 1.53 A; nothing
  where a voltage or the load is not known); and a chip, or several together, where one part brings a net's
  current and it goes to chips alone, or where somebody marked the chip's supply pin as carrying it. Not a linear
  regulator, a power switch or a charger: a chip with a second supply may be handing the first on. A ground pin
  marked as measuring is left out, and so is a chip whose supply pin is.
- Two things had to be made quicker for it, because a ground net is most of a board. For a question about so many
  amperes, copper that carries that much is all one place (`drawnTogether`): the ground of the board of 267 parts
  is 350 places and, with its pours looked into, tens of thousands, of which a thousand or two are left. And the
  fill of a whole layer is looked into only round the pads in question (see Conventions: `near`, windows of 8 mm,
  inner planes whole, and no look round a pin that sits in such a plane): cut up whole, that board's three ground
  pours took 1.3 s of a check that takes 0.4 s. What is seen through the windows is remembered while the fill
  stays what it is.
  The lots of parts that the whole current gets between are now found by holding each part against one part of
  every lot, not against every other part; the warnings are the same.
- The router gives the ground pads the check will ask about vias of their own as it does for the parts it knew
  (a chip that uses a supply up is new among them), and raises what its own rule gave a regulator's ground pin
  where the current asks for more: three vias at 8 A out of a 5 V to 3.3 V converter where the rule gives two.
- Measured on three backup copies of the board of 267 parts (read only): six parts are found on its ground
  (connectors, and capacitors that store energy), all joined by copper that carries what they bring: no warning
  about ground on any copy, and the warnings about supplies as before. After a change the check takes 0.5 to 0.6 s
  where it took 0.35 to 0.45 s on the two copies with no current on a plane, and 0.5 s where it took 0.65 to 0.8 s
  on the one whose supply plane has a current (that plane is taken whole now); asked again with nothing changed,
  0.41 to 0.47 s against 0.37 to 0.46 s. That board routed from nothing comes out as before (10 open, 4273
  tracks, 568 vias, the same work counted).
- Checked: which parts come back through ground and how much, and what the check says, on made-up boards with
  figures by hand (`src/core/groundCurrent.test.ts`; the four test supplies for the converters), the copper drawn
  together (`way.test.ts`), the window out of a fill (`areas.test.ts`) and the places on its rim
  (`section.test.ts`), the router's vias (`routeCurrent.test.ts`), and through the real MCP server and page
  (`e2e/mcp.spec.ts`: ground joined by a thin track is said by `check_board` and shown in the panel). Deliberate
  mistakes: of the first 81, 14 were not noticed. Seven got tests (nothing had held a connector whose larger
  current is on its first supply, two measuring resistors side by side, a small current beside a large one on
  the same ground, another net's area on a plane's layer, a layer's fill with none of the pads in it, and a track
  that leads from a pad out of its window, which two of the mistakes shared). Five were code that changed nothing
  and went: asking which ground a converter's loop closes on, and whether its voltages fit its kind, which the
  side its loop lies on already says; a resistor between two grounds; which supply a chip uses up; and joining
  windows that reach into each other, which the cutting-out does by itself. One showed a FAULT of the work, since
  mended: the router let its own older rule raise a regulator's ground pin to four vias where the check asks for
  three. A second round of 83 left six, of which two more lines went and three got tests. In the end 84, all
  noticed but two: a window that takes in every hole of its piece (the same copper, more work), and a pad that is
  asked more for getting what was asked last though it be less (the regulator's own pass at the end sets what its
  rule gives in any case).
- Not checked: with the live assistant; the user's open project (backup copies only, read and never changed).
- Limits. Only what is certain counts, so much is not seen: the ground pins of chips where two parts or more carry
  the supply's current between them, of a chip with two supplies (a microcontroller with a core supply of its own
  among them), of converters built from separate transistors, of a linear regulator however hot; a switching
  regulator where no name says a voltage. A capacitor's ripple current is not counted. Currents of several
  supplies that come back through one piece of ground are not added up beyond the largest of them. In the fill
  of a whole layer a narrow place further than 8 mm from the pads in question is not seen, and neither is
  anything inside a plane: where a row of tracks cuts a plane, `plane-cut` says so, and that is all. A connector
  is taken to carry its net's whole current, on ground as on the supply: a header with a supply pin for a sensor
  is asked for copper it does not need until that pin is marked as measuring. On a big board the ground adds a
  fifth of a second to every check after a change, in the editor's worker and in every tool that runs the check;
  most of that is cutting copper into triangles, which takes ten microseconds a corner and could take a third
  of that. KiCad files carry none of this.

A trial by a fresh assistant, and what it led to (2027-01-01; the user: "Start the trial", then "Start the fixes"):
- Why: six stages in a row (the current check, the router, copper areas, the copper tools, the pour check, the way
  back) were built from two lists of an assistant, and no assistant had used any of them on a real board.
- How: the rig of `checks/trial` (see Commands) with a backup copy of the board of 267 parts, its tracks and vias
  taken off; and an assistant started for the purpose, told to use nothing but the tools through the rig, not to
  read the program or these notes, to route and finish the board without moving parts, and then to say what got in
  its way, with the call and the answer that shows it. It may have had these notes in its context all the same;
  four of its eight points were checked against the rig's record of the calls.
- What came of it: 447 open connections to none in an hour and 106 calls, six routing runs among them (3 to 4.5
  minutes each in the browser: 10, 7, 6, 5 and 3 open, the sixth no better and not kept), the last three finished by
  hand, ten vias moved off solder pads or accepted. No error, and one warning left that only a moved part clears. By
  the same check the board as its owner had finished it has 7 warnings, 6 of them about currents in thin tracks
  inside the board; this routing has none of those.
- What got in its way, most important first, and what was done about each:
  1. The router did not say why a connection stays open. Two pins of one chip stayed open through five runs because
     no via fits within a millimetre of them; the line from end to end (28 mm) read as a long way. Now the answer
     says which ends are boxed in and by what (`boxed_in`), and so does `look_at_board`; the assistants are told
     that no other seed closes such a one.
  2. A via needs room on four layers and a look shows one: eight placements refused for something on a layer not
     looked at. Now `via_room` finds the places (see Conventions), with how much room each has to spare, whether a
     straight track from the pad reaches it, and, where none fits, what it is short of and what is in the way. A
     refusal names the obstacle where it is nearest.
  3. The router made work for the check: 9 to 11 vias on solder pads in every run, and links that carry no load
     current laid at the width of the net (to a boot capacitor, which shut the chip's ground pads in; to a sense
     pin; between two pins of one chip). Now such links are thin (`idlePads`, `lone`), the boot capacitor is no
     power pad of its switch node (`powerPads`), and the answer lists the pads that got a via
     (`vias_on_solder_pads`). The warning says what clears it (the hole clear of the pad; the ring may touch). A
     switch node changes layer through a via only where the switched current comes to it on one layer and leaves
     on another, or where copper goes on from it on another layer and ends at no pad (`viaOnTheWay` in
     `switcherCheck.ts`, by counting the separate ways from the via): not through the via of a branch to the boot
     capacitor, wherever on the node it stands. The assistant had accepted that warning with just this reason.
  4. `look_at_board` answers were long and cut off at 80 of a kind. Now `nets` lists the copper of some nets only,
     and the picture has a ruler (the middle of every tenth character).
  5. `copper_between` contradicted itself: one way 15 A, all ways 11 A, a piece of that way 1 A. The way was
     found with the pours taken to carry anything and the total with them looked into. Now both are figures of
     the same copper (`bestWay` on what `withPourWidths` gives, by a heap: a pour looked into is thousands of
     places), a way carries what its thinnest step does, a short piece that a pad keeps cool is marked
     (`short_at_a_pad`), hundreds of amperes are "100 or more", and ground is held to what comes back through the
     two parts.
  6. `add_copper_area` said it joined nothing where it lay over tracks of its net, and gave no verdict. Now it
     counts them (`tracks_in_it`) and passes on what the check says of the whole net with the area in it
     (`check_board_on_this_net`; `thinTracks(project, items, only)` judges one net): an area beside a thin track
     is judged together with the track.
  7. It could not tell whether the ground of the switching regulators had been judged. It had not: their nets are
     called after what they do, and without the voltages nothing was taken. Now the coil's whole current is (see
     Conventions: "The way back"), and `check_board` says whose way back it judged (`ground_judged_for`).
  8. `save_board` let the oldest state go without a word: it says which now.
- Measured on three backup copies of that board and on the trial's board (read only): ten parts on ground where
  it was six (the three converters and a small one among them), and one new warning on each: the ground pad where
  a converter's loop closes hangs on two vias, good for 2.9 A, where up to 5 A may come back. Asked again with
  nothing changed, the check takes 0.52 to 0.56 s where it took 0.41 to 0.47: four parts more on ground, each
  with its look into the pours. Routed from nothing: 10 open as before, 3943 tracks and 551
  vias where it was 4273 and 568, the work 145 000 where it was 159 000, no warning about a current (55 ground
  vias, none short; the converters' ground included), 7 vias on solder pads. Of the 10 open ends 5 are boxed in by
  the new test, which takes 27 ms an end. The small RP2040 board, 16 arrangements by `layoutOnce` with 30 s of
  work each: the same tracks and vias arrangement for arrangement before and after, with no current stated and
  with 1 A on its two supplies.
- Checked: boards made up for each thing that can be in a via's or a track's way (`src/pcb/room.test.ts`), the
  pads that carry no current (`src/core/idle.test.ts`), the thin links (`routeCurrent.test.ts`), converters without
  voltages (`groundCurrent.test.ts`), the tools (`copperTools.test.ts`, `areaTools.test.ts`, `routeTools.test.ts`,
  `checkTools.test.ts`), and `via_room` and the ground list through the real MCP server and page
  (`e2e/mcp.spec.ts`). Deliberate mistakes: of the first 120, 22 were not noticed. Fourteen got tests or sharper ones
  (nothing had held a way through several narrow places of one pour, or along the track beside it; a track of
  the net under an area on the other side of the board; a warning about another net while an area is asked about;
  the first place for a via that is clear of a pad; a hole of the net's own as the one way to the other side; a
  corridor along the edge of the board; the shut-in end as the second end of its connection; the widest track that
  fits straight; a link laid before and after what is joined through its pad; a net set thinner than the ordinary
  width with a current stated). Eight were code that changed nothing and went: taking the lower-numbered of two
  places as far, a limit on one way by all ways, asking a track's net where the fill keeps other nets out anyway,
  asking whether a net has a current before asking the check, cutting no corners on a grid finer than any wall,
  two side conditions of a converter's loop, and walking to and fro for the nearest point of two straight pieces,
  which is now worked out (where they cross, or the nearest end). A second round of 116 left one, a track that
  slants past the end of another, which got its test. The rule for a via of a switch node was then written anew:
  on the trial's own board the via stood on the node's wide copper, where cutting dead ends off does not reach.
  It got ten mistakes of its own, two not noticed: one condition went, and one was made the same whichever way
  round two things are taken. In the end 121, all noticed but one: that the second thing at a via may get to the
  very pad the first one is (no test board has copper that leads back to it).
- Not checked: the assistant inside the app; the user's open project. (A second trial followed: next section.)
- Limits. An end counts as boxed in only within 2.5 mm of it, for a track of the ordinary width, looked at every
  0.05 mm: one that gets out of its corner and is stopped further on is said to have a way out, and the answer says
  nothing of it. `via_room` looks no further than 5 mm; a pour is no obstacle to it (pours give way), and it says
  nothing of what a via there would cut off. A thin link is laid only to a pad that nothing else hangs on or is
  joined through; bypass capacitors keep the width of their net. The coil's whole current is more than comes back
  through a converter's ground (by the root of the share of the time it goes that way): a warning may stand that
  the voltages in the net names would clear. A via the router had to put on a solder pad is said, not moved.
  `look_at_board` still lists pieces of track in no order (`copper_between` gives runs). A warning that only a
  moved part clears can be left or accepted, and nothing in between.

A second trial, and what it led to (2027-01-01; the user: "Start the second trial", then "Start the fixes"):
- How: the same board and the same brief as the first, the rig as it is in the repository, another fresh assistant.
  447 open connections to none in 41 minutes and 89 calls (the first: an hour and 106), 3 placements refused where
  it had been 8, and the three ends that were boxed in closed in 5 calls with what `boxed_in` named. No error, one
  warning left that only a moved part clears, one accepted. Its points were checked against the rig's record.
- What got in its way, most important first, and what was done about each:
  1. The check said nothing of two ground pads that `copper_between` called too thin, and `copper_between` said
     "check_board says so". The cause was in `powerPads` (`switcher.ts`): "PG" stood for a power-good pin and so
     threw out every pin called PGND, and the loop of each converter that has one was closed through its quiet
     ground or a mode pin tied to ground. The ground check, the router's ground vias, the hot-loop warning and the
     placer all went by the wrong pad. Now PGND is what it says (see Conventions). With the right pad the
     step-up/down test supply came out with its coil against one switch pin and 6.5 mm from the other in half the
     arrangements: the two ties of a coil between two pins now cost more than as much again with distance
     (`Tie.even` in `autoplace.ts`), which gives 4.1 and 3.9 mm. `copper_between` says whether the check warns
     about the net as well, and why it may not (it judges between the pads a current goes through for certain).
  2. The same gap was good for 1.1 A as an area and for 5.1 A as a thinner track. What cools the end of a narrow
     place of a pour was a pad or wide pour, and the end of a trunk is neither: now a track that carries the
     current in question by itself does too (`cools` in `withPourWidths`).
  3. Six vias on solder pads took 25 calls. `via_room` takes `moving` (the via is not in its own way; without a
     place it looks round where the via stands, for a via of its size) and says what stands at the very point
     asked about (`at_the_point`). `move_copper` joins a via moved up to 1.5 mm to where it stood by a short piece
     on each layer where the tracks that end on it cannot come along (a long one swings into something for a move
     of a tenth), and says whether the hole is clear of the solder pads then (`hole`).
  4. `place_vias` with `beside` found no room where `via_room` listed eight places: it looked along sixteen rays
     and kept off the solder of every pad, those of its own net included. Where nothing is free right beside the
     pad it now takes what `viaSites` finds up to 1.2 mm beyond it: between the pads of one net in a row, say, the
     via on both and its hole between them, each with a straight track from the pad.
  5. A routing that is not kept said nothing: it now lists what it left open and which of those ends were boxed
     in (`it_left_open`, `of_those_boxed_in`), so that nobody tries a third seed for a pin that is open in each.
  6. There was no way to ask about one net but to read the whole design and the whole board: `get_net` (its pads
     with place and layer, who carries its current and who takes none, its copper by layer and width, its pours,
     what of it is open; by name or by a pad on it).
  7. The router laid what branches off a heavy net to the pin of a chip at the width of the net. Now: see
     Conventions (`branch`).
  Small: an area names the pads it joins through a track that runs from them into it (`joins_by_a_track`: at a
  pin between close neighbours the copper stops short of the pad, which read as an area that joined nothing);
  `autoroute` gives the open count before as well as after, of the whole board; `copper_between`'s description
  says which pieces are not on the way.
- Measured on a backup copy of that board routed from nothing (before / now): 9 / 9 open, 3778 / 3535 tracks,
  442 / 387 vias, the work 136 000 / 133 000, no error and no warning about a current either way, 10 / 8 vias on
  solder pads, 674 / 482 mm of track at 1.85 mm. Two hot-loop warnings where it was one: with the right ground
  pad a second capacitor shows as too far off, which is so (the parts were not moved). Four of the six power
  ground pads of the converters get no via of their own: they lie in rows, and the router's ground vias still
  look beside one pad only. On the copies as routed before (read only): the board as its owner finished it has
  that second hot-loop warning and nothing else new; the first trial's routing now gets the warning about its
  converter's ground pad (good for 2.1 A of up to 5) that the second trial's assistant had found by hand; the
  second trial's routing, where it had mended that, gets none. The check asked again takes 0.50 to 0.61 s there,
  as before. The small RP2040 board, 16 arrangements counted by work: the same tracks and vias arrangement for
  arrangement, with no current stated (16 complete) and with 1 A on its two supplies (14).
- Checked: the pins (`switcher.test.ts`), the placer (`switcherLayout.test.ts`), the area at the end of a trunk
  and the pads joined through a track (`areaTools.test.ts`), the tools (`copperTools.test.ts`, `checkTools.test.ts`,
  `routeTools.test.ts`), the branches (`routeCurrent.test.ts`), and through the real MCP server and page
  (`e2e/mcp.spec.ts`: a via found room for as one to be moved, moved, its hole clear; the point asked about; one
  net read). Deliberate mistakes: of the first 89, 9 were not noticed. Five are noticed by four new tests (nothing
  had held a pin whose name ends like a supply and begins like an input, a pair of pads the check is silent about
  while it warns of another net, another hole of the via's own net beside one that is to be moved, a trunk that
  starts at a small pad). Two were code that changed nothing and went: a stricter reading of "ON" than the one
  that was there, and a quick test of the joining piece with a message that could never be shown. With the small
  points added, 93 in the end, all noticed (one only after an area in two pieces got its test) but two that are
  left in as they are: that only a coil between two pins of its chip is tied evenly (tied so, every test supply
  passes as well, but the others were measured as they are), and that the copper between a regulator's own power
  parts is no branch (it is widened afterwards wherever there is room, so no test board tells). Writing the list
  took out four conditions that others already imply, and the tests written for it changed the branch rule
  twice: held to its pad only where nothing hangs behind it, a small pin with a capacitor behind it kept the
  full width both ways; and held back where the net's width was set by hand, it did nothing at all on the real
  board, whose widths are all set (674 mm of 1.85 mm track stayed 673).
- Not checked: a third trial with these fixes in; the assistant inside the app; the user's open project.
- Limits. A branch is held to twice its pad by the widths the router has maps for: on a board whose widths are
  thin, ordinary and wide it comes out at the ordinary width. (The router's own ground vias did not use the new
  places between pads then, only `place_vias` did: they do since the next stage.) A via is joined by a short piece only when moved by itself, no
  further than 1.5 mm, and the piece is straight. `get_net` lists the first 80 pads of a net. The hot-loop
  warning is about where parts stand: with the parts fixed it can be left or accepted, as before.

A router that frees the pins it shut in itself (2027-01-01; the user: "Start the router"):
- Why: routed from nothing, the board of 267 parts came out with 9 connections open, 8 of them at pins that the
  router's own tracks had shut in, and both trials closed such pins by one recipe: take out what is named, lay
  the pin, lay the rest again.
- What was wrong, read off the router's own record of that run (`trace`): it did just that already, and then laid
  what it had taken out back first. A trunk goes before every signal, and a signal before every net with a pour:
  so a supply track taken out for a pin was back in its place before the pin was tried again, six times (the most
  one connection may ask for), and then the pin was left. "boxed in, ripping up +3V3" stood six times in a row
  for each of those pins, and for a ground pin the same with the three signals round it.
- Now (see Conventions):
  1. The connection that routes were taken out for is laid next, whatever its turn.
  2. Where taking a track out lets the pour in and the pour joins the pad, nothing is laid, and the connection is
     asked about again once the track is back. (The first version tried it at once there too, found nothing to
     lay and gave it up: two of sixteen arrangements of the RP2040 board got worse by it.)
  3. What closes the two cells beside a slanted step is blamed like what closes a cell on the way. The search
     takes no step between two closed cells; the look for what to take out went by the copper that stands fixed,
     found such a way and nobody to blame on it ("ripping up nothing", three times in one round of that board).
  4. Whatever is laid a second time starts from its other end. From a via in the ground plane towards a pad that
     no pour reaches, the nearest ground is another piece of pour, by one more via, five times over, and then the
     pad was left: with any order of the connections but the usual one, a pad a round. And a track that was taken
     out because it shut another in does so again when it is laid the same way. Measured on 64 arrangements of
     the RP2040 board (32 with no current stated, 32 with 1 A on two supplies): 62 complete with both kinds turned
     round, 59 with neither, 59 with only what was taken out, 54 with only what ended elsewhere.
  5. What runs off the grid is asked of the board. A stub out of a narrow pad was held against copper only: in
     the first runs with the new order one ran 0.165 mm past a mounting hole of a USB connector, where the rule is
     0.3 mm, a rule error of the router's own making. Every new piece of track is now held against the edge of the
     board, its unplated holes and the areas without copper before a route is kept.
  6. The router's own ground vias take the places between pads that `place_vias` has had since the second trial
     (`groundVias` in `powerCopper.ts`): where nothing is free right beside a pad, wherever near it a via fits
     with its hole clear of the solder and a straight track from the pad, no further off than counts as its own.
- Two things were tried and taken out again. Pieces of the run's own copper being taken out in the last pass on
  the fine grid (a window round one connection, each piece of track a route of its own): with the order right, no
  board that was measured left it anything to do. And a fresh look at the pours before a connection that is laid
  at once: they were looked at for it just before, and what was taken out since has only let them grow.
- Measured on a backup copy of the board of 267 parts routed from nothing (447 connections; open at the end,
  rounds and work, before / now). The usual order: 9 open after three rounds and the last pass, 133 000 / none open
  after one round, 19 900 (45 s by itself where it took 210 s). With `seed` 1, 2 and 3: 4, 4 and 4 open, 116 000 to
  126 000 / none open after two, three and three rounds, 41 000, 91 000 and 84 000. With the plane layers in use:
  9 open, 155 000 / none open after one round, 21 700. No error in any of them, before or now. Warnings about a
  current: none, 1, 1, 1 and none before; none, none, 1, 1 and none now (the power-ground pin of one converter,
  see the limits). Vias on solder pads: 8, 7, 7, 1 and 7 before; 1, 1, 10, 8 and 2 now (a third round, on the
  finer grid, is what brings them).
- The RP2040 board, 32 arrangements by work alone, with no current stated and with 1 A on its two supplies
  (complete, and the work for all of them; before / now): 32 of 32, 283 000 / 31 of 32, 211 000; and 28 of 32,
  310 000 / 31 of 32, 234 000. The first sixteen, which are the ones the app tries, are all complete both ways (16
  and 14 before). One arrangement that used to come out complete, number 25, now leaves a connection open either
  way; four that did not now do. No error in any.
- Checked: boards made up for each rule (`src/pcb/routeFree.test.ts`: a supply of 5 A that shuts a pin in at a
  gate and gives way to it; the same with the pin on a net with a pour; two pockets that the pour comes back into;
  a connection that is dropped after routes were taken out for it; a pin between two slanted supplies, on either
  side of the board and with a net crossing on the other; a ground pad at the end of a corridor with five others
  nearer; a narrow pad beside an unplated hole that is too near, one that is just far enough, one on the other
  side, and with the other end of the pad shut; a pad too near a hole to be joined at all),
  the ground vias (`routeCurrent.test.ts`: a row of narrow pads, a row of small square ones, copper under the pad,
  a pad for the heat, a pour on one side only). Deliberate mistakes: of the first 52, 24 were not noticed. Eight
  went through one test that did not do what it said: the stub past the hole never arose on its board (a cell
  right at the end of the pad was free), so nothing about stubs was tried by it. Nine more got tests or sharper
  ones (nothing had held two pads that the pour joins on the side a search starts from, a second connection of
  the net still open when a track is taken out, a connection whose two ends are both pieces of track, a net on the
  other side of the board under a corner, a connection dropped right after routes were taken out for it, a via
  place too far off to be the pad's own, a pour that is not below the first places, small pads whose neighbours
  are further off than they reach, and the count asked for itself). Four were in code that changed nothing and
  went: the mark of a trunk kept beside the view it follows from, and a fresh look at the pours before a
  connection that is laid at once (three of them). Of the eight, one went the same way: asking the board about
  the piece that joins a stub to the grid, which lies between a stub that was asked about and a cell the grid
  keeps clear. (Writing the list had already taken out two conditions that could not be false where they stood.) In the
  end 48, all noticed but five that are left in as they are: a corner that is free being blamed too (nothing
  is near enough to it to be blamed); corners being asked about at the first cell of a way, where there is no
  step (the cells it then asks about lie at the rim of the board); no stub being taken as clear of the board
  without asking (each is then asked, which costs time and nothing else: on a large board that time is why they
  are not); a stub being asked about only as far as its pad reaches (what is asked about is wide enough by then
  to see any hole a stub could pass); and the half micron of grace with which the board is asked (a stub that
  keeps the rule to the hair comes out the same without it here; it is there for sums that come out a hair
  short, as the rule check allows).
- Not checked: the tools with the live assistant; the user's open project (a backup copy was read and routed,
  never changed); a third trial, which would try this stage and the one before it together.
- Limits. Only copper of the same run is taken out: tracks that were on the board before the router started are
  never moved, as before. A connection may ask for routes to be taken out six times: two pins that shut each
  other in can still go to and fro until that runs out, and the small RP2040 board has arrangements where they
  do. That turning a connection round helps is a measurement on one board and a reason for one of the two kinds:
  why turning only the connections that ended elsewhere does worse than turning none is not known. A ground pin
  that 5 A come back through, in a row of pins of other nets, still gets one or two vias where it takes four:
  there is no place between pads of other nets, and the router does not lead the pin out to where four fit; with
  two of the five orders the check then warns of it, as it did before with three. A via between two pads counts
  for each of them, as a via beside two close pads always did: three pads that were to have one each can end
  up with one between them, which the check then judges. A pad whose middle is nearer than about 0.4 mm to an
  unplated hole is not joined at all now, where it used to be joined by a track that broke the rule. The
  allowance (`routeBudget`) was fitted to three rounds of the big board and is as it was: most of it is now
  left over there.

A third trial, and what it led to (2027-01-01; the user: "Start the third trial", then "Start the fixes"):
- How: the same board and the same brief, the rig as it is in the repository, a third fresh assistant. 447 open
  connections to none with one call to the router (25 s in the browser); 22 minutes and 178 calls in all (the
  first: an hour and 106, the second: 41 minutes and 89), nothing closed by hand. The calls went into asking about
  the copper of every net with a stated current, pair of pads by pair of pads. No error and no warning left; two
  accepted, about capacitors too far from their converter, which only a moved part clears. Four of its points were
  checked against the rig's record.
- What got in its way, most important first, and what was done about each:
  1. Pins that measure a current were joined to the nearest copper of their net, not at their resistor: with a
     resistor of 10 milliohms the copper between is part of what is read. It laid two such lines again by hand and
     left two. Now the check says so (`sense-point`: which pin, how many mm and milliohms of copper are measured
     along with the resistor, how much too much that reads, and to lead the pin to the resistor's pad by a track
     of its own), and the router lays such a pin that way: see Conventions.
  2. There was no list of copper that is short of its current and yet passes the check: about 73 calls went into
     asking pair by pair, which found three places good for 2.9 to 4.1 A of 5. Now `check_board` lists them
     (`short_of_the_stated_current`, and `short_means`: no warnings, a board is ready with them).
  3. An area laid over a thin track did not help until the track was cut short, and the area's answer gave no
     sign of it. A piece of track out of a pad was a neck for all its length, pour or no pour: now only for what
     lies in no pour of its net. And `add_copper_area` says what the net was short of before and what it is short
     of now ("The same: this area changed nothing about it").
  4. `copper_between`, asked about two supply pins of one chip, said the check does not count both among the
     parts the current goes through. It now says which it is: not among them, two pins of one part that share its
     current, a part that takes less than the net, or other copper; and where the check does warn about the net
     but names copper that is not on this way, that it warns of another place.
  5. The router said of three ground pads that they "have no via of their own" when two of them had one or two:
     `short_of_ground_vias` now, with how many each has of how many it takes ("U1.5 (2 of 4)"; `groundLack`).
  6. A warning can only be accepted or left open: nothing between, for what is left to the owner. Not done.
  Small: a warning a tool passes on says where it is; a refusal names a pad or via at its rim towards the new
  copper (it had named a point 1.3 mm off as nearest); `autoroute` and `auto_layout` give `tracks_added`, no
  longer the number of routes as "connections routed" (475 beside 447 that were open); `tidy_labels` says how many
  labels it moved and of which parts; `look_at_board` gives the picture alone with `lists: false`; `via_room` with
  `moving` says of each place how `move_copper` gets the via there; the hot-loop warning says how near is near
  enough (the two distances together, and that the check is content from 7 mm down).
- The check of such pins, and what went wrong with it on the way. The first version asked where the pin's own
  copper ends (the last piece the pin hangs on the rest by) and took the way of least resistance from there to the
  pad for what is shared. That held on every board made up for it, and failed on what the router itself lays: a
  track laid in steps shorter than it is wide touches itself two pieces on, so that no piece is one the pin hangs
  by, and the last 0.3 mm of a pin's own track at the pad were taken for shared copper, 12 to 20 % at a pin that
  was joined as it should be. The end of a wide track that stands out beside its pad, and the half millimetre
  across a wide track to its middle line, were counted likewise. Every one of the warnings the new router's boards
  still got was of the check's making. Hence the three ways of least resistance (Conventions), which ask nothing
  about whose copper is whose: on copper without ways round it is exact, with ways round it is the most that can
  be shared. A narrowing of the current's track is counted from either side and the mean taken; a pour is a
  place that costs nothing and is said; a track lies in a pour only as far as it does (taken for the pour all
  along, it cost the current nothing and halved what was shared).
- The router, beyond what Conventions say: the pin's connection is known whichever pad the open connection names,
  and what hangs together with the pin and carries none of the current goes along (a capacitor between the two
  lines, a second chip that measures across the same resistor); it is laid at the ordinary width whatever the
  net's; it asks twice for routes of other nets to be taken out of its way; it keeps out of the outline of a pour
  of its net, copper or not; its vias stand clear of copper of its net on every layer (`noVia`); beside a pin
  that is kept off, a wide track goes on narrower where a pad keeps it cool (`cap`); on a regulator's net such a
  pin is none of its power parts, and a connection among power parts that turns out to be the pin's waits for
  the turn of all the pads (`later`).
- Built and taken out again: a stricter rule at the pad (the pin's track touching other copper only where that
  lies on the pad, and beside the pad only with no other way). It was built while the check still counted the end
  of a wide track beside its pad; with the check as it is, nothing it avoided is shared copper.
- Found by measuring on the big board, where no made-up board shows it: the copper of the current ran over a pin
  that was yet to be joined (the parts a current goes through do not include it); a via of the pin's track touched
  copper of its net inside the board; kept off by its full width, a wide track found no way past a pin beside the
  one it was after; the regulator's rules took an amplifier's input for a power pad and laid the wide track
  through it; and the pin's track, taken out after the copper of the current, has to be asked for again by name
  (`attempted`): on test boards the connection has another name by then and comes round by itself, on the big
  board the usual order left a connection open after four rounds without that line and none after one with it.
- Measured on a backup copy of the board of 267 parts routed from nothing, in ten orders (the usual one, `seed` 1
  to 8, and the plane layers in use; before / now), every board judged by the check as it is now. Warnings about a
  pin that measures: 50 / none (before, 4 to 7 of the board's ten such pins were joined to the copper of the current
  some way off, each time). Connections open: none in any / none in eight and one in two (`seed` 1 and the plane
  layers: see the limits). Work for all ten 498 000 / 717 000, in 19 / 23 rounds. Warnings about a current 7 / 14,
  each about the power-ground pin of one of two converters with fewer vias than its current takes. Vias on solder
  pads 39 / 48. No rule error in any. The usual order: none open after one round either way, work 19 900 / 23 100.
  The finished boards by the same check: the owner's has 4 such warnings (2 % to 182 % too much), the first
  trial's 4, the second's 4, the third's 3, two of those in pours.
- The RP2040 board, 32 arrangements by work alone: the same tracks and vias arrangement for arrangement, with no
  current stated (31 complete) and with 1 A on its two supplies (31). It has no such pin.
- The check of these pins takes 35 to 55 ms on the big board (ten pins): two ways of least resistance a pin over the
  copper of its net, which stop at the places that are asked about.
- Checked: which pins, and what the check says, on boards made up for each case with figures worked out by hand
  (`src/core/sense.test.ts`, 26 tests: the track of the current some way before the pad, under a fiftieth, a second
  part the current comes from, a track that narrows, vias on one layer and through the board, copper inside the
  board, pours and patches of pour, a pin that is not joined, a resistor with two pads on a side); the router on
  made-up boards (`src/pcb/routeSense.test.ts`, 21 tests, a step-down converter with a measuring resistor behind
  its bead and a four-layer board among them); the tools (`checkTools.test.ts`, `copperTools.test.ts`,
  `areaTools.test.ts`, `boardTools.test.ts`, `keepBetter.test.ts`, `routeTools.test.ts`), the track under an area
  (`pourCurrent.test.ts`), where a refusal points (`handRoute.test.ts`); and through the real MCP server and page
  (`e2e/mcp.spec.ts`: a track that is short of its current is listed and not warned of; a pin led onto the track
  of the current 7 mm before its resistor is said by `check_board` and in the panel, 57 % too much, and no longer
  once it has a track of its own to the pad; the picture was looked at). Deliberate mistakes: of the first 107, 25
  were not noticed. Most got tests (nothing had held a capacitor of the pin's right on the straight way of the
  current, a small pad shared with what is laid after, a gap where the full width would lie on the pin, a via over
  a track of the net inside the board, a converter with a measuring resistor behind it, a piece of the pin's
  track inside a pour, which the check cannot see and a test now measures); six lines changed nothing and went;
  and what was left concerned how the first version of the check found the pin's own copper, which was written
  anew with its tests. In the end 123, all noticed (one only after a patch of pour that a track merely runs
  through got its case) but five that are left in as they are. Three cost time only: what is read of a design
  being read anew each time, the check going on past the places it was asked about, an area asking about a net
  with no current stated. One is a cell beside copper that is kept off being open at a track's full width where
  only a narrower one fits: no test board has such a cell out of reach of a pad that keeps a neck cool, where
  alone it could show. And one is the pin's track not being asked for again by name once it was taken out, which
  the big board shows and no test board does (above): that line was once taken out as changing nothing, the
  tests passed, and the measurement brought it back.
- Not checked: a fourth trial; the assistant inside the app; the user's open project (backup copies and the three
  trial boards were read, never changed).
- Limits. The tracks of these pins take room at the very chips whose ground pins want vias and ways out. On the
  big board two orders in ten now leave one connection open where none did: a ground pin of a converter that the
  pour joins only while three tracks are out; they come back the same way, and after six times the pin is left
  (the to-and-fro that is a limit of the stage before, with more copper to bring it about). Routing again with
  another `seed` closes it. And the warnings about too few vias at a converter's power-ground pin doubled.
  Pins are found by what they are called or marked: a pin that measures and is called something else is
  not seen until `set_pin_use` says so, and ground is not asked about (a resistor in the ground's way is measured
  against ground by one pin). The ways are ways of least resistance, one each: where the current has two ways of
  like resistance the share is said as if it all went the one, up to twice too much. Lengths are good to 0.05 mm
  of track and to a hundredth of a track's length at the rim of a pour; what a pour drops is not worked out at
  all, only said. A warning of this kind comes from 2 % of the resistor on, whatever the amplifier is for. The
  check cannot see a pour that a track merely crosses (to it a pour is joined by what ends in it): a pin's track
  through such a pour would pass, and the router keeps out of the outline for that reason. A resistor with
  two pads on a side is taken at the pad nearer the pin, and the other pad of that side is the resistor too:
  which of its pads are meant for measuring is not known. A pin with no way of its own is joined where it is nearest and said by the check;
  nothing is moved to make room. The list of what is short of its current goes by the same parts as the check:
  what the check cannot judge is not on it. Nothing between accepted and open; `copper_between` still counts a
  piece of track whole wherever the way comes onto it; `get_board` and `get_design` are as long as they were.

Done on 2026-12-15 (work queue agreed with the user):
1. [x] Assistant can lay out a board (2026-12-15). `src/pcb/autoplace.ts` (placer; bypass capacitors
   are tied to the chip supply pin they serve, read from schematic proximity; connectors with a front
   go flush to an edge, `edgeSpots`; `opensOntoBoard` catches ones nobody could plug into). Board
   tools in `src/ai/boardTools.ts` (shared plumbing in `toolkit.ts`), layout section in the system
   prompt, Auto-place button. `boardTools.test.ts` takes an empty project to a finished board through
   tools only. New ERC rule `no-supply`: a rail that powers a chip but that nothing feeds
   (`unsuppliedNets`), because blocks joined by non-matching net names used to pass silently.
2. [x] JLCPCB placement rotation (`src/fab/orientation.ts`): each part's footprint is compared with
   the supplier's own drawing of that LCSC number (`supplierTurn`), looked up when the Fabrication
   page opens. Measured on ~90 live parts: SOT-23-5, SOT-223, QFN, LEDs and diodes differ from part
   to part within one family, so no table can be right; those are flagged until a part number is set.
3. [x] Thermal reliefs (`Zone.relief`: through-hole pads by default, `all`, `none`). A pad with room
   for fewer than two spokes stays solid, so relief never disconnects anything.
4. [x] Real parts for generic values (`src/parts/autopick.ts`): chip resistors (1%), ceramic
   capacitors (rating from the value, else twice the rail voltage read from the net name) and chip
   LEDs, basic parts first. Button on the Fabrication page, assistant tool `choose_parts`. Checked
   live: the dual USB-C board went from 17 of 19 open BOM lines to the terminal and the 220u.
5. [x] Autorouter at fine pitch (`autoroute.ts`): pads narrower than 0.45 mm are left through
   `escapes` (an off-grid stub along the pad's own axis), tracks neck down near them (`NECK_WIDTH`),
   contested cells get dearer (`CONTEST_COST`), up to 12 rounds, pours left out until a poured net's
   turn. A 0.4 mm pitch chip needs clearance 0.15 / track 0.2 (`FINE_PITCH_RULES`, tool
   `set_design_rules`). `autolayout.ts` = place + route over several seeds, best kept; `background.ts`
   runs placing, routing and layout in web workers (several arrangements at once) with a Stop button.
6. [x] Editor: movable / hideable part labels and `tidyLabels` (`src/core/labels.ts`; everything that
   draws a footprint goes through `placedGraphics`), pour corners, sheet tabs + `use_sheet` tool.
   Assistant schematics are drawn with wires since 2026-12-16.
Skipped because they need the user: opening exports in KiCad
or a manufacturer's viewer, Digi-Key / Mouser keys.

Known gaps / next:
- Router and the assistant's hand-routing tools: what is not done is listed under "The rest of that list" and the
  limits of "A trial by a fresh assistant", "A second trial", "A router that frees the pins it shut in itself" and
  "A third trial" above
- The current check and the router's trunks: their limits under "The current check", "The router, taught where
  the current goes", "The current check, taught what a pour carries", "The way back through ground" and, for the
  pins that measure a current, "A third trial" above;
  what is left of the assistant's second list is named at the end of the first
- Auto-layout does not place parts by heat, and knows nothing about noise and current paths outside switching regulators;
  differential pairs (USB D+/D-) are not matched; a via may land on a solder pad when there is no other way (DRC warns: `via-in-pad`)
- Pointer events carry no click count (`detail` is 0): use `clickCount(e)` from `src/ui/viewport.ts`
  for double-clicks. Dialogs opened from a canvas press must focus on a timer (see `ui/dialogs.tsx`).
- Browser checks: start the preview with the launch configuration `circuit-studio-check` (port 5188, its own backup
  folder), never `circuit-studio`. `window.__circuit` exposes `{ doc, ui }` in dev. Dynamic `import('/src/...')` from
  the console only shares module instances with the app right after a page reload. That preview serves the program
  folder, also when the work is in a worktree: to look at work that is still in a worktree, have a click-through
  test there take pictures (`page.screenshot`), which runs against the worktree's own server.
- Multi-unit symbols can be placed and their unit chosen, but the library has none of its own
- KiCad export: see "KiCad export" above for what KiCad still says about a design and what comes out differently
- Frames: a plain box has no handles (its size is set in Properties); a frame cannot hold another frame (of boxes
  inside boxes in a KiCad file, each part goes to the smallest); a part cannot be dragged out of its frame (the frame
  follows; it leaves through its properties); notes inside a frame do not move when the sheet is arranged.
- KiCad import: see "Left out" above
- JLCPCB placement: rotations are checked against EasyEDA drawings but no assembly order has been placed
- EasyEDA throttles bursts (403) after some tens of requests; the app then uses the jlcsearch cache
- Simulation leaves out: what microcontrollers and other unmodelled chips do at their pins (they only draw current),
  crystals, transformers, converters built from separate transistors, capacitors losing capacitance under voltage,
  temperature, part tolerances (one typical part, no worst case), noise, and everything the board adds. Chip models are
  made from datasheet figures; none was compared with a measurement or with the maker's own model. A cross-check
  against ngspice would need a download (ask the user first).
- Digi-Key / Mouser providers (need the user's API keys); desktop packaging
- The repository is PUBLIC since 2026-12-17 (the user's decision; until then it was for their own use
  only). A push publishes: nothing private, no keys, no boards or project files. The user does not
  sell the software.
- EasyEDA's part data (the import, and the verbatim files in `src/parts/fixtures/`) carries a notice
  in its `license` field: the library belongs to JLCEDA/EasyEDA; whoever shows or passes on its data
  must name the source prominently as "JLCEDA/EasyEDA Official Library" with links to easyeda.com and
  lceda.cn, and must not remove that; commercial circuit designs are allowed "when used in
  JLCEDA/EasyEDA". The user chose to keep the data and give the credit: `README.md`, the note in the
  fixtures folder, and `LibraryCredit` (`src/parts/Credit.tsx`) in the Parts panel and in the
  properties of a part with `source: 'easyeda'` (`e2e/parts.spec.ts` checks it). Keep the fixture
  files unchanged and the credit wherever such data shows up. The notice asks for the credit; it is
  not a licence that says copies may be handed on, and EasyEDA's terms of use were not read.

User preference: if plan usage runs out, pause and resume on the same model (do not switch models).
