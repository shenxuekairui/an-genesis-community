import { expect, test } from 'vitest'
import { exampleSession, exampleSources, partialReceipt } from '../../../contracts/examples.ts'
import type { RecordDetail, RecordReceipt, SourceRef } from '../../../contracts/records.ts'
import { createSessionClient } from '../platform/session-client.ts'
import { runSourceAttempt } from './source-attempt.ts'
import { acceptReceipt, checkpointReplay, nextStep, restoreReplay, savedSourceState, startReplay } from './source-replay.ts'
import { prepareReference } from './reference-proof.ts'

const id = (n: number) => '00000000-0000-4000-a000-' + String(n).padStart(12, '0')
const text = { sourceId: id(11), version: 1 }
const photo = { sourceId: partialReceipt.sourceId, version: 1 }
const first = { recordId: id(20), version: 2, revisionId: id(21) }
const second = { recordId: id(30), version: 3, revisionId: id(31) }
const key = id(40)

function replay() {
  const keys = [id(41), id(42), id(43)]
  const checked = keys.slice(0, 2)
  const file = exampleSources.find(s => s.kind === 'managed')!.files[0]!
  let journal = startReplay({
    draftId: id(10), expectedVersion: 0, text: '合成笔记', files: [{ ...file, mediaType: 'image/jpeg' }], external: [],
  }, keys)
  const targets = [first, second].map(row => ({ id: row.recordId, baseVersion: row.version - 1 }))
  const createText = nextStep(journal, [])
  if (createText.kind !== 'create') throw new Error('Expected text creation')
  journal = acceptReceipt(journal, createText, { ...text, files: [] })
  const createFile = nextStep(journal, checked.slice(0, 1))
  if (createFile.kind !== 'create') throw new Error('Expected file reservation')
  const pending = acceptReceipt(journal, createFile, partialReceipt)
  const upload = nextStep(pending, checked)
  if (upload.kind !== 'upload') throw new Error('Expected pending upload')
  journal = acceptReceipt(pending, upload, { ...photo, files: [{ ...partialReceipt.files[0], state: 'verified' }] })
  return { journal, pending, checked, targets, keys }
}

function revision(receipt: RecordReceipt, sourceRefs: SourceRef[], action = 'reference') {
  const createdAt = '2026-12-23T00:00:00.000Z'
  const snapshot: RecordDetail = {
    ...receipt, sourceRefs: structuredClone(sourceRefs), body: '模拟记录', kind: 'note', execution: 'draft',
    occurred: { precision: 'unknown', localDate: null }, createdAt, modifiedAt: createdAt,
    relatedIds: [], sections: {}, events: [], filing: 'unfiled', mergedInto: null, mergedIds: [],
  }
  return {
    revisionId: receipt.revisionId, version: receipt.version, action, snapshot, createdAt, authorId: id(50),
    reason: null, undoes: null, restores: null, evidence: [],
  }
}

function fixture() {
  const { journal, checked, targets } = replay()
  const proof = prepareReference(journal, checked, targets, key)
  const reply = { items: structuredClone([second, first]) }
  const a = revision(first, [text, photo])
  const b = revision(second, [{ sourceId: id(51), version: 4 }, photo, text])
  const histories = new Map([
    [first.recordId, { items: [
      revision({ ...first, version: 1, revisionId: id(22) }, [], 'create'), a,
      revision({ ...first, version: 3, revisionId: id(23) }, [], 'edit'),
    ] }],
    [second.recordId, { items: [
      revision({ ...second, version: 1, revisionId: id(32) }, [], 'create'),
      revision({ ...second, version: 2, revisionId: id(33) }, [], 'edit'), b,
    ] }],
  ])
  return { journal, checked, targets, proof, reply, histories, a, b }
}

test('a pending slot or a missing receipt check after restart prevents preparing any link', () => {
  const { journal, pending, checked, targets } = replay()
  expect(() => prepareReference(pending, checked, targets, key)).toThrow()
  expect(() => prepareReference(journal, [], targets, key)).toThrow()
  expect(() => prepareReference(journal, checked.slice(0, 1), targets, key)).toThrow()
})

