// A small design written out the way KiCad 8 writes its files: a schematic of two files (one
// sheet is used twice), its board, and its project file. Only tests use it.
//
// Nothing here was made by KiCad itself: none was installed where this was written. What a
// pad or a pin is expected to be at is worked out in the tests by KiCad's own rules, not by
// the code under test:
//   board:      position = part position + local position turned by the part's angle
//   schematic:  a symbol is drawn with Y up; on the sheet it is turned by its angle and then
//               mirrored as it lies (mirror y: left to right, mirror x: top to bottom)


export const ROOT = 'aaaaaaaa-0000-4000-8000-000000000001';
export const font = '(effects (font (size 1.27 1.27)))';
export const off = '(effects (font (size 1.27 1.27)) (hide yes))';
let serial = 0;
/** Start the made-up ids over, so that two builds of the files are the same text. */
export const restart = (): void => void (serial = 0);
export const id = (): string => `0000${(++serial).toString(16).padStart(4, '0')}-0000-4000-8000-000000000000`;

export const LIB = {
  R: `(symbol "Device:R" (pin_numbers hide) (pin_names (offset 0)) (exclude_from_sim no) (in_bom yes) (on_board yes)
    (property "Reference" "R" (at 2.032 0 90) ${font}) (property "Value" "R" (at 0 0 90) ${font})
    (property "Footprint" "" (at -1.778 0 90) ${off}) (property "Datasheet" "~" (at 0 0 0) ${off})
    (property "Description" "Resistor" (at 0 0 0) ${off}) (property "ki_keywords" "R res resistor" (at 0 0 0) ${off})
    (symbol "R_0_1" (rectangle (start -1.016 -2.54) (end 1.016 2.54) (stroke (width 0.254) (type default)) (fill (type none))))
    (symbol "R_1_1"
      (pin passive line (at 0 3.81 270) (length 1.27) (name "~" ${font}) (number "1" ${font}))
      (pin passive line (at 0 -3.81 90) (length 1.27) (name "~" ${font}) (number "2" ${font}))))`,
  LED: `(symbol "Device:LED" (pin_numbers hide) (pin_names (offset 1.016) hide) (exclude_from_sim no) (in_bom yes) (on_board yes)
    (property "Reference" "D" (at 0 2.54 0) ${font}) (property "Value" "LED" (at 0 -2.54 0) ${font})
    (symbol "LED_0_1"
      (polyline (pts (xy -1.27 -1.27) (xy -1.27 1.27)) (stroke (width 0.254) (type default)) (fill (type none)))
      (polyline (pts (xy 1.27 -1.27) (xy 1.27 1.27) (xy -1.27 0) (xy 1.27 -1.27)) (stroke (width 0.254) (type default)) (fill (type outline)))
      (arc (start 1.27 1.27) (mid 2.54 0) (end 1.27 -1.27) (stroke (width 0) (type default)) (fill (type none))))
    (symbol "LED_1_1"
      (pin passive line (at -3.81 0 0) (length 2.54) (name "K" ${font}) (number "1" ${font}))
      (pin passive line (at 3.81 0 180) (length 2.54) (name "A" ${font}) (number "2" ${font}))))`,
  Q: `(symbol "Device:Q_NPN_BEC" (pin_names (offset 0) hide) (exclude_from_sim no) (in_bom yes) (on_board yes)
    (property "Reference" "Q" (at 5.08 1.27 0) ${font}) (property "Value" "Q_NPN_BEC" (at 5.08 -1.27 0) ${font})
    (symbol "Q_NPN_BEC_0_1" (circle (center 1.27 0) (radius 2.8194) (stroke (width 0.254) (type default)) (fill (type none))))
    (symbol "Q_NPN_BEC_1_1"
      (pin input line (at -5.08 0 0) (length 5.08) (name "B" ${font}) (number "1" ${font}))
      (pin passive line (at 2.54 -5.08 90) (length 2.54) (name "E" ${font}) (number "2" ${font}))
      (pin passive line (at 2.54 5.08 270) (length 2.54) (name "C" ${font}) (number "3" ${font}))))`,
  OPAMP: `(symbol "Amplifier_Operational:LM358" (pin_names (offset 0.127)) (exclude_from_sim no) (in_bom yes) (on_board yes)
    (property "Reference" "U" (at 0 5.08 0) ${font}) (property "Value" "LM358" (at 0 -5.08 0) ${font})
    (property "Footprint" "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm" (at 0 0 0) ${off})
    (symbol "LM358_1_1"
      (polyline (pts (xy -5.08 5.08) (xy 5.08 0) (xy -5.08 -5.08) (xy -5.08 5.08)) (stroke (width 0.254) (type default)) (fill (type background)))
      (pin output line (at 7.62 0 180) (length 2.54) (name "~" ${font}) (number "1" ${font}))
      (pin input line (at -7.62 -2.54 0) (length 2.54) (name "-" ${font}) (number "2" ${font}))
      (pin input line (at -7.62 2.54 0) (length 2.54) (name "+" ${font}) (number "3" ${font})))
    (symbol "LM358_2_1"
      (polyline (pts (xy -5.08 5.08) (xy 5.08 0) (xy -5.08 -5.08) (xy -5.08 5.08)) (stroke (width 0.254) (type default)) (fill (type background)))
      (pin input line (at -7.62 2.54 0) (length 2.54) (name "+" ${font}) (number "5" ${font}))
      (pin input line (at -7.62 -2.54 0) (length 2.54) (name "-" ${font}) (number "6" ${font}))
      (pin output line (at 7.62 0 180) (length 2.54) (name "~" ${font}) (number "7" ${font})))
    (symbol "LM358_2_2" (pin input line (at 0 0 0) (length 2.54) (name "other way of drawing" ${font}) (number "99" ${font})))
    (symbol "LM358_3_1"
      (pin power_in line (at -2.54 -7.62 90) (length 3.81) (name "V-" ${font}) (number "4" ${font}))
      (pin power_in line (at -2.54 7.62 270) (length 3.81) (name "V+" ${font}) (number "8" ${font}))))`,
  GATE: `(symbol "Old:Gate" (exclude_from_sim no) (in_bom yes) (on_board yes)
    (property "Reference" "U" (at 0 3 0) ${font}) (property "Value" "Gate" (at 0 -3 0) ${font})
    (symbol "Gate_1_1"
      (pin input line (at -5.08 0 0) (length 2.54) (name "A" ${font}) (number "1" ${font}))
      (pin output line (at 5.08 0 180) (length 2.54) (name "Y" ${font}) (number "2" ${font}))
      (pin power_in line (at 0 5.08 270) (length 2.54) hide (name "VCC" ${font}) (number "14" ${font}))
      (pin power_in line (at 0 -5.08 90) (length 2.54) (hide yes) (name "GND" ${font}) (number "7" ${font}))))`,
  power: (net: string, up: boolean) => `(symbol "power:${net}" (power) (pin_numbers hide) (pin_names (offset 0) hide) (exclude_from_sim no) (in_bom yes) (on_board yes)
    (property "Reference" "#PWR" (at 0 -3.81 0) ${off}) (property "Value" "${net}" (at 0 3.556 0) ${font})
    (symbol "${net}_0_1" (polyline (pts (xy 0 0) (xy 0 ${up ? 2.54 : -1.27})) (stroke (width 0) (type default)) (fill (type none))))
    (symbol "${net}_1_1" (pin power_in line (at 0 0 ${up ? 90 : 270}) (length 0) hide (name "${net}" ${font}) (number "1" ${font}))))`,
  FLAG: `(symbol "power:PWR_FLAG" (power) (pin_numbers hide) (pin_names (offset 0) hide) (exclude_from_sim no) (in_bom yes) (on_board yes)
    (property "Reference" "#FLG" (at 0 1.905 0) ${off}) (property "Value" "PWR_FLAG" (at 0 3.81 0) ${font})
    (symbol "PWR_FLAG_1_1" (pin power_out line (at 0 0 90) (length 0) (name "pwr" ${font}) (number "1" ${font}))))`,
};

