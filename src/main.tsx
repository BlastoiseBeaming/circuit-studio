import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { doc, ui } from './core/store';
import './styles.css';

// Development aid: lets the browser console (and automated checks) reach the
// same stores the app is using.
if (import.meta.env.DEV) {
  (window as unknown as { __circuit: unknown }).__circuit = { doc, ui };
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
