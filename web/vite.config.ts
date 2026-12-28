import { defineConfig } from 'vite'

export default defineConfig({
  // The capture preview is loaded dynamically outside Vite's entry scan.
  // Avoid a first-use optimizer reload when it imports flushSync.
  optimizeDeps: { include: ['react-dom'] },
  server: {
    fs: {
      deny: ['.env', '.env.*', '*.{crt,pem,key,keystore,jks,p12}', '**/.git/**', '**/.local/**'],
    },
  },
})
