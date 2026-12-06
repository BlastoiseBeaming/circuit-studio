import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { proxyPlugin } from './server/proxy.ts';

export default defineConfig({
  plugins: [react(), proxyPlugin()],
  server: { port: 5173, strictPort: true, host: '127.0.0.1' },
  test: { environment: 'node', include: ['src/**/*.test.ts'], testTimeout: 30000 },
});
