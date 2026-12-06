// A small RS-274X (Gerber X2) writer. It knows nothing about boards: callers
// hand it shapes in fabrication coordinates (mm, Y up) and it takes care of
// number formatting, the aperture dictionary, aperture macros, interpolation
// modes, regions and polarity.
//
// Output is millimetres, absolute, leading zeros omitted, 4 integer and 6
// decimal digits (FSLAX46Y46), arcs in multi-quadrant mode (G75).

export const GENERATOR = 'CircuitStudio';
export const GENERATOR_VERSION = '0.1.0';

export interface GerberHeader {
  /** X2 .FileFunction value, e.g. "Copper,L1,Top". */
  fileFunction: string;
  /** X2 .FilePolarity value. */
  polarity: 'Positive' | 'Negative';
  /** Free text for a G04 comment line. */
  comment?: string;
}

/** Aperture macros, written the way KiCad writes them so every CAM tool has seen them before. */
const MACROS: Record<string, string> = {
  // $1 corner radius, $2..$9 the four corners of the inner rectangle.
  RoundRect: [
    '0 Rectangle with rounded corners*',
    '0 $1 corner radius*',
    '0 $2 $3 $4 $5 $6 $7 $8 $9 X,Y of the 4 corners of the inner rectangle*',
    '4,1,4,$2,$3,$4,$5,$6,$7,$8,$9,$2,$3,0*',
    '1,1,$1+$1,$2,$3*',
    '1,1,$1+$1,$4,$5*',
    '1,1,$1+$1,$6,$7*',
    '1,1,$1+$1,$8,$9*',
    '20,1,$1+$1,$2,$3,$4,$5,0*',
    '20,1,$1+$1,$4,$5,$6,$7,0*',
    '20,1,$1+$1,$6,$7,$8,$9,0*',
    '20,1,$1+$1,$8,$9,$2,$3,0*',
  ].join('\n'),
  // $1 width, $2 $3 and $4 $5 the centres of the two round ends.
  HorizOval: [
    '0 Thick line with rounded ends*',
    '0 $1 width*',
    '0 $2 $3 X,Y of the first end, $4 $5 X,Y of the second end*',
    '20,1,$1,$2,$3,$4,$5,0*',
    '1,1,$1,$2,$3*',
    '1,1,$1,$4,$5*',
  ].join('\n'),
  // $1 length, $2 width, $3 rotation in degrees counter-clockwise.
  RotRect: [
    '0 Rectangle centred on the origin, with rotation*',
    '0 $1 length*',
    '0 $2 width*',
    '0 $3 rotation in degrees counter-clockwise*',
    '21,1,$1,$2,0,0,$3*',
  ].join('\n'),
};

export type MacroName = 'RoundRect' | 'HorizOval' | 'RotRect';

/** Coordinate in the file's fixed-point format (nanometres as an integer). */
const nm = (v: number): number => {
  const n = Math.round(v * 1e6);
  return n === 0 ? 0 : n; // no negative zero
};
/** Aperture dimension: plain decimal, never exponent notation. */
const dim = (v: number): string => {
  const s = v.toFixed(6);
  return s === '-0.000000' ? '0.000000' : s;
};

export class GerberWriter {
  private readonly usedMacros: MacroName[] = [];
  private readonly apertureCodes = new Map<string, number>();
  private readonly apertureDefs: string[] = [];
  private readonly body: string[] = [];
  private nextCode = 10;
  private currentAperture = 0;
  /** The header selects linear interpolation, so that is the starting mode. */
  private mode: 'G01' | 'G02' | 'G03' = 'G01';
  private dark = true;
  /** Current point in nanometres, or null before the first move. */
  private at: [number, number] | null = null;
  /** True when the current point was reached by a draw or move with the current aperture. */
  private chained = false;
  /** Number of image objects written (flashes, draws, regions). */
  objects = 0;

  // ------------------------------------------------------------ apertures

  private aperture(template: string): number {
    let code = this.apertureCodes.get(template);
    if (code === undefined) {
      code = this.nextCode++;
      this.apertureCodes.set(template, code);
      this.apertureDefs.push(`%ADD${code}${template}*%`);
    }
    return code;
  }

  circle(diameter: number): number {
    return this.aperture(`C,${dim(diameter)}`);
  }

  rect(w: number, h: number): number {
    return this.aperture(`R,${dim(w)}X${dim(h)}`);
  }

  obround(w: number, h: number): number {
    return this.aperture(`O,${dim(w)}X${dim(h)}`);
  }

  macro(name: MacroName, params: number[]): number {
    if (!this.usedMacros.includes(name)) this.usedMacros.push(name);
    return this.aperture(`${name},${params.map(dim).join('X')}`);
  }

  // -------------------------------------------------------------- drawing

  private select(code: number): void {
    if (this.currentAperture === code) return;
    this.body.push(`D${code}*`);
    this.currentAperture = code;
    this.chained = false;
  }

  private setMode(mode: 'G01' | 'G02' | 'G03'): void {
    if (this.mode === mode) return;
    this.body.push(`${mode}*`);
    this.mode = mode;
  }

  private moveTo(x: number, y: number): void {
    this.body.push(`X${x}Y${y}D02*`);
    this.at = [x, y];
  }

