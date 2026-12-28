import { Check } from '@sinclair/typebox/value'
import type { DraftInput, DraftPort } from '../../../contracts/drafts.ts'
import { id } from '../../../contracts/identity.ts'
import type { openDeviceDrafts } from './device-drafts.ts'
import { isDraft } from './draft-validation.ts'

// One editor owns one loaded revision in one device session. Only an actual
// DeviceDrafts receipt can advance it. A cancelled write may still be on disk.
export function mobileTextPort(
  store: Awaited<ReturnType<typeof openDeviceDrafts>>,
  draftId: string,
  initialVersion: number,
  signal: AbortSignal,
  onExpired: () => void,
  resolve?: (input: DraftInput, request: AbortSignal) => DraftInput,
): DraftPort {
  if (!Check(id, draftId) || !Number.isSafeInteger(initialVersion) || initialVersion < 0) {
    throw new Error('INVALID_DRAFT')
  }
  let version = initialVersion
  let busy = false
  let expired = false
  const listeners = new Set<Parameters<DraftPort['subscribe']>[0]>()
  signal.addEventListener('abort', () => listeners.clear(), { once: true })

  function guard(request?: AbortSignal) {
    if (expired) throw new Error('STALE_SESSION')
    if (signal.aborted || request?.aborted) throw new DOMException('CANCELLED', 'AbortError')
  }

  async function unavailable() {
    guard()
    throw new Error('PORT_UNAVAILABLE')
  }

  return {
    async save(input, request) {
      guard(request)
      if (busy) throw new Error('DRAFT_BUSY')
      if (!isDraft(input) || (input.files.length && !resolve) || input.external.length) throw new Error('INVALID_INPUT')
      if (input.draftId !== draftId || input.expectedVersion !== version) {
        throw new Error('DRAFT_BASELINE_MISMATCH')
      }
      busy = true
      try {
        const prepared = resolve ? resolve(input, request ?? new AbortController().signal) : input
        const receipt = await store.save(prepared, request)
        guard(request)
        version = receipt.version
        for (const listener of [...listeners]) {
          if (signal.aborted || request?.aborted) break
          if (!listeners.has(listener)) continue
          try { listener({ ...receipt, state: { ...receipt.state } }) }
          catch { /* A view cannot invalidate a committed save. */ }
        }
        guard(request)
        return receipt
      } catch (error) {
        if (error instanceof Error && (error.message === 'STALE_SESSION' || error.message === 'SESSION_EXPIRED')) {
          expired = true
          listeners.clear()
          // A closed editor may no longer lock a replacement login.
          if (!signal.aborted) onExpired()
        }
        throw error
      } finally { busy = false }
    },
    retry: unavailable,
    cancel: unavailable,
    subscribe(listener) {
      guard()
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}
