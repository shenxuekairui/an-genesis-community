import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import { exampleSession } from '../../../contracts/examples.ts'
import type { TrashEntry } from '../../../contracts/trash.ts'
import type { TrashPreview, TrashPreviewRequest } from '../../../contracts/trash-preview.ts'
import { createSessionClient } from './session-client.ts'

const signal = new AbortController().signal
const route = '/api/v1/trash'
const target: TrashPreviewRequest = { kind: 'record', id: randomUUID(), version: 2 }
const preview: TrashPreview = {
  target, counts: {
    versions: 2, activeRecords: 0, historicalRecords: 1, activeWorkflows: 0, historicalWorkflows: 0,
    folders: 1, snapshots: 0, files: 0, pendingFiles: 0,
  },
}
const entry: TrashEntry = { target, trashId: randomUUID(), deletedAt: '2026-12-25T00:01:02.123456Z' }
const restored = { trashId: entry.trashId, target, restored: true }
const page = (items: TrashEntry[] = [entry], nextCursor: string | null = null) => Response.json({
  items: items.map(item => ({ ...item, summary: '合成摘要' })), nextCursor,
})

async function bind(...responses: (Response | Promise<Response>)[]) {
  const calls: { url: string, init: RequestInit }[] = []
  const client = createSessionClient(async (url, init) => {
    if (url === '/api/v1/session') return Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'alpha' } })
    if (url === '/api/v1/sessions') {
      return Response.json({ ...exampleSession, userId: randomUUID(), spaceId: randomUUID() },
        { headers: { 'X-CSRF-Token': 'beta' } })
    }
    calls.push({ url: String(url), init: init! })
    return responses.shift()!
  })
  const account = await client.current()
  return { client, account, calls, port: client.bindTrash(account) }
}

test('preview is read-only, moving and restoring use separate operation keys and the exact issued target', async () => {
  const { port, calls } = await bind(Response.json(preview), Response.json(entry, { status: 201 }),
    page(), Response.json(restored))
  const moveKey = randomUUID()
  const restoreKey = randomUUID()
  const impact = await port.preview(target, signal)
  expect(impact).toStrictEqual(preview)
  expect(await port.move(impact, moveKey, signal)).toStrictEqual(entry)
  const list = await port.list('trash', null, signal)
  expect(list).toStrictEqual({
    items: [{ target, entry, label: '合成摘要 · ' + target.id.slice(0, 8) }], nextCursor: null,
  })
  await expect(port.restore(list.items[0]!.entry!, restoreKey, signal)).resolves.toBeUndefined()
  expect(calls.map(call => call.url)).toEqual([
    route + '/preview', route, route + '?summary=true&limit=30', route + '/' + entry.trashId + '/restore',
  ])
  expect(calls.map(({ init }) => init.body && JSON.parse(String(init.body)))).toEqual([
    target, { preview, confirm: true }, undefined, { confirm: true },
  ])
  for (const [index, { init }] of calls.entries()) {
    const headers = new Headers(init.headers)
    expect(headers.get('X-CSRF-Token')).toBe('alpha')
    expect(headers.get('Idempotency-Key')).toBe([null, moveKey, null, restoreKey][index])
    expect(init).toMatchObject({
      method: index === 2 ? 'GET' : 'POST', cache: 'no-store', credentials: 'same-origin',
      mode: 'same-origin', redirect: 'error', referrerPolicy: 'no-referrer',
    })
  }
})

test('active lists select the record or source head and never supply a restore handle', async () => {
  const now = '2026-12-25T00:01:02.123Z'
  const record = {
    recordId: target.id, revisionId: randomUUID(), version: 2, kind: 'note', body: '合成记录', sourceRefs: [],
    occurred: { precision: 'unknown', localDate: null }, execution: 'draft', sections: {}, relatedIds: [],
    filing: 'unfiled', createdAt: now, modifiedAt: now, events: [], mergedInto: null, mergedIds: [],
  }
  const source = {
    sourceId: randomUUID(), version: 3, createdAt: now, note: null, files: [],
    source: { kind: 'text', text: '合成来源' },
  }
  const { port } = await bind(
    Response.json({ items: [record], nextCursor: null, distinctRunCount: 0, scope: { folderId: null }, asOf: now }),
    Response.json({ items: [source], nextCursor: null }),
  )
  const records = await port.list('record', null, signal)
  const sources = await port.list('source', null, signal)
  expect(records.items[0]!.target).toEqual(target)
  expect(sources.items[0]!.target).toEqual({ kind: 'source', id: source.sourceId, version: 3 })
  for (const item of [...records.items, ...sources.items]) {
    expect(item.label.trim()).not.toBe('')
    expect(item.entry).toBeUndefined()
  }
})