  private isAt(x: number, y: number): boolean {
    return !!this.at && this.at[0] === x && this.at[1] === y;
  }

  /** Dark (normal) or clear (erasing) polarity for what follows. */
  polarity(dark: boolean): void {
    if (this.dark === dark) return;
    this.body.push(dark ? '%LPD*%' : '%LPC*%');
    this.dark = dark;
    this.chained = false;
  }

  flash(code: number, x: number, y: number): void {
    this.select(code);
    const fx = nm(x);
    const fy = nm(y);
    this.body.push(`X${fx}Y${fy}D03*`);
    this.at = [fx, fy];
    this.chained = false;
    this.objects++;
  }

  /** Straight stroke with a round aperture. A stroke of no length becomes a flash. */
  line(code: number, x1: number, y1: number, x2: number, y2: number): void {
    const ax = nm(x1), ay = nm(y1), bx = nm(x2), by = nm(y2);
    if (ax === bx && ay === by) {
      this.flash(code, x1, y1);
      return;
    }
    this.select(code);
    if (!(this.chained && this.isAt(ax, ay))) this.moveTo(ax, ay);
    this.setMode('G01');
    this.body.push(`X${bx}Y${by}D01*`);
    this.at = [bx, by];
    this.chained = true;
    this.objects++;
  }

  /** Open or closed polyline (flat x,y array). */
  polyline(code: number, pts: number[], closed = false): void {
    const n = pts.length / 2;
    if (n < 1) return;
    if (n === 1) {
      this.flash(code, pts[0], pts[1]);
      return;
    }
    for (let i = 0; i + 1 < n; i++) this.line(code, pts[i * 2], pts[i * 2 + 1], pts[i * 2 + 2], pts[i * 2 + 3]);
    if (closed && n > 2) this.line(code, pts[n * 2 - 2], pts[n * 2 - 1], pts[0], pts[1]);
  }

  /**
   * Circular arc stroke from (x1,y1) to (x2,y2) about (cx,cy).
   * `sweep` is the arc's angle in radians (0 < sweep <= 2 pi). It is needed
   * because identical end points mean a full circle in Gerber, which a very
   * short arc must not turn into by accident.
   */
  arc(code: number, x1: number, y1: number, x2: number, y2: number, cx: number, cy: number, clockwise: boolean, sweep: number): void {
    const ax = nm(x1), ay = nm(y1), bx = nm(x2), by = nm(y2);
    const i = nm(cx) - ax;
    const j = nm(cy) - ay;
    const tiny = ax === bx && ay === by && sweep < Math.PI;
    if (tiny || (i === 0 && j === 0)) {
      this.line(code, x1, y1, x2, y2);
      return;
    }
    this.select(code);
    if (!(this.chained && this.isAt(ax, ay))) this.moveTo(ax, ay);
    this.setMode(clockwise ? 'G02' : 'G03');
    this.body.push(`X${bx}Y${by}I${i}J${j}D01*`);
    this.at = [bx, by];
    this.chained = true;
    this.objects++;
  }

  /** Full circle stroke of radius r. */
  ring(code: number, cx: number, cy: number, r: number): void {
    this.arc(code, cx + r, cy, cx + r, cy, cx, cy, false, Math.PI * 2);
  }

  /** Filled polygon (flat x,y array, implicitly closed). */
  region(pts: number[]): void {
    const ring: [number, number][] = [];
    for (let i = 0; i + 1 < pts.length; i += 2) {
      const p: [number, number] = [nm(pts[i]), nm(pts[i + 1])];
      const last = ring[ring.length - 1];
      if (!last || last[0] !== p[0] || last[1] !== p[1]) ring.push(p);
    }
    while (ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1]) ring.pop();
    if (ring.length < 3) return;
    this.body.push('G36*');
    this.moveTo(ring[0][0], ring[0][1]);
    this.setMode('G01');
    for (let i = 1; i < ring.length; i++) this.body.push(`X${ring[i][0]}Y${ring[i][1]}D01*`);
    this.body.push(`X${ring[0][0]}Y${ring[0][1]}D01*`);
    this.body.push('G37*');
    this.at = [ring[0][0], ring[0][1]];
    this.chained = false;
    this.objects++;
  }

  // --------------------------------------------------------------- output

  toString(header: GerberHeader): string {
    const out: string[] = [
      `%TF.GenerationSoftware,${GENERATOR},${GENERATOR},${GENERATOR_VERSION}*%`,
      '%TF.SameCoordinates,Original*%',
      `%TF.FileFunction,${header.fileFunction}*%`,
      `%TF.FilePolarity,${header.polarity}*%`,
      '%FSLAX46Y46*%',
      '%MOMM*%',
    ];
    // Comments stay plain ASCII and must not contain the block delimiters.
    if (header.comment) out.push(`G04 ${header.comment.replace(/[^\x20-\x7e]|[*%]/g, '?')}*`);
    out.push('%LPD*%', 'G01*', 'G75*');
    for (const name of this.usedMacros) out.push(`%AM${name}*\n${MACROS[name]}%`);
    out.push(...this.apertureDefs);
    out.push(...this.body);
    out.push('M02*');
    return out.join('\n') + '\n';
  }
}
