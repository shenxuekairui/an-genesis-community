import { createRoot } from 'react-dom/client'
import { StrictMode } from 'react'
import type { Session, SaveState } from '../../../contracts/core.ts'
import type { DraftPort } from '../../../contracts/drafts.ts'
import { CaptureDraftWorkspace, normalizeDraftError, type CaptureDraftWorkspaceProps } from '../features/capture/index.ts'
import { createFileItem, type CaptureDraftState } from '../views/capture/index.ts'
import { splitCaptureTime } from '../views/capture/capture-time.ts'
import { rememberPath } from '../views/capture/directory-entry.ts'
import type { openOutbox } from '../local/outbox.ts'
import type { Transport } from '../local/outbox-send.ts'
import { sameLocalOwner, type Owner } from '../local/tab-fence.ts'
import { reconnect } from './reconnect.ts'
import { isDraft } from './draft-validation.ts'
import { openWebDraftWriter } from './web-draft-writer.ts'

type Writer = Awaited<ReturnType<typeof openWebDraftWriter>>
type Store = Awaited<ReturnType<typeof openOutbox>>
type Subscription = Parameters<DraftPort['subscribe']>[0]

function restore(initial: NonNullable<Writer['initial']>, session: Session): CaptureDraftState {
  const { input, blobs } = initial
  if (!isDraft(input)) throw new Error('INVALID_DRAFT')
  const files = input.files.map(slot => {
    const blob = blobs.get(slot.localFileId)
    if (!blob) throw new Error('MISSING_ORIGINAL')
    const file = new File([blob], slot.name, { type: slot.mediaType, lastModified: 0 })
    if (slot.relativePath !== undefined) rememberPath(file, slot.relativePath)
    // Re-evaluate current limits. A previous save cannot consent to a new upload.
    const item = createFileItem(file, 'file', session, () => slot.localFileId)
    if (item.name !== slot.name || item.mediaType !== slot.mediaType) throw new Error('UNSUPPORTED_DRAFT')
    if (slot.capturedAt !== undefined) item.captureTime = splitCaptureTime(slot.capturedAt)
    return item
  })
  const locations = input.external.map(({ title, locator, device, details }) => {
    // A11 cannot round-trip the richer K2 metadata. Never silently strip it.
    if (title !== undefined || (details && (!details.note?.trim() ||
        Object.keys(details).some(k => k !== 'note')))) throw new Error('UNSUPPORTED_DRAFT')
    return { kind: 'external' as const, id: crypto.randomUUID(), locator, device, note: details?.note }
  })
  return { text: input.text, items: [...files, ...locations] }
}

