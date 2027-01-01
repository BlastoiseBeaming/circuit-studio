import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { doc, ui } from './core/store';
import { startVault } from './core/browserVault';
import { startChats } from './ai/browserChats';
import { startStates } from './ai/browserStates';
import { startBridge } from './ai/bridge';
import { toast } from './ui/dialogs';
import './styles.css';

// Development aid: lets the browser console (and automated checks) reach the
// same stores the app is using.
if (import.meta.env.DEV) {
  (window as unknown as { __circuit: unknown }).__circuit = { doc, ui };
}

// The project comes out of the browser's database first, so the app never shows an empty one by mistake.
void startVault().then((note) => {
  // Each project has its conversation with the assistant; the one of this project comes back with it.
  startChats();
  // And the board states its assistant saved, which are kept beside it in the same way.
  startStates();
  // An assistant outside the app (through the MCP server) can work on the project that is open here.
  startBridge();
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
  if (note) toast(note, 'error');
});