test('requires distinct targets and an operation key independent of every create and upload', () => {
  const { journal, checked, targets, keys } = replay()
  for (const badKey of [...keys, '', 'invalid']) {
    expect(() => prepareReference(journal, checked, targets, badKey)).toThrow()
  }
  for (const invalid of [
    [], [targets[0]!, { ...targets[0]!, baseVersion: 2 }],
    [{ id: first.recordId, baseVersion: 0 }], [{ id: first.recordId, baseVersion: 2147483647 }],
  ]) {
    expect(() => prepareReference(journal, checked, invalid, key)).toThrow()
  }
})

test('pins inputs and verifies unordered receipts at the exact historical revisions, including earlier unrelated refs', () => {
  const { journal, checked, targets, proof, reply, histories } = fixture()
  const original = structuredClone(targets)
  targets[0]!.id = id(90)
  targets[1]!.baseVersion++
  checked.length = 0
  journal.receipts[0]!.sourceId = id(91)
  expect(proof.key).toBe(key)
  expect(proof.command).toMatchObject({ action: 'reference', targets: original, sourceRefs: [text, photo] })
  const result = proof.verify(reply, histories)
  reply.items[0]!.recordId = id(92)
  expect(result).toHaveLength(2)
  expect(result).toEqual(expect.arrayContaining([first, second]))
})

test('a mutated command cannot relax the verification criteria', () => {
  const { proof, reply, histories, b } = fixture()
  proof.command.sourceRefs!.splice(1)
  expect(proof.command.sourceRefs).toEqual([text, photo])
  b.snapshot.sourceRefs = [text]
  expect(() => proof.verify(reply, histories)).toThrow()
})

test('rejects absent, duplicate, unexpected or wrongly versioned receipts', () => {
  const { proof, histories } = fixture()
  for (const items of [
    [], [first], [first, first], [first, second, { ...second, recordId: id(80), revisionId: id(81) }],
    [first, { ...second, recordId: id(80) }], [first, { ...second, revisionId: first.revisionId }],
    [first, { ...second, version: 2 }], [first, { ...second, version: 4 }],
  ]) expect(() => proof.verify({ items }, histories)).toThrow()
  expect(() => proof.verify(null, histories)).toThrow()
})

test('requires the matching reference action, history identifiers and snapshot for each record', () => {
  const { proof, reply, histories, a, b } = fixture()
  for (const replacement of [
    null, { items: [] }, { items: [a] }, { items: [b, structuredClone(b)] },
    { items: [{ ...b, action: 'edit' }] }, { items: [{ ...b, version: 2 }] },
    { items: [{ ...b, revisionId: id(82) }] },
    { items: [{ ...b, snapshot: { ...b.snapshot, recordId: first.recordId } }] },
    { items: [{ ...b, snapshot: { ...b.snapshot, revisionId: id(82) } }] },
    { items: [{ ...b, snapshot: { ...b.snapshot, version: 4 } }] },
    { items: [{ ...b, snapshot: { ...b.snapshot, runId: id(84) } }] },
  ]) {
    const altered = new Map<string, unknown>(histories)
    altered.set(second.recordId, replacement)
    expect(() => proof.verify(reply, altered)).toThrow()
  }
  histories.delete(second.recordId)
  expect(() => proof.verify(reply, histories)).toThrow()
})

test('each target needs both full sources at their pinned versions in the same revision', () => {
  const { proof, reply, histories, a } = fixture()
  const partial: SourceRef = { ...photo, locator: { kind: 'page', page: 1 } }
  const selections: SourceRef[][] = [
    [text], [photo], [text, partial], [text, { ...photo, version: 2 }], [text, { ...photo, sourceId: id(83) }],
    [{ ...text, locator: { kind: 'text', start: 0, end: 1 } }, photo],
  ]
  // A later edit with both references cannot repair an incomplete matching revision.
  histories.get(first.recordId)!.items[2]!.snapshot.sourceRefs = [text, photo]
  for (const refs of selections) {
    a.snapshot.sourceRefs = refs
    expect(() => proof.verify(reply, histories)).toThrow()
  }
})

