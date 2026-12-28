import { expect, test } from 'vitest'
import { exampleSession, exampleSources, partialReceipt } from '../../../contracts/examples.ts'
import { createSessionClient } from '../platform/session-client.ts'
import { checkpointReplay, restoreReplay, startReplay } from './source-replay.ts'
import { runSourceAttempt } from './source-attempt.ts'

type Host = Parameters<typeof runSourceAttempt>[2]
const { userId, spaceId } = exampleSession
const address = { instanceId: 'local', userId, spaceId, draftId: crypto.randomUUID(), version: 1 }
const source = exampleSources.find(s => s.kind === 'managed')!
const input = { draftId: address.draftId, expectedVersion: 0, text: '', files: source.files, external: [] }
const keys = [crypto.randomUUID(), crypto.randomUUID()]
const file = input.files[0]!

async function fixture() {
  const state = {
    saved: await checkpointReplay(address, startReplay(input, keys)),
    uploaded: false, owned: true, writes: 0, reads: 0,
    requests: [] as { method: string, key: string | null }[],
    bytes: undefined as Blob | undefined,
    abort: new AbortController(),
  }
  const client = createSessionClient(async (url, init) => {
    if (url === '/api/v1/session') {
      return Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'synthetic' } })
    }
    const method = init!.method!
    state.requests.push({ method, key: new Headers(init?.headers).get('Idempotency-Key') })
    if (method === 'PUT') {
      state.uploaded = true
      state.bytes = init?.body as Blob
    }
    return Response.json({
      ...partialReceipt,
      files: partialReceipt.files.map(slot => ({ ...slot, state: state.uploaded ? 'verified' : 'pending' })),
    }, { status: method === 'POST' ? 201 : 200 })
  })
  const host: Host = {
    account: await client.current(), client, signal: state.abort.signal,
    owns: target => state.owned && target.instanceId === address.instanceId,
    read: async (target, id) => {
      expect(target).toEqual(address)
      expect(id).toBe(file.localFileId)
      state.reads++
      return new Blob(['abc'])
    },
    hash: async blob => {
      const hash = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
      return { bytesRead: blob.size, sha256: Buffer.from(hash).toString('hex') }
    },
    replace: async (target, expected, next) => {
      expect(target).toEqual(address)
      if (!state.owned || expected !== state.saved.digest) return false
      state.saved = structuredClone(next)
      state.writes++
      return true
    },
  }
  const run = () => runSourceAttempt(address, state.saved, host)
  return { state, host, client, run }
}

test('a committed upload with a lost checkpoint is reconciled without a second byte transfer', async () => {
  const { state, host, run } = await fixture()
  const replace = host.replace
  host.replace = async (...args) => {
    if (state.uploaded) throw new Error('LOCAL_QUOTA')
    return replace(...args)
  }
  await expect(run()).rejects.toThrow('LOCAL_QUOTA')
  expect(state.bytes).toBeInstanceOf(Blob)
  expect(await state.bytes!.text()).toBe('abc')
  expect((await restoreReplay(address, state.saved)).receipts).toEqual([partialReceipt])
  host.replace = replace
  expect(await run()).toEqual({ kind: 'received', refs: [{ sourceId: partialReceipt.sourceId, version: 1 }] })
  expect(state.requests).toEqual([
    { method: 'POST', key: keys[0] }, { method: 'PUT', key: keys[1] }, { method: 'GET', key: null },
  ])
  expect(state.reads).toBe(1)
  expect(state.writes).toBe(2)
})

test('a failed conditional write cannot advance the original journal and creation reuses its key', async () => {
  const { host, state, run } = await fixture()
  const replace = host.replace
  host.replace = async () => false
  await expect(run()).rejects.toThrow('STALE_SOURCE_STEP')
  expect(state.reads).toBe(0)
  expect(state.writes).toBe(0)
  host.replace = replace
  await run()
  expect(state.requests.map(r => r.key)).toEqual([keys[0], keys[0], keys[1]])
})

test('two attempts reading the same checkpoint cannot both advance it', async () => {
  const { state, run } = await fixture()
  const results = await Promise.allSettled([run(), run()])
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
  expect(results.find(r => r.status === 'rejected')?.reason.message).toBe('STALE_SOURCE_STEP')
  expect(state.writes).toBe(2)
  expect(state.requests.filter(r => r.method === 'PUT')).toHaveLength(1)
})

test('missing, shortened, swapped and incompletely read originals never reach PUT', async () => {
  for (const bytes of [undefined, 'ab', 'xyz', 'abc']) {
    const { host, state, run } = await fixture()
    host.read = async () => bytes ? new Blob([bytes]) : undefined
    if (bytes === 'abc') host.hash = async () => ({ bytesRead: 2, sha256: file.sha256 })
    await expect(run()).rejects.toThrow('DAMAGED_ORIGINAL')
    expect(state.uploaded).toBe(false)
    expect(state.writes).toBe(1)
  }
})

test('stale success, late error and cancellation during hashing cannot upload or advance', async () => {
  for (const mode of ['stale', 'error', 'cancel', 'lock']) {
    const { host, state, client, run } = await fixture()
    const hash = host.hash!
    host.hash = async (...args) => {
      if (mode === 'cancel') state.abort.abort(new Error('CANCELLED'))
      else if (mode === 'lock') client.lock()
      else state.owned = false
      if (mode === 'error') throw new Error('old owner failure')
      return hash(...args)
    }
    await expect(run()).rejects.toThrow(mode === 'lock' ? 'STALE_SESSION' : mode === 'cancel' ? 'CANCELLED' : 'STALE_LEASE')
    expect(state.uploaded).toBe(false)
    expect(state.writes).toBe(1)
  }
})

