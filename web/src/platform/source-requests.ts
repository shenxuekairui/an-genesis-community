import { Check } from '@sinclair/typebox/value'
import { createSource, sourceReceipt, type CreateSource, type SourceReceipt } from '../../../contracts/core.ts'
import { id } from '../../../contracts/identity.ts'
import { matches } from './draft-validation.ts'

type Transfer = { status: 200 | 201, bytes?: Blob }
type Request = { method?: 'POST', body?: CreateSource, operationId?: string, signal?: AbortSignal }
type Transport = (path: string, options: Request, transfer: Transfer) => Promise<unknown>

// Bound by createSessionClient. Neither a URL nor a header map is accepted
// from the view. Slot identity and progress are checked again by source-replay.
export function sourceRequests(
  transport: Transport, guard: () => void, maxFileBytes: number, error: (code: string) => Error,
) {
  function input(ok: boolean) {
    if (!ok) throw error('INVALID_INPUT')
  }

  async function send(
    path: string, options: Request, transfer: Transfer, signal: AbortSignal | undefined,
    expected: { sourceId?: string, version: number, upload?: string, localIds?: Set<string> },
  ): Promise<SourceReceipt> {
    guard()
    if (signal) {
      signal.throwIfAborted()
      options.signal = signal
    }
    const reply = await transport(path, options, transfer)
    guard()
    signal?.throwIfAborted()
    if (!Check(sourceReceipt, reply) || reply.version !== expected.version ||
        expected.sourceId && reply.sourceId !== expected.sourceId) throw error('INVALID_RESPONSE')

    const local = new Set<string>()
    const remote = new Set<string>()
    let uploaded = false
    for (const file of reply.files) {
      if (!file || remote.has(file.fileId) || local.has(file.localFileId) ||
          expected.localIds && !expected.localIds.has(file.localFileId)) throw error('INVALID_RESPONSE')
      remote.add(file.fileId)
      local.add(file.localFileId)
      if (file.fileId === expected.upload && file.state === 'verified') uploaded = true
    }
    if (expected.localIds && expected.localIds.size !== local.size || expected.upload && !uploaded) {
      throw error('INVALID_RESPONSE')
    }
    return reply
  }

  return {
    async create(source: CreateSource, operationId: string, signal?: AbortSignal) {
      guard()
      input(Check(id, operationId) && matches(createSource, source))
      const localIds = new Set<string>()
      if (source.kind === 'managed') {
        for (const file of source.files) {
          input(!localIds.has(file.localFileId))
          if (file.bytes > maxFileBytes) throw error('FILE_TOO_LARGE')
          localIds.add(file.localFileId)
        }
      }
      return send('/sources', { method: 'POST', body: source, operationId }, { status: 201 }, signal, { version: 1, localIds })
    },
    async check(sourceId: string, version: number, signal?: AbortSignal) {
      guard()
      input(Check(id, sourceId) && Number.isSafeInteger(version) && version > 0 && version <= 999999999)
      return send('/sources/' + sourceId + '/receipt?version=' + version, {}, { status: 200 }, signal, { sourceId, version })
    },
    async upload(sourceId: string, fileId: string, bytes: Blob, operationId: string, signal?: AbortSignal) {
      guard()
      input(Check(id, sourceId) && Check(id, fileId) && Check(id, operationId) && bytes instanceof Blob)
      if (bytes.size > maxFileBytes) throw error('FILE_TOO_LARGE')
      return send('/sources/' + sourceId + '/files/' + fileId, { operationId }, { status: 200, bytes }, signal,
        { sourceId, version: 1, upload: fileId })
    },
  }
}