export interface Placed { lib: string; ref: string; value: string; at: [number, number, number?]; mirror?: 'x' | 'y'; unit?: number; fp?: string; path?: string | [string, string, number?][]; more?: string; offBoard?: boolean }
/** A symbol placed on a sheet, as KiCad 8 writes it. */
export function placed(o: Placed): string {
  const [x, y, a = 0] = o.at, unit = o.unit ?? 1;
  const paths = typeof o.path === 'object' ? o.path : [[o.path ?? `/${ROOT}`, o.ref, unit] as [string, string, number?]];
  return `(symbol (lib_id "${o.lib}") (at ${x} ${y} ${a})${o.mirror ? ` (mirror ${o.mirror})` : ''} (unit ${unit}) (exclude_from_sim no) (in_bom yes) (on_board ${o.offBoard ? 'no' : 'yes'}) (dnp no) (uuid "${id()}")
    (property "Reference" "${o.ref}" (at ${x + 2.54} ${y - 1.27} 0) ${font}) (property "Value" "${o.value}" (at ${x + 2.54} ${y + 1.27} 0) ${font})
    (property "Footprint" "${o.fp ?? ''}" (at ${x} ${y} 0) ${off}) (property "Datasheet" "~" (at ${x} ${y} 0) ${off}) ${o.more ?? ''}
    (instances (project "demo" ${paths.map(([p, r, u]) => `(path "${p}" (reference "${r}") (unit ${u ?? unit}))`).join(' ')})))`;
}
export const wire = (x1: number, y1: number, x2: number, y2: number): string => `(wire (pts (xy ${x1} ${y1}) (xy ${x2} ${y2})) (stroke (width 0) (type default)) (uuid "${id()}"))`;
export const sheetOf = (uuid: string, title: string, libs: string[], items: string[]): string =>
  `(kicad_sch (version 20231120) (generator "eeschema") (generator_version "8.0") (uuid "${uuid}") (paper "A4")\n (title_block (title "${title}"))\n (lib_symbols ${libs.join('\n')})\n ${items.join('\n ')}\n (sheet_instances (path "/" (page "1"))))\n`;

