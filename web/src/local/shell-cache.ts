import type { shellPolicy } from './shell-policy.ts'

type Policy = ReturnType<typeof shellPolicy>
type StoragePort = {
  has(name: string): Promise<boolean>
  open(name: string): Promise<{ put(url: string, response: Response): Promise<void> }>
  match(url: string, options: { cacheName: string }): Promise<Response | undefined>
  delete(name: string): Promise<boolean>
}

type Candidate = Readonly<{ name: string, manifest: string, headers: Readonly<Record<string, string>> }>
const prefix = 'eln-web-shell-'

// The host supplies the exact completed candidate, never the first result of
// a global cache search. Missing entries are misses, altered ones are errors.
export async function readShell(policy: Policy, storage: Pick<StoragePort, 'match'>,
  candidate: Candidate, request: Request) {
  const url = policy.key(request)
  if (!url || candidate.manifest !== policy.manifest || !candidate.name.startsWith(prefix) ||
      !Object.hasOwn(candidate.headers, url)) return null
  const response = await storage.match(url, { cacheName: candidate.name })
  if (!response) return null
  if (JSON.stringify([...response.headers]) !== candidate.headers[url]) throw new Error('INVALID_SHELL')
  return policy.verifyCached(url, response)
}

// Prepare only. A worker must publish the result as a unit and retire old
// versions separately, after all clients using them have gone away.
export async function stageShell(policy: Policy, storage: StoragePort,
  fetcher: (request: Request) => Promise<Response>) {
  const name = prefix + crypto.randomUUID()
  if (await storage.has(name)) throw new Error('SHELL_EXISTS')
  const cache = await storage.open(name)
  try {
    const requests = policy.installationRequests()
    const headers: Record<string, string> = {}
    for (const request of requests) {
      const response = await policy.verify(request.url, await fetcher(request))
      headers[request.url] = JSON.stringify([...response.headers])
      await cache.put(request.url, response)
    }
    const candidate = Object.freeze({ name, manifest: policy.manifest, headers: Object.freeze(headers) })
    // A later write may have evicted an earlier asset. Check the entire
    // candidate after the last put, using exactly the offline read path.
    for (const request of requests) {
      if (!await readShell(policy, storage, candidate, request)) throw new Error('INCOMPLETE_SHELL')
    }
    return candidate
  } catch (error) {
    try {
      await storage.delete(name)
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], 'SHELL_CLEANUP_FAILED')
    }
    throw error
  }
}
