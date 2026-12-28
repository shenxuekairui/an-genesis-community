import { Check, Equal } from '@sinclair/typebox/value'
import { isReportSnapshot } from '../../../contracts/report.ts'
import { editPreferences, id, preferences, type EditPreferences, type Preferences } from '../../../contracts/identity.ts'
import {
  backupReady, restoreValidated, restoreCompleted, type RestoreValidated, type BackupReady,
} from '../../../contracts/recovery.ts'
import { maxBackupBytes } from '../../../contracts/restore-upload.ts'
import { session, type Session } from '../../../contracts/core.ts'
import { createRecord, recordCommand, type CreateRecord, type RecordCommand } from '../../../contracts/records.ts'
import type { CatalogWorkspacePort } from '../features/catalog/index.ts'
import { catalogWrites } from './catalog-requests.ts'
import { catalogReads } from './catalog-reads.ts'
import { catalogSources } from './catalog-sources.ts'
import { modelRequests } from './model-requests.ts'
import { markdownRequests } from './markdown-requests.ts'
import { handoffClient } from './handoff-client.ts'
import { reportHistoryClient } from './report-history-client.ts'
import { readReportPdf } from './report-pdf.ts'
import type { ReportReceipt } from '../../../contracts/report-history.ts'
import { sha256Blob } from '../features/intake-files/sha256.ts'
import { trashClient } from './trash-client.ts'
import { recordPicker } from './record-picker-port.ts'
import { sourceBrowser } from './source-browser.ts'
import { sourceLocations } from './source-location-client.ts'
import { runClient } from './run-client.ts'
import { sampleClient } from './sample-client.ts'
import { planClient } from './plan-client.ts'
import { starterClient } from './starter-client.ts'
import { reverseTraceRequests, traceRequests } from './trace-requests.ts'
import { batchImpactClient, batchPreviewClient, batchSubmitClient, batchUndoClient } from './batch-preview-client.ts'
import { sourceRequests } from './source-requests.ts'
import { SessionRequestError, responseError, transportError } from './request-error.ts'
export { SessionRequestError } from './request-error.ts'

type Options = {
  method?: 'GET' | 'POST' | 'PATCH'
  body?: unknown
  operationId?: string
  signal?: AbortSignal
}

