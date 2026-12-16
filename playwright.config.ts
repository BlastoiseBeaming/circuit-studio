// Click-through tests of the whole app in a real browser: `npm run test:ui`.
// They use the browser already installed (Edge; set UI_BROWSER=chrome for
// Chrome), a dev server of their own, and no network beyond it.
import { defineConfig } from '@playwright/test';

const PORT = 5199;

export default defineConfig({
  testDir: 'e2e',
  timeout: 60_000,
  expect: { timeout: 8_000 },
  fullyParallel: true,
  workers: 4,
  reporter: 'list',
  outputDir: 'node_modules/.cache/ui-tests',
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    channel: process.env.UI_BROWSER ?? 'msedge',
    viewport: { width: 1400, height: 860 },
    screenshot: 'only-on-failure',
  },
  // A server of its own, with its own cache, so that the app may be open at the same time.
  webServer: { command: `npx vite --port ${PORT} --bypass-lock`, env: { VITE_CACHE: 'node_modules/.vite-ui-tests' }, url: `http://127.0.0.1:${PORT}`, reuseExistingServer: false },
});
