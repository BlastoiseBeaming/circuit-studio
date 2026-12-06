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

Working and verified (unit tests + checked in the browser), as of 2026-12-06. `npm test`: 337 passing.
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
  Solid pad connections only (no thermal relief spokes yet).
- Autorouter (`src/pcb/autoroute.ts`): grid maze router with vias, up to three passes, keeps only
  routes that pass the DRC clearance test; routes the demo board fully. No rip-up, no fine-pitch escape.
- Slotted holes: `Pad.slotLength` + `shapes.padHole`; drill file writes G85, 3D/STEP cut real slots
- Imported parts show the supplier's detailed 3D model (`src/view3d/easyedaMesh.ts`): OBJ fetched per
  model id, centred on the footprint and turned to the quarter-turn where its leads cover the most
  pads (the supplier's stored origin is unreliable). STEP export still uses the simple solids.
- 3D viewer (three.js) with GLB / STL / OBJ export, and STEP export (`src/view3d/step.ts`, exact
  solids, verified by re-importing with OpenCascade in tests; NOT yet opened in a real CAD program)
- Fabrication: Gerber X2, Excellon, BOM, placement (`src/fab`), checked with an independent parser
  (tracespace) incl. 56 injected-bug trials; KiCad board export (`src/fab/kicad.ts`, structure tested
  by reading the file back; NOT yet opened in KiCad itself, none installed here)
- Supplier parts: JLCPCB/LCSC search (`src/parts/jlcsearch.ts`; value queries like "47k 0603" go to the
  parametric tables via `passives.ts`) and symbol + footprint import (`src/parts/easyeda.ts`)
- AI assistant (`src/ai`): chat with the user's own Anthropic key, tool loop, verified blocks: RP2040
  minimal system, USB-C 5 V input (imports C165948), TPS54202 buck converter (imports C191884, values
  checked against the TI datasheet figures), two LDOs, indicator LED. Tools are tested offline
  (`tools.test.ts`); the live API call path has NOT been exercised because that needs the user's key.

Known gaps / next:
- Thermal reliefs on pours; zone vertex editing (delete and redraw for now); autorouter rip-up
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
