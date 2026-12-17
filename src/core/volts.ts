// The voltage of a supply, as far as its name says it.
import { isGroundNetName } from './build';

/** Voltage a net name states: "+3V3" 3.3, "-12V" -12, "VBUS" 5, "5V0" 5. Null when it says nothing. */
export function voltsFromNet(name: string): number | null {
  if (isGroundNetName(name)) return 0;
  let m = /(?:^|[^A-Z0-9])(\d{1,2})V(\d{1,2})?(?![A-Z0-9])/i.exec(name);
  if (m) return Number(`${m[1]}.${m[2] ?? 0}`) * (name.startsWith('-') ? -1 : 1);
  m = /^V(?:BUS|USB)\d*$/i.exec(name);
  return m ? 5 : null;
}
