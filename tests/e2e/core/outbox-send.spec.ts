import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { exampleSession, exampleSources, partialReceipt } from '../../../contracts/examples.ts'

const fixture = () => ({
  outbox: '/src/local/outbox.ts', session: '/src/platform/session-client.ts',
  name: 'synthetic-send-' + randomUUID(), draftId: randomUUID(),
  owner: { instanceId: 'synthetic', userId: exampleSession.userId, spaceId: exampleSession.spaceId,
    generation: randomUUID() },
  account: exampleSession,
})

test('a lost PUT response survives closing the outbox and resumes by checking the original source', async ({ page }) => {
  const now = Date.now()
  await page.clock.setFixedTime(now)
  await page.goto('/')
  const sender = await page.evaluateHandle(async ({ outbox, session, name, owner, draftId, account, file, receipt }) => {
    const { openOutbox } = await import(outbox) as typeof import('../../../web/src/local/outbox.ts')
    const { createSessionClient } = await import(session) as typeof import('../../../web/src/platform/session-client.ts')
    const calls: { method: string, path: string, key: string | null }[] = []
    let uploaded = ''
    const fetcher: typeof fetch = async (path, init) => {
      if (path === '/api/v1/session') return Response.json(account, { headers: { 'X-CSRF-Token': 'synthetic' } })
      const method = init!.method!
      calls.push({ method, path: String(path), key: new Headers(init!.headers).get('Idempotency-Key') })
      if (method === 'POST') return Response.json(receipt, { status: 201 })
      if (method === 'PUT') {
        uploaded = await (init!.body as Blob).text()
        throw new TypeError('response lost after storing bytes')
      }
      return Response.json({ ...receipt, files: receipt.files.map(f => ({ ...f, state: 'verified' })) })
    }
    const db = await openOutbox(name)
    await db.switchOwner(null, owner)
    await db.save(owner, { draftId, expectedVersion: 0, text: '', files: [file], external: [] },
      new Map([[file.localFileId, new Blob(['abc'])]]), 1024)
    const before = (await db.load(owner, draftId))!
    db.close()
    return {
      async send() {
        const reopened = await openOutbox(name)
        try {
          const client = createSessionClient(fetcher)
          const host = { account: await client.current(), client, signal: new AbortController().signal }
          return await reopened.sendSources(owner, draftId, 1, host)
        } finally { reopened.close() }
      },
      async inspect() {
        const reopened = await openOutbox(name)
        const after = (await reopened.load(owner, draftId))!
        reopened.close()
        return { calls, uploaded, keys: JSON.parse(before.checkpoint.payload).keys,
          journal: JSON.parse(after.checkpoint.payload), sameRecordKey: before.recordKey === after.recordKey }
      },
    }
  }, { ...fixture(), file: exampleSources.find(s => s.kind === 'managed')!.files[0]!, receipt: partialReceipt })
  await expect(sender.evaluate(s => s.send())).rejects.toThrow('NETWORK_INTERRUPTED')
  const interrupted = await sender.evaluate(s => s.inspect())
  expect(interrupted.uploaded).toBe('abc')
  expect(interrupted.journal.receipts).toEqual([partialReceipt])
  await expect(sender.evaluate(s => s.send())).rejects.toThrow()
  await page.clock.setFixedTime(now + 5000)
  const { sourceId, version } = partialReceipt
  expect(await sender.evaluate(s => s.send())).toEqual({ kind: 'received', refs: [{ sourceId, version }] })
  const done = await sender.evaluate(s => s.inspect())
  expect(done.sameRecordKey).toBe(true)
  expect(done.journal.keys).toEqual(interrupted.keys)
  expect(done.journal.receipts[0].files[0].state).toBe('verified')
  expect(done.calls).toEqual([
    { method: 'POST', path: '/api/v1/sources', key: done.keys[0] },
    { method: 'PUT', path: '/api/v1/sources/' + sourceId + '/files/' + partialReceipt.files[0]!.fileId, key: done.keys[1] },
    { method: 'GET', path: '/api/v1/sources/' + sourceId + '/receipt?version=1', key: null },
  ])
})

test('a late old-generation reply cannot advance the journal or free the replacement lease', async ({ page }) => {
  await page.goto('/')
  const result = await page.evaluate(async ({ outbox, session, name, owner, draftId, account }) => {
    const { openOutbox } = await import(outbox) as typeof import('../../../web/src/local/outbox.ts')
    const { createSessionClient } = await import(session) as typeof import('../../../web/src/platform/session-client.ts')
    const first = await openOutbox(name)
    const second = await openOutbox(name)
    await first.switchOwner(null, owner)
    await first.save(owner, { draftId, expectedVersion: 0, text: '合成', files: [], external: [] }, new Map(), 1024)
    const initial = (await first.load(owner, draftId))!.checkpoint
    const calls: (string | null)[] = []
    const sourceId = crypto.randomUUID()
    async function start(db: typeof first, actor: typeof owner) {
      let release!: () => void
      let started!: () => void
      const wait = new Promise<void>(resolve => { release = resolve })
      const entered = new Promise<string>(resolve => { started = () => resolve('started') })
      const client = createSessionClient(async (path, init) => {
        if (path === '/api/v1/session') return Response.json(account, { headers: { 'X-CSRF-Token': 'synthetic' } })
        calls.push(new Headers(init!.headers).get('Idempotency-Key'))
        started()
        await wait
        return Response.json({ sourceId, version: 1, files: [] }, { status: 201 })
      })
      const host = { client, account: await client.current(), signal: new AbortController().signal }
      const sent = db.sendSources(actor, draftId, 1, host).catch(() => 'rejected')
      const state = await Promise.race([entered, sent])
      return { release, sent, state }
    }
    try {
      const old = await start(first, owner)
      const blocked = await start(second, owner)
      blocked.release()
      const renewed = { ...owner, generation: crypto.randomUUID() }
      const switched = await second.switchOwner(owner, renewed)
      const fresh = await start(second, renewed)
      old.release()
      const previous = await old.sent
      const during = (await second.load(renewed, draftId))!.checkpoint
      const contender = await start(first, renewed)
      contender.release()
      fresh.release()
      const completed = await fresh.sent
      const final = (await second.load(renewed, draftId))!.checkpoint
      return { switched, states: [old.state, blocked.state, fresh.state, contender.state], previous,
        calls, initial, during, completed, sourceId, journal: JSON.parse(final.payload) }
    } finally { first.close(); second.close() }
  }, fixture())
  expect(result.switched).toBe(true)
  expect(result.states).toEqual(['started', 'rejected', 'started', 'rejected'])
  expect(result.previous).toBe('rejected')
  expect(result.during).toEqual(result.initial)
  const key = JSON.parse(result.initial.payload).keys[0]
  expect(result.calls).toEqual([key, key])
  const ref = { sourceId: result.sourceId, version: 1 }
  expect(result.completed).toEqual({ kind: 'received', refs: [ref] })
  expect(result.journal.receipts).toEqual([{ ...ref, files: [] }])
})
