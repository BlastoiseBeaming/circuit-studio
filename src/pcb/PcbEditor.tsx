// Board layout: place footprints, route tracks, shape the outline.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Board, BoardLayer, CopperLayer, OutlinePath, Project, Track } from '../core/types';
import { doc, setStatus, ui, useDoc, useUi, type PcbTool } from '../core/store';
import {
  type BBox, arcFromBulge, circleOutline, closestOnSeg, mergeBBox, outlineBBox, outlineSvgPath, outlineToPoly,
  pointSegDist, rectOutline, rotatePt, samePt, snap,
} from '../core/geom';
import { copperItems, courtyardBBox, syncBoard, type CopperItem } from '../core/board';
import { copperLayers, footprintBBox, primContains, primGap, trackPrim, viaPrim } from '../core/shapes';
import { trackWidthOf } from '../core/heat';
import { uid } from '../core/ids';
import { applyLabels, labelAt, placedLabel, tidyLabels } from '../core/labels';
import { keepoutAreas } from '../core/keepout';
import { useCopper } from '../core/derive';
import { findFootprint } from '../library';
import { clickCount, useViewport } from '../ui/viewport';
import { askConfirm, askText, isTyping, toast } from '../ui/dialogs';
import { Icon } from '../ui/icons';
import { Footprints, LayerCopper, RatLines, ViaDots } from './render';
import { copperDrawOrder, LAYER_COLORS } from './layers';
import { importDxfOutline } from './importOutline';
import { applyPlacement, isOnBoard, opensOntoBoard, suggestBoardSize } from './autoplace';
import { FINE_PITCH_RULES, routeBudget, tooFineForRules } from './autoroute';
import { applyLayout } from './autolayout';
import { layoutInBackground, placeInBackground, routeInBackground } from './background';
import { movable, moveItems, type Move, prepareFollow } from './follow';
import { reconnect } from './reconnect';
import { inTheWay, type NewCopper, refusal } from './handRoute';

interface RouteState {
  net: string;
  layer: CopperLayer;
  x: number;
  y: number;
  width: number;
  /** Start with the 45 degree leg (true) or the straight leg (false). */
  diagFirst: boolean;
}

interface DragState {
  startX: number;
  startY: number;
  clientX: number;
  clientY: number;
  moving: boolean;
  box: boolean;
  additive: boolean;
  hitId?: string;
  wasSelected?: boolean;
  base?: Project;
  ids?: Set<string>;
  /** Works out the tracks that stretch along. Absent when they are to stay behind. */
  follow?: ReturnType<typeof prepareFollow>;
}

/** Which outline handle is being dragged: path -1 is the board edge, otherwise a cutout index. */
interface HandleDrag {
  path: number;
  vertex: number;
  mid: boolean;
}

/** A part's label being dragged: where on it the pointer took hold. */
interface LabelDrag {
  id: string;
  dx: number;
  dy: number;
  rot: number;
  moved: boolean;
}

const TOOLS: { id: PcbTool; icon: string; label: string; key: string }[] = [
  { id: 'select', icon: 'cursor', label: 'Select and move', key: 'Esc' },
  { id: 'route', icon: 'route', label: 'Route track', key: 'X' },
  { id: 'via', icon: 'via', label: 'Place via', key: 'V' },
  { id: 'zone', icon: 'zone', label: 'Draw copper pour (ground plane) or copper-free area', key: 'Z' },
  { id: 'outline', icon: 'outline', label: 'Edit board shape', key: 'O' },
  { id: 'measure', icon: 'measure', label: 'Measure', key: 'M' },
];

const NO_TRACKS: Track[] = [];

/** Offered beside the nets when a pour has been drawn. */
const NO_COPPER = 'No copper here';

const getPath = (b: Board, i: number): OutlinePath => (i < 0 ? b.outline : b.cutouts[i]);

/** The two legs of a 45-degree route from A to P: returns the corner point. */
function routeCorner(ax: number, ay: number, px: number, py: number, diagFirst: boolean): { x: number; y: number } {
  const dx = px - ax;
  const dy = py - ay;
  const d = Math.min(Math.abs(dx), Math.abs(dy));
  const diag = { x: Math.sign(dx) * d, y: Math.sign(dy) * d };
  return diagFirst ? { x: ax + diag.x, y: ay + diag.y } : { x: px - diag.x, y: py - diag.y };
}

function boardBBox(project: Project): BBox {
  let b = outlineBBox(project.board.outline);
  for (const c of project.board.components) b = mergeBBox(b, footprintBBox(c, findFootprint(project, c.footprintId)));
  return b;
}

