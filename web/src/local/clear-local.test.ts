import { afterEach, expect, test, vi } from 'vitest'
import { prepareClear } from './clear-local.ts'
import { addressOf, draftKey, type Database, type Key } from './outbox-db.ts'
import { seal } from './pending-revisions.ts'
import { checkpointReplay, startReplay } from './source-replay.ts'

const id = (n: number) => '00000000-0000-4000-a000-' + String(n).padStart(12, '0')
const owner = { instanceId: 'local', userId: id(1), spaceId: id(2), generation: id(3) }
const head = draftKey(owner, id(4))
const slot = id(5)
const first: Key = [...head, 1]
const latest: Key = [...head, 2]

afterEach(() => { vi.unstubAllGlobals() })

// Node has no IndexedDB. Model only the partition scan and exact key requests.
// Seed queue rows in cursor order. Writes take effect immediately, so even an
// attempted delete before a failed check will be visible in the assertions.
function fixture() {
  type StoreKey = string | (string | number)[]
  type Store = 'identity' | 'heads' | 'revisions' | 'queue' | 'originals'
  vi.stubGlobal('IDBKeyRange', { bound: (lower: string[]) => lower })
  const data = {
    identity: new Map<string, unknown>(), heads: new Map<string, unknown>(),
    revisions: new Map<string, unknown>(), queue: new Map<string, unknown>(), originals: new Map<string, unknown>(),
  }
  function store(name: Store) {
    const table = data[name]
    function keys(prefix: string[]) {
      return [...table.keys()].map(k => JSON.parse(k) as (string | number)[])
        .filter(key => key.length > prefix.length && prefix.every((part, i) => part === key[i]))
    }
    function get(key: StoreKey) { return structuredClone(table.get(JSON.stringify(key))) }
    return {
      get,
      getKey: (key: StoreKey) => table.has(JSON.stringify(key)) ? key : undefined,
      put: (value: unknown, key: StoreKey) => table.set(JSON.stringify(key), value),
      delete: (key: StoreKey) => table.delete(JSON.stringify(key)),
      count: (prefix: string[]) => keys(prefix).length,
      openCursor(prefix: string[]) {
        const remaining = keys(prefix)
        function next(): unknown {
          const key = remaining.shift()
          return key && { key, value: get(key), continue: next }
        }
        return next()
      },
    }
  }
  const db = { transaction: () => ({ objectStore: store, done: Promise.resolve(), abort() {} }) } as unknown as Database
  const identity = store('identity')
  const heads = store('heads')
  const revisions = store('revisions')
  const queue = store('queue')
  const originals = store('originals')
  identity.put(owner, 'active')
  identity.put({ owner, promptBytes: 100, maxFileBytes: 200 }, 'offline-policy')
  async function seed(key: Key, state: 'pending' | 'synced' | 'local') {
    const file = { localFileId: slot, name: '模拟.bin', mediaType: 'application/octet-stream', bytes: 1,
      sha256: 'a'.repeat(64) }
    const input = { draftId: key[3], expectedVersion: key[4] - 1, text: '', external: [], files: [file] }
    const keys = [crypto.randomUUID(), crypto.randomUUID()]
    const recordKey = crypto.randomUUID()
    const replay = startReplay(input, keys)
    if (state === 'pending') replay.note = { key: recordKey }
    if (state === 'synced') {
      replay.receipts = [{ sourceId: id(6), version: 1, files: [{ localFileId: slot, fileId: id(7), state: 'verified' }] }]
      replay.sequence = 1
      replay.note = { key: recordKey, confirmed: { recordId: id(8), revisionId: id(9), version: 1 } }
    }
    const pending = { checkpoint: await checkpointReplay(addressOf(key), replay), failures: 0, notBefore: 0 }
    const revision = { input, recordKey, seal: await seal(key, input, keys, recordKey) }
    heads.put(key[4], key.slice(0, 4))
    revisions.put(revision, key)
    queue.put(pending, key)
    originals.put(new Blob(['x']), [...key, slot])
    return { pending, revision }
  }
  const prepare = () => prepareClear(db, owner, new AbortController().signal)
  return { data, identity, heads, revisions, queue, originals, seed, prepare }
}