const BOX_A = 'bbbbbbbb-0000-4000-8000-00000000000a', BOX_B = 'bbbbbbbb-0000-4000-8000-00000000000b';
const box = (uuid: string, name: string, x: number, y: number): string => `(sheet (at ${x} ${y}) (size 20 10) (fields_autoplaced yes) (stroke (width 0.1524) (type solid)) (fill (color 0 0 0 0.0000)) (uuid "${uuid}")
  (property "Sheetname" "${name}" (at ${x} ${y - 0.7} 0) ${font}) (property "Sheetfile" "driver.kicad_sch" (at ${x} ${y + 10.6} 0) ${font})
  (pin "IN" input (at ${x} ${y + 5} 180) ${font} (uuid "${id()}")) (pin "OUT" output (at ${x + 20} ${y + 5} 0) ${font} (uuid "${id()}"))
  (instances (project "demo" (path "/${ROOT}" (page "2")))))`;

export const rootSheet = (): string => sheetOf(ROOT, 'Demo', [LIB.R, LIB.LED, LIB.Q, LIB.OPAMP, LIB.GATE, LIB.power('+5V', true), LIB.power('GND', false), LIB.FLAG], [
  // +5V - R1 - D1 - GND, straight down a column at x = 100.
  placed({ lib: 'power:+5V', ref: '#PWR01', value: '+5V', at: [100, 52.07] }),
  placed({ lib: 'power:PWR_FLAG', ref: '#FLG01', value: 'PWR_FLAG', at: [100, 52.07] }),
  wire(100, 52.07, 100, 56.19),
  placed({ lib: 'Device:R', ref: 'R1', value: '330', at: [100, 60], fp: 'Resistor_SMD:R_0603_1608Metric', more: `(property "LCSC" "C23138" (at 100 60 0) ${off})` }),
  wire(100, 63.81, 100, 67.31),
  placed({ lib: 'Device:LED', ref: 'D1', value: 'Red', at: [100, 71.12, 90], fp: 'LED_SMD:LED_0603_1608Metric' }),
  wire(100, 74.93, 100, 78.74),
  placed({ lib: 'power:GND', ref: '#PWR02', value: 'GND', at: [100, 78.74] }),
  placed({ lib: 'power:PWR_FLAG', ref: '#FLG02', value: 'PWR_FLAG', at: [100, 78.74] }),
  // Transistors lying every way, each pin with a name on it.
  placed({ lib: 'Device:Q_NPN_BEC', ref: 'Q1', value: 'BC817', at: [130, 60], mirror: 'y', fp: 'Package_TO_SOT_SMD:SOT-23' }),
  `(label "BASE" (at 135.08 60 0) (fields_autoplaced yes) ${font} (uuid "${id()}"))`,
  `(label "Q1C" (at 127.46 54.92 90) ${font} (uuid "${id()}"))`,
  `(label "Q1E" (at 127.46 65.08 270) ${font} (uuid "${id()}"))`,
  placed({ lib: 'Device:Q_NPN_BEC', ref: 'Q2', value: 'BC817', at: [150, 60, 90], mirror: 'x' }),
  `(label "Q2B" (at 150 54.92 0) ${font} (uuid "${id()}"))`,
  `(label "Q2C" (at 144.92 62.54 0) ${font} (uuid "${id()}"))`,
  `(label "Q2E" (at 155.08 62.54 0) ${font} (uuid "${id()}"))`,
  placed({ lib: 'Device:Q_NPN_BEC', ref: 'Q3', value: 'BC817', at: [150, 90, 270] }),
  `(label "Q3B" (at 150 84.92 0) ${font} (uuid "${id()}"))`,
  `(label "Q3C" (at 155.08 92.54 0) ${font} (uuid "${id()}"))`,
  `(label "Q3E" (at 144.92 92.54 0) ${font} (uuid "${id()}"))`,
  placed({ lib: 'Device:Q_NPN_BEC', ref: 'Q4', value: 'BC817', at: [130, 90, 180], mirror: 'y' }),
  `(label "Q4B" (at 124.92 90 0) ${font} (uuid "${id()}"))`,
  `(label "Q4C" (at 132.54 95.08 0) ${font} (uuid "${id()}"))`,
  `(label "Q4E" (at 132.54 84.92 0) ${font} (uuid "${id()}"))`,
  // Two of the three units of one chip.
  placed({ lib: 'Amplifier_Operational:LM358', ref: 'U1', value: 'LM358', at: [100, 110], unit: 1, fp: 'Package_SO:SOIC-8_3.9x4.9mm_P1.27mm' }),
  `(global_label "SIG" (shape input) (at 92.38 107.46 180) ${font} (uuid "${id()}") (property "Intersheetrefs" "\${INTERSHEET_REFS}" (at 0 0 0) ${off}))`,
  wire(107.62, 110, 115, 110), wire(115, 110, 115, 120), wire(115, 120, 92.38, 120), wire(92.38, 120, 92.38, 112.54),
  `(junction (at 115 110) (diameter 0) (color 0 0 0 0) (uuid "${id()}"))`,
  wire(115, 110, 120, 110),
  `(label "OUT1" (at 120 110 0) ${font} (uuid "${id()}"))`,
  placed({ lib: 'Amplifier_Operational:LM358', ref: 'U1', value: 'LM358', at: [100, 140], unit: 3, fp: 'Package_SO:SOIC-8_3.9x4.9mm_P1.27mm' }),
  placed({ lib: 'power:+5V', ref: '#PWR03', value: '+5V', at: [97.46, 132.38] }),
  placed({ lib: 'power:GND', ref: '#PWR04', value: 'GND', at: [97.46, 147.62] }),
  // A chip with supply pins that are not drawn, a pin left open on purpose, and a part KiCad never numbered.
  placed({ lib: 'Old:Gate', ref: 'U2', value: '74HC04', at: [60, 60] }),
  `(no_connect (at 65.08 60) (uuid "${id()}"))`,
  placed({ lib: 'Device:R', ref: 'R?', value: '1k', at: [60, 90], path: '/somewhere-else' }),
  // A bus, a note, and the same sheet twice below this one.
  `(bus (pts (xy 20 20) (xy 40 20)) (stroke (width 0) (type default)) (uuid "${id()}"))`,
  `(label "D[0..7]" (at 20 20 0) ${font} (uuid "${id()}"))`,
  `(text "Indicator LED" (exclude_from_sim no) (at 104 50 0) ${font} (uuid "${id()}"))`,
  box(BOX_A, 'Driver A', 170, 50), box(BOX_B, 'Driver B', 170, 80),
  `(global_label "SIG" (shape input) (at 170 55 180) ${font} (uuid "${id()}"))`,
  wire(190, 55, 200, 55),
  `(label "A_OUT" (at 200 55 0) ${font} (uuid "${id()}"))`,
  wire(190, 85, 200, 85), wire(170, 85, 160, 85),
  `(label "A_OUT" (at 160 85 180) ${font} (uuid "${id()}"))`,
  `(label "B_OUT" (at 200 85 0) ${font} (uuid "${id()}"))`,
]);

