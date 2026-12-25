# Circuit Studio

A program for designing electronics in the browser: draw the schematic, try the circuit out, lay out
the board, look at it in 3D and write the files a board manufacturer needs.

It is a personal project, shared as it is.

## What it does

- **Schematic**: place parts, wire them, name nets, several sheets, an electrical rule check, and a
  button that arranges a sheet and draws its wires. A frame round a section says what the section is
  and does; it stays round its parts wherever they go, and boxes drawn on a KiCad sheet come in as frames.
- **Simulation**: works out supplies, loads and input signals from the schematic and shows voltages
  and currents over time or by frequency. Passive parts, diodes, transistors, regulators, the 555,
  op-amps and a few named chips are modelled.
- **Board**: placement, 45 degree routing with vias, copper pours, any outline (drawn or from DXF),
  a design rule check, automatic placement and routing.
- **3D**: the assembled board, exported as STEP, GLB, STL or OBJ.
- **Fabrication**: Gerber, drill file, parts list and placement file.
- **Real parts**: search the JLCPCB / LCSC catalogue with stock and price, and import a part's own
  symbol and footprint.
- **Assistant**: a chat that can draw circuits and lay out boards with the program's own tools. It
  needs your own Anthropic API key, which stays in your browser and is billed to your account.
  Every project keeps its conversation in the browser, and it can be saved as a text file or PDF.
- **Printing**: schematic sheets, the board to scale and the parts list as PDF.
- **KiCad files**: `File > Open` reads a KiCad design (its `.kicad_sch`, `.kicad_pcb` and `.kicad_pro` files, picked
  together) as a project, and symbol and footprint files (`.kicad_sym`, `.kicad_mod`) as parts to place. It says
  what it left out: buses, vias that do not go through the whole board, more than four copper layers and pads of
  unusual shape are the main things. `File > Export for KiCad` goes the other way: the design as one KiCad
  project (schematic, symbols and footprints as libraries, design rules, and the board when there is one) in
  a zip, to go on with it in KiCad 7 or later.

## Running it

You need [Node.js](https://nodejs.org) 22.12 or newer.

```
npm install
npm run dev
```

Then open http://127.0.0.1:5173. On Windows, `start.cmd` does both and opens the browser.

Projects are kept in the browser you work in. `File > Save` writes one `.circuit.json` file that holds
the whole design, with the conversation with the assistant beside it, and opens on any computer that
runs the program. `File > Save without the conversation` leaves the conversation out, for a file you
hand to somebody else.

## Using it from Claude (MCP)

Circuit Studio brings an MCP server, so that Claude Code or the Claude desktop app can work on the project
that is open in the app with the same tools as the assistant inside it: read the design, place parts and
ready-made circuits, connect them, check, simulate, and lay out the board. You see every change in the
app as it is made and can undo it there.

- In this folder nothing has to be set up: `.mcp.json` names the server, and Claude asks once whether to
  use it. Start a new session after that.
- From anywhere else: `claude mcp add --scope user circuit-studio -- node <this folder>/server/mcp.mjs`
- The app has to be running with its tab open in a browser. Claude works in the tab you used last; with
  several projects open it can be told which one.

The server needs nothing but Node, and it only talks to the app on this computer.

## Before you rely on it

The program checks its own work with tests (`npm test`, `npm run test:ui`), but no board designed with
it has been manufactured yet. The KiCad import was checked against KiCad's source code and by opening one
whole design made in KiCad 9 (its demo "complex_hierarchy"); other KiCad versions and kinds of board have
only hand-written test files behind them. The KiCad export was read by KiCad 10 itself (twelve designs:
the same nets under the same names, board and schematic in agreement, every footprint equal to its library
copy, every pad and hole in the same place in KiCad's own plots); `checks/kicad_export.py` repeats that on a
computer with KiCad installed. Treat what it produces as a first draft: check pinouts, ratings and
footprints against the datasheets, and look at the fabrication files in your manufacturer's viewer
before ordering. Simulation results are for typical parts and say nothing about what the board adds.
There is no warranty of any kind.

## Credits

- **Part symbols, footprints and 3D models**: what the program imports for a part number, and the part
  files in `src/parts/fixtures/` that the tests use, come from the **JLCEDA/EasyEDA Official Library**.
  The copyright and related rights of that library belong to JLCEDA/EasyEDA.
  [easyeda.com](https://easyeda.com) · [lceda.cn](https://lceda.cn/)
- **Part search, stock and prices**: the community [jlcsearch](https://jlcsearch.tscircuit.com) service
  ([source](https://github.com/tscircuit/jlcsearch)), which serves the JLCPCB / LCSC catalogue.
- **Built with**: React, three.js, clipper-lib, immer, fflate and the Anthropic SDK. The tests also use
  tracespace's Gerber parser and occt-import-js.

Circuit Studio is not affiliated with or endorsed by JLCPCB, LCSC, EasyEDA, Anthropic, KiCad or
Autodesk.
