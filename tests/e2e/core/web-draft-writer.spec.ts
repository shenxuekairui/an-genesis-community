import { randomUUID } from 'node:crypto'
import { test, expect, type Page } from '@playwright/test'
import { exampleSession, exampleSources } from '../../../contracts/examples.ts'

const owner = { instanceId: 'synthetic', userId: exampleSession.userId,
  spaceId: exampleSession.spaceId, generation: randomUUID() }
const input = { draftId: randomUUID(), expectedVersion: 0, text: 'v1', files: [], external: [] }
const file = exampleSources.find(s => s.kind === 'managed')!.files[0]!
const modules = { box: '/src/local/outbox.ts', writer: '/src/platform/web-draft-writer.ts' }

async function editor(page: Page, name: string, first = false) {
  await page.goto('/')
  return page.evaluateHandle(async ({ modules, name, first, account, owner, input }) => {
    const { openOutbox } = await import(modules.box) as typeof import('../../../web/src/local/outbox.ts')
    const { openWebDraftWriter } = await import(modules.writer) as typeof import('../../../web/src/platform/web-draft-writer.ts')
    const db = await openOutbox(name)
    if (first && !await db.switchOwner(null, owner)) throw new Error('unexpected identity')
    const lifetime = new AbortController()
    const writer = await openWebDraftWriter(db, owner, account, input.draftId, lifetime.signal)
    return { db, lifetime, writer }
  }, { modules, name, first, account: exampleSession, owner, input })
}

test('an unseen revision cannot become the editing baseline, even when a notification names it', async ({ context, page }) => {
  const name = 'synthetic-editor-' + randomUUID()
  const a = await editor(page, name, true)
  await a.evaluate(({ writer }, draft) => writer.save(draft), input)
  const other = await context.newPage()
  const b = await editor(other, name)
  expect(await b.evaluate(({ writer }) => writer.initial?.input.text)).toBe('v1')
  const newer = { ...input, expectedVersion: 1, text: 'v2 他页新内容' }
  await a.evaluate(({ writer }, draft) => writer.save(draft), newer)

  const local = { ...newer, text: 'v1 本页修改' }
  await expect(b.evaluate(({ writer }, draft) => writer.save(draft), { ...local, expectedVersion: 2 }))
    .rejects.toThrow('DRAFT_BASELINE_MISMATCH')
  const conflict = await b.evaluate(({ writer }, draft) => writer.save(draft), local)
  expect(conflict).toEqual({ draftId: input.draftId, version: 1,
    state: { state: 'conflict', baseVersion: 1, currentVersion: 2 } })
  expect(await b.evaluate(({ writer }) => writer.initial?.input.text)).toBe('v1')
  await b.evaluate(({ lifetime, db }) => { lifetime.abort(); db.close() })
  const reopened = await editor(other, name)
  expect(await reopened.evaluate(({ writer }) => writer.initial?.input)).toEqual(newer)
  const saved = await reopened.evaluate(({ writer }, draft) => writer.save(draft),
    { ...newer, expectedVersion: 2, text: 'v2 他页新内容 + 本页修改' })
  expect(saved).toMatchObject({ version: 3, state: { state: 'local' } })
  const history = await a.evaluate(async ({ db }, { owner, input }) =>
    Promise.all([1, 2, 3].map(async v => (await db.load(owner, input.draftId, v))!.input.text)), { owner, input })
  expect(history).toEqual(['v1', newer.text, 'v2 他页新内容 + 本页修改'])
})

test('only the original attempt can consume a staged selection, including equal-size same-name files', async ({ page }) => {
  const tab = await editor(page, 'synthetic-files-' + randomUUID(), true)
  const result = await tab.evaluate(async ({ writer, db, lifetime }, { input, file, owner }) => {
    const draft = { ...input, files: [file] }
    const staged = { ...file, position: 0, file: new Blob(['abc']) }
    const first = new AbortController()
    const second = new AbortController()
    writer.prepare(input.draftId, [staged], first.signal)
    writer.prepare(input.draftId, [{ ...staged, file: new Blob(['xyz']) }], second.signal)
    const code = (e: Error) => e.message
    const missing = await writer.save(draft, new AbortController().signal).catch(code)
    const corrupt = await writer.save(draft, second.signal).catch(code)
    const reused = await writer.save(draft, second.signal).catch(code)
    const wrongId = await writer.save({ ...input, draftId: crypto.randomUUID() }).catch(code)
    const empty = await db.list(owner)
    const committed = await writer.save(draft, first.signal)
    const next = new AbortController()
    writer.prepare(input.draftId, [staged], next.signal)
    const edited = { ...draft, expectedVersion: 1 }
    const mismatched = await writer.save({ ...edited, files: [{ ...file, name: 'different.txt' }] }, next.signal).catch(code)
    lifetime.abort(new Error('LOCKED'))
    const locked = await writer.save(edited, first.signal).catch(code)
    const loaded = await db.load(owner, input.draftId)
    return { missing, corrupt, reused, wrongId, empty, committed, mismatched, locked, version: loaded?.version,
      copy: await loaded?.blobs.get(file.localFileId)?.text() }
  }, { input, file, owner })
  expect(result).toMatchObject({ missing: 'INVALID_SLOT_SET', corrupt: 'DAMAGED_ORIGINAL', reused: 'INVALID_SLOT_SET',
    wrongId: 'INVALID_DRAFT', empty: { drafts: [] }, committed: { version: 1, state: { state: 'local' } },
    mismatched: 'INVALID_SLOT_SET', locked: 'LOCKED', version: 1, copy: 'abc' })
})

test('changing generation before commit rejects the staged save without writing to either account', async ({ page }) => {
  const tab = await editor(page, 'synthetic-switch-' + randomUUID(), true)
  const result = await tab.evaluate(async ({ writer, db }, { owner, input, file }) => {
    const { signal } = new AbortController()
    writer.prepare(input.draftId, [{ ...file, position: 0, file: new Blob(['abc']) }], signal)
    const other = { ...owner, userId: crypto.randomUUID(), spaceId: crypto.randomUUID(), generation: crypto.randomUUID() }
    const back = { ...owner, generation: crypto.randomUUID() }
    if (!await db.switchOwner(owner, other)) throw new Error('switch failed')
    const rejected = await writer.save({ ...input, files: [file] }, signal).catch((e: Error) => e.message)
    const b = await db.list(other)
    if (!await db.switchOwner(other, back)) throw new Error('renew failed')
    const late = await writer.save(input).catch((e: Error) => e.message)
    return { rejected, late, a: await db.list(back), b }
  }, { owner, input, file })
  expect(result).toMatchObject({ rejected: 'STALE_SESSION', late: 'STALE_SESSION', a: { drafts: [] }, b: { drafts: [] } })
})