export const driverSheet = (): string => sheetOf('cccccccc-0000-4000-8000-000000000001', '', [LIB.R], [
  `(hierarchical_label "IN" (shape input) (at 50 50 180) ${font} (uuid "${id()}"))`,
  wire(50, 50, 56.19, 50),
  placed({ lib: 'Device:R', ref: 'R2', value: '10k', at: [60, 50, 90], fp: 'Resistor_SMD:R_0603_1608Metric', path: [[`/${ROOT}/${BOX_A}`, 'R2'], [`/${ROOT}/${BOX_B}`, 'R4']] }),
  wire(63.81, 50, 70, 50),
  `(label "MID" (at 70 50 0) ${font} (uuid "${id()}"))`,
  `(label "MID" (at 76.19 50 180) ${font} (uuid "${id()}"))`,
  placed({ lib: 'Device:R', ref: 'R3', value: '10k', at: [80, 50, 90], fp: 'Resistor_SMD:R_0603_1608Metric', path: [[`/${ROOT}/${BOX_A}`, 'R3'], [`/${ROOT}/${BOX_B}`, 'R5']] }),
  wire(83.81, 50, 90, 50),
  `(hierarchical_label "OUT" (shape output) (at 90 50 0) ${font} (uuid "${id()}"))`,
]);


