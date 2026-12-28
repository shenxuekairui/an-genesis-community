import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { Check } from '@sinclair/typebox/value'
import { id } from '../../../../contracts/identity.ts'
import { stale, type Access } from '../../records/store.ts'
import {
  handoffBuildRequest, handoffPreviewRequest, type HandoffBuildRequest, type HandoffPreviewRequest,
  type HandoffSeal, type previewHandoffSelection,
} from './selection.ts'

type Owner = Access['actor'] & { sessionId?: string }
type Result = Awaited<ReturnType<typeof previewHandoffSelection>>
type Reviewed = Pick<HandoffBuildRequest, 'selection' | 'selected' | 'preview'> & { seal: HandoffSeal }
type Entry = {
  account: string, space: string, session: string, expires: number, data: Buffer, timer: NodeJS.Timeout,
}

const lifetime = 15 * 60 * 1000
const budget = 32 * 1024 * 1024

// One instance per server. Never retain the public file list, the result's
// closure, an Access or a reader. The build must reauthorize and recheck pins.
export function handoffPreviews(now = () => performance.now()) {
  const entries = new Map<string, Entry>()
  let used = 0

  function release(key: string) {
    const entry = entries.get(key)
    if (!entry) return
    entries.delete(key)
    clearTimeout(entry.timer)
    used -= entry.data.length
    entry.data.fill(0)
  }

  function issue(actor: Owner, request: HandoffPreviewRequest, result: Result): string {
    if (!actor.sessionId || !actor.id || !actor.spaceId || !Check(handoffPreviewRequest, request) ||
        typeof result?.seal !== 'function') throw stale()
    const { snapshotId, generatedAt, attachmentToken } = result.seal()
    const token = handoffBuildRequest.properties.preview
    if (result.snapshotId !== snapshotId || result.generatedAt !== generatedAt || !Check(id, snapshotId) ||
        !Check(token, result.preview?.token) || !Check(token, attachmentToken)) throw stale()
    // Omitted originals mean none. In contrast, omitted excludeRefs and []
    // have different disclosure rules, so preserve the entire selection.
    const reviewed: Reviewed = {
      selection: request.selection, selected: request.selected ?? [], preview: result.preview.token,
      seal: { snapshotId, generatedAt, attachmentToken },
    }
    const data = Buffer.from(JSON.stringify(reviewed))
    if (data.length > budget) throw stale()

    const time = now()
    const owned: string[] = []
    for (const [key, entry] of entries) {
      if (entry.expires <= time) release(key)
      else if (entry.account === actor.id) owned.push(key)
    }
    if (owned.length >= 4) release(owned[0]!)
    while (entries.size >= 64 || used + data.length > budget) release(entries.keys().next().value!)

    const key = randomUUID()
    entries.set(key, {
      account: actor.id, space: actor.spaceId, session: actor.sessionId, data,
      expires: time + lifetime, timer: setTimeout(() => release(key), lifetime).unref(),
    })
    used += data.length
    return key
  }

  // Non-consuming: a failed transaction (including missing-file consent)
  // can retry. Only the route releases the operation after commit.
  function recall(actor: Owner, key: string, request: HandoffBuildRequest): HandoffSeal {
    const entry = entries.get(key)
    if (!entry) throw stale()
    if (entry.expires <= now()) {
      release(key)
      throw stale()
    }
    if (entry.account !== actor.id || entry.space !== actor.spaceId || entry.session !== actor.sessionId ||
        !Check(handoffBuildRequest, request)) throw stale()
    const reviewed: Reviewed = JSON.parse(entry.data.toString())
    if (request.preview !== reviewed.preview || !isDeepStrictEqual(request.selection, reviewed.selection) ||
        !isDeepStrictEqual(request.selected, reviewed.selected)) throw stale()
    return reviewed.seal
  }

  return { issue, recall, release }
}
