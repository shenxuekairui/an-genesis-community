import { expect, test, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import type { SourceLease } from '../../../web/src/local/source-lease.ts'

const modulePath = '/src/local/source-lease.ts'
const partition = { instanceId: 'synthetic', userId: randomUUID(), spaceId: randomUUID() }
const initial = { ...partition, generation: randomUUID() }
const address = { ...partition, draftId: randomUUID(), version: 1 }

async function openTab(page: Page, name: string) {
  await page.goto('/')
  return page.evaluateHandle(async ({ modulePath, name, initial, address }) => {
    const { claimSourceLease, ownsSourceLease } =
      await import(modulePath) as typeof import('../../../web/src/local/source-lease.ts')
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, 1)
      request.onupgradeneeded = () => request.result.createObjectStore('queue').add({ active: initial }, 'row')
      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve(request.result)
    })
    type Row = { active: typeof initial, lease?: SourceLease, receipt?: string }
    let owner = initial
    let ticket: SourceLease | null = null

    // Serialize the decision with the write, and publish only after commit.
    function transact<T>(decide: (row: Row, store: IDBObjectStore) => T): Promise<T> {
      return new Promise((resolve, reject) => {
        const tx = db.transaction('queue', 'readwrite')
        const store = tx.objectStore('queue')
        const request = store.get('row')
        let result: T
        request.onsuccess = () => { result = decide(request.result as Row, store) }
        tx.onabort = () => reject(tx.error)
        tx.oncomplete = () => resolve(result)
      })
    }
    return {
      async claim(now: number) {
        const next = await transact((row, store) => {
          const lease = claimSourceLease({
            address, owner, active: row.active, now, notBefore: 0, duration: 100, leaseId: crypto.randomUUID(),
          }, row.lease)
          if (lease) store.put({ ...row, lease }, 'row')
          return lease
        })
        if (next) ticket = next
        return next !== null
      },
      async loginAgain() {
        const active = { ...owner, generation: crypto.randomUUID() }
        await transact((row, store) => { store.put({ ...row, active }, 'row') })
        owner = active
      },
      complete(now: number, receipt: string) {
        return transact((row, store) => {
          if (!ticket || !ownsSourceLease(ticket, row.lease, row.active, now)) return false
          store.put({ ...row, receipt }, 'row')
          return true
        })
      },
      read: () => transact(row => row.receipt),
      close: () => db.close(),
    }
  }, { modulePath, name, initial, address })
}

test('only one tab can claim a draft and stale receipts cannot overwrite a successor', async ({ page, context }) => {
  const name = 'synthetic-source-lease-' + randomUUID()
  const first = await openTab(page, name)
  let second: typeof first | undefined
  try {
    second = await openTab(await context.newPage(), name)
    const results = await Promise.all([first, second].map(tab => tab.evaluate(host => host.claim(100))))
    expect(results.filter(Boolean)).toHaveLength(1)
    const winner = results[0] ? first : second
    const peer = results[0] ? second : first
    expect(await peer.evaluate(host => host.claim(199))).toBe(false)
    expect(await peer.evaluate(host => host.claim(200))).toBe(true)
    expect(await winner.evaluate(host => host.complete(200, 'expired'))).toBe(false)
    expect(await winner.evaluate(host => host.complete(199, 'clock rollback'))).toBe(false)
    await winner.evaluate(host => host.loginAgain())
    expect(await peer.evaluate(host => host.complete(201, 'revoked'))).toBe(false)
    expect(await winner.evaluate(host => host.read())).toBeUndefined()
    expect(await winner.evaluate(host => host.claim(201))).toBe(true)
    expect(await peer.evaluate(host => host.claim(202))).toBe(false)
    expect(await winner.evaluate(host => host.complete(203, 'current'))).toBe(true)
    expect(await peer.evaluate(host => host.complete(204, 'old login'))).toBe(false)
    expect(await peer.evaluate(host => host.read())).toBe('current')
  } finally {
    await Promise.all([first.evaluate(host => host.close()), second?.evaluate(host => host.close())])
    await page.evaluate(name => new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(name)
      request.onsuccess = () => resolve()
      request.onerror = () => reject(request.error)
      request.onblocked = () => reject(new Error('synthetic database still open'))
    }), name)
  }
})
