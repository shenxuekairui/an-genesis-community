import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { build, defineConfig, mergeConfig, type Plugin } from 'vite'
import base from './web/vite.config.ts'

const worker = fileURLToPath(new URL('./web/src/local/shell-worker.ts', import.meta.url))
const hash = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')

// Only this opt-in Web target publishes a worker. The APK build retains
// the ordinary Vite config and has no worker entry or registration.
const shell: Plugin = {
  name: 'eln-offline-shell',
  apply: 'build',
  transformIndexHtml: {
    order: 'pre',
    handler(html) {
      if (!html.includes('src="/src/main.tsx"')) throw new Error('Missing web entry')
      return html.replace('src="/src/main.tsx"', 'src="/src/platform/web-main.tsx"')
        .replace('<title>实验手记</title>', '<title>溯光·格物</title>')
    },
  },
  generateBundle: {
    order: 'post',
    async handler(_, bundle) {
      const pins = Object.values(bundle).map(item => {
        const path = '/' + item.fileName
        if (path !== '/index.html' && !/^\/assets\/[A-Za-z0-9_-]+\.(js|css)$/.test(path)) {
          throw new Error('Unexpected shell resource ' + path)
        }
        const bytes = item.type === 'chunk' ? item.code : item.source
        return { path, bytes: Buffer.byteLength(bytes), sha256: hash(bytes) }
      }).sort((a, b) => a.path.localeCompare(b.path))
      if (!pins.some(pin => pin.path === '/index.html')) throw new Error('Missing shell document')
      const result = await build({
        configFile: false, publicDir: false, logLevel: 'error',
        define: { SHELL_PINS: JSON.stringify(pins), SHELL_BUILD: JSON.stringify('__ELN_SHELL_BUILD_ID__') },
        build: { write: false, lib: { entry: worker, formats: ['es'], fileName: () => 'sw.js' } },
      })
      const files = [result].flat().flatMap(item => 'output' in item ? item.output : [])
      if (files.length !== 1 || files[0]?.type !== 'chunk') throw new Error('Unexpected worker output')
      const code = files[0].code
      if (!code.includes('__ELN_SHELL_BUILD_ID__')) throw new Error('Missing worker build ID')
      this.emitFile({ type: 'asset', fileName: 'sw.js',
        source: code.replaceAll('__ELN_SHELL_BUILD_ID__', hash(code)) })
    },
  },
}

export default defineConfig(mergeConfig(base, {
  publicDir: false, plugins: [shell], build: { outDir: '.local/offline' },
}))
