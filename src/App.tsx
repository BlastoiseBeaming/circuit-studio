import { lazy, Suspense, useEffect, useState } from 'react';
import { doc, ui, useDoc, useStore, useUi, type SidePanel, type View } from './core/store';
import { runErc } from './core/netlist';
import { runDrc } from './core/board';
import { newProject, normalizeProject, serializeProject } from './core/project';
import { sampleProject } from './core/sample';
import { SchematicEditor } from './schematic/SchematicEditor';
import { LibraryPanel } from './ui/LibraryPanel';
import { PropertiesPanel } from './ui/PropertiesPanel';
import { ChecksPanel } from './ui/ChecksPanel';
import { askConfirm, DialogHost, downloadBlob, isTyping, pickFile, safeFileName, toast } from './ui/dialogs';
import { Icon } from './ui/icons';

const PcbEditor = lazy(() => import('./pcb/PcbEditor').then((m) => ({ default: m.PcbEditor })));
const LayersPanel = lazy(() => import('./pcb/LayersPanel').then((m) => ({ default: m.LayersPanel })));
const Viewer3D = lazy(() => import('./view3d/Viewer3D').then((m) => ({ default: m.Viewer3D })));
const FabView = lazy(() => import('./fab/FabView').then((m) => ({ default: m.FabView })));
const PartsPanel = lazy(() => import('./parts/PartsPanel').then((m) => ({ default: m.PartsPanel })));
const AssistantPanel = lazy(() => import('./ai/AssistantPanel').then((m) => ({ default: m.AssistantPanel })));

const VIEWS: { id: View; label: string; icon: string }[] = [
  { id: 'schematic', label: 'Schematic', icon: 'schematic' },
  { id: 'pcb', label: 'PCB', icon: 'board' },
  { id: '3d', label: '3D', icon: 'cube' },
  { id: 'fab', label: 'Fabrication', icon: 'factory' },
];

const PANELS: { id: SidePanel; label: string; icon: string }[] = [
  { id: 'properties', label: 'Properties', icon: 'list' },
  { id: 'checks', label: 'Checks', icon: 'check' },
  { id: 'parts', label: 'Parts', icon: 'parts' },
  { id: 'assistant', label: 'Assistant', icon: 'bot' },
];

function useChecks(): void {
  const project = useDoc((p) => p);
  const view = useUi((s) => s.view);
  useEffect(() => {
    const t = setTimeout(() => {
      const erc = runErc(project);
      // The board check is only worth running while the board is on screen.
      const drc = view === 'schematic' ? ui.get().drc : runDrc(project);
      ui.patch({ erc, drc });
    }, 350);
    return () => clearTimeout(t);
  }, [project, view]);
}

async function openProject(): Promise<void> {
  const file = await pickFile('.json,.circuit,application/json');
  if (!file) return;
  try {
    const p = normalizeProject(JSON.parse(await file.text()));
    doc.load(p);
    ui.patch({ sheetId: p.sheets[0].id, selection: [], highlightNet: null });
    toast(`Opened ${p.name}`, 'ok');
  } catch (err) {
    toast(`Could not open that file: ${err instanceof Error ? err.message : String(err)}`, 'error');
  }
}

function saveProject(): void {
  const p = doc.get();
  downloadBlob(`${safeFileName(p.name)}.circuit.json`, serializeProject(p), 'application/json');
}

async function replaceProject(make: () => ReturnType<typeof newProject>, what: string): Promise<void> {
  const cur = doc.get();
  const hasWork = cur.sheets.some((s) => s.components.length > 0) || cur.board.tracks.length > 0;
  if (hasWork && !(await askConfirm({ title: what, message: 'This replaces the project that is open now. Save it first if you want to keep it.', okLabel: what, danger: true }))) return;
  const p = make();
  doc.load(p);
  ui.patch({ sheetId: p.sheets[0].id, selection: [], highlightNet: null, view: 'schematic' });
}

function FileMenu() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    window.addEventListener('pointerdown', close);
    return () => window.removeEventListener('pointerdown', close);
  }, [open]);
  const item = (label: string, icon: string, fn: () => void, hint?: string) => (
    <button className="menu-item" onPointerDown={(e) => e.stopPropagation()} onClick={() => { setOpen(false); fn(); }}>
      <Icon name={icon} size={15} /> <span>{label}</span> {hint && <kbd>{hint}</kbd>}
    </button>
  );
  return (
    <div className="menu-wrap">
      <button className="btn ghost" onPointerDown={(e) => e.stopPropagation()} onClick={() => setOpen((o) => !o)}>File</button>
      {open && (
        <div className="menu">
          {item('New project', 'file', () => void replaceProject(() => newProject(), 'New project'))}
          {item('Open…', 'folder', () => void openProject(), 'Ctrl+O')}
          {item('Save to file', 'save', saveProject, 'Ctrl+S')}
          <div className="menu-sep" />
          {item('Load demo: 555 blinker', 'play', () => void replaceProject(sampleProject, 'Load demo'))}
        </div>
      )}
    </div>
  );
}

