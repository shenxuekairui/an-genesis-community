import Fastify from 'fastify'
import { identityRoutes, type IdentityOptions } from '../identity/routes.ts'

export function secureApi(options: IdentityOptions, tls: { key: Buffer, cert: Buffer }) {
  const app = Fastify({
    https: { ...tls, minVersion: 'TLSv1.2' },
    logger: false, requestIdHeader: false, bodyLimit: 64 * 1024,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } },
  })
  app.get('/healthz', async () => ({ status: 'ok', scope: 'process' }))
  app.register(identityRoutes, { ...options, prefix: '/api/v1' })
  return app
}
