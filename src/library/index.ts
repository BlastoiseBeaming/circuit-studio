// The parts catalog shown in the library panel, plus lookup helpers that
// resolve a symbol / footprint id against the project first and the built-in
// library second.
import type { FootprintDef, Project, SymbolDef } from '../core/types';
import { builtinFootprints, getBuiltinFootprint, POWER_INDUCTORS } from './footprints';
import { builtinSymbols, getBuiltinSymbol, GROUND_NETS, POWER_NETS } from './symbols';

export interface Device {
  id: string;
  name: string;
  category: string;
  symbolId: string;
  footprintId?: string;
  value?: string;
  description?: string;
  keywords?: string[];
  /** Footprints commonly used with this device, offered first in the picker. */
  footprints?: string[];
}

const CHIP_SIZES = ['0402', '0603', '0805', '1206'];
const chipList = (k: string, extra: string[] = []) => [...CHIP_SIZES.map((s) => `${k}_${s}`), ...extra];

function buildDevices(): Device[] {
  const d: Device[] = [
    { id: 'R', name: 'Resistor', category: 'Passive', symbolId: 'R', footprintId: 'R_0603', value: '10k', footprints: chipList('R', ['R_1210', 'R_2512', 'R_Axial_P10.16']) },
    { id: 'C', name: 'Capacitor', category: 'Passive', symbolId: 'C', footprintId: 'C_0603', value: '100n', footprints: chipList('C', ['C_1210']) },
    { id: 'CP', name: 'Capacitor, polarized', category: 'Passive', symbolId: 'CP', footprintId: 'CP_Radial_D5_P2', value: '10u', footprints: ['CP_Radial_D5_P2', 'CP_Radial_D6.3_P2.5', 'CP_Radial_D8_P3.5', 'CP_Radial_D10_P5', 'C_1206', 'C_1210'] },
    { id: 'L', name: 'Inductor', category: 'Passive', symbolId: 'L', footprintId: 'L_1210', value: '10u', footprints: ['L_0603', 'L_0805', 'L_1206', 'L_1210', ...POWER_INDUCTORS] },
    { id: 'L_Power', name: 'Power inductor', category: 'Passive', symbolId: 'L', footprintId: 'L_Power_4.0x4.0', value: '4.7u', description: 'Coil for a switching supply. Pick the size by its current: the saturation current has to be above the peak current of the converter', footprints: [...POWER_INDUCTORS] },
    { id: 'FB', name: 'Ferrite bead', category: 'Passive', symbolId: 'FB', footprintId: 'L_0603', value: '600R@100MHz', footprints: ['L_0603', 'L_0805'] },
    { id: 'F', name: 'Fuse', category: 'Passive', symbolId: 'F', footprintId: 'R_1206', value: '500mA', footprints: ['R_0805', 'R_1206'] },
    { id: 'Crystal', name: 'Crystal, 2 pin', category: 'Passive', symbolId: 'Crystal', footprintId: 'Crystal_HC49', value: '12MHz' },
    { id: 'Crystal_GND24', name: 'Crystal, 4 pad SMD', category: 'Passive', symbolId: 'Crystal_GND24', footprintId: 'Crystal_SMD_3225-4Pin', value: '12MHz' },

    { id: 'D', name: 'Diode', category: 'Diode / LED', symbolId: 'D', footprintId: 'D_SOD-123', value: '1N4148W', footprints: ['D_SOD-323', 'D_SOD-123', 'D_SMA', 'D_SMB'] },
    { id: 'D_Schottky', name: 'Diode, Schottky', category: 'Diode / LED', symbolId: 'D_Schottky', footprintId: 'D_SMA', value: 'SS14', footprints: ['D_SOD-323', 'D_SOD-123', 'D_SMA', 'D_SMB'] },
    { id: 'D_Zener', name: 'Diode, Zener', category: 'Diode / LED', symbolId: 'D_Zener', footprintId: 'D_SOD-123', value: '3V3', footprints: ['D_SOD-323', 'D_SOD-123'] },
    { id: 'LED', name: 'LED', category: 'Diode / LED', symbolId: 'LED', footprintId: 'LED_0603', value: 'Red', footprints: ['LED_0603', 'LED_0805', 'LED_1206', 'LED_D3mm', 'LED_D5mm'] },

    { id: 'Q_NPN_BEC', name: 'NPN transistor, SOT-23', category: 'Transistor', symbolId: 'Q_NPN_BEC', footprintId: 'SOT-23', value: 'MMBT3904' },
    { id: 'Q_PNP_BEC', name: 'PNP transistor, SOT-23', category: 'Transistor', symbolId: 'Q_PNP_BEC', footprintId: 'SOT-23', value: 'MMBT3906' },
    { id: 'Q_NPN_EBC', name: 'NPN transistor, TO-92', category: 'Transistor', symbolId: 'Q_NPN_EBC', footprintId: 'TO-92', value: '2N3904' },
    { id: 'Q_PNP_EBC', name: 'PNP transistor, TO-92', category: 'Transistor', symbolId: 'Q_PNP_EBC', footprintId: 'TO-92', value: '2N3906' },
    { id: 'Q_NMOS_GSD', name: 'N-channel MOSFET, SOT-23', category: 'Transistor', symbolId: 'Q_NMOS_GSD', footprintId: 'SOT-23', value: '2N7002' },
    { id: 'Q_PMOS_GSD', name: 'P-channel MOSFET, SOT-23', category: 'Transistor', symbolId: 'Q_PMOS_GSD', footprintId: 'SOT-23', value: 'AO3401A' },
    { id: 'Q_NMOS_GDS', name: 'N-channel MOSFET, TO-220', category: 'Transistor', symbolId: 'Q_NMOS_GDS', footprintId: 'TO-220-3', value: 'IRLZ44N' },

    { id: 'RP2040', name: 'RP2040 microcontroller', category: 'IC', symbolId: 'RP2040', footprintId: 'QFN-56_7x7_P0.4_EP3.2', value: 'RP2040' },
    { id: 'W25Q_Flash', name: 'W25Q SPI flash', category: 'IC', symbolId: 'W25Q_Flash', footprintId: 'SOIC-8', value: 'W25Q16JVSSIQ' },
    { id: 'NE555', name: '555 timer', category: 'IC', symbolId: 'NE555', footprintId: 'SOIC-8', value: 'NE555', footprints: ['SOIC-8', 'DIP-8'] },
    { id: 'LM358', name: 'Dual op-amp (LM358 pinout)', category: 'IC', symbolId: 'LM358', footprintId: 'SOIC-8', value: 'LM358', footprints: ['SOIC-8', 'DIP-8', 'TSSOP-8'] },
    { id: 'Opamp_SOT23-5', name: 'Op-amp, single, SOT-23-5', category: 'IC', symbolId: 'Opamp_SOT23-5', footprintId: 'SOT-23-5', value: 'MCP6001' },
    { id: 'Opamp_SOIC8', name: 'Op-amp, single, 8-pin', category: 'IC', symbolId: 'Opamp_SOIC8', footprintId: 'SOIC-8', value: 'TL071', footprints: ['SOIC-8', 'DIP-8'] },
    { id: 'Regulator_SOT223', name: 'Regulator, SOT-223 (AMS1117)', category: 'IC', symbolId: 'Regulator_SOT223', footprintId: 'SOT-223', value: 'AMS1117-3.3' },
    { id: 'Regulator_SOT23-5', name: 'LDO, SOT-23-5 (AP2112K)', category: 'IC', symbolId: 'Regulator_SOT23-5', footprintId: 'SOT-23-5', value: 'AP2112K-3.3' },
    { id: 'Regulator_TO220', name: 'Regulator, TO-220 (78xx)', category: 'IC', symbolId: 'Regulator_TO220', footprintId: 'TO-220-3', value: 'L7805' },

    { id: 'SW_Push', name: 'Push button', category: 'Electromechanical', symbolId: 'SW_Push', footprintId: 'SW_Tactile_6mm', value: 'SW_Push' },
    { id: 'TestPoint', name: 'Test point', category: 'Mechanical', symbolId: 'TestPoint', footprintId: 'PinHeader_1x01_P2.54', value: 'TP' },
    { id: 'MountingHole', name: 'Mounting hole', category: 'Mechanical', symbolId: 'MountingHole', footprintId: 'MountingHole_3.2mm_M3', value: 'M3', footprints: ['MountingHole_2.2mm_M2', 'MountingHole_2.7mm_M2.5', 'MountingHole_3.2mm_M3', 'MountingHole_4.3mm_M4'] },
  ];
  for (const n of [1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20]) {
    const cc = String(n).padStart(2, '0');
    const fps = [`PinHeader_1x${cc}_P2.54`];
    if (n >= 2 && n <= 4) fps.push(`TerminalBlock_1x${cc}_P5.08`);
    d.push({ id: `Conn_01x${cc}`, name: `Connector 1x${n}`, category: 'Connector', symbolId: `Conn_01x${cc}`, footprintId: fps[0], value: `Conn_1x${cc}`, footprints: fps });
  }
  for (const n of [2, 3, 4, 5, 6, 8, 10, 13, 20]) {
    const cc = String(n).padStart(2, '0');
    d.push({ id: `Conn_02x${cc}`, name: `Connector 2x${n}`, category: 'Connector', symbolId: `Conn_02x${cc}`, footprintId: `PinHeader_2x${cc}_P2.54`, value: `Conn_2x${cc}` });
  }
  for (const net of [...GROUND_NETS, ...POWER_NETS]) {
    d.push({ id: `PWR:${net}`, name: net, category: 'Power', symbolId: `PWR:${net}`, value: net, description: `Power port: joins the ${net} net` });
  }
  const syms = builtinSymbols();
  return d.map((dev) => ({ ...dev, description: dev.description ?? syms[dev.symbolId]?.description, keywords: syms[dev.symbolId]?.keywords }));
}