function Fallback() {
  return <div className="loading">Loading…</div>;
}

export function App() {
  useChecks();
  const view = useUi((s) => s.view);
  const panel = useUi((s) => s.panel);
  const status = useUi((s) => s.status);
  const erc = useUi((s) => s.erc);
  const drc = useUi((s) => s.drc);
  const name = useDoc((p) => p.name);
  useStore(doc, () => doc.historyVersion);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (!mod) return;
      const k = e.key.toLowerCase();
      if (k === 's') {
        e.preventDefault();
        saveProject();
      } else if (k === 'o') {
        e.preventDefault();
        void openProject();
      } else if (!isTyping(e) && k === 'z') {
        e.preventDefault();
        if (e.shiftKey) doc.redo();
        else doc.undo();
      } else if (!isTyping(e) && k === 'y') {
        e.preventDefault();
        doc.redo();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const problems = view === 'schematic' ? erc : drc;
  const errCount = problems.filter((v) => v.severity === 'error').length;
  const warnCount = problems.length - errCount;
  const setView = (v: View) => ui.patch({ view: v, selection: [], highlightNet: null, schTool: 'select', placing: null, pcbTool: 'select' });

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand"><Icon name="chip" size={20} /> Circuit Studio</div>
        <FileMenu />
        <div className="project-name" title="Project name (edit in Properties)">{name}</div>
        <nav className="views">
          {VIEWS.map((v) => (
            <button key={v.id} className={`view-tab${view === v.id ? ' active' : ''}`} onClick={() => setView(v.id)}>
              <Icon name={v.icon} size={16} /> {v.label}
            </button>
          ))}
        </nav>
        <div className="spacer" />
        <button className="btn ghost icon-btn" title="Undo (Ctrl+Z)" disabled={!doc.canUndo()} onClick={() => doc.undo()}><Icon name="undo" /></button>
        <button className="btn ghost icon-btn" title="Redo (Ctrl+Y)" disabled={!doc.canRedo()} onClick={() => doc.redo()}><Icon name="redo" /></button>
        <button className={`btn ghost checks-btn${errCount ? ' has-error' : warnCount ? ' has-warn' : ''}`} title="Open the checks panel" onClick={() => ui.patch({ panel: 'checks' })}>
          <Icon name={errCount || warnCount ? 'warn' : 'check'} size={16} />
          {errCount ? `${errCount} error${errCount === 1 ? '' : 's'}` : warnCount ? `${warnCount} warning${warnCount === 1 ? '' : 's'}` : 'No problems'}
        </button>
      </header>
      <div className="body">
        {view === 'schematic' && <aside className="left"><LibraryPanel /></aside>}
        {view === 'pcb' && <aside className="left narrow"><Suspense fallback={<Fallback />}><LayersPanel /></Suspense></aside>}
        <main className="main">
          <Suspense fallback={<Fallback />}>
            {view === 'schematic' && <SchematicEditor />}
            {view === 'pcb' && <PcbEditor />}
            {view === '3d' && <Viewer3D />}
            {view === 'fab' && <FabView />}
          </Suspense>
        </main>
        <aside className="right">
          <div className="panel-tabs">
            {PANELS.map((p) => (
              <button key={p.id} className={`panel-tab${panel === p.id ? ' active' : ''}`} onClick={() => ui.patch({ panel: p.id })} title={p.label}>
                <Icon name={p.icon} size={15} /> {p.label}
              </button>
            ))}
          </div>
          <div className="panel-body">
            <Suspense fallback={<Fallback />}>
              {panel === 'properties' && <PropertiesPanel />}
              {panel === 'checks' && <ChecksPanel />}
              {panel === 'parts' && <PartsPanel />}
              {panel === 'assistant' && <AssistantPanel />}
            </Suspense>
          </div>
        </aside>
      </div>
      <footer className="statusbar">
        <span>{status || 'Ready'}</span>
        <span className="spacer" />
        <span className="muted">Saved automatically in this browser. Use File → Save to keep a copy.</span>
      </footer>
      <DialogHost />
    </div>
  );
}
