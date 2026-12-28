import { vi } from 'vitest'
import type { SaveState } from '../../../../contracts/core.ts'
import type { DraftInput, DraftPort, DraftSnapshot } from '../../../../contracts/drafts.ts'

type DeferredSave = {
  input: DraftInput
  signal: AbortSignal | undefined
  resolve: (snapshot: DraftSnapshot) => void
  reject: (error: unknown) => void
}

export function createMockDraftPort(options?: { deferSaves?: boolean }) {
  const saveInputs: DraftInput[] = []
  const retryCalls: Array<{ draftId: string; version: number }> = []
  const cancelCalls: Array<{ draftId: string; version: number }> = []
  const pendingSaves: DeferredSave[] = []
  const listeners = new Set<(snapshot: DraftSnapshot) => void>()

  const port: DraftPort = {
    save: vi.fn((input: DraftInput, signal?: AbortSignal) => {
      saveInputs.push(structuredClone(input))
      if (options?.deferSaves) {
        return new Promise<DraftSnapshot>((resolve, reject) => {
          pendingSaves.push({ input, signal, resolve, reject })
        })
      }
      return Promise.resolve({
        draftId: input.draftId,
        version: input.expectedVersion + 1,
        state: { state: 'local' } as SaveState,
      })
    }),
    retry: vi.fn(async (draftId: string, version: number) => {
      retryCalls.push({ draftId, version })
    }),
    cancel: vi.fn(async (draftId: string, version: number) => {
      cancelCalls.push({ draftId, version })
    }),
    subscribe: vi.fn((listener: (snapshot: DraftSnapshot) => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }),
  }

  return {
    port,
    saveInputs,
    retryCalls,
    cancelCalls,
    pendingSaves,
    emit(snapshot: DraftSnapshot) {
      for (const fn of Array.from(listeners)) {
        fn(snapshot)
      }
    },
  }
}
