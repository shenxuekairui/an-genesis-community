// Standalone Node 24 real-stack dual-browser black-box runner for G09 (AC01–AC09).
// Run explicitly via: node tests/e2e/ag/g09/g09-live.ts [--json-out <path>] [--md-out <path>]
// Not a *.test.ts or *.spec.ts file so `npm test` and `npm run smoke` never boot PostgreSQL.
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import type { IncomingHttpHeaders } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { createServer } from 'node:net'
import { platform, release } from 'node:os'
import { dirname, join } from 'node:path'
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test'
import type { CreateSource, SaveState, Session, SourceReceipt } from '../../../../contracts/core.ts'
import type { Folder } from '../../../../contracts/catalog.ts'
import type { InvitationReceipt, Preferences } from '../../../../contracts/identity.ts'
import type { MarkdownPreview, MarkdownResult } from '../../../../contracts/markdown-export.ts'
import type { RecordDetail, RecordReceipt } from '../../../../contracts/records.ts'
import type { SourcePage } from '../../../../contracts/source-catalog.ts'
import type { CreateWorkflow, WorkflowReceipt } from '../../../../contracts/workflows.ts'
import { cluster } from '../../../../infra/local/cluster.ts'
import { bootstrap } from '../../../../infra/local/database.ts'
import { localTls } from '../../../../infra/local/tls.ts'
import { attachWeb } from '../../../../infra/local/web.ts'
import type {
  CatalogCalendarResponse,
  CatalogRecordListResponse,
  CatalogSearchResponse,
  MoveRecordBetweenFoldersResult,
} from '../../../../server/src/features/catalog/types.ts'
import { secureApi } from '../../../../server/src/platform/secure-api.ts'
import { sourceFixture } from '../../../core/source-fixture.ts'
import {
  buildA14BoundaryMatrix,
  createOutboundNetworkAuditor,
  createSaveStateTracker,
  evaluateFinalNetworkAudit,
  evaluateG09DualPathRuns,
  projectAc06ObservedItems,
  verifyDirectPairedProbeResponse,
  verifyOriginalVsThumbnailBytes,
  verifySearchPairedProbeResponse,
  verifyStrictNotFoundEnvelope,
  type JiaDirectExpectation,
  type YiCacheObservation,
} from '../../../scenarios/a/g09-live-adapter.ts'
import {
  G09_IN_SCOPE_ACS,
  assertReportSanitized,
  classifyFailureCategory,
  classifyPageError,
  createG09Report,
  formatG09ReportMarkdown,
  formatStructuredFailure,
  sanitizeDiagnosticText,
  type G09AcId,
  type G09AcResult,
  type G09FailureCategory,
  type G09IssueRecord,
  type G09NetworkObservationScope,
  type G09Report,
} from '../../../scenarios/a/g09-report.ts'
import {
  DEFAULT_G02_SEED,
  buildAc06TwoProjectsScript,
  buildOfflineExpectationManifest,
  buildShortestFirstPathScript,
  buildStageAEdgeCasesScript,
  sha256Hex,
  validatePngStructure,
  type ObservedCrossAccountProbe,
  type ObservedPathRun,
  type SyntheticMediaAsset,
} from '../../../scenarios/a/index.ts'

type CliOptions = {
  readonly jsonOut?: string | undefined
  readonly mdOut?: string | undefined
}

type RawHttpResponse = {
  readonly status: number
  readonly headers: IncomingHttpHeaders
  readonly bytes: Buffer
  readonly text: () => string
  readonly json: <T>() => T
}

type RequestOptions = {
  readonly idempotencyKey?: string | undefined
  readonly originOverride?: string | undefined
  readonly omitOrigin?: boolean | undefined
  readonly csrfOverride?: string | undefined
  readonly omitCsrf?: boolean | undefined
  readonly omitCookie?: boolean | undefined
  readonly bearer?: string | undefined
  readonly contentType?: string | undefined
}

type ErrorEnvelope = {
  readonly error?: {
    readonly code?: string | undefined
    readonly details?: Record<string, unknown> | undefined
  } | undefined
}

type RevisionHistoryResponse = {
  readonly items: readonly {
    readonly revisionId: string
    readonly version: number
    readonly action: string
    readonly snapshot: RecordDetail
  }[]
}

type ImpactSummaryResponse = {
  readonly targets: readonly { readonly id: string, readonly baseVersion: number }[]
  readonly references: readonly string[]
  readonly later: readonly string[]
  readonly preview: string
  readonly blocked: string | null
  readonly compensationRequired: boolean
}

type UndoResponse = ImpactSummaryResponse & {
  readonly items: readonly RecordReceipt[]
}

type RecordsListResponse = {
  readonly items: readonly RecordDetail[]
  readonly nextCursor: string | null
  readonly distinctRunCount: number
}

type FoldersListResponse = {
  readonly items: readonly Folder[]
}

type CommandItemsResponse = {
  readonly items: readonly RecordReceipt[]
}

type AcAccumulator = {
  readonly ac: G09AcId
  readonly attribution: G09AcResult['attribution']
  checksPassed: number
  checksFailed: number
  readonly details: string[]
  readonly issueIds: string[]
}

function parseCliArgs(argv: readonly string[]): CliOptions {
  let jsonOut: string | undefined
  let mdOut: string | undefined
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json-out') {
      const value = argv[i + 1]
      if (!value || value.startsWith('--')) {
        throw new Error('Missing path argument for --json-out')
      }
      jsonOut = value
      i += 1
    } else if (arg === '--md-out') {
      const value = argv[i + 1]
      if (!value || value.startsWith('--')) {
        throw new Error('Missing path argument for --md-out')
      }
      mdOut = value
      i += 1
    } else {
      throw new Error(`Unsupported argument: ${sanitizeDiagnosticText(String(arg))}`)
    }
  }
  return {
    ...(jsonOut !== undefined ? { jsonOut } : {}),
    ...(mdOut !== undefined ? { mdOut } : {}),
  }
}

async function allocateLoopbackEndpoint(): Promise<{ readonly port: number, readonly origin: string }> {
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const address = socket.address()
  socket.close()
  await once(socket, 'close')
  assert(address && typeof address !== 'string', 'Failed to bind ephemeral loopback port')
  return { port: address.port, origin: `https://localhost:${address.port}` }
}

function createHttpsClient(
  origin: string,
  cert: Buffer,
  recordAuditUrl: (url: string) => void,
) {
  let cookie = ''
  let csrf = ''

  function sendRaw(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    payload?: Uint8Array | string | object,
    options: RequestOptions = {},
  ): Promise<RawHttpResponse> {
    const fullUrl = `${origin}/api/v1${path}`
    recordAuditUrl(fullUrl)

    let bodyBuf: Buffer | undefined
    let contentType = options.contentType
    if (payload instanceof Uint8Array) {
      bodyBuf = Buffer.from(payload)
      contentType ??= 'application/octet-stream'
    } else if (typeof payload === 'string') {
      bodyBuf = Buffer.from(payload, 'utf8')
      contentType ??= 'application/json'
    } else if (payload !== undefined) {
      bodyBuf = Buffer.from(JSON.stringify(payload), 'utf8')
      contentType ??= 'application/json'
    }

    const headers: Record<string, string> = {}
    if (!options.omitOrigin) {
      headers['origin'] = options.originOverride ?? origin
    }
    if (!options.omitCookie && cookie.length > 0) {
      headers['cookie'] = cookie
    }
    if (!options.omitCsrf) {
      const token = options.csrfOverride ?? csrf
      if (token.length > 0 && method !== 'GET') {
        headers['x-csrf-token'] = token
      }
    }
    if (options.bearer !== undefined) {
      headers['authorization'] = `Bearer ${options.bearer}`
    }
    if (options.idempotencyKey !== undefined) {
      headers['idempotency-key'] = options.idempotencyKey
    }
    if (contentType !== undefined) {
      headers['content-type'] = contentType
    }
    if (bodyBuf !== undefined) {
      headers['content-length'] = String(bodyBuf.byteLength)
    }

    return new Promise<RawHttpResponse>((resolve, reject) => {
      const req = httpsRequest(
        fullUrl,
        {
          method,
          family: 4,
          agent: false,
          ca: cert,
          rejectUnauthorized: true,
          headers,
        },
        (res) => {
          const setCookies = res.headers['set-cookie']
          const firstCookie = Array.isArray(setCookies) ? setCookies[0] : undefined
          if (typeof firstCookie === 'string' && !options.omitCookie) {
            const pair = firstCookie.split(';')[0]
            if (pair && pair.length > 0) {
              cookie = pair
            }
          }
          const nextCsrf = res.headers['x-csrf-token']
          if (typeof nextCsrf === 'string' && nextCsrf.length > 0 && !options.omitCookie) {
            csrf = nextCsrf
          }

          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer | string) => {
            chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)
          })
          res.on('end', () => {
            const bytes = Buffer.concat(chunks)
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              bytes,
              text: () => bytes.toString('utf8'),
              json: <T>() => JSON.parse(bytes.toString('utf8')) as T,
            })
          })
          res.on('error', reject)
        },
      )
      req.on('error', reject)
      req.end(bodyBuf)
    })
  }

  return {
    sendRaw,
    hasSession: () => cookie.length > 0 && csrf.length > 0,
  }
}

type HttpsClient = ReturnType<typeof createHttpsClient>

async function expectJson<T>(
  client: HttpsClient,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  expectedStatus: number,
  payload?: Uint8Array | string | object,
  options?: RequestOptions,
): Promise<T> {
  const res = await client.sendRaw(method, path, payload, options)
  assert.equal(
    res.status,
    expectedStatus,
    `Expected HTTP ${expectedStatus} for ${method} ${path}, got ${res.status}`,
  )
  return res.json<T>()
}

async function installSaveStateObserver(page: Page): Promise<void> {
  await page.evaluate(() => {
    const win = window as unknown as {
      __g09SaveStates?: string[]
      __g09SaveObserver?: MutationObserver
    }
    win.__g09SaveObserver?.disconnect()
    const observed: string[] = []
    const recordCurrent = () => {
      const el = document.querySelector('[data-save-state]')
      const state = el?.getAttribute('data-save-state')
      if (state && observed[observed.length - 1] !== state) {
        observed.push(state)
      }
    }
    recordCurrent()
    const observer = new MutationObserver(() => recordCurrent())
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-save-state'],
    })
    win.__g09SaveStates = observed
    win.__g09SaveObserver = observer
  })
}

async function readObservedSaveStates(page: Page): Promise<readonly SaveState['state'][]> {
  return page.evaluate(() => {
    const win = window as unknown as {
      __g09SaveStates?: string[]
      __g09SaveObserver?: MutationObserver
    }
    const el = document.querySelector('[data-save-state]')
    const state = el?.getAttribute('data-save-state')
    if (state && win.__g09SaveStates && win.__g09SaveStates[win.__g09SaveStates.length - 1] !== state) {
      win.__g09SaveStates.push(state)
    }
    win.__g09SaveObserver?.disconnect()
    const allowed = new Set<string>(['unsaved', 'local', 'syncing', 'partial', 'synced', 'failed', 'conflict'])
    return (win.__g09SaveStates ?? []).filter((value): value is SaveState['state'] => allowed.has(value))
  })
}

function button(page: Page, name: string) {
  return page.getByRole('button', { name, exact: true })
}

function tab(page: Page, name: string) {
  return page.getByRole('tab', { name, exact: true })
}

function captureField(page: Page) {
  return page.getByLabel('文字说明或粘贴内容')
}

async function loginWeb(page: Page, account: { readonly login: string, readonly password: string }): Promise<void> {
  await page.getByLabel('账号', { exact: true }).fill(account.login)
  await page.getByLabel('密码', { exact: true }).fill(account.password)
  await button(page, '登录').click()
  await page.locator('[data-capture-action="camera"]').waitFor()
  await page.getByText('已准备离线页面', { exact: true }).waitFor()
}

type BrowserFetchResult = {
  readonly status: number
  readonly cacheControl: string | null
  readonly age: string | null
  readonly contentType: string | null
  readonly bytes: Buffer
  readonly cacheObservation: YiCacheObservation
}

type PageErrorStats = {
  total: number
  readonly byCategory: Record<string, number>
  readonly byContext: Record<string, number>
}

const LIVE_NETWORK_OBSERVATION_SCOPE: G09NetworkObservationScope = {
  observedChannels: [
    'playwright_page_http_requests',
    'playwright_page_websockets',
    'node_https_test_clients',
    'fastify_api_onRequest_hook',
  ],
  unobservedChannels: [
    'service_worker_background_fetches_outside_page_events',
    'browser_subprocesses_or_os_raw_sockets_outside_playwright_and_fastify',
    'webtransport_webrtc_non_http_ws_transports',
  ],
}

function attachContextListeners(
  context: BrowserContext,
  contextName: 'mobile' | 'desktop' | 'yi',
  recordUrl: (url: string) => void,
  recordWebSocketUrl: (url: string) => void,
  pageErrorStats: PageErrorStats,
): void {
  context.setDefaultTimeout(12_000)
  context.on('page', (page) => {
    page.on('request', (req) => {
      recordUrl(req.url())
    })
    page.on('websocket', (ws) => {
      recordWebSocketUrl(ws.url())
    })
    page.on('pageerror', (err) => {
      const category: G09FailureCategory = classifyPageError(err)
      pageErrorStats.total += 1
      pageErrorStats.byCategory[category] = (pageErrorStats.byCategory[category] ?? 0) + 1
      pageErrorStats.byContext[contextName] = (pageErrorStats.byContext[contextName] ?? 0) + 1
    })
  })
}

