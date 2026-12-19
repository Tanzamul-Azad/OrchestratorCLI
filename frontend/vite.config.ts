import { defineConfig } from 'vite'
import path from 'path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'

const backendTarget = process.env.VITE_BACKEND_TARGET || 'http://127.0.0.1:8000'
const apiBase = process.env.VITE_API_BASE || '/api'
const normalizedApiBaseRaw = apiBase.startsWith('/') ? apiBase : `/${apiBase}`
const normalizedApiBase = normalizedApiBaseRaw.endsWith('/') && normalizedApiBaseRaw.length > 1
  ? normalizedApiBaseRaw.slice(0, -1)
  : normalizedApiBaseRaw

const backendProxy = {
  target: backendTarget,
  changeOrigin: false,
  configure(proxy: any) {
    proxy.on('error', (err: any, _req: any, res: any) => {
      const message = err?.code || err?.message || 'backend unavailable'
      console.warn(`[vite] backend proxy unavailable: ${message}`)
      if (res && !res.headersSent) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ detail: 'Backend is starting or unavailable' }))
      }
    })
  },
}

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
  ],
  server: {
    proxy: {
      [normalizedApiBase]: backendProxy,
      '/health': backendProxy,
      '/ws': {
        target: backendTarget.replace(/^http/, 'ws'),
        ws: true,
        changeOrigin: false,
        configure(proxy: any) {
          proxy.on('error', (err: any, _req: any, res: any) => {
            const message = err?.code || err?.message || 'backend unavailable'
            console.warn(`[vite] ws proxy unavailable: ${message}`)
            if (res && typeof res.writeHead === 'function' && !res.headersSent) {
              res.writeHead(503, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ detail: 'Backend is starting or unavailable' }))
            } else if (res && typeof res.destroy === 'function') {
              res.destroy()
            }
          })
          proxy.on('proxyReqWs', (_proxyReq: any, _req: any, socket: any) => {
            socket?.on('error', (err: any) => {
              const message = err?.code || err?.message || 'socket error'
              console.warn(`[vite] ws proxy socket error: ${message}`)
            })
          })
        },
      },
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks: {
          // Stable vendors get their own chunks so app updates don't bust them,
          // and xterm is shared by the lazy ProcessesView/TerminalFullscreen views.
          'vendor-react': ['react', 'react-dom', 'react-router'],
          'vendor-motion': ['motion'],
          'vendor-markdown': ['react-markdown', 'remark-gfm'],
          'vendor-xterm': ['@xterm/xterm', '@xterm/addon-fit'],
        },
      },
    },
  },
  assetsInclude: ['**/*.svg', '**/*.csv'],
})