export function PcbEditor() {
  const project = useDoc((p) => p);
  const board = project.board;
  const tool = useUi((s) => s.pcbTool);
  const activeLayer = useUi((s) => s.activeLayer);
  const hiddenLayers = useUi((s) => s.hiddenLayers);
  const grid = useUi((s) => s.pcbGrid);
  const showRats = useUi((s) => s.showRatsnest);
  const followTracks = useUi((s) => s.followTracks);
  const selection = useUi((s) => s.selection);
  const highlightNet = useUi((s) => s.highlightNet);
  const drc = useUi((s) => s.drc);
  const focus = useUi((s) => s.focus);
  const fitRequest = useUi((s) => s.fit);
  const vp = useViewport({ x: 120, y: 80, k: 12 });
  const { view } = vp;

  const [cursor, setCursor] = useState({ x: 0, y: 0 });
  const [route, setRoute] = useState<RouteState | null>(null);
  const [box, setBox] = useState<BBox | null>(null);
  const [measure, setMeasure] = useState<{ x1: number; y1: number; x2: number; y2: number; done: boolean } | null>(null);
  const [selVertex, setSelVertex] = useState<{ path: number; vertex: number } | null>(null);
  /** Corners of the copper pour being drawn. */
  const [zoneDraft, setZoneDraft] = useState<number[] | null>(null);
  const drag = useRef<DragState | null>(null);
  const handle = useRef<HandleDrag | null>(null);
  const labelDrag = useRef<LabelDrag | null>(null);
  /** Corner of the selected pour being dragged, and the one Del would remove. */
  const zoneHandle = useRef<{ id: string; vertex: number } | null>(null);
  const [selCorner, setSelCorner] = useState<{ id: string; vertex: number } | null>(null);
  const spaceDown = useRef(false);

  const hidden = useMemo(() => new Set<BoardLayer>(hiddenLayers), [hiddenLayers]);
  const selSet = useMemo(() => new Set(selection), [selection]);
  // Every pad, track and via as a shape: what is clicked, snapped to and kept clear of. Quick to make.
  const items = useMemo(() => copperItems(project), [project.board, project.footprints]);
  // The fills of the pours and the connections still open take long on a big board: they are worked out in the
  // background (core/derive.ts) and may be a moment behind the board on screen.
  const fills = useCopper((c) => c.fills);
  const ratsnest = useCopper((c) => c.ratsnest);
  const copperKnown = useCopper((c) => c.board !== null);
  // The tracks of each layer, the same list as before for a layer on which nothing changed: only the layer that was
  // drawn on is drawn again.
  const tracksWere = useRef(new Map<CopperLayer, Track[]>());
  const tracksOn = useMemo(() => {
    const next = new Map<CopperLayer, Track[]>();
    for (const t of board.tracks) {
      const list = next.get(t.layer);
      if (list) list.push(t);
      else next.set(t.layer, [t]);
    }
    for (const [layer, list] of next) {
      const was = tracksWere.current.get(layer);
      if (was && was.length === list.length && was.every((t, i) => t === list[i])) next.set(layer, was);
    }
    tracksWere.current = next;
    return next;
  }, [board.tracks]);
  const bare = useMemo(() => keepoutAreas(project), [board.zones, board.components, project.footprints]);
  const netNames = useMemo(() => [...new Set(board.components.flatMap((c) => Object.values(c.padNets)))].sort(), [board.components]);
  const layers = copperLayers(board.copperLayers);
  const layerShown = (l: BoardLayer) => !hidden.has(l);

  // ------------------------------------------------------------- view
  const fitAll = useCallback(() => vp.fit(boardBBox(doc.get()), 50), [vp.fit]);
  useEffect(() => {
    const t = setTimeout(fitAll, 30);
    return () => clearTimeout(t);
  }, [fitAll, fitRequest]);
  useEffect(() => {
    if (focus && focus.view === 'pcb') vp.centerOn(focus.x, focus.y, 30);
  }, [focus, vp.centerOn]);
  useEffect(() => {
    if (!layers.includes(activeLayer)) ui.patch({ activeLayer: 'F.Cu' });
  }, [activeLayer, board.copperLayers]);

  // -------------------------------------------------------- hit tests
  const itemAt = (x: number, y: number, tol: number, onlyNet?: string): CopperItem | null => {
    let best: CopperItem | null = null;
    for (const it of items) {
      if (onlyNet !== undefined && it.net !== onlyNet) continue;
      if (!it.layers.some(layerShown)) continue;
      if (!primContains(it.prim, x, y, tol)) continue;
      // Prefer things on the active layer, then vias and pads over tracks.
      const score = (it.layers.includes(activeLayer) ? 2 : 0) + (it.kind === 'track' ? 0 : 1);
      const bs = best ? (best.layers.includes(activeLayer) ? 2 : 0) + (best.kind === 'track' ? 0 : 1) : -1;
      if (score > bs) best = it;
    }
    return best;
  };

  const hitBoard = (x: number, y: number, tol: number): { kind: 'via' | 'track' | 'component' | 'zone'; id: string } | null => {
    const it = itemAt(x, y, tol);
    if (it && it.kind !== 'pad') return { kind: it.kind, id: it.id };
    let best: { id: string; area: number } | null = null;
    for (const c of board.components) {
      const b = courtyardBBox(c, findFootprint(project, c.footprintId));
      if (x < b.x1 - tol || x > b.x2 + tol || y < b.y1 - tol || y > b.y2 + tol) continue;
      const area = (b.x2 - b.x1) * (b.y2 - b.y1);
      if (!best || area < best.area) best = { id: c.id, area };
    }
    if (best) return { kind: 'component', id: best.id };
    // A pour is picked by its outline.
    for (const z of board.zones) {
      if (!z.keepout && !layerShown(z.layer)) continue;
      const n = z.pts.length;
      for (let i = 0; i < n; i += 2) {
        const j = (i + 2) % n;
        if (pointSegDist(x, y, z.pts[i], z.pts[i + 1], z.pts[j], z.pts[j + 1]) <= tol) return { kind: 'zone', id: z.id };
      }
    }
    return null;
  };

  /** Snap to copper of the given net (pad centres, via centres, track ends), else to the grid. */
  const snapCopper = (wx: number, wy: number, net: string | null, layer: CopperLayer | null): { x: number; y: number; item: CopperItem | null } => {
    const r = Math.max(0.35, 10 / view.k);
    let best: { x: number; y: number; d: number; item: CopperItem } | null = null;
    const consider = (x: number, y: number, item: CopperItem) => {
      const d = Math.hypot(x - wx, y - wy);
      if (d <= r && (!best || d < best.d)) best = { x, y, d, item };
    };
    for (const it of items) {
      if (net !== null && it.net !== net) continue;
      if (layer !== null && !it.layers.includes(layer)) continue;
      if (!it.layers.some(layerShown)) continue;
      if (it.kind === 'track') {
        consider(it.prim.pts[0], it.prim.pts[1], it);
        consider(it.prim.pts[2], it.prim.pts[3], it);
      } else consider(it.x, it.y, it);
    }
    if (best) {
      const b = best as { x: number; y: number; item: CopperItem };
      return { x: b.x, y: b.y, item: b.item };
    }
    return { x: snap(wx, grid), y: snap(wy, grid), item: null };
  };

  // ------------------------------------------------------------ edits
  const setTool = (t: PcbTool) => {
    setRoute(null);
    setMeasure(null);
    setSelVertex(null);
    setZoneDraft(null);
    ui.patch({ pcbTool: t, selection: t === 'select' ? ui.get().selection : [] });
  };

  /** Ask which net a new pour belongs to, then add it on the active layer. */
  const createZone = async (pts: number[]) => {
    const suggestions = [...netNames.filter((n) => /gnd|vss/i.test(n)), ...netNames.filter((n) => !/gnd|vss/i.test(n))].slice(0, 12);
    const net = await askText({
      title: `Copper pour on ${activeLayer}`,
      label: 'Net to connect the pour to. It flows around everything on other nets. Or choose an area where no copper may be, on any layer.',
      value: suggestions[0] ?? 'GND',
      suggestions: [...suggestions, NO_COPPER],
    });
    if (!net?.trim()) return;
    const id = uid('z');
    if (net === NO_COPPER) {
      doc.update((d) => {
        d.board.zones.push({ id, net: '', layer: activeLayer, pts, keepout: true });
      });
      ui.patch({ pcbTool: 'select', selection: [id], highlightNet: null });
      return;
    }
    doc.update((d) => {
      d.board.zones.push({ id, net: net.trim(), layer: activeLayer, pts });
    });
    ui.patch({ pcbTool: 'select', selection: [id], highlightNet: net.trim() });
    if (!netNames.includes(net.trim())) toast(`No pad is on net "${net.trim()}" yet, so the pour has no copper.`, 'info');
  };

  const finishZone = () => {
    const pts = zoneDraft;
    setZoneDraft(null);
    if (pts && pts.length >= 6) void createZone(pts);
  };

  const coverBoard = () => {
    const b = outlineBBox(board.outline);
    // Slightly larger than the board: the fill is trimmed to the outline anyway.
    void createZone([b.x1 - 1, b.y1 - 1, b.x2 + 1, b.y1 - 1, b.x2 + 1, b.y2 + 1, b.x1 - 1, b.y2 + 1]);
  };

  const doSync = () => {
    let report = { added: [] as string[], updated: [] as string[], removed: [] as string[], warnings: [] as string[] };
    doc.update((d) => {
      report = syncBoard(d);
    });
    const parts = [
      report.added.length && `${report.added.length} added`,
      report.updated.length && `${report.updated.length} updated`,
      report.removed.length && `${report.removed.length} removed`,
    ].filter(Boolean);
    toast(parts.length ? `Board updated: ${parts.join(', ')}` : 'Board already matches the schematic', 'ok');
    for (const w of report.warnings.slice(0, 3)) toast(w, 'error');
    if (report.added.length) setTimeout(fitAll, 50);
  };

  const [routing, setRouting] = useState<AbortController | null>(null);
  /** Let the autorouter finish the missing connections, in the background. One undo step. */
  const runAutoroute = async () => {
    if (routing) return;
    const stop = new AbortController();
    setRouting(stop);
    setStatus('Autorouting… You can stop it and keep what it has so far.');
    try {
      const before = doc.get().board;
      const only = highlightNet && ratsnest.some((r) => r.net === highlightNet) && selection.length > 0 ? [highlightNet] : undefined;
      const r = await routeInBackground(doc.get(), { nets: only, timeBudgetMs: routeBudget(doc.get()) }, stop.signal);
      if (doc.get().board !== before) {
        toast('The board was changed while the autorouter was working, so its result no longer fits. Run it again.', 'info');
        return;
      }
      if (r.tracks.length || r.vias.length) {
        doc.update((d) => {
          d.board.tracks.push(...r.tracks);
          d.board.vias.push(...r.vias);
        });
      }
      const left = r.failed.length;
      const done = `Autorouted ${r.routed} connection${r.routed === 1 ? '' : 's'}`;
      if (r.ungrounded?.length) toast(`No room for a ground via beside ${r.ungrounded.slice(0, 6).join(', ')}: ${r.ungrounded.length === 1 ? 'this pad of a part that carries a current has' : 'these pads of parts that carry a current have'} only the fill on ${r.ungrounded.length === 1 ? 'its' : 'their'} own layer to return it through.`, 'info');
      if (r.groundVias) toast(`Set ${r.groundVias} via${r.groundVias === 1 ? '' : 's'} from the ground pads of parts that carry a current into the ground pour.`, 'info');
      if (!r.routed && !left) toast(stop.signal.aborted ? 'Stopped before anything was routed.' : 'Nothing to route: every connection is already made.', 'info');
      else if (!left) toast(`${done}. Check the result, then Ctrl+Z undoes it in one step.`, 'ok');
      else {
        toast(`${done}; ${left} could not be routed cleanly and ${left === 1 ? 'is' : 'are'} left for you.`, 'info');
        const thin = [...new Set(r.failed.filter((f) => f.why).map((f) => f.net))];
        if (thin.length) toast(`${thin.slice(0, 4).join(', ')}: left open on purpose. There was no room for copper that carries the current stated for ${thin.length === 1 ? 'it' : 'them'}, and a thin track there would overheat. Make room, or give the net a copper pour.`, 'info');
        const fine = tooFineForRules(doc.get());
        if (fine.length) toast(`${fine.slice(0, 4).join(', ')} has pads only 0.4 mm apart. In the board properties set Clearance to ${FINE_PITCH_RULES.clearance} and Track width to ${FINE_PITCH_RULES.trackWidth}, undo this and route again: that leaves more room between them.`, 'info');
      }
    } catch (err) {
      toast(`Autorouter failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setRouting(null);
      setStatus('');
    }
  };

  const selectedParts = board.components.filter((c) => selection.includes(c.id)).map((c) => c.ref);
  const parkedParts = useMemo(() => board.components.filter((c) => !isOnBoard(doc.get(), c)).length, [board.components, board.outline]);
  const [placing, setPlacing] = useState(false);
  /** Place the selected parts, or else every part still parked beside the board. One undo step. */
  const runAutoplace = async () => {
    if (placing) return;
    setPlacing(true);
    setStatus('Placing parts…');
    try {
      const p = doc.get();
      const r = await placeInBackground(p, { refs: selectedParts.length ? selectedParts : undefined });
      if (doc.get().board !== p.board) {
        toast('The board was changed while parts were being placed, so the result no longer fits. Run it again.', 'info');
        return;
      }
      if (r.placed.length) {
        const moved = new Set(r.placed.map((m) => m.ref));
        const nets = new Set(p.board.components.filter((c) => moved.has(c.ref)).flatMap((c) => Object.values(c.padNets)));
        const stale = p.board.tracks.some((t) => nets.has(t.net));
        doc.update((d) => {
          applyPlacement(d, r.placed);
          applyLabels(d, tidyLabels(d, r.placed.map((m) => m.ref)));
        });
        const now = doc.get();
        const facing = now.board.components.filter((c) => moved.has(c.ref) && opensOntoBoard(now, c)).map((c) => c.ref);
        if (facing.length) toast(`No free board edge for ${facing.join(', ')}: move ${facing.length === 1 ? 'it' : 'them'} so that a plug can reach, or an antenna is clear of the board.`, 'error');
        if (stale) toast('Some moved parts already had tracks. Delete those tracks and route them again.', 'info');
      }
      if (r.unplaced.length) {
        const s = suggestBoardSize(p);
        toast(`No room for ${r.unplaced.slice(0, 6).join(', ')}${r.unplaced.length > 6 ? ` and ${r.unplaced.length - 6} more` : ''}. A board of about ${s.width} × ${s.height} mm would hold everything.`, 'error');
      } else {
        toast(`Placed ${r.placed.length} part${r.placed.length === 1 ? '' : 's'}. Move anything that should sit elsewhere, or undo with Ctrl+Z.`, 'ok');
      }
    } catch (err) {
      toast(`Auto-place failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setPlacing(false);
      setStatus('');
    }
  };

  const [laying, setLaying] = useState<AbortController | null>(null);
  /** Place and route together: several arrangements, the best one kept. One undo step. */
  const runAutolayout = async () => {
    if (laying) return;
    const p = doc.get();
    if (p.board.tracks.length && !(await askConfirm({ title: 'Lay out the board again?', message: 'This deletes every track and via on the board, places the parts and routes everything from scratch. You can undo it with Ctrl+Z.', okLabel: 'Lay out' }))) return;
    const stop = new AbortController();
    setLaying(stop);
    setStatus('Trying arrangements… This can take up to two minutes. You can stop it and keep the best so far.');
    try {
      const r = await layoutInBackground(p, { refs: selectedParts.length ? selectedParts : undefined }, stop.signal, (tried, best) => {
        const open = best.route.failed.length;
        setStatus(`Tried ${tried} arrangement${tried === 1 ? '' : 's'}. Best so far leaves ${open} connection${open === 1 ? '' : 's'} open.`);
      });
      if (!r) return toast('Stopped before the first arrangement was finished. Nothing was changed.', 'info');
      if (doc.get().board !== p.board) return toast('The board was changed while the layout was being worked out, so the result no longer fits. Run it again.', 'info');
      doc.update((d) => {
        applyLayout(d, r);
        applyLabels(d, tidyLabels(d));
      });
      const now = doc.get();
      const open = r.route.failed.length;
      const facing = now.board.components.filter((c) => opensOntoBoard(now, c)).map((c) => c.ref);
      if (facing.length) toast(`No free board edge for ${facing.join(', ')}: move ${facing.length === 1 ? 'it' : 'them'} so that a plug can reach, or an antenna is clear of the board.`, 'error');
      if (r.place.unplaced.length) toast(`No room for ${r.place.unplaced.slice(0, 6).join(', ')}. Make the board larger and try again.`, 'error');
      const thin = [...new Set(r.route.failed.filter((f) => f.why).map((f) => f.net))];
      if (thin.length) toast(`${thin.slice(0, 4).join(', ')}: left open on purpose. There was no room for copper that carries the current stated for ${thin.length === 1 ? 'it' : 'them'}, and a thin track there would overheat. Make room, or give the net a copper pour.`, 'info');
      if (open) {
        const fine = tooFineForRules(now);
        toast(`Laid out with ${open} connection${open === 1 ? '' : 's'} left open. ${fine.length ? `${fine.slice(0, 3).join(', ')} has pads only 0.4 mm apart: set Clearance to ${FINE_PITCH_RULES.clearance} and Track width to ${FINE_PITCH_RULES.trackWidth} in the board properties and try again.` : 'Route what is left by hand, or try again on a slightly larger board.'}`, 'info');
      } else if (r.faults) toast('Placed and routed everything, but the switching regulator could be laid out better. The Checks panel says where.', 'info');
      else toast('Placed and routed everything. Look it over before you order it.', 'ok');
    } catch (err) {
      toast(`Auto-layout failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      setLaying(null);
      setStatus('');
    }
  };

  const trackWidthFor = (net: string): number => trackWidthOf(board.rules, net);

  const startRoute = (wx: number, wy: number): void => {
    const tol = Math.max(0.15, 6 / view.k);
    const it = itemAt(wx, wy, tol);
    if (!it || !it.net) {
      toast(it ? 'That pad has no net. Connect it in the schematic first.' : 'Start a track on a pad, via or existing track.', 'info');
      return;
    }
    let layer = activeLayer;
    if (!it.layers.includes(layer)) {
      layer = it.layers[0];
      ui.patch({ activeLayer: layer });
    }
    let x = it.x, y = it.y;
    if (it.kind === 'track') {
      const [x1, y1, x2, y2] = it.prim.pts;
      const s = snapCopper(wx, wy, it.net, layer);
      if (s.item) {
        x = s.x;
        y = s.y;
      } else {
        const c = closestOnSeg(wx, wy, x1, y1, x2, y2);
        x = c.x;
        y = c.y;
      }
    }
    setRoute({ net: it.net, layer, x, y, width: trackWidthFor(it.net), diagFirst: false });
    ui.patch({ highlightNet: it.net, selection: [] });
  };

  const addSegments = (d: Project, r: RouteState, tx: number, ty: number): void => {
    const c = routeCorner(r.x, r.y, tx, ty, r.diagFirst);
    const pts = [r.x, r.y, c.x, c.y, tx, ty];
    for (let i = 0; i + 3 < pts.length; i += 2) {
      if (samePt(pts[i], pts[i + 1], pts[i + 2], pts[i + 3], 1e-4)) continue;
      d.board.tracks.push({ id: uid('t'), net: r.net, layer: r.layer, width: r.width, x1: pts[i], y1: pts[i + 1], x2: pts[i + 2], y2: pts[i + 3] });
    }
  };

  /** The pieces of track that a click at this point would put down. */
  const newTrack = (r: RouteState, tx: number, ty: number): NewCopper[] => {
    const c = routeCorner(r.x, r.y, tx, ty, r.diagFirst);
    const pts = [r.x, r.y, c.x, c.y, tx, ty];
    const out: NewCopper[] = [];
    for (let i = 0; i + 3 < pts.length; i += 2) {
      if (!samePt(pts[i], pts[i + 1], pts[i + 2], pts[i + 3], 1e-4)) out.push({ prim: trackPrim({ x1: pts[i], y1: pts[i + 1], x2: pts[i + 2], y2: pts[i + 3], width: r.width }), layers: [r.layer] });
    }
    return out;
  };
  const newVia = (x: number, y: number): NewCopper => ({ prim: viaPrim({ x, y, dia: board.rules.viaDia }), layers: 'all' });
  /** Says no and why when the copper would be too close to another net's. `force`: the person insists (Shift). */
  const refused = (what: 'track' | 'via', net: string, copper: NewCopper[], force: boolean): boolean => {
    const hit = force ? null : inTheWay(items, net, copper, board.rules.clearance);
    if (hit) toast(refusal(what, hit, board.rules.clearance), 'info');
    return !!hit;
  };

  const routeClick = (wx: number, wy: number, finish: boolean, force: boolean): void => {
    if (!route) return startRoute(wx, wy);
    const s = snapCopper(wx, wy, route.net, route.layer);
    if (samePt(s.x, s.y, route.x, route.y, 1e-4)) {
      setRoute(null);
      return;
    }
    if (refused('track', route.net, newTrack(route, s.x, s.y), force)) return;
    doc.update((d) => addSegments(d, route, s.x, s.y));
    // Landing on copper of the same net completes the connection.
    setRoute(s.item || finish ? null : { ...route, x: s.x, y: s.y });
  };

  const routeVia = (force: boolean): void => {
    if (!route) return;
    const s = snapCopper(cursor.x, cursor.y, route.net, route.layer);
    if (refused('track', route.net, newTrack(route, s.x, s.y), force) || refused('via', route.net, [newVia(s.x, s.y)], force)) return;
    const idx = layers.indexOf(route.layer);
    const next = layers[(idx + 1) % layers.length];
    doc.update((d) => {
      addSegments(d, route, s.x, s.y);
      if (!d.board.vias.some((v) => samePt(v.x, v.y, s.x, s.y, 1e-3))) {
        d.board.vias.push({ id: uid('v'), net: route.net, x: s.x, y: s.y, dia: d.board.rules.viaDia, drill: d.board.rules.viaDrill });
      }
    });
    ui.patch({ activeLayer: next });
    setRoute({ ...route, x: s.x, y: s.y, layer: next });
  };

  const removeSelection = () => {
    const ids = new Set(ui.get().selection);
    if (selVertex && tool === 'outline') {
      doc.update((d) => {
        const p = getPath(d.board, selVertex.path);
        if (!p) return;
        const min = p.pts.some((v) => v.bulge) ? 2 : 3;
        if (p.pts.length > min) {
          p.pts.splice(selVertex.vertex, 1);
        } else if (selVertex.path >= 0) {
          d.board.cutouts.splice(selVertex.path, 1);
        }
      });
      setSelVertex(null);
      return;
    }
    if (!ids.size) return;
    if (selCorner && ids.size === 1 && ids.has(selCorner.id)) {
      const z = board.zones.find((k) => k.id === selCorner.id);
      if (z && z.pts.length > 6) {
        doc.update((d) => {
          d.board.zones.find((k) => k.id === selCorner.id)!.pts.splice(selCorner.vertex * 2, 2);
        });
        setSelCorner(null);
        return;
      }
    }
    const compCount = board.components.filter((c) => ids.has(c.id)).length;
    doc.update((d) => {
      d.board.tracks = d.board.tracks.filter((t) => !ids.has(t.id));
      d.board.vias = d.board.vias.filter((v) => !ids.has(v.id));
      d.board.zones = d.board.zones.filter((z) => !ids.has(z.id));
    });
    if (compCount) toast('Parts come from the schematic. Delete them there, then update the board.', 'info');
    ui.patch({ selection: [...ids].filter((id) => board.components.some((c) => c.id === id)) });
  };

  const rotateSelection = (deg: number) => {
    const ids = new Set(ui.get().selection);
    if (!ids.size) return;
    const p = doc.get(), b = p.board, set = movable(p, ids);
    const comps = b.components.filter((c) => set.has(c.id));
    const tracks = b.tracks.filter((t) => set.has(t.id));
    const vias = b.vias.filter((v) => set.has(v.id));
    let px = 0, py = 0;
    if (comps.length === 1 && !tracks.length && !vias.length) {
      px = comps[0].x;
      py = comps[0].y;
    } else {
      const xs = [...comps, ...vias].map((c) => c.x).concat(tracks.flatMap((t) => [t.x1, t.x2])), ys = [...comps, ...vias].map((c) => c.y).concat(tracks.flatMap((t) => [t.y1, t.y2]));
      if (!xs.length) return;
      px = snap((Math.min(...xs) + Math.max(...xs)) / 2, grid);
      py = snap((Math.min(...ys) + Math.max(...ys)) / 2, grid);
    }
    const m: Move = { px, py, deg: ((deg % 360) + 360) % 360 };
    const moved = moveItems(p, set, m);
    const copper = followTracks ? prepareFollow(p, set)(moved, m) : {};
    doc.update((d) => {
      d.board = { ...moved.board, ...copper };
    });
    if (followTracks) void reconnect(p);
  };

  // ------------------------------------------------- labels and pour corners
  const labelHit = (x: number, y: number): { id: string; x: number; y: number; rot: number } | null => {
    for (const c of board.components) {
      if (hidden.has(c.side === 'bottom' ? 'B.SilkS' : 'F.SilkS')) continue;
      const fp = findFootprint(project, c.footprintId);
      const l = placedLabel(c, fp);
      if (!l || x < l.bbox.x1 || x > l.bbox.x2 || y < l.bbox.y1 || y > l.bbox.y2 || !primContains(l.prim, x, y, 0)) continue;
      // A label printed on its own part must not get in the way of picking the part up.
      const b = courtyardBBox(c, fp);
      if (!selSet.has(c.id) && x > b.x1 && x < b.x2 && y > b.y1 && y < b.y2) continue;
      return { id: c.id, x: l.x, y: l.y, rot: l.rot };
    }
    return null;
  };
  const moveLabel = (g: LabelDrag, x: number, y: number) => {
    doc.update((d) => {
      const c = d.board.components.find((k) => k.id === g.id);
      if (c) c.label = { ...labelAt(c, snap(x - g.dx, 0.05), snap(y - g.dy, 0.05), g.rot, c.label?.size), fixed: true };
    }, { transient: true });
  };
  const runTidyLabels = () => {
    const only = board.components.filter((c) => selSet.has(c.id)).map((c) => c.ref);
    const r = tidyLabels(doc.get(), only.length ? only : undefined);
    if (!r.labels.size) return toast('No labels to tidy: the others were placed by hand.', 'info');
    doc.update((d) => applyLabels(d, r));
    if (r.hidden.length) toast(`Tidied ${r.labels.size - r.hidden.length} labels. No room for ${r.hidden.slice(0, 8).join(', ')}${r.hidden.length > 8 ? ` and ${r.hidden.length - 8} more` : ''}, so ${r.hidden.length === 1 ? 'it is' : 'they are'} hidden; the part's properties show it again.`, 'info');
    else toast(`Tidied ${r.labels.size} label${r.labels.size === 1 ? '' : 's'}. Labels you placed by hand stay where they are.`, 'ok');
  };
  const pickedZone = tool === 'select' && selection.length === 1 ? board.zones.find((z) => z.id === selection[0]) : undefined;

  const flipSelection = () => {
    const ids = new Set(ui.get().selection);
    doc.update((d) => {
      for (const c of d.board.components) {
        if (!ids.has(c.id) || c.locked) continue;
        c.side = c.side === 'bottom' ? 'top' : 'bottom';
        c.rot = (360 - c.rot) % 360;
      }
    });
  };

  // ---------------------------------------------------- outline edits
  const outlineHandles = useMemo(() => {
    if (tool !== 'outline') return [];
    const out: { path: number; vertex: number; x: number; y: number; mid: boolean }[] = [];
    const add = (p: OutlinePath, pi: number) => {
      const n = p.pts.length;
      p.pts.forEach((v, i) => {
        out.push({ path: pi, vertex: i, x: v.x, y: v.y, mid: false });
        const w = p.pts[(i + 1) % n];
        const b = v.bulge ?? 0;
        let mx = (v.x + w.x) / 2, my = (v.y + w.y) / 2;
        if (Math.abs(b) > 1e-9) {
          mx += ((w.y - v.y) * b) / 2;
          my -= ((w.x - v.x) * b) / 2;
        }
        out.push({ path: pi, vertex: i, x: mx, y: my, mid: true });
      });
    };
    add(board.outline, -1);
    board.cutouts.forEach((c, i) => add(c, i));
    return out;
  }, [tool, board.outline, board.cutouts]);

  const addCutout = (round: boolean) => {
    const b = outlineBBox(board.outline);
    const cx = snap((b.x1 + b.x2) / 2, grid), cy = snap((b.y1 + b.y2) / 2, grid);
    doc.update((d) => {
      d.board.cutouts.push(round ? circleOutline(cx, cy, 3) : rectOutline(cx - 4, cy - 3, 8, 6, 0));
    });
  };

  const insertVertexAt = (wx: number, wy: number): boolean => {
    const tol = 6 / view.k;
    const paths: [OutlinePath, number][] = [[board.outline, -1], ...board.cutouts.map((c, i): [OutlinePath, number] => [c, i])];
    for (const [p, pi] of paths) {
      const n = p.pts.length;
      for (let i = 0; i < n; i++) {
        const a = p.pts[i], b = p.pts[(i + 1) % n];
        if (a.bulge) continue;
        if (pointSegDist(wx, wy, a.x, a.y, b.x, b.y) <= tol) {
          const c = closestOnSeg(wx, wy, a.x, a.y, b.x, b.y);
          doc.update((d) => {
            getPath(d.board, pi).pts.splice(i + 1, 0, { x: snap(c.x, grid), y: snap(c.y, grid) });
          });
          setSelVertex({ path: pi, vertex: i + 1 });
          return true;
        }
      }
    }
    return false;
  };

  // ---------------------------------------------------------- pointer
  const onPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    (document.activeElement as HTMLElement | null)?.blur?.();
    if (vp.panStart(e, spaceDown.current && e.button === 0)) return;
    if (e.button !== 0) return;
    const clicks = clickCount(e);
    const w = vp.toWorld(e.clientX, e.clientY);
    const tol = Math.max(0.1, 5 / view.k);

    if (tool === 'route') {
      routeClick(w.x, w.y, clicks >= 2, e.shiftKey);
      return;
    }
    if (tool === 'via') {
      const s = snapCopper(w.x, w.y, null, null);
      const it = itemAt(s.x, s.y, tol);
      if (refused('via', it?.net ?? '', [newVia(s.x, s.y)], e.shiftKey)) return;
      doc.update((d) => {
        if (!d.board.vias.some((v) => samePt(v.x, v.y, s.x, s.y, 1e-3))) {
          d.board.vias.push({ id: uid('v'), net: it?.net ?? '', x: s.x, y: s.y, dia: d.board.rules.viaDia, drill: d.board.rules.viaDrill });
        }
      });
      return;
    }
    if (tool === 'zone') {
      const p = { x: snap(w.x, grid), y: snap(w.y, grid) };
      if (clicks >= 2) {
        finishZone();
        return;
      }
      const d = zoneDraft ?? [];
      // Clicking the first corner again closes the shape.
      if (d.length >= 6 && Math.hypot(d[0] - p.x, d[1] - p.y) <= Math.max(grid, 8 / view.k)) finishZone();
      else if (!(d.length >= 2 && samePt(d[d.length - 2], d[d.length - 1], p.x, p.y))) setZoneDraft([...d, p.x, p.y]);
      return;
    }
    if (tool === 'measure') {
      const p = { x: snap(w.x, grid), y: snap(w.y, grid) };
      if (!measure || measure.done) setMeasure({ x1: p.x, y1: p.y, x2: p.x, y2: p.y, done: false });
      else setMeasure({ ...measure, x2: p.x, y2: p.y, done: true });
      return;
    }
    if (tool === 'outline') {
      const r = 8 / view.k;
      // Corner handles win over the arc handles between them.
      const h = outlineHandles.filter((o) => Math.hypot(o.x - w.x, o.y - w.y) <= r).sort((a, b) => Number(a.mid) - Number(b.mid))[0];
      if (h) {
        handle.current = { path: h.path, vertex: h.vertex, mid: h.mid };
        setSelVertex(h.mid ? null : { path: h.path, vertex: h.vertex });
        e.currentTarget.setPointerCapture(e.pointerId);
      } else if (clicks >= 2) {
        insertVertexAt(w.x, w.y);
      } else setSelVertex(null);
      return;
    }
    // Select tool. The corners of a selected pour come first, then labels, then everything else.
    // The edge of a selected pour also wins over the parts lying on it, so that it can be double-clicked.
    let onPickedEdge = false;
    if (pickedZone) {
      const r = 8 / view.k;
      const n = pickedZone.pts.length / 2;
      for (let i = 0; i < n; i++) {
        if (Math.hypot(pickedZone.pts[i * 2] - w.x, pickedZone.pts[i * 2 + 1] - w.y) > r) continue;
        zoneHandle.current = { id: pickedZone.id, vertex: i };
        setSelCorner({ id: pickedZone.id, vertex: i });
        e.currentTarget.setPointerCapture(e.pointerId);
        return;
      }
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        const [ax, ay, bx, by] = [pickedZone.pts[i * 2], pickedZone.pts[i * 2 + 1], pickedZone.pts[j * 2], pickedZone.pts[j * 2 + 1]];
        if (pointSegDist(w.x, w.y, ax, ay, bx, by) > 6 / view.k) continue;
        onPickedEdge = true;
        if (clicks < 2) break;
        const c = closestOnSeg(w.x, w.y, ax, ay, bx, by);
        doc.update((d) => {
          d.board.zones.find((z) => z.id === pickedZone.id)!.pts.splice((i + 1) * 2, 0, snap(c.x, grid), snap(c.y, grid));
        });
        setSelCorner({ id: pickedZone.id, vertex: i + 1 });
        return;
      }
    }
    setSelCorner(null);
    const label = onPickedEdge || e.shiftKey || e.ctrlKey || e.metaKey ? null : labelHit(w.x, w.y);
    if (label) {
      labelDrag.current = { id: label.id, dx: w.x - label.x, dy: w.y - label.y, rot: label.rot, moved: false };
      ui.patch({ selection: [label.id] });
      e.currentTarget.setPointerCapture(e.pointerId);
      return;
    }
    const hit = onPickedEdge ? { kind: 'zone' as const, id: pickedZone!.id } : hitBoard(w.x, w.y, tol);
    const additive = e.shiftKey || e.ctrlKey || e.metaKey;
    e.currentTarget.setPointerCapture(e.pointerId);
    if (hit) {
      const was = selSet.has(hit.id);
      let sel = selection;
      if (additive) sel = was ? selection.filter((i) => i !== hit.id) : [...selection, hit.id];
      else if (!was) sel = [hit.id];
      const single = sel.length === 1 ? items.find((i) => i.id === sel[0] && i.kind !== 'pad') : undefined;
      const zoneNet = sel.length === 1 ? board.zones.find((z) => z.id === sel[0])?.net : undefined;
      ui.patch({ selection: sel, highlightNet: single?.net || zoneNet || (sel.length ? ui.get().highlightNet : null) });
      drag.current = { startX: w.x, startY: w.y, clientX: e.clientX, clientY: e.clientY, moving: false, box: false, additive, hitId: hit.id, wasSelected: was };
    } else {
      if (!additive) ui.patch({ selection: [], highlightNet: null });
      drag.current = { startX: w.x, startY: w.y, clientX: e.clientX, clientY: e.clientY, moving: false, box: true, additive };
    }
  };

  const onPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (vp.panMove(e)) return;
    const w = vp.toWorld(e.clientX, e.clientY);
    const p = route ? snapCopper(w.x, w.y, route.net, route.layer) : { x: snap(w.x, grid), y: snap(w.y, grid) };
    if (p.x !== cursor.x || p.y !== cursor.y) setCursor({ x: p.x, y: p.y });
    if (tool === 'measure' && measure && !measure.done) setMeasure({ ...measure, x2: p.x, y2: p.y });

    const l = labelDrag.current;
    if (l) {
      l.moved = true;
      moveLabel(l, w.x, w.y);
      return;
    }
    const zh = zoneHandle.current;
    if (zh) {
      doc.update((d) => {
        const z = d.board.zones.find((k) => k.id === zh.id);
        if (z) z.pts.splice(zh.vertex * 2, 2, snap(w.x, grid), snap(w.y, grid));
      }, { transient: true });
      return;
    }

    const h = handle.current;
    if (h) {
      doc.update((d) => {
        const path = getPath(d.board, h.path);
        if (!path) return;
        const v = path.pts[h.vertex];
        if (!h.mid) {
          v.x = snap(w.x, grid);
          v.y = snap(w.y, grid);
          return;
        }
        const nx = path.pts[(h.vertex + 1) % path.pts.length];
        const dx = nx.x - v.x, dy = nx.y - v.y;
        const c = Math.hypot(dx, dy);
        if (c < 1e-6) return;
        // Signed height of the pointer above the chord, along the arc-side normal.
        const s = ((w.x - (v.x + nx.x) / 2) * dy - (w.y - (v.y + nx.y) / 2) * dx) / c;
        let b = (2 * s) / c;
        if (Math.abs(b) < 0.04) b = 0;
        b = Math.max(-1, Math.min(1, b));
        if (b) v.bulge = Math.round(b * 1000) / 1000;
        else delete v.bulge;
      }, { transient: true });
      return;
    }

    const d = drag.current;
    if (!d) return;
    if (d.box) {
      if (Math.hypot(e.clientX - d.clientX, e.clientY - d.clientY) > 3) {
        setBox({ x1: Math.min(d.startX, w.x), y1: Math.min(d.startY, w.y), x2: Math.max(d.startX, w.x), y2: Math.max(d.startY, w.y) });
      }
      return;
    }
    if (!d.moving) {
      if (Math.hypot(e.clientX - d.clientX, e.clientY - d.clientY) < 4) return;
      const sel = ui.get().selection;
      if (!sel.length) return;
      d.moving = true;
      const base = doc.get();
      d.base = base;
      d.ids = movable(base, sel);
      if (followTracks) d.follow = prepareFollow(base, d.ids);
    }
    const m = { dx: snap(w.x - d.startX, grid), dy: snap(w.y - d.startY, grid) };
    const moved = moveItems(d.base!, d.ids!, m);
    const copper = d.follow?.(moved, m) ?? {};
    doc.update((draft) => {
      draft.board = { ...moved.board, ...copper };
    }, { transient: true });
  };

  const onPointerUp = (e: React.PointerEvent<SVGSVGElement>) => {
    const travelled = vp.panEnd(e);
    if (travelled !== null) {
      if (e.button === 2 && travelled < 4) {
        if (route) setRoute(null);
        else if (zoneDraft) finishZone();
        else if (tool !== 'select') setTool('select');
      }
      return;
    }
    if (handle.current || labelDrag.current || zoneHandle.current) {
      handle.current = null;
      labelDrag.current = null;
      zoneHandle.current = null;
      doc.commit();
      e.currentTarget.releasePointerCapture?.(e.pointerId);
      return;
    }
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    if (d.box) {
      if (box) {
        const inside = (x: number, y: number) => x >= box.x1 && x <= box.x2 && y >= box.y1 && y <= box.y2;
        const ids: string[] = [];
        for (const c of board.components) if (inside(c.x, c.y)) ids.push(c.id);
        for (const t of board.tracks) if (layerShown(t.layer) && inside(t.x1, t.y1) && inside(t.x2, t.y2)) ids.push(t.id);
        for (const v of board.vias) if (inside(v.x, v.y)) ids.push(v.id);
        ui.patch({ selection: d.additive ? [...new Set([...selection, ...ids])] : ids });
        setBox(null);
      }
      return;
    }
    if (d.moving) {
      doc.commit();
      if (d.follow) void reconnect(d.base!);
    }
    else if (d.hitId && d.wasSelected && !d.additive && selection.length > 1) ui.patch({ selection: [d.hitId] });
  };

  // --------------------------------------------------------- keyboard
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (ui.get().view !== 'pcb' || isTyping(e) || document.querySelector('.modal-backdrop')) return;
      if (e.key === ' ') {
        spaceDown.current = true;
        e.preventDefault();
        return;
      }
      if (e.ctrlKey || e.metaKey) {
        if (e.key.toLowerCase() === 'a') {
          ui.patch({ selection: [...board.components, ...board.tracks, ...board.vias].map((i) => i.id) });
          e.preventDefault();
        }
        return;
      }
      const k = e.key.toLowerCase();
      if (e.key === 'Escape') {
        if (route) setRoute(null);
        else if (zoneDraft) setZoneDraft(null);
        else if (measure) setMeasure(null);
        else if (ui.get().pcbTool !== 'select') setTool('select');
        else ui.patch({ selection: [], highlightNet: null });
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        if (route) doc.undo();
        else removeSelection();
      } else if (k === 'x') setTool('route');
      else if (k === 'v') {
        if (route) routeVia(e.shiftKey);
        else setTool('via');
      } else if (k === 'z') setTool('zone');
      else if (e.key === 'Enter' && zoneDraft) finishZone();
      else if (k === 'o') setTool('outline');
      else if (k === 'm') setTool('measure');
      else if (k === 'r' && labelDrag.current) {
        const g = labelDrag.current;
        g.rot = (g.rot + 90) % 360;
        moveLabel(g, cursor.x, cursor.y);
      } else if (k === 'r') rotateSelection(e.shiftKey ? -90 : 90);
      else if (k === 'f') flipSelection();
      else if (k === 't') ui.patch({ followTracks: !followTracks });
      else if (e.key === 'Home') fitAll();
      else if (k === '/' && route) setRoute({ ...route, diagFirst: !route.diagFirst });
      else if (/^[1-4]$/.test(e.key) && layers[Number(e.key) - 1]) {
        const l = layers[Number(e.key) - 1];
        ui.patch({ activeLayer: l });
        if (route) setRoute({ ...route, layer: l });
      } else return;
      e.preventDefault();
    };
    const up = (e: KeyboardEvent) => {
      if (e.key === ' ') spaceDown.current = false;
    };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
    };
  });

  // ----------------------------------------------------------- render
  const order = copperDrawOrder(board.copperLayers, activeLayer);
  const corner = route ? routeCorner(route.x, route.y, cursor.x, cursor.y, route.diagFirst) : null;
  // Would the track being drawn come too close to copper of another net?
  const routeBlocked = useMemo(() => !!route && !!inTheWay(items, route.net, newTrack(route, cursor.x, cursor.y), board.rules.clearance), [route, cursor.x, cursor.y, items, board.rules.clearance]);

  let gridPx = grid * view.k;
  let gridStep = grid;
  while (gridPx < 9) {
    gridPx *= 5;
    gridStep *= 5;
  }
  const padText = view.k >= 26;
  const edgeD = outlineSvgPath(board.outline) + board.cutouts.map(outlineSvgPath).join('');
  const hs = 5 / view.k;
  const unrouted = ratsnest.length;
  const schParts = useMemo(() => project.sheets.reduce((n, s) => n + s.components.filter((c) => c.footprintId).length, 0), [project.sheets]);
  const hint =
    tool === 'route' ? (route ? (routeBlocked ? `Routing ${route.net} on ${route.layer}: too close to another net here. Shift+click puts the track down anyway, / flips the bend, Esc ends` : `Routing ${route.net} on ${route.layer}: click to add a corner, V drops a via and changes layer, / flips the bend, Esc ends`) : 'Click a pad, via or track to start routing')
    : tool === 'via' ? 'Click to place a via'
    : tool === 'zone' ? (zoneDraft ? 'Click to add corners; double-click, Enter or click the first corner to finish' : `Click the corners of the area to pour copper on ${activeLayer}, or use Cover whole board`)
    : tool === 'outline' ? 'Drag corners to reshape, drag the small diamonds to bend an edge into an arc, double-click an edge to add a corner, Del removes one'
    : tool === 'measure' ? 'Click two points to measure'
    : pickedZone ? 'Drag the corners to reshape the pour, double-click an edge to add a corner, Del removes the marked corner'
    : (followTracks ? 'Drag to move parts, their tracks follow (T leaves them behind). R rotates, F flips to the other side, X routes' : 'Drag to move parts, their tracks stay behind (T makes them follow). R rotates, F flips to the other side, X routes');

  return (
    <div className="editor">
      <div className="toolstrip">
        {TOOLS.map((t) => (
          <button key={t.id} className={`tool${tool === t.id ? ' active' : ''}`} title={`${t.label} (${t.key})`} onClick={() => setTool(t.id)}>
            <Icon name={t.icon} />
          </button>
        ))}
        <div className="tool-sep" />
        <button className="tool" title="Rotate (R)" onClick={() => rotateSelection(90)}><Icon name="rotate" /></button>
        <button className="tool" title="Flip to other side (F)" onClick={flipSelection}><Icon name="flip" /></button>
        <button className="tool" title="Delete (Del)" onClick={removeSelection}><Icon name="trash" /></button>
        <button className={`tool${followTracks ? ' active' : ''}`} aria-pressed={followTracks} title={followTracks ? 'Tracks follow the parts you move (T). Click to leave them behind' : 'Tracks stay behind when you move parts (T). Click to make them follow'} onClick={() => ui.patch({ followTracks: !followTracks })}><Icon name="follow" /></button>
        <button className="tool" title="Tidy the part labels: move them off pads, parts and each other" onClick={runTidyLabels}><Icon name="text" /></button>
        <div className="tool-sep" />
        <button className="tool" title="Fit to window (Home)" onClick={fitAll}><Icon name="fit" /></button>
      </div>
      <div className="canvas-wrap">
        <div className="canvas-actions">
          <button className="btn primary small" onClick={doSync} title="Bring parts and connections over from the schematic">
            <Icon name="sync" size={14} /> Update from schematic
          </button>
          {(parkedParts > 0 || selectedParts.length > 1 || laying) && tool === 'select' && (
            <button className="btn small" onClick={() => (laying ? laying.abort() : void runAutolayout())} disabled={placing || !!routing} title={laying ? 'Stop and keep the best arrangement so far' : `Place ${selectedParts.length ? 'the selected parts' : 'the parts beside the board'} and route everything: tries several arrangements and keeps the best`}>
              <Icon name="sync" size={14} /> {laying ? 'Laying out… Stop' : 'Auto-layout'}
            </button>
          )}
          {(parkedParts > 0 || selectedParts.length > 1) && tool === 'select' && (
            <button className="btn small" onClick={() => void runAutoplace()} disabled={placing || !!routing || !!laying} title={selectedParts.length ? 'Find a good spot for the selected parts. The others stay where they are.' : 'Put the parts beside the board onto it: connected parts close together, connectors at the edges. Parts already on the board stay where they are.'}>
              <Icon name="autoplace" size={14} /> {placing ? 'Placing…' : selectedParts.length ? `Auto-place ${selectedParts.length} selected` : 'Auto-place'}
            </button>
          )}
          {unrouted > 0 && tool === 'select' && (
            <button className="btn small" onClick={() => (routing ? routing.abort() : void runAutoroute())} disabled={placing || !!laying} title={routing ? 'Stop and keep the best result so far' : 'Route the remaining connections automatically. It keeps the clearance rules and leaves what it cannot do cleanly.'}>
              <Icon name="route" size={14} /> {routing ? 'Routing… Stop' : 'Autoroute'}
            </button>
          )}
          {tool === 'zone' && <button className="btn small" onClick={coverBoard}>Cover whole board</button>}
          {tool === 'outline' && (
            <>
              <button className="btn small" onClick={() => void importDxfOutline()} title="Replace the board shape with one drawn in mechanical CAD">Import DXF…</button>
              <button className="btn small" onClick={() => addCutout(false)}>Add rectangular cutout</button>
              <button className="btn small" onClick={() => addCutout(true)}>Add round cutout</button>
              <button className="btn small" onClick={() => setTool('select')}>Done</button>
            </>
          )}
          {copperKnown || !board.components.length
            ? <span className={`pill ${unrouted ? 'warn' : 'ok'}`}>{unrouted ? `${unrouted} connection${unrouted === 1 ? '' : 's'} to route` : board.components.length ? 'Fully routed' : 'Empty board'}</span>
            : <span className="pill">Working out the connections…</span>}
        </div>
        {board.components.length === 0 && schParts > 0 && (
          <div className="canvas-empty">
            <p>The schematic has {schParts} part{schParts === 1 ? '' : 's'} that are not on the board yet.</p>
            <button className="btn primary" onClick={doSync}><Icon name="sync" size={15} /> Update from schematic</button>
          </div>
        )}
        <svg
          ref={vp.svgRef}
          className={`canvas pcb tool-${tool}`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onContextMenu={(e) => e.preventDefault()}
        >
          <defs>
            <pattern id="pcb-grid" width={gridPx} height={gridPx} patternUnits="userSpaceOnUse" x={view.x} y={view.y}>
              <circle cx={0.6} cy={0.6} r={0.6} className="grid-dot" />
            </pattern>
            <pattern id="pcb-keepout" width={1} height={1} patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <line x1={0} y1={0} x2={0} y2={1} />
            </pattern>
          </defs>
          <rect width="100%" height="100%" fill="url(#pcb-grid)" />
          <g transform={`translate(${view.x} ${view.y}) scale(${view.k})`}>
            <path className="pcb-board" d={edgeD} fillRule="evenodd" />
            {/* What stays put while the pointer moves is drawn by parts that are left alone until it changes. */}
            {order.map((layer) => layerShown(layer) && (
              <LayerCopper key={layer} layer={layer} active={layer === activeLayer} zones={board.zones} fills={fills} tracks={tracksOn.get(layer) ?? NO_TRACKS} selected={selSet} highlightNet={highlightNet} />
            ))}
            {bare.map((a, i) => <polygon key={`k${i}`} className={`pcb-keepout${selSet.has(a.id) ? ' selected' : ''}`} points={a.pts.join(' ')} fill="url(#pcb-keepout)" />)}
            <Footprints components={board.components} footprints={project.footprints} selected={selSet} highlightNet={highlightNet} hidden={hidden} padText={padText} />
            <ViaDots vias={board.vias} selected={selSet} highlightNet={highlightNet} />
            {layerShown('Edge.Cuts') && <path className="pcb-edge" d={edgeD} />}
            {showRats && <RatLines ratsnest={ratsnest} highlightNet={highlightNet} />}
            {board.components.filter((c) => selSet.has(c.id)).map((c) => {
              const b = courtyardBBox(c, findFootprint(project, c.footprintId));
              return <rect key={`s${c.id}`} className="sel-box" x={b.x1 - 0.15} y={b.y1 - 0.15} width={b.x2 - b.x1 + 0.3} height={b.y2 - b.y1 + 0.3} />;
            })}
            {drc.filter((v) => v.x !== undefined && v.code !== 'unrouted').map((v, i) => (
              <circle key={i} className={`marker ${v.severity}`} cx={v.x} cy={v.y} r={7 / view.k} />
            ))}
            {route && corner && (
              <g className={`pcb-route${routeBlocked ? ' blocked' : ''}`} stroke={LAYER_COLORS[route.layer]} strokeWidth={route.width}>
                <polyline points={`${route.x},${route.y} ${corner.x},${corner.y} ${cursor.x},${cursor.y}`} />
              </g>
            )}
            {tool === 'via' && <circle className="pcb-via-ghost" cx={cursor.x} cy={cursor.y} r={board.rules.viaDia / 2} />}
            {zoneDraft && (
              <polyline className="pcb-zone-draft" points={`${zoneDraft.join(' ')} ${cursor.x} ${cursor.y}`} stroke={LAYER_COLORS[activeLayer]} />
            )}
            {tool === 'outline' && outlineHandles.map((h, i) => {
              const on = !h.mid && selVertex?.path === h.path && selVertex.vertex === h.vertex;
              return h.mid
                ? <rect key={i} className="handle mid" x={h.x - hs * 0.7} y={h.y - hs * 0.7} width={hs * 1.4} height={hs * 1.4} transform={`rotate(45 ${h.x} ${h.y})`} />
                : <rect key={i} className={`handle${on ? ' on' : ''}`} x={h.x - hs} y={h.y - hs} width={hs * 2} height={hs * 2} />;
            })}
            {pickedZone && Array.from({ length: pickedZone.pts.length / 2 }, (_, i) => (
              <rect key={`z${i}`} className={`handle${selCorner?.id === pickedZone.id && selCorner.vertex === i ? ' on' : ''}`} x={pickedZone.pts[i * 2] - hs} y={pickedZone.pts[i * 2 + 1] - hs} width={hs * 2} height={hs * 2} />
            ))}
            {measure && (
              <g className="pcb-measure">
                <line x1={measure.x1} y1={measure.y1} x2={measure.x2} y2={measure.y2} />
                <text x={(measure.x1 + measure.x2) / 2} y={(measure.y1 + measure.y2) / 2 - 8 / view.k} fontSize={13 / view.k} textAnchor="middle">
                  {Math.hypot(measure.x2 - measure.x1, measure.y2 - measure.y1).toFixed(3)} mm  (Δx {Math.abs(measure.x2 - measure.x1).toFixed(3)}, Δy {Math.abs(measure.y2 - measure.y1).toFixed(3)})
                </text>
              </g>
            )}
            {(tool === 'route' || tool === 'via' || tool === 'measure' || tool === 'zone') && (
              <path className="crosshair" d={`M${cursor.x - 6 / view.k} ${cursor.y}H${cursor.x + 6 / view.k}M${cursor.x} ${cursor.y - 6 / view.k}V${cursor.y + 6 / view.k}`} />
            )}
            {box && <rect className="rubber" x={box.x1} y={box.y1} width={box.x2 - box.x1} height={box.y2 - box.y1} />}
          </g>
        </svg>
        <div className="canvas-hint">
          <span>{hint}</span>
          <span className="coords">
            {highlightNet ? `net ${highlightNet}   ` : ''}grid {gridStep === grid ? grid : `${grid} (dots ${gridStep})`}   x {cursor.x.toFixed(3)}  y {cursor.y.toFixed(3)} mm
          </span>
        </div>
      </div>
    </div>
  );
}

// Re-exported for tests and other modules that need the same geometry.
export { routeCorner, arcFromBulge, outlineToPoly, viaPrim, setStatus };
