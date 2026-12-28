import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { exampleSession, exampleSources } from '../../../contracts/examples.ts'
import type { Key } from '../../../web/src/local/outbox-db.ts'
import type { Owner } from '../../../web/src/local/tab-fence.ts'

const owner: Owner = { instanceId: 'synthetic', userId: randomUUID(), spaceId: randomUUID(), generation: randomUUID() }
const draftId = randomUUID()
const targets = [{ id: randomUUID(), baseVersion: 7 }]
const name = () => 'synthetic-pending-' + randomUUID()
const storage = '/src/local/outbox-db.ts'

async function open(page: Page, database: string, initialize = true) {
  await page.goto('/')
  return page.evaluateHandle(async ({ path, database, initialize, owner }) => {
    const { openOutbox } = await import(path) as typeof import('../../../web/src/local/outbox.ts')
    const db = await openOutbox(database)
    if (initialize && !await db.switchOwner(null, owner)) throw new Error('Expected a fresh database')
    return db
  }, { path: '/src/local/outbox.ts', database, initialize, owner })
}

type Tab = Awaited<ReturnType<typeof open>>
function list(tab: Tab, actor = owner, after?: { draftId: string, version: number }) {
  return tab.evaluate((db, { actor, after }) => db.listPending(actor, after), { actor, after })
}

function save(tab: Tab, version: number, kind: 'note' | 'reference' | 'local', text: string, actor = owner) {
  return tab.evaluate(async (db, { actor, draftId, version, text, kind, targets }) => {
    await db.save(actor, { draftId, expectedVersion: version - 1, text, files: [], external: [] }, new Map(), 1024)
    if (kind === 'note') await db.pinNote(actor, draftId, version)
    if (kind === 'reference') await db.pinReference(actor, draftId, version, targets)
  }, { actor, draftId, version, text, kind, targets })
}

test('pending intents survive a cold reopen and cancelled scans, without inheriting the latest draft', async ({ page, context }) => {
  const database = name()
  const tab = await open(page, database)
  const file = exampleSources.find(source => source.kind === 'managed')!.files[0]!
  await tab.evaluate(async (db, { owner, draftId, file }) => {
    await db.save(owner, {
      draftId, expectedVersion: 0, text: '合成原稿', files: [file],
      external: [{ kind: 'external', locator: 'synthetic/1/fid' }],
    }, new Map([[file.localFileId, new Blob(['abc'], { type: file.mediaType })]]), 1024)
    await db.pinNote(owner, draftId, 1)
  }, { owner, draftId, file })
  await save(tab, 2, 'reference', '合成引用')
  await save(tab, 3, 'local', '仅在本机')
  await page.close()

  const reopened = await open(await context.newPage(), database, false)
  for (const before of [true, false]) {
    await expect(reopened.evaluate((db, { owner, before }) => {
      const stop = new AbortController()
      if (before) stop.abort()
      const scan = db.listPending(owner, undefined, stop.signal)
      if (!before) stop.abort()
      return scan
    }, { owner, before })).rejects.toThrow()
  }
  expect(await list(reopened)).toMatchObject({
    items: [
      { draftId, version: 1, latest: 3, kind: 'note', text: '合成原稿', fileCount: 1, externalCount: 1, notBefore: 0 },
      { draftId, version: 2, latest: 3, kind: 'reference', text: '合成引用', fileCount: 0, externalCount: 0, notBefore: 0 },
    ], after: null,
  })
  await reopened.evaluate(db => db.close())
})

test('scan cursors advance by revision even across a fully unpinned page of the same draft', async ({ page }) => {
  const tab = await open(page, name())
  await tab.evaluate(async (db, { owner, draftId }) => {
    for (let version = 1; version <= 61; version++) {
      await db.save(owner, { draftId, expectedVersion: version - 1, text: '合成修订 ' + version,
        files: [], external: [] }, new Map(), 1024)
      if ([31, 60, 61].includes(version)) await db.pinNote(owner, draftId, version)
    }
  }, { owner, draftId })
  const first = await list(tab)
  expect(first).toEqual({ items: [], after: { draftId, version: 30 } })
  const second = await list(tab, owner, first.after!)
  expect(second).toMatchObject({ items: [{ version: 31, latest: 61 }, { version: 60, latest: 61 }],
    after: { draftId, version: 60 } })
  expect(await list(tab, owner, second.after!)).toMatchObject({ items: [{ version: 61, latest: 61 }], after: null })
  await tab.evaluate(db => db.close())
})

