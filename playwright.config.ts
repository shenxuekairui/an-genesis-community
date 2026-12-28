import { defineConfig } from '@playwright/test'
import { existsSync } from 'node:fs'

const hasEdge = existsSync('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe')
const channel = process.env.ELN_CHANNEL ?? (hasEdge ? 'msedge' : undefined)
const port = Number(process.env.ELN_E2E_PORT ?? 5191)
if (![5191, 5192].includes(port)) throw new Error('ELN_E2E_PORT must be 5191 or 5192')
const baseURL = 'http://127.0.0.1:' + port
const apiPort = port - 2000
const apiURL = 'http://127.0.0.1:' + apiPort

export default defineConfig({
  testDir: 'tests/e2e',
  workers: 1,
  use: { baseURL, ...(channel ? { channel } : {}) },
  webServer: [
    { command: 'node node_modules/vite/bin/vite.js web --host 127.0.0.1 --strictPort --port ' + port, url: baseURL },
    { command: 'node server/src/main.ts', env: { API_PORT: String(apiPort) }, url: apiURL + '/healthz' },
  ],
  metadata: { apiURL },
})
