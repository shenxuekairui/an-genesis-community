import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { createInterface } from 'node:readline'
import type { SourceReceipt } from '../../../contracts/core.ts'
import { isSourcePage, type SourcePage } from '../../../contracts/source-catalog.ts'
import type { testClient } from '../paired-accounts.ts'

type Client = ReturnType<typeof testClient>

// Only watch this isolated server's synthetic writes. Do not consume the request stream,
// print operation keys or treat a client exception alone as proof of an interrupted PUT.
export function replayProbe() {
  const attempts = new Map<string, string[]>()
  const interrupted: {
    path: string, attempt: number, declared: string | undefined, received: number | undefined, complete: boolean
  }[] = []
  function observe(req: IncomingMessage) {
    const path = req.url?.slice('/api/v1'.length)
    if (!path || !(req.method === 'PUT' ||
      req.method === 'POST' && (path === '/sources' || path === '/records'))) return
    const key = req.headers['idempotency-key']
    assert(typeof key === 'string' && key.length > 0)
    const keys = [...(attempts.get(path) ?? []), key]
    attempts.set(path, keys)
    if (req.method !== 'PUT') return

    // The HTTP parser may already have buffered body bytes when the hook runs.
    // Observe only this message's pushes. A data listener would start consuming it.
    let received = req.readableDidRead || req.readableEncoding || req.readableObjectMode
      ? undefined : req.readableLength
    const push = req.push
    req.push = function (this: IncomingMessage, ...args: Parameters<IncomingMessage['push']>) {
      const chunk: unknown = args[0]
      if (chunk !== null && received !== undefined) {
        received = Buffer.isBuffer(chunk) ? received + chunk.byteLength : undefined
      }
      return push.apply(this, args)
    }
    const declared = req.headers['content-length']
    req.once('aborted', () => interrupted.push({
      path, attempt: keys.length, declared, received, complete: req.complete,
    }))
  }
  const seen = new Set<string>()
  function check(path: string, count: number) {
    const keys = attempts.get(path) ?? []
    assert.equal(keys.length, count, 'unexpected write count')
    assert.equal(new Set(keys).size, 1, 'replay changed the operation key')
    assert(!seen.has(keys[0]!), 'operation key reused across writes')
    seen.add(keys[0]!)
    attempts.delete(path)
  }
  function finish(source: string, files: readonly { fileId: string }[], fault: string, secondBytes: number) {
    check('/sources', fault === 'createSource' ? 2 : 1)
    check('/records', 1)
    const [first, second] = files.map(f => '/sources/' + source + '/files/' + f.fileId)
    check(first!, 1)
    check(second!, fault === 'midPut' ? 2 : 1)
    assert.equal(attempts.size, 0)
    const aborted = interrupted.splice(0)
    assert.deepEqual(aborted.map(row => row.path), fault === 'midPut' ? [second] : [])
    const hit = aborted[0]
    if (!hit) return
    assert.equal(hit.attempt, 1, 'only the initial PUT may be interrupted')
    assert.equal(hit.declared, String(secondBytes), 'unexpected PUT content length')
    assert.equal(hit.complete, false, 'PUT already complete')
    assert(hit.received !== undefined && hit.received > 0 && hit.received < secondBytes,
      'server did not observe a partial PUT body')
    return hit.received
  }
  return { observe, finish }
}

