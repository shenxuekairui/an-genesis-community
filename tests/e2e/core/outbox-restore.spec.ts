import { createHash, randomUUID } from 'node:crypto'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'
import { exampleSources } from '../../../contracts/examples.ts'

const modulePath = '/src/local/outbox.ts'
const owner = { instanceId: 'synthetic', userId: randomUUID(), spaceId: randomUUID(), generation: randomUUID() }
const file = exampleSources.find(s => s.kind === 'managed')!.files[0]!
const draft = { draftId: randomUUID(), expectedVersion: 0, text: '合成', files: [file], external: [] }

test('a selected disk file can disappear after local commit without losing the original', async ({ page }) => {
  const name = 'synthetic-outbox-' + randomUUID()
  await mkdir('.local', { recursive: true })
  const path = resolve('.local', name + '.txt')
  const contents = 'abc'.repeat(400000)
  const diskFile = { ...file, bytes: contents.length, sha256: createHash('sha256').update(contents).digest('hex') }
  await page.goto('/')
  await page.evaluate(() => {
    const input = document.body.appendChild(document.createElement('input'))
    input.type = 'file'
    input.id = 'synthetic-file'
  })
  await writeFile(path, contents, { flag: 'wx' })
  try {
    const field = page.locator('#synthetic-file')
    await field.setInputFiles(path)
    const state = await field.evaluate(async (node, { modulePath, name, owner, draft, file }) => {
      const { openOutbox } = await import(modulePath) as typeof import('../../../web/src/local/outbox.ts')
      const db = await openOutbox(name)
      try {
        await db.switchOwner(null, owner)
        const selected = (node as HTMLInputElement).files![0]!
        const slots = new Map([[file.localFileId, selected]])
        return (await db.save(owner, draft, slots, 2 * 1024 * 1024)).state
      } finally { db.close() }
    }, { modulePath, name, owner, draft: { ...draft, files: [diskFile] }, file: diskFile })
    expect(state).toEqual({ state: 'local' })
  } finally { await unlink(path) }
  await page.reload()
  const restored = await page.evaluate(async ({ modulePath, name, owner, draft, file }) => {
    const { openOutbox } = await import(modulePath) as typeof import('../../../web/src/local/outbox.ts')
    const db = await openOutbox(name)
    try {
      const copy = (await db.load(owner, draft.draftId))!.blobs.get(file.localFileId)!
      return (await copy.text()) === 'abc'.repeat(400000)
    } finally { db.close() }
  }, { modulePath, name, owner, draft, file })
  expect(restored).toBe(true)
})

test('restart scan is partitioned, retired generations stay locked and damaged rows fail closed', async ({ page }) => {
  await page.goto('/')
  const result = await page.evaluate(async ({ modulePath, name, owner, draft, file }) => {
    const { openOutbox } = await import(modulePath) as typeof import('../../../web/src/local/outbox.ts')
    const db = await openOutbox(name)
    const raw = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(name)
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    try {
      const other = { ...owner, spaceId: crypto.randomUUID(), generation: crypto.randomUUID() }
      await db.switchOwner(null, other)
      await db.save(other, { ...draft, draftId: crypto.randomUUID(), files: [] }, new Map(), 1024)
      await db.switchOwner(other, null)
      const replayed = await db.switchOwner(null, other)
      await db.switchOwner(null, owner)
      const ids = [draft.draftId]
      await db.save(owner, draft, new Map([[file.localFileId, new Blob(['abc'])]]), 1024)
      for (let i = 0; i < 30; i++) {
        const draftId = crypto.randomUUID()
        ids.push(draftId)
        await db.save(owner, { ...draft, draftId, files: [] }, new Map(), 1024)
      }
      const first = await db.list(owner)
      const second = await db.list(owner, first.after!)
      const key = [owner.instanceId, owner.userId, owner.spaceId, draft.draftId, 1]
      async function damage(store: string, key: IDBValidKey, change: (value: unknown) => unknown) {
        await new Promise<void>((resolve, reject) => {
          const tx = raw.transaction(store, 'readwrite')
          const table = tx.objectStore(store)
          const req = table.get(key)
          req.onsuccess = () => table.put(change(req.result), key)
          tx.oncomplete = () => resolve()
          tx.onabort = () => reject(tx.error)
        })
        return db.load(owner, draft.draftId).then(() => 'accepted', (err: Error) => err.message)
      }
      const slot = [...key, file.localFileId]
      const wrongBytes = await damage('originals', slot, () => new Blob(['XYZ']))
      const repaired = await damage('originals', slot, () => new Blob(['abc']))
      const wrongKey = await damage('revisions', key, row => ({ ...(row as object), recordKey: crypto.randomUUID() }))
      return { replayed, first, second, ids, wrongBytes, repaired, wrongKey }
    } finally { raw.close(); db.close() }
  }, { modulePath, name: 'synthetic-outbox-' + randomUUID(), owner, draft, file })
  expect(result.replayed).toBe(false)
  expect(result.first.drafts).toHaveLength(30)
  expect(result.second.after).toBeNull()
  expect([...result.first.drafts, ...result.second.drafts]).toEqual(result.ids.sort().map(draftId => ({ draftId, version: 1 })))
  expect(result.wrongBytes).toBe('DAMAGED_ORIGINAL')
  expect(result.repaired).toBe('accepted')
  expect(result.wrongKey).toBe('DAMAGED_OUTBOX')
})