test('a preview must match the target, version, kind and impact invariants', async () => {
  const invalid = [
    { ...preview, target: { ...target, id: randomUUID() } },
    { ...preview, target: { ...target, version: 1 }, counts: { ...preview.counts, versions: 1 } },
    { ...preview, target: { ...target, kind: 'source' }, counts: { ...preview.counts, folders: 0 } },
    { ...preview, counts: { ...preview.counts, versions: 3 } },
    { ...preview, counts: { ...preview.counts, files: 1 } },
    { ...preview, token: 'untrusted' },
  ]
  const { port, calls } = await bind(...invalid.map(value => Response.json(value)))
  await expect(port.preview({ ...target, version: 0 }, signal)).rejects.toThrow('INVALID_INPUT')
  for (const _ of invalid) await expect(port.preview(target, signal)).rejects.toThrow('INVALID_RESPONSE')
  expect(calls).toHaveLength(invalid.length)
})

test('a fresh preview supersedes an older estimate even for the same object version', async () => {
  const updated = { ...preview, counts: { ...preview.counts, folders: 2 } }
  const { client, account, port, calls } = await bind(Response.json(preview), Response.json(updated))
  const old = await port.preview(target, signal)
  const current = await port.preview(target, signal)
  for (const fake of [old, updated, { ...current }, { ...current, counts: preview.counts }]) {
    await expect(port.move(fake, randomUUID(), signal)).rejects.toThrow('INVALID_INPUT')
  }
  await expect(client.bindTrash(account).move(current, randomUUID(), signal)).rejects.toThrow('INVALID_INPUT')
  await expect(port.move(current, '../bad', signal)).rejects.toThrow('INVALID_INPUT')
  if (Reflect.set(current.counts, 'folders', 99)) {
    await expect(port.move(current, randomUUID(), signal)).rejects.toThrow('INVALID_INPUT')
  }
  expect(calls).toHaveLength(2)
})

test('a server-side change of impact requires a new review and never retries a move on its own', async () => {
  const { port, calls } = await bind(Response.json(preview), Response.json({
    error: { code: 'STALE_PREVIEW', requestId: randomUUID(), retryable: false },
  }, { status: 409 }))
  const impact = await port.preview(target, signal)
  await expect(port.move(impact, randomUUID(), signal)).rejects.toMatchObject({ code: 'STALE_PREVIEW', status: 409 })
  expect(calls.map(call => call.url)).toEqual([route + '/preview', route])
})