let devices: Device[] | null = null;
export function libraryDevices(): Device[] {
  return (devices ??= buildDevices());
}

export function searchDevices(query: string): Device[] {
  const q = query.trim().toLowerCase();
  const all = libraryDevices();
  if (!q) return all;
  const terms = q.split(/\s+/);
  return all.filter((dev) => {
    const hay = `${dev.name} ${dev.id} ${dev.value ?? ''} ${dev.category} ${dev.description ?? ''} ${(dev.keywords ?? []).join(' ')}`.toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
}

export function findSymbol(project: Pick<Project, 'symbols'> | null, id: string | undefined): SymbolDef | undefined {
  if (!id) return undefined;
  return project?.symbols[id] ?? getBuiltinSymbol(id);
}

export function findFootprint(project: Pick<Project, 'footprints'> | null, id: string | undefined): FootprintDef | undefined {
  if (!id) return undefined;
  return project?.footprints[id] ?? getBuiltinFootprint(id);
}

/** Every footprint available: the project's own plus the built-in set. */
export function allFootprints(project: Pick<Project, 'footprints'> | null): FootprintDef[] {
  const map = new Map<string, FootprintDef>();
  for (const f of Object.values(builtinFootprints())) map.set(f.id, f);
  for (const f of Object.values(project?.footprints ?? {})) map.set(f.id, f);
  return [...map.values()];
}

/** Copy the definitions a component needs into the project so the file stands alone. */
export function embedDefs(draft: Project, symbolId?: string, footprintId?: string): void {
  if (symbolId && !draft.symbols[symbolId]) {
    const s = getBuiltinSymbol(symbolId);
    if (s) draft.symbols[symbolId] = s;
  }
  if (footprintId && !draft.footprints[footprintId]) {
    const f = getBuiltinFootprint(footprintId);
    if (f) draft.footprints[footprintId] = f;
  }
}

export { builtinFootprints, getBuiltinFootprint, builtinSymbols, getBuiltinSymbol, POWER_NETS, GROUND_NETS };
