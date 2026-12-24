// Schematic capture: place symbols, draw wires, label nets.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Project, Rot, SchComponent, SchFrame, Sheet } from '../core/types';
import { doc, setStatus, ui, useDoc, useUi, type SchTool } from '../core/store';
import { type BBox, pointInsideSeg, pointOnSeg, ptKey, rotatePt, samePt, snap } from '../core/geom';
import { buildNetlist, componentPins, junctionDots, nextRef, sheetPins } from '../core/netlist';
import { addComponent, getSheet, SCH_GRID } from '../core/build';
import { uid } from '../core/ids';
import { findSymbol } from '../library';
import { clickCount, useViewport } from '../ui/viewport';
import { askText, isTyping, toast } from '../ui/dialogs';
import { applyMove, componentBBox, hitTest, itemsInBox, planMove, tidyWires, type MovePlan } from './schgeom';
import { addFrameAt, addFrameRound, frameAt, frameBox, frameContents, frameLook, frameParts, partsInBox, pruneFrames, putInFrame, sheetExtent } from './frames';
import { ComponentView, FrameView, LabelView } from './render';
import { SheetTabs } from './SheetTabs';
import { Icon } from '../ui/icons';

interface WireDraft {
  /** Last fixed point. */
  x: number;
  y: number;
  /** Corner preference: auto follows the pointer, h / v force horizontal- or vertical-first. */
  mode: 'auto' | 'h' | 'v';
  /** Direction to leave in when the wire starts on a pin. */
  startDir?: 'h' | 'v';
}

interface DragState {
  startX: number;
  startY: number;
  clientX: number;
  clientY: number;
  moving: boolean;
  plan?: MovePlan;
  base?: Sheet;
  hitId?: string;
  wasSelected?: boolean;
  additive: boolean;
  box: boolean;
  /** The box being dragged is a new frame, not a selection. */
  frame?: boolean;
  /** Frames without parts that move with the selection. */
  loose?: Set<string>;
}

interface Clip {
  sheet: Pick<Sheet, 'components' | 'wires' | 'labels' | 'junctions' | 'noConnects' | 'texts' | 'frames'>;
  symbols: Project['symbols'];
  footprints: Project['footprints'];
  ox: number;
  oy: number;
}
let clipboard: Clip | null = null;

const TOOLS: { id: SchTool; icon: string; label: string; key: string }[] = [
  { id: 'select', icon: 'cursor', label: 'Select and move', key: 'Esc' },
  { id: 'wire', icon: 'wire', label: 'Draw wire', key: 'W' },
  { id: 'label', icon: 'label', label: 'Net label', key: 'L' },
  { id: 'noconnect', icon: 'noconnect', label: 'No-connect flag', key: 'Q' },
  { id: 'junction', icon: 'junction', label: 'Junction dot', key: 'J' },
  { id: 'text', icon: 'text', label: 'Text note', key: 'T' },
  { id: 'frame', icon: 'frame', label: 'Frame round a section', key: 'B' },
];

/** Add one wire segment, splitting any wire it ends on so the joint is a real T. */
function addSegment(d: Project, sheet: Sheet, x1: number, y1: number, x2: number, y2: number): void {
  if (samePt(x1, y1, x2, y2)) return;
  for (const [px, py] of [[x1, y1], [x2, y2]] as const) {
    for (const w of [...sheet.wires]) {
      if (pointInsideSeg(px, py, w.x1, w.y1, w.x2, w.y2, 1e-3)) {
        sheet.wires.push({ id: uid('w'), x1: px, y1: py, x2: w.x2, y2: w.y2 });
        w.x2 = px;
        w.y2 = py;
      }
    }
  }
  sheet.wires.push({ id: uid('w'), x1, y1, x2, y2 });
  void d;
}

function deleteItems(sheet: Sheet, ids: Set<string>): void {
  sheet.components = sheet.components.filter((c) => !ids.has(c.id));
  sheet.wires = sheet.wires.filter((w) => !ids.has(w.id));
  sheet.labels = sheet.labels.filter((l) => !ids.has(l.id));
  sheet.junctions = sheet.junctions.filter((j) => !ids.has(j.id));
  sheet.noConnects = sheet.noConnects.filter((n) => !ids.has(n.id));
  sheet.texts = sheet.texts.filter((t) => !ids.has(t.id));
  // A frame is taken away by itself; its parts stay. A frame whose parts are all gone goes with them.
  sheet.frames = sheet.frames.filter((f) => !ids.has(f.id));
  pruneFrames(sheet);
}