const lay = (side: 'F' | 'B') => (l: string): string => `"${side}.${l}"`;
const fpText = (side: 'F' | 'B', ref: string, value: string, refAt: string, hideRef = false): string =>
  `(property "Reference" "${ref}" (at ${refAt}) (layer "${side}.SilkS")${hideRef ? ' (hide yes)' : ''} (uuid "${id()}") (effects (font (size 1 1) (thickness 0.15))${side === 'B' ? ' (justify mirror)' : ''}))
   (property "Value" "${value}" (at 0 1.43 0) (layer "${side}.Fab") (uuid "${id()}") (effects (font (size 1 1) (thickness 0.15))))
   (property "Footprint" "" (at 0 0 0) (layer "${side}.Fab") (hide yes) (uuid "${id()}") (effects (font (size 1.27 1.27))))`;

/** A chip resistor or LED: two pads at -0.825 and +0.825. `angle` is the part's; pad angles in a board file include it. */
export function chip(lib: string, ref: string, value: string, at: [number, number, number], side: 'F' | 'B', net1: string, net2: string, refAt = '0 -1.43 0', hideRef = false, more = ''): string {
  const L = lay(side), [x, y, a] = at;
  // On the back KiCad keeps the footprint flipped top to bottom: every local Y negated.
  const f = side === 'B' ? -1 : 1;
  return `(footprint "${lib}" (layer "${side}.Cu") (uuid "${id()}") (at ${x} ${y}${a ? ` ${a}` : ''})
   (descr "chip part") (tags "resistor led") ${fpText(side, ref, value, refAt, hideRef)}
   (path "/${id()}") (sheetname "Root") (sheetfile "demo.kicad_sch") (attr smd)
   (fp_line (start -0.8 ${0.4125 * f}) (end 0.8 ${0.4125 * f}) (stroke (width 0.1) (type solid)) (layer ${L('Fab')}) (uuid "${id()}"))
   (fp_line (start -0.8 ${-0.4125 * f}) (end 0.8 ${-0.4125 * f}) (stroke (width 0.1) (type solid)) (layer ${L('Fab')}) (uuid "${id()}"))
   (fp_rect (start -1.48 ${-0.73 * f}) (end 1.48 ${0.73 * f}) (stroke (width 0.05) (type solid)) (fill none) (layer ${L('CrtYd')}) (uuid "${id()}"))
   (fp_text user "\${REFERENCE}" (at 0 0 ${a}) (layer ${L('Fab')}) (uuid "${id()}") (effects (font (size 0.4 0.4) (thickness 0.06))))
   (pad "1" smd roundrect (at -0.825 0${a ? ` ${a}` : ''}) (size 0.8 0.95) (layers ${L('Cu')} ${L('Paste')} ${L('Mask')}) (roundrect_rratio 0.25) ${net1} (pinfunction "K") (pintype "passive") (uuid "${id()}"))
   (pad "2" smd roundrect (at 0.825 0${a ? ` ${a}` : ''}) (size 0.8 0.95) (layers ${L('Cu')} ${L('Paste')} ${L('Mask')}) (roundrect_rratio 0.25) ${net2} (pinfunction "A") (pintype "passive") (uuid "${id()}"))
   ${more}
   (model "\${KICAD8_3DMODEL_DIR}/Resistor_SMD.3dshapes/R_0603_1608Metric.wrl" (offset (xyz 0 0 0)) (scale (xyz 1 1 1)) (rotate (xyz 0 0 0))))`;
}

