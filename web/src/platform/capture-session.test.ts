import { expect, test, vi } from 'vitest'
import { exampleSession as account } from '../../../contracts/examples.ts'
import type { SaveState } from '../../../contracts/core.ts'
import type { CaptureWorkspaceStateSnapshot } from '../features/capture/index.ts'
import { checkpointReplay, replayKeyCount, startReplay } from '../local/source-replay.ts'
import { captureSession, type TransferNotice } from './capture-session.ts'
import { openWebCapture } from './web-capture.tsx'

type Store = Parameters<typeof openWebCapture>[0]
const uuid = () => crypto.randomUUID()
const unreachable = async (): Promise<never> => { throw new Error('Unexpected transport') }
const client = { bindSources: () => ({ assertActive() {}, create: unreachable, check: unreachable, upload: unreachable }) }
const input = (draftId: string, text: string, expectedVersion = 0) =>
  ({ draftId, text, expectedVersion, files: [], external: [] })

// Two real Web editor instances. Hold only the original transmission, with an
// in-memory store and a controllable response instead of a network or clock.
async function sending(options: { retry?: boolean, silentCancel?: boolean } = {}) {
  const owner = { userId: account.userId, spaceId: account.spaceId, instanceId: 'synthetic', generation: uuid() }
  const session = new AbortController()
  const blocked = vi.fn()
  const refresh = vi.fn()
  const lock = vi.fn()
  const notices: Array<TransferNotice | undefined> = []
  const sync = captureSession(session.signal, next => notices.push(next), refresh, lock)
  session.signal.addEventListener('abort', sync.close)
  const a = uuid()
  const b = uuid()
  let begin!: (signal: AbortSignal) => void
  const started = new Promise<AbortSignal>(resolve => { begin = resolve })
  let finish!: () => void
  let fail!: (error: Error) => void
  const response = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject })
  const calls: Array<[string, number]> = []
  const cancel = vi.fn(async () => {})
  const rows = new Map<string, NonNullable<Awaited<ReturnType<Store['load']>>>>()
  const db: Pick<Store, 'active' | 'load' | 'save' | 'sendSources'> = {
    active: async () => owner,
    load: async (_, id) => rows.get(id) ?? null,
    save: async (_, draft) => {
      const { draftId } = draft
      const state = { state: 'local' as const }
      const version = draft.expectedVersion + 1
      const checkpoint = await checkpointReplay({ ...owner, draftId, version },
        startReplay(draft, Array.from({ length: replayKeyCount(draft) }, uuid)))
      rows.set(draftId, { input: draft, version, state, blobs: new Map(), recordKey: uuid(), checkpoint })
      return { draftId, version, state }
    },
    sendSources: async (_, id, version, { signal }) => {
      calls.push([id, version])
      if (options.retry && calls.length === 1) throw new Error('NETWORK_INTERRUPTED')
      begin(signal)
      signal.addEventListener('abort', () => fail(signal.reason), { once: true })
      await response
      return { kind: 'received' as const, refs: [{ sourceId: uuid(), version: 1 }], confirmed: true as const }
    },
  }
  async function open(id: string) {
    const lifetime = new AbortController()
    const props = await openWebCapture(db as Store, owner, account, id,
      AbortSignal.any([session.signal, lifetime.signal]), client, true)
    if (options.silentCancel) props.draftPort.cancel = cancel
    return { lifetime, props: { ...props, draftPort: sync.guard({ lifetime, props }, blocked) } }
  }
  const first = await open(a)
  await first.props.draftPort.save(input(a, '甲'))
  function terminal() {
    return new Promise<SaveState>(resolve => {
      const unsubscribe = first.props.draftPort.subscribe(({ state }) => {
        if (state.state === 'syncing') return
        unsubscribe()
        resolve(state)
      })
    })
  }
  if (options.retry) {
    const failed = terminal()
    await first.props.draftPort.retry(a, 1)
    expect(await failed).toMatchObject({ state: 'failed' })
    expect(sync.busy()).toBe(false)
  }
  await first.props.draftPort.retry(a, 1)
  const signal = await started
  const offer = notices.at(-1)
  if (offer?.phase !== 'current') throw new Error('Missing foreground transfer')
  const state: CaptureWorkspaceStateSnapshot = {
    draftId: a, sessionScopeKey: owner.generation, viewMode: 'capture', activeNav: 'workbench',
    committedVersion: 1, loadedBaseVersion: 1, dirtySinceCommit: false, operationPhase: 'idle',
    saveState: { state: 'syncing' }, sessionLocked: false, pendingNativeRequest: null,
    hasDraftContent: true, managedItemCount: 0, externalItemCount: 0, effectiveUnsyncedCount: 1,
  }
  const settled = new Promise<void>(resolve => first.lifetime.signal.addEventListener('abort', () => resolve()))
  return { a, b, session, first, open, signal, sync, offer, notices, state, calls, finish, fail, settled,
    blocked, refresh, lock, terminal, cancel }
}

