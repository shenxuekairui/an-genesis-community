import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { RecordCommand } from '../../../contracts/records.ts'
import type { Owner } from '../../../web/src/local/tab-fence.ts'

type Targets = RecordCommand['targets']
const owner: Owner = { instanceId: 'synthetic', userId: randomUUID(), spaceId: randomUUID(), generation: randomUUID() }
const draftId = randomUUID()
const name = () => 'synthetic-reference-' + randomUUID()
const target = (baseVersion = 1) => ({ id: randomUUID(), baseVersion })

async function open(page: Page, database: string, initialize = false) {
  await page.goto('/')
  return page.evaluateHandle(async ({ path, database, initialize, owner, draftId }) => {
    const { openOutbox } = await import(path) as typeof import('../../../web/src/local/outbox.ts')
    const db = await openOutbox(database)
    if (initialize) {
      if (!await db.switchOwner(null, owner)) throw new Error('expected an empty test database')
      await db.save(owner, { draftId, expectedVersion: 0, text: '合成原文', files: [], external: [] }, new Map(), 1024)
    }
    return db
  }, { path: '/src/local/outbox.ts', database, initialize, owner, draftId })
}

type Tab = Awaited<ReturnType<typeof open>>
function inspect(tab: Tab, version = 1, actor = owner) {
  return tab.evaluate(async (db, { actor, draftId, version }) => {
    const row = await db.load(actor, draftId, version)
    if (!row) throw new Error('missing revision')
    return { key: row.recordKey, state: row.state, checkpoint: row.checkpoint }
  }, { actor, draftId, version })
}

function pin(tab: Tab, targets: Targets, version = 1, actor = owner) {
  return tab.evaluate((db, args) => db.pinReference(args.actor, args.draftId, args.version, args.targets),
    { actor, draftId, version, targets })
}

test('two tabs cannot assign different targets to the same operation, including after reopening', async ({ page, context }) => {
  const database = name()
  const first = await open(page, database, true)
  const peer = await context.newPage()
  const second = await open(peer, database)
  const before = await inspect(first)
  const a = [target(2), target(9)]
  const b = [target(4)]
  const attempts = await Promise.allSettled([pin(first, a), pin(second, b)])
  expect(attempts.filter(r => r.status === 'fulfilled')).toHaveLength(1)
  const winner = attempts[0].status === 'fulfilled' ? a : b
  const loser = winner === a ? b : a
  const saved = await inspect(second)
  expect(saved.key).toBe(before.key)
  expect(saved.state.state).not.toBe('synced')
  const journal = JSON.parse(saved.checkpoint.payload)
  expect(journal.reference).toEqual({ key: before.key, targets: winner })
  expect(journal.keys).toEqual(JSON.parse(before.checkpoint.payload).keys)
  expect(journal.receipts).toEqual([])
  await Promise.all([page.close(), peer.close()])
  const reopened = await open(await context.newPage(), database)
  expect(await inspect(reopened)).toEqual(saved)
  await pin(reopened, structuredClone(winner))
  await expect(pin(reopened, loser)).rejects.toThrow()
  const revised = winner.map(t => ({ ...t, baseVersion: t.baseVersion + 1 }))
  await expect(pin(reopened, revised)).rejects.toThrow()
  expect(await inspect(reopened)).toEqual(saved)
  await reopened.evaluate(db => db.close())
})

test('only the active owner and displayed head may pin, even when a draft ID is reused across accounts', async ({ page }) => {
  const tab = await open(page, name(), true)
  const original = await inspect(tab)
  const save = (actor: Owner, expectedVersion: number) => tab.evaluate((db, args) =>
    db.save(args.actor, { draftId: args.draftId, expectedVersion: args.expectedVersion,
      text: '合成修订', files: [], external: [] }, new Map(), 1024), { actor, expectedVersion, draftId })
  await save(owner, 1)
  const latest = await inspect(tab, 2)
  await expect(pin(tab, [target()], 1)).rejects.toThrow()
  await expect(pin(tab, [target()], 3)).rejects.toThrow()
  expect(await inspect(tab)).toEqual(original)
  const other = { ...owner, userId: randomUUID(), spaceId: randomUUID(), generation: randomUUID() }
  const switchTo = (from: Owner, to: Owner) =>
    tab.evaluate((db, { from, to }) => db.switchOwner(from, to), { from, to })
  expect(await switchTo(owner, other)).toBe(true)
  await save(other, 0)
  const foreign = await inspect(tab, 1, other)
  await expect(pin(tab, [target()], 2, owner)).rejects.toThrow()
  expect(await inspect(tab, 1, other)).toEqual(foreign)
  const renewed = { ...owner, generation: randomUUID() }
  expect(await switchTo(other, renewed)).toBe(true)
  await expect(pin(tab, [target()], 2, owner)).rejects.toThrow()
  expect(await inspect(tab, 2, renewed)).toEqual(latest)
  await pin(tab, [target()], 2, renewed)
  expect(await inspect(tab, 1, renewed)).toEqual(original)
  await tab.evaluate(db => db.close())
})

test('calls snapshot the complete target array before yielding to IndexedDB', async ({ page }) => {
  const tab = await open(page, name(), true)
  const targets = [target(1), target(2147483646)]
  await tab.evaluate(async (db, { owner, draftId, targets }) => {
    const pending = db.pinReference(owner, draftId, 1, targets)
    targets[0]!.id = crypto.randomUUID()
    targets[1]!.baseVersion = 3
    targets.reverse()
    targets.push({ id: crypto.randomUUID(), baseVersion: 5 })
    await pending
  }, { owner, draftId, targets })
  const saved = await inspect(tab)
  expect(JSON.parse(saved.checkpoint.payload).reference).toEqual({ key: saved.key, targets })
  expect(saved.state.state).not.toBe('synced')
  await tab.evaluate(db => db.close())
})

test('invalid targets and cancellation never consume the operation or alter the checkpoint', async ({ page }) => {
  const tab = await open(page, name(), true)
  const before = await inspect(tab)
  const valid = target()
  for (const invalid of [
    [], [{ ...valid, id: 'not-a-uuid' }], [valid, { ...valid, baseVersion: 2 }],
    [target(0)], [target(-1)], [target(1.5)], [target(2147483647)],
  ]) {
    await expect(pin(tab, invalid)).rejects.toThrow()
    expect(await inspect(tab)).toEqual(before)
  }
  for (const preempt of [true, false]) {
    await expect(tab.evaluate(async (db, { owner, draftId, valid, preempt }) => {
      const stop = new AbortController()
      if (preempt) stop.abort()
      const pending = db.pinReference(owner, draftId, 1, [valid], stop.signal)
      if (!preempt) stop.abort()
      await pending
    }, { owner, draftId, valid, preempt })).rejects.toThrow()
    expect(await inspect(tab)).toEqual(before)
  }
  await pin(tab, [valid])
  const saved = await inspect(tab)
  expect(JSON.parse(saved.checkpoint.payload).reference).toEqual({ key: before.key, targets: [valid] })
  expect(saved.state.state).not.toBe('synced')
  await tab.evaluate(db => db.close())
})
