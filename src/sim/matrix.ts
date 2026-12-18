// Sparse LU factorisation for the simulator. The pattern of a circuit's matrix
// never changes while it is simulated, only the numbers do. So a good order of
// elimination is worked out once, with the numbers at hand, and used again for
// every step until it no longer suits them.

/** Pivots smaller than this fraction of the largest candidate in their column are passed over. */
const THRESHOLD = 0.05;

export class Matrix {
  private slots = new Map<number, number>();
  private rows: number[] = [];
  private cols: number[] = [];
  /** Entries, addressed by slot. The last one is a bin for what belongs to ground. */
  values = new Float64Array(1);
  private bin = 0;
  n = 0;

  // The factorisation: rows in order of elimination, each with its part left and right of the diagonal.
  private ready = false;
  private rowOf = new Int32Array(0);
  private colOf = new Int32Array(0);
  private lPtr = new Int32Array(0);
  private lIdx = new Int32Array(0);
  private lVal = new Float64Array(0);
  private uPtr = new Int32Array(0);
  private uIdx = new Int32Array(0);
  private uVal = new Float64Array(0);
  private diag = new Float64Array(0);
  private aPtr = new Int32Array(0);
  private aSlot = new Int32Array(0);
  private aPos = new Int32Array(0);
  private work = new Float64Array(0);
  private y = new Float64Array(0);
  /** Unknown that could not be solved for, when factor() failed. */
  stuck = -1;

  /** Where to add a value for row i, column j. Ground is -1. */
  slot(i: number, j: number): number {
    if (i < 0 || j < 0) return -1;
    const key = i * 65536 + j;
    let s = this.slots.get(key);
    if (s === undefined) {
      s = this.rows.length;
      this.slots.set(key, s);
      this.rows.push(i);
      this.cols.push(j);
    }
    return s;
  }

  /** All slots are known: get ready for numbers. */
  freeze(n: number): void {
    this.n = n;
    this.bin = this.rows.length;
    this.values = new Float64Array(this.rows.length + 1);
    this.work = new Float64Array(n);
    this.y = new Float64Array(n);
    this.diag = new Float64Array(n);
    this.ready = false;
  }

  clear(): void {
    this.values.fill(0);
  }

  add(slot: number, v: number): void {
    this.values[slot < 0 ? this.bin : slot] += v;
  }

  /** Factorise. False when the matrix is singular; `stuck` then names an unknown nothing determines. */
  factor(): boolean {
    this.stuck = -1;
    if (this.ready && this.refactor()) return true;
    if (!this.analyse()) return false;
    return this.refactor();
  }

  /** Choose the order: small fill-in first, among pivots that are large enough to be trusted. */
  private analyse(): boolean {
    const { n } = this;
    const a = new Float64Array(n * n), has = new Uint8Array(n * n);
    for (let s = 0; s < this.rows.length; s++) {
      const at = this.rows[s] * n + this.cols[s];
      a[at] += this.values[s];
      has[at] = 1;
    }
    const rowLeft = Array.from({ length: n }, (_, i) => i), colLeft = Array.from({ length: n }, (_, i) => i);
    const rowOf = new Int32Array(n), colOf = new Int32Array(n);
    const lower: number[][] = Array.from({ length: n }, () => []), upper: number[][] = [];
    const rowCount = new Int32Array(n), colCount = new Int32Array(n), colMax = new Float64Array(n);
    for (let k = 0; k < n; k++) {
      rowCount.fill(0);
      colCount.fill(0);
      colMax.fill(0);
      for (const i of rowLeft) {
        for (const j of colLeft) {
          const at = i * n + j;
          if (!has[at]) continue;
          rowCount[i]++;
          colCount[j]++;
          const v = Math.abs(a[at]);
          if (v > colMax[j]) colMax[j] = v;
        }
      }
      let best = Infinity, size = 0, pi = -1, pj = -1;
      for (const i of rowLeft) {
        for (const j of colLeft) {
          const at = i * n + j;
          if (!has[at]) continue;
          const v = Math.abs(a[at]);
          if (!(v > 1e-18) || v < THRESHOLD * colMax[j]) continue;
          const cost = (rowCount[i] - 1) * (colCount[j] - 1), rel = v / colMax[j];
          if (cost < best || (cost === best && rel > size)) {
            best = cost;
            size = rel;
            pi = i;
            pj = j;
          }
        }
      }
      if (pi < 0) {
        this.stuck = colLeft.find((j) => !(colMax[j] > 1e-18)) ?? colLeft[0];
        this.ready = false;
        return false;
      }
      rowOf[k] = pi;
      colOf[k] = pj;
      rowLeft.splice(rowLeft.indexOf(pi), 1);
      colLeft.splice(colLeft.indexOf(pj), 1);
      upper.push(colLeft.filter((j) => has[pi * n + j]));
      const p = a[pi * n + pj];
      for (const i of rowLeft) {
        if (!has[i * n + pj]) continue;
        lower[i].push(k);
        const f = a[i * n + pj] / p;
        for (const j of upper[k]) {
          a[i * n + j] -= f * a[pi * n + j];
          has[i * n + j] = 1;
        }
      }
    }
    const rowPos = new Int32Array(n), colPos = new Int32Array(n);
    for (let k = 0; k < n; k++) {
      rowPos[rowOf[k]] = k;
      colPos[colOf[k]] = k;
    }
    const pack = (lists: number[][]): [Int32Array<ArrayBuffer>, Int32Array<ArrayBuffer>] => {
      const ptr = new Int32Array(n + 1);
      lists.forEach((l, k) => { ptr[k + 1] = ptr[k] + l.length; });
      return [ptr, Int32Array.from(lists.flat())];
    };
    [this.lPtr, this.lIdx] = pack(Array.from({ length: n }, (_, k) => lower[rowOf[k]]));
    [this.uPtr, this.uIdx] = pack(upper.map((l) => l.map((j) => colPos[j]).sort((x, y) => x - y)));
    const given: [slot: number, pos: number][][] = Array.from({ length: n }, () => []);
    for (let s = 0; s < this.rows.length; s++) given[rowPos[this.rows[s]]].push([s, colPos[this.cols[s]]]);
    [this.aPtr, this.aSlot] = pack(given.map((l) => l.map((e) => e[0])));
    this.aPos = Int32Array.from(given.flatMap((l) => l.map((e) => e[1])));
    this.lVal = new Float64Array(this.lIdx.length);
    this.uVal = new Float64Array(this.uIdx.length);
    this.rowOf = rowOf;
    this.colOf = colOf;
    this.ready = true;
    return true;
  }

