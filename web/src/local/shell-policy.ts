type Pin = { path: string, bytes: number, sha256: string }
type Asset = Readonly<Pin & { url: string }>

function invalid(): never { throw new Error('INVALID_SHELL') }

function acceptsMime(path: string, type: string) {
  if (path === '/index.html') return type === 'text/html'
  if (path.endsWith('.css')) return type === 'text/css'
  return type === 'application/javascript' || type === 'text/javascript'
}

// Only trusted build output supplies pins. A network response cannot extend
// the list. No registration, account, CacheStorage or fallback routing here.
export function shellPolicy(platform: string, origin: string, pins: readonly Pin[]) {
  let address: URL
  try { address = new URL(origin) } catch { invalid() }
  if (platform !== 'web' || address.protocol !== 'https:' || address.origin !== origin) invalid()
  const assets = new Map<string, Asset>()
  for (const pin of pins) {
    if (!pin || typeof pin.path !== 'string' || (pin.path !== '/index.html' &&
        !/^\/assets\/[A-Za-z0-9_-]+\.(js|css)$/.test(pin.path)) ||
        !Number.isSafeInteger(pin.bytes) || pin.bytes <= 0 ||
        typeof pin.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(pin.sha256)) invalid()
    const url = origin + pin.path
    if (assets.has(url)) invalid()
    assets.set(url, Object.freeze({ ...pin, url }))
  }
  if (!assets.has(origin + '/index.html')) invalid()

  function key(request: Request) {
    if (request.method !== 'GET' || ['authorization', 'x-csrf-token', 'range', 'idempotency-key']
      .some(name => request.headers.has(name))) return null
    const url = request.url === origin + '/' ? origin + '/index.html' : request.url
    return assets.has(url) ? url : null
  }

  function installationRequests() {
    return Array.from(assets.keys(), url => new Request(url, {
      credentials: 'omit', cache: 'no-store', mode: 'same-origin', redirect: 'error', referrerPolicy: 'no-referrer',
    }))
  }

  // Return fresh bytes so personalized response headers and cookies cannot
  // enter the shell cache. Preserve document security policies on replay.
  async function checked(url: string, response: Response, expectedUrl: string) {
    const asset = assets.get(url)
    const headers = response.headers
    const mime = headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? ''
    if (!asset || response.status !== 200 || response.redirected || response.url !== expectedUrl ||
        !acceptsMime(asset.path, mime) || !response.body ||
        ['set-cookie', 'content-disposition', 'content-range', 'x-csrf-token'].some(name => headers.has(name)) ||
        /\b(no-store|private)\b/i.test(headers.get('cache-control') ?? '') ||
        headers.get('vary')?.split(',').some(name => name.trim().toLowerCase() !== 'accept-encoding')) invalid()

    const bytes = new Uint8Array(asset.bytes)
    const reader = response.body.getReader()
    let offset = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value.byteLength > bytes.length - offset) {
          await reader.cancel()
          invalid()
        }
        bytes.set(value, offset)
        offset += value.length
      }
    } finally {
      reader.releaseLock()
    }
    if (offset !== asset.bytes) invalid()
    const hash = await crypto.subtle.digest('SHA-256', bytes)
    if (Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('') !== asset.sha256) invalid()
    const safe = new Headers({ 'Content-Type': mime + '; charset=utf-8', 'X-Content-Type-Options': 'nosniff' })
    for (const name of ['Content-Security-Policy', 'Referrer-Policy', 'Permissions-Policy', 'X-Frame-Options',
      'Cross-Origin-Opener-Policy', 'Cross-Origin-Embedder-Policy', 'Cross-Origin-Resource-Policy']) {
      const value = headers.get(name)
      if (value) safe.set(name, value)
    }
    return new Response(bytes, { headers: safe })
  }
  // Our constructed cache entries have an empty URL. Never accept this
  // case from the network, even when the bytes happen to match.
  function verify(url: string, response: Response) {
    return checked(url, response, url)
  }
  function verifyCached(url: string, response: Response) {
    return checked(url, response, '')
  }
  const manifest = JSON.stringify([...assets.keys()].sort().map(url => {
    const { bytes, sha256 } = assets.get(url)!
    return [url, bytes, sha256]
  }))
  return Object.freeze({ manifest, key, installationRequests, verify, verifyCached })
}
