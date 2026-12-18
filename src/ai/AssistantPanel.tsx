// Chat panel for the design assistant.
import { useEffect, useRef, useState } from 'react';
import { doc, ui, useStore } from '../core/store';
import { askConfirm, downloadBlob, safeFileName, toast } from '../ui/dialogs';
import { Icon } from '../ui/icons';
import { canUndoTurn, chat, clearChat, loadSettings, MODELS, saveSettings, sendMessage, stopChat, undoTurn, type AiSettings, type ChatItem, type Effort } from './chat';

const EXAMPLES = [
  'Add an RP2040 with everything it needs to run, powered from 5 V USB.',
  'Design a 3.3 V supply from a 5 V input for about 300 mA.',
  'Add a power LED on the 3.3 V rail.',
  'Lay out the board: USB on the left edge, as small as is sensible.',
  'Check my schematic and tell me what looks wrong.',
];

/** Minimal formatting for model replies: paragraphs, bullet lists, bold and inline code. */
function Rich({ text }: { text: string }) {
  const inline = (s: string, key: number) => {
    const parts = s.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
    return (
      <span key={key}>
        {parts.map((p, i) =>
          p.startsWith('**') && p.endsWith('**') ? <strong key={i}>{p.slice(2, -2)}</strong>
          : p.startsWith('`') && p.endsWith('`') ? <code key={i}>{p.slice(1, -1)}</code>
          : p,
        )}
      </span>
    );
  };
  const blocks: React.ReactNode[] = [];
  let list: string[] = [];
  const flush = () => {
    if (list.length) {
      blocks.push(<ul key={blocks.length}>{list.map((l, i) => <li key={i}>{inline(l, i)}</li>)}</ul>);
      list = [];
    }
  };
  for (const raw of text.split('\n')) {
    const line = raw.trimEnd();
    const bullet = /^\s*(?:[-*•]|\d+[.)])\s+(.*)$/.exec(line);
    if (bullet) {
      list.push(bullet[1]);
      continue;
    }
    flush();
    if (!line.trim()) continue;
    const heading = /^#{1,4}\s+(.*)$/.exec(line);
    blocks.push(heading ? <p key={blocks.length} className="chat-h">{inline(heading[1], 0)}</p> : <p key={blocks.length}>{inline(line, 0)}</p>);
  }
  flush();
  return <div className="rich">{blocks}</div>;
}

