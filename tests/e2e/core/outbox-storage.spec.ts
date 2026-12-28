import { createHash, randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { Owner } from '../../../web/src/local/tab-fence.ts'
import { createSyntheticNotebookPng } from '../../scenarios/a/synthetic-media.ts'

const modulePath = '/src/local/outbox.ts'
const initial: Owner = { instanceId: 'synthetic', userId: randomUUID(), spaceId: randomUUID(), generation: randomUUID() }
const draftId = randomUUID()
const draft = { draftId, expectedVersion: 0, text: '  合成笔记 🧪\n', files: [], external: [] }

async function openTab(page: Page, name: string, offline = false) {
  await page.goto('/')
  // Load the code online. The database must reopen and read with no network.
  const api = await page.evaluateHandle(async path =>
    await import(path) as typeof import('../../../web/src/local/outbox.ts'), modulePath)
  if (offline) await page.context().setOffline(true)
  return api.evaluateHandle(async ({ openOutbox }, name) => openOutbox(name), name)
}

type Tab = Awaited<ReturnType<typeof openTab>>

async function inspect(tab: Tab) {
  return tab.evaluate(async (db, { initial, draftId }) => {
    const row = await db.load(initial, draftId)
    if (!row) throw new Error('missing local draft')
    const bytes = await Promise.all(row.input.files.map(async file =>
      Array.from(new Uint8Array(await row.blobs.get(file.localFileId)!.arrayBuffer()))))
    return { bytes, input: row.input, version: row.version, checkpoint: row.checkpoint, recordKey: row.recordKey }
  }, { initial, draftId })
}

test('offline reopen preserves ordered same-name originals, text and all operation keys', async ({ page, context }) => {
  const name = 'synthetic-outbox-' + randomUUID()
  const first = await openTab(page, name)
  expect(await first.evaluate(db => db.active())).toBeNull()
  expect(await first.evaluate((db, owner) => db.switchOwner(null, owner), initial)).toBe(true)
  const bytes = [1, 2].map(pageNumber => Array.from(createSyntheticNotebookPng({
    width: 16, height: 16, seed: 'outbox', tag: 'synthetic', paletteIndex: pageNumber, pageNumber,
  })))
  const files = bytes.map(data => ({
    localFileId: randomUUID(), name: '同名.png', bytes: data.length, mediaType: 'image/png',
    sha256: createHash('sha256').update(Uint8Array.from(data)).digest('hex'),
  }))
  expect(files[0]!.sha256).not.toBe(files[1]!.sha256)
  const input = { ...draft, files }
  const saved = await first.evaluate((db, { initial, input, bytes }) => {
    const slots = new Map(input.files.map((f, i) =>
      [f.localFileId, new File([Uint8Array.from(bytes[i]!)], f.name, { type: f.mediaType })] as const).reverse())
    return db.save(initial, input, slots, 65536)
  }, { initial, input, bytes })
  expect(saved).toEqual({ draftId, version: 1, state: { state: 'local' } })
  const before = await inspect(first)
  expect(before).toMatchObject({ input, bytes, version: 1 })
  const journal = JSON.parse(before.checkpoint.payload)
  expect(journal).toMatchObject({ input, sequence: 0, receipts: [] })
  expect(journal.keys).toHaveLength(4)
  expect(before.recordKey).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  expect(new Set([...journal.keys, before.recordKey]).size).toBe(5)
  await page.close()
  const reopened = await openTab(await context.newPage(), name, true)
  expect(await reopened.evaluate(db => db.active())).toEqual(initial)
  expect(await inspect(reopened)).toEqual(before)
  await reopened.evaluate(db => db.close())
})

test('two tabs editing the same baseline keep one winner and the entire old version', async ({ page, context }) => {
  const name = 'synthetic-outbox-' + randomUUID()
  const a = await openTab(page, name)
  const b = await openTab(await context.newPage(), name)
  expect(await a.evaluate((db, owner) => db.switchOwner(null, owner), initial)).toBe(true)
  const save = (tab: Tab, text: string, expectedVersion: number) =>
    tab.evaluate((db, { initial, input }) => db.save(initial, input, new Map(), 65536),
      { initial, input: { ...draft, text, expectedVersion } })
  await save(a, draft.text, 0)
  const first = await inspect(a)
  const results = await Promise.allSettled([save(a, '甲', 1), save(b, '乙', 1)])
  expect(results.filter(r => r.status === 'fulfilled')).toEqual([
    { status: 'fulfilled', value: { draftId, version: 2, state: { state: 'local' } } },
  ])
  const text = results[0].status === 'fulfilled' ? '甲' : '乙'
  const latest = await inspect(b)
  expect(latest).toMatchObject({ input: { ...draft, text, expectedVersion: 1 }, version: 2 })
  expect(latest.recordKey).not.toBe(first.recordKey)
  expect(JSON.parse(latest.checkpoint.payload).keys).not.toEqual(JSON.parse(first.checkpoint.payload).keys)
  const old = await a.evaluate((db, args) => db.load(args.initial, args.draftId, 1), { initial, draftId })
  expect(old).toMatchObject({ input: draft, version: 1, recordKey: first.recordKey, checkpoint: first.checkpoint })
  await Promise.all([a, b].map(tab => tab.evaluate(db => db.close())))
})

test('an identical draft ID remains isolated by instance, user and space across logins', async ({ page, context }) => {
  const name = 'synthetic-outbox-' + randomUUID()
  const tab = await openTab(page, name)
  const peer = await openTab(await context.newPage(), name)
  const change = (from: Owner | null, to: Owner) =>
    peer.evaluate((db, args) => db.switchOwner(args.from, args.to), { from, to })
  const read = (owner: Owner) => tab.evaluate((db, args) => db.load(args.owner, args.draftId), { owner, draftId })
  const save = (owner: Owner, text: string, expectedVersion = 0) =>
    tab.evaluate((db, args) => db.save(args.owner, args.input, new Map(), 65536),
      { owner, input: { ...draft, text, expectedVersion } })
  expect(await change(null, initial)).toBe(true)
  await save(initial, draft.text)
  const first = await read(initial)
  expect(first).toMatchObject({ version: 1, input: draft })
  let current = initial
  for (const key of ['userId', 'spaceId', 'instanceId'] as const) {
    const next = { ...initial, [key]: randomUUID(), generation: randomUUID() }
    expect(await change(current, next)).toBe(true)
    expect(await change(current, { ...initial, generation: randomUUID() })).toBe(false)
    await expect(read(current)).rejects.toThrow()
    await expect(save(current, '旧账号', 1)).rejects.toThrow()
    expect(await read(next)).toBeNull()
    await save(next, key)
    expect(await read(next)).toMatchObject({ version: 1, input: { text: key } })
    current = next
  }
  const renewed = { ...initial, generation: randomUUID() }
  expect(await change(current, renewed)).toBe(true)
  await expect(read(initial)).rejects.toThrow()
  await expect(save(initial, '过期会话', 1)).rejects.toThrow()
  expect(await read(renewed)).toEqual(first)
  await Promise.all([tab, peer].map(t => t.evaluate(db => db.close())))
})
