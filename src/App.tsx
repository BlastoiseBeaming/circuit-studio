import { lazy, Suspense, useEffect, useState } from 'react';
import { doc, Store, ui, useDoc, useStore, useUi, type SidePanel, type View } from './core/store';
import { follow } from './core/derive';
import { newProject, normalizeProject, serializeProject } from './core/project';
import { vault } from './core/browserVault';
import { isBlank } from './core/vault';
import type { Project } from './core/types';
import { sampleProject } from './core/sample';
import { chatIn, chats, withChat } from './ai/conversations';
import { SchematicEditor } from './schematic/SchematicEditor';
import { LibraryPanel } from './ui/LibraryPanel';
import { PartEditorHost } from './ui/PartEditor';
import { PropertiesPanel } from './ui/PropertiesPanel';
import { ChecksPanel } from './ui/ChecksPanel';
import { BackupsDialog } from './ui/BackupsDialog';
import { ProjectsDialog } from './ui/ProjectsDialog';
import { SaveStatus } from './ui/SaveStatus';
import { askConfirm, DialogHost, downloadBlob, isTyping, pickFiles, safeFileName, tell, toast } from './ui/dialogs';
import type { KicadParts } from './kicad/open';
import { saveForKicad } from './kicad/save';
import { Icon } from './ui/icons';

const PcbEditor = lazy(() => import('./pcb/PcbEditor').then((m) => ({ default: m.PcbEditor })));
const LayersPanel = lazy(() => import('./pcb/LayersPanel').then((m) => ({ default: m.LayersPanel })));
const Viewer3D = lazy(() => import('./view3d/Viewer3D').then((m) => ({ default: m.Viewer3D })));
const PrintDialog = lazy(() => import('./print/PrintDialog').then((m) => ({ default: m.PrintDialog })));
const SimView = lazy(() => import('./sim/SimView').then((m) => ({ default: m.SimView })));
const SimSetup = lazy(() => import('./sim/SimSetup').then((m) => ({ default: m.SimSetup })));
const SimResults = lazy(() => import('./sim/SimResults').then((m) => ({ default: m.SimResults })));
const FabView = lazy(() => import('./fab/FabView').then((m) => ({ default: m.FabView })));
const PartsPanel = lazy(() => import('./parts/PartsPanel').then((m) => ({ default: m.PartsPanel })));
const AssistantPanel = lazy(() => import('./ai/AssistantPanel').then((m) => ({ default: m.AssistantPanel })));
const KicadPartsDialog = lazy(() => import('./kicad/PartsDialog').then((m) => ({ default: m.KicadPartsDialog })));

/** Parts read from KiCad files, waiting for the person to pick the ones to place. */
const kicadParts = new Store<{ parts: KicadParts | null }>({ parts: null });

