import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    host: true,
    port: 5173,
    // overlay kept popping up behind the ingress, turned it off
    hmr: { overlay: false },
  },
});
