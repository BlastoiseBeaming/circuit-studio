// What a piece of copper carries without getting warm: a track by IPC-2221, a via by the wall of
// its hole, and the short neck a track makes where it ends on a pad by the heat it loses into the pad.
//
// Everything is in amperes at a given rise above the board, so that pieces side by side can be
// added up and pieces in a row compared.
import type { CopperLayer, DesignRules } from './types';

/** A track may get this much warmer than the board in normal use, C. */
export const RISE = 20;
/** The wall of a plated hole is at least this thick, mm, whatever the foil is. */
export const PLATING = 0.018;
/** IPC-2221: a layer inside the board gets rid of half the heat of one outside. */
const OUTER = 0.048, INNER = 0.024;
const MIL = 0.0254;
/** One ounce of copper per square foot, in mils of thickness. */
const OUNCE = 1.378;

/**
 * Width a track needs for a current, mm (IPC-2221): `rise` degrees above the board, copper of `oz`
 * ounces, on an outside layer or inside the board.
 */
export const widthForCurrent = (amps: number, rise = 10, oz = 1, inner = false): number => ((amps / ((inner ? INNER : OUTER) * rise ** 0.44)) ** (1 / 0.725) / (oz * OUNCE)) * MIL;

/** The other way round: the current a track of this width carries, A. */
export const ampsForWidth = (width: number, rise = RISE, oz = 1, inner = false): number => (inner ? INNER : OUTER) * rise ** 0.44 * ((width / MIL) * oz * OUNCE) ** 0.725;

/** What one via carries, A: the wall of its hole is all the copper there is. */
export const viaAmps = (drill: number, rise = RISE): number => OUTER * rise ** 0.44 * ((Math.PI * drill * PLATING) / (MIL * MIL)) ** 0.725;

/** Heat conducted by copper, W/(m K), and what it resists a current with, ohm m. */
const CONDUCTS = 385, RESISTS = 1.72e-8;

/**
 * A piece of track that ends on a pad loses its heat along itself into the pad, whatever the air
 * takes: with a current I, a length L and a cross-section A its far end is I²ρL²/(2kA²) warmer than
 * the pad. What it carries by that, A. A piece between two pads cools at both ends: `ends` 2.
 */
export const neckAmps = (width: number, length: number, rise = RISE, oz = 1, ends = 1): number => ((width * oz * OUNCE * MIL) / Math.max(length, 0.05)) * Math.sqrt((2 * CONDUCTS * rise) / RESISTS) * 1e-3 * ends;

/** Copper of the board's layers, in ounces: what was set, else one ounce outside and half an ounce inside, the usual. */
export const copperOf = (rules: Pick<DesignRules, 'copperOz' | 'innerCopperOz'>): { outer: number; inner: number } => ({ outer: rules.copperOz ?? 1, inner: rules.innerCopperOz ?? 0.5 });

export const isInner = (layer: CopperLayer): boolean => layer.startsWith('In');

/** What a track of this width carries on this layer of this board, A. */
export const trackAmps = (rules: Pick<DesignRules, 'copperOz' | 'innerCopperOz'>, layer: CopperLayer, width: number, rise = RISE): number => {
  const cu = copperOf(rules), inner = isInner(layer);
  return ampsForWidth(width, rise, inner ? cu.inner : cu.outer, inner);
};

/** What a piece of track resists a current with, in ohms: its length over its cross-section. */
export const trackOhms = (rules: Pick<DesignRules, 'copperOz' | 'innerCopperOz'>, layer: CopperLayer, width: number, length: number): number => {
  const cu = copperOf(rules);
  return (RESISTS * length * 1e-3) / (width * (isInner(layer) ? cu.inner : cu.outer) * OUNCE * MIL * 1e-6);
};

/** And a via through a board so thick, mm: the wall of its hole is all the copper there is. */
export const viaOhms = (drill: number, thickness: number): number => (RESISTS * thickness * 1e-3) / (Math.PI * drill * PLATING * 1e-6);

/** And the width a current needs there, mm. */
export const widthOn = (rules: Pick<DesignRules, 'copperOz' | 'innerCopperOz'>, layer: CopperLayer, amps: number, rise = RISE): number => {
  const cu = copperOf(rules), inner = isInner(layer);
  return widthForCurrent(amps, rise, inner ? cu.inner : cu.outer, inner);
};
