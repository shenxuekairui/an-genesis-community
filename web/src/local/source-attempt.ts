import type { Session, SourceReceipt } from '../../../contracts/core.ts'
import { sha256Blob } from '../features/intake-files/index.ts'
import type { createSessionClient } from '../platform/session-client.ts'
import { Check } from '@sinclair/typebox/value'
import { recordReceipt } from '../../../contracts/records.ts'
import { prepareNote } from './note-proof.ts'
import { prepareReference } from './reference-proof.ts'
import { acceptReceipt, checkpointReplay, nextStep, restoreReplay, verifySource } from './source-replay.ts'

type Address = Readonly<Parameters<typeof restoreReplay>[0]>
type Saved = Awaited<ReturnType<typeof checkpointReplay>>
type Attempt = {
  account: Session
  client: Pick<ReturnType<typeof createSessionClient>, 'bindSources'>
  signal: AbortSignal
  // The host must pin the instance, partition, draft version and live lease.
  owns(address: Address): boolean | Promise<boolean>
  read(address: Address, localFileId: string): Promise<Blob | undefined>
  hash?(blob: Blob, options: { signal: AbortSignal }): Promise<{ sha256: string, bytesRead: number }>
  // Recheck lease and old digest inside the same transaction as this write.
  replace(address: Address, expectedDigest: string, next: Readonly<Saved>): Promise<boolean>
}

// A single pass. On any failure discard volatile progress, keep the last
// committed checkpoint and let the scheduler decide when to try again.
export async function runSourceAttempt(address: Address, saved: Saved, host: Attempt) {
  const target = Object.freeze({ ...address })
  const { account, client, signal, owns } = host
  if (target.userId !== account.userId || target.spaceId !== account.spaceId) throw new Error('STALE_SESSION')
  // Bind before any asynchronous lease lookup. A same-account login during
  // that lookup must not lend the previous attempt its new credentials.
  signal.throwIfAborted()
  const sources = client.bindSources(account)
  function active() {
    signal.throwIfAborted()
    sources.assertActive()
  }

  // An IndexedDB lease can still be valid after this tab has locked.
  // Start each local operation synchronously with the final session check.
  async function guarded<T>(work: () => T | Promise<T>): Promise<T> {
    active()
    let current: boolean
    try {
      current = await owns(target)
    } finally {
      active()
    }
    if (current !== true) throw new Error('STALE_LEASE')
    return work()
  }

  try {
    return await transfer(target, saved, host, sources, guarded)
  } finally {
    // Also suppress a late result or error after the last write.
    await guarded(() => undefined)
    active()
  }
}

async function transfer(
  target: Address, saved: Saved, host: Attempt,
  sources: ReturnType<Attempt['client']['bindSources']>, guarded: <T>(work: () => T | Promise<T>) => Promise<T>,
) {
  const { signal, read, hash = sha256Blob, replace } = host
  const snapshot = { ...saved }
  let digest = snapshot.digest
  let journal = await guarded(() => restoreReplay(target, snapshot))
  const checked: string[] = []
  for (;;) {
    const step = await guarded(() => nextStep(journal, checked))
    if (step.kind === 'received') {
      // A saved note intent uses a single idempotent create with the exact
      // K2 versions. Only the create revision can prove this draft was filed.
      if (journal.note) {
        if (journal.note.confirmed) return { ...step, confirmed: true as const }
        const records = sources.records
        const createNote = records?.createNote
        if (!records || !createNote) throw new Error('REFERENCE_UNAVAILABLE')
        const proof = prepareNote(journal, checked, journal.note.key)
        const reply = await guarded(() => createNote(proof.command, proof.key, signal))
        if (!Check(recordReceipt, reply) || reply.version !== 1 || reply.runId !== undefined) {
          throw new Error('INVALID_RESPONSE')
        }
        const receipt = structuredClone(reply)
        const history = await guarded(() => records.history(receipt.recordId, signal))
        journal.note.confirmed = await guarded(() => proof.verify(receipt, history))
        const next = Object.freeze(await checkpointReplay(target, journal))
        if (!await guarded(() => replace(target, digest, next))) throw new Error('STALE_SOURCE_STEP')
        return { ...step, confirmed: true as const }
      }
      const intent = journal.reference
      if (!intent) return step
      if (intent.confirmed) return { ...step, confirmed: true as const }
      const records = sources.records
      if (!records) throw new Error('REFERENCE_UNAVAILABLE')
      const proof = prepareReference(journal, checked, intent.targets, intent.key)
      const reply = await guarded(() => records.link(proof.command, proof.key, signal))
      const histories = new Map<string, unknown>()
      for (const { id } of intent.targets) {
        histories.set(id, await guarded(() => records.history(id, signal)))
      }
      // Publish only after every immutable revision confirms every full
      // source reference, and only under the exact lease and prior digest.
      intent.confirmed = await guarded(() => proof.verify(reply, histories))
      const next = Object.freeze(await checkpointReplay(target, journal))
      if (!await guarded(() => replace(target, digest, next))) throw new Error('STALE_SOURCE_STEP')
      return { ...step, confirmed: true as const }
    }
    let receipt: SourceReceipt
    if (step.kind === 'create') {
      receipt = await sources.create(step.source, step.key, signal)
    } else if (step.kind === 'check') {
      receipt = await sources.check(step.sourceId, step.version, signal)
    } else {
      const blob = await guarded(() => read(target, step.file.localFileId))
      if (!(blob instanceof Blob) || blob.size !== step.file.bytes) throw new Error('DAMAGED_ORIGINAL')
      const result = await guarded(() => hash(blob, { signal }))
      if (result.bytesRead !== step.file.bytes || result.sha256 !== step.file.sha256) {
        throw new Error('DAMAGED_ORIGINAL')
      }
      receipt = await guarded(() => sources.upload(step.sourceId, step.fileId, blob, step.key, signal))
    }

    journal = await guarded(() => acceptReceipt(journal, step, receipt))
    if (journal.note || journal.reference) {
      const readSource = sources.readSource
      if (!readSource) throw new Error('REFERENCE_UNAVAILABLE')
      const index = step.kind === 'upload' ? step.checkedCount - 1 : step.checkedCount
      const { sourceId, version } = journal.receipts[index]!
      const detail = await guarded(() => readSource({ sourceId, version }, signal))
      verifySource(journal, index, detail)
    }
    const next = Object.freeze(await checkpointReplay(target, journal))
    if (!await guarded(() => replace(target, digest, next))) throw new Error('STALE_SOURCE_STEP')
    digest = next.digest
    if (step.kind === 'create' || step.kind === 'check') checked.push(step.key)
  }
}