  /** Factorise in the order already chosen. False when a pivot has become too small for it. */
  private refactor(): boolean {
    const { n, lPtr, lIdx, lVal, uPtr, uIdx, uVal, aPtr, aSlot, aPos, diag, work: w, values } = this;
    for (let k = 0; k < n; k++) {
      for (let p = lPtr[k]; p < lPtr[k + 1]; p++) w[lIdx[p]] = 0;
      for (let p = uPtr[k]; p < uPtr[k + 1]; p++) w[uIdx[p]] = 0;
      w[k] = 0;
      for (let p = aPtr[k]; p < aPtr[k + 1]; p++) w[aPos[p]] += values[aSlot[p]];
      for (let p = lPtr[k]; p < lPtr[k + 1]; p++) {
        const l = lIdx[p], f = w[l] / diag[l];
        lVal[p] = f;
        if (f === 0) continue;
        // Multipliers this large mean that the order was made for other numbers.
        if (!(Math.abs(f) < 1e7)) return this.stale();
        for (let q = uPtr[l]; q < uPtr[l + 1]; q++) w[uIdx[q]] -= f * uVal[q];
      }
      const d = w[k];
      if (!(Math.abs(d) > 1e-18)) return this.stale();
      diag[k] = d;
      for (let p = uPtr[k]; p < uPtr[k + 1]; p++) uVal[p] = w[uIdx[p]];
    }
    return true;
  }

  private stale(): boolean {
    this.ready = false;
    return false;
  }

  /** Solve for the right-hand side b; the answer goes to x. */
  solve(b: Float64Array, x: Float64Array): void {
    const { n, lPtr, lIdx, lVal, uPtr, uIdx, uVal, diag, rowOf, colOf, y } = this;
    for (let k = 0; k < n; k++) {
      let s = b[rowOf[k]];
      for (let p = lPtr[k]; p < lPtr[k + 1]; p++) s -= lVal[p] * y[lIdx[p]];
      y[k] = s;
    }
    for (let k = n - 1; k >= 0; k--) {
      let s = y[k];
      for (let p = uPtr[k]; p < uPtr[k + 1]; p++) s -= uVal[p] * y[uIdx[p]];
      y[k] = s / diag[k];
    }
    for (let k = 0; k < n; k++) x[colOf[k]] = y[k];
  }

  /** The matrix in full, row by row: for frequency response, where it is needed twice. */
  dense(): Float64Array {
    const out = new Float64Array(this.n * this.n);
    for (let s = 0; s < this.rows.length; s++) out[this.rows[s] * this.n + this.cols[s]] += this.values[s];
    return out;
  }
}

/** Solve a full complex system in place, with partial pivoting. False when it is singular. */
export function solveComplex(re: Float64Array, im: Float64Array, bRe: Float64Array, bIm: Float64Array, n: number): boolean {
  for (let k = 0; k < n; k++) {
    let p = k, best = 0;
    for (let i = k; i < n; i++) {
      const m = Math.hypot(re[i * n + k], im[i * n + k]);
      if (m > best) {
        best = m;
        p = i;
      }
    }
    if (!(best > 1e-30)) return false;
    if (p !== k) {
      for (let j = k; j < n; j++) {
        [re[k * n + j], re[p * n + j]] = [re[p * n + j], re[k * n + j]];
        [im[k * n + j], im[p * n + j]] = [im[p * n + j], im[k * n + j]];
      }
      [bRe[k], bRe[p]] = [bRe[p], bRe[k]];
      [bIm[k], bIm[p]] = [bIm[p], bIm[k]];
    }
    const pr = re[k * n + k], pi = im[k * n + k], d = pr * pr + pi * pi;
    for (let i = k + 1; i < n; i++) {
      const ar = re[i * n + k], ai = im[i * n + k];
      if (ar === 0 && ai === 0) continue;
      const fr = (ar * pr + ai * pi) / d, fi = (ai * pr - ar * pi) / d;
      for (let j = k + 1; j < n; j++) {
        const ur = re[k * n + j], ui = im[k * n + j];
        re[i * n + j] -= fr * ur - fi * ui;
        im[i * n + j] -= fr * ui + fi * ur;
      }
      bRe[i] -= fr * bRe[k] - fi * bIm[k];
      bIm[i] -= fr * bIm[k] + fi * bRe[k];
    }
  }
  for (let k = n - 1; k >= 0; k--) {
    let sr = bRe[k], si = bIm[k];
    for (let j = k + 1; j < n; j++) {
      sr -= re[k * n + j] * bRe[j] - im[k * n + j] * bIm[j];
      si -= re[k * n + j] * bIm[j] + im[k * n + j] * bRe[j];
    }
    const pr = re[k * n + k], pi = im[k * n + k], d = pr * pr + pi * pi;
    bRe[k] = (sr * pr + si * pi) / d;
    bIm[k] = (si * pr - sr * pi) / d;
  }
  return true;
}