// One client per Web application. Never persist the CSRF token or expose it to a view.
export function createSessionClient(fetcher: typeof fetch = fetch) {
  let token: string | undefined
  let identity: Session | undefined
  let generation = 0
  let expired: number | undefined
  let switching = false
  let locked = false

  let expiry = new AbortController()
  let originalLifetime = new AbortController()
  function advance() {
    generation++
    expiry = new AbortController()
    const previous = originalLifetime
    originalLifetime = new AbortController()
    previous.abort()
  }

  function lock(revoked?: number) {
    expired = revoked
    token = undefined
    identity = undefined
    locked = true
    // Aborting an original read can synchronously start another login.
    advance()
  }

  async function send<T>(
    path: string, options: Options, transition?: 'login' | 'current' | 'logout' | 'claim',
    transfer?: { status: 200 | 201 | 202, bytes?: Blob, markdownBytes?: number, originalBytes?: number, pdf?: ReportReceipt,
      restore?: { file: File, sha256: string }, reportOperation?: (value: string | null) => void,
      handoffOperation?: (value: string | null) => void, handoffName?: string },
  ): Promise<T> {
    if (switching) {
      if (transition === 'logout') lock()
      throw new SessionRequestError('SESSION_BUSY', 0, false, undefined, 0, false)
    }
    const method = transfer?.bytes ? 'PUT' : options.method ?? 'GET'
    const route = path.split('?', 1)[0]
    const reset = method === 'POST' && route === '/password/reset'
    const change = method === 'POST' && route === '/password/change'
    const passwordWrite = change || reset
    if (passwordWrite && options.signal?.aborted) throw transportError(options.signal.reason, false, options.signal)
    const csrf = token
    const acceptsAnonymous = transition === 'login' || transition === 'claim' || reset
    // After an interrupted refresh the old token can still pin a recheck
    // or revoke that cookie. It cannot authorize other work without identity.
    const authorized = csrf && (identity || transition === 'logout')
    if (transition === 'current' ? locked : !authorized && !acceptsAnonymous) {
      if (transition === 'logout') lock()
      throw new SessionRequestError('SESSION_LOCKED', 0, false, undefined, 0, false)
    }
    if (transition) {
      switching = true
      identity = undefined
      if (transition === 'current') advance()
      else lock()
    }
    let started = generation
    let dispatched = false
    try {
      const headers = new Headers({ Accept: transfer?.handoffName ? 'application/zip' : transfer?.pdf ? 'application/pdf' :
        transfer?.originalBytes !== undefined ? 'application/octet-stream' : transfer?.markdownBytes ? 'text/markdown' : 'application/json' })
      if (csrf && transition !== 'login' && transition !== 'claim' && !reset) headers.set('X-CSRF-Token', csrf)
      if (options.operationId !== undefined) headers.set('Idempotency-Key', options.operationId)
      const init: RequestInit = {
        method, headers, credentials: 'same-origin', mode: 'same-origin', redirect: 'error',
        cache: 'no-store', referrerPolicy: 'no-referrer',
      }
      const originalSignal = transfer?.originalBytes === undefined && !transfer?.pdf ? undefined :
        AbortSignal.any([originalLifetime.signal, ...(options.signal ? [options.signal] : [])])
      if (originalSignal) init.signal = originalSignal
      else if (options.signal) init.signal = options.signal
      if (transfer?.restore) {
        headers.set('Content-Type', 'application/octet-stream')
        headers.set('X-Backup-SHA256', transfer.restore.sha256)
        init.body = transfer.restore.file
      } else if (transfer?.bytes) {
        headers.set('Content-Type', 'application/octet-stream')
        init.body = transfer.bytes
      } else if (options.body !== undefined) {
        headers.set('Content-Type', 'application/json')
        init.body = JSON.stringify(options.body)
      }
      let response: Response | undefined
      let data: unknown
      try {
        init.signal?.throwIfAborted()
        dispatched = true
        response = await fetcher('/api/v1' + path, init)
        if (started === generation && (
          (response.status === 401 && !reset) || (passwordWrite && response.ok)
        )) {
          // Revoke before a slow or aborted body read. A subsequent login
          // still invalidates this response, including its error details.
          const notice = expiry
          const revoked = response.status === 401 ? started : undefined
          // Pin this response to its own lock before running any listeners.
          started++
          lock(revoked)
          if (response.status === 401) {
            // Invalidate the host before reading a slow body. A cancelled
            // view must not keep the offline grant alive after revocation.
            notice.abort()
          }
        }
        // During cold authorization there is no connected host yet. Return
        // immediately so a stalled body cannot delay local revocation.
        if (transition === 'current' && response.status === 401) {
          void response.body?.cancel().catch(() => {})
          throw new SessionRequestError('SESSION_EXPIRED', 401)
        }
        // A binary endpoint never needs an error document. Revoke and discard
        // even a stalled, malformed or unbounded body before the view can wait.
        if (originalSignal && (started !== generation || originalSignal.aborted || !response.ok)) {
          void response.body?.cancel().catch(() => {})
          if (started !== generation) throw new SessionRequestError('STALE_SESSION')
          if (!response.ok) throw responseError(response, undefined)
          originalSignal.throwIfAborted()
        }
        if (started === generation && response.status !== 204) {
          if (transfer?.pdf && response.ok) {
            data = await readReportPdf(response, transfer.pdf, originalSignal!)
          } else if (transfer?.originalBytes !== undefined && response.ok) {
            const expected = transfer.originalBytes
            const type = transfer.handoffName ? 'application/zip' : 'application/octet-stream'
            const length = response.headers.get('Content-Length')
            if (response.status !== 200 || !response.body ||
                response.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== type ||
                (transfer.handoffName && (length === null || response.headers.get('Content-Disposition') !==
                  'attachment; filename="' + transfer.handoffName + '"')) ||
                !/^attachment(?:;|$)/i.test(response.headers.get('Content-Disposition') ?? '') ||
                response.headers.has('Content-Range') || (length !== null && length !== String(expected))) {
              void response.body?.cancel().catch(() => {})
              throw new SessionRequestError('INVALID_RESPONSE')
            }
            // Never let an untrusted length or an unbounded response allocate
            // more than the authenticated manifest and the current file limit.
            const reader = response.body.getReader()
            const stop = () => { void reader.cancel().catch(() => {}) }
            originalSignal!.addEventListener('abort', stop, { once: true })
            const parts: Blob[] = []
            let bytes = 0
            try {
              for (;;) {
                const entry = await reader.read()
                options.signal?.throwIfAborted()
                if (started !== generation) throw new SessionRequestError('STALE_SESSION')
                if (entry.done) break
                bytes += entry.value.byteLength
                if (bytes > expected) throw new SessionRequestError('INVALID_RESPONSE')
                parts.push(new Blob([entry.value]))
              }
            } catch (error) {
              stop()
              throw error
            } finally {
              originalSignal!.removeEventListener('abort', stop)
              reader.releaseLock()
            }
            if (bytes !== expected) throw new SessionRequestError('INVALID_RESPONSE')
            data = new Blob(parts, { type })
          } else if (transfer?.markdownBytes && response.ok) {
            const type = response.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase()
            const length = response.headers.get('Content-Length')
            if (type !== 'text/markdown' || !/^attachment(?:;|$)/i.test(response.headers.get('Content-Disposition') ?? '') ||
                length !== null && Number(length) !== transfer.markdownBytes) {
              throw new SessionRequestError('INVALID_RESPONSE')
            }
            data = await response.arrayBuffer()
          } else data = await response.json()
        }
      } catch (error) {
        if (started !== generation) throw new SessionRequestError('STALE_SESSION')
        // The server may already have revoked every session even when
        // the password write response did not reach this client.
        if (passwordWrite && !response) lock()
        if (response && !response.ok) throw responseError(response, undefined)
        if (options.signal?.aborted) throw error
        if (error instanceof SessionRequestError) throw error
        if (error instanceof SyntaxError) {
          if (transition === 'current') lock()
          throw new SessionRequestError('INVALID_RESPONSE')
        }
        throw transportError(error, dispatched, options.signal)
      }
      if (started !== generation) throw new SessionRequestError('STALE_SESSION')
      options.signal?.throwIfAborted()
      if (!response.ok) throw responseError(response, data, route)
      if (transfer && response.status !== transfer.status) throw new SessionRequestError('INVALID_RESPONSE')
      transfer?.reportOperation?.(response.headers.get('X-Report-Operation'))
      transfer?.handoffOperation?.(response.headers.get('X-Handoff-Operation'))
      if (transition && transition !== 'logout') {
        const next = response.headers.get('X-CSRF-Token')
        if (!next || !Check(session, data)) {
          lock()
          throw new SessionRequestError('INVALID_RESPONSE')
        }
        identity = { ...data }
        token = next
        locked = false
      }
      return data as T
    } catch (failure) {
      throw transportError(failure, dispatched, options.signal)
    } finally {
      // Even lock() must not allow a second Set-Cookie writer to race the first.
      if (transition) switching = false
    }
  }

  async function request<T>(path: string, options: Options = {}): Promise<T> {
    const method = options.method ?? 'GET'
    if (typeof path !== 'string' || !/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*(?:\?[^#\s\\]*)?$/.test(path) ||
      !['GET', 'POST', 'PATCH'].includes(method) || (method === 'GET' && options.body !== undefined)) {
      throw new SessionRequestError('INVALID_INPUT')
    }
    const route = path.split('?', 1)[0]
    if (route === '/device-sessions' || route === '/sessions/logout' || route === '/session' ||
      (route === '/sessions' && method !== 'GET')) throw new SessionRequestError('INVALID_INPUT')
    return send<T>(path, options, route === '/invitations/claim' && method === 'POST' ? 'claim' : undefined)
  }

  function bindOwner(account: Session) {
    const owner = identity
    const bound = generation
    if (!owner || !Check(session, account) || owner.userId !== account.userId || owner.spaceId !== account.spaceId) {
      throw new SessionRequestError('STALE_SESSION')
    }
    function guard() {
      if (bound !== generation || owner !== identity || locked || switching) throw new SessionRequestError('STALE_SESSION')
    }
    guard()
    return { guard, owner }
  }

  function bindTrash(account: Session) {
    const { guard } = bindOwner(account)
    const bound = generation
    return trashClient(bindRecordPicker(account).port, bindSourceBrowser(account),
      (path, options, status) => send(path, options, undefined, { status }),
      () => {
        if (expired === bound) throw new SessionRequestError('SESSION_EXPIRED', 401)
        guard()
      }, code => new SessionRequestError(code))
  }

  function bindRestore(account: Session) {
    const { guard } = bindOwner(account)
    const issued = new WeakMap<RestoreValidated, string | null>()
    function check(key: string, signal: AbortSignal) {
      guard()
      signal.throwIfAborted()
      if (!Check(id, key)) throw new SessionRequestError('INVALID_INPUT')
    }
    return {
      async validate(file: File, operationId: string, signal: AbortSignal) {
        check(operationId, signal)
        if (!Number.isSafeInteger(file.size) || file.size < 1) throw new SessionRequestError('INVALID_INPUT')
        if (file.size > maxBackupBytes) throw new SessionRequestError('FILE_TOO_LARGE')
        const { sha256, bytesRead } = await sha256Blob(file, { signal })
        check(operationId, signal)
        if (file.size !== bytesRead) throw new SessionRequestError('BACKUP_INVALID')
        const value = await send<unknown>('/restores/validate', { method: 'POST', operationId, signal },
          undefined, { status: 201, restore: { file, sha256 } })
        check(operationId, signal)
        if (!Check(restoreValidated, value) || value.packageBytes !== bytesRead ||
            value.externalCount !== value.counts.external || value.warnings.length !== Number(value.externalCount > 0) ||
            !Number.isFinite(Date.parse(value.expiresAt)) || new Date(value.expiresAt).toISOString() !== value.expiresAt) {
          throw new SessionRequestError('INVALID_RESPONSE')
        }
        Object.freeze(value.counts)
        Object.freeze(value.warnings)
        Object.freeze(value.errors)
        const ticket = Object.freeze(value)
        issued.set(ticket, null)
        return ticket
      },
      async confirm(ticket: RestoreValidated, operationId: string, signal: AbortSignal) {
        check(operationId, signal)
        const prior = issued.get(ticket)
        if (prior === undefined || (prior !== null && operationId !== prior)) throw new SessionRequestError('INVALID_INPUT')
        if (prior === null && Date.parse(ticket.expiresAt) <= Date.now()) throw new SessionRequestError('NOT_FOUND', 404)
        issued.set(ticket, operationId)
        const result = await send<unknown>('/restores', { method: 'POST', operationId, signal,
          body: { validationId: ticket.validationId, confirmEmpty: true } }, undefined, { status: 201 })
        check(operationId, signal)
        if (!Check(restoreCompleted, result) || !Equal(result.counts, ticket.counts) ||
            result.verifiedFiles !== ticket.counts.files || result.externalToCheck !== ticket.externalCount ||
            result.remapped !== ticket.counts.objects + ticket.counts.files) throw new SessionRequestError('INVALID_RESPONSE')
        return result
      },
    }
  }

  function bindBackup(account: Session) {
    const { guard } = bindOwner(account)
    const issued = new WeakSet<BackupReady>()
    function active(signal: AbortSignal) {
      guard()
      signal.throwIfAborted()
    }
    return {
      async create(operationId: string, signal: AbortSignal): Promise<BackupReady> {
        active(signal)
        if (!Check(id, operationId)) throw new SessionRequestError('INVALID_INPUT')
        const job = await send<unknown>('/backups', { method: 'POST', body: {}, operationId, signal },
          undefined, { status: 201 })
        active(signal)
        if (!Check(backupReady, job) || job.bytes > maxBackupBytes ||
            !Number.isFinite(Date.parse(job.expiresAt)) || new Date(job.expiresAt).toISOString() !== job.expiresAt) {
          throw new SessionRequestError('INVALID_RESPONSE')
        }
        const pin = Object.freeze({ ...job })
        issued.add(pin)
        return pin
      },
      async download(job: BackupReady, signal: AbortSignal) {
        active(signal)
        if (!issued.has(job)) throw new SessionRequestError('INVALID_INPUT')
        const blob = await send<Blob>('/backups/' + job.jobId + '/download', { signal }, undefined,
          { status: 200, originalBytes: job.bytes }).catch(error => {
          // A 401 has already revoked the generation. Preserve that
          // authoritative failure instead of translating it to STALE_SESSION.
          if (error instanceof SessionRequestError && error.status === 401) throw error
          active(signal)
          // Binary transports drop error bodies. Map only the known K7 statuses.
          if (error instanceof SessionRequestError && error.status === 404) {
            throw new SessionRequestError('NOT_FOUND', 404)
          }
          if (error instanceof SessionRequestError && error.status === 409) {
            throw new SessionRequestError('BACKUP_INVALID', 409)
          }
          throw error
        })
        active(signal)
        const hash = await sha256Blob(blob, { signal })
        active(signal)
        if (hash.bytesRead !== job.bytes || hash.sha256 !== job.sha256) throw new SessionRequestError('INVALID_RESPONSE')
        const link = document.createElement('a')
        const url = URL.createObjectURL(blob)
        try {
          link.download = 'an-genesis-' + job.jobId + '.elnbackup'
          link.href = url
          link.click()
        } finally {
          setTimeout(() => URL.revokeObjectURL(url), 1000)
        }
      },
    }
  }

  function bindOriginal(account: Session) {
    const { guard, owner } = bindOwner(account)
    return async (fileId: string, bytes: number, sha256: string, signal: AbortSignal) => {
      guard()
      signal.throwIfAborted()
      if (!Check(id, fileId) || !Number.isSafeInteger(bytes) || bytes < 0 ||
          bytes > Math.min(owner.maxFileBytes, 100 * 1024 * 1024) ||
          typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) {
        throw new SessionRequestError('INVALID_INPUT')
      }
      const blob = await send<Blob>('/files/' + fileId + '/content', { signal }, undefined,
        { status: 200, originalBytes: bytes })
      guard()
      try {
        const result = await sha256Blob(blob, { signal })
        if (result.bytesRead !== bytes || result.sha256 !== sha256) throw new SessionRequestError('INVALID_RESPONSE')
        return blob
      } finally {
        guard()
        signal.throwIfAborted()
      }
    }
  }

  function bindRecordPicker(account: Session, onExpired?: () => void) {
    const { guard } = bindOwner(account)
    const bound = generation
    return recordPicker(
      async (path, signal) => {
        // Even when the dialog has closed, a 401 invalidates this login.
        try { return await send(path, { signal }, undefined, { status: 200 }) }
        finally { if (expired === bound) onExpired?.() }
      },
      () => {
        if (expired === bound) throw new SessionRequestError('SESSION_EXPIRED', 401)
        guard()
      }, code => new SessionRequestError(code),
    )
  }

  function bindSourceBrowser(account: Session) {
    const guard = sessionGuard(account)
    const browser = sourceBrowser((path, options) => send(path, options, undefined, { status: 200 }),
      guard, code => new SessionRequestError(code))
    return sourceLocations(browser, (path, options) => send(path, options, undefined, { status: 201 }), guard)
  }

  function sessionGuard(account: Session) {
    const { guard } = bindOwner(account)
    const bound = generation
    return () => {
      if (expired === bound) throw new SessionRequestError('SESSION_EXPIRED', 401)
      guard()
    }
  }

  function bindBatchPreview(account: Session, lifetime: AbortSignal) {
    const guard = sessionGuard(account)
    // Capture the authenticated generation here, never from a later render.
    // Ordinary account switches also revoke the view, even without a 401.
    const { userId, spaceId } = identity!
    const owner = Object.freeze({ userId, spaceId, generation })
    const signal = AbortSignal.any([originalLifetime.signal, lifetime])
    const transport = batchPreviewClient((path, options, status) => send(path, options, undefined, { status }),
      guard, signal, code => new SessionRequestError(code))
    const commit = batchSubmitClient((path, options, status) => send(path, options, undefined, { status }), guard, signal)
    const inspect = batchImpactClient((path, options, status) => send(path, options, undefined, { status }), guard, signal)
    const undo = batchUndoClient((path, options, status) => send(path, options, undefined, { status }), guard, signal)
    return Object.freeze({ ...transport, commit, inspect, undo, owner, signal })
  }

  async function readTrace(path: string, options: { method: 'GET', signal: AbortSignal }, status: 200) {
    try {
      return await send(path, options, undefined, { status })
    } catch (cause) {
      // The workspace treats either marker alone as definitive absence.
      // A proxy error page or a contradictory body must not hide a failure.
      if (cause instanceof SessionRequestError && (cause.status === 404) !== (cause.code === 'NOT_FOUND')) {
        throw new SessionRequestError('INVALID_RESPONSE', cause.status === 404 ? 0 : cause.status)
      }
      throw cause
    }
  }

  function bindTrace(account: Session, lifetime: AbortSignal) {
    return traceRequests(readTrace, sessionGuard(account), lifetime, code => new SessionRequestError(code))
  }

  function bindReverseTrace(account: Session, lifetime: AbortSignal) {
    return reverseTraceRequests(readTrace, sessionGuard(account), AbortSignal.any([originalLifetime.signal, lifetime]),
      code => new SessionRequestError(code))
  }

  function bindSamples(account: Session, lifetime: AbortSignal) {
    return sampleClient((path, options, status) => send(path, options, undefined, { status }),
      sessionGuard(account), AbortSignal.any([originalLifetime.signal, lifetime]), code => new SessionRequestError(code))
  }

  function bindRuns(account: Session, lifetime: AbortSignal) {
    return runClient((path, options, status) => send(path, options, undefined, { status }),
      sessionGuard(account), AbortSignal.any([originalLifetime.signal, lifetime]), code => new SessionRequestError(code))
  }

  function bindPlans(account: Session, lifetime: AbortSignal) {
    return planClient((path, options, status) => send(path, options, undefined, { status }),
      sessionGuard(account), AbortSignal.any([originalLifetime.signal, lifetime]), code => new SessionRequestError(code))
  }

  function bindTemplates(account: Session, lifetime: AbortSignal) {
    return starterClient((path, options, status) => send(path, options, undefined, { status }),
      sessionGuard(account), lifetime, code => new SessionRequestError(code))
  }

  function bindCatalog(account: Session, lifetime: AbortSignal): CatalogWorkspacePort {
    const { guard } = bindOwner(account)
    function active() {
      guard()
      lifetime.throwIfAborted()
    }
    async function transport(path: string, options: {
      method: 'GET' | 'POST' | 'PATCH', body?: unknown, signal?: AbortSignal | undefined, operationId?: string,
    }, status: number) {
      active()
      if (status !== 200 && status !== 201) throw new SessionRequestError('INVALID_INPUT')
      const signal = options.signal ? AbortSignal.any([lifetime, options.signal]) : lifetime
      signal.throwIfAborted()
      try {
        return await send(path, { ...options, signal }, undefined, { status })
      } finally {
        active()
        signal.throwIfAborted()
      }
    }
    return {
      ...catalogReads(transport, active),
      ...catalogWrites(transport, active),
      ...catalogSources(bindSourceBrowser(account), bindOriginal(account), lifetime, active),
    }
  }

  function bindMarkdown(account: Session) {
    const { guard } = bindOwner(account)
    return markdownRequests(
      (path, options, transfer) => send(path, options, undefined, transfer),
      guard, code => new SessionRequestError(code),
    )
  }

  function bindSources(account: Session): ReturnType<typeof sourceRequests> & {
    assertActive(): void
    readSource?: ReturnType<typeof sourceBrowser>['read']
    records?: {
      createNote?(command: CreateRecord, key: string, signal: AbortSignal): Promise<unknown>
      link(command: RecordCommand, key: string, signal: AbortSignal): Promise<unknown>
      history(recordId: string, signal: AbortSignal): Promise<unknown>
    }
  } {
    const { guard, owner } = bindOwner(account)
    const bound = generation
    const requests = sourceRequests(
      (path, options, transfer) => send(path, options, undefined, transfer),
      guard, owner.maxFileBytes, code => new SessionRequestError(code),
    )
    return {
      ...requests,
      readSource: bindSourceBrowser(account).read,
      records: {
        async createNote(command, key, signal) {
          guard()
          signal.throwIfAborted()
          if (!Check(id, key) || !Check(createRecord, command) || command.kind !== 'note' ||
              !command.sourceRefs?.length || typeof command.body !== 'string' ||
              Object.keys(command).some(k => !['kind', 'body', 'sourceRefs'].includes(k))) {
            throw new SessionRequestError('INVALID_INPUT')
          }
          return send('/records', { method: 'POST', operationId: key, body: command, signal },
            undefined, { status: 201 })
        },
        async link(command, key, signal) {
          guard()
          signal.throwIfAborted()
          if (!Check(id, key) || !Check(recordCommand, command) || command.action !== 'reference' ||
              !command.sourceRefs?.length || command.parts || command.reason !== undefined) {
            throw new SessionRequestError('INVALID_INPUT')
          }
          return send('/record-commands', { method: 'POST', operationId: key, body: command, signal },
            undefined, { status: 200 })
        },
        async history(recordId, signal) {
          guard()
          signal.throwIfAborted()
          if (!Check(id, recordId)) throw new SessionRequestError('INVALID_INPUT')
          return send('/records/' + recordId + '/revisions', { signal }, undefined, { status: 200 })
        },
      },
      assertActive() {
        // A queued attempt needs to distinguish its own expiry from a
        // replaced login without forwarding the previous response body.
        if (expired === bound) throw new SessionRequestError('SESSION_EXPIRED', 401)
        guard()
      },
    }
  }

  // The same login may mount several preference views. All of them share
  // one high-water mark, discarded with the identity on refresh or logout.
  const latest = new WeakMap<Session, Preferences>()

  function bindReportPreview(account: Session, onExpired?: () => void) {
    const { guard } = bindOwner(account)
    const bound = generation
    return async (input: readonly string[], signal: AbortSignal) => {
      guard()
      signal.throwIfAborted()
      if (!Array.isArray(input) || !input.length || input.length > 100 || !input.every(item => Check(id, item))) {
        throw new SessionRequestError('INVALID_INPUT')
      }
      const recordIds = [...new Set(input)]
      try {
        const result = await send<unknown>('/reports/preview', {
          method: 'POST', body: { recordIds }, signal,
        }, undefined, { status: 200 })
        guard()
        signal.throwIfAborted()
        if (!isReportSnapshot(result) || result.citations.filter(item => item.code.startsWith('R-')).length !== recordIds.length ||
            recordIds.some((_, index) => result.citations[index]?.code !== 'R-' + (index + 1))) {
          throw new SessionRequestError('INVALID_RESPONSE')
        }
        return result
      } finally {
        if (expired === bound) onExpired?.()
      }
    }
  }

  function bindReportHistory(account: Session, onExpired?: () => void) {
    const { guard } = bindOwner(account)
    const bound = generation
    let notified = false
    return reportHistoryClient(async (path, options, transfer) => {
      guard()
      try {
        return await send<unknown>(path, options, undefined, transfer)
      } finally {
        if (expired === bound && !notified) {
          notified = true
          onExpired?.()
        }
      }
    }, guard)
  }

  function bindHandoffs(account: Session) {
    const { guard } = bindOwner(account)
    return handoffClient(async (path, options, transfer) => {
      guard()
      return send<unknown>(path, options, undefined, transfer)
    }, guard)
  }

  function bindModels(account: Session) {
    const { guard } = bindOwner(account)
    return modelRequests(async (path, options, status) => {
      guard()
      options.signal.throwIfAborted()
      const result = await send<unknown>(path, options, undefined, { status })
      guard()
      options.signal.throwIfAborted()
      return result
    })
  }

  function bindPreferences(account: Session) {
    const { guard, owner } = bindOwner(account)

    function observe(next: Preferences) {
      const seen = latest.get(owner)
      if (seen && next.version < seen.version) throw new SessionRequestError('STALE_RESPONSE')
      if (seen && next.version === seen.version && !Equal(next, seen)) throw new SessionRequestError('INVALID_RESPONSE')
      latest.set(owner, structuredClone(next))
    }

    async function load(options: Options, patch?: EditPreferences) {
      guard()
      options.signal?.throwIfAborted()
      let result: unknown
      try {
        result = await send('/preferences', options, undefined, { status: 200 })
      } catch (error) {
        if (!(error instanceof SessionRequestError)) throw error
        // A 401 has already invalidated the binding. Never forward arbitrary
        // failure details or a conflict that belongs to a different space.
        if (error.status !== 401) guard()
        options.signal?.throwIfAborted()
        if (error.code !== 'VERSION_CONFLICT') {
          throw new SessionRequestError(error.code, error.status, error.retryable, undefined, error.retryAfterMs, error.written)
        }
        const details = error.details as Record<string, unknown> | null
        if (error.status !== 409 || !patch || details?.targetId !== owner.spaceId ||
            details.baseVersion !== patch.baseVersion || !validPreferences(details.current) ||
            details.currentVersion !== details.current.version || details.currentVersion <= patch.baseVersion) {
          throw new SessionRequestError('INVALID_RESPONSE')
        }
        const { baseVersion, currentVersion, current } = details
        observe(current)
        throw new SessionRequestError('VERSION_CONFLICT', 409, false, { baseVersion, currentVersion, current })
      }
      guard()
      options.signal?.throwIfAborted()
      if (!validPreferences(result) || (patch && !matchesPatch(result, patch, latest.get(owner)))) {
        throw new SessionRequestError('INVALID_RESPONSE')
      }
      observe(result)
      return result
    }

    return {
      read: (signal?: AbortSignal) => load(signal ? { signal } : {}),
      async save(input: EditPreferences, operationId: string, signal?: AbortSignal) {
        guard()
        if (!Check(id, operationId) || !Check(editPreferences, input) ||
            !Number.isSafeInteger(input.baseVersion + 1) || Object.values(input).some(field => field === undefined)) {
          throw new SessionRequestError('INVALID_INPUT')
        }
        const patch = structuredClone(input)
        return load({ method: 'PATCH', operationId, body: patch, ...(signal ? { signal } : {}) }, patch)
      },
    }
  }

  return {
    bindCatalog, bindSamples, bindPlans, bindRuns, bindTemplates, bindTrace, bindReverseTrace, bindBatchPreview,
    bindSources, bindOriginal, bindSourceBrowser,
    bindRecordPicker, bindPreferences, bindModels, bindReportPreview, bindReportHistory, bindHandoffs,
    bindMarkdown, bindBackup, bindRestore, bindTrash,
    expirySignal(account: Session) {
      bindOwner(account)
      return expiry.signal
    },
    login: (login: string, password: string) =>
      send<Session>('/sessions', { method: 'POST', body: { login, password } }, 'login'),
    current: () => send<Session>('/session', {}, 'current'),
    logout: () => send<void>('/sessions/logout', { method: 'POST' }, 'logout'),
    lock() {
      // The host also locks in response to expiry. Preserve this generation's
      // expiry reason for bound consumers until the next session transition.
      if (!locked || expired === undefined || switching) lock()
    },
    request,
  }
}

function validPreferences(value: unknown): value is Preferences {
  return Check(preferences, value) && Number.isSafeInteger(value.version)
}

function matchesPatch(value: Preferences, patch: EditPreferences, prior?: Preferences) {
  const { baseVersion, ...changes } = patch
  if (value.version !== baseVersion + 1) return false
  if (prior?.version === baseVersion) return Equal(value, { ...prior, ...changes, version: value.version })
  return Object.entries(changes).every(([key, field]) => Equal(field, value[key as keyof Preferences]))
}
