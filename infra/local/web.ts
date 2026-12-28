import { build } from 'vite'
import { serveWeb } from '../../server/src/platform/web-resources.ts'
import type { secureApi } from '../../server/src/platform/secure-api.ts'

export async function buildWebResources() {
  const outputs = await build({
    root: 'web', configFile: 'web-offline.config.ts', logLevel: 'error', build: { write: false },
  })
  const files = new Map<string, Buffer>()
  for (const output of [outputs].flat()) {
    if (!('output' in output)) throw new Error('Unexpected watch mode')
    for (const file of output.output) {
      const path = '/' + file.fileName
      if (files.has(path)) {
        throw new Error('Unexpected web asset')
      }
      files.set(path, Buffer.from(file.type === 'chunk' ? file.code : file.source))
    }
  }
  return files
}

export async function attachWeb(app: ReturnType<typeof secureApi>, instanceId: string) {
  serveWeb(app, instanceId, await buildWebResources())
}