const VIEWS: { id: View; label: string; icon: string }[] = [
  { id: 'schematic', label: 'Schematic', icon: 'schematic' },
  { id: 'sim', label: 'Simulation', icon: 'wave' },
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
/** Beside the simulation: what it found, and the assistant. Nothing can be edited there. */
const SIM_PANELS: typeof PANELS = [{ id: 'results', label: 'Results', icon: 'wave' }, { id: 'assistant', label: 'Assistant', icon: 'bot' }];

/** The checks, and what the board editor shows of the copper, follow every change: worked out in the background (core/derive.ts). */
function useChecks(): void {
  const project = useDoc((p) => p);
  const view = useUi((s) => s.view);
  useEffect(() => follow(project, view), [project, view]);
}

/** Nothing is lost by leaving this project, or the person accepts that. */
async function mayLeave(): Promise<boolean> {
  await vault.flush();
  if (!vault.unsaved || isBlank(doc.get())) return true;
  return askConfirm({
    title: 'This project is not saved', danger: true, okLabel: 'Leave it',
    message: `"${doc.get().name}" could not be stored in this browser (${vault.state.get().problem ?? 'unknown reason'}). If you go on, the latest changes are lost. Cancel and use File > Save to file to keep them.`,
  });
}

/** Show another project. The one that was open stays in the browser, and the message says so. False when the person stayed. */
async function show(p: Project, said: string): Promise<boolean> {
  if (!(await mayLeave())) return false;
  const before = doc.get(), kept = !isBlank(before) && !vault.unsaved;
  await vault.open(p);
  ui.patch({ ...FRESH_VIEW, sheetId: doc.get().sheets[0].id });
  toast(kept ? `${said} "${before.name}" is kept under File > Projects.` : said, 'ok');
  return true;
}

const FRESH_VIEW = { selection: [], highlightNet: null, schTool: 'select', placing: null, pcbTool: 'select', drc: [] } as const satisfies Partial<ReturnType<typeof ui.get>>;

const KICAD = /\.kicad_(pro|sch|pcb|mod|sym)$/i;

/** Open what KiCad made: the files of one design together, or files of parts. */
async function openKicadFiles(picked: File[]): Promise<void> {
  try {
    const files = await Promise.all(picked.filter((f) => KICAD.test(f.name)).map(async (f) => ({ name: f.name, text: await f.text() })));
    const kicad = await import('./kicad/open');
    if (files.every((f) => kicad.isKicadPartFile(f.name))) {
      const parts = kicad.readKicadParts(files);
      if (!parts.symbols.length && !parts.footprints.length) toast('These KiCad files hold no parts.', 'error');
      else kicadParts.set({ parts });
      return;
    }
    const opened = kicad.openKicad(files);
    if (!(await show(opened.project, `Opened ${opened.project.name} from KiCad: ${opened.read}.`))) return;
    ui.patch({ view: opened.project.sheets.some((s) => s.components.length) ? 'schematic' : 'pcb', fit: Date.now() });
    if (opened.notes.length) void tell({ title: `What is different from the KiCad design`, message: `${opened.project.name} was read from KiCad files. This is what was left out or taken another way:`, lines: opened.notes });
  } catch (err) {
    toast(`Could not open the KiCad files: ${err instanceof Error ? err.message : String(err)}`, 'error');
  }
}

async function openProject(): Promise<void> {
  const files = await pickFiles('.json,.circuit,application/json,.kicad_pro,.kicad_sch,.kicad_pcb,.kicad_mod,.kicad_sym');
  const file = files[0];
  if (!file) return;
  if (files.some((f) => KICAD.test(f.name))) return openKicadFiles(files);
  let p: Project;
  let talk: string | undefined;
  try {
    const raw: unknown = JSON.parse(await file.text());
    p = normalizeProject(raw);
    // A file saved here carries the conversation with the assistant beside the project.
    talk = chatIn(raw);
  } catch (err) {
    toast(`Could not open that file: ${err instanceof Error ? err.message : String(err)}`, 'error');
    return;
  }
  if (!(await show(p, `Opened ${p.name}.`)) || !talk) return;
  const took = await chats.receive(talk);
  if (took === 'taken') toast('The conversation with the assistant came along with the file.', 'ok');
  else if (took === 'older') toast('The file holds an older conversation with the assistant than the one kept here, so the one here stays.', 'info');
}

/** Open a project that is kept in this browser. */
async function openStored(id: string, name: string): Promise<boolean> {
  if (!(await mayLeave())) return false;
  const r = await vault.openStored(id);
  if (!r.ok) {
    toast(r.reason === 'in-use' ? `"${name}" is open in another tab. Use that tab, or close it first.` : r.reason === 'damaged' ? `"${name}" could not be read. Save it to a file to keep what is there.` : `"${name}" is no longer stored in this browser.`, 'error');
    return false;
  }
  ui.patch({ ...FRESH_VIEW, sheetId: doc.get().sheets[0].id });
  toast(`Opened ${name}.`, 'ok');
  return true;
}

/** Bring back an earlier state. It opens beside the project it came from and never replaces it. */
async function openCopy(json: string, when: string): Promise<boolean> {
  let p: Project;
  try {
    p = normalizeProject(JSON.parse(json));
  } catch (err) {
    toast(`That copy could not be read: ${err instanceof Error ? err.message : String(err)}`, 'error');
    return false;
  }
  await show({ ...p, name: `${p.name} (${when})` }, `Opened the copy from ${when} as a project of its own.`);
  return true;
}

/** Write the project to a file, and with it the conversation with the assistant unless told to leave it out. */
async function saveProject(talk = true): Promise<void> {
  if (talk) await chats.idle();
  const p = doc.get();
  const kept = talk ? chats.kept() : undefined;
  downloadBlob(`${safeFileName(p.name)}.circuit.json`, withChat(serializeProject(p), kept, 1), 'application/json');
  // Whoever gets the file can read it, so it is said.
  if (kept) toast('Saved, with the conversation with the assistant in the file. File > Save without the conversation leaves it out.', 'ok');
}

function FileMenu() {
  const [open, setOpen] = useState(false);
  const [projects, setProjects] = useState(false);
  const [copies, setCopies] = useState(false);
  const [printing, setPrinting] = useState(false);
  const talked = useStore(chats.state, (s) => s.items.length > 0);
  const partsToPlace = useStore(kicadParts, (s) => s.parts);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'p') return;
      // The browser would print the window with its menus.
      e.preventDefault();
      if (!document.querySelector('.modal-backdrop')) setPrinting(true);
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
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
          {item('New project', 'file', () => void show(newProject(), 'Started a new project.').then(() => ui.patch({ view: 'schematic' })))}
          {item('Projects…', 'list', () => setProjects(true))}
          {item('Backups…', 'undo', () => setCopies(true))}
          <div className="menu-sep" />
          {item('Open file or KiCad design…', 'folder', () => void openProject(), 'Ctrl+O')}
          {item('Save to file', 'save', () => void saveProject(), 'Ctrl+S')}
          {talked && item('Save without the conversation', 'save', () => void saveProject(false))}
          {item('Print or save as PDF…', 'print', () => setPrinting(true), 'Ctrl+P')}
          {item('Export for KiCad…', 'download', () => void saveForKicad())}
          <div className="menu-sep" />
          {item('Load demo: 555 blinker', 'play', () => void show(sampleProject(), 'Loaded the demo.').then(() => ui.patch({ view: 'schematic' })))}
        </div>
      )}
      {projects && <ProjectsDialog onOpen={openStored} onClose={() => setProjects(false)} />}
      {printing && <Suspense fallback={null}><PrintDialog onClose={() => setPrinting(false)} /></Suspense>}
      {copies && <BackupsDialog onOpen={openCopy} onClose={() => setCopies(false)} />}
      {partsToPlace && <Suspense fallback={null}><KicadPartsDialog parts={partsToPlace} onClose={() => kicadParts.set({ parts: null })} /></Suspense>}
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
      // The design behind an open dialog is left alone.
      const behind = !!document.querySelector('.modal-backdrop');
      if (k === 's') {
        e.preventDefault();
        void saveProject();
      } else if (k === 'o') {
        e.preventDefault();
        void openProject();
      } else if (!isTyping(e) && !behind && k === 'z') {
        e.preventDefault();
        if (e.shiftKey) doc.redo();
        else doc.undo();
      } else if (!isTyping(e) && !behind && k === 'y') {
        e.preventDefault();
        doc.redo();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const problems = view === 'schematic' || view === 'sim' ? erc : drc;
  // A connection still to route is work left to do, not a mistake: counted by itself, so that the number of
  // errors says whether something is wrong.
  const openCount = problems.filter((v) => v.code === 'unrouted').length;
  const errCount = problems.filter((v) => v.severity === 'error').length - openCount;
  // A warning that was accepted is set aside: the panel lists it apart and nothing counts it.
  const warnCount = problems.filter((v) => v.severity === 'warning' && !v.accepted).length;
  const counted = [errCount ? `${errCount} error${errCount === 1 ? '' : 's'}` : '', openCount ? `${openCount} to route` : ''].filter(Boolean).join(', ')
    || (warnCount ? `${warnCount} warning${warnCount === 1 ? '' : 's'}` : 'No problems');
  const setView = (v: View) => {
    const now = ui.get().panel;
    // The simulation has a panel of its own for what it found; elsewhere that panel means nothing.
    const side: SidePanel = v === 'sim' ? (now === 'assistant' ? now : 'results') : now === 'results' ? 'properties' : now;
    ui.patch({ view: v, panel: side, selection: [], highlightNet: null, schTool: 'select', placing: null, pcbTool: 'select' });
  };
  const panels = view === 'sim' ? SIM_PANELS : PANELS;
  const shownPanel: SidePanel = panels.some((p) => p.id === panel) ? panel : panels[0].id;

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
        <button className={`btn ghost checks-btn${errCount ? ' has-error' : openCount || warnCount ? ' has-warn' : ''}`} title="Open the checks panel" onClick={() => ui.patch(view === 'sim' ? { view: 'schematic', panel: 'checks' } : { panel: 'checks' })}>
          <Icon name={errCount || openCount || warnCount ? 'warn' : 'check'} size={16} />
          {counted}
        </button>
      </header>
      <div className="body">
        {view === 'schematic' && <aside className="left"><LibraryPanel /></aside>}
        {view === 'sim' && <aside className="left wide"><div className="panel-body"><Suspense fallback={<Fallback />}><SimSetup /></Suspense></div></aside>}
        {view === 'pcb' && <aside className="left narrow"><Suspense fallback={<Fallback />}><LayersPanel /></Suspense></aside>}
        <main className="main">
          <Suspense fallback={<Fallback />}>
            {view === 'schematic' && <SchematicEditor />}
            {view === 'sim' && <SimView />}
            {view === 'pcb' && <PcbEditor />}
            {view === '3d' && <Viewer3D />}
            {view === 'fab' && <FabView />}
          </Suspense>
        </main>
        <aside className="right">
          <div className="panel-tabs">
            {panels.map((p) => (
              <button key={p.id} className={`panel-tab${shownPanel === p.id ? ' active' : ''}`} onClick={() => ui.patch({ panel: p.id })} title={p.label}>
                <Icon name={p.icon} size={15} /> {p.label}
              </button>
            ))}
          </div>
          <div className="panel-body">
            <Suspense fallback={<Fallback />}>
              {shownPanel === 'properties' && <PropertiesPanel />}
              {shownPanel === 'checks' && <ChecksPanel />}
              {shownPanel === 'parts' && <PartsPanel />}
              {shownPanel === 'assistant' && <AssistantPanel />}
              {shownPanel === 'results' && <SimResults />}
            </Suspense>
          </div>
        </aside>
      </div>
      <footer className="statusbar">
        <span>{status || 'Ready'}</span>
        <span className="spacer" />
        <SaveStatus onSaveFile={saveProject} />
      </footer>
      <PartEditorHost />
      <DialogHost />
    </div>
  );
}
