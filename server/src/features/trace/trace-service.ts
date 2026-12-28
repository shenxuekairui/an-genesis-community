import type { TraceRef, TraceSnapshot } from '../../../../contracts/trace.ts'
import {
  projectReverseTrace,
  resolveTraceLimits,
  validateTraceRefInput,
} from './reverse-trace.ts'
import {
  TraceFeatureError,
  type ReverseTraceProjection,
  type TraceErrorCode,
  type TraceService,
  type TraceServiceOptions,
} from './types.ts'

const TRUSTED_PORT_ERROR_STATUS: Readonly<Record<TraceErrorCode, number>> = {
  INVALID_INPUT: 400,
  SESSION_EXPIRED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  INVALID_GRAPH: 422,
  TEMPORARY_FAILURE: 503,
}

function isTrustedTraceErrorCode(value: unknown): value is TraceErrorCode {
  return typeof value === 'string' && Object.hasOwn(TRUSTED_PORT_ERROR_STATUS, value)
}

function mapPortError(err: unknown): TraceFeatureError {
  try {
    if (err instanceof TraceFeatureError) {
      if (isTrustedTraceErrorCode(err.code)) {
        return new TraceFeatureError(TRUSTED_PORT_ERROR_STATUS[err.code], err.code)
      }
      return new TraceFeatureError(503, 'TEMPORARY_FAILURE')
    }

    if (typeof err === 'object' && err !== null) {
      const obj = err as { status?: unknown; code?: unknown; message?: unknown }
      const rawStatus =
        typeof obj.status === 'number' && Number.isSafeInteger(obj.status)
          ? obj.status
          : undefined
      const hasExplicitCode = obj.code !== undefined
      const rawCode: TraceErrorCode | undefined = hasExplicitCode
        ? isTrustedTraceErrorCode(obj.code)
          ? obj.code
          : undefined
        : isTrustedTraceErrorCode(obj.message)
          ? obj.message
          : undefined

      if (rawStatus === 401 || rawCode === 'SESSION_EXPIRED') {
        return new TraceFeatureError(401, 'SESSION_EXPIRED')
      }
      if (rawStatus === 403 || rawCode === 'FORBIDDEN') {
        return new TraceFeatureError(403, 'FORBIDDEN')
      }
      if (rawStatus === 404 || rawCode === 'NOT_FOUND') {
        return new TraceFeatureError(404, 'NOT_FOUND')
      }
      if (rawCode !== undefined) {
        const expectedStatus = TRUSTED_PORT_ERROR_STATUS[rawCode]
        if (rawStatus === undefined || rawStatus === expectedStatus) {
          return new TraceFeatureError(expectedStatus, rawCode)
        }
      }
    }
  } catch {
    // Throwing getters fall closed to 503 TEMPORARY_FAILURE.
  }

  return new TraceFeatureError(503, 'TEMPORARY_FAILURE')
}

export function createTraceService(options: TraceServiceOptions): TraceService {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new TraceFeatureError(400, 'INVALID_INPUT')
  }
  const { port } = options
  if (typeof port !== 'object' || port === null || typeof port.read !== 'function') {
    throw new TraceFeatureError(400, 'INVALID_INPUT')
  }

  const limits = resolveTraceLimits({
    ...(options.maxPaths !== undefined ? { maxPaths: options.maxPaths } : {}),
    ...(options.maxDepth !== undefined ? { maxDepth: options.maxDepth } : {}),
  })

  async function queryReverseTrace(
    root: TraceRef,
    signal?: AbortSignal,
  ): Promise<ReverseTraceProjection> {
    const cleanRoot = validateTraceRefInput(root)
    signal?.throwIfAborted()

    let snapshot: TraceSnapshot | null
    try {
      snapshot = await port.read(structuredClone(cleanRoot), signal)
    } catch (err) {
      if (signal?.aborted) {
        signal.throwIfAborted()
      }
      throw mapPortError(err)
    }

    signal?.throwIfAborted()

    if (snapshot === null) {
      throw new TraceFeatureError(404, 'NOT_FOUND')
    }

    return projectReverseTrace(snapshot, cleanRoot, limits)
  }

  return {
    queryReverseTrace,
  }
}
