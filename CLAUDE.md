# Circuit Studio

Browser-based EDA tool: schematic capture -> PCB layout -> 3D view -> fabrication files, with supplier
parts search and an AI assistant. Vite + React 19 + TypeScript, no backend beyond the dev-server proxy.

## Commands

- `npm run dev` — dev server on http://127.0.0.1:5173 (also serves the `/api/fetch` proxy)
- `npm test` — unit tests (vitest, node environment, `src/**/*.test.ts`)
- `npm run typecheck` — `tsc --noEmit`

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
- Build designs through `src/core/build.ts` (`addComponent`, `connectPinToNet`, ...) so hand-placed and
  AI-placed parts are made the same way.
- Diodes and LEDs: pin / pad 1 is the **cathode** (KiCad convention).
- Browser code reaches supplier APIs through `/api/fetch?url=` (allowlist in `server/proxy.ts`).

## Layout

- `src/core` — types, geometry, store, netlist + ERC, board sync + ratsnest + DRC, sample project
- `src/library` — built-in symbols, parametric footprints (with 3D solids), device catalog
- `src/schematic`, `src/pcb`, `src/view3d` — the three editors / viewers
- `src/fab` — Gerber, drill, BOM, pick-and-place
- `src/parts` — supplier search and CAD import
- `src/ai` — assistant chat and design tools
- `src/ui` — shared widgets

## Status (update this when a stage lands; it is what a resumed session reads first)

Working and verified (unit tests + checked in the browser), as of 2026-12-14. `npm test`: 363 passing.
- Core model, netlist + ERC, board sync, ratsnest, DRC with 0.5 um tolerance (`src/core`)
- Built-in library: ~65 symbols, ~90 parametric footprints with 3D solids (`src/library`). The RP2040
  pinout and the QFN-56 / SOIC-8 / SOT-23 / SOT-223 / 0603 / header footprints were cross-checked
  against supplier data (`parts.test.ts`, "built-in library cross-check").
- Schematic editor: place, wire, labels, power ports, drag with attached wires, copy/paste, undo
- PCB editor: placement, 45-degree routing with vias, layers, outline editing with arcs and cutouts,
  DXF outline import (`src/pcb/dxf.ts`), measure, live clearance warning, DRC markers, silkscreen text
  drawn with the same stroke font as the Gerbers (`src/core/strokeFont.ts`)
- Copper pours (`src/core/zones.ts`, clipper-lib): fills are DERIVED, never stored. Use
  `zoneFills(project)` / `withZoneFills(project)`; connectivity, DRC, Gerber and 3D all go through them.
  Solid pad connections only (no thermal relief spokes yet). Pours of different nets may overlap on a
  layer: the smaller outline wins and the larger keeps the rule clearance from its copper.
- Autorouter (`src/pcb/autoroute.ts`): grid maze router with vias, up to three passes, keeps only
  routes that pass the DRC clearance test. One obstacle map per track width (a wide supply net no
  longer blocks signals at fine-pitch pads), rip-up and reroute of its own tracks when a connection is
  boxed in, vias kept off SMD pads, a cheap via straight into the net's own pour, pours re-read after
  every route. `autoroute(p, { trace })` logs one line per decision. Routes the demo board and the
  dual USB-C example (0.5 mm pitch QFN and USB-C pads) fully. It cannot neck a wide track down at a
  narrow pad, and 0.4 mm pitch needs thinner tracks than the default rules.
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
  by reading the file back; NOT yet opened in KiCad itself, none installed here)
- Supplier parts: JLCPCB/LCSC search (`src/parts/jlcsearch.ts`; value queries like "47k 0603" go to the
  parametric tables via `passives.ts`) and symbol + footprint import (`src/parts/easyeda.ts`)
- AI assistant (`src/ai`): chat with the user's own Anthropic key, tool loop, verified blocks: RP2040
  minimal system, USB-C 5 V input (imports C165948; CC nets are named per connector and `data: no`
  makes it power only, so it can be placed twice), TPS2121 priority power multiplexer (imports
  C485916; pinout, dividers, current limit and land pattern checked against TI datasheet SLVSEA3F),
  TPS54202 buck converter (imports C191884, values checked against the TI datasheet figures), two
  LDOs, indicator LED. Tools are tested offline
  (`tools.test.ts`); the live API call path has NOT been exercised because that needs the user's key.

- End-to-end test case (`src/examples/dualUsbC.ts`): a 5 V supply with two power-only USB-C inputs
  and automatic failover. The schematic is drawn through the assistant's tools, the board is placed
  by coordinates, poured and autorouted; ERC and DRC are clean and the copper Gerber is read back
  through tracespace. It is rebuilt on every test run and nothing in the app imports it.
  `WRITE_EXAMPLES=1 npx vitest run src/examples` writes the project, STEP and fabrication zip to
  `examples/`, which is git-ignored (decided by the user on 2026-12-14: boards made with the app are
  not part of the software and stay out of the repository). Open the project with `File > Open`.
  Its passives are generic values with no LCSC part numbers yet, so the BOM is not order-ready.

Known gaps / next:
- The assistant has no tool to place parts on the board (the example does it in code)
- Thermal reliefs on pours; zone vertex editing (delete and redraw for now)
- Pointer events carry no click count (`detail` is 0): use `clickCount(e)` from `src/ui/viewport.ts`
  for double-clicks. Dialogs opened from a canvas press must focus on a timer (see `ui/dialogs.tsx`).
- Browser checks: `window.__circuit` exposes `{ doc, ui }` in dev. Dynamic `import('/src/...')` from
  the console only shares module instances with the app right after a page reload.
- KiCad schematic export and KiCad import; multi-unit symbols; multi-sheet UI
- JLCPCB placement rotation: built-in footprints use the pin-1-top-left convention, imported ones use
  EasyEDA's own zero orientation; no per-footprint rotation correction is applied in the CPL yet
- Digi-Key / Mouser providers (need the user's API keys); circuit simulation; desktop packaging
- Decided by the user on 2026-12-06: this software is for their OWN USE ONLY, not to be shared or
  published. That is why the EasyEDA-based part import and the verbatim fixtures in
  `src/parts/fixtures/` are kept as they are. EasyEDA's API responses carry a licence notice (library
  copyright, attribution to "JLCEDA/EasyEDA Official Library", use "in JLCEDA/EasyEDA"); if the user
  ever decides to share the project, raise this again before anything is published.

User preference: if plan usage runs out, pause and resume on the same model (do not switch models).