test('cancelled writes stay local and a move receipt can be restored directly', async () => {
  const { port, calls } = await bind(Response.json(preview), Response.json(entry, { status: 201 }),
    Response.json(restored))
  const impact = await port.preview(target, signal)
  await expect(port.move(impact, randomUUID(), AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  const moved = await port.move(impact, randomUUID(), signal)
  await expect(port.restore(moved, randomUUID(), AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  await port.restore(moved, randomUUID(), signal)
  expect(calls.map(call => call.url)).toEqual([route + '/preview', route, route + '/' + entry.trashId + '/restore'])
})

test('a move receipt cannot substitute another object, version or status', async () => {
  for (const response of [
    Response.json({ ...entry, target: { ...target, id: randomUUID() } }, { status: 201 }),
    Response.json({ ...entry, target: { ...target, version: 1 } }, { status: 201 }),
    Response.json(entry),
  ]) {
    const { port } = await bind(Response.json(preview), response)
    const impact = await port.preview(target, signal)
    await expect(port.move(impact, randomUUID(), signal)).rejects.toThrow('INVALID_RESPONSE')
  }
})

test('copied, replaced, modified and foreign handles cannot restore an item', async () => {
  const replacement = { ...entry, trashId: randomUUID() }
  const { client, account, port, calls } = await bind(page(), page([replacement]))
  const old = (await port.list('trash', null, signal)).items[0]!.entry!
  const current = (await port.list('trash', null, signal)).items[0]!.entry!
  for (const fake of [old, replacement, { ...current }, { ...current, trashId: entry.trashId }]) {
    await expect(port.restore(fake, randomUUID(), signal)).rejects.toThrow('INVALID_INPUT')
  }
  await expect(client.bindTrash(account).restore(current, randomUUID(), signal)).rejects.toThrow('INVALID_INPUT')
  await expect(port.restore(current, '', signal)).rejects.toThrow('INVALID_INPUT')
  if (Reflect.set(current.target, 'version', 42)) {
    await expect(port.restore(current, randomUUID(), signal)).rejects.toThrow('INVALID_INPUT')
  }
  expect(calls).toHaveLength(2)
})

test('restore must acknowledge both the trash handle and its original target', async () => {
  for (const receipt of [
    { ...restored, trashId: randomUUID() }, { ...restored, target: { ...target, id: randomUUID() } },
    { ...restored, target: { ...target, version: 1 } }, { ...restored, restored: false },
  ]) {
    const { port } = await bind(page(), Response.json(receipt))
    const item = (await port.list('trash', null, signal)).items[0]!.entry!
    await expect(port.restore(item, randomUUID(), signal)).rejects.toThrow('INVALID_RESPONSE')
  }
})

test('the next page advances past the issued handle and cannot repeat its boundary', async () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({
    ...entry, target: { ...target, id: randomUUID() },
    trashId: '00000000-0000-4000-8000-' + String(i + 1).padStart(12, '0'),
  }))
  const last = rows[29]!
  const { port, calls } = await bind(page(rows, last.trashId), page([last]))
  for (const cursor of ['../bad', randomUUID()]) {
    await expect(port.list('trash', cursor, signal)).rejects.toThrow('INVALID_INPUT')
  }
  const first = await port.list('trash', null, signal)
  expect(first.nextCursor).toBe(last.trashId)
  await expect(port.list('trash', first.nextCursor, signal)).rejects.toThrow('INVALID_RESPONSE')
  expect(calls.map(call => call.url)).toEqual([route + '?summary=true&limit=30', route + '?summary=true&limit=30&after=' + last.trashId])
})

test('malformed pages, duplicate handles and incomplete pages with cursors are rejected', async () => {
  const invalid = [
    Response.json({ items: [entry], nextCursor: null }),
    page([], randomUUID()), page([entry], entry.trashId), page([entry, entry]),
    page([{ ...entry, deletedAt: 'invalid' }]), page([entry], '../bad'),
  ]
  const { port } = await bind(...invalid)
  for (const _ of invalid) await expect(port.list('trash', null, signal)).rejects.toThrow('INVALID_RESPONSE')
})

test('holds validate server identity and reasons, without issuing a write or consuming restore', async () => {
  const result = { ...preview, trashId: entry.trashId, holds: ['HISTORY', 'FOLDER'] }
  const { port, calls } = await bind(page(), Response.json(result),
    Response.json({ ...result, holds: [] }), Response.json({ ...result, trashId: randomUUID() }),
    Response.json(restored))
  const selected = (await port.list('trash', null, signal)).items[0]!.entry!
  await expect(port.holds({ ...selected }, signal)).rejects.toThrow('INVALID_INPUT')
  await expect(port.holds(selected, signal)).resolves.toEqual(result)
  expect(calls[1]!.url).toBe(route + '/' + entry.trashId + '/holds')
  expect(calls[1]!.init.method ?? 'GET').toBe('GET')
  expect(new Headers(calls[1]!.init.headers).has('idempotency-key')).toBe(false)
  await expect(port.holds(selected, signal)).rejects.toThrow('INVALID_RESPONSE')
  await expect(port.holds(selected, signal)).rejects.toThrow('INVALID_RESPONSE')
  await port.restore(selected, randomUUID(), signal)
  expect(calls).toHaveLength(5)
})

test('a replaced entry or account invalidates a late holds response', async () => {
  for (const swap of [true, false]) {
    let finish!: (response: Response) => void
    const pending = new Promise<Response>(resolve => { finish = resolve })
    const { client, port } = await bind(page(), pending, page([{ ...entry, trashId: randomUUID() }]))
    const selected = (await port.list('trash', null, signal)).items[0]!.entry!
    const loading = port.holds(selected, signal).catch(error => error)
    if (swap) await client.login('synthetic', 'synthetic')
    else await port.list('trash', null, signal)
    finish(Response.json({ ...preview, trashId: entry.trashId, holds: ['HISTORY', 'FOLDER'] }))
    expect(await loading).toMatchObject({ code: swap ? 'STALE_SESSION' : 'INVALID_INPUT' })
  }
})

test('account switching discards a late preview and invalidates prior bindings', async () => {
  let release!: (response: Response) => void
  const waiting = new Promise<Response>(resolve => { release = resolve })
  const { client, account, port, calls } = await bind(page(), waiting)
  const selected = (await port.list('trash', null, signal)).items[0]!.entry!
  const pending = port.preview(target, signal).catch(error => error)
  const beta = await client.login('synthetic', 'synthetic')
  release(Response.json(preview))
  expect(await pending).toMatchObject({ code: 'STALE_SESSION' })
  expect(() => client.bindTrash(account)).toThrow('STALE_SESSION')
  await expect(port.list('trash', null, signal)).rejects.toThrow('STALE_SESSION')
  await expect(port.restore(selected, randomUUID(), signal)).rejects.toThrow('STALE_SESSION')
  await expect(client.bindTrash(beta).restore(selected, randomUUID(), signal)).rejects.toThrow('INVALID_INPUT')
  expect(calls).toHaveLength(2)
})

const eligible = { target, trashId: entry.trashId, holds: [],
  counts: { ...preview.counts, folders: 0, historicalRecords: 0 } }
const purged = { target, trashId: entry.trashId, purged: true }
const consent = { confirmPermanent: true, acknowledgeCopies: true } as const

test('only a fresh dedicated purge review can be sent, and the key is bound through receipt loss', async () => {
  const { port, calls } = await bind(page(), Response.json(eligible), Response.json(eligible),
    Response.json({ ...purged, trashId: randomUUID() }), Response.json(purged))
  const selected = (await port.list('trash', null, signal)).items[0]!.entry!
  const view = await port.holds(selected, signal)
  const key = randomUUID()
  const send = (body: typeof consent & { preview: typeof view }, operation = key) =>
    port.purgeRecord!(selected, body, operation, signal)
  await expect(send({ ...consent, preview: view })).rejects.toThrow('INVALID_INPUT')
  const check = await port.previewPurge!(selected, signal)
  const body = { ...consent, preview: check }
  await expect(send(structuredClone(body))).rejects.toThrow('INVALID_INPUT')
  await expect(port.move(check, key, signal)).rejects.toThrow('INVALID_INPUT')
  check.counts.versions++
  await expect(send(body)).rejects.toThrow('INVALID_INPUT')
  check.counts.versions--
  await expect(send(body)).rejects.toThrow('INVALID_RESPONSE')
  await expect(send(body, randomUUID())).rejects.toThrow('INVALID_INPUT')
  await expect(send(body)).resolves.toBeUndefined()
  await expect(send(body)).rejects.toThrow('INVALID_INPUT')
  expect(calls).toHaveLength(5)
  for (const { url, init } of calls.slice(-2)) {
    expect(url).toBe(route + '/' + entry.trashId + '/purge')
    expect(init.method).toBe('POST')
    expect(new Headers(init.headers).get('Idempotency-Key')).toBe(key)
    expect(JSON.parse(String(init.body))).toEqual(body)
  }
})

test('late or protected reviews and a previous login cannot authorize a purge', async () => {
  let finish!: (response: Response) => void
  const pending = new Promise<Response>(resolve => { finish = resolve })
  const { client, port, calls } = await bind(page(), pending, Response.json({ ...eligible, holds: ['ACTIVE_RUN'] }),
    Response.json(eligible))
  const selected = (await port.list('trash', null, signal)).items[0]!.entry!
  const late = port.previewPurge!(selected, signal).catch(error => error)
  const blocked = await port.previewPurge!(selected, signal)
  finish(Response.json(eligible))
  expect(await late).toMatchObject({ code: 'INVALID_RESPONSE' })
  await expect(port.purgeRecord!(selected, { ...consent, preview: blocked }, randomUUID(), signal))
    .rejects.toThrow('INVALID_INPUT')
  const check = await port.previewPurge!(selected, signal)
  await client.login('synthetic', 'synthetic')
  await expect(port.purgeRecord!(selected, { ...consent, preview: check }, randomUUID(), signal))
    .rejects.toThrow('STALE_SESSION')
  expect(calls).toHaveLength(4)
})
