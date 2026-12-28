import { X509Certificate } from 'node:crypto'
import type { IdentityOptions } from '../identity/routes.ts'
import { createDeployments } from '../ai/deployments.ts'
import { fixedEndpoint } from './fixed-endpoint.ts'
import { secureApi } from './secure-api.ts'
import { serveWeb } from './web-resources.ts'

type Config = Pick<IdentityOptions, 'pool' | 'origin' | 'limits'> & {
  storage: NonNullable<IdentityOptions['storage']>
  backup: Required<NonNullable<IdentityOptions['backup']>>
  instanceId: string
}

// The operator owns network binding, trusted chain provisioning, instance
// lifetime, storage and the pool. This factory opens no listener or database.
export function fixedHost(options: Config, tls: { key: Buffer, cert: Buffer },
  resources: ReadonlyMap<string, Buffer>) {
  const { origin, instanceId, hostname, host } = fixedEndpoint(options.origin, options.instanceId)
  const cert = new X509Certificate(tls.cert)
  const now = Date.now()
  if (cert.ca || !cert.checkHost(hostname, { subject: 'never' }) ||
      !(cert.validFromDate.getTime() <= now && now < cert.validToDate.getTime())) {
    throw new Error('INVALID_FIXED_CERTIFICATE')
  }
  const { pool, limits, storage, backup } = options
  if (!storage || !backup?.restore || !pool || !limits) throw new Error('INCOMPLETE_FIXED_HOST')
  const app = secureApi({ pool, limits, origin, storage, backup, deployments: createDeployments([]) },
    { key: tls.key, cert: tls.cert })
  app.addHook('onRequest', async (request, reply) => {
    if (request.headers.host !== host) return reply.code(421).send()
  })
  serveWeb(app, instanceId, resources)
  return app
}
