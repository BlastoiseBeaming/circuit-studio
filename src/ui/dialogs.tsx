// Prompt / confirm dialogs and toasts, callable from anywhere as promises.
import { useEffect, useRef, useState } from 'react';
import { Store, useStore } from '../core/store';

interface PromptReq {
  kind: 'prompt';
  title: string;
  label?: string;
  value: string;
  placeholder?: string;
  suggestions?: string[];
  resolve: (v: string | null) => void;
}
interface ConfirmReq {
  kind: 'confirm';
  title: string;
  message: string;
  okLabel?: string;
  danger?: boolean;
  resolve: (v: boolean) => void;
}
/** Something to read and close: a sentence and a list. */
interface ListReq {
  kind: 'list';
  title: string;
  message?: string;
  lines: string[];
  resolve: () => void;
}
interface Toast {
  id: number;
  text: string;
  tone: 'info' | 'error' | 'ok';
}
interface DialogState {
  req: PromptReq | ConfirmReq | ListReq | null;
  toasts: Toast[];
}

const dialogs = new Store<DialogState>({ req: null, toasts: [] });
let toastId = 0;

export function askText(o: { title: string; label?: string; value?: string; placeholder?: string; suggestions?: string[] }): Promise<string | null> {
  return new Promise((resolve) => dialogs.patch({ req: { kind: 'prompt', value: '', ...o, resolve } }));
}

export function askConfirm(o: { title: string; message: string; okLabel?: string; danger?: boolean }): Promise<boolean> {
  return new Promise((resolve) => dialogs.patch({ req: { kind: 'confirm', ...o, resolve } }));
}

/** Show a list of things the person should know about, until they close it. */
export function tell(o: { title: string; message?: string; lines: string[] }): Promise<void> {
  return new Promise((resolve) => dialogs.patch({ req: { kind: 'list', ...o, resolve } }));
}

export function toast(text: string, tone: Toast['tone'] = 'info'): void {
  const id = ++toastId;
  dialogs.set((s) => ({ ...s, toasts: [...s.toasts, { id, text, tone }] }));
  setTimeout(() => dialogs.set((s) => ({ ...s, toasts: s.toasts.filter((t) => t.id !== id) })), tone === 'error' ? 7000 : 3500);
}

function PromptDialog({ req }: { req: PromptReq }) {
  const [value, setValue] = useState(req.value);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // Focus after the opening click has finished: a dialog opened from a mouse
    // press would otherwise lose focus again to that same press.
    const t = setTimeout(() => {
      input.current?.focus();
      input.current?.select();
    }, 40);
    return () => clearTimeout(t);
  }, []);
  const done = (v: string | null) => {
    dialogs.patch({ req: null });
    req.resolve(v);
  };
  return (
    <div className="modal-backdrop" onPointerDown={(e) => e.target === e.currentTarget && done(null)}>
      <form
        className="modal"
        onSubmit={(e) => {
          e.preventDefault();
          done(value);
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') done(null);
        }}
      >
        <h3>{req.title}</h3>
        {req.label && <label className="field-label">{req.label}</label>}
        <input ref={input} className="input" value={value} placeholder={req.placeholder} onChange={(e) => setValue(e.target.value)} spellCheck={false} />
        {req.suggestions && req.suggestions.length > 0 && (
          <div className="chips">
            {req.suggestions.map((s) => (
              <button type="button" key={s} className="chip" onClick={() => done(s)}>
                {s}
              </button>
            ))}
          </div>
        )}
        <div className="modal-actions">
          <button type="button" className="btn" onClick={() => done(null)}>
            Cancel
          </button>
          <button type="submit" className="btn primary">
            OK
          </button>
        </div>
      </form>
    </div>
  );
}

function ConfirmDialog({ req }: { req: ConfirmReq }) {
  const ok = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const t = setTimeout(() => ok.current?.focus(), 40);
    return () => clearTimeout(t);
  }, []);
  const done = (v: boolean) => {
    dialogs.patch({ req: null });
    req.resolve(v);
  };
  return (
    <div className="modal-backdrop" onPointerDown={(e) => e.target === e.currentTarget && done(false)}>
      <div
        className="modal"
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') done(false);
        }}
      >
        <h3>{req.title}</h3>
        <p className="modal-text">{req.message}</p>
        <div className="modal-actions">
          <button className="btn" onClick={() => done(false)}>
            Cancel
          </button>
          <button ref={ok} className={`btn ${req.danger ? 'danger' : 'primary'}`} onClick={() => done(true)}>
            {req.okLabel ?? 'OK'}
          </button>
        </div>
      </div>
    </div>
  );
}

function ListDialog({ req }: { req: ListReq }) {
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const t = setTimeout(() => close.current?.focus(), 40);
    return () => clearTimeout(t);
  }, []);
  const done = () => {
    dialogs.patch({ req: null });
    req.resolve();
  };
  return (
    <div className="modal-backdrop" onPointerDown={(e) => e.target === e.currentTarget && done()}>
      <div className="modal wide" role="dialog" aria-label={req.title} onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Escape') done(); }}>
        <h3>{req.title}</h3>
        {req.message && <p className="modal-text">{req.message}</p>}
        <ul className="modal-list">{req.lines.map((l, i) => <li key={i}>{l}</li>)}</ul>
        <div className="modal-actions"><button ref={close} className="btn primary" onClick={done}>Close</button></div>
      </div>
    </div>
  );
}

export function DialogHost() {
  const req = useStore(dialogs, (s) => s.req);
  const toasts = useStore(dialogs, (s) => s.toasts);
  return (
    <>
      {req?.kind === 'prompt' && <PromptDialog key={req.title + req.value} req={req} />}
      {req?.kind === 'confirm' && <ConfirmDialog req={req} />}
      {req?.kind === 'list' && <ListDialog key={req.title} req={req} />}
      <div className="toasts">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.tone}`}>
            {t.text}
          </div>
        ))}
      </div>
    </>
  );
}

/** True when the user is typing in a field, so editor shortcuts should stay out of the way. */
export function isTyping(e: KeyboardEvent | React.KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  if (!t) return false;
  const tag = t.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || t.isContentEditable;
}

// ------------------------------------------------------------------ files

export function downloadBlob(name: string, data: BlobPart, mime = 'application/octet-stream'): void {
  const url = URL.createObjectURL(new Blob([data], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export function pickFile(accept: string): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.onchange = () => resolve(input.files?.[0] ?? null);
    input.addEventListener('cancel', () => resolve(null));
    input.click();
  });
}

/** Several files at once: a design that is kept in more than one. Empty when the person closed the window. */
export function pickFiles(accept: string): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.multiple = true;
    input.onchange = () => resolve([...(input.files ?? [])]);
    input.addEventListener('cancel', () => resolve([]));
    input.click();
  });
}

export const safeFileName = (s: string): string => s.trim().replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '') || 'project';