test.each(['cancel', 'lease', 'login', 'stale-write', 'wrong-text', 'ok'])(
  'only the active attempt can publish the history-checked K3 receipt (%s)', async mode => {
    const { journal, targets, proof, reply, histories } = fixture()
    const address = { instanceId: 'test', userId: exampleSession.userId, spaceId: exampleSession.spaceId,
      draftId: journal.input.draftId, version: 1 }
    journal.reference = { targets, key }
    let saved = await checkpointReplay(address, journal)
    let owned = true
    const abort = new AbortController()
    const requested: string[] = []
    const client = createSessionClient(async (url, options) => {
      if (url === '/api/v1/session') return Response.json(exampleSession, { headers: { 'X-CSRF-Token': 'test' } })
      const path = String(url).slice('/api/v1'.length)
      requested.push(path)
      if (path.startsWith('/sources/')) {
        const row = journal.receipts.find(r => path.includes(r.sourceId))!
        if (path.includes('/receipt?')) return Response.json(row)
        const source = row.sourceId === text.sourceId
          ? { kind: 'text', text: mode === 'wrong-text' ? '另一条手记' : journal.input.text }
          : { kind: 'managed', files: journal.input.files }
        return Response.json({ ...row, source, createdAt: new Date(0).toISOString(), note: null, parentVersion: null })
      }
      if (path === '/record-commands') {
        expect(options?.method).toBe('POST')
        expect(new Headers(options?.headers).get('Idempotency-Key')).toBe(key)
        expect(JSON.parse(String(options?.body))).toEqual(proof.command)
        if (mode === 'cancel') abort.abort(new Error('CANCELLED'))
        if (mode === 'lease') owned = false
        if (mode === 'login') client.lock()
        return Response.json(reply)
      }
      return Response.json(histories.get(path.split('/')[2]!))
    })
    const account = await client.current()
    const run = () => runSourceAttempt(address, saved, {
      client, account, signal: abort.signal, owns: () => owned, read: () => { throw new Error('Unexpected blob read') },
      replace: async (_, previous, next) => {
        expect(previous).toBe(saved.digest)
        const nextJournal = await restoreReplay(address, next)
        if (nextJournal.reference?.confirmed && mode === 'stale-write') return false
        saved = next
        return true
      },
    })
    const checks = journal.receipts.flatMap(r => [
      '/sources/' + r.sourceId + '/receipt?version=1', '/sources/' + r.sourceId + '?version=1',
    ])
    const historyPaths = targets.map(t => '/records/' + t.id + '/revisions')
    if (mode === 'wrong-text') {
      const before = saved.digest
      await expect(run()).rejects.toThrow('INVALID_SOURCE_RECEIPT')
      expect(requested).toEqual(checks.slice(0, 2))
      expect(saved.digest).toBe(before)
    } else if (mode === 'ok') {
      expect(await run()).toMatchObject({ kind: 'received', confirmed: true })
      expect(requested).toEqual([...checks, '/record-commands', ...historyPaths])
      expect(savedSourceState(await restoreReplay(address, saved))).toEqual({ state: 'synced' })
      requested.length = 0
      await run()
      expect(requested).toEqual(checks)
    } else {
      await expect(run()).rejects.toThrow({
        cancel: 'CANCELLED', lease: 'STALE_LEASE', login: 'STALE_SESSION', 'stale-write': 'STALE_SOURCE_STEP',
      }[mode as 'cancel' | 'lease' | 'login' | 'stale-write'])
      expect(requested).toEqual([...checks, '/record-commands', ...(mode === 'stale-write' ? historyPaths : [])])
      const kept = await restoreReplay(address, saved)
      expect(kept.reference).toEqual({ key, targets })
      expect(savedSourceState(kept)).toEqual({ state: 'failed', localCopy: true, code: 'REFERENCE_PENDING' })
    }
  },
)

test('receipt storage rejects unverified sources, stale versions, foreign or repeated records', async () => {
  const { journal, targets, reply } = fixture()
  const { pending } = replay()
  for (const [row, confirmed] of [
    [pending, reply.items], [journal, []], [journal, [first, first]], [journal, [first, { ...second, version: 1 }]],
    [journal, [first, { ...second, recordId: id(89) }]], [journal, [first, { ...second, revisionId: first.revisionId }]],
  ] as const) {
    expect(() => savedSourceState({ ...row, reference: { key, targets, confirmed: [...confirmed] } })).toThrow()
  }
})