test('logout revokes a second tab and a new account with the same draft ID sees only its own queue', async ({ page, context }) => {
  const database = name()
  const tab = await open(page, database)
  const stale = await open(await context.newPage(), database, false)
  const other = { ...owner, userId: randomUUID(), generation: randomUUID() }
  const renewed = { ...owner, generation: randomUUID() }
  const change = (from: Owner | null, to: Owner | null) =>
    tab.evaluate((db, { from, to }) => db.switchOwner(from, to), { from, to })
  await save(tab, 1, 'note', '合成甲')
  const initial = await list(stale)
  expect(initial.items).toMatchObject([{ text: '合成甲' }])
  expect(await change(owner, null)).toBe(true)
  await expect(list(stale)).rejects.toThrow()
  expect(await change(null, other)).toBe(true)
  expect(await list(tab, other)).toEqual({ items: [], after: null })
  await save(tab, 1, 'reference', '合成乙', other)
  expect((await list(tab, other)).items).toMatchObject([{ text: '合成乙', kind: 'reference' }])
  await expect(list(stale)).rejects.toThrow()
  expect(await change(other, renewed)).toBe(true)
  await expect(list(stale)).rejects.toThrow()
  expect(await list(tab, renewed)).toEqual(initial)
  await stale.evaluate(db => db.close())
  await tab.evaluate(db => db.close())
})

test('damaged checkpoints and seals hide previews but do not block intact pending revisions', async ({ page }) => {
  const database = name()
  const tab = await open(page, database)
  // Keep this synthetic deadline one minute ahead regardless of the host clock.
  await page.clock.setFixedTime(1900000000000 - 60000)
  await save(tab, 1, 'note', '不可显示甲')
  await save(tab, 2, 'reference', '不可显示乙')
  await save(tab, 3, 'note', '合成完好')
  await page.evaluate(async ({ storage, database, owner, draftId }) => {
    const { openDatabase, draftKey } = await import(storage) as typeof import('../../../web/src/local/outbox-db.ts')
    const raw = await openDatabase(database)
    try {
      const key = (version: number): Key => [...draftKey(owner, draftId), version]
      const row = (await raw.get('queue', key(1)))!
      row.checkpoint.payload += ' '
      await raw.put('queue', row, key(1))
      const revision = (await raw.get('revisions', key(2)))!
      revision.seal += '!'
      await raw.put('revisions', revision, key(2))
      const intact = (await raw.get('queue', key(3)))!
      intact.notBefore = 1900000000000
      await raw.put('queue', intact, key(3))
    } finally { raw.close() }
  }, { storage, database, owner, draftId })
  const hidden = { draftId, latest: 3, damaged: true, text: '', fileCount: 0, externalCount: 0 }
  const result = await list(tab)
  expect(result).toMatchObject({ items: [
    { ...hidden, version: 1 }, { ...hidden, version: 2 },
    { draftId, version: 3, latest: 3, text: '合成完好', kind: 'note', notBefore: 1900000000000 },
  ], after: null })
  expect(JSON.stringify(result)).not.toContain('不可显示')
  for (const version of [1, 2]) {
    await expect(tab.evaluate((db, { owner, draftId, version }) =>
      db.load(owner, draftId, version), { owner, draftId, version })).rejects.toThrow()
  }
  await tab.evaluate(db => db.close())
})

