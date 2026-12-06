// Layer list, colours and draw order for the board editor.
import type { BoardLayer, CopperLayer } from '../core/types';

export interface LayerInfo {
  id: BoardLayer;
  label: string;
  color: string;
  copper: boolean;
}

export const LAYER_COLORS: Record<BoardLayer, string> = {
  'F.Cu': '#d2463f',
  'In1.Cu': '#3fae6a',
  'In2.Cu': '#b05ad0',
  'B.Cu': '#3f73e0',
  'F.SilkS': '#ecece4',
  'B.SilkS': '#a9a1e6',
  'F.Mask': '#8a3a6a',
  'B.Mask': '#3a8a7a',
  'F.Paste': '#9aa0aa',
  'B.Paste': '#6a7080',
  'F.Fab': '#8d949f',
  'B.Fab': '#6b7280',
  'F.CrtYd': '#d05ad0',
  'B.CrtYd': '#4fc8c0',
  'Edge.Cuts': '#e8d44d',
};

export const THRU_PAD_COLOR = '#d4a72c';

export function editorLayers(copperCount: 2 | 4): LayerInfo[] {
  const cu: CopperLayer[] = copperCount === 4 ? ['F.Cu', 'In1.Cu', 'In2.Cu', 'B.Cu'] : ['F.Cu', 'B.Cu'];
  const names: Partial<Record<BoardLayer, string>> = {
    'F.Cu': 'Top copper', 'B.Cu': 'Bottom copper', 'In1.Cu': 'Inner 1', 'In2.Cu': 'Inner 2',
    'F.SilkS': 'Top silkscreen', 'B.SilkS': 'Bottom silkscreen', 'F.Fab': 'Top fab', 'B.Fab': 'Bottom fab',
    'F.CrtYd': 'Top courtyard', 'B.CrtYd': 'Bottom courtyard', 'Edge.Cuts': 'Board edge',
  };
  const rest: BoardLayer[] = ['F.SilkS', 'B.SilkS', 'F.CrtYd', 'B.CrtYd', 'F.Fab', 'B.Fab', 'Edge.Cuts'];
  return [...cu, ...rest].map((id) => ({ id, label: names[id] ?? id, color: LAYER_COLORS[id], copper: id.endsWith('.Cu') }));
}

/** Copper layers from the bottom of the stack to the top, with the active one drawn last. */
export function copperDrawOrder(copperCount: 2 | 4, active: CopperLayer): CopperLayer[] {
  const all: CopperLayer[] = copperCount === 4 ? ['B.Cu', 'In2.Cu', 'In1.Cu', 'F.Cu'] : ['B.Cu', 'F.Cu'];
  return [...all.filter((l) => l !== active), active].filter((l) => all.includes(l));
}

export const GRIDS = [0.05, 0.1, 0.25, 0.5, 1, 1.27, 2.54];