export async function replayAttachments(java: string, input: string[], alpha: Client, beta: Client,
  probe: ReturnType<typeof replayProbe>) {
  const a = await readFile(new URL('../../device/slots/a/sample.txt', import.meta.url))
  const b = await readFile(new URL('../../device/slots/b/sample.txt', import.meta.url))
  assert.deepEqual([a.length, b.length], [54, 57])
  const sources = new Set<string>()
  const notes = new Set<string>()
  const slots = new Set<string>()
  async function get(path: string) {
    const result = await alpha.send('GET', path)
    assert.equal(result.status, 200)
    return result.body
  }
  async function inventory(): Promise<SourcePage['items'][number]> {
    const records = JSON.parse(await get('/records'))
    assert.equal(records.nextCursor, null)
    assert.deepEqual(records.items.map((row: { recordId: string }) => row.recordId).sort(), [...notes].sort())
    const page: unknown = JSON.parse(await get('/sources'))
    assert(isSourcePage(page, {}))
    assert.equal(page.nextCursor, null)
    assert.equal(page.items.length, sources.size + 1)
    const fresh = page.items.filter(item => !sources.has(item.sourceId))
    assert.equal(fresh.length, 1)
    return fresh[0]!
  }

  const peer = spawn(java, ['@build/interop/room.args', '--replay'], {
    cwd: 'android/app', windowsHide: true, timeout: 90000, stdio: ['pipe', 'pipe', 'ignore'],
  })
  const done = once(peer, 'close')
  try {
    const lines = createInterface({ input: peer.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]()
    async function next() {
      for (;;) {
        const line = await lines.next()
        assert(!line.done, 'JVM stopped before the next replay checkpoint')
        if (/^(PAUSED |DELIVERED )/.test(line.value)) return line.value
      }
    }
    peer.stdin.on('error', () => peer.kill())
    peer.stdin.write([...input, ''].join('\n'))
    for (const fault of ['createSource', 'midPut', 'uploadOriginal']) {
      // A 57-byte body can fit entirely in the transport buffer. Repeat whole fixture B
      // for the partial PUT so the sender emits a full 8192-byte block before failure.
      const originals = [a, fault === 'midPut' ? Buffer.alloc(b.length * 288, b) : b]
      for (let round = 0; round < 3; round++) {
        peer.stdin.write([fault, ...originals.map(bytes => bytes.toString('base64')), ''].join('\n'))
        assert.equal(await next(), 'PAUSED ' + fault)
        const partial = await inventory()
        assert.equal(partial.version, 1)
        assert.deepEqual(partial.files.map(f => f.state), fault === 'createSource' ? ['pending', 'pending']
          : fault === 'midPut' ? ['verified', 'pending'] : ['verified', 'verified'])
        peer.stdin.write('RETRY\n')
        const line = await next()
        assert.match(line, /^DELIVERED [a-f0-9-]{36}$/)
        const record = line.slice(10)
        assert(!notes.has(record))
        notes.add(record)
        const final = await inventory()
        assert.equal(final.sourceId, partial.sourceId)
        assert.equal(final.version, 1)
        sources.add(final.sourceId)
        assert.deepEqual(final.files, partial.files.map(file => ({ ...file, state: 'verified' })))
        assert.deepEqual(final.source, partial.source)
        assert(final.source.kind === 'managed')
        const received = probe.finish(final.sourceId, final.files, fault, originals[1]!.length)
        if (received !== undefined) {
          console.log('midPut round ' + (round + 1) + ': server received ' + received + '/' + originals[1]!.length + ' bytes')
        }
        const history = '/records/' + record + '/revisions'
        const { items } = JSON.parse(await get(history))
        assert.equal(items.length, 1)
        const note = items[0].snapshot
        assert.equal(note.recordId, record)
        assert.equal(note.version, 1)
        assert.equal(note.body, '')
        assert.deepEqual(note.sourceRefs, [{ sourceId: final.sourceId, version: 1 }])
        assert.equal((await beta.send('GET', history)).status, 404)
        for (const [index, manifest] of final.source.files.entries()) {
          const file: SourceReceipt['files'][number] = final.files[index]!
          assert(!slots.has(file.fileId))
          slots.add(file.fileId)
          const original = originals[index]!
          assert.equal(manifest.name, 'sample.txt')
          assert.equal(manifest.bytes, original.length)
          assert.equal(manifest.sha256, createHash('sha256').update(original).digest('hex'))
          const path: string = '/files/' + file.fileId + '/content'
          const download = await alpha.bytes(path)
          assert.equal(download.status, 200)
          assert.deepEqual(download.body, original)
          assert.equal((await beta.send('GET', path)).status, 404)
        }
      }
      console.log('PASS ' + fault + ' 3/3 independent attachment-only drafts, partial state, Room reopen and competing retries')
    }
    peer.stdin.end()
    assert.equal((await done)[0], 0)
    assert.deepEqual([sources.size, notes.size, slots.size], [9, 9, 18])
    console.log('PASS 9 managed sources, 9 single-revision notes, 18 ordered originals, stable write keys and account isolation')
  } finally {
    if (peer.exitCode === null) peer.kill()
    await done
  }
}