test('另写时 A 继续同步，B 可保存、重开，旧回执不进 B，前台重试不另发', async () => {
  const s = await sending()
  const second = await s.open(s.b)
  expect(s.sync.detach(s.offer, s.state)).toBe(true)
  expect(s.sync.retained(s.first.lifetime)).toBe(true)
  expect(s.sync.owns(s.a)).toBe(true)
  expect(s.sync.owns(s.b)).toBe(false)
  expect(s.sync.canChange({ ...s.state, draftId: s.b, dirtySinceCommit: true })).toBe(false)
  const saved = await second.props.draftPort.save(input(s.b, '乙'))
  expect(saved).toEqual({ draftId: s.b, version: 1, state: { state: 'local' } })
  expect(s.sync.canChange({ ...s.state, draftId: s.b, saveState: saved.state })).toBe(true)
  expect(s.sync.retained(second.lifetime)).toBe(false)
  second.lifetime.abort()
  const reopened = await s.open(s.b)
  expect(reopened.props.initialSnapshot).toEqual(saved)
  expect(reopened.props.initialDraft?.text).toBe('乙')
  const observe = vi.fn()
  reopened.props.draftPort.subscribe(observe)
  await expect(reopened.props.draftPort.retry(s.b, 1)).rejects.toMatchObject({ name: 'AbortError' })
  expect(s.blocked).toHaveBeenCalledOnce()
  expect(s.signal.aborted).toBe(false)
  expect(s.calls).toEqual([[s.a, 1]])
  s.finish()
  await s.settled
  expect(s.sync.busy()).toBe(false)
  expect(s.refresh).toHaveBeenCalledOnce()
  expect(s.notices.at(-1)).toMatchObject({ phase: 'finished', draftId: s.a, version: 1, message: expect.stringContaining('已核验') })
  expect(observe).not.toHaveBeenCalled()
  expect(reopened.lifetime.signal.aborted).toBe(false)
})

test('拒绝草稿换版、编辑中或过期的另写请求，同稿保存仍中断旧发送', async () => {
  const s = await sending()
  expect(s.sync.canChange(s.state)).toBe(false)
  expect(s.sync.detach({ ...s.offer }, s.state)).toBe(false)
  expect(s.sync.detach(s.offer, { ...s.state, draftId: s.b })).toBe(false)
  expect(s.sync.detach(s.offer, { ...s.state, loadedBaseVersion: 2 })).toBe(false)
  expect(s.sync.detach(s.offer, { ...s.state, committedVersion: 2 })).toBe(false)
  expect(s.sync.detach(s.offer, { ...s.state, operationPhase: 'saving' })).toBe(false)
  expect(s.sync.detach(s.offer, { ...s.state, dirtySinceCommit: true })).toBe(false)
  expect(s.sync.detach(s.offer, { ...s.state, sessionLocked: true })).toBe(false)
  expect(s.signal.aborted).toBe(false)
  const saved = await s.first.props.draftPort.save(input(s.a, '甲改', 1))
  expect(saved).toEqual({ draftId: s.a, version: 2, state: { state: 'local' } })
  expect(s.signal.aborted).toBe(true)
  expect(s.first.lifetime.signal.aborted).toBe(false)
  expect(s.sync.busy()).toBe(false)
  expect(s.sync.detach(s.offer, s.state)).toBe(false)
})