test('clears unsynced versions only, preserving confirmed revisions across gaps and other partitions', async () => {
  const { seed, prepare, identity, heads, queue, revisions, originals } = fixture()
  const synced: Key = [...head, 3]
  const otherDraft: Key = [...draftKey(owner, id(10)), 1]
  const retained: Key[] = [first, synced]
  await seed(first, 'synced')
  await seed(synced, 'synced')
  await seed([...head, 4], 'pending')
  await seed([...head, 5], 'local')
  await seed([...head, 6], 'local')
  await seed(otherDraft, 'local')
  for (const partition of [{ userId: id(11) }, { spaceId: id(12) }, { instanceId: 'other' }]) {
    const key: Key = [...draftKey({ ...owner, ...partition }, head[3]), 1]
    await seed(key, 'local')
    retained.push(key)
  }
  const review = await prepare()
  expect(review.total).toBe(3)
  await expect(review.commit()).resolves.toBe(true)
  expect(heads.get(head)).toBe(3)
  expect(heads.get(otherDraft.slice(0, 4))).toBeUndefined()
  for (const key of retained) {
    expect(queue.getKey(key)).toBeDefined()
    expect(revisions.getKey(key)).toBeDefined()
    expect(await (originals.get([...key, slot]) as Blob).text()).toBe('x')
    if (key !== first) expect(heads.get(key.slice(0, 4))).toBe(key[4])
  }
  for (const key of [[...head, 4], [...head, 5], [...head, 6], otherDraft]) {
    expect(queue.getKey(key)).toBeUndefined()
    expect(revisions.getKey(key)).toBeUndefined()
    expect(originals.getKey([...key, slot])).toBeUndefined()
  }
  expect(identity.get('active')).toBeNull()
  expect(identity.get('offline-policy')).toBeUndefined()
})

test('clearing an older pending intent keeps the synced head and its original reachable', async () => {
  const { seed, prepare, heads, queue, revisions, originals } = fixture()
  await seed(first, 'pending')
  const { revision, pending } = await seed(latest, 'synced')
  const review = await prepare()
  expect(review.total).toBe(1)
  await review.commit()
  expect(heads.get(head)).toBe(2)
  expect(queue.get(latest)).toEqual(pending)
  expect(revisions.get(latest)).toEqual(revision)
  expect(originals.getKey([...latest, slot])).toBeDefined()
  expect(originals.getKey([...first, slot])).toBeUndefined()
})

test.each(['missing head', 'low head', 'dangling head', 'orphan head', 'missing revision', 'missing synced queue',
  'missing older queue', 'wrong original slot', 'orphan original'])('refuses to prepare with %s', async defect => {
  const { data, heads, revisions, queue, originals, seed, prepare } = fixture()
  await seed(first, defect === 'missing older queue' ? 'synced' : 'pending')
  await seed(latest, defect === 'missing older queue' ? 'local' : 'synced')
  if (defect === 'missing head') heads.delete(head)
  if (defect === 'low head') heads.put(1, head)
  if (defect === 'dangling head') heads.put(3, head)
  if (defect === 'orphan head') heads.put(1, draftKey(owner, id(10)))
  if (defect === 'missing revision') revisions.delete(first)
  if (defect === 'missing synced queue') queue.delete(latest)
  if (defect === 'missing older queue') queue.delete(first)
  if (defect === 'wrong original slot') originals.delete([...first, slot])
  if (defect.includes('original')) originals.put(new Blob(['y']), [...first, id(20)])
  const before = structuredClone(data)
  await expect(prepare()).rejects.toThrow('DAMAGED_OUTBOX')
  expect(data).toEqual(before)
})

test.each(['head', 'extra head', 'extra revision', 'extra original', 'original slot', 'input', 'queue', 'checkpoint',
  'retry', 'live lease', 'owner'])('refuses to commit after a change to %s or while leased', async change => {
  const { data, heads, revisions, queue, originals, identity, seed, prepare } = fixture()
  await seed(first, 'pending')
  const { pending, revision } = await seed(latest, 'synced')
  if (change === 'live lease') queue.put({ ...pending, lease: { address: addressOf(latest), generation: owner.generation,
    leaseId: id(20), startedAt: Date.now(), expiresAt: Date.now() + 120_000 } }, latest)
  const review = await prepare()
  if (change === 'head') heads.put(1, head)
  if (change === 'extra head') heads.put(1, draftKey(owner, id(10)))
  if (change === 'extra revision') revisions.put(revision, [...head, 3])
  if (change === 'original slot') originals.delete([...latest, slot])
  if (change.includes('original')) originals.put(new Blob(['y']), [...latest, id(20)])
  if (change === 'input') revision.input.text = 'changed'
  if (change === 'queue') {
    queue.delete(latest)
    queue.put(pending, [...head, 3])
  }
  if (change === 'checkpoint') pending.checkpoint.payload += ' '
  if (change === 'retry') pending.failures++
  if (change === 'owner') identity.put({ ...owner, generation: id(30) }, 'active')
  const before = structuredClone(data)
  await expect(review.commit()).rejects.toThrow(change === 'owner' ? 'STALE_SESSION' : 'DRAFT_CHANGED')
  expect(data).toEqual(before)
})