/** Rotate or mirror the selection about its centre. */
function transformSelection(project: Project, sheet: Sheet, ids: Set<string>, op: 'rotate' | 'mirrorX' | 'mirrorY'): void {
  const comps = sheet.components.filter((c) => ids.has(c.id));
  const wires = sheet.wires.filter((w) => ids.has(w.id));
  const labels = sheet.labels.filter((l) => ids.has(l.id));
  const others = [...sheet.junctions, ...sheet.noConnects, ...sheet.texts].filter((o) => ids.has(o.id));
  const count = comps.length + wires.length + labels.length + others.length;
  if (count === 0) return;
  let px: number, py: number;
  if (comps.length === 1 && count === 1) {
    px = comps[0].x;
    py = comps[0].y;
  } else if (labels.length === 1 && count === 1) {
    px = labels[0].x;
    py = labels[0].y;
  } else {
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    const grow = (x: number, y: number) => {
      x1 = Math.min(x1, x); y1 = Math.min(y1, y); x2 = Math.max(x2, x); y2 = Math.max(y2, y);
    };
    for (const c of comps) grow(c.x, c.y);
    for (const w of wires) {
      grow(w.x1, w.y1);
      grow(w.x2, w.y2);
    }
    for (const l of labels) grow(l.x, l.y);
    for (const o of others) grow(o.x, o.y);
    px = snap((x1 + x2) / 2, SCH_GRID);
    py = snap((y1 + y2) / 2, SCH_GRID);
  }
  const map = (x: number, y: number): { x: number; y: number } => {
    if (op === 'rotate') {
      const r = rotatePt(x - px, y - py, 90);
      return { x: px + r.x, y: py + r.y };
    }
    return op === 'mirrorX' ? { x: 2 * px - x, y } : { x, y: 2 * py - y };
  };
  const norm = (a: number): Rot => ((((a % 360) + 360) % 360) as Rot);
  for (const c of comps) {
    const p = map(c.x, c.y);
    c.x = p.x;
    c.y = p.y;
    if (op === 'rotate') c.rot = norm(c.rot + 90);
    else {
      c.rot = norm(op === 'mirrorX' ? -c.rot : 180 - c.rot);
      if (c.mirror) delete c.mirror;
      else c.mirror = true;
    }
  }
  for (const w of wires) {
    const a = map(w.x1, w.y1), b = map(w.x2, w.y2);
    Object.assign(w, { x1: a.x, y1: a.y, x2: b.x, y2: b.y });
  }
  for (const l of labels) {
    const p = map(l.x, l.y);
    l.x = p.x;
    l.y = p.y;
    l.rot = norm(op === 'rotate' ? l.rot + 90 : op === 'mirrorX' ? 180 - l.rot : -l.rot);
  }
  for (const o of others) {
    const p = map(o.x, o.y);
    o.x = p.x;
    o.y = p.y;
  }
  void project;
}

