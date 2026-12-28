import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { Owner } from '../../../web/src/local/tab-fence.ts'

const owner: Owner = { instanceId: 'synthetic', userId: randomUUID(), spaceId: randomUUID(), generation: randomUUID() }
const draftId = randomUUID()
const targets = [{ id: randomUUID(), baseVersion: 7 }]
const name = () => 'synthetic-note-' + randomUUID()

async function open(page: Page, database: string, initialize = false) {
  await page.goto('/')
  return page.evaluateHandle(async ({ path, database, initialize, owner, draftId }) => {
    const { openOutbox } = await import(path) as typeof import('../../../web/src/local/outbox.ts')
    const db = await openOutbox(database)
    if (initialize) {
      if (!await db.switchOwner(null, owner)) throw new Error('Expected a fresh database')
      await db.save(owner, { draftId, expectedVersion: 0, text: '  合成笔记 甲  ', files: [], external: [] }, new Map(), 1024)
    }
    return db
  }, { path: '/src/local/outbox.ts', database, initialize, owner, draftId })
}

type Tab = Awaited<ReturnType<typeof open>>
function inspect(tab: Tab, version = 1, actor = owner) {
  return tab.evaluate(async (db, { actor, draftId, version }) => {
    const row = await db.load(actor, draftId, version)
    if (!row) throw new Error('Missing revision')
    return { key: row.recordKey, state: row.state, checkpoint: row.checkpoint }
  }, { actor, draftId, version })
}

function note(tab: Tab, version = 1, actor = owner) {
  return tab.evaluate((db, args) => db.pinNote(args.actor, args.draftId, args.version),
    { actor, draftId, version })
}

function reference(tab: Tab) {
  return tab.evaluate((db, args) => db.pinReference(args.owner, args.draftId, 1, args.targets),
    { owner, draftId, targets })
}

test('reopening and confirming the same note intent preserves the original operation and forbids retargeting', async ({ page, context }) => {
  const database = name()
  const tab = await open(page, database, true)
  const before = await inspect(tab)
  await note(tab)
  const saved = await inspect(tab)
  expect(saved.key).toBe(before.key)
  expect(saved.state).toEqual({ state: 'local' })
  expect(JSON.parse(saved.checkpoint.payload)).toEqual({
    ...JSON.parse(before.checkpoint.payload), note: { key: before.key },
  })
  await note(tab)
  expect(await inspect(tab)).toEqual(saved)
  await page.close()
  const reopened = await open(await context.newPage(), database)
  expect(await inspect(reopened)).toEqual(saved)
  await note(reopened)
  await expect(reference(reopened)).rejects.toThrow()
  expect(await inspect(reopened)).toEqual(saved)
  await reopened.evaluate(db => db.close())
})

test('cancellation cannot reserve a note or replace a later reference', async ({ page }) => {
  const tab = await open(page, name(), true)
  const before = await inspect(tab)
  for (const preempt of [true, false]) {
    await expect(tab.evaluate(async (db, { owner, draftId, preempt }) => {
      const controller = new AbortController()
      if (preempt) controller.abort()
      const pending = db.pinNote(owner, draftId, 1, controller.signal)
      if (!preempt) controller.abort()
      await pending
    }, { owner, draftId, preempt })).rejects.toThrow()
    expect(await inspect(tab)).toEqual(before)
  }
  await reference(tab)
  const saved = await inspect(tab)
  expect(JSON.parse(saved.checkpoint.payload)).toEqual({
    ...JSON.parse(before.checkpoint.payload), reference: { key: before.key, targets },
  })
  await expect(note(tab)).rejects.toThrow()
  expect(await inspect(tab)).toEqual(saved)
  await tab.evaluate(db => db.close())
})

test('a note and an existing-record link racing in two tabs have exactly one durable winner', async ({ page, context }) => {
  const database = name()
  const first = await open(page, database, true)
  const peer = await context.newPage()
  const second = await open(peer, database)
  const before = await inspect(first)
  const [create, link] = await Promise.allSettled([note(first), reference(second)])
  expect([create.status, link.status].sort()).toEqual(['fulfilled', 'rejected'])
  const won = create.status === 'fulfilled'
  const saved = await inspect(second)
  expect(await inspect(first)).toEqual(saved)
  expect(saved.state).toEqual({ state: 'local' })
  expect(JSON.parse(saved.checkpoint.payload)).toEqual({
    ...JSON.parse(before.checkpoint.payload),
    ...(won ? { note: { key: before.key } } : { reference: { key: before.key, targets } }),
  })
  await Promise.all([page.close(), peer.close()])
  const reopened = await open(await context.newPage(), database)
  await expect(won ? reference(reopened) : note(reopened)).rejects.toThrow()
  expect(await inspect(reopened)).toEqual(saved)
  await reopened.evaluate(db => db.close())
})

test('a note is bound to the displayed head, owning partition and current login generation', async ({ page }) => {
  const tab = await open(page, name(), true)
  const save = (actor: Owner, expectedVersion: number) => tab.evaluate((db, args) =>
    db.save(args.actor, { draftId: args.draftId, expectedVersion: args.expectedVersion,
      text: '合成修订', files: [], external: [] }, new Map(), 1024), { actor, expectedVersion, draftId })
  const switchTo = (from: Owner, to: Owner) =>
    tab.evaluate((db, { from, to }) => db.switchOwner(from, to), { from, to })

  const original = await inspect(tab)
  await save(owner, 1)
  const latest = await inspect(tab, 2)
  await expect(note(tab, 1)).rejects.toThrow()
  await expect(note(tab, 3)).rejects.toThrow()
  expect(await inspect(tab)).toEqual(original)
  expect(await inspect(tab, 2)).toEqual(latest)

  const other = { ...owner, userId: randomUUID(), spaceId: randomUUID(), generation: randomUUID() }
  expect(await switchTo(owner, other)).toBe(true)
  await save(other, 0)
  const foreign = await inspect(tab, 1, other)
  await expect(note(tab, 2, owner)).rejects.toThrow()
  expect(await inspect(tab, 1, other)).toEqual(foreign)
  await note(tab, 1, other)
  const saved = await inspect(tab, 1, other)
  expect(JSON.parse(saved.checkpoint.payload).note).toEqual({ key: foreign.key })
  expect(foreign.key).not.toBe(latest.key)

  const renewed = { ...owner, generation: randomUUID() }
  expect(await switchTo(other, renewed)).toBe(true)
  await expect(note(tab, 2, owner)).rejects.toThrow()
  expect(await inspect(tab, 2, renewed)).toEqual(latest)
  await note(tab, 2, renewed)
  expect(JSON.parse((await inspect(tab, 2, renewed)).checkpoint.payload).note).toEqual({ key: latest.key })
  expect(await inspect(tab, 1, renewed)).toEqual(original)
  await tab.evaluate(db => db.close())
})