async function browserFetchResponse(
  page: Page,
  origin: string,
  method: 'GET' | 'POST',
  path: string,
  options: { readonly jsonBody?: object | undefined, readonly csrfToken?: string | undefined } = {},
): Promise<BrowserFetchResult> {
  const fullUrl = `${origin}/api/v1${path}`
  const pwRespPromise = page.waitForResponse(
    (res) => res.url() === fullUrl && res.request().method() === method,
  )
  const evalPromise = page.evaluate(
    async ({ url, reqMethod, body, csrf }) => {
      // Clear resource timing buffer so Chromium's 250-entry cap never drops this probe's entry.
      performance.clearResourceTimings()
      const headers: Record<string, string> = {}
      if (csrf) headers['x-csrf-token'] = csrf
      if (body !== undefined) headers['content-type'] = 'application/json'
      // Use browser default caching (never cache:'no-store') so accidental HTTP/SW cache reuse is exposed.
      const res = await fetch(url, {
        method: reqMethod,
        credentials: 'same-origin',
        cache: 'default',
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      const rawBytes = Array.from(new Uint8Array(await res.arrayBuffer()))
      let cacheStorageHit = false
      if (typeof caches !== 'undefined') {
        const cacheNames = await caches.keys()
        for (const name of cacheNames) {
          const cache = await caches.open(name)
          const match = await cache.match(url)
          if (match) {
            cacheStorageHit = true
            break
          }
        }
      }
      let transferSize: number | null = null
      const deadline = Date.now() + 250
      while (transferSize === null) {
        const entries = performance.getEntriesByType('resource') as PerformanceResourceTiming[]
        for (let i = entries.length - 1; i >= 0; i -= 1) {
          const entry = entries[i]
          if (entry && entry.name === url && typeof entry.transferSize === 'number') {
            transferSize = entry.transferSize
            break
          }
        }
        if (transferSize !== null || Date.now() >= deadline) break
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      return {
        status: res.status,
        cacheControl: res.headers.get('cache-control'),
        age: res.headers.get('age'),
        contentType: res.headers.get('content-type'),
        rawBytes,
        cacheStorageHit,
        transferSize,
      }
    },
    {
      url: fullUrl,
      reqMethod: method,
      body: options.jsonBody,
      csrf: options.csrfToken,
    },
  )

  const [pwResp, result] = await Promise.all([pwRespPromise, evalPromise])
  const fromServiceWorker = pwResp.fromServiceWorker()
  const cacheObservation: YiCacheObservation =
    result.transferSize === null
      ? { status: 'unobserved', reason: 'missing_resource_timing_entry' }
      : {
          status: 'observed',
          channel: 'browser_cache_storage_and_timing',
          cacheStorageHit: result.cacheStorageHit,
          fromServiceWorker,
          transferSize: result.transferSize,
          ageHeader: result.age,
        }

  return {
    status: result.status,
    cacheControl: result.cacheControl,
    age: result.age,
    contentType: result.contentType,
    bytes: Buffer.from(result.rawBytes),
    cacheObservation,
  }
}

async function createAndUploadManagedSource(
  client: HttpsClient,
  files: readonly {
    readonly localFileId: string
    readonly name: string
    readonly mediaType: string
    readonly content: Uint8Array
  }[],
  title?: string,
  createKey = randomUUID(),
): Promise<{ readonly receipt: SourceReceipt, readonly createStatus: number }> {
  const payload: CreateSource = {
    kind: 'managed',
    files: files.map((file) => ({
      localFileId: file.localFileId,
      name: file.name,
      mediaType: file.mediaType,
      bytes: file.content.byteLength,
      sha256: sha256Hex(file.content),
    })),
    ...(title !== undefined ? { title } : {}),
  }
  const created = await client.sendRaw('POST', '/sources', payload, { idempotencyKey: createKey })
  assert.equal(created.status, 201, `Expected 201 creating managed source, got ${created.status}`)
  const receipt = created.json<SourceReceipt>()
  let latestReceipt = receipt
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i]
    const slot = receipt.files[i]
    assert(file && slot, `Missing slot ${i} in managed source receipt`)
    const put = await client.sendRaw(
      'PUT',
      `/sources/${receipt.sourceId}/files/${slot.fileId}`,
      file.content,
      { idempotencyKey: randomUUID(), contentType: 'application/octet-stream' },
    )
    assert.equal(put.status, 200, `Expected 200 uploading slot ${i}, got ${put.status}`)
    latestReceipt = put.json<SourceReceipt>()
  }
  return { receipt: latestReceipt, createStatus: created.status }
}

function getRequiredAsset(assets: readonly SyntheticMediaAsset[], assetId: string): SyntheticMediaAsset {
  const found = assets.find((item) => item.assetId === assetId)
  assert(found, `Missing required synthetic media asset: ${assetId}`)
  return found
}

async function runG09Live(cli: CliOptions): Promise<number> {
  const seed = DEFAULT_G02_SEED
  const manifest = buildOfflineExpectationManifest(seed)
  const shortestScript = buildShortestFirstPathScript(seed)
  const ac06Script = buildAc06TwoProjectsScript(seed)
  const edgeScript = buildStageAEdgeCasesScript(seed)
  const a14Matrix = buildA14BoundaryMatrix(seed)

  const shortestPng = getRequiredAsset(shortestScript.mediaAssets, 'notebook-shortest-p1')
  const ac06Png = getRequiredAsset(ac06Script.mediaAssets, 'notebook-ac06-two-projects')
  const nonOcrPng = getRequiredAsset(edgeScript.mediaAssets, 'edge-non-ocr-scan')

  const { port, origin } = await allocateLoopbackEndpoint()
  const tls = localTls('test')
  const spkiDer = new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' })
  const spkiPin = createHash('sha256').update(spkiDer).digest('base64')

  const fixture = await sourceFixture()
  let api: ReturnType<typeof secureApi> | undefined
  let mobileBrowser: Browser | undefined
  let desktopBrowser: Browser | undefined

  try {
    const { pool, limits, storage, admin } = fixture

    // Generous storage & size limits for the main AC01–AC09 flow; AC04 scales and restores in try/finally.
    limits.promptBytes = 256 * 1024
    limits.maxFileBytes = 512 * 1024
    storage.maxFileBytes = 512 * 1024
    storage.quotaBytes = 4 * 1024 * 1024

    const auditor = createOutboundNetworkAuditor()
    const pageErrorStats: PageErrorStats = {
      total: 0,
      byCategory: {},
      byContext: {},
    }
    let apiPutUploadCount = 0
    let stepSeq = 0

    api = secureApi({ pool, limits, storage, origin }, tls)
    api.addHook('onRequest', async (req) => {
      auditor.recordUrl(new URL(req.url, origin).href)
      if (req.method === 'PUT' && req.url.startsWith('/api/v1/sources/')) {
        apiPutUploadCount += 1
      }
    })

    const acMap = new Map<G09AcId, AcAccumulator>([
      ['AC01', { ac: 'AC01', attribution: 'codex_blackbox_cross_review', checksPassed: 0, checksFailed: 0, details: [], issueIds: [] }],
      ['AC02', { ac: 'AC02', attribution: 'codex_blackbox_cross_review', checksPassed: 0, checksFailed: 0, details: [], issueIds: [] }],
      ['AC03', { ac: 'AC03', attribution: 'codex_blackbox_cross_review', checksPassed: 0, checksFailed: 0, details: [], issueIds: [] }],
      ['AC04', { ac: 'AC04', attribution: 'codex_blackbox_cross_review', checksPassed: 0, checksFailed: 0, details: [], issueIds: [] }],
      ['AC05', { ac: 'AC05', attribution: 'mixed', checksPassed: 0, checksFailed: 0, details: [], issueIds: [] }],
      ['AC06', { ac: 'AC06', attribution: 'mixed', checksPassed: 0, checksFailed: 0, details: [], issueIds: [] }],
      ['AC07', { ac: 'AC07', attribution: 'author_self_test', checksPassed: 0, checksFailed: 0, details: [], issueIds: [] }],
      ['AC08', { ac: 'AC08', attribution: 'author_self_test', checksPassed: 0, checksFailed: 0, details: [], issueIds: [] }],
      ['AC09', { ac: 'AC09', attribution: 'codex_blackbox_cross_review', checksPassed: 0, checksFailed: 0, details: [], issueIds: [] }],
    ])

    const issues: G09IssueRecord[] = []
    let issueSeq = 1

    function recordPass(ac: G09AcId, detail: string): void {
      const acc = acMap.get(ac)
      if (!acc) return
      acc.checksPassed += 1
      acc.details.push(sanitizeDiagnosticText(detail))
    }

    function recordFailure(
      ac: G09AcId,
      severity: G09IssueRecord['severity'],
      owner: G09IssueRecord['owner'],
      summary: string,
      expected: string,
      observed: string,
      steps: readonly string[],
    ): void {
      const acc = acMap.get(ac)
      const id = `G09-LIVE-${String(issueSeq).padStart(2, '0')}`
      issueSeq += 1
      if (acc) {
        acc.checksFailed += 1
        acc.issueIds.push(id)
        acc.details.push(sanitizeDiagnosticText(`FAIL [${id}]: ${summary}`))
      }
      issues.push({
        id,
        acRefs: [ac],
        severity,
        owner,
        summary: sanitizeDiagnosticText(summary),
        expected: sanitizeDiagnosticText(expected),
        observed: sanitizeDiagnosticText(observed),
        stepsToReproduce: steps.map((step) => sanitizeDiagnosticText(step)),
      })
    }

    async function runCheck(
      ac: G09AcId,
      label: string,
      fn: () => Promise<void>,
      meta: {
        readonly severity?: G09IssueRecord['severity']
        readonly owner?: G09IssueRecord['owner']
        readonly stepId?: string
      } = {},
    ): Promise<boolean> {
      stepSeq += 1
      const stepId = meta.stepId ?? `${ac.toLowerCase()}_step_${String(stepSeq).padStart(2, '0')}`
      try {
        await fn()
        recordPass(ac, label)
        return true
      } catch (error) {
        const structured = formatStructuredFailure({
          category: classifyFailureCategory(error),
          stepId,
          failureCount: 1,
        })
        recordFailure(
          ac,
          meta.severity ?? 'P0',
          meta.owner ?? 'Integration',
          `${ac} step=${structured.stepId} category=${structured.category} count=${structured.failureCount}`,
          `step=${structured.stepId} passes with 0 failures`,
          structured.observedCode,
          [`Run node tests/e2e/ag/g09/g09-live.ts`, `Inspect ${ac} step=${structured.stepId}`],
        )
        return false
      }
    }

    await attachWeb(api, randomUUID())
    await api.listen({ host: '127.0.0.1', port })

    const adminClient = createHttpsClient(origin, tls.cert, auditor.recordUrl)
    const jiaClient = createHttpsClient(origin, tls.cert, auditor.recordUrl)
    const yiClient = createHttpsClient(origin, tls.cert, auditor.recordUrl)

    const jiaCreds = {
      login: `jia-${randomUUID().slice(0, 8)}@eln.invalid`,
      password: randomBytes(18).toString('hex'),
    }
    const yiCreds = {
      login: `yi-${randomUUID().slice(0, 8)}@eln.invalid`,
      password: randomBytes(18).toString('hex'),
    }
    const disposableCreds = {
      login: `disp-${randomUUID().slice(0, 8)}@eln.invalid`,
      password: randomBytes(18).toString('hex'),
    }

    let jiaSession!: Session
    let yiSession!: Session

    // =========================================================================
    // PHASE 1: AC01 — Invitations, Concurrent Claim, Empty Spaces, RBAC, CSRF/Origin, Password Revocation
    // =========================================================================
    let invJia!: InvitationReceipt
    let invYi!: InvitationReceipt
    let invRevoked!: InvitationReceipt
    let invRace!: InvitationReceipt
    let invDisposable!: InvitationReceipt

    await runCheck('AC01', 'Admin login and single-use invitation issuance (jia, yi, revoked, race, disposable)', async () => {
      const loginRes = await adminClient.sendRaw('POST', '/sessions', admin)
      assert.equal(loginRes.status, 200)
      const adminSession = loginRes.json<Session>()
      assert.equal(adminSession.canInvite, true)
      assert.equal(adminSession.aiEnabled, false)

      const issue = async (): Promise<InvitationReceipt> => {
        const res = await adminClient.sendRaw('POST', '/invitations', { expiresInDays: 7 })
        assert.equal(res.status, 201)
        return res.json<InvitationReceipt>()
      }
      invJia = await issue()
      invYi = await issue()
      invRevoked = await issue()
      invRace = await issue()
      invDisposable = await issue()
    }, { owner: 'Codex' })

    await runCheck('AC01', 'Revoked invitation cannot be claimed', async () => {
      const revokeRes = await adminClient.sendRaw('POST', `/invitations/${invRevoked.invitationId}/revoke`)
      assert.equal(revokeRes.status, 204)

      const probeClient = createHttpsClient(origin, tls.cert, auditor.recordUrl)
      const claimRevoked = await probeClient.sendRaw('POST', '/invitations/claim', {
        token: invRevoked.token,
        login: `revoked-${randomUUID().slice(0, 8)}@eln.invalid`,
        password: randomBytes(18).toString('hex'),
      })
      assert.equal(claimRevoked.status, 400)
    }, { owner: 'Codex' })

    await runCheck('AC01', 'True Promise.all concurrent double-claim yields strictly 1x201 and 1x400', async () => {
      const racerA = createHttpsClient(origin, tls.cert, auditor.recordUrl)
      const racerB = createHttpsClient(origin, tls.cert, auditor.recordUrl)
      const [resA, resB] = await Promise.all([
        racerA.sendRaw('POST', '/invitations/claim', {
          token: invRace.token,
          login: `racer-a-${randomUUID().slice(0, 8)}@eln.invalid`,
          password: randomBytes(18).toString('hex'),
        }),
        racerB.sendRaw('POST', '/invitations/claim', {
          token: invRace.token,
          login: `racer-b-${randomUUID().slice(0, 8)}@eln.invalid`,
          password: randomBytes(18).toString('hex'),
        }),
      ])
      const statuses = [resA.status, resB.status].sort((a, b) => a - b)
      assert.equal(statuses[0], 201, `Expected one 201 winner, got ${JSON.stringify(statuses)}`)
      assert.equal(statuses[1], 400, `Expected one 400 loser, got ${JSON.stringify(statuses)}`)
    }, { owner: 'Codex' })

    await runCheck('AC01', 'jia and yi claim separate empty spaces and already-used invite fails', async () => {
      const jiaClaim = await jiaClient.sendRaw('POST', '/invitations/claim', {
        token: invJia.token,
        ...jiaCreds,
      })
      assert.equal(jiaClaim.status, 201)
      jiaSession = jiaClaim.json<Session>()
      assert.equal(jiaSession.canInvite, false)
      assert.equal(jiaSession.aiEnabled, false)

      const replayClient = createHttpsClient(origin, tls.cert, auditor.recordUrl)
      const replayUsed = await replayClient.sendRaw('POST', '/invitations/claim', {
        token: invJia.token,
        login: `replay-${randomUUID().slice(0, 8)}@eln.invalid`,
        password: randomBytes(18).toString('hex'),
      })
      assert.equal(replayUsed.status, 400)

      const yiClaim = await yiClient.sendRaw('POST', '/invitations/claim', {
        token: invYi.token,
        ...yiCreds,
      })
      assert.equal(yiClaim.status, 201)
      yiSession = yiClaim.json<Session>()
      assert.equal(yiSession.canInvite, false)
      assert.equal(yiSession.aiEnabled, false)
      assert.notEqual(jiaSession.spaceId, yiSession.spaceId)

      for (const client of [jiaClient, yiClient]) {
        const recs = await client.sendRaw('GET', '/records')
        const srcs = await client.sendRaw('GET', '/sources')
        const dirs = await client.sendRaw('GET', '/folders')
        assert.equal(recs.status, 200)
        assert.equal(srcs.status, 200)
        assert.equal(dirs.status, 200)
        assert.equal(recs.json<RecordsListResponse>().items.length, 0)
        assert.equal(srcs.json<SourcePage>().items.length, 0)
        assert.equal(dirs.json<FoldersListResponse>().items.length, 0)
      }
    }, { owner: 'Codex' })

    await runCheck('AC01', 'Non-admin invitation denied (403); bad Origin and missing/bad X-CSRF-Token denied (403)', async () => {
      const nonAdminInvite = await yiClient.sendRaw('POST', '/invitations', {})
      assert.equal(nonAdminInvite.status, 403)

      const badOrigin = await jiaClient.sendRaw(
        'POST',
        '/folders',
        { action: 'create', kind: 'folder', label: 'BadOrigin' },
        { idempotencyKey: randomUUID(), originOverride: 'https://evil.invalid' },
      )
      assert.equal(badOrigin.status, 403)

      const missingCsrf = await jiaClient.sendRaw(
        'POST',
        '/folders',
        { action: 'create', kind: 'folder', label: 'NoCsrf' },
        { idempotencyKey: randomUUID(), omitCsrf: true },
      )
      assert.equal(missingCsrf.status, 403)

      const badCsrf = await jiaClient.sendRaw(
        'POST',
        '/folders',
        { action: 'create', kind: 'folder', label: 'BadCsrf' },
        { idempotencyKey: randomUUID(), csrfOverride: 'invalid-csrf-value' },
      )
      assert.equal(badCsrf.status, 403)
    }, { owner: 'Codex' })

    await runCheck('AC01', 'Password change revokes prior active sessions (401)', async () => {
      const disp1 = createHttpsClient(origin, tls.cert, auditor.recordUrl)
      const disp2 = createHttpsClient(origin, tls.cert, auditor.recordUrl)
      const claimed = await disp1.sendRaw('POST', '/invitations/claim', {
        token: invDisposable.token,
        ...disposableCreds,
      })
      assert.equal(claimed.status, 201)

      const secondLogin = await disp2.sendRaw('POST', '/sessions', disposableCreds)
      assert.equal(secondLogin.status, 200)

      const newPassword = randomBytes(18).toString('hex')
      const changed = await disp1.sendRaw('POST', '/password/change', {
        oldPassword: disposableCreds.password,
        newPassword,
      })
      assert.equal(changed.status, 204)

      const checkOld1 = await disp1.sendRaw('GET', '/session')
      const checkOld2 = await disp2.sendRaw('GET', '/session')
      assert.equal(checkOld1.status, 401)
      assert.equal(checkOld2.status, 401)
    }, { owner: 'Codex' })

    // Launch TWO distinct Microsoft Edge browser processes
    mobileBrowser = await chromium.launch({
      channel: 'msedge',
      args: [`--ignore-certificate-errors-spki-list=${spkiPin}`],
    })
    desktopBrowser = await chromium.launch({
      channel: 'msedge',
      args: [`--ignore-certificate-errors-spki-list=${spkiPin}`],
    })

    const mobileCtx = await mobileBrowser.newContext({ viewport: { width: 390, height: 844 } })
    const desktopCtx = await desktopBrowser.newContext({ viewport: { width: 1366, height: 900 } })
    const yiCtx = await desktopBrowser.newContext({ viewport: { width: 1366, height: 900 } })

    attachContextListeners(mobileCtx, 'mobile', auditor.recordUrl, auditor.recordWebSocketUrl, pageErrorStats)
    attachContextListeners(desktopCtx, 'desktop', auditor.recordUrl, auditor.recordWebSocketUrl, pageErrorStats)
    attachContextListeners(yiCtx, 'yi', auditor.recordUrl, auditor.recordWebSocketUrl, pageErrorStats)

    let mobilePage = await mobileCtx.newPage()
    const desktopPage = await desktopCtx.newPage()
    const yiPage = await yiCtx.newPage()

    // =========================================================================
    // PHASE 2: AC03 — Offline Capture, SW Close/Reopen, 3x Idempotent Replay, Cross-Device Byte Parity
    // =========================================================================
    const shortestSaveTracker = createSaveStateTracker()
    const shortestCaptureText =
      '合成离线快记：恒电位电解 −1.40 V ± 0.02 V，温度 25.0 °C，加样 50 μL，轻微气泡 🧪'
    let shortestTextSourceId = ''
    let shortestPhotoSourceId = ''
    let shortestPhotoFileId = ''
    let shortestParentRecordId = ''
    let shortestDownloadedOriginalBytes = new Uint8Array(0)

    await runCheck('AC03', 'jia-mobile offline capture, close/reopen from Service Worker, reconnect sync', async () => {
      await mobilePage.goto(origin)
      await loginWeb(mobilePage, jiaCreds)
      await mobilePage.locator('[data-capture-action="camera"]').click()
      await mobilePage.locator('[data-save-state="unsaved"]').first().waitFor()
      await installSaveStateObserver(mobilePage)

      await mobileCtx.setOffline(true)
      await captureField(mobilePage).fill(shortestCaptureText)
      await mobilePage.getByTestId('capture-files-input').setInputFiles({
        name: shortestPng.filename,
        mimeType: shortestPng.mediaType,
        buffer: Buffer.from(shortestPng.content),
      })
      await mobilePage.getByText(shortestPng.filename, { exact: true }).first().waitFor()
      await button(mobilePage, '保存草稿').click()
      await mobilePage.locator('[data-save-state="local"]').first().waitFor()
      await mobilePage
        .getByTestId('workspace-status-notice')
        .filter({ hasText: '已收到本机草稿回执' })
        .waitFor()
      for (const state of await readObservedSaveStates(mobilePage)) {
        shortestSaveTracker.record(state)
      }

      // Completely close page and open a new page while still offline.
      await mobilePage.close()
      mobilePage = await mobileCtx.newPage()
      const offlineNav = await mobilePage.goto(origin)
      assert(offlineNav?.fromServiceWorker(), 'Offline reopen must be served from Service Worker')
      await button(mobilePage, '本机草稿').click()
      const draftRow = mobilePage.getByRole('button', { name: /草稿 .*版本/ }).first()
      await draftRow.click()
      assert.equal(await captureField(mobilePage).inputValue(), shortestCaptureText)
      await mobilePage.getByText(shortestPng.filename, { exact: true }).first().waitFor()

      // Verify exact original PNG bytes inside IndexedDB while still offline.
      const idbHash = await mobilePage.evaluate(async () => {
        const blob = await new Promise<Blob>((resolve, reject) => {
          const req = indexedDB.open('an-genesis-web')
          req.onerror = () => reject(req.error)
          req.onsuccess = () => {
            const db = req.result
            const tx = db.transaction(['originals'], 'readonly')
            const all = tx.objectStore('originals').getAll()
            tx.oncomplete = () => {
              db.close()
              const first = all.result[0] as Blob | undefined
              if (!first) reject(new Error('No original blob found in IndexedDB'))
              else resolve(first)
            }
            tx.onerror = () => reject(tx.error)
          }
        })
        const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
        const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('')
        return { size: blob.size, sha256: hex }
      })
      assert.equal(idbHash.size, shortestPng.bytes)
      assert.equal(idbHash.sha256, shortestPng.sha256)

      // Reconnect online, re-verify session, sync draft to server while observing real DOM save states.
      await mobileCtx.setOffline(false)
      await button(mobilePage, '重新验证登录').click()
      await mobilePage.getByText('已准备离线页面', { exact: true }).waitFor()
      await button(mobilePage, '本机草稿').click()
      await mobilePage.getByRole('button', { name: /草稿 .*版本/ }).first().click()
      assert.equal(await captureField(mobilePage).inputValue(), shortestCaptureText)

      await installSaveStateObserver(mobilePage)
      await button(mobilePage, '新建手记并同步').click()
      await button(mobilePage, '确认同步').click()
      await mobilePage.locator('[data-save-state="synced"]').first().waitFor()
      await mobilePage.getByText('已核验记录和全部来源，可在来源库查看。', { exact: true }).waitFor()
      for (const state of await readObservedSaveStates(mobilePage)) {
        shortestSaveTracker.record(state)
      }

      const seqCheck = shortestSaveTracker.verifyCausalSequence(true)
      assert.equal(seqCheck.ok, true, seqCheck.errors.join('; '))

      const srcPage = await expectJson<SourcePage>(jiaClient, 'GET', '/sources', 200)
      const textSrc = srcPage.items.find(
        (item) => item.source.kind === 'text' && item.source.text === shortestCaptureText,
      )
      const photoSrc = srcPage.items.find(
        (item) =>
          item.source.kind === 'managed' &&
          item.source.files.some((f) => f.name === shortestPng.filename),
      )
      assert(textSrc, 'Synced text source not found on server')
      assert(photoSrc && photoSrc.files[0], 'Synced managed photo source not found on server')
      assert.equal(photoSrc.files[0].state, 'verified')
      shortestTextSourceId = textSrc.sourceId
      shortestPhotoSourceId = photoSrc.sourceId
      shortestPhotoFileId = photoSrc.files[0].fileId

      const recList = await expectJson<RecordsListResponse>(jiaClient, 'GET', '/records', 200)
      const syncedParent = recList.items.find((r) => r.body === shortestCaptureText)
      assert(syncedParent, 'Synced shortest-path parent note not found on server')
      shortestParentRecordId = syncedParent.recordId
    }, { owner: 'Codex' })

    await runCheck('AC03', '3x idempotent replay (POST /sources, PUT file, POST /records) and 409 OPERATION_REUSED', async () => {
      const replayPng = a14Matrix.sameNamePair[0]
      const opSourceKey = randomUUID()
      const opPutKey = randomUUID()
      const opRecordKey = randomUUID()
      const sourceBody: CreateSource = {
        kind: 'managed',
        title: 'AC03 幂等重放样本',
        files: [
          {
            localFileId: randomUUID(),
            name: 'idempotent-replay.png',
            mediaType: 'image/png',
            bytes: replayPng.content.byteLength,
            sha256: replayPng.entry.sha256,
          },
        ],
      }

      const receipts: SourceReceipt[] = []
      for (let i = 0; i < 3; i += 1) {
        const res = await jiaClient.sendRaw('POST', '/sources', sourceBody, {
          idempotencyKey: opSourceKey,
        })
        assert.equal(res.status, 201)
        receipts.push(res.json<SourceReceipt>())
      }
      assert.equal(new Set(receipts.map((r) => r.sourceId)).size, 1)
      const slotFileId = receipts[0]?.files[0]?.fileId
      assert(slotFileId)

      // Reused key with modified payload must return 409 OPERATION_REUSED.
      const reusedRes = await jiaClient.sendRaw(
        'POST',
        '/sources',
        { kind: 'text', text: '同键异体冲突测试' },
        { idempotencyKey: opSourceKey },
      )
      assert.equal(reusedRes.status, 409)
      assert.equal(reusedRes.json<ErrorEnvelope>().error?.code, 'OPERATION_REUSED')

      // 3x PUT with identical key yields strictly 1 verified file.
      for (let i = 0; i < 3; i += 1) {
        const putRes = await jiaClient.sendRaw(
          'PUT',
          `/sources/${receipts[0]!.sourceId}/files/${slotFileId}`,
          replayPng.content,
          { idempotencyKey: opPutKey, contentType: 'application/octet-stream' },
        )
        assert.equal(putRes.status, 200)
        assert.equal(putRes.json<SourceReceipt>().files[0]?.state, 'verified')
      }

      // 3x POST /records with identical key yields strictly 1 record.
      const recBody = {
        kind: 'note',
        body: 'AC03 三次幂等重放记录',
        sourceRefs: [{ sourceId: receipts[0]!.sourceId, version: 1 }],
      }
      const recIds = new Set<string>()
      for (let i = 0; i < 3; i += 1) {
        const recRes = await jiaClient.sendRaw('POST', '/records', recBody, {
          idempotencyKey: opRecordKey,
        })
        assert.equal(recRes.status, 201)
        recIds.add(recRes.json<RecordReceipt>().recordId)
      }
      assert.equal(recIds.size, 1)

      const reusedRec = await jiaClient.sendRaw(
        'POST',
        '/records',
        { kind: 'note', body: '修改后的同键异体记录' },
        { idempotencyKey: opRecordKey },
      )
      assert.equal(reusedRec.status, 409)
      assert.equal(reusedRec.json<ErrorEnvelope>().error?.code, 'OPERATION_REUSED')
    }, { owner: 'Codex' })

    await runCheck('AC03', 'Separate desktopBrowser verifies original PNG bytes vs thumbnail bytes and decodes original in UI', async () => {
      await desktopPage.goto(origin)
      await loginWeb(desktopPage, jiaCreds)

      const origRes = await jiaClient.sendRaw('GET', `/files/${shortestPhotoFileId}/content`)
      const thumbRes = await jiaClient.sendRaw('GET', `/files/${shortestPhotoFileId}/thumbnail`)
      assert.equal(origRes.status, 200)
      assert.equal(thumbRes.status, 200)

      shortestDownloadedOriginalBytes = new Uint8Array(origRes.bytes)
      const pngCheck = validatePngStructure(shortestDownloadedOriginalBytes)
      assert.equal(pngCheck.ok, true, pngCheck.ok ? '' : pngCheck.reason)
      if (pngCheck.ok) {
        assert.equal(pngCheck.width, shortestPng.width)
        assert.equal(pngCheck.height, shortestPng.height)
      }

      const parity = verifyOriginalVsThumbnailBytes({
        expectedBytes: shortestPng.bytes,
        expectedSha256: shortestPng.sha256,
        downloadedOriginal: shortestDownloadedOriginalBytes,
        downloadedThumbnail: new Uint8Array(thumbRes.bytes),
      })
      assert.equal(parity.ok, true, parity.errors.join('; '))
      assert.notEqual(parity.thumbnailSha256, parity.originalSha256)

      // Open original image in desktopBrowser UI (来源库 -> 查看原图).
      await button(desktopPage, '来源库').click()
      await desktopPage.getByRole('button', { name: new RegExp(shortestPng.filename) }).click()
      const dialog = desktopPage.getByRole('dialog')
      await dialog.getByText(/已核验/).waitFor()
      const original = dialog.getByRole('listitem').filter({ hasText: shortestPng.filename })
      assert.equal(await original.locator('span').filter({ hasText: /^文件标识/ }).locator('code').textContent(), shortestPhotoFileId)
      assert.equal(await original.locator('p').filter({ hasText: /^SHA-256/ }).locator('code').textContent(), shortestPng.sha256)
      await button(desktopPage, '查看原图').click()
      const img = desktopPage.getByRole('img', { name: shortestPng.filename })
      await img.waitFor()
      const dims = await img.evaluate(async (node) => {
        const el = node as HTMLImageElement
        await el.decode()
        return { width: el.naturalWidth, height: el.naturalHeight, isBlob: el.src.startsWith('blob:') }
      })
      assert.deepEqual(dims, { width: shortestPng.width, height: shortestPng.height, isBlob: true })
      await button(desktopPage, '关闭原图').click()
      await desktopPage.keyboard.press('Escape')
    }, { owner: 'Codex' })

    // =========================================================================
    // PHASE 3: AC04 — A14 Boundary Matrix, Partial 2-Slot Pending, Scaled Limits & Quota, External-Only Zero-PUT
    // =========================================================================
    let sameNameFileId1 = ''
    let f1SourceId = ''
    let f2SourceId = ''

    await runCheck('AC04', 'Same-name-different-content 2-slot managed source keeps pending until slot 2 completes and preserves distinct SHA-256s', async () => {
      const [slotA, slotB] = a14Matrix.sameNamePair
      assert.equal(slotA.entry.logicalName, slotB.entry.logicalName)
      assert.notEqual(slotA.entry.sha256, slotB.entry.sha256)

      const createPayload: CreateSource = {
        kind: 'managed',
        title: 'AC04 同名异容双槽原件',
        files: [
          {
            localFileId: randomUUID(),
            name: slotA.entry.logicalName,
            mediaType: slotA.entry.mediaType,
            bytes: slotA.content.byteLength,
            sha256: slotA.entry.sha256,
          },
          {
            localFileId: randomUUID(),
            name: slotB.entry.logicalName,
            mediaType: slotB.entry.mediaType,
            bytes: slotB.content.byteLength,
            sha256: slotB.entry.sha256,
          },
        ],
      }
      const created = await jiaClient.sendRaw('POST', '/sources', createPayload, {
        idempotencyKey: randomUUID(),
      })
      assert.equal(created.status, 201)
      const receipt0 = created.json<SourceReceipt>()
      assert.equal(receipt0.files.length, 2)
      const file1 = receipt0.files[0]
      const file2 = receipt0.files[1]
      assert(file1 && file2)
      assert.notEqual(file1.fileId, file2.fileId)
      sameNameFileId1 = file1.fileId

      // Upload slot 1 only — source must remain incomplete (slot 2 pending) and un-linkable to records.
      const put1 = await jiaClient.sendRaw(
        'PUT',
        `/sources/${receipt0.sourceId}/files/${file1.fileId}`,
        slotA.content,
        { idempotencyKey: randomUUID(), contentType: 'application/octet-stream' },
      )
      assert.equal(put1.status, 200)

      const partialReceipt = await expectJson<SourceReceipt>(
        jiaClient,
        'GET',
        `/sources/${receipt0.sourceId}/receipt`,
        200,
      )
      assert.equal(partialReceipt.files[0]?.state, 'verified')
      assert.equal(partialReceipt.files[1]?.state, 'pending')

      const prematureRec = await jiaClient.sendRaw(
        'POST',
        '/records',
        { kind: 'note', body: '未传完禁止绑定', sourceRefs: [{ sourceId: receipt0.sourceId, version: 1 }] },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(prematureRec.status, 409)
      assert.equal(prematureRec.json<ErrorEnvelope>().error?.code, 'ATTACHMENT_MISSING')

      const pendingDownload = await jiaClient.sendRaw('GET', `/files/${file2.fileId}/content`)
      assert.equal(pendingDownload.status, 409)

      // Complete slot 2 — both slots become verified with distinct original bytes.
      const put2 = await jiaClient.sendRaw(
        'PUT',
        `/sources/${receipt0.sourceId}/files/${file2.fileId}`,
        slotB.content,
        { idempotencyKey: randomUUID(), contentType: 'application/octet-stream' },
      )
      assert.equal(put2.status, 200)
      const fullReceipt = put2.json<SourceReceipt>()
      assert.equal(fullReceipt.files[0]?.state, 'verified')
      assert.equal(fullReceipt.files[1]?.state, 'verified')

      const dl1 = await jiaClient.sendRaw('GET', `/files/${file1.fileId}/content`)
      const dl2 = await jiaClient.sendRaw('GET', `/files/${file2.fileId}/content`)
      assert.equal(dl1.status, 200)
      assert.equal(dl2.status, 200)
      assert.equal(sha256Hex(dl1.bytes), slotA.entry.sha256)
      assert.equal(sha256Hex(dl2.bytes), slotB.entry.sha256)
    }, { owner: 'Codex' })

    await runCheck('AC04', 'A14 zero-byte and corrupted PNG round-trip intact while corrupted thumbnail rejects with 422 FORMAT_UNSUPPORTED', async () => {
      const zeroUp = await createAndUploadManagedSource(
        jiaClient,
        [
          {
            localFileId: randomUUID(),
            name: a14Matrix.zeroByte.entry.logicalName,
            mediaType: a14Matrix.zeroByte.entry.mediaType,
            content: a14Matrix.zeroByte.content,
          },
        ],
        'AC04 零字节边界样本',
      )
      const zeroFileId = zeroUp.receipt.files[0]?.fileId
      assert(zeroFileId)
      const zeroDl = await jiaClient.sendRaw('GET', `/files/${zeroFileId}/content`)
      assert.equal(zeroDl.status, 200)
      assert.equal(zeroDl.bytes.byteLength, 0)
      assert.equal(sha256Hex(zeroDl.bytes), a14Matrix.zeroByte.entry.sha256)

      const corruptUp = await createAndUploadManagedSource(
        jiaClient,
        [
          {
            localFileId: randomUUID(),
            name: a14Matrix.corruptedPng.entry.logicalName,
            mediaType: a14Matrix.corruptedPng.entry.mediaType,
            content: a14Matrix.corruptedPng.content,
          },
        ],
        'AC04 损坏 PNG 原始字节保真样本',
      )
      const corruptFileId = corruptUp.receipt.files[0]?.fileId
      assert(corruptFileId)
      const corruptDl = await jiaClient.sendRaw('GET', `/files/${corruptFileId}/content`)
      assert.equal(corruptDl.status, 200)
      assert.equal(corruptDl.bytes.byteLength, a14Matrix.corruptedPng.content.byteLength)
      assert.equal(sha256Hex(corruptDl.bytes), a14Matrix.corruptedPng.entry.sha256)

      const corruptThumb = await jiaClient.sendRaw('GET', `/files/${corruptFileId}/thumbnail`)
      assert.equal(corruptThumb.status, 422)
      assert.equal(corruptThumb.json<ErrorEnvelope>().error?.code, 'FORMAT_UNSUPPORTED')
    }, { owner: 'Codex' })

    await runCheck('AC04', 'Scaled limits (413 FILE_TOO_LARGE) and space quota (507 QUOTA_EXCEEDED) preserve prior data', async () => {
      const savedPrompt = limits.promptBytes
      const savedMax = limits.maxFileBytes
      const savedStorageMax = storage.maxFileBytes
      const savedQuota = storage.quotaBytes
      try {
        limits.promptBytes = 100
        limits.maxFileBytes = 200
        storage.maxFileBytes = 200

        // 100 B within prompt threshold succeeds and completes PUT so no pending orphan remains
        const ok100Receipt = await createAndUploadManagedSource(jiaClient, [
          {
            localFileId: randomUUID(),
            name: a14Matrix.scaledWithinPrompt.entry.logicalName,
            mediaType: a14Matrix.scaledWithinPrompt.entry.mediaType,
            content: a14Matrix.scaledWithinPrompt.content,
          },
        ])
        assert.equal(ok100Receipt.receipt.files[0]?.state, 'verified')

        // 201 B over hard limit must be rejected with exact 413 FILE_TOO_LARGE
        const overHard = await jiaClient.sendRaw(
          'POST',
          '/sources',
          {
            kind: 'managed',
            files: [
              {
                localFileId: randomUUID(),
                name: a14Matrix.scaledOverHard.entry.logicalName,
                mediaType: a14Matrix.scaledOverHard.entry.mediaType,
                bytes: a14Matrix.scaledOverHard.content.byteLength,
                sha256: a14Matrix.scaledOverHard.entry.sha256,
              },
            ],
          } satisfies CreateSource,
          { idempotencyKey: randomUUID() },
        )
        assert.equal(overHard.status, 413)
        assert.equal(overHard.json<ErrorEnvelope>().error?.code, 'FILE_TOO_LARGE')

        // Space quota exceeded must reject with exact 507 QUOTA_EXCEEDED while preserving prior files
        storage.quotaBytes = 64
        const overQuota = await jiaClient.sendRaw(
          'POST',
          '/sources',
          {
            kind: 'managed',
            files: [
              {
                localFileId: randomUUID(),
                name: a14Matrix.scaledOverPrompt.entry.logicalName,
                mediaType: a14Matrix.scaledOverPrompt.entry.mediaType,
                bytes: a14Matrix.scaledOverPrompt.content.byteLength,
                sha256: a14Matrix.scaledOverPrompt.entry.sha256,
              },
            ],
          } satisfies CreateSource,
          { idempotencyKey: randomUUID() },
        )
        assert.equal(overQuota.status, 507)
        assert.equal(overQuota.json<ErrorEnvelope>().error?.code, 'QUOTA_EXCEEDED')

        // Prior data remains intact
        const stillReadable = await jiaClient.sendRaw('GET', `/files/${sameNameFileId1}/content`)
        assert.equal(stillReadable.status, 200)
        assert.equal(sha256Hex(stillReadable.bytes), a14Matrix.sameNamePair[0].entry.sha256)
      } finally {
        limits.promptBytes = savedPrompt
        limits.maxFileBytes = savedMax
        storage.maxFileBytes = savedStorageMax
        storage.quotaBytes = savedQuota
      }
    }, { owner: 'Codex' })

    await runCheck('AC04', 'External-only NMR_L18/1/fid & acqus transmit 0 PUT bytes; >4096-code-point and NUL locators rejected (400)', async () => {
      const putsBefore = apiPutUploadCount

      const f1Res = await jiaClient.sendRaw(
        'POST',
        '/sources',
        {
          kind: 'external',
          locator: 'NMR_L18/1/fid',
          device: 'Bruker-400',
          title: 'F1 NMR fid',
        } satisfies CreateSource,
        { idempotencyKey: randomUUID() },
      )
      assert.equal(f1Res.status, 201)
      const f1Receipt = f1Res.json<SourceReceipt>()
      assert.equal(f1Receipt.files.length, 0)
      f1SourceId = f1Receipt.sourceId

      const f2Res = await jiaClient.sendRaw(
        'POST',
        '/sources',
        {
          kind: 'external',
          locator: 'NMR_L18/1/acqus',
          device: 'Bruker-400',
          title: 'F2 NMR acqus',
        } satisfies CreateSource,
        { idempotencyKey: randomUUID() },
      )
      assert.equal(f2Res.status, 201)
      const f2Receipt = f2Res.json<SourceReceipt>()
      assert.equal(f2Receipt.files.length, 0)
      f2SourceId = f2Receipt.sourceId

      const validMax = await jiaClient.sendRaw(
        'POST',
        '/sources',
        { kind: 'external', locator: a14Matrix.validExternal.locator } satisfies CreateSource,
        { idempotencyKey: randomUUID() },
      )
      assert.equal(validMax.status, 201)

      const overMax = await jiaClient.sendRaw(
        'POST',
        '/sources',
        { kind: 'external', locator: a14Matrix.overMaxExternal.locator } satisfies CreateSource,
        { idempotencyKey: randomUUID() },
      )
      assert.equal(overMax.status, 400)

      const withNul = await jiaClient.sendRaw(
        'POST',
        '/sources',
        { kind: 'external', locator: a14Matrix.nulExternal.locator } satisfies CreateSource,
        { idempotencyKey: randomUUID() },
      )
      assert.equal(withNul.status, 400)

      assert.equal(apiPutUploadCount - putsBefore, 0, 'External-only registration must send 0 PUT uploads')
    }, { owner: 'Codex' })

    // =========================================================================
    // PHASE 4: AC05 — Dual-Browser 409 VERSION_CONFLICT Resolution & Revision Impact/Undo
    // =========================================================================
    let ac05RecordId = ''

    await runCheck('AC05', 'Two Edge browsers trigger real 409 VERSION_CONFLICT, preserve local input, resolve v3, reject stale undo, and undo to v4', async () => {
      const initialBody = 'AC05 并发冲突初始基线 v1'
      const desktopBody = 'AC05 桌面端先行保存 v2'
      const mobileBody = 'AC05 移动端并发编辑本地保留 v3'

      const created = await jiaClient.sendRaw(
        'POST',
        '/records',
        {
          kind: 'note',
          body: initialBody,
          sourceRefs: [{ sourceId: shortestTextSourceId, version: 1 }],
        },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(created.status, 201)
      ac05RecordId = created.json<RecordReceipt>().recordId

      // Open the exact same v1 record in BOTH desktopBrowser and mobileBrowser.
      for (const page of [desktopPage, mobilePage]) {
        await button(page, '记录与日历').click()
        const catalog = page.getByTestId('catalog-workspace')
        await catalog.waitFor()
        await tab(page, '实验库与目录').click()
        const card = catalog.locator(`[data-record-id="${ac05RecordId}"]`)
        await card.waitFor()
        await card.getByRole('button', { name: /打开详情/ }).click()
        const editor = catalog.getByLabel('自由正文', { exact: true })
        await editor.waitFor()
        assert.equal(await editor.inputValue(), initialBody)
      }

      // Desktop saves v2 first.
      const desktopCatalog = desktopPage.getByTestId('catalog-workspace')
      const desktopEditor = desktopCatalog.getByLabel('自由正文', { exact: true })
      await desktopEditor.fill(desktopBody)
      const desktopSaveResp = desktopPage.waitForResponse(
        (res) =>
          res.url() === `${origin}/api/v1/records/${ac05RecordId}` &&
          res.request().method() === 'PATCH',
      )
      await desktopCatalog.getByTestId('save-record-btn').click()
      assert.equal((await desktopSaveResp).status(), 200)
      await desktopCatalog.getByText('与当前版本一致', { exact: true }).waitFor()

      // Mobile edits and saves at stale v1 -> real 409 VERSION_CONFLICT.
      const mobileCatalog = mobilePage.getByTestId('catalog-workspace')
      const mobileEditor = mobileCatalog.getByLabel('自由正文', { exact: true })
      await mobileEditor.fill(mobileBody)
      const conflictRespPromise = mobilePage.waitForResponse(
        (res) =>
          res.url() === `${origin}/api/v1/records/${ac05RecordId}` &&
          res.request().method() === 'PATCH',
      )
      await mobileCatalog.getByTestId('save-record-btn').click()
      const conflictResp = await conflictRespPromise
      assert.equal(conflictResp.status(), 409)
      const conflictJson = (await conflictResp.json()) as ErrorEnvelope
      assert.equal(conflictJson.error?.code, 'VERSION_CONFLICT')

      // Mobile retains local edit and resolves 3-way conflict via body:local -> v3.
      const pickLocal = mobileCatalog.locator('[data-choice-btn="body:local"]')
      await pickLocal.waitFor()
      await pickLocal.click()
      const mergeRespPromise = mobilePage.waitForResponse(
        (res) =>
          res.url() === `${origin}/api/v1/records/${ac05RecordId}` &&
          res.request().method() === 'PATCH',
      )
      await mobileCatalog.getByTestId('submit-merge-btn').click()
      const mergeResp = await mergeRespPromise
      assert.equal(mergeResp.status(), 200)
      const mergedRec = (await mergeResp.json()) as RecordReceipt
      assert.equal(mergedRec.version, 3)
      await pickLocal.waitFor({ state: 'hidden' })

      // Verify revision history, impact, stale preview rejection (409), and valid undo to v4.
      const revListRes = await jiaClient.sendRaw('GET', `/records/${ac05RecordId}/revisions`)
      assert.equal(revListRes.status, 200)
      const revList = revListRes.json<RevisionHistoryResponse>()
      assert.deepEqual(
        revList.items.map((item) => item.snapshot.body),
        [initialBody, desktopBody, mobileBody],
      )
      const rev3 = revList.items[2]
      assert(rev3)

      const impactRes = await jiaClient.sendRaw('GET', `/revisions/${rev3.revisionId}/impact`)
      assert.equal(impactRes.status, 200)
      const impact = impactRes.json<ImpactSummaryResponse>()
      assert.equal(impact.blocked, null)

      const staleUndo = await jiaClient.sendRaw(
        'POST',
        `/revisions/${rev3.revisionId}/undo`,
        { baseVersion: 3, reason: '过期预览摘要应被拒绝', preview: '0'.repeat(64) },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(staleUndo.status, 409)

      const validUndo = await jiaClient.sendRaw(
        'POST',
        `/revisions/${rev3.revisionId}/undo`,
        { baseVersion: 3, reason: '确认撤销冲突解决修订并保留历史', preview: impact.preview },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(validUndo.status, 200)
      const undoJson = validUndo.json<UndoResponse>()
      assert.equal(undoJson.items[0]?.version, 4)

      const afterUndo = await expectJson<RecordDetail>(jiaClient, 'GET', `/records/${ac05RecordId}`, 200)
      assert.equal(afterUndo.version, 4)
      assert.equal(afterUndo.body, desktopBody)
      assert.deepEqual(afterUndo.sourceRefs, [{ sourceId: shortestTextSourceId, version: 1 }])

      const allRevs = await expectJson<RevisionHistoryResponse>(
        jiaClient,
        'GET',
        `/records/${ac05RecordId}/revisions`,
        200,
      )
      assert.equal(allRevs.items.length, 4)
    }, { owner: 'Integration' })

    // =========================================================================
    // PHASE 5: AC06 — Single Photo Split into 4 Items Across 2 Projects, Merge + Compensation Undo
    // =========================================================================
    const ac06SaveTracker = createSaveStateTracker()
    const ac06ParentBody = '双课题记录本原始母页（余段待整理：次日确认温控曲线基线漂移）'
    let ac06SourceId = ''
    let ac06FileId = ''
    let ac06ParentId = ''
    let projCatId = ''
    let projMemId = ''
    let expA1Id = ''
    let discA1Id = ''
    let expB1Id = ''
    let apptB1Id = ''
    let ac06DownloadedBytes = new Uint8Array(0)

    await runCheck('AC06', 'Single photo captured via UI & split into 4 items across 2 projects (2 runs + reservation + discussion), invalid split/merge guards, merge + compensation undo', async () => {
      // Capture and sync AC06 notebook photo + parent note via real mobilePage UI while observing DOM save states.
      await button(mobilePage, '录入').click()
      await button(mobilePage, '放弃本次编辑').click()
      await button(mobilePage, '确认放弃').click()
      await mobilePage.locator('[data-save-state="unsaved"]').first().waitFor()
      await installSaveStateObserver(mobilePage)
      await captureField(mobilePage).fill(ac06ParentBody)
      await mobilePage.getByTestId('capture-files-input').setInputFiles({
        name: ac06Png.filename,
        mimeType: ac06Png.mediaType,
        buffer: Buffer.from(ac06Png.content),
      })
      await mobilePage.getByText(ac06Png.filename, { exact: true }).first().waitFor()
      await button(mobilePage, '保存草稿').click()
      await mobilePage.locator('[data-save-state="local"]').first().waitFor()
      await mobilePage
        .getByTestId('workspace-status-notice')
        .filter({ hasText: '已收到本机草稿回执' })
        .waitFor()
      await button(mobilePage, '新建手记并同步').click()
      await button(mobilePage, '确认同步').click()
      await mobilePage.locator('[data-save-state="synced"]').first().waitFor()
      await mobilePage.getByText('已核验记录和全部来源，可在来源库查看。', { exact: true }).waitFor()
      for (const state of await readObservedSaveStates(mobilePage)) {
        ac06SaveTracker.record(state)
      }
      const ac06SeqCheck = ac06SaveTracker.verifyCausalSequence(true)
      assert.equal(ac06SeqCheck.ok, true, ac06SeqCheck.errors.join('; '))

      const ac06SrcPage = await expectJson<SourcePage>(jiaClient, 'GET', '/sources', 200)
      const ac06PhotoSrc = ac06SrcPage.items.find(
        (item) =>
          item.source.kind === 'managed' &&
          item.source.files.some((f) => f.name === ac06Png.filename),
      )
      assert(ac06PhotoSrc && ac06PhotoSrc.files[0], 'Synced AC06 notebook photo source not found on server')
      assert.equal(ac06PhotoSrc.files[0].state, 'verified')
      ac06SourceId = ac06PhotoSrc.sourceId
      ac06FileId = ac06PhotoSrc.files[0].fileId

      const dlAc06 = await jiaClient.sendRaw('GET', `/files/${ac06FileId}/content`)
      assert.equal(dlAc06.status, 200)
      ac06DownloadedBytes = new Uint8Array(dlAc06.bytes)
      assert.equal(sha256Hex(ac06DownloadedBytes), ac06Png.sha256)

      const ac06RecList = await expectJson<RecordsListResponse>(jiaClient, 'GET', '/records', 200)
      const ac06Parent = ac06RecList.items.find((r) => r.body === ac06ParentBody)
      assert(ac06Parent, 'Synced AC06 parent note not found on server')
      assert(ac06Parent.sourceRefs.some((ref) => ref.sourceId === ac06SourceId && ref.version === 1))
      ac06ParentId = ac06Parent.recordId

      const projCat = await expectJson<Folder>(
        jiaClient,
        'POST',
        '/folders',
        200,
        { action: 'create', kind: 'project', label: 'PROJ-CAT' },
        { idempotencyKey: randomUUID() },
      )
      const projMem = await expectJson<Folder>(
        jiaClient,
        'POST',
        '/folders',
        200,
        { action: 'create', kind: 'project', label: 'PROJ-MEM' },
        { idempotencyKey: randomUUID() },
      )
      projCatId = projCat.id
      projMemId = projMem.id

      // Invalid out-of-range region locator must fail atomically (400) without mutating parent.
      const invalidSplit = await jiaClient.sendRaw(
        'POST',
        '/record-commands',
        {
          action: 'split',
          targets: [{ id: ac06ParentId, baseVersion: 1 }],
          parts: [
            {
              kind: 'experiment',
              execution: 'ended',
              confirmExecution: true,
              body: '越界拆分条目',
              sourceRefs: [
                {
                  sourceId: ac06SourceId,
                  version: 1,
                  locator: { kind: 'region', page: 1, x: 0.9, y: 0.9, w: 0.5, h: 0.5 },
                },
              ],
            },
          ],
        },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(invalidSplit.status, 400)
      const parentStillUnfiled = await expectJson<RecordDetail>(jiaClient, 'GET', `/records/${ac06ParentId}`, 200)
      assert.equal(parentStillUnfiled.version, 1)
      assert.equal(parentStillUnfiled.filing, 'unfiled')

      // Valid split into 4 items: 2 ended experiments + 1 discussion + 1 reservation.
      const splitRes = await jiaClient.sendRaw(
        'POST',
        '/record-commands',
        {
          action: 'split',
          targets: [{ id: ac06ParentId, baseVersion: 1 }],
          reason: '将双课题单页拆分为 4 条事项并保留未处理余段',
          parts: [
            {
              kind: 'experiment',
              execution: 'ended',
              confirmExecution: true,
              body: 'EXP-A1 催化剂电极恒电位电解',
              occurred: { localDate: '2026-12-22', localTime: '09:30', zone: '+08:00', precision: 'minute' },
              sourceRefs: [
                {
                  sourceId: ac06SourceId,
                  version: 1,
                  locator: { kind: 'region', page: 1, x: 0.05, y: 0.16, w: 0.9, h: 0.18 },
                },
              ],
            },
            {
              kind: 'discussion',
              body: 'DISC-A1 催化过电位变化讨论',
              occurred: { localDate: '2026-12-22', localTime: '11:00', zone: '+08:00', precision: 'minute' },
              sourceRefs: [
                {
                  sourceId: ac06SourceId,
                  version: 1,
                  locator: { kind: 'region', page: 1, x: 0.05, y: 0.35, w: 0.9, h: 0.15 },
                },
              ],
            },
            {
              kind: 'experiment',
              execution: 'ended',
              confirmExecution: true,
              body: 'EXP-B1 质子交换膜阻抗测试',
              occurred: { localDate: '2026-12-22', localTime: '14:20', zone: '+08:00', precision: 'minute' },
              sourceRefs: [
                {
                  sourceId: ac06SourceId,
                  version: 1,
                  locator: { kind: 'region', page: 1, x: 0.05, y: 0.51, w: 0.9, h: 0.16 },
                },
              ],
            },
            {
              kind: 'reservation',
              body: 'APPT-B1 仪器预约：SEM 表面形貌复测',
              occurred: { localDate: '2026-12-29', localTime: '10:00', zone: '+08:00', precision: 'minute' },
              sourceRefs: [
                {
                  sourceId: ac06SourceId,
                  version: 1,
                  locator: { kind: 'region', page: 1, x: 0.05, y: 0.68, w: 0.9, h: 0.14 },
                },
              ],
            },
          ],
        },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(splitRes.status, 200)
      const splitItems = splitRes.json<CommandItemsResponse>().items
      assert.equal(splitItems.length, 5)
      const [parentAfterSplit, expA1, discA1, expB1, apptB1] = splitItems
      assert(parentAfterSplit && expA1 && discA1 && expB1 && apptB1)
      assert.equal(parentAfterSplit.version, 2)
      assert(expA1.runId && expB1.runId && expA1.runId !== expB1.runId)
      assert.equal(discA1.runId, undefined)
      assert.equal(apptB1.runId, undefined)

      expA1Id = expA1.recordId
      discA1Id = discA1.recordId
      expB1Id = expB1.recordId
      apptB1Id = apptB1.recordId

      const parentPartial = await expectJson<RecordDetail>(jiaClient, 'GET', `/records/${ac06ParentId}`, 200)
      assert.equal(parentPartial.filing, 'partial')

      // Link 2 items into PROJ-CAT and 2 items into PROJ-MEM.
      const linkCat = await jiaClient.sendRaw(
        'POST',
        '/folders',
        { action: 'link', id: projCatId, baseVersion: 1, recordIds: [expA1Id, discA1Id] },
        { idempotencyKey: randomUUID() },
      )
      const linkMem = await jiaClient.sendRaw(
        'POST',
        '/folders',
        { action: 'link', id: projMemId, baseVersion: 1, recordIds: [expB1Id, apptB1Id] },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(linkCat.status, 200)
      assert.equal(linkMem.status, 200)

      // Blank-reason merge must be rejected (400).
      const blankMerge = await jiaClient.sendRaw(
        'POST',
        '/record-commands',
        {
          action: 'merge',
          targets: [
            { id: expA1Id, baseVersion: 1 },
            { id: discA1Id, baseVersion: 1 },
          ],
          reason: '   ',
        },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(blankMerge.status, 400)

      // Valid merge of EXP-A1 + DISC-A1 with reason.
      const mergeRes = await jiaClient.sendRaw(
        'POST',
        '/record-commands',
        {
          action: 'merge',
          targets: [
            { id: expA1Id, baseVersion: 1 },
            { id: discA1Id, baseVersion: 1 },
          ],
          reason: '临时将同页讨论归并入主实验以便核对上下文',
        },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(mergeRes.status, 200)
      const mergeReceipts = mergeRes.json<CommandItemsResponse>().items
      const expA1Merged = mergeReceipts.find((r) => r.recordId === expA1Id)
      assert(expA1Merged)

      // Append a subsequent edit AND an external record reference so compensationRequired === true.
      const laterEdit = await jiaClient.sendRaw(
        'PATCH',
        `/records/${expA1Id}`,
        {
          baseVersion: 2,
          reason: '归并后补充催化表征说明',
          changes: { body: 'EXP-A1 催化剂电极恒电位电解（归并后补充说明）' },
        },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(laterEdit.status, 200)

      const citingRec = await jiaClient.sendRaw(
        'POST',
        '/records',
        { kind: 'note', body: '外部核对笔记引用 EXP-A1', relatedIds: [expA1Id] },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(citingRec.status, 201)
      const citingId = citingRec.json<RecordReceipt>().recordId

      // Inspect impact: compensationRequired must be true.
      const mergeImpactRes = await jiaClient.sendRaw(
        'GET',
        `/revisions/${expA1Merged.revisionId}/impact`,
      )
      assert.equal(mergeImpactRes.status, 200)
      const mergeImpact = mergeImpactRes.json<ImpactSummaryResponse>()
      assert.equal(mergeImpact.blocked, null)
      assert.equal(mergeImpact.compensationRequired, true)
      assert(mergeImpact.later.includes(expA1Id))
      assert(mergeImpact.references.includes(citingId))

      // Unconfirmed compensation undo must be rejected (409).
      const unconfirmedUndo = await jiaClient.sendRaw(
        'POST',
        `/revisions/${expA1Merged.revisionId}/undo`,
        {
          baseVersion: 3,
          reason: '未确认补偿撤销应被阻断',
          preview: mergeImpact.preview,
        },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(unconfirmedUndo.status, 409)

      // Confirmed compensation undo restores independent items without losing traces or subsequent edits.
      const confirmedUndo = await jiaClient.sendRaw(
        'POST',
        `/revisions/${expA1Merged.revisionId}/undo`,
        {
          baseVersion: 3,
          reason: '确认补偿撤销归并并恢复 4 条独立事项',
          preview: mergeImpact.preview,
          confirmCompensation: true,
        },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(confirmedUndo.status, 200)

      const [expA1Now, discA1Now, expB1Now, apptB1Now] = await Promise.all(
        [expA1Id, discA1Id, expB1Id, apptB1Id].map((rid) =>
          expectJson<RecordDetail>(jiaClient, 'GET', `/records/${rid}`, 200),
        ),
      )
      assert(expA1Now && discA1Now && expB1Now && apptB1Now)
      assert.deepEqual(expA1Now.mergedIds, [])
      assert.equal(discA1Now.mergedInto, null)
      for (const rec of [expA1Now, discA1Now, expB1Now, apptB1Now]) {
        assert(rec.sourceRefs.some((ref) => ref.sourceId === ac06SourceId && ref.version === 1))
      }
      const catRecs = await expectJson<RecordsListResponse>(
        jiaClient,
        'GET',
        `/records?folderId=${projCatId}&limit=100`,
        200,
      )
      const memRecs = await expectJson<RecordsListResponse>(
        jiaClient,
        'GET',
        `/records?folderId=${projMemId}&limit=100`,
        200,
      )
      const ac06ImmediateProjection = projectAc06ObservedItems({
        sourceId: ac06SourceId,
        expectedSourceVersion: 1,
        projCatId,
        projMemId,
        projCatFolderRecordIds: catRecs.items.map((r) => r.recordId),
        projMemFolderRecordIds: memRecs.items.map((r) => r.recordId),
        projCatDistinctRunCount: catRecs.distinctRunCount,
        projMemDistinctRunCount: memRecs.distinctRunCount,
        projCatNextCursor: catRecs.nextCursor,
        projMemNextCursor: memRecs.nextCursor,
        expA1Id,
        discA1Id,
        expB1Id,
        apptB1Id,
        recordsById: {
          [expA1Now.recordId]: expA1Now,
          [discA1Now.recordId]: discA1Now,
          [expB1Now.recordId]: expB1Now,
          [apptB1Now.recordId]: apptB1Now,
        },
      })
      assert.equal(ac06ImmediateProjection.ok, true, ac06ImmediateProjection.errors.join('; '))
    }, { owner: 'Integration' })

    // =========================================================================
    // PHASE 6: AC07 — Cross-Midnight, Next-Day Return, Day-Only, Undated, Invalid Date
    // =========================================================================
    await runCheck('AC07', 'Cross-midnight run, next-day return with F1/F2, day-only, unknown-date undated queue & search, 2025-02-29 rejected', async () => {
      const topicRes = await jiaClient.sendRaw(
        'POST',
        '/folders',
        { action: 'create', kind: 'project', label: 'AC07-跨午夜实验专题' },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(topicRes.status, 200)
      const topicFolder = topicRes.json<Folder>()

      const crossRecRes = await jiaClient.sendRaw(
        'POST',
        '/records',
        {
          kind: 'experiment',
          execution: 'ended',
          confirmExecution: true,
          body: 'AC07 跨午夜电解实验 23:40 开始',
          occurred: { localDate: '2026-12-22', localTime: '23:40', zone: '+08:00', precision: 'minute' },
        },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(crossRecRes.status, 201)
      const crossRec = crossRecRes.json<RecordReceipt>()

      // Append next-day return event referencing external F1 & F2.
      const returnRes = await jiaClient.sendRaw(
        'PATCH',
        `/records/${crossRec.recordId}`,
        {
          baseVersion: 1,
          reason: '次日回传外部核磁数据位置',
          changes: {
            event: {
              kind: 'return',
              occurred: { localDate: '2026-12-23', localTime: '10:15', zone: '+08:00', precision: 'minute' },
              body: '次日回传 NMR_L18 外部数据 F1/F2',
              sourceRefs: [
                { sourceId: f1SourceId, version: 1 },
                { sourceId: f2SourceId, version: 1 },
              ],
            },
          },
        },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(returnRes.status, 200)

      const dayOnlyRes = await jiaClient.sendRaw(
        'POST',
        '/records',
        {
          kind: 'observation',
          body: 'AC07 仅知发生日期观察记录',
          occurred: { localDate: '2026-12-22', precision: 'day' },
        },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(dayOnlyRes.status, 201)
      const dayOnlyRec = dayOnlyRes.json<RecordReceipt>()

      const undatedRes = await jiaClient.sendRaw(
        'POST',
        '/records',
        {
          kind: 'note',
          body: 'AC07 日期待补老手稿摘录（绝不编造发生日）',
          occurred: { localDate: null, precision: 'unknown' },
        },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(undatedRes.status, 201)
      const undatedRec = undatedRes.json<RecordReceipt>()

      const linkTopic = await jiaClient.sendRaw(
        'POST',
        '/folders',
        {
          action: 'link',
          id: topicFolder.id,
          baseVersion: 1,
          recordIds: [crossRec.recordId, dayOnlyRec.recordId, undatedRec.recordId],
        },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(linkTopic.status, 200)

      const calRes = await jiaClient.sendRaw(
        'GET',
        `/calendar?from=2026-12-01&to=2026-12-31&includeUndated=true&topicFolderId=${topicFolder.id}`,
      )
      assert.equal(calRes.status, 200)
      const cal = calRes.json<CatalogCalendarResponse>()

      const dec22 = cal.entriesByDate['2026-12-22'] ?? []
      const dec23 = cal.entriesByDate['2026-12-23'] ?? []
      assert(dec22.some((e) => e.recordId === crossRec.recordId && e.countsAsRun === true && !e.isCrossDayEvent))
      assert(dec22.some((e) => e.recordId === dayOnlyRec.recordId && e.occurred.precision === 'day'))
      assert(
        dec23.some(
          (e) =>
            e.recordId === crossRec.recordId &&
            e.entryKind === 'return_event' &&
            e.isCrossDayEvent === true &&
            e.countsAsRun === false &&
            e.originDate === '2026-12-22',
        ),
      )
      assert.equal(cal.distinctRunCount, 1)
      assert.equal(cal.daySummaries['2026-12-22']?.distinctRunCount, 1)
      assert.equal(cal.daySummaries['2026-12-23']?.distinctRunCount, 0)

      assert(
        cal.undatedItems.some(
          (item) =>
            item.recordId === undatedRec.recordId &&
            item.occurred.localDate === null &&
            item.occurred.precision === 'unknown',
        ),
      )
      for (const bucket of Object.values(cal.entriesByDate)) {
        assert(!bucket.some((e) => e.recordId === undatedRec.recordId))
      }

      const findUndated = await jiaClient.sendRaw('POST', '/search', {
        query: '日期待补老手稿摘录',
      })
      assert.equal(findUndated.status, 200)
      assert(findUndated.json<CatalogSearchResponse>().items.some((hit) => hit.id === undatedRec.recordId))

      // Invalid leap date 2025-02-29 must be rejected (400) on both record creation and calendar query.
      const invalidRecDate = await jiaClient.sendRaw(
        'POST',
        '/records',
        {
          kind: 'note',
          body: '非法日期',
          occurred: { localDate: '2025-02-29', precision: 'day' },
        },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(invalidRecDate.status, 400)

      const invalidCalDate = await jiaClient.sendRaw('GET', '/calendar?from=2025-02-29&to=2025-03-01')
      assert.equal(invalidCalDate.status, 400)
    }, { owner: 'Antigravity' })

    // =========================================================================
    // PHASE 7: AC08 — Multi-Folder Link/Unlink/Remove/Move, Non-OCR, #tag, Same-Name [1,3], Cursor Isolation
    // =========================================================================
    let sameThreeSourceId = ''

    await runCheck('AC08', 'Multi-folder link/unlink, stale baseVersion 409, folder remove preserves record, atomic /folders/move', async () => {
      const mkFolder = async (kind: Folder['kind'], label: string): Promise<Folder> => {
        const res = await jiaClient.sendRaw(
          'POST',
          '/folders',
          { action: 'create', kind, label },
          { idempotencyKey: randomUUID() },
        )
        assert.equal(res.status, 200)
        return res.json<Folder>()
      }

      const recRes = await jiaClient.sendRaw(
        'POST',
        '/records',
        { kind: 'note', body: 'AC08 多目录归属与移动验证记录' },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(recRes.status, 201)
      const recId = recRes.json<RecordReceipt>().recordId

      const dir1 = await mkFolder('folder', 'AC08-目录一')
      const dir2 = await mkFolder('folder', 'AC08-目录二')
      const dir3 = await mkFolder('folder', 'AC08-目标目录三')

      const link1 = await jiaClient.sendRaw(
        'POST',
        '/folders',
        { action: 'link', id: dir1.id, baseVersion: 1, recordIds: [recId] },
        { idempotencyKey: randomUUID() },
      )
      const link2 = await jiaClient.sendRaw(
        'POST',
        '/folders',
        { action: 'link', id: dir2.id, baseVersion: 1, recordIds: [recId] },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(link1.status, 200)
      assert.equal(link2.status, 200)

      // Unlink from dir2 — record stays in dir1 and global /records.
      const unlink2 = await jiaClient.sendRaw(
        'POST',
        '/folders',
        { action: 'unlink', id: dir2.id, baseVersion: 2, recordIds: [recId] },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(unlink2.status, 200)

      const inDir1 = await expectJson<RecordsListResponse>(jiaClient, 'GET', `/records?folderId=${dir1.id}`, 200)
      assert(inDir1.items.some((r) => r.recordId === recId))

      // Stale baseVersion on folder mutation -> 409 VERSION_CONFLICT.
      const staleFolder = await jiaClient.sendRaw(
        'POST',
        '/folders',
        { action: 'link', id: dir2.id, baseVersion: 1, recordIds: [recId] },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(staleFolder.status, 409)
      assert.equal(staleFolder.json<ErrorEnvelope>().error?.code, 'VERSION_CONFLICT')

      // Atomic move from dir1 (v2) to dir3 (v1).
      const movedRes = await jiaClient.sendRaw(
        'POST',
        '/folders/move',
        {
          recordId: recId,
          fromFolderId: dir1.id,
          fromBaseVersion: 2,
          toFolderId: dir3.id,
          toBaseVersion: 1,
        },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(movedRes.status, 200)
      const moved = movedRes.json<MoveRecordBetweenFoldersResult>()
      assert.equal(moved.moved, true)
      assert.deepEqual(moved.fromFolder.recordIds, [])
      assert.deepEqual(moved.toFolder.recordIds, [recId])

      // Removing dir3 leaves the record intact in global /records.
      const remove3 = await jiaClient.sendRaw(
        'POST',
        '/folders',
        { action: 'remove', id: dir3.id, baseVersion: moved.toFolder.version, recordIds: [recId] },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(remove3.status, 200)
      const survived = await jiaClient.sendRaw('GET', `/records/${recId}`)
      assert.equal(survived.status, 200)
    }, { owner: 'Antigravity' })

    await runCheck('AC08', 'Search unfiled remainder, non-OCR image, #tag strict kind=tag, same-name [1,3] ambiguity, and yi cursor rejection (400)', async () => {
      // Upload non-OCR image WITHOUT title so it classifies strictly as untranscribed_image.
      const nonOcrUpload = await createAndUploadManagedSource(jiaClient, [
        {
          localFileId: nonOcrPng.localFileId,
          name: nonOcrPng.filename,
          mediaType: nonOcrPng.mediaType,
          content: nonOcrPng.content,
        },
      ])

      const nonOcrSearch = await jiaClient.sendRaw('POST', '/search', {
        query: nonOcrPng.filename,
        filters: { untranscribedImagesOnly: true },
      })
      assert.equal(nonOcrSearch.status, 200)
      assert(
        nonOcrSearch
          .json<CatalogSearchResponse>()
          .items.some((hit) => hit.id === nonOcrUpload.receipt.sourceId && hit.unTranscribed === true),
      )

      // Search unfiled remainder from AC06.
      const remSearch = await jiaClient.sendRaw('POST', '/search', {
        query: '双课题记录本原始母页',
      })
      assert.equal(remSearch.status, 200)
      assert(remSearch.json<CatalogSearchResponse>().items.some((hit) => hit.id === ac06ParentId))

      // #tag only matches kind === 'tag' folders, never kind === 'folder' with same label.
      const folderNamedTag = await expectJson<Folder>(
        jiaClient,
        'POST',
        '/folders',
        200,
        { action: 'create', kind: 'folder', label: '电化学专签' },
        { idempotencyKey: randomUUID() },
      )
      const realTag = await expectJson<Folder>(
        jiaClient,
        'POST',
        '/folders',
        200,
        { action: 'create', kind: 'tag', label: '电化学专签' },
        { idempotencyKey: randomUUID() },
      )

      const recFolderOnly = await expectJson<RecordReceipt>(
        jiaClient,
        'POST',
        '/records',
        201,
        { kind: 'note', body: '仅归属同名普通目录的对照记录' },
        { idempotencyKey: randomUUID() },
      )
      const recRealTag = await expectJson<RecordReceipt>(
        jiaClient,
        'POST',
        '/records',
        201,
        { kind: 'note', body: '归属真实标签的记录' },
        { idempotencyKey: randomUUID() },
      )

      const linkFolderTagRes = await jiaClient.sendRaw(
        'POST',
        '/folders',
        { action: 'link', id: folderNamedTag.id, baseVersion: 1, recordIds: [recFolderOnly.recordId] },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(linkFolderTagRes.status, 200)
      const linkRealTagRes = await jiaClient.sendRaw(
        'POST',
        '/folders',
        { action: 'link', id: realTag.id, baseVersion: 1, recordIds: [recRealTag.recordId] },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(linkRealTagRes.status, 200)

      const tagSearch = await jiaClient.sendRaw('POST', '/search', {
        query: '#电化学专签',
        mode: 'smart',
      })
      assert.equal(tagSearch.status, 200)
      const tagHits = tagSearch.json<CatalogSearchResponse>().items
      assert(tagHits.some((hit) => hit.id === recRealTag.recordId))
      assert(!tagHits.some((hit) => hit.id === recFolderOnly.recordId))

      // 3-page [same.png, other.png, same.png] preserves page ambiguity [1, 3].
      const [png1, png3] = a14Matrix.sameNamePair
      const threePage = await createAndUploadManagedSource(jiaClient, [
        { localFileId: randomUUID(), name: 'same.png', mediaType: 'image/png', content: png1.content },
        { localFileId: randomUUID(), name: 'other.png', mediaType: 'image/png', content: nonOcrPng.content },
        { localFileId: randomUUID(), name: 'same.png', mediaType: 'image/png', content: png3.content },
      ])
      sameThreeSourceId = threePage.receipt.sourceId

      const ambigSearch = await jiaClient.sendRaw('POST', '/search', { query: 'same.png' })
      assert.equal(ambigSearch.status, 200)
      const ambigHit = ambigSearch
        .json<CatalogSearchResponse>()
        .items.find((hit) => hit.id === sameThreeSourceId)
      assert(ambigHit && ambigHit.sourceRefs)
      const pages = ambigHit.sourceRefs.map((ref) =>
        ref.locator?.kind === 'page' ? ref.locator.page : -1,
      )
      assert.deepEqual(pages, [1, 3])

      // Cross-account search returns 0 hits and rejects jia's signed cursor (400).
      const jiaPage1 = await jiaClient.sendRaw('POST', '/search', { query: '', limit: 1 })
      assert.equal(jiaPage1.status, 200)
      const jiaCursor = jiaPage1.json<CatalogSearchResponse>().nextCursor
      assert(typeof jiaCursor === 'string' && jiaCursor.length > 0)

      const yiSearch = await yiClient.sendRaw('POST', '/search', { query: 'same.png' })
      assert.equal(yiSearch.status, 200)
      assert.equal(yiSearch.json<CatalogSearchResponse>().items.length, 0)

      const yiStolenCursor = await yiClient.sendRaw('POST', '/search', {
        query: '',
        cursor: jiaCursor,
        limit: 1,
      })
      assert.equal(yiStolenCursor.status, 400)
    }, { owner: 'Antigravity' })

    // =========================================================================
    // PHASE 8: AC09 — AI-Off Enforcement, Workflows, Snapshot Immutability, Exports, Missing Attachment Guard
    // =========================================================================
    let shortestProjectId = ''
    let shortestExp1Id = ''
    let shortestExp2Id = ''
    let shortestDisc1Id = ''
    let shortestWfId = ''
    let shortestExportResultId = ''
    let shortestExportPreviewId = ''
    let shortestExportSnapshotId = ''
    let shortestExportMarkdown = ''
    let shortestExportBytes = 0
    let shortestExportSha256 = ''
    let shortestPreviewDistinctRuns = 0
    let shortestPreviewRecordCount = 0

    let ac06ExportResultId = ''
    let ac06ExportMarkdown = ''
    let ac06ExportBytes = 0
    let ac06ExportSha256 = ''
    let ac06PreviewDistinctRuns = 0
    let ac06PreviewRecordCount = 0

    await runCheck('AC09', 'session.aiEnabled === false and PATCH /preferences with aiEnabled:true rejected (400)', async () => {
      const sess = await expectJson<Session>(jiaClient, 'GET', '/session', 200)
      assert.equal(sess.aiEnabled, false)

      const prefs = await expectJson<Preferences>(jiaClient, 'GET', '/preferences', 200)
      assert.equal(prefs.aiEnabled, false)
      assert.equal(prefs.textModelId, null)
      assert.equal(prefs.visionModelId, null)

      const enableAi = await jiaClient.sendRaw(
        'PATCH',
        '/preferences',
        { baseVersion: prefs.version, aiEnabled: true },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(enableAi.status, 400)

      const setModel = await jiaClient.sendRaw(
        'PATCH',
        '/preferences',
        { baseVersion: prefs.version, textModelId: 'synthetic-model-id' },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(setModel.status, 400)
    }, { owner: 'Codex' })

    await runCheck('AC09', 'Workflow assembly, step reorder & repeat ref (distinctRuns===2), snapshot immutability, Markdown export parity & guessed ID 404', async () => {
      // Build shortest-path 3 items (2 ended experiments + 1 discussion) in 1 project tracing to shortestPhotoSourceId.
      const shortestProj = await expectJson<Folder>(
        jiaClient,
        'POST',
        '/folders',
        200,
        { action: 'create', kind: 'project', label: 'PROJ-SHORTEST' },
        { idempotencyKey: randomUUID() },
      )
      shortestProjectId = shortestProj.id

      const mkRec = async (body: object): Promise<RecordReceipt> => {
        const res = await jiaClient.sendRaw('POST', '/records', body, { idempotencyKey: randomUUID() })
        assert.equal(res.status, 201)
        return res.json<RecordReceipt>()
      }

      const sExp1 = await mkRec({
        kind: 'experiment',
        execution: 'ended',
        confirmExecution: true,
        body: '恒电位电解初测 #1（−1.40 V vs Ag/AgCl）',
        occurred: { localDate: '2026-12-22', localTime: '14:10', zone: '+08:00', precision: 'minute' },
        sourceRefs: [
          {
            sourceId: shortestPhotoSourceId,
            version: 1,
            locator: { kind: 'region', page: 1, x: 0.05, y: 0.18, w: 0.9, h: 0.24 },
          },
        ],
      })
      const sExp2 = await mkRec({
        kind: 'experiment',
        execution: 'ended',
        confirmExecution: true,
        body: '恒电位电解复测 #2（−1.40 V vs Ag/AgCl）',
        occurred: { localDate: '2026-12-22', localTime: '17:30', zone: '+08:00', precision: 'minute' },
        sourceRefs: [
          {
            sourceId: shortestPhotoSourceId,
            version: 1,
            locator: { kind: 'region', page: 1, x: 0.05, y: 0.44, w: 0.9, h: 0.24 },
          },
        ],
      })
      const sDisc1 = await mkRec({
        kind: 'discussion',
        body: '气泡成因与电极表面状态讨论（不计入运行次数）',
        occurred: { localDate: '2026-12-22', precision: 'day' },
        sourceRefs: [
          {
            sourceId: shortestPhotoSourceId,
            version: 1,
            locator: { kind: 'region', page: 1, x: 0.05, y: 0.7, w: 0.9, h: 0.22 },
          },
        ],
      })
      assert(sExp1.runId && sExp2.runId && sExp1.runId !== sExp2.runId)
      assert.equal(sDisc1.runId, undefined)
      shortestExp1Id = sExp1.recordId
      shortestExp2Id = sExp2.recordId
      shortestDisc1Id = sDisc1.recordId

      const linkShortestRes = await jiaClient.sendRaw(
        'POST',
        '/folders',
        {
          action: 'link',
          id: shortestProjectId,
          baseVersion: 1,
          recordIds: [shortestExp1Id, shortestExp2Id, shortestDisc1Id],
        },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(linkShortestRes.status, 200)

      const step1Id = randomUUID()
      const step2Id = randomUUID()
      const step3Id = randomUUID()
      const step4Id = randomUUID()

      const wfV1Input: CreateWorkflow = {
        question: '最短首条路径恒电位电解过程核对（无 AI）',
        title: '首次手工过程导出（无 AI）',
        steps: [
          {
            id: step1Id,
            order: 1,
            action: '首次恒电位电解',
            state: 'done',
            input: 'Ti/TiOx 电极片',
            parameters: '−1.40 V vs Ag/AgCl, pH 2.5',
            output: '初测电流曲线与手写记录页',
            next: '进入复测对照',
            recordRefs: [{ recordId: shortestExp1Id, version: 1 }],
          },
          {
            id: step2Id,
            order: 2,
            action: '复测恒电位电解',
            state: 'done',
            input: '同批次电解液',
            parameters: '−1.40 V vs Ag/AgCl',
            output: '复测稳定记录',
            recordRefs: [{ recordId: shortestExp2Id, version: 1 }],
          },
          {
            id: step3Id,
            order: 3,
            action: '气泡成因与电极表面讨论',
            state: 'done',
            decision: '待补充后续表征数据',
            recordRefs: [{ recordId: shortestDisc1Id, version: 1 }],
          },
        ],
        todos: ['待补充后续样品检测数据'],
      }

      const wfCreateRes = await jiaClient.sendRaw('POST', '/workflows', wfV1Input, {
        idempotencyKey: randomUUID(),
      })
      assert.equal(wfCreateRes.status, 201)
      const wfV1 = wfCreateRes.json<WorkflowReceipt>()
      shortestWfId = wfV1.workflowId

      // Reorder steps AND repeat shortestExp1 reference in a 4th review step -> distinctRuns must stay 2!
      const wfV2Input: CreateWorkflow = {
        ...wfV1Input,
        steps: [
          { ...wfV1Input.steps[1]!, order: 1 },
          { ...wfV1Input.steps[0]!, order: 2 },
          { ...wfV1Input.steps[2]!, order: 3 },
          {
            id: step4Id,
            order: 4,
            action: '重复引用初测记录以核对基线',
            state: 'done',
            reason: '展示顺序重排与重复引用不得增加运行计数',
            recordRefs: [{ recordId: shortestExp1Id, version: 1 }],
          },
        ],
      }
      const wfPatchRes = await jiaClient.sendRaw(
        'PATCH',
        `/workflows/${shortestWfId}`,
        { baseVersion: 1, changes: wfV2Input },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(wfPatchRes.status, 200)
      assert.equal(wfPatchRes.json<WorkflowReceipt>().version, 2)

      // Edit shortestExp1 AFTER pinning v1 in workflow v2 — pinned snapshot must stay immutable!
      const postPinMarker = '导出后追加内容绝不得渗入已固定快照'
      const postPinEdit = await jiaClient.sendRaw(
        'PATCH',
        `/records/${shortestExp1Id}`,
        { baseVersion: 1, changes: { body: `恒电位电解初测 #1 · ${postPinMarker}` } },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(postPinEdit.status, 200)

      const previewRes = await jiaClient.sendRaw(
        'POST',
        '/exports/preview',
        {
          kind: 'workflow',
          targets: [shortestWfId],
          versions: [2],
          formats: ['markdown'],
          includeFileIds: [],
          excludeRefs: [],
          redactions: [],
        },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(previewRes.status, 201)
      const preview = previewRes.json<MarkdownPreview>()
      assert.equal(preview.counts.distinctRuns, 2)
      assert.equal(preview.counts.records, 3)
      assert.equal(preview.counts.steps, 4)
      assert(!preview.markdown.includes(postPinMarker), 'Pinned workflow export leaked post-pin edit')
      assert(preview.markdown.includes('2026-12-22 14:10 \\+08:00'))
      assert(preview.markdown.includes('2026-12-22 17:30 \\+08:00'))
      shortestPreviewDistinctRuns = preview.counts.distinctRuns
      shortestPreviewRecordCount = preview.counts.records
      shortestExportPreviewId = preview.previewId
      shortestExportSnapshotId = preview.snapshotId

      const commitRes = await jiaClient.sendRaw(
        'POST',
        '/exports',
        { previewId: preview.previewId, allowMissing: false },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(commitRes.status, 201)
      const committed = commitRes.json<MarkdownResult>()
      assert.equal(committed.bytes, preview.bytes)
      assert.equal(committed.sha256, preview.sha256)
      shortestExportResultId = committed.resultId

      const dlRes = await jiaClient.sendRaw('GET', `/exports/${shortestExportResultId}/download`)
      assert.equal(dlRes.status, 200)
      assert.equal(dlRes.bytes.byteLength, preview.bytes)
      assert.equal(sha256Hex(dlRes.bytes), preview.sha256)
      shortestExportBytes = preview.bytes
      shortestExportSha256 = preview.sha256
      shortestExportMarkdown = dlRes.text()

      // Guessed previewId & snapshotId downloads must return 404.
      const guessPreview = await jiaClient.sendRaw('GET', `/exports/${shortestExportPreviewId}/download`)
      const guessSnapshot = await jiaClient.sendRaw('GET', `/exports/${shortestExportSnapshotId}/download`)
      assert.equal(guessPreview.status, 404)
      assert.equal(guessSnapshot.status, 404)

      // Also assemble and export AC06 4-item workflow for G02 dual-path evaluation.
      const [expA1Cur, discA1Cur, expB1Cur, apptB1Cur] = await Promise.all(
        [expA1Id, discA1Id, expB1Id, apptB1Id].map((rid) =>
          expectJson<RecordDetail>(jiaClient, 'GET', `/records/${rid}`, 200),
        ),
      )
      assert(expA1Cur && discA1Cur && expB1Cur && apptB1Cur)

      const ac06WfCreate = await jiaClient.sendRaw(
        'POST',
        '/workflows',
        {
          question: 'AC06 双课题四事项手工过程导出（无 AI）',
          title: 'AC06 双课题四事项过程导出',
          steps: [
            {
              id: randomUUID(),
              order: 1,
              action: '课题甲催化剂电极恒电位电解 EXP-A1',
              state: 'done',
              input: '催化剂电极与双课题原页',
              parameters: '09:30 +08:00, PROJ-CAT',
              output: 'EXP-A1 独立运行记录',
              next: '核对同页讨论记录',
              recordRefs: [{ recordId: expA1Cur.recordId, version: expA1Cur.version }],
            },
            {
              id: randomUUID(),
              order: 2,
              action: '课题甲过电位变化讨论 DISC-A1',
              state: 'done',
              recordRefs: [{ recordId: discA1Cur.recordId, version: discA1Cur.version }],
            },
            {
              id: randomUUID(),
              order: 3,
              action: '课题乙质子交换膜阻抗测试 EXP-B1',
              state: 'done',
              recordRefs: [{ recordId: expB1Cur.recordId, version: expB1Cur.version }],
            },
            {
              id: randomUUID(),
              order: 4,
              action: '课题乙仪器预约 APPT-B1',
              state: 'planned',
              next: '按预约机时前往复测并整理余段',
              recordRefs: [{ recordId: apptB1Cur.recordId, version: apptB1Cur.version }],
            },
          ],
          todos: ['按预约时间前往机时复核并处理余段记录'],
        } satisfies CreateWorkflow,
        { idempotencyKey: randomUUID() },
      )
      assert.equal(ac06WfCreate.status, 201)
      const ac06Wf = ac06WfCreate.json<WorkflowReceipt>()

      const ac06PrevRes = await jiaClient.sendRaw(
        'POST',
        '/exports/preview',
        {
          kind: 'workflow',
          targets: [ac06Wf.workflowId],
          versions: [1],
          formats: ['markdown'],
          includeFileIds: [],
          excludeRefs: [],
          redactions: [],
        },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(ac06PrevRes.status, 201)
      const ac06Prev = ac06PrevRes.json<MarkdownPreview>()
      assert.equal(ac06Prev.counts.distinctRuns, 2)
      assert.equal(ac06Prev.counts.records, 4)
      ac06PreviewDistinctRuns = ac06Prev.counts.distinctRuns
      ac06PreviewRecordCount = ac06Prev.counts.records

      const ac06Commit = await jiaClient.sendRaw(
        'POST',
        '/exports',
        { previewId: ac06Prev.previewId, allowMissing: false },
        { idempotencyKey: randomUUID() },
      )
      assert.equal(ac06Commit.status, 201)
      ac06ExportResultId = ac06Commit.json<MarkdownResult>().resultId

      const ac06Dl = await jiaClient.sendRaw('GET', `/exports/${ac06ExportResultId}/download`)
      assert.equal(ac06Dl.status, 200)
      assert.equal(ac06Dl.bytes.byteLength, ac06Prev.bytes)
      assert.equal(sha256Hex(ac06Dl.bytes), ac06Prev.sha256)
      ac06ExportBytes = ac06Prev.bytes
      ac06ExportSha256 = ac06Prev.sha256
      ac06ExportMarkdown = ac06Dl.text()
    }, { owner: 'Codex' })

    await runCheck('AC09', 'Missing attachment export rejects allowMissing:false with 409 ATTACHMENT_MISSING', async () => {
      const dispAsset = a14Matrix.sameNamePair[0]
      const dispSrc = await createAndUploadManagedSource(
        jiaClient,
        [
          {
            localFileId: randomUUID(),
            name: 'missing-attachment-probe.png',
            mediaType: 'image/png',
            content: dispAsset.content,
          },
        ],
        '缺失原件导出门控探针',
      )
      const dispFileId = dispSrc.receipt.files[0]!.fileId
      const dispRec = await expectJson<RecordReceipt>(
        jiaClient,
        'POST',
        '/records',
        201,
        {
          kind: 'note',
          body: '引用即将缺失的托管原件',
          sourceRefs: [{ sourceId: dispSrc.receipt.sourceId, version: 1 }],
        },
        { idempotencyKey: randomUUID() },
      )

      // Temporarily remove ONLY this disposable blob and restore in finally so jia's space stays uncorrupted.
      const dispBlobPath = join(storage.root, jiaSession.spaceId, dispFileId)
      const dispBlobBackup = await readFile(dispBlobPath)
      await unlink(dispBlobPath)
      try {
        const missPrevRes = await jiaClient.sendRaw(
          'POST',
          '/exports/preview',
          {
            kind: 'record',
            targets: [dispRec.recordId],
            versions: [1],
            formats: ['markdown'],
            includeFileIds: [],
            excludeRefs: [],
            redactions: [],
          },
          { idempotencyKey: randomUUID() },
        )
        assert.equal(missPrevRes.status, 201)
        const missPrev = missPrevRes.json<MarkdownPreview>()
        assert.equal(missPrev.missing, 1)

        const blockedExport = await jiaClient.sendRaw(
          'POST',
          '/exports',
          { previewId: missPrev.previewId, allowMissing: false },
          { idempotencyKey: randomUUID() },
        )
        assert.equal(blockedExport.status, 409)
        assert.equal(blockedExport.json<ErrorEnvelope>().error?.code, 'ATTACHMENT_MISSING')

        const allowedExport = await jiaClient.sendRaw(
          'POST',
          '/exports',
          { previewId: missPrev.previewId, allowMissing: true },
          { idempotencyKey: randomUUID() },
        )
        assert.equal(allowedExport.status, 201)
      } finally {
        await writeFile(dispBlobPath, dispBlobBackup)
      }
    }, { owner: 'Codex' })

    // =========================================================================
    // PHASE 9: AC02 — Paired Positive Controls vs yi Negative Probes, Mixed Auth 403, Same-Browser Switch
    // =========================================================================
    const shortestProbes: ObservedCrossAccountProbe[] = []
    const ac06Probes: ObservedCrossAccountProbe[] = []
    let yiBrowserCsrf = ''

    async function runDirectPairedProbe(params: {
      readonly probeId: string
      readonly path: string
      readonly alias: string
      readonly expectation: JiaDirectExpectation
      readonly forbiddenYiFragments?: readonly string[] | undefined
    }): Promise<ObservedCrossAccountProbe> {
      const jiaRes = await jiaClient.sendRaw('GET', params.path)
      const yiRes = await browserFetchResponse(yiPage, origin, 'GET', params.path)

      const verified = verifyDirectPairedProbeResponse({
        probeId: params.probeId,
        alias: params.alias,
        jiaStatus: jiaRes.status,
        jiaBytes: jiaRes.bytes,
        expectation: params.expectation,
        yiStatus: yiRes.status,
        yiBytes: yiRes.bytes,
        yiCacheControl: yiRes.cacheControl,
        yiCacheObservation: yiRes.cacheObservation,
        forbiddenYiFragments: params.forbiddenYiFragments,
      })
      assert.equal(verified.ok, true, `${params.probeId}: ${verified.errors.join('; ')}`)
      return verified.probe
    }

    async function runSearchPairedProbe(params: {
      readonly probeId: string
      readonly query: string
      readonly alias: string
      readonly expectedEntityIds: readonly string[]
      readonly expectedKind?: string | undefined
      readonly expectedSourceRefId?: string | undefined
      readonly forbiddenYiFragments?: readonly string[] | undefined
    }): Promise<ObservedCrossAccountProbe> {
      const jiaRes = await jiaClient.sendRaw('POST', '/search', { query: params.query })
      const yiRes = await browserFetchResponse(yiPage, origin, 'POST', '/search', {
        jsonBody: { query: params.query },
        csrfToken: yiBrowserCsrf,
      })

      const verified = verifySearchPairedProbeResponse({
        probeId: params.probeId,
        alias: params.alias,
        query: params.query,
        jiaStatus: jiaRes.status,
        jiaBytes: jiaRes.bytes,
        expectedEntityIds: params.expectedEntityIds,
        expectedKind: params.expectedKind,
        expectedSourceRefId: params.expectedSourceRefId,
        yiStatus: yiRes.status,
        yiBytes: yiRes.bytes,
        yiCacheControl: yiRes.cacheControl,
        yiCacheObservation: yiRes.cacheObservation,
        forbiddenYiFragments: params.forbiddenYiFragments,
      })
      assert.equal(verified.ok, true, `${params.probeId}: ${verified.errors.join('; ')}`)
      return verified.probe
    }

    await runCheck('AC02', 'Paired positive-control vs yi negative probes across every K2–K7 route, list endpoints, guessed IDs, and mixed Cookie/Bearer-header rejection (403)', async () => {
      // Log isolated yi-browser context in first so every yi probe performs real browser CacheStorage + ResourceTiming observation.
      await yiPage.goto(origin)
      await loginWeb(yiPage, yiCreds)
      await button(yiPage, '本机草稿').click()
      await yiPage.getByText('当前账号在此浏览器还没有草稿。').waitFor()
      yiBrowserCsrf = await yiPage.evaluate(async () => {
        const res = await fetch('/api/v1/session', { credentials: 'same-origin', cache: 'no-store' })
        if (!res.ok) throw new Error('YI_SESSION_READ_FAILED')
        return res.headers.get('x-csrf-token') ?? ''
      })
      assert(yiBrowserCsrf.length > 0, 'Expected non-empty X-CSRF-Token on yiPage')

      // Shortest-path paired probes required by G02 manifest (pushed individually).
      shortestProbes.push(
        await runDirectPairedProbe({
          probeId: 'shortest-yi-source-text',
          path: `/sources/${shortestTextSourceId}`,
          alias: 'source:shortest-text',
          expectation: {
            kind: 'source_detail',
            expectedSourceId: shortestTextSourceId,
            expectedSourceKind: 'text',
            expectedVersion: 1,
            expectedTextContains: '−1.40 V',
          },
          forbiddenYiFragments: [shortestTextSourceId, '−1.40 V', '合成离线快记'],
        }),
      )
      shortestProbes.push(
        await runSearchPairedProbe({
          probeId: 'shortest-yi-search-text',
          query: '−1.40 V',
          alias: 'source:shortest-text',
          expectedEntityIds: [shortestParentRecordId],
          expectedSourceRefId: shortestTextSourceId,
          forbiddenYiFragments: [shortestParentRecordId, shortestTextSourceId, '−1.40 V', '合成离线快记'],
        }),
      )
      shortestProbes.push(
        await runDirectPairedProbe({
          probeId: 'shortest-yi-source-photo',
          path: `/sources/${shortestPhotoSourceId}`,
          alias: 'source:shortest-photo',
          expectation: {
            kind: 'source_detail',
            expectedSourceId: shortestPhotoSourceId,
            expectedSourceKind: 'managed',
            expectedVersion: 1,
            expectedFileId: shortestPhotoFileId,
            expectedFileSha256: shortestPng.sha256,
          },
          forbiddenYiFragments: [shortestPhotoSourceId, shortestPhotoFileId, shortestPng.filename, shortestPng.sha256],
        }),
      )
      shortestProbes.push(
        await runDirectPairedProbe({
          probeId: 'shortest-yi-file-content',
          path: `/files/${shortestPhotoFileId}/content`,
          alias: 'file:shortest-photo',
          expectation: {
            kind: 'binary',
            expectedBytes: shortestPng.bytes,
            expectedSha256: shortestPng.sha256,
            expectedMediaMagic: 'png',
          },
          forbiddenYiFragments: [shortestPhotoFileId, shortestPng.filename, 'iVBORw0KGgo'],
        }),
      )
      shortestProbes.push(
        await runDirectPairedProbe({
          probeId: 'shortest-yi-file-thumbnail',
          path: `/files/${shortestPhotoFileId}/thumbnail`,
          alias: 'file:shortest-photo:thumbnail',
          expectation: {
            kind: 'binary',
            forbiddenSha256: shortestPng.sha256,
            expectedMediaMagic: 'jpeg',
          },
          forbiddenYiFragments: [shortestPhotoFileId, shortestPng.filename, 'iVBORw0KGgo'],
        }),
      )
      shortestProbes.push(
        await runDirectPairedProbe({
          probeId: 'shortest-yi-export-download',
          path: `/exports/${shortestExportResultId}/download`,
          alias: 'export:shortest',
          expectation: {
            kind: 'binary',
            expectedBytes: shortestExportBytes,
            expectedSha256: shortestExportSha256,
          },
          forbiddenYiFragments: [shortestExportResultId, '首次手工过程导出', '恒电位电解'],
        }),
      )

      // Additional direct route isolation checks: receipt, revisions, workflow
      await runDirectPairedProbe({
        probeId: 'extra-yi-source-receipt',
        path: `/sources/${shortestPhotoSourceId}/receipt`,
        alias: 'receipt:shortest-photo',
        expectation: {
          kind: 'source_receipt',
          expectedSourceId: shortestPhotoSourceId,
          expectedFileIds: [shortestPhotoFileId],
        },
        forbiddenYiFragments: [shortestPhotoSourceId, shortestPhotoFileId],
      })
      await runDirectPairedProbe({
        probeId: 'extra-yi-record-revisions',
        path: `/records/${ac05RecordId}/revisions`,
        alias: 'revisions:ac05',
        expectation: {
          kind: 'record_revisions',
          expectedRecordId: ac05RecordId,
          minCount: 4,
        },
        forbiddenYiFragments: [ac05RecordId, 'AC05 桌面端先行保存'],
      })
      await runDirectPairedProbe({
        probeId: 'extra-yi-workflow',
        path: `/workflows/${shortestWfId}`,
        alias: 'workflow:shortest',
        expectation: {
          kind: 'workflow_detail',
          expectedWorkflowId: shortestWfId,
          expectedVersion: 2,
        },
        forbiddenYiFragments: [shortestWfId, '首次手工过程导出'],
      })

      // AC06 paired probes required by G02 manifest (pushed individually).
      ac06Probes.push(
        await runDirectPairedProbe({
          probeId: 'ac06-yi-source',
          path: `/sources/${ac06SourceId}`,
          alias: 'source:ac06-page',
          expectation: {
            kind: 'source_detail',
            expectedSourceId: ac06SourceId,
            expectedSourceKind: 'managed',
            expectedVersion: 1,
            expectedFileId: ac06FileId,
            expectedFileSha256: ac06Png.sha256,
          },
          forbiddenYiFragments: [ac06SourceId, ac06FileId, ac06Png.filename, ac06Png.sha256],
        }),
      )
      ac06Probes.push(
        await runDirectPairedProbe({
          probeId: 'ac06-yi-record-exp-a1',
          path: `/records/${expA1Id}`,
          alias: 'EXP-A1',
          expectation: {
            kind: 'record_detail',
            expectedRecordId: expA1Id,
            expectedKind: 'experiment',
          },
          forbiddenYiFragments: [expA1Id, 'EXP-A1'],
        }),
      )
      ac06Probes.push(
        await runDirectPairedProbe({
          probeId: 'ac06-yi-file-content',
          path: `/files/${ac06FileId}/content`,
          alias: 'file:ac06-page',
          expectation: {
            kind: 'binary',
            expectedBytes: ac06Png.bytes,
            expectedSha256: ac06Png.sha256,
            expectedMediaMagic: 'png',
          },
          forbiddenYiFragments: [ac06FileId, ac06Png.filename, 'iVBORw0KGgo'],
        }),
      )
      ac06Probes.push(
        await runDirectPairedProbe({
          probeId: 'ac06-yi-export-download',
          path: `/exports/${ac06ExportResultId}/download`,
          alias: 'export:ac06',
          expectation: {
            kind: 'binary',
            expectedBytes: ac06ExportBytes,
            expectedSha256: ac06ExportSha256,
          },
          forbiddenYiFragments: [ac06ExportResultId, 'AC06 双课题四事项'],
        }),
      )
      ac06Probes.push(
        await runSearchPairedProbe({
          probeId: 'ac06-yi-search-exp-a1',
          query: 'EXP-A1',
          alias: 'EXP-A1',
          expectedEntityIds: [expA1Id],
          expectedKind: 'experiment',
          forbiddenYiFragments: [expA1Id, 'EXP-A1', '催化剂电极'],
        }),
      )

      // All yi list/calendar/catalog endpoints must return 0 items.
      const yiSources = await expectJson<SourcePage>(yiClient, 'GET', '/sources', 200)
      const yiRecords = await expectJson<RecordsListResponse>(yiClient, 'GET', '/records', 200)
      const yiFolders = await expectJson<FoldersListResponse>(yiClient, 'GET', '/folders', 200)
      const yiCatalog = await expectJson<CatalogRecordListResponse>(yiClient, 'GET', '/catalog/records', 200)
      const yiCalendar = await expectJson<CatalogCalendarResponse>(
        yiClient,
        'GET',
        '/calendar?from=2026-12-01&to=2026-12-31&includeUndated=true',
        200,
      )
      assert.equal(yiSources.items.length, 0)
      assert.equal(yiRecords.items.length, 0)
      assert.equal(yiFolders.items.length, 0)
      assert.equal(yiCatalog.items.length, 0)
      assert.equal(Object.keys(yiCalendar.entriesByDate).length, 0)
      assert.equal(yiCalendar.undatedItems.length, 0)

      // yi guessed previewId / snapshotId downloads -> 404 strict error envelope.
      const yiGuessPreview = await yiClient.sendRaw('GET', `/exports/${shortestExportPreviewId}/download`)
      assert.equal(yiGuessPreview.status, 404)
      assert.equal(verifyStrictNotFoundEnvelope(yiGuessPreview.bytes, [shortestExportPreviewId]).ok, true)

      const yiGuessSnapshot = await yiClient.sendRaw('GET', `/exports/${shortestExportSnapshotId}/download`)
      assert.equal(yiGuessSnapshot.status, 404)
      assert.equal(verifyStrictNotFoundEnvelope(yiGuessSnapshot.bytes, [shortestExportSnapshotId]).ok, true)

      // Mixed Cookie + Bearer must return 403.
      const deviceClient = createHttpsClient(origin, tls.cert, auditor.recordUrl)
      const deviceRes = await deviceClient.sendRaw('POST', '/device-sessions', yiCreds, {
        omitOrigin: true,
        omitCookie: true,
        omitCsrf: true,
      })
      assert.equal(deviceRes.status, 201)
      const bearerToken = deviceRes.json<{ readonly token: string }>().token
      const mixedAuth = await jiaClient.sendRaw('GET', '/session', undefined, {
        bearer: bearerToken,
      })
      assert.equal(mixedAuth.status, 403)
    }, { owner: 'Codex', stepId: 'ac02_paired_probes' })

    await runCheck('AC02', 'Real same-browser account switch on jia-desktop isolates drafts, records, sources, and blob preview URL; jia re-login recovers draft', async () => {
      // 1. jia saves a local draft on jia-desktop.
      const switchDraftText = 'AC02 同浏览器切换账号保留草稿验证'
      await button(desktopPage, '录入').click()
      await desktopPage.locator('[data-capture-action="camera"]').click()
      await captureField(desktopPage).fill(switchDraftText)
      await button(desktopPage, '保存草稿').click()
      await desktopPage
        .getByTestId('workspace-status-notice')
        .filter({ hasText: '已收到本机草稿回执' })
        .waitFor()

      // 2. jia refreshes catalog sources cleanly (waiting on exact /sources + /calendar responses)
      // and opens an inline blob: image preview in CatalogWorkspace (全局查找 -> same.png -> 第 3 页).
      await button(desktopPage, '记录与日历').click()
      const catalog = desktopPage.getByTestId('catalog-workspace')
      await catalog.waitFor()
      await tab(desktopPage, '待整理与拆合').click()
      const refreshBtn = catalog.getByTestId('organize-refresh-btn')
      const refreshSourcesResp = desktopPage.waitForResponse(
        (res) =>
          new URL(res.url()).pathname === '/api/v1/sources' &&
          res.request().method() === 'GET' &&
          res.status() === 200,
      )
      const refreshCalendarResp = desktopPage.waitForResponse(
        (res) =>
          new URL(res.url()).pathname === '/api/v1/calendar' &&
          res.request().method() === 'GET' &&
          res.status() === 200,
      )
      await Promise.all([refreshSourcesResp, refreshCalendarResp, refreshBtn.click()])
      await catalog.locator('[data-testid="organize-refresh-btn"]:not([disabled])').waitFor()

      await tab(desktopPage, '全局查找').click()
      const searchBox = catalog.getByRole('searchbox')
      await searchBox.fill('same.png')
      const sameResp = desktopPage.waitForResponse((res) => {
        if (res.url() !== `${origin}/api/v1/search` || res.request().method() !== 'POST') return false
        const body = res.request().postDataJSON() as { readonly query?: string } | null
        return body?.query === 'same.png'
      })
      await searchBox.press('Enter')
      assert.equal((await sameResp).status(), 200)
      await catalog
        .locator(`[data-result-id="${sameThreeSourceId}"]`)
        .getByRole('button', { name: /查看原图|查看原件/ })
        .click()
      await catalog.getByTestId('organize-locator-notice').waitFor()
      assert.equal(await catalog.locator('img:visible').count(), 0)
      await catalog.getByRole('button', { name: /定位原件：第 3 页 · same\.png/ }).click()
      const previewImg = catalog.locator('img:visible').first()
      await previewImg.waitFor()
      await previewImg.evaluate(async (node) => (node as HTMLImageElement).decode())
      assert.equal(
        await previewImg.evaluate((node) => (node as HTMLImageElement).naturalWidth),
        10,
      )
      const jiaBlobUrl = await previewImg.evaluate((node) => (node as HTMLImageElement).currentSrc)
      assert(jiaBlobUrl.startsWith('blob:'), 'Expected blob: preview URL for jia')

      const canDecodeBlob = (url: string) =>
        desktopPage.evaluate(async (src) => {
          const img = new Image()
          img.src = src
          return img.decode().then(
            () => true,
            () => false,
          )
        }, url)

      assert.equal(await canDecodeBlob(jiaBlobUrl), true)

      // Positive controls on shared desktop BEFORE switching to yi (default browser caching so accidental cache reuse would trigger).
      const jiaSharedSourceCtrl = await browserFetchResponse(
        desktopPage,
        origin,
        'GET',
        `/sources/${shortestPhotoSourceId}`,
      )
      assert.equal(jiaSharedSourceCtrl.status, 200)
      const jiaSharedFileCtrl = await browserFetchResponse(
        desktopPage,
        origin,
        'GET',
        `/files/${shortestPhotoFileId}/content`,
      )
      assert.equal(jiaSharedFileCtrl.status, 200)

      // 3. jia clicks 保留草稿退出 -> blob URL becomes unreadable.
      await button(desktopPage, '保留草稿退出').click()
      await button(desktopPage, '登录').waitFor()
      assert.equal(await canDecodeBlob(jiaBlobUrl), false)

      // 4. yi logs into the EXACT SAME browser context.
      await loginWeb(desktopPage, yiCreds)

      // yi sees 0 jia drafts in 本机草稿.
      await button(desktopPage, '本机草稿').click()
      await desktopPage.getByText('当前账号在此浏览器还没有草稿。').waitFor()
      assert.equal(await desktopPage.getByRole('button', { name: /草稿 .*版本/ }).count(), 0)

      // yi sees 0 jia sources in 来源库.
      await button(desktopPage, '来源库').click()
      await desktopPage.getByText('本页暂无来源。').waitFor()

      // yi sees 0 jia records in 记录与日历.
      const yiCatalogResp = desktopPage.waitForResponse((res) =>
        res.url().startsWith(`${origin}/api/v1/catalog/records`),
      )
      await button(desktopPage, '记录与日历').click()
      await desktopPage.getByTestId('catalog-workspace').waitFor()
      assert.equal(((await (await yiCatalogResp).json()) as CatalogRecordListResponse).items.length, 0)

      // jia's blob URL remains unreadable under yi.
      assert.equal(await canDecodeBlob(jiaBlobUrl), false)

      // Shared-device cross-account probes (default browser caching + real CacheStorage/ResourceTiming + strict 404 envelope).
      const yiSharedSourceProbe = await browserFetchResponse(
        desktopPage,
        origin,
        'GET',
        `/sources/${shortestPhotoSourceId}`,
      )
      const sharedSourceVerified = verifyDirectPairedProbeResponse({
        probeId: 'shortest-yi-shared-device-source-photo',
        alias: 'source:shortest-photo',
        jiaStatus: jiaSharedSourceCtrl.status,
        jiaBytes: jiaSharedSourceCtrl.bytes,
        expectation: {
          kind: 'source_detail',
          expectedSourceId: shortestPhotoSourceId,
          expectedSourceKind: 'managed',
          expectedVersion: 1,
          expectedFileId: shortestPhotoFileId,
          expectedFileSha256: shortestPng.sha256,
        },
        yiStatus: yiSharedSourceProbe.status,
        yiBytes: yiSharedSourceProbe.bytes,
        yiCacheControl: yiSharedSourceProbe.cacheControl,
        yiCacheObservation: yiSharedSourceProbe.cacheObservation,
        forbiddenYiFragments: [shortestPhotoSourceId, shortestPhotoFileId, shortestPng.filename, shortestPng.sha256],
      })
      assert.equal(sharedSourceVerified.ok, true, sharedSourceVerified.errors.join('; '))
      shortestProbes.push(sharedSourceVerified.probe)

      const yiSharedFileProbe = await browserFetchResponse(
        desktopPage,
        origin,
        'GET',
        `/files/${shortestPhotoFileId}/content`,
      )
      const sharedFileVerified = verifyDirectPairedProbeResponse({
        probeId: 'shortest-yi-shared-device-file-content',
        alias: 'file:shortest-photo',
        jiaStatus: jiaSharedFileCtrl.status,
        jiaBytes: jiaSharedFileCtrl.bytes,
        expectation: {
          kind: 'binary',
          expectedBytes: shortestPng.bytes,
          expectedSha256: shortestPng.sha256,
          expectedMediaMagic: 'png',
        },
        yiStatus: yiSharedFileProbe.status,
        yiBytes: yiSharedFileProbe.bytes,
        yiCacheControl: yiSharedFileProbe.cacheControl,
        yiCacheObservation: yiSharedFileProbe.cacheObservation,
        forbiddenYiFragments: [shortestPhotoFileId, shortestPng.filename],
      })
      assert.equal(sharedFileVerified.ok, true, sharedFileVerified.errors.join('; '))
      shortestProbes.push(sharedFileVerified.probe)

      // Confirm separate yi-browser isolated context still sees empty workspace.
      if (!yiPage.url().startsWith(origin)) {
        await yiPage.goto(origin)
        await loginWeb(yiPage, yiCreds)
      }
      await button(yiPage, '本机草稿').click()
      await yiPage.getByText('当前账号在此浏览器还没有草稿。').waitFor()

      // 5. yi logs out; jia re-logs in and confirms preserved draft is recoverable.
      await button(desktopPage, '保留草稿退出').click()
      await button(desktopPage, '登录').waitFor()
      await loginWeb(desktopPage, jiaCreds)
      await button(desktopPage, '本机草稿').click()
      await desktopPage.getByRole('button', { name: /草稿 .*版本/ }).first().click()
      assert.equal(await captureField(desktopPage).inputValue(), switchDraftText)
    }, { owner: 'Codex', stepId: 'ac02_shared_browser_switch' })

    // =========================================================================
    // PHASE 10: G02 Dual-Path Offline Manifest Evaluation + Scoped Network Audit
    // =========================================================================
    await runCheck('AC09', 'G02 dual-path evaluation (shortestPath + ac06Path) with verified /records?folderId membership and observed-scope zero-AI audit', async () => {
      const preDualAudit = auditor.getAudit()
      const preDualVerdict = evaluateFinalNetworkAudit({
        audit: preDualAudit,
        scope: LIVE_NETWORK_OBSERVATION_SCOPE,
        stepId: 'ac09_pre_dual_network_audit',
      })
      assert.equal(preDualVerdict.ok, true, preDualVerdict.errors.join('; '))
      assert.equal(pageErrorStats.total, 0, `Browser pageerror count=${pageErrorStats.total}`)

      const [
        shortestParentFinal,
        sExp1Final,
        sExp2Final,
        sDisc1Final,
        shortestFolderList,
        ac06ParentFinal,
        expA1Final,
        discA1Final,
        expB1Final,
        apptB1Final,
        projCatFinalList,
        projMemFinalList,
      ] = await Promise.all([
        expectJson<RecordDetail>(jiaClient, 'GET', `/records/${shortestParentRecordId}`, 200),
        expectJson<RecordDetail>(jiaClient, 'GET', `/records/${shortestExp1Id}`, 200),
        expectJson<RecordDetail>(jiaClient, 'GET', `/records/${shortestExp2Id}`, 200),
        expectJson<RecordDetail>(jiaClient, 'GET', `/records/${shortestDisc1Id}`, 200),
        expectJson<RecordsListResponse>(jiaClient, 'GET', `/records?folderId=${shortestProjectId}&limit=100`, 200),
        expectJson<RecordDetail>(jiaClient, 'GET', `/records/${ac06ParentId}`, 200),
        expectJson<RecordDetail>(jiaClient, 'GET', `/records/${expA1Id}`, 200),
        expectJson<RecordDetail>(jiaClient, 'GET', `/records/${discA1Id}`, 200),
        expectJson<RecordDetail>(jiaClient, 'GET', `/records/${expB1Id}`, 200),
        expectJson<RecordDetail>(jiaClient, 'GET', `/records/${apptB1Id}`, 200),
        expectJson<RecordsListResponse>(jiaClient, 'GET', `/records?folderId=${projCatId}&limit=100`, 200),
        expectJson<RecordsListResponse>(jiaClient, 'GET', `/records?folderId=${projMemId}&limit=100`, 200),
      ])
      assert(sExp1Final.runId && sExp2Final.runId && sExp1Final.runId !== sExp2Final.runId)
      assert.equal(sExp1Final.kind, 'experiment')
      assert.equal(sExp2Final.kind, 'experiment')
      assert.equal(sDisc1Final.kind, 'discussion')
      assert.equal(sDisc1Final.runId, undefined)

      // Verify actual shortestProjectId /records?folderId membership before projecting to G02.
      assert.equal(shortestFolderList.nextCursor, null)
      assert.equal(shortestFolderList.distinctRunCount, 2)
      const shortestFolderIds = new Set(shortestFolderList.items.map((r) => r.recordId))
      assert.equal(shortestFolderIds.size, 3)
      assert(
        shortestFolderIds.has(shortestExp1Id) &&
          shortestFolderIds.has(shortestExp2Id) &&
          shortestFolderIds.has(shortestDisc1Id),
        'PROJ-SHORTEST /records?folderId membership mismatch',
      )

      // Verify actual PROJ-CAT / PROJ-MEM /records?folderId membership AND actual reservation kind/execution before projecting to G02.
      const ac06Projection = projectAc06ObservedItems({
        sourceId: ac06SourceId,
        expectedSourceVersion: 1,
        projCatId,
        projMemId,
        projCatFolderRecordIds: projCatFinalList.items.map((r) => r.recordId),
        projMemFolderRecordIds: projMemFinalList.items.map((r) => r.recordId),
        projCatDistinctRunCount: projCatFinalList.distinctRunCount,
        projMemDistinctRunCount: projMemFinalList.distinctRunCount,
        projCatNextCursor: projCatFinalList.nextCursor,
        projMemNextCursor: projMemFinalList.nextCursor,
        expA1Id,
        discA1Id,
        expB1Id,
        apptB1Id,
        recordsById: {
          [expA1Final.recordId]: expA1Final,
          [discA1Final.recordId]: discA1Final,
          [expB1Final.recordId]: expB1Final,
          [apptB1Final.recordId]: apptB1Final,
        },
      })
      assert.equal(ac06Projection.ok, true, ac06Projection.errors.join('; '))

      const tracesToSource = (rec: RecordDetail, sourceId: string): boolean =>
        rec.sourceRefs.some((ref) => ref.sourceId === sourceId && ref.version === 1)

      const shortestDistinctSources = new Set(
        shortestParentFinal.sourceRefs.map((ref) => ref.sourceId),
      )
      const ac06DistinctSources = new Set(
        [expA1Final, discA1Final, expB1Final, apptB1Final].flatMap((rec) =>
          rec.sourceRefs.map((ref) => ref.sourceId),
        ),
      )

      const postReadsAudit = auditor.getAudit()

      const shortestObserved: ObservedPathRun = {
        scenarioId: 'shortest-first-path',
        items: [
          {
            id: sExp1Final.recordId,
            kind: 'experiment',
            projectId: shortestProjectId,
            executionStatus: sExp1Final.execution,
            runId: sExp1Final.runId,
            tracesToOriginalSource: tracesToSource(sExp1Final, shortestPhotoSourceId),
          },
          {
            id: sExp2Final.recordId,
            kind: 'experiment',
            projectId: shortestProjectId,
            executionStatus: sExp2Final.execution,
            runId: sExp2Final.runId,
            tracesToOriginalSource: tracesToSource(sExp2Final, shortestPhotoSourceId),
          },
          {
            id: sDisc1Final.recordId,
            kind: 'discussion',
            projectId: shortestProjectId,
            runId: sDisc1Final.runId ?? null,
            tracesToOriginalSource: tracesToSource(sDisc1Final, shortestPhotoSourceId),
          },
        ],
        reportedDistinctRunCount: shortestPreviewDistinctRuns,
        projectIds: [shortestProjectId],
        sourceCount: shortestDistinctSources.size,
        managedFiles: [
          {
            id: shortestPng.assetId,
            filename: shortestPng.filename,
            bytes: shortestDownloadedOriginalBytes.byteLength,
            sha256: sha256Hex(shortestDownloadedOriginalBytes),
            isThumbnail: false,
            availability: 'managed_stored',
          },
        ],
        externalFileIds: [],
        remainderFragmentPreserved: shortestParentFinal.body === shortestCaptureText,
        aiNetworkCallCount: postReadsAudit.aiNetworkCallCount,
        outboundHosts: postReadsAudit.outboundHosts,
        exportSelectedItemCount: shortestPreviewRecordCount,
        exportMarkdownText: shortestExportMarkdown,
        crossAccountProbes: shortestProbes,
        saveStatesObserved: shortestSaveTracker.getStates(),
      }

      const ac06Observed: ObservedPathRun = {
        scenarioId: 'ac06-two-projects-four-items',
        items: ac06Projection.items,
        reportedDistinctRunCount: ac06PreviewDistinctRuns,
        projectIds: ac06Projection.projectIds,
        sourceCount: ac06DistinctSources.size,
        managedFiles: [
          {
            id: ac06Png.assetId,
            filename: ac06Png.filename,
            bytes: ac06DownloadedBytes.byteLength,
            sha256: sha256Hex(ac06DownloadedBytes),
            isThumbnail: false,
            availability: 'managed_stored',
          },
        ],
        externalFileIds: [],
        remainderFragmentPreserved:
          ac06ParentFinal.filing === 'partial' && ac06ParentFinal.body.includes('余段待整理'),
        aiNetworkCallCount: postReadsAudit.aiNetworkCallCount,
        outboundHosts: postReadsAudit.outboundHosts,
        exportSelectedItemCount: ac06PreviewRecordCount,
        exportMarkdownText: ac06ExportMarkdown,
        crossAccountProbes: ac06Probes,
        saveStatesObserved: ac06SaveTracker.getStates(),
      }

      const dualEval = evaluateG09DualPathRuns({
        seed,
        shortestObserved,
        ac06Observed,
      })
      if (!dualEval.ok) {
        const msgs = [
          ...(dualEval.shortestResult?.violations ?? []).map((v) => `shortest:${v.code}@${v.path}`),
          ...(dualEval.ac06Result?.violations ?? []).map((v) => `ac06:${v.code}@${v.path}`),
        ]
        throw new Error(`G02_DUAL_PATH_FAILED:${msgs.length}`)
      }
      assert.equal(dualEval.issues.length, 0)
      assert.equal(manifest.aiEnabled, false)
    }, { owner: 'Integration', stepId: 'ac09_dual_path_and_network_audit' })

    // =========================================================================
    // FINAL NETWORK & PAGEERROR AUDIT (AUTHORITATIVE PASS/FAIL GATE)
    // =========================================================================
    const finalAudit = auditor.getAudit()
    const finalAuditVerdict = evaluateFinalNetworkAudit({
      audit: finalAudit,
      scope: LIVE_NETWORK_OBSERVATION_SCOPE,
      stepId: 'final_network_audit',
      issueId: `G09-LIVE-${String(issueSeq).padStart(2, '0')}`,
    })
    if (!finalAuditVerdict.ok && finalAuditVerdict.issue !== null) {
      recordFailure(
        'AC09',
        finalAuditVerdict.issue.severity,
        finalAuditVerdict.issue.owner,
        finalAuditVerdict.issue.summary,
        finalAuditVerdict.issue.expected,
        finalAuditVerdict.issue.observed,
        finalAuditVerdict.issue.stepsToReproduce,
      )
    } else {
      recordPass(
        'AC09',
        `Final observed-scope network audit passed (requests=${finalAudit.totalRequests}, webSockets=${finalAudit.webSocketCount}, aiCalls=0, violations=0)`,
      )
    }

    if (pageErrorStats.total > 0) {
      const pageErrFailure = formatStructuredFailure({
        category: 'page_error',
        stepId: 'final_pageerror_audit',
        failureCount: pageErrorStats.total,
        detailCode: 'pageerror_detected',
      })
      recordFailure(
        'AC09',
        'P0',
        'Integration',
        `AC09 step=${pageErrFailure.stepId} category=${pageErrFailure.category} count=${pageErrFailure.failureCount}`,
        '0 uncaught browser pageerror events across all contexts',
        pageErrFailure.observedCode,
        ['Run node tests/e2e/ag/g09/g09-live.ts', 'Inspect AC09 step=final_pageerror_audit'],
      )
    }

    // Build final sanitized G09Report
    const results: G09AcResult[] = G09_IN_SCOPE_ACS.map((ac) => {
      const acc = acMap.get(ac)!
      const status: G09AcResult['status'] =
        acc.checksFailed > 0 ? 'fail' : acc.checksPassed > 0 ? 'pass' : 'blocked'
      return {
        ac,
        status,
        attribution: acc.attribution,
        checksPassed: acc.checksPassed,
        checksFailed: acc.checksFailed,
        summary:
          status === 'pass'
            ? `${ac} passed (${acc.checksPassed} check(s))`
            : `${ac} ${status} (${acc.checksPassed} passed, ${acc.checksFailed} failed)`,
        details: acc.details,
        issueIds: acc.issueIds,
      }
    })

    const report: G09Report = createG09Report({
      environment: {
        date: new Date().toISOString().slice(0, 10),
        baseSha: 'c57d582',
        seed,
        os: `${platform()} ${release()}`,
        nodeVersion: process.version,
        browserChannel: 'msedge',
        postgresVersion: '17 (local test cluster)',
        executionMode: 'live_dual_browser_pg',
      },
      aiNetworkCallCount: finalAudit.aiNetworkCallCount,
      outboundHosts: finalAudit.outboundHosts,
      networkObservationScope: LIVE_NETWORK_OBSERVATION_SCOPE,
      results,
      issues,
    })

    const markdown = formatG09ReportMarkdown(report)
    const sanitizedCheck = assertReportSanitized({ report, markdown })
    assert.equal(
      sanitizedCheck.ok,
      true,
      `REPORT_SANITIZATION_FAILED:${sanitizedCheck.violations.length}`,
    )

    if (cli.jsonOut !== undefined) {
      await mkdir(dirname(cli.jsonOut), { recursive: true })
      await writeFile(cli.jsonOut, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    }
    if (cli.mdOut !== undefined) {
      await mkdir(dirname(cli.mdOut), { recursive: true })
      await writeFile(cli.mdOut, markdown, 'utf8')
    }

    const allPassed = results.every((r) => r.status === 'pass')
    const hasBlockingIssue = issues.some((issue) => issue.severity === 'P0' || issue.severity === 'P1')

    const summaryLine = `G09 LIVE SUMMARY: mode=live_dual_browser_pg acsPassed=${results.filter((r) => r.status === 'pass').length}/${G09_IN_SCOPE_ACS.length} aiCalls=${finalAudit.aiNetworkCallCount} totalRequests=${finalAudit.totalRequests} webSockets=${finalAudit.webSocketCount} pageErrors=${pageErrorStats.total} issues=${issues.length}`
    const consoleLines: string[] = [
      summaryLine,
      ...results.map((res) => `  [${res.status.toUpperCase()}] ${res.ac}: ${res.summary}`),
      ...issues.map(
        (issue) => `  ISSUE ${issue.id} [${issue.severity}] (${issue.acRefs.join(',')}): ${issue.observed}`,
      ),
    ]
    assert.equal(assertReportSanitized({ consoleLines }).ok, true, 'CONSOLE_SANITIZATION_FAILED')

    console.log(summaryLine)
    for (const res of results) {
      console.log(`  [${res.status.toUpperCase()}] ${res.ac}: ${res.summary}`)
    }
    for (const issue of issues) {
      console.error(`  ISSUE ${issue.id} [${issue.severity}] (${issue.acRefs.join(',')}): ${issue.observed}`)
    }

    return allPassed && !hasBlockingIssue && finalAuditVerdict.ok && pageErrorStats.total === 0 ? 0 : 1
  } finally {
    try {
      await desktopBrowser?.close()
    } finally {
      try {
        await mobileBrowser?.close()
      } finally {
        try {
          await api?.close()
        } finally {
          await fixture.close()
        }
      }
    }
  }
}

try {
  const cli = parseCliArgs(process.argv.slice(2))
  const db = cluster('test', true)
  if (!db.control('start')) {
    throw new Error('TEST_CLUSTER_IN_USE')
  }
  let exitCode = 1
  try {
    await bootstrap(db)
    exitCode = await runG09Live(cli)
  } finally {
    db.control('stop')
  }
  if (exitCode !== 0) {
    process.exitCode = exitCode
  }
} catch (error) {
  const fatal = formatStructuredFailure({
    category: classifyFailureCategory(error),
    stepId: 'g09_live_main',
    failureCount: 1,
  })
  console.error(`G09 LIVE FATAL: ${fatal.observedCode}`)
  process.exitCode = 1
}
