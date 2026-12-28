import { Check } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'
import type { secureApi } from './secure-api.ts'

// Only public Web build outputs. Never mount a directory or fall back to the
// application shell for an unknown API or artifact.
export function serveWeb(app: ReturnType<typeof secureApi>, instanceId: string,
  resources: ReadonlyMap<string, Buffer>) {
  if (!Check(id, instanceId)) throw new Error('Invalid deployment instance')
  const files = new Map<string, Buffer>()
  for (const [path, data] of resources) {
    if (typeof path !== 'string' || !/^\/(?:index\.html|sw\.js|assets\/[\w-]+\.(?:css|js))$/.test(path) ||
        !Buffer.isBuffer(data) || !data.length || files.has(path)) throw new Error('Unexpected web asset')
    files.set(path, Buffer.from(data))
  }
  const index = files.get('/index.html')
  if (!index || !files.has('/sw.js')) throw new Error('Incomplete web build')
  files.set('/', index)
  app.get('/web-instance', (_, reply) => reply.header('Cache-Control', 'no-store')
    .type('text/plain').send(instanceId))
  for (const [path, bytes] of files) {
    const type = path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : 'text/html'
    app.get(path, (_, reply) => reply
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'no-cache')
      .header('Referrer-Policy', 'no-referrer')
      .header('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
      .type(type + '; charset=utf-8').send(bytes))
  }
}
