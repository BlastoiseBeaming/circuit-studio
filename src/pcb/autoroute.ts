// Autorouter: finishes the connections that are still unrouted.
//
// It is a maze router on a regular grid. Every cell remembers which net may
// pass through it: cells closer to another net's copper than a track plus the
// clearance are closed to everyone but that net. Each missing connection is
// then searched with A*, moving in eight directions on a layer and changing
// layer through a via. A route is kept only if its finished segments pass the
// same clearance test the design rule check uses, so the router never adds a
// violation; a connection it cannot do cleanly is left for the user.
//
// Connections are laid one after another, so an early track can box in a later
// net. When that happens the router looks for the cheapest way through the
// tracks it laid itself, rips those up, routes the boxed-in connection, and
// puts the ripped ones back in the queue.
//
// It is meant for ordinary boards. Dense fine-pitch escapes, differential
// pairs and length matching are beyond it.
import type { CopperLayer, Project, Track, Via } from '../core/types';
import { outlineToPoly, pointInPoly, pointPolyEdgeDist } from '../core/geom';
import { type Prim, copperLayers, padHole, primBBox, primGap, primPointGap, trackPrim, viaPrim } from '../core/shapes';
import { analyzeConnectivity, copperItems, type CopperItem } from '../core/board';
import { pointInFill, zoneFills } from '../core/zones';
import { findFootprint } from '../library';

export interface AutorouteOptions {
  /** Grid pitch in mm. Smaller finds more routes and takes longer. */
  grid?: number;
  /** Stop after this many milliseconds and return what is done. */
  timeBudgetMs?: number;
  /** Route only these nets. Default: every net with a missing connection. */
  nets?: string[];
  /** Called with one line per decision the router takes, for finding out why a connection failed. */
  trace?: (line: string) => void;
}

export interface AutorouteResult {
  tracks: Track[];
  vias: Via[];
  routed: number;
  failed: { net: string; from: string; to: string }[];
  timedOut: boolean;
}

const BLOCKED = -1;
const VIA_COST = 14;
/**
 * Cost of a via that drops straight into the net's own pour on the other side. Cheap, so a
 * ground pad gets its own via to the plane right beside it instead of a long track to the
 * next ground pad, which would also cut through whatever pour lies between them.
 */
const VIA_TO_POUR_COST = 3;
/** Extra cost of a via that would land on a surface-mount pad: solder wicks down the hole. */
const VIA_IN_PAD_COST = 40;
/**
 * Extra cost per cell of crossing another net's pour. Small on purpose: on a board that is
 * poured all over, a large value turns the bare gaps between pours into the cheapest way
 * through and the tracks crowd into them.
 */
const POUR_COST = 0.25;
const MAX_EXPANSIONS = 600_000;
/** Cost per cell of pushing through copper this run laid for another net, when looking for what to rip up. */
const RIP_COST = 25;
/** Routes that may be taken out again in one pass, so two nets cannot evict each other for ever. */
const MAX_RIPS = 40;

/** Binary min-heap of cell indices keyed by a float priority. */
class Heap {
  private idx: number[] = [];
  private key: number[] = [];
  get size(): number {
    return this.idx.length;
  }
  push(i: number, k: number): void {
    const a = this.idx, b = this.key;
    let n = a.length;
    a.push(i);
    b.push(k);
    while (n > 0) {
      const p = (n - 1) >> 1;
      if (b[p] <= k) break;
      a[n] = a[p];
      b[n] = b[p];
      n = p;
    }
    a[n] = i;
    b[n] = k;
  }
  pop(): number {
    const a = this.idx, b = this.key;
    const top = a[0];
    const li = a.pop()!, lk = b.pop()!;
    const n = a.length;
    if (n > 0) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= n) break;
        if (c + 1 < n && b[c + 1] < b[c]) c++;
        if (b[c] >= lk) break;
        a[i] = a[c];
        b[i] = b[c];
        i = c;
      }
      a[i] = li;
      b[i] = lk;
    }
    return top;
  }
}

