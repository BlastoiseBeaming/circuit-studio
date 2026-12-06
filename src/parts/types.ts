// Common shape for anything that can search a supplier's catalogue.
import type { FootprintDef, PartInfo, SymbolDef } from '../core/types';

export interface PartResult extends PartInfo {
  /** Stable id within the provider, e.g. the LCSC number "C25804". */
  id: string;
  category?: string;
  /** Extra parameters worth showing: resistance, tolerance, voltage ... */
  attributes?: Record<string, string>;
  image?: string;
  /** True when this provider can also supply a symbol and footprint for the part. */
  hasCad?: boolean;
}

export interface SearchOpts {
  limit?: number;
  inStockOnly?: boolean;
  /** Restrict to JLCPCB basic parts where the provider knows about them. */
  basicOnly?: boolean;
  /** Package filter such as "0603" or "SOIC-8". */
  package?: string;
  /** What the part is, when known, so a bare "100" can be read as 100 ohms. */
  kind?: 'resistor' | 'capacitor';
}

export interface PartsProvider {
  id: string;
  name: string;
  /** True when the user must supply their own API key in Settings. */
  needsKey: boolean;
  search(query: string, opts?: SearchOpts): Promise<PartResult[]>;
}

/** A supplier part turned into library definitions ready to place. */
export interface CadPart {
  symbol: SymbolDef;
  footprint: FootprintDef;
  part: PartInfo;
  /** Things the conversion approximated or dropped, worth showing before the part is placed. */
  warnings?: string[];
}