// One editor lifetime per open. Only the displayed revision grants a non-zero
// baseline. A11 may generate a fresh ID when explicitly starting another draft.
export async function openWebCapture(
  db: Store, actor: Owner, account: Session, draftId: string, lifetime: AbortSignal,
  client?: Transport['client'], autoRetry = false,
) {
  if (!sameLocalOwner(actor, actor)) throw new Error('STALE_SESSION')
  const owner = Object.freeze({ ...actor })
  const session = Object.freeze({ ...account })
  // Pin the network generation before any asynchronous storage work. A
  // second login to the same account must not rebind a previous editor.
  const binding = client?.bindSources(session)
  let writer = await openWebDraftWriter(db, owner, session, draftId, lifetime)
  const initial = writer.initial
  const initialDraft = initial ? restore(initial, session) : undefined
  // Reopening creates a fresh edit scope. No consent from another tab or a
  // different size policy may authorize sending an over-threshold original.
  let needsConfirmation = initialDraft?.items.some(item =>
    item.kind === 'file' && item.uploadDecision !== 'managed')
  let version = initial?.version ?? 0
  let current = draftId
  let busy = false
  let lastFailure: string | undefined
  const listeners = new Set<Subscription>()
  let transfer: { controller: AbortController, done: Promise<void> } | undefined

  async function active() {
    lifetime.throwIfAborted()
    if (!sameLocalOwner(owner, await db.active())) throw new Error('STALE_SESSION')
    lifetime.throwIfAborted()
    binding?.assertActive()
  }
  await active()
  lifetime.throwIfAborted()
  lifetime.addEventListener('abort', () => listeners.clear(), { once: true })

  function publish(state: SaveState) {
    for (const listener of listeners) {
      if (lifetime.aborted) break
      try { listener({ draftId: current, version, state: { ...state } }) }
      catch { /* An observer cannot change the transfer outcome. */ }
    }
  }

  async function send(controller: AbortController, transport: Transport['client']) {
    const signal = AbortSignal.any([lifetime, controller.signal])
    lastFailure = undefined
    try {
      await active()
      signal.throwIfAborted()
      publish({ state: 'syncing' })
      const id = current
      const revision = version
      const attempt = async () => {
        await active()
        signal.throwIfAborted()
        return db.sendSources(owner, id, revision, { account: session, client: transport, signal })
      }
      const result = autoRetry
        ? await reconnect(attempt, signal, () => db.retryDeadline(owner, id, revision))
        : await attempt()
      await active()
      signal.throwIfAborted()
      if ('confirmed' in result && result.confirmed === true) publish({ state: 'synced' })
      else publish({ state: 'failed', code: 'REFERENCE_REQUIRED', localCopy: true })
    } catch (error) {
      if (lifetime.aborted) return
      const failure = normalizeDraftError(error)
      const cancelled = controller.signal.aborted && !failure.sessionFatal
      // Only the persisted K2 receipts can prove which originals are still
      // pending. A request failure alone cannot tell whether text arrived.
      const row = cancelled || (autoRetry && !failure.sessionFatal)
        ? await db.load(owner, current, version, lifetime).catch(() => null) : null
      try {
        await active()
      } catch (cause) {
        const code = normalizeDraftError(cause).code === 'SESSION_EXPIRED' ? 'SESSION_EXPIRED' : 'STALE_SESSION'
        publish({ state: 'failed', code, localCopy: true })
        return
      }
      if (!cancelled && error instanceof Error && error.message === 'POLICY_CHANGED') lastFailure = error.message
      if (cancelled) publish(row?.state ?? { state: 'failed', code: 'LOCAL_READ_FAILED', localCopy: true })
      else if (row?.state.state === 'partial') {
        lastFailure ??= failure.code
        publish(row.state)
      } else publish({ state: 'failed', code: failure.code, localCopy: true })
    } finally {
      transfer = undefined
    }
  }

  const prepared = new WeakMap<AbortSignal, Writer | 'preparing' | 'spent'>()
  function fresh(target: string) {
    return openWebDraftWriter(db, owner, session, target, lifetime, 'new')
  }
  const onPrepareDraftFiles: NonNullable<CaptureDraftWorkspaceProps['onPrepareDraftFiles']> =
    async (target, files, signal) => {
      signal.throwIfAborted()
      if (prepared.has(signal)) {
        prepared.set(signal, 'spent')
        throw new Error('INVALID_SLOT_SET')
      }
      prepared.set(signal, 'preparing')
      const slots = files.map(slot => ({ ...slot }))
      const next = target === current ? writer : await fresh(target)
      if (prepared.get(signal) !== 'preparing') throw new Error('INVALID_SLOT_SET')
      next.prepare(target, slots, signal)
      prepared.set(signal, next)
    }

  // Pinning a note or target set cannot be undone. Check the exact same
  // revision, consent and limits before selecting, committing and retrying.
  function assertCanSend(id: string, revision: number) {
    lifetime.throwIfAborted()
    if (id !== current || revision !== version || !version) throw new Error('DRAFT_BASELINE_MISMATCH')
    if (busy || transfer) throw new Error('DRAFT_BUSY')
    if (needsConfirmation) {
      const overLimit = initial?.input.files.some(file => file.bytes > session.maxFileBytes)
      throw new Error(overLimit ? 'FILE_TOO_LARGE' : 'INVALID_INPUT')
    }
    if (!binding) throw new Error('NETWORK_INTERRUPTED')
    binding.assertActive()
    return binding
  }

  const draftPort: DraftPort = {
    async save(input, signal) {
      lifetime.throwIfAborted()
      signal?.throwIfAborted()
      const staged = signal && prepared.get(signal)
      if (signal) prepared.set(signal, 'spent')
      if (typeof staged === 'string') throw new Error('INVALID_SLOT_SET')
      if (busy || (transfer && !autoRetry)) throw new Error('DRAFT_BUSY')
      binding?.assertActive()
      if (!isDraft(input)) throw new Error('INVALID_DRAFT')
      const copy = structuredClone(input)
      const target = copy.draftId
      busy = true
      try {
        if (copy.files.length && !staged) throw new Error('INVALID_SLOT_SET')
        // A foreground reconnect can wait indefinitely for the network.
        // It must not strand the next edit when the user saves offline.
        if (transfer) {
          const prior = transfer
          prior.controller.abort()
          await prior.done
          signal?.throwIfAborted()
          await active()
        }
        if (target !== current && copy.expectedVersion !== 0) throw new Error('DRAFT_BASELINE_MISMATCH')
        const next = staged ?? (target === current ? writer : await fresh(target))
        const receipt = await next.save(copy, signal)
        if (receipt.state.state === 'local') {
          needsConfirmation = false
          writer = next
          current = target
          version = receipt.version
        }
        return receipt
      } finally { busy = false }
    },
    async retry(id, revision) {
      const transport = assertCanSend(id, revision)
      const controller = new AbortController()
      // Return once registered. A11 can now cancel via the syncing state.
      transfer = { controller, done: send(controller, { bindSources: () => transport }) }
    },
    async cancel(id, revision) {
      lifetime.throwIfAborted()
      if (id !== current || revision !== version || !transfer) throw new Error('STALE_TRANSFER')
      const pending = transfer
      pending.controller.abort()
      await pending.done
    },
    subscribe(listener) {
      lifetime.throwIfAborted()
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  const props = {
    session, initialDraftId: draftId, draftPort, onPrepareDraftFiles,
    initialDraft,
    initialSnapshot: initial ? { draftId, version, state: initial.state } : undefined,
  } satisfies CaptureDraftWorkspaceProps

  // Only the pending port calls this, after a verified transfer and durable
  // commit. Never advance a different editor, version or session.
  function onTransferConfirmed(id: string, revision: number) {
    if (lifetime.aborted || busy || transfer || id !== current || version !== revision) return
    publish({ state: 'synced' })
  }
  return { ...props, assertCanSend, onTransferConfirmed, transferFailure: () => lastFailure }
}

export async function mountWebCapture(container: Element, ...args: Parameters<typeof openWebCapture>) {
  const props = await openWebCapture(...args)
  const lifetime = args[4]
  lifetime.throwIfAborted()
  const root = createRoot(container)
  lifetime.addEventListener('abort', () => root.unmount(), { once: true })
  root.render(<StrictMode><CaptureDraftWorkspace {...props} /></StrictMode>)
}
