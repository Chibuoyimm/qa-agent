import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  // Keep React cached across changes to the workspace and journey editor.
  build: {
    rollupOptions: {
      output: {manualChunks: {react: ['react', 'react-dom/client']}},
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': process.env.QA_API_BASE_URL ?? 'http://127.0.0.1:8080',
    },
  },
})