test('后台取消保留待核对提示，取消回读前不允许发送下一份', async () => {
  const s = await sending()
  expect(s.sync.detach(s.offer, s.state)).toBe(true)
  s.sync.cancel()
  s.sync.cancel()
  expect(s.signal.aborted).toBe(true)
  expect(s.sync.busy()).toBe(true)
  expect(s.notices.at(-1)?.phase).toBe('stopping')
  await s.settled
  expect(s.sync.busy()).toBe(false)
  expect(s.notices.at(-1)).toMatchObject({ phase: 'finished', message: expect.stringContaining('待续传') })
})

test('后台失败不误报成功，换号立即中止并忽略晚到结果', async () => {
  const s = await sending()
  expect(s.sync.detach(s.offer, s.state)).toBe(true)
  s.fail(new Error('NETWORK_INTERRUPTED'))
  await s.settled
  expect(s.notices.at(-1)).toMatchObject({ phase: 'finished', message: expect.stringContaining('待续传') })
  expect(s.lock).not.toHaveBeenCalled()
  const next = await sending()
  expect(next.sync.detach(next.offer, next.state)).toBe(true)
  next.session.abort()
  next.finish()
  expect(next.signal.aborted).toBe(true)
  expect(next.sync.busy()).toBe(false)
  expect(next.notices.at(-1)?.phase).toBe('background')
  expect(next.refresh).not.toHaveBeenCalled()
})

test('后台回执要求重新登录时仍锁定原会话', async () => {
  const s = await sending()
  expect(s.sync.detach(s.offer, s.state)).toBe(true)
  s.fail(new Error('SESSION_EXPIRED'))
  await s.settled
  expect(s.lock).toHaveBeenCalledOnce()
  expect(s.refresh).not.toHaveBeenCalled()
})

test.each([true, false])('另写时 A 在读取 B 期间结束，将结果归还原编号与原版，成功 %s', async success => {
  const s = await sending()
  expect(s.sync.canChange(s.state, s.offer)).toBe(true)
  const result = s.terminal()
  if (success) s.finish()
  else s.fail(new Error('NETWORK_INTERRUPTED'))
  const state = { ...s.state, saveState: await result }
  expect(s.sync.busy()).toBe(false)
  expect(s.notices.at(-1)).toBeUndefined()
  expect(s.sync.detach(s.offer, { ...state, dirtySinceCommit: true })).toBe(false)
  expect(s.sync.detach(s.offer, { ...state, loadedBaseVersion: 2 })).toBe(false)
  expect(s.sync.detach(s.offer, state)).toBe(true)
  expect(s.notices.at(-1)).toEqual({ phase: 'finished', draftId: s.a, version: 1,
    message: expect.stringContaining(success ? '已核验' : '待续传') })
  expect(s.sync.detach(s.offer, state)).toBe(false)
})

test('工作区失败后手动重试按同一版重新登记，旧请求不能转交新发送', async () => {
  const s = await sending({ retry: true })
  expect(s.calls).toEqual([[s.a, 1], [s.a, 1]])
  expect(s.sync.busy()).toBe(true)
  const old = s.notices[0]
  if (old?.phase !== 'current') throw new Error('Missing first offer')
  expect(s.sync.detach(old, s.state)).toBe(false)
  expect(s.sync.detach(s.offer, s.state)).toBe(true)
  const second = await s.open(s.b)
  expect(await second.props.draftPort.save(input(s.b, '乙'))).toMatchObject({ state: { state: 'local' } })
  expect(s.signal.aborted).toBe(false)
  s.finish()
  await s.settled
  expect(s.notices.at(-1)).toMatchObject({ phase: 'finished', draftId: s.a, version: 1 })
})

test('取消调用先返回仍等原版回执，迟到的已同步不能改称已停止', async () => {
  const s = await sending({ silentCancel: true })
  expect(s.sync.detach(s.offer, s.state)).toBe(true)
  s.sync.cancel()
  await Promise.resolve()
  expect(s.cancel).toHaveBeenCalledWith(s.a, 1)
  expect(s.sync.busy()).toBe(true)
  expect(s.notices.at(-1)?.phase).toBe('stopping')
  s.finish()
  await s.settled
  expect(s.notices.at(-1)).toMatchObject({ phase: 'finished', message: expect.stringContaining('已核验') })
})