export function SchematicEditor() {
  const project = useDoc((p) => p);
  const sheetId = useUi((s) => s.sheetId);
  const tool = useUi((s) => s.schTool);
  const placing = useUi((s) => s.placing);
  const selection = useUi((s) => s.selection);
  const highlightNet = useUi((s) => s.highlightNet);
  const erc = useUi((s) => s.erc);
  const focus = useUi((s) => s.focus);
  const fitRequest = useUi((s) => s.fit);
  const sheet = getSheet(project, sheetId);
  const vp = useViewport({ x: 60, y: 40, k: 6 });
  const { view } = vp;

  const [cursor, setCursor] = useState({ x: 0, y: 0 });
  const [wire, setWire] = useState<WireDraft | null>(null);
  const [box, setBox] = useState<BBox | null>(null);
  const drag = useRef<DragState | null>(null);
  const spaceDown = useRef(false);
  const selSet = useMemo(() => new Set(selection), [selection]);

  const net = useMemo(() => buildNetlist(project), [project.sheets, project.symbols]);
  const dots = useMemo(() => junctionDots(project, sheet), [project.symbols, sheet]);
  const pins = useMemo(() => sheetPins(project, sheet), [project.symbols, sheet]);

  // Pins that touch nothing get a small ring, the usual "connect me" hint.
  const openPins = useMemo(() => {
    const netByName = new Map(net.netlist.nets.map((n) => [n.name, n]));
    const nc = new Set(sheet.noConnects.map((n) => ptKey(n.x, n.y)));
    const out = new Map<string, string[]>();
    for (const p of pins) {
      if (p.pin.type === 'no_connect' || nc.has(ptKey(p.x, p.y))) continue;
      const n = netByName.get(net.pinNetById[`${p.comp.id}:${p.pin.number}`] ?? '');
      if (!n || (n.pins.length < 2 && !n.named)) {
        const l = out.get(p.comp.id);
        if (l) l.push(p.pin.number);
        else out.set(p.comp.id, [p.pin.number]);
      }
    }
    return out;
  }, [net, pins, sheet.noConnects]);

  // ------------------------------------------------------------- view
  const fitAll = useCallback(() => vp.fit(sheetExtent(doc.get(), getSheet(doc.get(), ui.get().sheetId)), 60), [vp.fit]);
  useEffect(() => {
    const t = setTimeout(fitAll, 30);
    return () => clearTimeout(t);
  }, [sheetId, fitAll, fitRequest]);
  useEffect(() => {
    if (focus && focus.view === 'schematic') vp.centerOn(focus.x, focus.y, 9);
  }, [focus, vp.centerOn]);

  // --------------------------------------------------------- snapping
  const snapPoint = useCallback(
    (wx: number, wy: number, toConnections: boolean): { x: number; y: number } => {
      if (toConnections) {
        const r = Math.max(0.9, 9 / view.k);
        let best: { x: number; y: number; d: number } | null = null;
        const consider = (x: number, y: number) => {
          const d = Math.hypot(x - wx, y - wy);
          if (d <= r && (!best || d < best.d)) best = { x, y, d };
        };
        for (const p of pins) consider(p.x, p.y);
        for (const w of sheet.wires) {
          consider(w.x1, w.y1);
          consider(w.x2, w.y2);
        }
        if (best) return { x: (best as { x: number }).x, y: (best as { y: number }).y };
      }
      return { x: snap(wx, SCH_GRID), y: snap(wy, SCH_GRID) };
    },
    [pins, sheet.wires, view.k],
  );

  const isConnectionPoint = (x: number, y: number): boolean => {
    if (pins.some((p) => samePt(p.x, p.y, x, y, 1e-3))) return true;
    if (sheet.labels.some((l) => samePt(l.x, l.y, x, y, 1e-3))) return true;
    return sheet.wires.some((w) => pointOnSeg(x, y, w.x1, w.y1, w.x2, w.y2, 1e-3));
  };

  /** Corner point for a two-segment wire from the draft's last point to (x, y). */
  const cornerFor = (d: WireDraft, x: number, y: number): { x: number; y: number } | null => {
    if (Math.abs(d.x - x) < 1e-6 || Math.abs(d.y - y) < 1e-6) return null;
    const hFirst = d.mode === 'h' ? true : d.mode === 'v' ? false : d.startDir ? d.startDir === 'h' : Math.abs(x - d.x) >= Math.abs(y - d.y);
    return hFirst ? { x, y: d.y } : { x: d.x, y };
  };

  // ------------------------------------------------------------ edits
  /** Ask what a new frame is called and put it on the sheet: round the given parts, or as the box that was drawn. */
  const newFrame = async (ids: string[], area: BBox | null): Promise<void> => {
    const title = await askText({ title: 'Frame round a section', label: ids.length ? `What are these ${ids.length === 1 ? 'part' : `${ids.length} parts`}? The frame stays round them wherever they go.` : 'What is this section?', placeholder: 'e.g. 3.3 V regulator' });
    if (title === null) return;
    let made = '';
    doc.update((d) => {
      const s = getSheet(d, sheet.id);
      // A plain box stands on the grid like everything else that is drawn by hand.
      const on = (v: number): number => snap(v, SCH_GRID);
      const f = ids.length ? addFrameRound(d, s, ids, title) : area ? addFrameAt(s, { x1: on(area.x1), y1: on(area.y1), x2: on(area.x2), y2: on(area.y2) }, title) : null;
      if (f) made = f.id;
    });
    if (made) ui.patch({ selection: [made], schTool: 'select', placing: null, highlightNet: null });
  };

  const setTool = (t: SchTool) => {
    setWire(null);
    // With parts selected the frame goes round them at once; with none, it is drawn on the sheet.
    if (t === 'frame') {
      const chosen = new Set(ui.get().selection);
      const ids = sheet.components.filter((c) => chosen.has(c.id) && !findSymbol(project, c.symbolId)?.power).map((c) => c.id);
      if (ids.length) {
        void newFrame(ids, null);
        return;
      }
    }
    ui.patch({ schTool: t, placing: t === 'place' ? ui.get().placing : null });
  };

  const wireClick = (x: number, y: number, finish: boolean) => {
    if (!wire) {
      const pin = pins.find((p) => samePt(p.x, p.y, x, y, 1e-3));
      setWire({ x, y, mode: 'auto', startDir: pin ? (pin.dir === 0 || pin.dir === 180 ? 'h' : 'v') : undefined });
      return;
    }
    if (samePt(wire.x, wire.y, x, y)) {
      setWire(null);
      return;
    }
    const corner = cornerFor(wire, x, y);
    const lands = isConnectionPoint(x, y);
    doc.update((d) => {
      const s = getSheet(d, sheet.id);
      if (corner) {
        addSegment(d, s, wire.x, wire.y, corner.x, corner.y);
        addSegment(d, s, corner.x, corner.y, x, y);
      } else {
        addSegment(d, s, wire.x, wire.y, x, y);
      }
      tidyWires(d, s);
    });
    setWire(lands || finish ? null : { x, y, mode: 'auto' });
  };

  const placeAt = (x: number, y: number) => {
    const p = ui.get().placing;
    if (!p) return;
    try {
      doc.update((d) => {
        const c = addComponent(d, sheet.id, { symbolId: p.symbolId, footprintId: p.footprintId, value: p.value, x, y, rot: p.rot, mirror: p.mirror, part: p.part });
        // A new part put down inside a frame that is round parts belongs to that section.
        const s = getSheet(d, sheet.id);
        if (findSymbol(d, c.symbolId)?.power) return;
        const b = componentBBox(d, c, false);
        const home = s.frames.find((f) => {
          if (!f.parts?.length) return false;
          const o = frameBox(d, s, f);
          return b.x1 >= o.x1 && b.x2 <= o.x2 && b.y1 >= o.y1 && b.y2 <= o.y2;
        });
        if (home) putInFrame(d, s, home.id, [c.id]);
      });
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const editItem = async (id: string) => {
    const c = sheet.components.find((x) => x.id === id);
    if (c) {
      const sym = findSymbol(project, c.symbolId);
      const v = await askText({ title: sym?.power ? 'Power net name' : `Value of ${c.ref}`, value: c.value });
      if (v !== null && v.trim()) {
        doc.update((d) => {
          const t = getSheet(d, sheet.id).components.find((x) => x.id === id);
          if (!t) return;
          t.value = v.trim();
        });
      }
      return;
    }
    const l = sheet.labels.find((x) => x.id === id);
    if (l) {
      const v = await askText({ title: 'Net label', value: l.name });
      if (v !== null && v.trim()) doc.update((d) => {
        const t = getSheet(d, sheet.id).labels.find((x) => x.id === id);
        if (t) t.name = v.trim();
      });
      return;
    }
    const t = sheet.texts.find((x) => x.id === id);
    if (t) {
      const v = await askText({ title: 'Text', value: t.text });
      if (v !== null) doc.update((d) => {
        const tt = getSheet(d, sheet.id).texts.find((x) => x.id === id);
        if (tt) tt.text = v;
      });
      return;
    }
    const f = sheet.frames.find((x) => x.id === id);
    if (f) {
      const v = await askText({ title: 'Title of the frame', value: f.title });
      if (v !== null) doc.update((d) => {
        const ff = getSheet(d, sheet.id).frames.find((x) => x.id === id);
        if (ff) ff.title = v.trim();
      });
    }
  };

  const netNames = useMemo(() => [...new Set(net.netlist.nets.filter((n) => n.named).map((n) => n.name))].slice(0, 14), [net]);

  const removeSelection = () => {
    const ids = new Set(ui.get().selection);
    if (!ids.size) return;
    doc.update((d) => {
      const s = getSheet(d, sheet.id);
      deleteItems(s, ids);
      tidyWires(d, s);
    });
    ui.patch({ selection: [], highlightNet: null });
  };

  const copySelection = (): boolean => {
    const ids = new Set(ui.get().selection);
    if (!ids.size) return false;
    // A frame that is selected is copied as the section it is: with its parts and what goes with them.
    const contents = frameContents(project, sheet);
    for (const f of sheet.frames) if (ids.has(f.id)) for (const id of contents.get(f.id)?.ids ?? []) ids.add(id);
    const pick = <T extends { id: string }>(l: T[]) => l.filter((i) => ids.has(i.id));
    // A frame is copied when it is selected itself, with the place it is drawn at.
    const frames = pick(sheet.frames).map((f) => {
      const b = frameBox(project, sheet, f);
      return { ...f, x: b.x1, y: b.y1, w: b.x2 - b.x1, h: b.y2 - b.y1 };
    });
    const part = {
      components: pick(sheet.components), wires: pick(sheet.wires), labels: pick(sheet.labels),
      junctions: pick(sheet.junctions), noConnects: pick(sheet.noConnects), texts: pick(sheet.texts), frames,
    };
    let ox = Infinity, oy = Infinity;
    for (const c of part.components) {
      ox = Math.min(ox, c.x);
      oy = Math.min(oy, c.y);
    }
    for (const w of part.wires) {
      ox = Math.min(ox, w.x1, w.x2);
      oy = Math.min(oy, w.y1, w.y2);
    }
    for (const o of [...part.labels, ...part.junctions, ...part.noConnects, ...part.texts, ...part.frames]) {
      ox = Math.min(ox, o.x);
      oy = Math.min(oy, o.y);
    }
    clipboard = { sheet: structuredClone(part), symbols: project.symbols, footprints: project.footprints, ox, oy };
    setStatus(`Copied ${ids.size} item${ids.size === 1 ? '' : 's'}`);
    return true;
  };

  const paste = () => {
    const clip = clipboard;
    if (!clip) return;
    const dx = snap(cursor.x - clip.ox, SCH_GRID);
    const dy = snap(cursor.y - clip.oy, SCH_GRID);
    const newIds: string[] = [];
    const copyOf = new Map<string, string>();
    doc.update((d) => {
      const s = getSheet(d, sheet.id);
      const used = new Set<string>();
      for (const c of clip.sheet.components) {
        const sym = clip.symbols[c.symbolId] ?? findSymbol(d, c.symbolId);
        if (sym && !d.symbols[c.symbolId]) d.symbols[c.symbolId] = sym;
        if (c.footprintId && !d.footprints[c.footprintId] && clip.footprints[c.footprintId]) d.footprints[c.footprintId] = clip.footprints[c.footprintId];
        const ref = nextRef(d, sym?.refPrefix ?? c.ref.replace(/\d+$/, ''), used);
        used.add(ref);
        const id = uid('c');
        newIds.push(id);
        copyOf.set(c.id, id);
        s.components.push({ ...structuredClone(c), id, ref, x: c.x + dx, y: c.y + dy });
      }
      for (const w of clip.sheet.wires) {
        const id = uid('w');
        newIds.push(id);
        s.wires.push({ id, x1: w.x1 + dx, y1: w.y1 + dy, x2: w.x2 + dx, y2: w.y2 + dy });
      }
      const dup = <T extends { id: string; x: number; y: number }>(src: T[], dst: T[], prefix: string) => {
        for (const o of src) {
          const id = uid(prefix);
          newIds.push(id);
          dst.push({ ...o, id, x: o.x + dx, y: o.y + dy });
        }
      };
      dup(clip.sheet.labels, s.labels, 'l');
      dup(clip.sheet.junctions, s.junctions, 'j');
      dup(clip.sheet.noConnects, s.noConnects, 'n');
      dup(clip.sheet.texts, s.texts, 't');
      // A copied frame is round the copies of its parts; without any of them it is a plain box.
      for (const f of clip.sheet.frames) {
        const id = uid('f');
        const parts = (f.parts ?? []).map((p) => copyOf.get(p)).filter((p): p is string => !!p);
        if (f.parts?.length && !parts.length) continue;
        newIds.push(id);
        const { parts: _, ...rest } = f;
        s.frames.push({ ...rest, id, x: f.x + dx, y: f.y + dy, ...(parts.length ? { parts } : {}) });
      }
    });
    ui.patch({ selection: newIds, schTool: 'select', placing: null });
  };

  const transform = (op: 'rotate' | 'mirrorX' | 'mirrorY') => {
    const p = ui.get().placing;
    if (ui.get().schTool === 'place' && p) {
      if (op === 'rotate') ui.patch({ placing: { ...p, rot: ((p.rot + 90) % 360) as Rot } });
      else ui.patch({ placing: { ...p, mirror: !p.mirror, rot: (op === 'mirrorY' ? (p.rot + 180) % 360 : p.rot) as Rot } });
      return;
    }
    const ids = new Set(ui.get().selection);
    if (!ids.size) return;
    doc.update((d) => transformSelection(d, getSheet(d, sheet.id), ids, op));
  };

  // ---------------------------------------------------------- pointer
  const onPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    (document.activeElement as HTMLElement | null)?.blur?.();
    if (vp.panStart(e, spaceDown.current && e.button === 0)) return;
    if (e.button !== 0) return;
    const clicks = clickCount(e);
    const w = vp.toWorld(e.clientX, e.clientY);
    if (tool === 'place') {
      const p = snapPoint(w.x, w.y, false);
      placeAt(p.x, p.y);
      return;
    }
    if (tool === 'wire') {
      const p = snapPoint(w.x, w.y, true);
      wireClick(p.x, p.y, clicks >= 2);
      return;
    }
    if (tool === 'label') {
      const p = snapPoint(w.x, w.y, true);
      void askText({ title: 'Net label', label: 'Wires and pins with the same label are connected.', placeholder: 'e.g. SDA', suggestions: netNames }).then((name) => {
        if (!name?.trim()) return;
        doc.update((d) => {
          getSheet(d, sheet.id).labels.push({ id: uid('l'), x: p.x, y: p.y, name: name.trim(), rot: 0 });
        });
      });
      return;
    }
    if (tool === 'noconnect' || tool === 'junction') {
      const p = snapPoint(w.x, w.y, true);
      doc.update((d) => {
        const s = getSheet(d, sheet.id);
        const list = tool === 'noconnect' ? s.noConnects : s.junctions;
        if (!list.some((n) => samePt(n.x, n.y, p.x, p.y))) list.push({ id: uid(tool === 'noconnect' ? 'n' : 'j'), x: p.x, y: p.y });
      });
      return;
    }
    if (tool === 'frame') {
      // Drag a box: the parts inside it become the frame's, or it stays a plain box.
      e.currentTarget.setPointerCapture(e.pointerId);
      drag.current = { startX: w.x, startY: w.y, clientX: e.clientX, clientY: e.clientY, moving: false, additive: false, box: true, frame: true };
      return;
    }
    if (tool === 'text') {
      const p = snapPoint(w.x, w.y, false);
      void askText({ title: 'Text note', placeholder: 'Note shown on the schematic' }).then((text) => {
        if (!text?.trim()) return;
        doc.update((d) => {
          getSheet(d, sheet.id).texts.push({ id: uid('t'), x: p.x, y: p.y, text: text.trim(), size: 1.8 });
        });
      });
      return;
    }
    // Select tool. A frame is picked by its line or its title; what is inside it comes first.
    const framed = frameAt(project, sheet, w.x, w.y, 5 / view.k);
    const hit = hitTest(project, sheet, w.x, w.y, 5 / view.k) ?? (framed ? { kind: 'frame' as const, id: framed.id } : null);
    const additive = e.shiftKey || e.ctrlKey || e.metaKey;
    if (hit && clicks >= 2) {
      void editItem(hit.id);
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    if (hit) {
      const was = selSet.has(hit.id);
      let sel = selection;
      if (additive) sel = was ? selection.filter((i) => i !== hit.id) : [...selection, hit.id];
      else if (!was) sel = [hit.id];
      const single = sel.length === 1 ? sel[0] : null;
      ui.patch({ selection: sel, highlightNet: single ? net.wireNet[single] ?? net.labelNet[single] ?? null : null });
      drag.current = { startX: w.x, startY: w.y, clientX: e.clientX, clientY: e.clientY, moving: false, hitId: hit.id, wasSelected: was, additive, box: false };
    } else {
      if (!additive) ui.patch({ selection: [], highlightNet: null });
      drag.current = { startX: w.x, startY: w.y, clientX: e.clientX, clientY: e.clientY, moving: false, additive, box: true };
    }
  };

  const onPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (vp.panMove(e)) return;
    const w = vp.toWorld(e.clientX, e.clientY);
    const p = snapPoint(w.x, w.y, tool === 'wire' || tool === 'label' || tool === 'noconnect' || tool === 'junction');
    if (p.x !== cursor.x || p.y !== cursor.y) setCursor(p);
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
      d.base = getSheet(doc.get(), sheet.id);
      // A frame that is dragged takes along its parts and what goes with them: their wires, supply
      // symbols and name tags. One without parts moves by itself.
      const chosen = new Set(sel);
      const frames = d.base.frames.filter((f) => chosen.has(f.id));
      const contents = frameContents(doc.get(), d.base);
      const held = frames.flatMap((f) => contents.get(f.id)?.ids ?? []);
      d.loose = new Set(frames.filter((f) => !frameParts(d.base!, f).length).map((f) => f.id));
      d.plan = planMove(doc.get(), d.base, [...sel, ...held]);
    }
    const dx = snap(w.x - d.startX, SCH_GRID);
    const dy = snap(w.y - d.startY, SCH_GRID);
    const base = d.base!, plan = d.plan!, loose = d.loose ?? new Set<string>();
    doc.update((draft) => {
      const s = getSheet(draft, sheet.id);
      applyMove(s, base, plan, dx, dy);
      for (const f of s.frames) {
        const was = loose.has(f.id) ? base.frames.find((b) => b.id === f.id) : undefined;
        if (was) Object.assign(f, { x: was.x + dx, y: was.y + dy });
      }
    }, { transient: true });
  };

  const onPointerUp = (e: React.PointerEvent<SVGSVGElement>) => {
    const travelled = vp.panEnd(e);
    if (travelled !== null) {
      // A right-click that did not drag cancels the current action.
      if (e.button === 2 && travelled < 4) {
        if (wire) setWire(null);
        else if (tool !== 'select') setTool('select');
      }
      return;
    }
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    if (d.box) {
      if (box && d.frame) {
        setBox(null);
        const ids = partsInBox(project, sheet, box);
        if (ids.length || (box.x2 - box.x1 > 5 && box.y2 - box.y1 > 5)) void newFrame(ids, box);
        else setTool('select');
      } else if (box) {
        const inside = (f: SchFrame): boolean => {
          const b = frameLook(project, sheet, f).box;
          return b.x1 >= box.x1 && b.x2 <= box.x2 && b.y1 >= box.y1 && b.y2 <= box.y2;
        };
        const ids = [...itemsInBox(project, sheet, box), ...sheet.frames.filter(inside).map((f) => f.id)];
        ui.patch({ selection: d.additive ? [...new Set([...selection, ...ids])] : ids, highlightNet: null });
        setBox(null);
      } else if (d.frame) setTool('select');
      return;
    }
    if (d.moving) {
      doc.update((draft) => tidyWires(draft, getSheet(draft, sheet.id)), { transient: true });
      doc.commit();
    } else if (d.hitId && d.wasSelected && !d.additive && selection.length > 1) {
      // Click (no drag) on one item of a multi-selection narrows to that item.
      ui.patch({ selection: [d.hitId] });
    }
  };

  // --------------------------------------------------------- keyboard
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (ui.get().view !== 'schematic' || isTyping(e) || document.querySelector('.modal-backdrop')) return;
      if (e.key === ' ') {
        spaceDown.current = true;
        e.preventDefault();
        return;
      }
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      if (mod) {
        if (k === 'c') {
          if (copySelection()) e.preventDefault();
        } else if (k === 'x') {
          if (copySelection()) {
            removeSelection();
            e.preventDefault();
          }
        } else if (k === 'v') {
          paste();
          e.preventDefault();
        } else if (k === 'd') {
          if (copySelection()) paste();
          e.preventDefault();
        } else if (k === 'a') {
          const s = getSheet(doc.get(), sheet.id);
          ui.patch({ selection: [...s.components, ...s.wires, ...s.labels, ...s.junctions, ...s.noConnects, ...s.texts, ...s.frames].map((i) => i.id) });
          e.preventDefault();
        }
        return;
      }
      if (e.key === 'Escape') {
        if (wire) setWire(null);
        else if (ui.get().schTool !== 'select') setTool('select');
        else ui.patch({ selection: [], highlightNet: null });
      } else if (e.key === 'Delete' || e.key === 'Backspace') removeSelection();
      else if (k === 'w') setTool('wire');
      else if (k === 'l') setTool('label');
      else if (k === 'q') setTool('noconnect');
      else if (k === 'j') setTool('junction');
      else if (k === 't') setTool('text');
      else if (k === 'b') setTool('frame');
      else if (k === 'r') transform('rotate');
      else if (k === 'x') transform('mirrorX');
      else if (k === 'y') transform('mirrorY');
      else if (k === 'f' || e.key === 'Home') fitAll();
      else if (k === '/' && wire) setWire({ ...wire, startDir: undefined, mode: wire.mode === 'h' ? 'v' : 'h' });
      else if (k === 'e' && ui.get().selection.length === 1) void editItem(ui.get().selection[0]);
      else return;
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
  const ghost: SchComponent | null = tool === 'place' && placing
    ? { id: 'ghost', symbolId: placing.symbolId, ref: findSymbol(project, placing.symbolId)?.refPrefix + '?', value: placing.value ?? '', x: cursor.x, y: cursor.y, rot: placing.rot, mirror: placing.mirror }
    : null;
  const draftCorner = wire ? cornerFor(wire, cursor.x, cursor.y) : null;
  const gridPx = SCH_GRID * 2 * view.k;
  const showGrid = gridPx >= 7;
  const markers = erc.filter((v) => v.sheetId === sheet.id && v.x !== undefined && v.y !== undefined);
  const hint =
    tool === 'wire' ? (wire ? 'Click to add a corner, click a pin or wire to finish, / flips the corner, Esc ends' : 'Click a pin or point to start a wire')
    : tool === 'place' ? 'Click to place, R rotates, X mirrors, Esc stops'
    : tool === 'label' ? 'Click a wire end or pin to name its net'
    : tool === 'noconnect' ? 'Click a pin that is meant to stay unconnected'
    : tool === 'junction' ? 'Click where two crossing wires should join'
    : tool === 'text' ? 'Click to add a note'
    : tool === 'frame' ? 'Drag a box round a section: the parts inside it become the frame\'s. Esc stops'
    : 'Drag to move, R rotates, X / Y mirror, Del deletes, double-click edits';

  return (
    <div className="editor">
      <div className="toolstrip">
        {TOOLS.map((t) => (
          <button key={t.id} className={`tool${tool === t.id ? ' active' : ''}`} title={`${t.label} (${t.key})`} onClick={() => setTool(t.id)}>
            <Icon name={t.icon} />
          </button>
        ))}
        <div className="tool-sep" />
        <button className="tool" title="Rotate (R)" onClick={() => transform('rotate')}><Icon name="rotate" /></button>
        <button className="tool" title="Mirror left-right (X)" onClick={() => transform('mirrorX')}><Icon name="mirror" /></button>
        <button className="tool" title="Delete (Del)" onClick={removeSelection}><Icon name="trash" /></button>
        <div className="tool-sep" />
        <button className="tool" title="Fit to window (F)" onClick={fitAll}><Icon name="fit" /></button>
      </div>
      <div className="canvas-wrap">
        <svg
          ref={vp.svgRef}
          className={`canvas sch tool-${tool}`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onContextMenu={(e) => e.preventDefault()}
        >
          <defs>
            <pattern id="sch-grid" width={SCH_GRID * 2 * view.k} height={SCH_GRID * 2 * view.k} patternUnits="userSpaceOnUse" x={view.x} y={view.y}>
              <circle cx={0.6} cy={0.6} r={0.6} className="grid-dot" />
            </pattern>
          </defs>
          {showGrid && <rect width="100%" height="100%" fill="url(#sch-grid)" />}
          <g transform={`translate(${view.x} ${view.y}) scale(${view.k})`}>
            {sheet.frames.map((f) => <FrameView key={f.id} look={frameLook(project, sheet, f)} frame={f} selected={selSet.has(f.id)} />)}
            {sheet.wires.map((w) => (
              <line
                key={w.id}
                className={`sch-wire${selSet.has(w.id) ? ' selected' : ''}${highlightNet && net.wireNet[w.id] === highlightNet ? ' hl' : ''}`}
                x1={w.x1} y1={w.y1} x2={w.x2} y2={w.y2}
              />
            ))}
            {dots.map((d) => <circle key={ptKey(d.x, d.y)} className="sch-junction" cx={d.x} cy={d.y} r={0.42} />)}
            {sheet.junctions.map((j) => <circle key={j.id} className={`sch-junction${selSet.has(j.id) ? ' selected' : ''}`} cx={j.x} cy={j.y} r={0.42} />)}
            {sheet.components.map((c) => (
              <ComponentView key={c.id} comp={c} symbol={findSymbol(project, c.symbolId)} selected={selSet.has(c.id)} openPins={openPins.get(c.id)?.join(',')} />
            ))}
            {sheet.labels.map((l) => <LabelView key={l.id} label={l} selected={selSet.has(l.id)} highlighted={!!highlightNet && net.labelNet[l.id] === highlightNet} />)}
            {sheet.noConnects.map((n) => (
              <path key={n.id} className={`sch-nc${selSet.has(n.id) ? ' selected' : ''}`} d={`M${n.x - 0.6} ${n.y - 0.6}L${n.x + 0.6} ${n.y + 0.6}M${n.x - 0.6} ${n.y + 0.6}L${n.x + 0.6} ${n.y - 0.6}`} />
            ))}
            {sheet.texts.map((t) => (
              <text key={t.id} className={`sch-text${selSet.has(t.id) ? ' selected' : ''}`} x={t.x} y={t.y} fontSize={t.size}>{t.text}</text>
            ))}
            {sheet.components.filter((c) => selSet.has(c.id)).map((c) => {
              const b = componentBBox(project, c);
              return <rect key={`s${c.id}`} className="sel-box" x={b.x1 - 0.5} y={b.y1 - 0.5} width={b.x2 - b.x1 + 1} height={b.y2 - b.y1 + 1} />;
            })}
            {markers.map((v, i) => <circle key={i} className={`marker ${v.severity}`} cx={v.x} cy={v.y} r={1.1} />)}
            {wire && (
              <g className="sch-wire draft">
                {draftCorner ? (
                  <polyline points={`${wire.x},${wire.y} ${draftCorner.x},${draftCorner.y} ${cursor.x},${cursor.y}`} />
                ) : (
                  <line x1={wire.x} y1={wire.y} x2={cursor.x} y2={cursor.y} />
                )}
              </g>
            )}
            {ghost && <ComponentView comp={ghost} symbol={findSymbol(project, ghost.symbolId)} ghost />}
            {tool !== 'select' && tool !== 'place' && (
              <path className="crosshair" d={`M${cursor.x - 1.2} ${cursor.y}H${cursor.x + 1.2}M${cursor.x} ${cursor.y - 1.2}V${cursor.y + 1.2}`} />
            )}
            {box && <rect className="rubber" x={box.x1} y={box.y1} width={box.x2 - box.x1} height={box.y2 - box.y1} />}
          </g>
        </svg>
        <SheetTabs />
        <div className="canvas-hint">
          <span>{hint}</span>
          <span className="coords">
            {highlightNet ? `net ${highlightNet}   ` : ''}x {cursor.x.toFixed(2)}  y {cursor.y.toFixed(2)} mm
          </span>
        </div>
      </div>
    </div>
  );
}

/** Pins of one component, exported for panels that list them. */
export { componentPins };
