import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
const root = path.resolve(import.meta.dirname, 'web');
export default defineConfig({
  root, plugins: [react()],
  build: { outDir: '../dist', emptyOutDir: true, modulePreload: { polyfill: false }, rollupOptions: { input: { portal: path.join(root, 'portal/index.html'), admin: path.join(root, 'admin/index.html'), wallet: path.join(root, 'wallet/index.html') } } },
  server: { proxy: { '/api': 'http://127.0.0.1:4600' } },
});
