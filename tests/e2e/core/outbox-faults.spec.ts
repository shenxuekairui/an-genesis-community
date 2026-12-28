import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'

const modulePath = '/src/local/outbox.ts'
const synthetic = () => 'synthetic-outbox-faults-' + randomUUID()

test('a rejected save leaves no partial draft, blob or replay row and the same edit can retry', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto('/')
  const result = await page.evaluate(async ({ modulePath, name }) => {
    const { openOutbox } = await import(modulePath) as typeof import('../../../web/src/local/outbox.ts')
    const id = () => crypto.randomUUID()
    const owner = { instanceId: 'synthetic', userId: id(), spaceId: id(), generation: id() }
    const draftId = id()
    const outbox = await openOutbox(name)
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const stores = ['heads', 'revisions', 'originals', 'queue']
    async function inspect() {
      const tx = db.transaction(stores)
      const counts = await Promise.all(stores.map(store => new Promise<number>((resolve, reject) => {
        const request = tx.objectStore(store).count()
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })))
      const current = await outbox.load(owner, draftId)
      return {
        counts, version: current!.version, text: current!.input.text,
        bytes: await Promise.all([...current!.blobs.values()].map(blob => blob.text())),
        digest: current!.checkpoint.digest, key: current!.recordKey,
      }
    }

    try {
      if (!await outbox.switchOwner(null, owner)) throw new Error('synthetic login failed')
      const original = new Blob(['abc'])
      const file = {
        localFileId: id(), name: '合成.bin', bytes: 3, mediaType: 'application/octet-stream',
        sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      }
      const input = { draftId, expectedVersion: 0, text: '原文', files: [file], external: [] }
      await outbox.save(owner, input, new Map([[file.localFileId, original]]), 1024)
      const baseline = await inspect()
      const files = [file, file].map(item => ({ ...item, localFileId: id() }))
      const edit = { ...input, expectedVersion: 1, text: '修订', files }
      const slots = new Map(files.map(item => [item.localFileId, original]))
      const failures = []
      for (const fault of ['damaged', 'cancel', 'quota', 'abort']) {
        const bytes = new Map(slots)
        if (fault === 'damaged') bytes.set(files[1]!.localFileId, new Blob(['abd']))
        const signal = fault === 'cancel' ? AbortSignal.abort() : undefined
        let writes = 0
        let aborted = false
        const add = IDBObjectStore.prototype.add
        IDBObjectStore.prototype.add = function (this: IDBObjectStore, ...args: Parameters<typeof add>) {
          if (this.transaction.db.name !== name || this.name !== 'originals' || ++writes !== 2) {
            return add.apply(this, args)
          }
          // The first original has already been submitted. Fail synchronously
          // or after a real IDB request succeeds but before transaction commit.
          if (fault === 'quota') throw new DOMException('synthetic quota', 'QuotaExceededError')
          const request = add.apply(this, args)
          if (fault === 'abort') request.addEventListener('success', () => {
            this.transaction.abort()
            aborted = true
          })
          return request
        }
        let rejected = false
        try {
          await outbox.save(owner, edit, bytes, 1024, signal)
        } catch {
          rejected = true
        } finally {
          IDBObjectStore.prototype.add = add
        }
        failures.push({ fault, rejected, writes, aborted, after: await inspect() })
      }
      const retry = await outbox.save(owner, edit, slots, 1024)
      return { baseline, failures, retry, restored: await inspect() }
    } finally {
      outbox.close()
      db.close()
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase(name)
        request.onsuccess = () => resolve()
        request.onerror = () => reject(request.error)
        request.onblocked = () => reject(new Error('synthetic outbox still open'))
      })
    }
  }, { modulePath, name: synthetic() })
  expect(result.baseline).toMatchObject({ counts: [1, 1, 1, 1], version: 1, text: '原文', bytes: ['abc'] })
  for (const { fault, rejected, writes, aborted, after } of result.failures) {
    expect(rejected, fault).toBe(true)
    expect(writes, fault).toBe(fault === 'quota' || fault === 'abort' ? 2 : 0)
    expect(aborted, fault).toBe(fault === 'abort')
    expect(after, fault).toEqual(result.baseline)
  }
  expect(result.retry).toMatchObject({ version: 2, state: { state: 'local' } })
  expect(result.restored).toMatchObject({ version: 2, text: '修订', bytes: ['abc', 'abc'] })
  expect(errors).toEqual([])
})

test('an older outbox refuses a future database without replacing its contents', async ({ page }) => {
  await page.goto('/')
  const result = await page.evaluate(async ({ modulePath, name }) => {
    const { openOutbox } = await import(modulePath) as typeof import('../../../web/src/local/outbox.ts')
    function open(seed: boolean) {
      return new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(name, 2)
        if (seed) request.onupgradeneeded = () => request.result.createObjectStore('future').add('合成原文', 1)
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
    }
    const initial = await open(true)
    initial.close()
    const rejected = await openOutbox(name).then(box => {
      box.close()
      return false
    }, () => true)
    const db = await open(false)
    try {
      const text = await new Promise<string>((resolve, reject) => {
        // A read request can succeed while its transaction still keeps the
        // connection alive. Finish the transaction before closing and deleting.
        const tx = db.transaction('future')
        const request = tx.objectStore('future').get(1)
        tx.oncomplete = () => resolve(request.result)
        tx.onabort = () => reject(tx.error ?? new Error('future outbox read aborted'))
        request.onerror = () => reject(request.error)
      })
      return { rejected, version: db.version, text }
    } finally {
      db.close()
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase(name)
        request.onsuccess = () => resolve()
        request.onerror = () => reject(request.error)
        request.onblocked = () => reject(new Error('synthetic outbox still open'))
      })
    }
  }, { modulePath, name: synthetic() })
  expect(result).toEqual({ rejected: true, version: 2, text: '合成原文' })
})