test('a lease revoked at the final commit cannot publish success to the current view', async () => {
  const { state, run, host } = await fixture()
  const replace = host.replace
  host.replace = async (...args) => {
    const written = await replace(...args)
    if (state.uploaded) state.owned = false
    return written
  }
  await expect(run()).rejects.toThrow('STALE_LEASE')
  expect(state.writes).toBe(2)
  expect((await restoreReplay(address, state.saved)).receipts[0]?.files[0]?.state).toBe('verified')
})

test('mismatched owner, instance or corrupted checkpoint cannot initiate any source request', async () => {
  const { host, state } = await fixture()
  for (const change of [{ userId: crypto.randomUUID() }, { spaceId: crypto.randomUUID() }, { instanceId: 'other' }]) {
    await expect(runSourceAttempt({ ...address, ...change }, state.saved, host)).rejects.toThrow()
  }
  await expect(runSourceAttempt(address, { ...state.saved, payload: '{}' }, host)).rejects.toThrow('DAMAGED_REPLAY')
  expect(state.requests).toHaveLength(0)
})

test('an asynchronous lease check cannot lend a new login to an existing attempt', async () => {
  const { host, state, run, client } = await fixture()
  let changed = false
  host.owns = async () => {
    if (!changed) {
      changed = true
      await client.current()
    }
    return true
  }
  await expect(run()).rejects.toThrow('STALE_SESSION')
  expect(state.requests).toHaveLength(0)
  expect(state.writes).toBe(0)
})

test('takeover and cancellation during an asynchronous lease read preserve the pending slot', async () => {
  for (const mode of ['takeover', 'cancel']) {
    const { state, host, run } = await fixture()
    let hashingDone = false
    const hash = host.hash!
    host.hash = async (...args) => {
      const result = await hash(...args)
      hashingDone = true
      return result
    }
    host.owns = async () => {
      await Promise.resolve()
      if (!hashingDone) return true
      if (mode === 'cancel') state.abort.abort(new Error('CANCELLED'))
      return mode === 'cancel'
    }
    await expect(run()).rejects.toThrow(mode === 'cancel' ? 'CANCELLED' : 'STALE_LEASE')
    expect(state.requests.map(r => r.method)).toEqual(['POST'])
    expect(state.writes).toBe(1)
    expect((await restoreReplay(address, state.saved)).receipts).toEqual([partialReceipt])
  }
})

test('expiry still pauses the queue with a sanitized 401, and a later login invalidates the old port', async () => {
  const { host, run, state } = await fixture()
  const client = createSessionClient(async url => {
    if (url === '/api/v1/session' || url === '/api/v1/sessions') {
      return Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'synthetic' } })
    }
    return Response.json({ error: { code: 'SESSION_EXPIRED', details: 'old data' } }, { status: 401 })
  })
  host.account = await client.current()
  host.client = client
  const old = client.bindSources(host.account)
  await expect(run()).rejects.toMatchObject({ code: 'SESSION_EXPIRED', status: 401, details: undefined })
  expect(state.writes).toBe(0)
  await expect(client.current()).rejects.toThrow('SESSION_LOCKED')
  client.bindSources(await client.login('synthetic', 'example')).assertActive()
  expect(() => old.assertActive()).toThrow('STALE_SESSION')
})

test('a session refresh while checking the upload receipt prevents the old checkpoint write', async () => {
  const { state, host, client, run } = await fixture()
  let refreshed = false
  host.owns = async () => {
    if (state.uploaded && !refreshed) {
      refreshed = true
      await client.current()
    }
    return true
  }
  await expect(run()).rejects.toThrow('STALE_SESSION')
  expect(refreshed).toBe(true)
  expect(state.writes).toBe(1)
  expect((await restoreReplay(address, state.saved)).receipts).toEqual([partialReceipt])
  expect((await run()).kind).toBe('received')
  expect(state.requests.map(r => r.method)).toEqual(['POST', 'PUT', 'GET'])
})

test('logout during local file access discards the result before hashing or exposing a read error', async () => {
  for (const fail of [true, false]) {
    const { host, state, client, run } = await fixture()
    let hashed = false
    const hash = host.hash!
    host.hash = (...args) => {
      hashed = true
      return hash(...args)
    }
    host.read = async () => {
      client.lock()
      if (fail) throw new Error('old partition error')
      return new Blob(['abc'])
    }
    await expect(run()).rejects.toThrow('STALE_SESSION')
    expect(hashed).toBe(false)
    expect(state.uploaded).toBe(false)
  }
})

test('locking during the last write hides the result without reverting a committed receipt', async () => {
  const { host, state, client, run } = await fixture()
  const replace = host.replace
  host.replace = async (...args) => {
    const committed = await replace(...args)
    if (state.uploaded) client.lock()
    return committed
  }
  await expect(run()).rejects.toThrow('STALE_SESSION')
  expect(state.writes).toBe(2)
  expect((await restoreReplay(address, state.saved)).receipts[0]?.files[0]?.state).toBe('verified')
})
