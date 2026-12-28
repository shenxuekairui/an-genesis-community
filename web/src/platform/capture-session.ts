import type { SaveState } from '../../../contracts/core.ts'
import type { DraftPort, DraftSnapshot } from '../../../contracts/drafts.ts'
import type { CaptureWorkspaceStateSnapshot } from '../features/capture/index.ts'

type Revision = { draftId: string, version: number }
type Sender = {
  lifetime: AbortController
  props: { draftPort: DraftPort, transferFailure: () => string | undefined }
}
export type WritingOffer = Revision & { phase: 'current' }
export type TransferNotice = WritingOffer |
  (Revision & { phase: 'background' | 'stopping' }) |
  (Revision & { phase: 'finished', message: string })
type Job = {
  editor: Sender
  offer: WritingOffer
  unsubscribe: () => void
  phase: 'starting' | 'current' | 'background' | 'stopping'
}

function outcome(state: SaveState, failure: string | undefined, stopping: boolean) {
  if (state.state === 'synced') return '已核验记录和全部来源，可在来源库查看。'
  if (state.state === 'failed' && state.code === 'REFERENCE_REQUIRED') {
    return '来源已收到，尚未关联。请从“本机草稿”打开这个版本，新建手记或关联已有记录。'
  }
  if (failure === 'POLICY_CHANGED') return '上传限制已变化。本机草稿仍在，请保存当前编辑并重新加载页面后核对。'
  if (stopping) return '已停止本次同步。本机副本已保留，请到“待续传”核对。'
  if (failure === 'QUOTA_EXCEEDED' || (state.state === 'failed' && state.code === 'QUOTA_EXCEEDED')) {
    return '服务器空间不足。本机副本已保留，空间恢复后请到“待续传”核对。'
  }
  if (state.state === 'failed' && state.code === 'VERSION_CONFLICT') return '记录版本已变化。原目标已保留，请核对最新记录。'
  if (state.state === 'partial') return '正文已收到，附件待传 ' + state.pendingCount + ' 项。请到“待续传”核对。'
  return '同步尚未确认。本机副本已保留，请到“待续传”核对。'
}

// Retain just the explicitly started sender when the user chooses a fresh editor.
// No delivery to the new editor, even if both drafts have the same version.
export function captureSession(signal: AbortSignal, notify: (status?: TransferNotice) => void,
  refresh: () => void, lock: () => void) {
  let job: Job | undefined
  let completed: { offer: WritingOffer, result: TransferNotice } | undefined

  function release(current: Job) {
    current.unsubscribe()
    job = undefined
  }

  async function start(editor: Sender, draftId: string, version: number) {
    signal.throwIfAborted()
    if (job) throw new Error('DRAFT_BUSY')
    completed = undefined
    const { draftPort, transferFailure } = editor.props
    const offer: WritingOffer = { phase: 'current', draftId, version }
    const current: Job = { editor, offer, phase: 'starting', unsubscribe: draftPort.subscribe(observe) }
    function observe(snapshot: DraftSnapshot) {
      if (signal.aborted || job !== current || snapshot.draftId !== draftId || snapshot.version !== version) return
      const { state } = snapshot
      if (state.state === 'syncing') {
        if (current.phase === 'starting') {
          current.phase = 'current'
          notify(offer)
        }
        return
      }
      release(current)
      const result: TransferNotice = { phase: 'finished', draftId, version,
        message: outcome(state, transferFailure(), current.phase === 'stopping') }
      if (current.phase === 'starting' || current.phase === 'current') {
        // A new editor may still be loading. Keep the exact terminal receipt
        // for that offer only; a retry of the same version gets a new offer.
        if (current.phase === 'current') completed = { offer, result }
        notify()
        return
      }
      editor.lifetime.abort()
      if (state.state === 'failed' && (state.code === 'SESSION_EXPIRED' || state.code === 'STALE_SESSION')) {
        lock()
        return
      }
      refresh()
      notify(result)
    }
    job = current
    try {
      await draftPort.retry(draftId, version)
    } catch (error) {
      if (job === current) {
        release(current)
        notify()
      }
      throw error
    }
  }

  function canChange(state: CaptureWorkspaceStateSnapshot | undefined, offer?: WritingOffer) {
    if (state && (state.dirtySinceCommit || (state.hasDraftContent && !state.loadedBaseVersion) ||
        state.operationPhase !== 'idle' || state.pendingNativeRequest)) return false
    if (offer) {
      return job?.phase === 'current' && job.offer === offer && state?.draftId === offer.draftId &&
        state.loadedBaseVersion === offer.version && state.committedVersion === offer.version &&
        state.saveState.state === 'syncing' && !state.sessionLocked
    }
    return job?.phase !== 'starting' && job?.phase !== 'current' && state?.saveState.state !== 'syncing'
  }

  function detach(offer: WritingOffer, state: CaptureWorkspaceStateSnapshot | undefined) {
    if (signal.aborted) return false
    if (!job) {
      if (completed?.offer !== offer || !canChange(state) || state?.draftId !== offer.draftId ||
          state.sessionLocked || state.loadedBaseVersion !== offer.version || state.committedVersion !== offer.version) return false
      notify(completed.result)
      completed = undefined
      return true
    }
    if (!canChange(state, offer)) return false
    job.phase = 'background'
    notify({ ...offer, phase: 'background' })
    return true
  }

  function cancel() {
    if (signal.aborted || job?.phase !== 'background') return
    const current = job
    const { draftId, version } = current.offer
    current.phase = 'stopping'
    notify({ phase: 'stopping', draftId, version })
    // Wait for the port's durable state. An interrupted response can still
    // mean the server accepted the upload.
    void current.editor.props.draftPort.cancel(draftId, version).catch(() => {
      if (signal.aborted || job !== current) return
      current.phase = 'background'
      notify({ phase: 'background', draftId, version })
    })
  }

  function retained(lifetime: AbortController) {
    return job?.editor.lifetime === lifetime && (job.phase === 'background' || job.phase === 'stopping')
  }

  // Register the same single sender for host-confirmed submissions and the
  // workspace's explicit retries. Only the host can pin a new destination.
  function guard(editor: Sender, blocked: () => void): DraftPort {
    const { lifetime, props: { draftPort: port } } = editor
    return { ...port, async retry(id, version) {
      signal.throwIfAborted()
      lifetime.signal.throwIfAborted()
      if (job) {
        blocked()
        throw new DOMException('Transfer in progress', 'AbortError')
      }
      return start(editor, id, version)
    } }
  }

  function close() {
    completed = undefined
    if (!job) return
    const { editor } = job
    release(job)
    editor.lifetime.abort()
  }
  return { canChange, detach, retained, guard, cancel, close,
    busy: () => !!job, owns: (id: string) => job?.offer.draftId === id }
}