const DIRS: [number, number, number][] = [
  [1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1],
  [1, 1, Math.SQRT2], [1, -1, Math.SQRT2], [-1, 1, Math.SQRT2], [-1, -1, Math.SQRT2],
];

/**
 * Route what is missing. The router lays connections one after another and
 * never rips one up, so the order matters: an early track can box in a later
 * net. To get round that it makes up to three passes (shortest first; then
 * the nets that failed first; then the same on a grid twice as fine) and
 * keeps the pass that leaves the fewest connections unrouted.
 */
export function autoroute(project: Project, opts: AutorouteOptions = {}): AutorouteResult {
  const started = Date.now();
  const budget = opts.timeBudgetMs ?? 10_000;
  const remaining = () => Math.max(200, budget - (Date.now() - started));
  let best = routeOnce(project, { ...opts, timeBudgetMs: remaining() }, new Set());
  const better = (a: AutorouteResult, b: AutorouteResult) =>
    a.failed.length < b.failed.length || (a.failed.length === b.failed.length && a.vias.length + a.tracks.length < b.vias.length + b.tracks.length);
  const grid = opts.grid ?? 0.25;
  for (const g of [grid, grid / 2]) {
    if (!best.failed.length || Date.now() - started > budget * 0.8) break;
    const priority = new Set(best.failed.map((f) => f.net));
    const next = routeOnce(project, { ...opts, grid: g, timeBudgetMs: remaining() }, priority);
    if (better(next, best)) best = next;
  }
  return best;
}

