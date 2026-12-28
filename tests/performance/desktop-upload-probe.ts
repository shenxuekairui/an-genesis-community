// The product sends a single streaming PUT per original, without part URLs.
// Pace consumption at the loopback server. No CDP network emulation, replay,
// header access, substitute response or change to the browser's fetch path.
import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import type { secureApi } from '../../server/src/platform/secure-api.ts'
import { testHostname } from '../core/fixed-test-tls.ts'

export const uploadBytes = 12 * 1024 * 1024
export const uploadBytesPerSecond = 384 * 1024
const threshold = 256 * 1024
const freshnessMs = 1500

type Feed = (raw: IncomingMessage) => Readable
const listeners = new Map<string, Map<string, Feed>>()

// Install once on the disposable secureApi before listen(). A probe is
// armed for one newly allocated (source, file) URL by its own Page only.
export function installUploadProbe(api: ReturnType<typeof secureApi>) {
  const slots = new Map<string, Feed>()
  api.server.once('listening', () => {
    const address = api.server.address()
    if (!address || typeof address === 'string' || address.address !== '127.0.0.1') return
    const origin = 'https://' + testHostname + ':' + address.port
    listeners.set(origin, slots)
    api.server.once('close', () => {
      if (listeners.get(origin) === slots) listeners.delete(origin)
      slots.clear()
    })
  })
  api.addHook('preParsing', async (request, _reply, payload) => {
    const feed = request.method === 'PUT' && slots.get(request.url)
    if (!feed) return payload
    if (payload !== request.raw) throw new Error('G34_UPLOAD_UNEXPECTED_STREAM')
    return feed(request.raw)
  })
}

export function uploadProbe(origin: string, sha256: string, fail: () => void) {
  const slots = listeners.get(origin)
  if (!slots) throw new Error('G34_UPLOAD_HOST')
  const release = new AbortController()
  let path: string | undefined
  let incoming: IncomingMessage | undefined
  let received = 0
  let last = 0
  let complete = false
  let stopped = false
  let notify!: () => void
  const ready = new Promise<void>(resolve => { notify = resolve })

  // Await between reads, not after the last chunk. With a small stream
  // high-water mark the sender must keep transferring to the actual socket.
  async function* paced(raw: IncomingMessage) {
    const hash = createHash('sha256')
    try {
      for await (const chunk of raw) {
        if (!Buffer.isBuffer(chunk) || !chunk.length || received + chunk.length > uploadBytes) {
          throw new Error('G34_UPLOAD_SIZE')
        }
        const now = performance.now()
        if (!release.signal.aborted && received && now - last > freshnessMs) fail()
        received += chunk.length
        last = now
        hash.update(chunk)
        if (received >= threshold) notify()
        yield chunk
        if (!release.signal.aborted && received < uploadBytes) {
          await delay(Math.ceil(chunk.length * 1000 / uploadBytesPerSecond), undefined,
            { signal: release.signal }).catch(error => { if (!release.signal.aborted) throw error })
        }
      }
      complete = raw.complete && received === uploadBytes && hash.digest('hex') === sha256
    } finally {
      if (!complete || !release.signal.aborted) fail()
    }
  }

  const feed: Feed = raw => {
    if (incoming || stopped) {
      fail()
      throw new Error('G34_UPLOAD_REPEATED')
    }
    incoming = raw
    return Readable.from(paced(raw), { objectMode: false, highWaterMark: 16 * 1024 })
  }
  return {
    ready,
    arm(slot: string) {
      if (path || stopped || slots.has(slot)) throw new Error('G34_UPLOAD_SLOT')
      path = slot
      slots.set(slot, feed)
    },
    active() {
      return !stopped && !release.signal.aborted && !!incoming && !incoming.complete && !incoming.destroyed &&
        !incoming.socket.destroyed && received >= threshold && received < uploadBytes &&
        performance.now() - last <= freshnessMs
    },
    release() { release.abort() },
    complete: () => complete,
    dispose() {
      if (stopped) return
      stopped = true
      if (path && slots.get(path) === feed) slots.delete(path)
      release.abort()
      if (incoming && !incoming.complete) incoming.destroy()
      notify()
    },
  }
}
