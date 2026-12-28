import { createHash, randomUUID } from 'node:crypto'
import { request } from 'node:https'
import { once } from 'node:events'
import { Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import type { IncomingMessage } from 'node:http'
import { afterAll, beforeAll, expect, test } from 'vitest'
import type { SourceReceipt } from '../../contracts/core.ts'
import { cluster } from '../../infra/local/cluster.ts'
import { localTls } from '../../infra/local/tls.ts'
import { secureApi } from '../../server/src/platform/secure-api.ts'
import { sourceFixture } from './source-fixture.ts'

const MiB = 1024 * 1024
let fixture: Awaited<ReturnType<typeof sourceFixture>>
let api: ReturnType<typeof secureApi>
let endpoint: string
let cert: Buffer

beforeAll(async () => {
  fixture = await sourceFixture()
  const { pool, origin, limits, root } = fixture
  const tls = localTls('test')
  cert = tls.cert
  const port = cluster('test').defaultPort === 55431 ? 18441 : 18442
  endpoint = 'https://localhost:' + port + '/api/v1'
  const storage = { root, maxFileBytes: limits.maxFileBytes, quotaBytes: 200 * MiB, freeReserveBytes: 256 * MiB }
  api = secureApi({ pool, origin, limits, storage }, tls)
  await api.listen({ host: '127.0.0.1', port })
})
afterAll(async () => {
  try { await api?.close() } finally { await fixture?.close() }
})

// Small deterministic chunks, including a partial last chunk, no source files in the repository.
function* chunks(bytes: number) {
  for (let offset = 0, i = 0; offset < bytes; offset += 65521, i++) {
    yield Buffer.alloc(Math.min(bytes - offset, 65521), (i * 31 + 7) % 251)
  }
}

async function send(path: string, payload?: object | number, other = false, key = randomUUID()) {
  const { origin, alpha, beta } = fixture
  const actor = other ? beta : alpha
  const upload = typeof payload === 'number'
  const req = request(endpoint + path, {
    method: upload ? 'PUT' : payload ? 'POST' : 'GET',
    ca: cert, family: 4, agent: false, rejectUnauthorized: true,
    headers: { origin, cookie: actor.cookie, 'x-csrf-token': actor.csrf,
      ...(payload ? { 'idempotency-key': key, 'content-type': upload ? 'application/octet-stream' : 'application/json' } : {}),
      ...(upload ? { 'content-length': payload } : {}) },
  })
  const response = once(req, 'response')
  if (upload) Readable.from(chunks(payload), { objectMode: false }).pipe(req)
  else req.end(payload ? JSON.stringify(payload) : undefined)
  return (await response)[0] as IncomingMessage
}

function manifest(bytes: number) {
  const hash = createHash('sha256')
  for (const part of chunks(bytes)) hash.update(part)
  const file = { name: '同名合成.bin', bytes, localFileId: randomUUID(), sha256: hash.digest('hex'),
    mediaType: 'application/octet-stream' }
  return { kind: 'managed', files: [file] as const }
}

test.each([25 * MiB - 1, 25 * MiB, 25 * MiB + 1, 100 * MiB])(
  'TLS upload, foreign denial and byte-exact retrieval at %i bytes', async bytes => {
    const input = manifest(bytes)
    const created = await send('/sources', input)
    expect(created.statusCode).toBe(201)
    const receipt = JSON.parse(await text(created)) as SourceReceipt
    const file = receipt.files[0]!
    expect(file.state).toBe('pending')
    const slot = '/sources/' + receipt.sourceId + '/files/' + file.fileId
    const key = randomUUID()
    for (let i = 0; i < (bytes === 25 * MiB + 1 ? 3 : 1); i++) {
      const uploaded = await send(slot, bytes, false, key)
      expect(uploaded.statusCode).toBe(200)
      expect(JSON.parse(await text(uploaded))).toEqual({ ...receipt, files: [{ ...file, state: 'verified' }] })
    }
    const download = '/files/' + file.fileId + '/content'
    const denied = await send(download, undefined, true)
    expect(denied.statusCode).toBe(404)
    expect(JSON.parse(await text(denied)).error.code).toBe('NOT_FOUND')
    const response = await send(download)
    expect(response.statusCode).toBe(200)
    expect(response.headers['cache-control']).toBe('no-store')
    const hash = createHash('sha256')
    let received = 0
    for await (const chunk of response) {
      hash.update(chunk)
      received += chunk.length
    }
    expect(received).toBe(bytes)
    expect(hash.digest('hex')).toBe(input.files[0].sha256)
  })

test('hard limit plus one byte is refused before reserving a slot', async () => {
  const count = async () => (await fixture.owner.query('SELECT count(*) AS count FROM files')).rows[0].count
  const before = await count()
  const refused = await send('/sources', manifest(100 * MiB + 1))
  expect(refused.statusCode).toBe(413)
  expect(JSON.parse(await text(refused)).error.code).toBe('FILE_TOO_LARGE')
  expect(await count()).toBe(before)
})