/** An 8 pin SOIC as the library has it: pad 1 top left at (-2.475, -1.905), numbers running down the left and up the right. */
function soic(ref: string, at: [number, number, number], side: 'F' | 'B', netOf: (pad: number) => string): string {
  const L = lay(side), [x, y, a] = at, f = side === 'B' ? -1 : 1;
  const pads = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => {
    const px = n <= 4 ? -2.475 : 2.475, py = (n <= 4 ? -1.905 + (n - 1) * 1.27 : 1.905 - (n - 5) * 1.27) * f;
    return `(pad "${n}" smd roundrect (at ${px} ${py}${a ? ` ${a}` : ''}) (size 1.95 0.6) (layers ${L('Cu')} ${L('Paste')} ${L('Mask')}) (roundrect_rratio 0.25) ${netOf(n)} (pinfunction "P${n}") (pintype "${n === 8 || n === 4 ? 'power_in' : 'input'}") (uuid "${id()}"))`;
  });
  return `(footprint "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm" (layer "${side}.Cu") (uuid "${id()}") (at ${x} ${y}${a ? ` ${a}` : ''})
   ${fpText(side, ref, 'LM358', `0 ${-3.4 * f} ${a}`)} (attr smd)
   (fp_poly (pts (xy -2.7 ${-2.465 * f}) (xy -2.94 ${-2.795 * f}) (xy -2.46 ${-2.795 * f})) (stroke (width 0.12) (type solid)) (fill solid) (layer ${L('SilkS')}) (uuid "${id()}"))
   (fp_line (start -1.95 ${2.45 * f}) (end 1.95 ${2.45 * f}) (stroke (width 0.1) (type solid)) (layer ${L('Fab')}) (uuid "${id()}"))
   (fp_line (start -1.95 ${-2.45 * f}) (end 1.95 ${-2.45 * f}) (stroke (width 0.1) (type solid)) (layer ${L('Fab')}) (uuid "${id()}"))
   ${pads.join('\n   ')})`;
}

export const NETS = ['', '+5V', 'GND', 'Net-(D1-A)', '/SIG', '/OUT1', 'unconnected-(U1-P5-Pad5)', 'unconnected-(U1-P6-Pad6)', 'unconnected-(U1-P7-Pad7)'];
const net = (name: string): string => `(net ${NETS.indexOf(name)} "${name}")`;
const u1Net = (pad: number): string => net(['/OUT1', '/OUT1', '/SIG', 'GND', 'unconnected-(U1-P5-Pad5)', 'unconnected-(U1-P6-Pad6)', 'unconnected-(U1-P7-Pad7)', '+5V'][pad - 1]);

