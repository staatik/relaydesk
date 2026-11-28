import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react() as any],
  server: {
    port: 5173,
    proxy: {
      '/v1': 'http://127.0.0.1:8742',
      '/healthz': 'http://127.0.0.1:8742',
      '/readyz': 'http://127.0.0.1:8742',
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
});
