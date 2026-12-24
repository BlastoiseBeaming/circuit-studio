import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { backupPlugin } from './server/backup.ts';
import { bridgePlugin } from './server/bridge.ts';
import { proxyPlugin } from './server/proxy.ts';

export default defineConfig({
  plugins: [react(), proxyPlugin(), backupPlugin(), bridgePlugin()],
  cacheDir: process.env.VITE_CACHE ?? 'node_modules/.vite',
  server: { port: 5173, strictPort: true, host: '127.0.0.1' },
  test: { environment: 'node', include: ['src/**/*.test.ts', 'server/**/*.test.ts'], testTimeout: 30000 },
});