function routeOnce(project: Project, opts: AutorouteOptions, priority: Set<string>): AutorouteResult {
  const started = Date.now();
  const budget = opts.timeBudgetMs ?? 10_000;
  const board = project.board;
  const rules = board.rules;
  const layers = copperLayers(board.copperLayers);
  const L = layers.length;
  const g = opts.grid ?? 0.25;
  const result: AutorouteResult = { tracks: [], vias: [], routed: 0, failed: [], timedOut: false };

  const outline = outlineToPoly(board.outline, 0.02);
  if (outline.length < 6) return result;
  const cutouts = board.cutouts.filter((c) => c.pts.length >= 2).map((c) => outlineToPoly(c, 0.02));
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < outline.length; i += 2) {
    x0 = Math.min(x0, outline[i]);
    x1 = Math.max(x1, outline[i]);
    y0 = Math.min(y0, outline[i + 1]);
    y1 = Math.max(y1, outline[i + 1]);
  }
  // Grid lines sit on multiples of the pitch so tracks land on round coordinates.
  x0 = Math.floor(x0 / g) * g;
  y0 = Math.floor(y0 / g) * g;
  const W = Math.round((x1 - x0) / g) + 1;
  const H = Math.round((y1 - y0) / g) + 1;
  if (W < 2 || H < 2 || W * H * L > 6_000_000) return result;
  const cx = (i: number) => x0 + i * g;
  const cy = (j: number) => y0 + j * g;
  const plane = W * H;

  const widthOf = (net: string) => rules.netWidths?.[net] ?? rules.trackWidth;
  const netNames = new Set<string>();
  for (const c of board.components) for (const n of Object.values(c.padNets)) if (n) netNames.add(n);
  // One obstacle map per track width in use. A wide supply track needs more room than a
  // signal track, and if every net were held to the widest one no signal could leave a
  // fine-pitch pad once a single net has been given a wide track.
  const widths = [...new Set([rules.trackWidth, ...[...netNames].map(widthOf)])].sort((a, b) => a - b);
  const netId = new Map<string, number>([...netNames].map((n, i) => [n, i + 1]));
  const idOf = (net: string) => netId.get(net) ?? BLOCKED;

  // owners[width][layer][cell]: 0 free, BLOCKED, or the one net allowed through with a track of that width.
  const owners = new Map<number, Int32Array>(widths.map((w) => [w, new Int32Array(plane * L)]));
  // viaOwner[cell]: the same, for the larger footprint of a via through every layer.
  const viaOwner = new Int32Array(plane);
  const claim = (arr: Int32Array, at: number, id: number) => {
    const cur = arr[at];
    if (cur === 0) arr[at] = id;
    else if (cur !== id) arr[at] = BLOCKED;
  };
  /** Close the cells within `reach` of a shape to everyone but `id`. */
  const mark = (prim: Prim, id: number, layerIdx: number[], reach: number, arr: Int32Array, perLayer: boolean) => {
    const b = primBBox(prim);
    const i0 = Math.max(0, Math.floor((b.x1 - reach - x0) / g)), i1 = Math.min(W - 1, Math.ceil((b.x2 + reach - x0) / g));
    const j0 = Math.max(0, Math.floor((b.y1 - reach - y0) / g)), j1 = Math.min(H - 1, Math.ceil((b.y2 + reach - y0) / g));
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        if (primPointGap(prim, cx(i), cy(j)) > reach) continue;
        if (perLayer) for (const l of layerIdx) claim(arr, l * plane + j * W + i, id);
        else claim(arr, j * W + i, id);
      }
    }
  };
  const viaReach = rules.clearance + rules.viaDia / 2;
  const allLayers = layers.map((_, i) => i);
  const addObstacle = (prim: Prim, net: string, itemLayers: CopperLayer[]) => {
    const id = idOf(net);
    const li = itemLayers.map((l) => layers.indexOf(l)).filter((l) => l >= 0);
    for (const [w, owner] of owners) mark(prim, id, li, rules.clearance + w / 2, owner, true);
    mark(prim, id, allLayers, viaReach, viaOwner, false);
  };

  // Board edge, cutouts and unplated holes are closed to everyone.
  const viaEdgeReach = rules.edgeClearance + rules.viaDia / 2;
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      const x = cx(i), y = cy(j);
      let d = pointInPoly(x, y, outline) ? pointPolyEdgeDist(x, y, outline) : -1;
      for (const c of cutouts) d = pointInPoly(x, y, c) ? -1 : Math.min(d, pointPolyEdgeDist(x, y, c));
      const at = j * W + i;
      for (const [w, owner] of owners) if (d < rules.edgeClearance + w / 2) for (let l = 0; l < L; l++) owner[l * plane + at] = BLOCKED;
      if (d < viaEdgeReach) viaOwner[at] = BLOCKED;
    }
  }
  for (const c of board.components) {
    const fp = findFootprint(project, c.footprintId);
    for (const pad of fp?.pads ?? []) {
      if (pad.type !== 'npth') continue;
      const h = padHole(c, pad);
      if (!h) continue;
      for (const [w, owner] of owners) mark(h, BLOCKED, allLayers, rules.edgeClearance + w / 2, owner, true);
      mark(h, BLOCKED, allLayers, rules.edgeClearance + rules.viaDia / 2, viaOwner, false);
    }
  }

  let work = project;
  let items: CopperItem[] = copperItems(work);
  for (const it of items) addObstacle(it.prim, it.net, it.layers);
  // Everything marked so far was on the board before the router started and stays put.
  // What the router adds goes on top, and can be taken off again by starting from this copy.
  const fixedOwners = new Map<number, Int32Array>([...owners].map(([w, o]) => [w, o.slice()]));
  const fixedViaOwner = viaOwner.slice();
  interface Route { key: string; net: string; tracks: Track[]; vias: Via[] }
  let routes: Route[] = [];
  let rips = 0;
  const ripStarted = new Set<string>();
  /** Nets that had routes ripped up for them: they go to the front of the queue. */
  const urgent = new Set<string>();
  const relay = () => {
    for (const [w, o] of owners) o.set(fixedOwners.get(w)!);
    viaOwner.set(fixedViaOwner);
    for (const rt of routes) {
      for (const t of rt.tracks) addObstacle(trackPrim(t), t.net, [t.layer]);
      for (const v of rt.vias) addObstacle(viaPrim(v), v.net, layers);
    }
    work = { ...project, board: { ...board, tracks: [...board.tracks, ...routes.flatMap((rt) => rt.tracks)], vias: [...board.vias, ...routes.flatMap((rt) => rt.vias)] } };
    items = copperItems(work);
  };
  // Cells where a via would overlap a surface-mount pad (a pad on one layer only).
  const onSmdPad = new Uint8Array(plane);
  for (const it of items) {
    if (it.kind !== 'pad' || it.layers.length !== 1) continue;
    const reach = rules.viaDia / 2;
    const b = primBBox(it.prim);
    const i0 = Math.max(0, Math.floor((b.x1 - reach - x0) / g)), i1 = Math.min(W - 1, Math.ceil((b.x2 + reach - x0) / g));
    const j0 = Math.max(0, Math.floor((b.y1 - reach - y0) / g)), j1 = Math.min(H - 1, Math.ceil((b.y2 + reach - y0) / g));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) if (primPointGap(it.prim, cx(i), cy(j)) < reach) onSmdPad[j * W + i] = 1;
  }

  // Where the pours are: per cell the pour's net and which island of fill it is. Pours refill
  // themselves around new copper, so they are not obstacles; a pour of the net being routed is
  // copper to start from or arrive at, and other nets' pours are merely better left whole.
  // A new track can cut an island in two, so this is sampled again after every route: an old
  // picture would call a pad joined to copper that is by then on the far side of a track.
  const zoneNet = new Int32Array(plane * L);
  const zoneIsland = new Int32Array(plane * L);
  let zones: { z: Project['board']['zones'][number]; zi: number; l: number; fill: number[][][] }[] = [];
  const samplePours = (fills: ReturnType<typeof zoneFills>) => {
    zoneNet.fill(0);
    zoneIsland.fill(0);
    zones = board.zones.map((z, zi) => ({ z, zi, l: layers.indexOf(z.layer), fill: fills.get(z.id) ?? [] })).filter((q) => q.l >= 0 && q.fill.length);
    const xs: number[] = [];
    for (const { z, zi, l, fill } of zones) {
      const zid = idOf(z.net);
      fill.forEach((region, ri) => {
        let by0 = Infinity, by1 = -Infinity;
        for (let k = 1; k < region[0].length; k += 2) {
          by0 = Math.min(by0, region[0][k]);
          by1 = Math.max(by1, region[0][k]);
        }
        const j0 = Math.max(0, Math.ceil((by0 - y0) / g)), j1 = Math.min(H - 1, Math.floor((by1 - y0) / g));
        // Scan line by line: the crossings of all rings (outer and holes) pair up into copper spans.
        for (let j = j0; j <= j1; j++) {
          const y = cy(j);
          xs.length = 0;
          for (const ring of region) {
            for (let k = 0, n = ring.length; k < n; k += 2) {
              const ay = ring[k + 1], by = ring[(k + 3) % n];
              if (ay > y !== by > y) xs.push(ring[k] + ((y - ay) * (ring[(k + 2) % n] - ring[k])) / (by - ay));
            }
          }
          xs.sort((p, q) => p - q);
          for (let q = 0; q + 1 < xs.length; q += 2) {
            const i0 = Math.max(0, Math.ceil((xs[q] - x0) / g - 1e-9)), i1 = Math.min(W - 1, Math.floor((xs[q + 1] - x0) / g + 1e-9));
            for (let i = i0; i <= i1; i++) {
              const at = l * plane + j * W + i;
              zoneNet[at] = zid;
              zoneIsland[at] = zi * 4096 + ri + 1;
            }
          }
        }
      });
    }
  };
  samplePours(zoneFills(project));
  let poursStale = false;

  const poured = new Set(board.zones.map((z) => z.net));
  const dist = new Float32Array(plane * L);
  const from = new Int32Array(plane * L);
  const settled = new Uint8Array(plane * L); // popped once already: its distance is final
  const self = new Uint8Array(plane * L); // 1 = own copper in the source cluster, 2 = own copper elsewhere (a goal)
  const thru = new Uint8Array(plane); // own plated hole: change layer here without a new via
  const attempted = new Set<string>();
  let nextId = 0;
  const newId = (p: string) => `${p}ar${Date.now().toString(36)}${(nextId++).toString(36)}`;

  for (let guard = 0; guard < 2000; guard++) {
    if (Date.now() - started > budget) {
      result.timedOut = true;
      break;
    }
    const conn = analyzeConnectivity(work, items);
    if (poursStale) {
      samplePours(zoneFills(work));
      poursStale = false;
    }
    const todo = conn.ratsnest
      .filter((r) => !opts.nets || opts.nets.includes(r.net))
      .map((r) => ({ r, key: `${r.net}|${r.x1.toFixed(3)},${r.y1.toFixed(3)}|${r.x2.toFixed(3)},${r.y2.toFixed(3)}`, len: Math.hypot(r.x2 - r.x1, r.y2 - r.y1) }))
      .filter((t) => !attempted.has(t.key))
      // Nets that got boxed in on an earlier pass go first. Nets with a pour go last: they only
      // need a via dropped somewhere free, which is easy to find once the signals are in place,
      // whereas an early via beside a pad can block its neighbours' way out. Then shortest first.
      .sort((a, b) => Number(urgent.has(b.r.net)) - Number(urgent.has(a.r.net)) || Number(priority.has(b.r.net)) - Number(priority.has(a.r.net)) || Number(poured.has(a.r.net)) - Number(poured.has(b.r.net)) || a.len - b.len);
    if (!todo.length) break;
    const { r, key } = todo[0];
    attempted.add(key);
    const id = idOf(r.net);
    const w = widthOf(r.net);
    const owner = owners.get(w)!;
    const mine = items.filter((it) => it.net === r.net);
    const srcItem = mine.find((it) => it.label === r.from && Math.abs(it.x - r.x1) < 1e-6 && Math.abs(it.y - r.y1) < 1e-6) ?? mine.find((it) => it.label === r.from);
    if (!srcItem || id === BLOCKED) {
      result.failed.push({ net: r.net, from: r.from, to: r.to });
      continue;
    }
    const srcCluster = conn.cluster.get(srcItem.key);

    // Paint this net's own copper: where the search may start, and where it may finish.
    self.fill(0);
    thru.fill(0);
    const paint = (prim: Prim, layerIdx: number[], value: number, isThru: boolean) => {
      const b = primBBox(prim);
      const i0 = Math.max(0, Math.floor((b.x1 - x0) / g)), i1 = Math.min(W - 1, Math.ceil((b.x2 - x0) / g));
      const j0 = Math.max(0, Math.floor((b.y1 - y0) / g)), j1 = Math.min(H - 1, Math.ceil((b.y2 - y0) / g));
      let any = false;
      for (let j = j0; j <= j1; j++) {
        for (let i = i0; i <= i1; i++) {
          if (primPointGap(prim, cx(i), cy(j)) > 1e-6) continue;
          any = true;
          for (const l of layerIdx) self[l * plane + j * W + i] = value;
          if (isThru) thru[j * W + i] = 1;
        }
      }
      return any;
    };
    const seeds: number[] = [];
    for (const it of mine) {
      const li = it.layers.map((l) => layers.indexOf(l)).filter((l) => l >= 0);
      const inSource = conn.cluster.get(it.key) === srcCluster;
      const covered = paint(it.prim, li, inSource ? 1 : 2, li.length > 1);
      if (!covered) {
        // A pad narrower than the grid: use the nearest cell so it can still be reached or left.
        const i = Math.round((it.x - x0) / g), j = Math.round((it.y - y0) / g);
        if (i >= 0 && j >= 0 && i < W && j < H && Math.hypot(cx(i) - it.x, cy(j) - it.y) <= g) {
          for (const l of li) self[l * plane + j * W + i] = inSource ? 1 : 2;
          if (li.length > 1) thru[j * W + i] = 1;
        }
      }
    }
    // Pours of this net: an island the source cluster already sits in is a start, any other island a goal.
    const sourceIslands = new Set<number>();
    for (const { z, zi, fill } of zones) {
      if (z.net !== r.net) continue;
      for (const it of mine) {
        if (conn.cluster.get(it.key) !== srcCluster || !it.layers.includes(z.layer)) continue;
        const ri = pointInFill(fill, it.x, it.y);
        if (ri >= 0) sourceIslands.add(zi * 4096 + ri + 1);
      }
    }
    for (let at = 0; at < plane * L; at++) {
      if (zoneNet[at] !== id || self[at] || (owner[at] !== 0 && owner[at] !== id)) continue;
      self[at] = sourceIslands.has(zoneIsland[at]) ? 1 : 2;
    }
    for (let at = 0; at < plane * L; at++) if (self[at] === 1) seeds.push(at);
    if (!seeds.length) {
      result.failed.push({ net: r.net, from: r.from, to: r.to });
      continue;
    }

    // A* from the source copper to any other copper of the net. In rip mode the search may also
    // push through cells that only the router's own earlier tracks and vias close, at a price.
    const fixedOwner = fixedOwners.get(w)!;
    const open = (at: number) => self[at] !== 0 || owner[at] === 0 || owner[at] === id;
    const openFixed = (at: number) => self[at] !== 0 || fixedOwner[at] === 0 || fixedOwner[at] === id;
    const viaOk = (c: number) => viaOwner[c] === 0 || viaOwner[c] === id;
    const viaOkFixed = (c: number) => fixedViaOwner[c] === 0 || fixedViaOwner[c] === id;
    const ti = (r.x2 - x0) / g, tj = (r.y2 - y0) / g;
    const h = (i: number, j: number) => {
      const dx = Math.abs(i - ti), dy = Math.abs(j - tj);
      return 0.9 * (Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy));
    };
    const search = (rip: boolean): number => {
      const pass = rip ? openFixed : open;
      dist.fill(Infinity);
      from.fill(-1);
      settled.fill(0);
      const heap = new Heap();
      for (const s of seeds) {
        dist[s] = 0;
        const c = s % plane;
        heap.push(s, h(c % W, (c / W) | 0));
      }
      let expansions = 0;
      while (heap.size) {
        const at = heap.pop();
        if (self[at] === 2) return at;
        // A cell is pushed again whenever a shorter way to it turns up; only its first pop counts.
        if (settled[at]) continue;
        settled[at] = 1;
        if (++expansions > MAX_EXPANSIONS) break;
        const l = (at / plane) | 0;
        const c = at % plane;
        const i = c % W, j = (c / W) | 0;
        const d0 = dist[at];
        for (const [di, dj, base] of DIRS) {
          const ni = i + di, nj = j + dj;
          if (ni < 0 || nj < 0 || ni >= W || nj >= H) continue;
          const nat = l * plane + nj * W + ni;
          if (!pass(nat)) continue;
          // No cutting the corner between two closed cells.
          if (di !== 0 && dj !== 0 && (!pass(l * plane + j * W + ni) || !pass(l * plane + nj * W + i))) continue;
          // Even layers prefer running left-right, odd layers up-down: this keeps the layers from fighting.
          const against = l % 2 === 0 ? dj !== 0 && di === 0 : di !== 0 && dj === 0;
          let step = base * (against ? 1.3 : 1);
          if (self[nat] === 0 && zoneNet[nat] !== 0 && zoneNet[nat] !== id) step += POUR_COST;
          if (rip && !open(nat)) step += RIP_COST;
          const nd = d0 + step;
          if (nd < dist[nat]) {
            dist[nat] = nd;
            from[nat] = at;
            heap.push(nat, nd + h(ni, nj));
          }
        }
        // Change layer: free through one of the net's own plated holes, otherwise by a new via.
        const free = thru[c] === 1;
        if (free || (rip ? viaOkFixed(c) : viaOk(c))) {
          for (let nl = 0; nl < L; nl++) {
            if (nl === l) continue;
            const nat = nl * plane + c;
            if (!pass(nat)) continue;
            let nd = d0 + (free ? 0.01 : (zoneNet[nat] === id ? VIA_TO_POUR_COST : VIA_COST) + (onSmdPad[c] ? VIA_IN_PAD_COST : 0));
            if (rip && ((!free && !viaOk(c)) || !open(nat))) nd += RIP_COST;
            if (nd < dist[nat]) {
              dist[nat] = nd;
              from[nat] = at;
              heap.push(nat, nd + h(i, j));
            }
          }
        }
      }
      return -1;
    };
    const goal = search(false);
    if (goal < 0 && routes.length && rips < MAX_RIPS && !ripStarted.has(key)) {
      // Boxed in. Find the cheapest way through what the router laid itself and take those routes out.
      ripStarted.add(key);
      const through = search(true);
      if (through >= 0) {
        const victims = new Set<Route>();
        let prevLayer = -1, prevCell = -1;
        for (let at = through; at >= 0; at = from[at]) {
          const l = (at / plane) | 0, c = at % plane;
          const x = cx(c % W), y = cy((c / W) | 0);
          const viaHere = prevCell === c && prevLayer !== l && thru[c] !== 1;
          prevLayer = l;
          prevCell = c;
          if (open(at) && !(viaHere && !viaOk(c))) continue;
          for (const rt of routes) {
            if (rt.net === r.net) continue;
            const near = (prim: Prim, reach: number) => primPointGap(prim, x, y) <= reach + 1e-6;
            const trackReach = rules.clearance + w / 2, viaSiteReach = rules.clearance + rules.viaDia / 2;
            if (
              rt.tracks.some((t) => (t.layer === layers[l] && near(trackPrim(t), trackReach)) || (viaHere && near(trackPrim(t), viaSiteReach))) ||
              rt.vias.some((v) => near(viaPrim(v), viaHere ? viaSiteReach : trackReach))
            ) victims.add(rt);
          }
        }
        opts.trace?.(`${r.net} ${r.from} > ${r.to}: boxed in, ripping up ${[...victims].map((v) => v.net).join(', ') || 'nothing (the way through is not blocked by routed copper)'}`);
        if (victims.size) {
          rips += victims.size;
          routes = routes.filter((rt) => !victims.has(rt));
          for (const rt of victims) attempted.delete(rt.key);
          relay();
          poursStale = board.zones.length > 0;
          // The copper this search was set up on has changed: come round again for the same connection.
          attempted.delete(key);
          urgent.add(r.net);
          continue;
        }
      }
    }
    if (goal < 0) {
      opts.trace?.(`${r.net} ${r.from} > ${r.to}: no way through`);
      result.failed.push({ net: r.net, from: r.from, to: r.to });
      continue;
    }

    // Walk back from the goal, turning the cell path into straight segments and vias.
    const path: number[] = [];
    for (let at = goal; at >= 0; at = from[at]) path.push(at);
    path.reverse();
    const newTracks: Track[] = [];
    const newVias: Via[] = [];
    const pos = (at: number) => {
      const c = at % plane;
      return { l: (at / plane) | 0, x: cx(c % W), y: cy((c / W) | 0), c };
    };
    const addTrack = (layer: number, ax: number, ay: number, bx: number, by: number) => {
      if (Math.hypot(ax - bx, ay - by) < 1e-6) return;
      newTracks.push({ id: newId('t'), net: r.net, layer: layers[layer], width: w, x1: ax, y1: ay, x2: bx, y2: by });
    };
    /** Centre of the pad or via of this net that covers a cell, so the track ends neatly on it. */
    const anchor = (at: number): { x: number; y: number } | null => {
      const p = pos(at);
      const hit = mine.find((it) => it.kind !== 'track' && it.layers.includes(layers[p.l]) && primPointGap(it.prim, p.x, p.y) <= g);
      return hit ? { x: hit.x, y: hit.y } : null;
    };
    let runStart = pos(path[0]);
    const a0 = anchor(path[0]);
    if (a0) addTrack(runStart.l, a0.x, a0.y, runStart.x, runStart.y);
    let prev = runStart;
    let dirX = 0, dirY = 0;
    for (let k = 1; k < path.length; k++) {
      const p = pos(path[k]);
      if (p.l !== prev.l) {
        addTrack(prev.l, runStart.x, runStart.y, prev.x, prev.y);
        if (thru[p.c] !== 1) newVias.push({ id: newId('v'), net: r.net, x: p.x, y: p.y, dia: rules.viaDia, drill: rules.viaDrill });
        runStart = p;
        dirX = dirY = 0;
      } else {
        const ndx = Math.sign(p.x - prev.x), ndy = Math.sign(p.y - prev.y);
        if ((dirX !== 0 || dirY !== 0) && (ndx !== dirX || ndy !== dirY)) {
          addTrack(prev.l, runStart.x, runStart.y, prev.x, prev.y);
          runStart = prev;
        }
        dirX = ndx;
        dirY = ndy;
      }
      prev = p;
    }
    addTrack(prev.l, runStart.x, runStart.y, prev.x, prev.y);
    const a1 = anchor(goal);
    if (a1) addTrack(prev.l, prev.x, prev.y, a1.x, a1.y);

    // Keep the route only if every piece clears every other net by the full rule.
    const others = items.filter((it) => it.net !== r.net);
    const tol = 5e-4;
    let clean = true;
    for (const t of newTracks) {
      const tp = trackPrim(t);
      const tb = primBBox(tp);
      for (const it of others) {
        if (!it.layers.includes(t.layer)) continue;
        if (it.bbox.x1 > tb.x2 + rules.clearance || it.bbox.x2 < tb.x1 - rules.clearance || it.bbox.y1 > tb.y2 + rules.clearance || it.bbox.y2 < tb.y1 - rules.clearance) continue;
        if (primGap(tp, it.prim) < rules.clearance - tol) {
          clean = false;
          opts.trace?.(`${r.net} ${r.from} > ${r.to}: dropped, the track (${t.x1},${t.y1})-(${t.x2},${t.y2}) on ${t.layer} would be ${primGap(tp, it.prim).toFixed(3)} mm from ${it.label} (${it.net || 'no net'})`);
          break;
        }
      }
      if (!clean) break;
    }
    for (const v of newVias) {
      if (!clean) break;
      const vp = viaPrim(v);
      const hit = others.find((it) => primGap(vp, it.prim) < rules.clearance - tol);
      if (hit) {
        clean = false;
        opts.trace?.(`${r.net} ${r.from} > ${r.to}: dropped, the via at (${v.x},${v.y}) would be ${primGap(vp, hit.prim).toFixed(3)} mm from ${hit.label} (${hit.net || 'no net'})`);
      }
    }
    if (!clean || (!newTracks.length && !newVias.length)) {
      result.failed.push({ net: r.net, from: r.from, to: r.to });
      continue;
    }

    routes.push({ key, net: r.net, tracks: newTracks, vias: newVias });
    opts.trace?.(`${r.net} ${r.from} > ${r.to}: routed with ${newTracks.length} segments and ${newVias.length} vias`);
    work = { ...work, board: { ...work.board, tracks: [...work.board.tracks, ...newTracks], vias: [...work.board.vias, ...newVias] } };
    items = copperItems(work);
    for (const t of newTracks) addObstacle(trackPrim(t), t.net, [t.layer]);
    for (const v of newVias) addObstacle(viaPrim(v), v.net, layers);
    poursStale = board.zones.length > 0;
  }
  result.tracks = routes.flatMap((rt) => rt.tracks);
  result.vias = routes.flatMap((rt) => rt.vias);
  result.routed = routes.length;

  // Whatever is still unconnected and was tried is reported once.
  const left = analyzeConnectivity(work, items).ratsnest.filter((r) => !opts.nets || opts.nets.includes(r.net));
  result.failed = left.map((r) => ({ net: r.net, from: r.from, to: r.to }));
  return result;
}