function Message({ item }: { item: ChatItem }) {
  if (item.role === 'notice') return <div className={`chat-notice ${item.tone ?? 'info'}`}>{item.text}</div>;
  if (item.role === 'user') return <div className="chat-msg user">{item.text}</div>;
  return (
    <div className="chat-msg assistant">
      {(item.tools ?? []).length > 0 && (
        <div className="chat-tools">
          {item.tools!.map((t) => (
            <div key={t.id} className={`chat-tool ${t.status}`} title={t.detail}>
              <Icon name={t.status === 'error' ? 'warn' : t.status === 'ok' ? 'check' : 'sync'} size={13} />
              <span>{t.label}{t.status === 'error' && t.detail ? `: ${t.detail}` : ''}</span>
            </div>
          ))}
        </div>
      )}
      {item.text && <Rich text={item.text} />}
      {item.changed && (
        <div className="chat-changed">
          {item.undone ? (
            <span className="muted">These design changes were undone.</span>
          ) : (
            <>
              <span>The assistant changed your design.</span>
              <button className="btn small" onClick={() => ui.patch({ view: 'schematic', fit: Date.now() })}>Show</button>
              {canUndoTurn(item.id) && <button className="btn small" onClick={() => undoTurn(item.id)} title="Revert everything the assistant did in this reply">Undo changes</button>}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function Settings({ value, onChange, onClose }: { value: AiSettings; onChange: (s: AiSettings) => void; onClose: () => void }) {
  const [show, setShow] = useState(false);
  return (
    <div className="chat-settings">
      <label className="field">
        <span className="field-label">Anthropic API key</span>
        <span className="row gap">
          <input
            className="input mono"
            type={show ? 'text' : 'password'}
            value={value.apiKey}
            placeholder="sk-ant-…"
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => onChange({ ...value, apiKey: e.target.value })}
          />
          <button className="btn small" onClick={() => setShow((s) => !s)}>{show ? 'Hide' : 'Show'}</button>
        </span>
      </label>
      <p className="muted small">
        The key is kept in this browser on this computer and sent only to Anthropic. It is never written into your project file. Create one in the Claude Console at{' '}
        <a className="link" href="https://platform.claude.com" target="_blank" rel="noreferrer">platform.claude.com</a>. Usage is billed to your API account, separately from any Claude subscription.
      </p>
      <div className="grid2">
        <label className="field">
          <span className="field-label">Model</span>
          <select className="input" value={value.model} onChange={(e) => onChange({ ...value, model: e.target.value })}>
            {MODELS.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
          </select>
        </label>
        <label className="field">
          <span className="field-label" title="Higher effort thinks longer and costs more">Effort</span>
          <select className="input" value={value.effort} onChange={(e) => onChange({ ...value, effort: e.target.value as Effort })}>
            <option value="low">Low</option>
            <option value="medium">Medium</option>
            <option value="high">High</option>
          </select>
        </label>
      </div>
      <p className="muted small">{MODELS.find((m) => m.id === value.model)?.note}</p>
      <div className="row gap">
        <button className="btn small primary" onClick={onClose} disabled={!value.apiKey.trim()}>Done</button>
        <button className="btn small" onClick={() => onChange({ ...value, apiKey: '' })}>Forget key</button>
      </div>
    </div>
  );
}

/** Save the conversation on screen as a file: text as it was written, or pages for printing. */
async function exportChat(kind: 'txt' | 'pdf'): Promise<void> {
  const items = chat.get().items, project = doc.get().name, date = new Date();
  try {
    // Loaded when asked for: the page writer is not needed for talking.
    const { chatPdf, chatText } = await import('./chatExport');
    const name = `${safeFileName(project)}_assistant_chat`;
    // The mark in front tells every Windows program that the text is UTF-8, so that ohm and micro signs survive.
    if (kind === 'txt') downloadBlob(`${name}.txt`, `\ufeff${chatText(items, { project, date })}`, 'text/plain;charset=utf-8');
    else downloadBlob(`${name}.pdf`, chatPdf(items, { project, date, paper: (await import('../print/pages')).homePaper(navigator.language) }), 'application/pdf');
  } catch (err) {
    toast(`The conversation could not be exported: ${err instanceof Error ? err.message : String(err)}`, 'error');
  }
}

function ExportMenu({ disabled }: { disabled: boolean }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    window.addEventListener('pointerdown', close);
    return () => window.removeEventListener('pointerdown', close);
  }, [open]);
  const item = (kind: 'txt' | 'pdf', icon: string, label: string) => (
    <button className="menu-item" onPointerDown={(e) => e.stopPropagation()} onClick={() => { setOpen(false); void exportChat(kind); }}>
      <Icon name={icon} size={15} /> <span>{label}</span>
    </button>
  );
  return (
    <div className="menu-wrap">
      <button className={`btn small ghost${open ? ' on' : ''}`} title="Save this conversation as a file" disabled={disabled} onPointerDown={(e) => e.stopPropagation()} onClick={() => setOpen((o) => !o)}>Export</button>
      {open && (
        <div className="menu">
          {item('txt', 'file', 'Text file (.txt)')}
          {item('pdf', 'print', 'PDF, to print or send')}
        </div>
      )}
    </div>
  );
}

/** A new conversation takes the place of this one for good, so it is asked first. */
async function newChat(): Promise<void> {
  if (await askConfirm({ title: 'Start a new chat', message: 'The conversation so far is removed from this browser, for this project. Export it first if you want to keep a copy. Your design is not touched.', okLabel: 'Start new chat', danger: true })) clearChat();
}

export function AssistantPanel() {
  const state = useStore(chat, (s) => s);
  const [settings, setSettings] = useState<AiSettings>(loadSettings);
  const [showSettings, setShowSettings] = useState(() => !loadSettings().apiKey);
  const [draft, setDraft] = useState('');
  const scroller = useRef<HTMLDivElement>(null);
  useStore(doc, () => doc.historyVersion);

  const update = (s: AiSettings) => {
    setSettings(s);
    saveSettings(s);
  };
  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [state.items, state.activity]);

  const send = (text: string) => {
    const t = text.trim();
    if (!t || state.busy || state.loading) return;
    setDraft('');
    void sendMessage(t, settings);
  };
  const hasKey = !!settings.apiKey.trim();

  return (
    <div className="chat">
      <div className="chat-head">
        <strong>Design assistant</strong>
        <span className="spacer" />
        <ExportMenu disabled={state.items.length === 0} />
        <button className="btn small ghost" title="Start a new conversation" onClick={() => void newChat()} disabled={state.items.length === 0}>New chat</button>
        <button className={`btn small ghost${showSettings ? ' on' : ''}`} title="API key and model" onClick={() => setShowSettings((s) => !s)}><Icon name="gear" size={15} /></button>
      </div>
      {showSettings && <Settings value={settings} onChange={update} onClose={() => setShowSettings(false)} />}
      {state.unkept && <div className="chat-notice error chat-unkept">This conversation is not being kept for next time: {state.unkept}. Export it to keep a copy.</div>}
      <div className="chat-scroll" ref={scroller}>
        {state.items.length === 0 && (
          <div className="chat-empty">
            <p>Ask about electronics, or ask for circuitry and the assistant will add it to your schematic for you to review.</p>
            {hasKey ? (
              <div className="chat-examples">
                {EXAMPLES.map((e) => <button key={e} className="chat-example" onClick={() => send(e)}>{e}</button>)}
              </div>
            ) : (
              <p className="muted small">Add your API key above to get started.</p>
            )}
            <p className="muted small">It reads real pin data from the parts library and runs the rule check on what it builds, but treat its output as a first draft: check it against the datasheets before ordering boards.</p>
            <p className="muted small">Every project keeps its own conversation in this browser, so it is still here when you open the program again. Export saves it as a file.</p>
          </div>
        )}
        {state.items.map((i) => <Message key={i.id} item={i} />)}
        {state.busy && <div className="chat-activity"><span className="spinner" /> {state.activity}</div>}
      </div>
      <form
        className="chat-input"
        onSubmit={(e) => {
          e.preventDefault();
          send(draft);
        }}
      >
        <textarea
          className="input"
          rows={3}
          value={draft}
          placeholder={hasKey ? 'Ask a question or describe the circuit you want…' : 'Add your API key in settings to chat'}
          disabled={!hasKey || state.loading}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              send(draft);
            }
          }}
        />
        {state.busy
          ? <button type="button" className="btn" onClick={stopChat}>Stop</button>
          : <button type="submit" className="btn primary" disabled={!hasKey || !draft.trim()} title="Send (Enter)"><Icon name="send" size={15} /></button>}
      </form>
    </div>
  );
}
