import { createHash } from 'node:crypto'
import { isUint8Array } from 'node:util/types'
import { crc32 } from 'node:zlib'
import { handoffDocuments, type HandoffInput } from '../../../../contracts/handoff-input.ts'
import { renderHandoff, type HandoffEntry } from '../../../../modules/render/handoff/index.ts'
import { storedZip, type Member } from './stored-zip.ts'

type Document = Exclude<typeof handoffDocuments[number], 'workflow.json' | 'manifest.json'>
export type HandoffDocuments = Readonly<Record<Document, string>>
type Included = Extract<HandoffEntry, { slot: number, status: 'included' }>
export type HandoffAttachment = Readonly<Pick<Included, 'code' | 'version' | 'slot' | 'path' | 'bytes' | 'sha256'>>
type Location = Pick<HandoffAttachment, 'code' | 'version' | 'slot'>

export type HandoffArchiveInput = {
  input: HandoffInput
  documents: HandoffDocuments
  snapshotId: string
  generatedAt: string
  readAttachment: (ref: HandoffAttachment, signal?: AbortSignal) => Uint8Array | Promise<Uint8Array>
  openAttachment?: (ref: HandoffAttachment, signal?: AbortSignal) => ReturnType<Member['open']>
  signal?: AbortSignal
  maxBytes?: number
}

export class HandoffAttachmentError extends Error {
  readonly code: 'HANDOFF_ATTACHMENT_UNAVAILABLE' | 'HANDOFF_ATTACHMENT_MISMATCH'
  readonly ref: Location
  constructor(code: HandoffAttachmentError['code'], { code: source, version, slot }: Location) {
    super(code)
    this.name = 'HandoffAttachmentError'
    this.code = code
    this.ref = { code: source, version, slot }
  }
}

const limit = 64 * 1024 * 1024
const digest = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')
function invalid(): never { throw new Error('INVALID_HANDOFF_ARCHIVE') }

function documentText(documents: HandoffDocuments, path: Document) {
  const descriptor = Object.getOwnPropertyDescriptor(documents, path)
  const text: unknown = descriptor?.value
  if (!descriptor?.enumerable || typeof text !== 'string' || !text.trim() || /[\u0000\p{Cs}]/u.test(text)) invalid()
  return text
}

function buffered(data: Uint8Array): Awaited<ReturnType<Member['open']>> {
  return { crc: crc32(data), async stream(write) {
    for (let start = 0; start < data.byteLength; start += 65536) {
      await write(data.subarray(start, start + 65536))
    }
  } }
}

function document(path: string, text: string): Member {
  return { path, bytes: Buffer.byteLength(text), async open() { return buffered(Buffer.from(text)) } }
}

function original(entry: Included, read: HandoffArchiveInput['readAttachment'],
  open: HandoffArchiveInput['openAttachment'], signal?: AbortSignal): Member {
  const { code, version, slot, path, bytes, sha256 } = entry
  const ref = Object.freeze({ code, version, slot, path, bytes, sha256 })
  function failure(error: unknown): never {
    signal?.throwIfAborted()
    if (error instanceof HandoffAttachmentError) throw error
    throw new HandoffAttachmentError('HANDOFF_ATTACHMENT_UNAVAILABLE', ref)
  }
  const mismatch = () => new HandoffAttachmentError('HANDOFF_ATTACHMENT_MISMATCH', ref)
  return { path, bytes, async open() {
    signal?.throwIfAborted()
    let part: Awaited<ReturnType<Member['open']>>
    try {
      // The authorized service supplies a streaming reader. The independent
      // archive builder also supports callers with an in-memory original.
      if (open) part = await open(ref, signal)
      else {
        const data = await read(ref, signal)
        if (!isUint8Array(data) || data.byteLength !== bytes) throw mismatch()
        part = buffered(data)
      }
    } catch (error) { return failure(error) }
    signal?.throwIfAborted()
    return { crc: part.crc, async stream(write) {
      let count = 0
      const hash = createHash('sha256')
      try {
        await part.stream(async chunk => {
          signal?.throwIfAborted()
          if (!isUint8Array(chunk) || chunk.byteLength > bytes - count) throw mismatch()
          count += chunk.byteLength
          hash.update(chunk)
          await write(chunk)
        })
      } catch (error) { failure(error) }
      signal?.throwIfAborted()
      if (count !== bytes || hash.digest('hex') !== sha256) throw mismatch()
    } }
  } }
}

// The host binds the five authorized texts and the reader to the same
// redacted snapshot. A failed read stops the whole export. After explicit
// approval the host can submit a new projection with that slot marked missing.
export async function buildHandoffArchive({
  input, documents, snapshotId, generatedAt, readAttachment, openAttachment, signal, maxBytes = limit,
}: HandoffArchiveInput): Promise<{ zip: Buffer, entries: ReadonlyMap<string, Buffer> }> {
  signal?.throwIfAborted()
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > limit ||
      typeof snapshotId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(snapshotId) ||
      typeof generatedAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(generatedAt) ||
      !Number.isFinite(Date.parse(generatedAt)) || new Date(generatedAt).toISOString().slice(0, 19) !== generatedAt.slice(0, 19) ||
      !documents || typeof documents !== 'object' || Reflect.ownKeys(documents).length !== handoffDocuments.length - 2) invalid()

  // D06 snapshots plain JSON and owns the plan. Pin every document and file
  // descriptor synchronously, before the first asynchronous attachment read.
  const { paths, workflowJson, manifestDraft } = renderHandoff(input)
  const { entries, ...format } = manifestDraft
  if (Date.parse(generatedAt) < Date.parse(format.asOf)) invalid()
  const members = new Map<string, Member>()
  const verified = entries.map(entry => {
    if (entry.status !== 'included') return entry
    if (members.has(entry.path)) invalid()
    if ('slot' in entry) {
      members.set(entry.path, original(entry, readAttachment, openAttachment, signal))
      return entry
    }
    const text = entry.path === 'workflow.json' ? workflowJson : documentText(documents, entry.path)
    const member = document(entry.path, text)
    if (member.bytes > maxBytes) throw new RangeError('HANDOFF_TOO_LARGE')
    members.set(member.path, member)
    return { ...entry, bytes: member.bytes, sha256: digest(text) }
  })
  const manifest = { ...format, snapshotId, generatedAt, entries: verified }
  members.set('manifest.json', document('manifest.json', JSON.stringify(manifest, null, 2) + '\n'))
  if (paths.length !== members.size || paths.length < handoffDocuments.length) invalid()
  const ordered = paths.map((path, i) => {
    const expected = handoffDocuments[i] ?? 'files/' + String(i + 1 - handoffDocuments.length).padStart(6, '0') + '.bin'
    const member = members.get(path)
    if (path !== expected || !member) invalid()
    return member
  })
  const result = await storedZip(ordered, maxBytes, signal)
  signal?.throwIfAborted()
  return result
}
