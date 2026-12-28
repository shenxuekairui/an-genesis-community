import { Check } from '@sinclair/typebox/value'
import { isTraceSnapshot, traceRef, traceSnapshot, type TracePort } from '../../../contracts/trace.ts'
import type { ReverseTraceProjection, TraceWorkspacePort } from '../features/trace/index.ts'
import { matches } from './draft-validation.ts'

type Transport = (path: string, request: { method: 'GET', signal: AbortSignal }, status: 200) => Promise<unknown>

// Check data descriptors before cloning. A caller can change the original
// reference while the request is in flight. Only use the private copy below.
function copy(schema: typeof traceRef | typeof traceSnapshot, value: unknown): unknown {
  try {
    if (matches(schema, value) && !Object.getOwnPropertySymbols(value).length) return structuredClone(value)
  } catch {
    // Non-cloneable input (including proxies) cannot be a transport value.
  }
  return undefined
}

export function traceRequests(
  transport: Transport, guard: () => void, lifetime: AbortSignal, error: (code: string) => Error,
): TracePort {
  function active(signal: AbortSignal) {
    guard()
    signal.throwIfAborted()
  }

  return {
    async read(input, signal) {
      const combined = signal ? AbortSignal.any([lifetime, signal]) : lifetime
      active(combined)
      const root = copy(traceRef, input)
      if (!Check(traceRef, root)) throw error('INVALID_INPUT')
      const path = '/trace/' + root.kind + '/' + root.id + '?version=' + root.version
      active(combined)
      let result: unknown
      try {
        result = await transport(path, { method: 'GET', signal: combined }, 200)
      } catch (cause) {
        // Only the bound route's explicit absence hides denial as well.
        if (cause && typeof cause === 'object' && 'status' in cause && cause.status === 404 &&
            'code' in cause && cause.code === 'NOT_FOUND') return null
        throw cause
      } finally {
        active(combined)
      }

      const graph = copy(traceSnapshot, result)
      if (!isTraceSnapshot(graph, root)) throw error('INVALID_GRAPH')
      active(combined)
      return graph
    },
  }
}

// Only the trace controller consumes this wire result. It validates each path,
// endpoint, and projected sample against the requested root before rendering.
export function reverseTraceRequests(
  transport: Transport, guard: () => void, lifetime: AbortSignal, error: (code: string) => Error,
): TraceWorkspacePort {
  return {
    async loadTrace(input, signal) {
      const combined = signal ? AbortSignal.any([lifetime, signal]) : lifetime
      guard()
      combined.throwIfAborted()
      const root = copy(traceRef, input)
      if (!Check(traceRef, root)) throw error('INVALID_INPUT')
      const path = '/reverse-trace/' + root.kind + '/' + root.id + '?version=' + root.version
      try {
        const value = await transport(path, { method: 'GET', signal: combined }, 200)
        if (!value || typeof value !== 'object' || !('root' in value) || !Check(traceRef, value.root) ||
            value.root.kind !== root.kind || value.root.id !== root.id || value.root.version !== root.version) {
          throw error('INVALID_GRAPH')
        }
        return value as ReverseTraceProjection
      } finally {
        guard()
        combined.throwIfAborted()
      }
    },
  }
}