export const boardFile = (): string => `(kicad_pcb (version 20240108) (generator "pcbnew") (generator_version "8.0")
 (general (thickness 1.2) (legacy_teardrops no))
 (paper "A4") (title_block (title "Demo board"))
 (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (36 "B.SilkS" user "B.Silkscreen") (37 "F.SilkS" user "F.Silkscreen") (44 "Edge.Cuts" user) (49 "F.Fab" user))
 (setup (pad_to_mask_clearance 0))
 ${NETS.map((n, i) => `(net ${i} "${n}")`).join(' ')}
 ${chip('Resistor_SMD:R_0603_1608Metric', 'R1', '330', [110, 90, 90], 'F', net('+5V'), net('Net-(D1-A)'))}
 ${chip('Resistor_SMD:R_0603_1608Metric', 'R9', '0', [120, 90, 0], 'F', net('GND'), net('GND'), '0 -3 90', false, `(property "LCSC" "C21189" (at 0 0 0) (layer "F.Fab") (hide yes) (uuid "${id()}") (effects (font (size 1 1))))`)}
 ${chip('LED_SMD:LED_0603_1608Metric', 'D1', 'Red', [110, 100, 270], 'B', net('GND'), net('Net-(D1-A)'), '0 1.43 90', true)}
 ${soic('U1', [125, 100, 90], 'B', u1Net)}
 ${soic('U3', [133, 96, 0], 'F', () => '')}
 (footprint "Connector:Jack" (layer "F.Cu") (uuid "${id()}") (at 105 105 180)
   ${fpText('F', 'J1', 'Jack', '0 -3 180')} (attr through_hole)
   (fp_arc (start -1 0) (mid 0 -1) (end 1 0) (stroke (width 0.12) (type solid)) (layer "F.SilkS") (uuid "${id()}"))
   (fp_circle (center 0 0) (end 1.5 0) (stroke (width 0.1) (type solid)) (fill none) (layer "F.Fab") (uuid "${id()}"))
   (pad "1" thru_hole rect (at 0 0 180) (size 1.7 1.7) (drill 1) (layers "*.Cu" "*.Mask") (remove_unused_layers no) ${net('+5V')} (uuid "${id()}"))
   (pad "2" thru_hole oval (at 2.54 0 180) (size 1.2 2.4) (drill oval 0.6 1.6) (layers "*.Cu" "*.Mask") ${net('GND')} (uuid "${id()}"))
   (pad "3" thru_hole circle (at 5.08 0 180) (size 2 2) (drill oval 1.6 0.6) (layers "*.Cu" "*.Mask") ${net('GND')} (uuid "${id()}"))
   (pad "" np_thru_hole circle (at -2.54 0 180) (size 1.1 1.1) (drill 1.1) (layers "*.Cu" "*.Mask") (uuid "${id()}"))
   (pad "" smd rect (at 0 2 180) (size 1 1) (layers "F.Paste") (uuid "${id()}"))
   (pad "4" smd custom (at 0 -2 180) (size 0.5 0.5) (layers "F.Cu" "F.Mask") (options (clearance outline) (anchor rect)) (primitives (gr_poly (pts (xy 0 0) (xy 1 0) (xy 1 1)) (width 0) (fill yes))) (uuid "${id()}")))
 (footprint "MountingHole:MountingHole_3.2mm_M3" (layer "F.Cu") (uuid "${id()}") (at 136 106)
   (property "Reference" "REF**" (at 0 -4 0) (layer "F.SilkS") (hide yes) (uuid "${id()}") (effects (font (size 1 1) (thickness 0.15))))
   (property "Value" "M3" (at 0 4 0) (layer "F.Fab") (uuid "${id()}") (effects (font (size 1 1) (thickness 0.15))))
   (attr exclude_from_pos_files exclude_from_bom)
   (pad "" np_thru_hole circle (at 0 0) (size 3.2 3.2) (drill 3.2) (layers "*.Cu" "*.Mask") (uuid "${id()}")))
 (gr_line (start 100 80) (end 138 80) (stroke (width 0.1) (type default)) (layer "Edge.Cuts") (uuid "${id()}"))
 (gr_arc (start 138 80) (mid 139.414214 80.585786) (end 140 82) (stroke (width 0.1) (type default)) (layer "Edge.Cuts") (uuid "${id()}"))
 (gr_line (start 140 82) (end 140 110) (stroke (width 0.1) (type default)) (layer "Edge.Cuts") (uuid "${id()}"))
 (gr_line (start 100 110) (end 140 110) (stroke (width 0.1) (type default)) (layer "Edge.Cuts") (uuid "${id()}"))
 (gr_line (start 100 110) (end 100 80) (stroke (width 0.1) (type default)) (layer "Edge.Cuts") (uuid "${id()}"))
 (gr_circle (center 130 85) (end 132 85) (stroke (width 0.1) (type default)) (fill none) (layer "Edge.Cuts") (uuid "${id()}"))
 (gr_text "Demo v1" (at 120 108 0) (layer "F.SilkS") (uuid "${id()}") (effects (font (size 1.5 1.5) (thickness 0.2))))
 (gr_rect (start 101 81) (end 104 83) (stroke (width 0.15) (type default)) (fill none) (layer "B.SilkS") (uuid "${id()}"))
 (gr_line (start 0 0) (end 5 5) (stroke (width 0.1) (type default)) (layer "Cmts.User") (uuid "${id()}"))
 (segment (start 110 89.175) (end 110 85) (width 0.4) (layer "F.Cu") (net 1) (uuid "${id()}"))
 (segment (start 110 85) (end 105 85) (width 0.4) (layer "F.Cu") (net 1) (uuid "${id()}"))
 (segment (start 110 90.825) (end 110 95) (width 0.25) (layer "F.Cu") (net 3) (uuid "${id()}"))
 (arc (start 110 95) (mid 110.292893 95.707107) (end 111 96) (width 0.25) (layer "F.Cu") (net 3) (uuid "${id()}"))
 (segment (start 111 96) (end 112 96) (width 0.25) (layer "In1.Cu") (net 3) (uuid "${id()}"))
 (via (at 111 96) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 3) (uuid "${id()}"))
 (via blind (at 115 96) (size 0.45) (drill 0.2) (layers "F.Cu" "In1.Cu") (net 2) (uuid "${id()}"))
 (zone (net 2) (net_name "GND") (layers "F&B.Cu") (uuid "${id()}") (hatch edge 0.5) (priority 1)
   (connect_pads yes (clearance 0.3)) (min_thickness 0.25) (filled_areas_thickness no)
   (fill yes (thermal_gap 0.5) (thermal_bridge_width 0.5))
   (polygon (pts (xy 100 80) (xy 140 80) (xy 140 110) (xy 100 110)))
   (filled_polygon (layer "F.Cu") (pts (xy 100.5 80.5) (xy 139.5 80.5) (xy 139.5 109.5))))
 (zone (net 1) (net_name "+5V") (layer "B.Cu") (uuid "${id()}") (hatch edge 0.5)
   (connect_pads (clearance 0.2)) (min_thickness 0.25) (fill yes (thermal_gap 0.5) (thermal_bridge_width 0.5))
   (polygon (pts (xy 102 82) (xy 108 82) (xy 108 88) (xy 102 88))))
 (zone (net 0) (net_name "") (layers "F.Cu" "B.Cu") (uuid "${id()}") (name "antenna") (hatch full 0.5)
   (connect_pads (clearance 0)) (min_thickness 0.25)
   (keepout (tracks not_allowed) (vias not_allowed) (pads allowed) (copperpour not_allowed) (footprints allowed))
   (fill (thermal_gap 0.5) (thermal_bridge_width 0.5))
   (polygon (pts (xy 134 100) (xy 139 100) (xy 139 104) (xy 134 104))))
)
`;