test('resuming checks consent, current size limit, pinned digest and generation before any network activity', async ({ page }) => {
  const tab = await open(page, name())
  const file = exampleSources.find(source => source.kind === 'managed')!.files[0]!
  const result = await tab.evaluate(async (db, { owner, draftId, file, profile }) => {
    const input = { draftId, expectedVersion: 0, text: 'A', files: [file], external: [] }
    await db.save(owner, input, new Map([[file.localFileId, new Blob(['abc'], { type: file.mediaType })]]), 1024)
    await db.pinNote(owner, draftId, 1)
    const row = (await db.listPending(owner)).items[0]!
    const account = { ...profile, userId: owner.userId, spaceId: owner.spaceId, promptBytes: 2 }
    const calls: string[] = []
    async function unexpected(): Promise<never> { calls.push('sent'); throw new Error('SENT') }
    const client = { bindSources: () => ({ assertActive() {}, create: unexpected, check: unexpected, upload: unexpected }) }
    function attempt(consent: boolean, maxFileBytes = 3, digest = row.digest) {
      return db.resumePending(owner, { ...row, digest }, consent, {
        account: { ...account, maxFileBytes }, client, signal: new AbortController().signal,
      }).then(() => 'unexpected success', (error: Error) => error.message)
    }
    const stale = await attempt(true, 3, '0'.repeat(64))
    const noConsent = await attempt(false)
    const over = await attempt(true, 2)
    const before = calls.length
    const positive = await attempt(true)
    const kept = await db.load(owner, draftId, 1)
    await db.switchOwner(owner, { ...owner, generation: crypto.randomUUID() })
    const switched = await attempt(true)
    return { stale, noConsent, over, before, positive, switched, calls, kept: kept?.checkpoint.digest === row.digest }
  }, { owner, draftId, file, profile: exampleSession })
  expect(result).toEqual({
    stale: 'STALE_SOURCE_STEP', noConsent: 'CONSENT_REQUIRED', over: 'FILE_TOO_LARGE',
    before: 0, positive: 'SENT', switched: 'STALE_SESSION', calls: ['sent'], kept: true,
  })
})

test('confirmed note and reference checkpoints leave the pending list while revisions remain readable', async ({ page }) => {
  const database = name()
  const tab = await open(page, database)
  await save(tab, 1, 'note', '合成笔记')
  await save(tab, 2, 'reference', '合成引用')
  expect((await list(tab)).items).toHaveLength(2)
  await page.evaluate(async ({ storage, replay, database, owner, draftId }) => {
    const { openDatabase, draftKey, addressOf } = await import(storage) as typeof import('../../../web/src/local/outbox-db.ts')
    const { restoreReplay, checkpointReplay } = await import(replay) as typeof import('../../../web/src/local/source-replay.ts')
    const raw = await openDatabase(database)
    try {
      for (const version of [1, 2]) {
        const key: Key = [...draftKey(owner, draftId), version]
        const row = (await raw.get('queue', key))!
        const journal = await restoreReplay(addressOf(key), row.checkpoint)
        journal.receipts = [{ sourceId: crypto.randomUUID(), version: 1, files: [] }]
        journal.sequence = 1
        if (journal.note) {
          journal.note.confirmed = { recordId: crypto.randomUUID(), revisionId: crypto.randomUUID(), version: 1 }
        } else if (journal.reference) {
          journal.reference.confirmed = journal.reference.targets.map(({ id, baseVersion }) =>
            ({ recordId: id, revisionId: crypto.randomUUID(), version: baseVersion + 1 }))
        }
        row.checkpoint = await checkpointReplay(addressOf(key), journal)
        await raw.put('queue', row, key)
      }
    } finally { raw.close() }
  }, { storage, replay: '/src/local/source-replay.ts', database, owner, draftId })
  expect(await list(tab)).toEqual({ items: [], after: null })
  for (const version of [1, 2]) {
    expect(await tab.evaluate(async (db, { owner, draftId, version }) =>
      (await db.load(owner, draftId, version))?.state, { owner, draftId, version })).toEqual({ state: 'synced' })
  }
  await tab.evaluate(db => db.close())
})

test('a peer refresh blocks already pinned manual retries before the lease and between requests', async ({ page, context }) => {
  const database = name()
  const tab = await open(page, database)
  const peer = await open(await context.newPage(), database, false)
  const account = { ...exampleSession, userId: owner.userId, spaceId: owner.spaceId,
    maxFileBytes: 200, promptBytes: 100 }
  const reduced = { ...account, maxFileBytes: 110, promptBytes: 90 }
  await tab.evaluate((db, { owner, account }) => db.refreshPolicy(owner, account), { owner, account })
  await save(tab, 1, 'note', '合成正文')
  const row = (await list(tab)).items[0]!
  await peer.evaluate((db, { owner, reduced }) => db.refreshPolicy(owner, reduced), { owner, reduced })
  const report = await tab.evaluate(async (db, { owner, account, reduced, row }) => {
    let writes = 0
    async function attempted(): Promise<never> {
      writes++
      // A different limit becomes authoritative before the response returns.
      await db.refreshPolicy(owner, account)
      throw new Error('INTERRUPTED')
    }
    const client = { bindSources: () =>
      ({ assertActive() {}, create: attempted, check: attempted, upload: attempted }) }
    const host = { account, client, signal: new AbortController().signal }
    async function reason(promise: Promise<unknown>) {
      return promise.then(() => 'unexpected success', (error: Error) => error.message)
    }
    const resume = await reason(db.resumePending(owner, row, true, host))
    const direct = await reason(db.sendSources(owner, row.draftId, row.version, host))
    const blocked = writes
    const during = await reason(db.resumePending(owner, row, true, { ...host, account: reduced }))
    return { resume, direct, blocked, during, writes }
  }, { owner, account, reduced, row })
  expect(report).toEqual({ resume: 'POLICY_CHANGED', direct: 'POLICY_CHANGED', blocked: 0,
    during: 'POLICY_CHANGED', writes: 1 })
  const retained = (await list(tab)).items[0]!
  expect(retained.digest).toBe(row.digest)
  expect(retained.text).toBe('合成正文')
  await tab.evaluate(db => db.close())
  await peer.evaluate(db => db.close())
})

