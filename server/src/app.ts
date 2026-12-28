import Fastify from 'fastify'

export function createServer() {
  const app = Fastify({
    logger: false,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } },
  })
  app.get('/healthz', async () => ({ status: 'ok', scope: 'process' }))
  return app
}
