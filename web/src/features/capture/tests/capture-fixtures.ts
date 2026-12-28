import { cleanup } from '@testing-library/react'
import { afterEach, vi } from 'vitest'
import type { Session } from '../../../../../contracts/core.ts'
import type { DraftInput, DraftPort, DraftSnapshot } from '../../../../../contracts/drafts.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

// jsdom omits Blob.prototype.arrayBuffer(), which real browsers and Node support natively.
if (typeof Blob !== 'undefined' && typeof Blob.prototype.arrayBuffer !== 'function') {
  Object.defineProperty(Blob.prototype, 'arrayBuffer', {
    configurable: true,
    writable: true,
    value: function arrayBuffer(this: Blob): Promise<ArrayBuffer> {
      return new Promise<ArrayBuffer>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => {
          if (reader.result instanceof ArrayBuffer) {
            resolve(reader.result)
          } else {
            reject(new Error('Expected ArrayBuffer from FileReader'))
          }
        }
        reader.onerror = () => {
          reject(reader.error ?? new Error('Failed to read Blob'))
        }
        reader.readAsArrayBuffer(this)
      })
    },
  })
}

export const SESSION_A: Session = {
  userId: '11111111-1111-4111-8111-111111111111',
  spaceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  canInvite: true,
  aiEnabled: false,
  promptBytes: 25 * 1024 * 1024,
  maxFileBytes: 100 * 1024 * 1024,
}

export const SESSION_B: Session = {
  userId: '22222222-2222-4222-8222-222222222222',
  spaceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  canInvite: false,
  aiEnabled: false,
  promptBytes: 25 * 1024 * 1024,
  maxFileBytes: 100 * 1024 * 1024,
}

export function makeFile(
  name: string,
  content: string | Uint8Array<ArrayBuffer>,
  type = 'application/octet-stream',
): File {
  return new File([content], name, { type })
}

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
}

export function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

type ControlledPort = {
  port: DraftPort
  saveSpy: ReturnType<typeof vi.fn<(input: DraftInput, signal?: AbortSignal) => Promise<DraftSnapshot>>>
  retrySpy: ReturnType<typeof vi.fn<(draftId: string, version: number) => Promise<void>>>
  cancelSpy: ReturnType<typeof vi.fn<(draftId: string, version: number) => Promise<void>>>
  subscribeSpy: ReturnType<typeof vi.fn<(listener: (snapshot: DraftSnapshot) => void) => () => void>>
  unsubscribeSpy: ReturnType<typeof vi.fn<() => void>>
  emit: (snapshot: DraftSnapshot) => void
  emitRaw: (snapshot: unknown) => void
  emitToAllHistorical: (snapshot: DraftSnapshot) => void
  listenerCount: () => number
}

export function createControlledPort(
  saveImpl?: (input: DraftInput, signal?: AbortSignal) => Promise<DraftSnapshot>,
): ControlledPort {
  const activeListeners = new Set<(snapshot: DraftSnapshot) => void>()
  const historicalListeners = new Set<(snapshot: DraftSnapshot) => void>()

  const saveSpy = vi.fn<(input: DraftInput, signal?: AbortSignal) => Promise<DraftSnapshot>>(
    saveImpl ??
      (async (input) => ({
        draftId: input.draftId,
        version: input.expectedVersion + 1,
        state: { state: 'local' },
      })),
  )
  const retrySpy = vi.fn<(draftId: string, version: number) => Promise<void>>(async () => {})
  const cancelSpy = vi.fn<(draftId: string, version: number) => Promise<void>>(async () => {})
  const unsubscribeSpy = vi.fn<() => void>()
  const subscribeSpy = vi.fn<(listener: (snapshot: DraftSnapshot) => void) => () => void>(
    (listener) => {
      activeListeners.add(listener)
      historicalListeners.add(listener)
      return () => {
        activeListeners.delete(listener)
        unsubscribeSpy()
      }
    },
  )

  return {
    port: {
      save: saveSpy,
      retry: retrySpy,
      cancel: cancelSpy,
      subscribe: subscribeSpy,
    },
    saveSpy,
    retrySpy,
    cancelSpy,
    subscribeSpy,
    unsubscribeSpy,
    emit: (snapshot) => {
      for (const listener of Array.from(activeListeners)) {
        listener(snapshot)
      }
    },
    emitRaw: (snapshot) => {
      for (const listener of Array.from(activeListeners)) {
        listener(snapshot as DraftSnapshot)
      }
    },
    emitToAllHistorical: (snapshot) => {
      for (const listener of Array.from(historicalListeners)) {
        listener(snapshot)
      }
    },
    listenerCount: () => activeListeners.size,
  }
}
