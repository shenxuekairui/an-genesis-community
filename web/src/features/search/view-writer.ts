import { useSyncExternalStore } from 'react'
import { validViewCommand, type StoredView, type ViewCommand } from '../../../../contracts/structured-views.ts'
import type { StructuredPort } from './port.ts'

type Attempt = { command: ViewCommand, operation: string, owner: symbol, label: string }
type State = {
  revision: number
  pending?: { label: string, busy: boolean }
  result?: { owner: symbol, receipt: StoredView }
  failure?: { owner: symbol, message: string, viewId?: string }
}

// This object belongs to one bound catalog transport. It outlives tab changes,
// offline rendering and even a re-created CatalogHost after trash operations.
// No state is serialized or shared with another login.
function createWriter(port: StructuredPort) {
  let state: State = { revision: 0 }
  let unresolved: Attempt | undefined
  const listeners = new Set<() => void>()
  function publish(next: State) {
    state = next
    for (const listener of listeners) listener()
  }
  async function dispatch(attempt: Attempt) {
    const { command, operation, label, owner } = attempt
    publish({ revision: state.revision, pending: { label, busy: true } })
    try {
      // The session transport also binds its own lifetime signal. Leaving a
      // panel must not silently discard the outcome or enable another write.
      const receipt = await port.save(structuredClone(command), operation, AbortSignal.timeout(30000))
      unresolved = undefined
      publish({ revision: state.revision + 1, result: { owner, receipt } })
    } catch (cause) {
      const { status, code, retryable } = (cause ?? {}) as Record<string, unknown>
      const conflict = retryable === false && ((status === 409 && code === 'STALE_PREVIEW') ||
        (status === 404 && code === 'NOT_FOUND'))
      if (conflict || (retryable === false && status === 400 && code === 'INVALID_INPUT')) {
        unresolved = undefined
        publish({ revision: state.revision + 1, failure: {
          owner, ...(conflict && command.action !== 'create' && { viewId: command.id }),
          message: conflict ? '视图或目录已变化，请重新打开后核对。' : '请修正视图名称和条件。',
        } })
      } else {
        publish({ revision: state.revision, pending: { label, busy: false } })
      }
    }
  }
  return {
    current: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    save(command: ViewCommand, owner: symbol, label: string) {
      if (unresolved) return
      if (!validViewCommand(command)) {
        publish({ revision: state.revision, failure: { owner, message: '请修正视图名称和条件。' } })
        return
      }
      unresolved = { owner, label, command: structuredClone(command), operation: crypto.randomUUID() }
      void dispatch(unresolved)
    },
    retry() {
      if (unresolved && !state.pending?.busy) void dispatch(unresolved)
    },
  }
}

const sessions = new WeakMap<StructuredPort, ReturnType<typeof createWriter>>()
const empty: State = { revision: 0 }
const idle = () => empty
const noop = () => () => {}

export function useViewWriter(port: StructuredPort | undefined) {
  let writer = port && sessions.get(port)
  if (port && !writer) {
    writer = createWriter(port)
    sessions.set(port, writer)
  }
  const state = useSyncExternalStore(writer?.subscribe ?? noop, writer?.current ?? idle, idle)
  return { state, writer }
}