export const PRO = JSON.stringify({ board: { design_settings: { rules: { min_clearance: 0.15, min_track_width: 0.15, min_via_annular_width: 0.1, min_through_hole_diameter: 0.25, min_hole_to_hole: 0.3, min_copper_edge_clearance: 0.4 } } }, net_settings: { classes: [{ name: 'Default', clearance: 0.18, track_width: 0.3, via_diameter: 0.7, via_drill: 0.35 }] } });


/** The files of the design, as they would lie in a folder. */
export function kicadDemo(): { name: string; text: string }[] {
  restart();
  return [{ name: 'demo.kicad_pro', text: PRO }, { name: 'demo.kicad_sch', text: rootSheet() }, { name: 'driver.kicad_sch', text: driverSheet() }, { name: 'demo.kicad_pcb', text: boardFile() }];
}

/** A symbol library of three symbols, one derived from another, and a footprint file. */
export function kicadParts(): { name: string; text: string }[] {
  restart();
  const lib = `(kicad_symbol_lib (version 20231120) (generator "kicad_symbol_editor") (generator_version "8.0")
    ${LIB.OPAMP.replace('"Amplifier_Operational:LM358"', '"LM358"')}
    (symbol "LM2904" (extends "LM358") (property "Reference" "U" (at 0 5.08 0) ${font}) (property "Value" "LM2904" (at 0 -5.08 0) ${font})
      (property "Footprint" "MyLib:Custom_SO8" (at 0 0 0) ${off}) (property "Description" "Dual op-amp for cars" (at 0 0 0) ${off}))
    ${LIB.R.replace('"Device:R"', '"R"')})`;
  const mod = `(footprint "Custom_SO8" (version 20240108) (generator "pcbnew") (generator_version "8.0") (layer "F.Cu")
    (property "Reference" "REF**" (at 0 -3.4 0) (layer "F.SilkS") (uuid "${id()}") (effects (font (size 1 1) (thickness 0.15))))
    (property "Value" "Custom_SO8" (at 0 3.4 0) (layer "F.Fab") (uuid "${id()}") (effects (font (size 1 1) (thickness 0.15))))
    (attr smd)
    (fp_rect (start -1.95 -2.45) (end 1.95 2.45) (stroke (width 0.1) (type solid)) (fill none) (layer "F.Fab") (uuid "${id()}"))
    (pad "1" smd rect (at -2.475 -1.905) (size 1.95 0.6) (layers "F.Cu" "F.Paste" "F.Mask") (uuid "${id()}"))
    (pad "2" smd rect (at 2.475 1.905 45) (size 1.95 0.6) (layers "F.Cu" "F.Paste" "F.Mask") (uuid "${id()}")))`;
  return [{ name: 'Op.kicad_sym', text: lib }, { name: 'Custom_SO8.kicad_mod', text: mod }];
}