test('owner refresh preserves the login and never rewrites a replacement policy', async ({ page }) => {
  const tab = await open(page, name())
  const result = await tab.evaluate(async (db, { owner, profile }) => {
    const account = { ...profile, userId: owner.userId, spaceId: owner.spaceId }
    const next = { ...owner, generation: crypto.randomUUID() }
    await db.refreshPolicy(owner, { ...account, promptBytes: 90, maxFileBytes: 110 })
    const initial = await db.offlineAccount(owner)
    const moved = await db.switchOwner(owner, next, { ...account, promptBytes: 80, maxFileBytes: 100 })
    const stale = await db.refreshPolicy(owner, account).then(() => false, () => true)
    const wrong = await db.refreshPolicy(next, { ...account, userId: crypto.randomUUID() }).then(() => false, () => true)
    return { initial, moved, stale, wrong, active: await db.offlineAccount(next) }
  }, { owner, profile: exampleSession })
  expect(result).toMatchObject({ initial: { promptBytes: 90, maxFileBytes: 110 },
    moved: true, stale: true, wrong: true, active: { promptBytes: 80, maxFileBytes: 100 } })
  await tab.evaluate(db => db.close())
})

test('a dead generation cannot lock a fresh intent, and a poisoned retry deadline remains recoverable', async ({ page }) => {
  const database = name()
  const tab = await open(page, database)
  await save(tab, 1, 'local', '合成租约')
  const next = { ...owner, generation: randomUUID() }
  await tab.evaluate(async (_, { storage, owner, database, draftId }) => {
    const { openDatabase, draftKey, addressOf } = await import(storage) as typeof import('../../../web/src/local/outbox-db.ts')
    const raw = await openDatabase(database)
    try {
      const key: Key = [...draftKey(owner, draftId), 1]
      const row = (await raw.get('queue', key))!
      const now = Date.now()
      await raw.put('queue', { ...row, notBefore: Number.MAX_SAFE_INTEGER,
        lease: { address: addressOf(key), generation: owner.generation, leaseId: crypto.randomUUID(),
          startedAt: now, expiresAt: now + 120000 } }, key)
    } finally { raw.close() }
  }, { storage, owner, database, draftId })
  await expect(tab.evaluate((db, { owner, draftId }) => db.pinNote(owner, draftId, 1),
    { owner, draftId })).rejects.toThrow('LEASE_UNAVAILABLE')
  const result = await tab.evaluate(async (db, { owner, next, profile, draftId }) => {
    if (!await db.switchOwner(owner, next)) throw new Error('Login did not change')
    await db.pinNote(next, draftId, 1)
    const row = (await db.listPending(next)).items[0]!
    const deadline = await db.retryDeadline(next, draftId, 1)
    let calls = 0
    async function reached(): Promise<never> { calls++; throw new Error('REACHED') }
    const client = { bindSources: () => ({ assertActive() {}, create: reached, check: reached, upload: reached }) }
    const account = { ...profile, userId: next.userId, spaceId: next.spaceId }
    const error = await db.resumePending(next, row, false, { account, client,
      signal: new AbortController().signal }).then(() => '', (err: Error) => err.message)
    return { deadline, listed: row.notBefore, error, calls }
  }, { owner, next, profile: exampleSession, draftId })
  expect(result).toEqual({ deadline: 0, listed: 0, error: 'REACHED', calls: 1 })
  await tab.evaluate(db => db.close())
})
