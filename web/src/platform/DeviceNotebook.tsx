import type { DeliveryStatus } from './delivery-history.ts'
import { DeliveryHistory } from './DeliveryHistory.tsx'
import { MobileCatalog } from './MobileCatalog.tsx'
import { DeviceTabs, titles, type NotebookArea } from './DeviceTabs.tsx'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import type { Session } from '../../../contracts/core.ts'
import { ManualDelivery } from './ManualDelivery.tsx'
import { canDeliver } from './manual-delivery.ts'
import { watchDeliveryGrant } from './delivery-grant.ts'
import { OriginalRecovery } from './OriginalRecovery.tsx'
import { PhotoAiEntry } from './PhotoAiEntry.tsx'
import type { DraftInput, DraftPort } from '../../../contracts/drafts.ts'
import { MobileCapturePage, type MobileCaptureHandle } from '../features/mobile-capture/index.ts'
import { createFileItem, type CaptureDraftState } from '../views/capture/index.ts'
import { mobileOriginals } from './mobile-originals.ts'
import { captureOriginals, canCapture, cancelCapture } from './device-capture.ts'
import { openDeviceDrafts } from './device-drafts.ts'
import { mobileTextPort } from './mobile-text-port.ts'
import { listMobileDrafts } from './mobile-text-recovery.ts'
import { inspectPendingDraft, finishPendingDraft, openLatestDraft, lastCommittedDraft } from './mobile-pending.ts'
import { Dialog } from '../ui/Dialog.tsx'
import { InkLine, JournalIcon } from '../ui/JournalIcon.tsx'
import { SyncingIcon, InboxIcon } from '../ui/Icons.tsx'
import styles from './device-notebook.module.css'

type Access = { session: Session, generation: number, offline: boolean }
type Store = Awaited<ReturnType<typeof openDeviceDrafts>>
type Connection = { store: Store, generation: string, life: AbortController, originals: ReturnType<typeof mobileOriginals> }
type Editor = { draftId: string, version: number, text: string, items: CaptureDraftState['items'], port: DraftPort, close: () => void }

// N12 can explicitly discard or start another draft without unmounting.
// Follow only a fresh, zero-baseline ID that the mounted editor owns.
function bindEditor(connection: Connection, initial: string, version: number,
  view: () => MobileCaptureHandle | null, expire: () => void) {
  const life = new AbortController()
  const signal = AbortSignal.any([connection.life.signal, life.signal])
  const listeners = new Set<Parameters<DraftPort['subscribe']>[0]>()
  function bind(id: string, base: number) {
    const port = mobileTextPort(connection.store, id, base, signal, expire, connection.originals.resolve)
    const detach = port.subscribe(snapshot => {
      for (const notify of listeners) notify(snapshot)
    })
    return { id, port, detach }
  }
  let current = bind(initial, version)
  const port: DraftPort = {
    async save(input, request) {
      const state = view()?.getState()
      if (!state || state.sessionLocked || state.draftId !== input.draftId ||
          state.loadedBaseVersion !== input.expectedVersion) throw new Error('DRAFT_BASELINE_MISMATCH')
      if (current.id !== input.draftId) {
        if (state.loadedBaseVersion || state.committedVersion) throw new Error('DRAFT_BASELINE_MISMATCH')
        const next = bind(input.draftId, 0)
        current.detach()
        current = next
      }
      return current.port.save(input, request)
    },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    retry: (...args) => current.port.retry(...args),
    cancel: (...args) => current.port.cancel(...args),
  }
  return { port, close() { life.abort(); listeners.clear() } }
}

// The send preview lives in a portal and can already be in the top layer.
// Cover it with a second, opaque native modal without unmounting the editor.
function VerificationPause({ retry, checking }: { retry: () => void, checking: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const title = checking ? '正在核验本机身份' : '暂时无法核验本机身份'
  useLayoutEffect(() => {
    const node = dialog.current!
    if (typeof node.showModal === 'function') node.showModal()
    else node.open = true
    return () => { node.close?.() }
  }, [])
  return <dialog ref={dialog} aria-label={title} className={styles.library}
    style={{ margin: 0, border: 0, padding: 0, width: '100%', maxWidth: 'none', height: '100%', maxHeight: 'none' }}
    onCancel={event => event.preventDefault()}>
    <section>
      <h1>{title}</h1>
      <p>内容已隐藏。未保存的输入仍在内存中，请勿关闭应用。核验通过后可继续操作。</p>
      <button type="button" className={styles.primary} onClick={retry}>重新核验</button>
    </section>
  </dialog>
}

export function DeviceNotebook({ access, onClose }: {
  access: Access, onClose: (expired: boolean) => void,
}) {
  const [labels, setLabels] = useState(new Map<string, { title: string, detail: string }>())
  const [ids, setIds] = useState<string[]>()
  const [notice, setNotice] = useState('')
  const [editor, setEditor] = useState<Editor>()
  const [pending, setPending] = useState<Awaited<ReturnType<typeof inspectPendingDraft>>>()
  const [loading, setBusy] = useState(true)
  const [sending, setSending] = useState(false)
  const busy = loading || sending
  const controller = useRef<MobileCaptureHandle>(null)
  const connection = useRef<Connection | null>(null)
  const reading = useRef(false)
  const capture = useRef<{ id: string, cancel: () => void } | null>(null)
  const [readOnly, setReadOnly] = useState<Awaited<ReturnType<typeof lastCommittedDraft>>>()
  const [historyPage, setHistoryPage] = useState<{ signal: AbortSignal, items: DeliveryStatus[] }>()
  const [sent, setSent] = useState(0)
  const [editRefresh, setEditRefresh] = useState(0)
  const [refresh, setRefresh] = useState(0)
  const [pause, setPause] = useState<'checking' | 'failed' | null>(null)
  const paused = pause !== null
  const retry = useRef<() => void>(null)
  const [area, setArea] = useState<NotebookArea>('workbench')
  const list = area === 'workbench' || area === 'library'
  const panel = useRef<HTMLElement>(null)
  const deliveries = useRef<HTMLDivElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const position = useRef({ workbench: 0, library: 0, find: 0, more: 0 })
  const focusAfter = useRef<'section' | 'history' | 'add' | 'new' | { draftId: string } | null>(null)
  const blocked = busy || paused || !!pending || !!readOnly

  function showDeliveries() {
    if (blocked || !list || !deliveries.current) return
    if (area !== 'library') {
      navigate('library')
      focusAfter.current = 'history'
      return
    }
    deliveries.current.focus({ preventScroll: true })
    deliveries.current.scrollIntoView?.({ block: 'start' })
  }

  function navigate(next: NotebookArea) {
    if (blocked || editor || reading.current || document.querySelector('dialog[open]')) return
    if (area === next) {
      if (panel.current) panel.current.scrollTop = 0
      if (next === 'find') search.current?.focus()
      return
    }
    position.current[area] = panel.current?.scrollTop ?? 0
    focusAfter.current = 'section'
    setArea(next)
  }

  useLayoutEffect(() => {
    if (editor || blocked || !panel.current || !focusAfter.current) return
    const target = focusAfter.current
    focusAfter.current = null
    panel.current.scrollTop = position.current[area]
    if (target === 'history') {
      deliveries.current?.focus({ preventScroll: true })
      deliveries.current?.scrollIntoView?.({ block: 'start' })
      return
    }
    if (target === 'section') {
      if (area === 'find' && search.current && !search.current.disabled) search.current.focus()
      else heading.current?.focus({ preventScroll: true })
      return
    }
    const selector = target === 'add' ? '[data-notebook-tab="add"]' : target === 'new' ? '[data-new-draft]'
      : '[data-notebook-draft="' + target.draftId + '"]'
    const trigger = panel.current.parentElement?.querySelector<HTMLButtonElement>(selector)
    if (trigger && !trigger.closest('[hidden]') && !trigger.disabled) trigger.focus()
    else heading.current?.focus()
  }, [area, blocked, editor])

  function close(expired: boolean) {
    connection.current?.life.abort()
    connection.current = null
    onClose(expired)
  }

  useEffect(() => {
    const life = new AbortController()
    const { signal } = life
    setBusy(true)
    setIds(undefined)
    setLabels(new Map())
    setHistoryPage(undefined)
    setNotice('')
    function revoke() {
      if (signal.aborted) return
      life.abort()
      connection.current = null
      onClose(true)
    }
    // Loading the native grant and draft IDs can span a whole trip out of
    // the app. Remember that transition even before we have a store to check.
    let resumedDuringLoad = document.hidden
    const foreground = () => {
      if (retry.current) retry.current()
      else resumedDuringLoad = true
    }
    document.addEventListener('visibilitychange', foreground, { signal })
    window.addEventListener('pageshow', foreground, { signal })
    void openDeviceDrafts(access.session, () => !signal.aborted, undefined, revoke).then(async store => {
      const rows = await listMobileDrafts(store, signal)
      if (signal.aborted) return
      const generation = store.generation
      watchDeliveryGrant(generation, signal, revoke)
      connection.current = { store, generation, life, originals: mobileOriginals(signal) }
      setIds(rows)
      // Only the three home-page rows get a caption. Read no original bytes,
      // never reuse this preview as the editor baseline or a delivery receipt.
      void (async () => {
        const captions = new Map<string, { title: string, detail: string }>()
        for (const id of rows.slice(0, 3)) {
          if (signal.aborted) return
          try {
            const history = await store.history(id)
            const ordered = [...history].sort((a, b) => a.version - b.version)
            if (ordered.some((item, index) => item.version !== index + 1)) continue
            const row = ordered.at(-1)
            if (!row || row.missing.length || row.input.external.length) continue
            const label = row.input.text.trim().split(/\r?\n/, 1)[0] || row.input.files[0]?.name
            if (label) captions.set(id, {
              title: Array.from(label.slice(0, 120)).slice(0, 48).join(''),
              detail: '第 ' + row.version + ' 版' + (row.input.files.length ? ' · ' + row.input.files.length + ' 份原件' : ' · 文字'),
            })
          } catch (error) {
            if (denied(error)) { revoke(); return }
          }
        }
        if (!signal.aborted) setLabels(captions)
      })()
      // A background delivery can revoke this grant while the editor is idle.
      // Only read the native fence, never refresh the grant or start a network request.
      let latestCheck = 0
      let inFlight = false
      const check = async (foreground: boolean) => {
        if (signal.aborted || (!foreground && (inFlight || document.hidden))) return
        // A poll begun before leaving the app cannot attest to a resumed
        // session. Shield the editor and portal before accepting more input.
        const ticket = ++latestCheck
        if (foreground) flushSync(() => setPause('checking'))
        if (document.hidden) return
        inFlight = true
        try {
          const latest = await openDeviceDrafts(access.session, () => !signal.aborted)
          if (latest.generation !== generation) throw new Error('STALE_SESSION')
          if (!signal.aborted && ticket === latestCheck && !document.hidden) setPause(null)
        } catch (error) {
          if (signal.aborted) return
          // Any definitive denial in this lifetime still revokes the grant.
          if (denied(error)) revoke()
          else if (ticket === latestCheck) setPause('failed')
        } finally {
          if (ticket === latestCheck) inFlight = false
        }
      }
      retry.current = () => void check(true)
      const timer = window.setInterval(() => void check(false), 5000)
      signal.addEventListener('abort', () => window.clearInterval(timer), { once: true })
      if (resumedDuringLoad || document.hidden) foreground()
    }).catch(error => {
      if (signal.aborted) return
      if (denied(error)) { onClose(true); return }
      setNotice('无法读取本机草稿。请检查存储空间后重试。')
    }).finally(() => { if (!signal.aborted) setBusy(false) })
    return () => { life.abort(); connection.current = null; retry.current = null }
  }, [access, refresh, onClose])

  async function open(id?: string, resume = false, originalFiles: DraftInput['files'] = []) {
    const current = connection.current
    if (!current || reading.current || busy || editor) return
    reading.current = true
    setBusy(true)
    setNotice('')
    const { signal } = current.life
    try {
      const draftId = id ?? crypto.randomUUID()
      let data = { text: '', version: 0 }
      const items: ReturnType<typeof createFileItem>[] = []
      if (pending && resume && pending.draftId === id) {
        originalFiles = pending.files
      } else if (id) {
        try {
          const row = await openLatestDraft(current.store, id, signal)
          if (row.olderPending) setNotice('存在早于当前版本的未完成保存，已保留。当前打开的是最新已保存版本。')
          data = { version: row.version, text: row.text }
          originalFiles = row.files
        }
        catch (error) {
          if (!(error instanceof Error) || error.message !== 'DRAFT_PENDING') throw error
          const item = await inspectPendingDraft(current.store, id, signal)
          if (!signal.aborted) setPending(item)
          return
        }
      }
      if (signal.aborted) return
      for (const receipt of originalFiles) {
        const file = await current.originals.read(receipt, current.store.generation)
        items.push(createFileItem(file, 'file', access.session, () => receipt.localFileId))
      }
      signal.throwIfAborted()
      if (pending && resume && pending.draftId === id) {
        const recovered = await finishPendingDraft(current.store, pending, signal)
        signal.throwIfAborted()
        data = { version: recovered.version, text: recovered.text }
        setPending(undefined)
      }
      const binding = bindEditor(current, draftId, data.version, () => controller.current, () => close(true))
      position.current[area] = panel.current?.scrollTop ?? 0
      focusAfter.current = id ? { draftId: id } : area === 'workbench' && document.activeElement?.hasAttribute('data-new-draft')
        ? 'new' : 'add'
      setEditor({ draftId, items, ...data, ...binding })
    } catch (error) {
      if (signal.aborted) return
      if (denied(error)) { close(true); return }
      setPending(undefined)
      const code = error instanceof Error ? error.message : ''
      if (id && (code === 'MISSING_ORIGINAL' || code === 'DRAFT_PENDING')) {
        try {
          const prior = await lastCommittedDraft(current.store, id, signal)
          if (!signal.aborted) setReadOnly(prior)
        } catch (failure) {
          if (signal.aborted) return
          if (denied(failure)) { close(true); return }
        }
      }
      setNotice(code === 'UNSUPPORTED_DRAFT' ? '当前版本无法完整还原这份草稿，已保留原稿。'
        : code === 'MISSING_ORIGINAL' ? '原件缺失或校验失败，无法打开这份草稿。原有记录未改动。'
        : code === 'DRAFT_PENDING' ? '这份草稿有未完成的保存操作，已暂停编辑以保护原稿。'
          : '无法核实草稿版本，原稿已保留。请刷新后重试。')
    } finally {
      reading.current = false
      if (!signal.aborted) setBusy(false)
    }
  }

  function leaveEditor() {
    const state = controller.current?.getState()
    if (!editor || !state || state.isDraftDirty || state.dirtySinceCommit ||
        state.operationPhase !== 'idle' || state.pendingNativeAction) {
      setNotice('请先保存或明确放弃本次编辑，再返回草稿列表。')
      return
    }
    editor.close()
    connection.current?.life.abort()
    connection.current = null
    if (!list) setArea('workbench')
    setEditor(undefined)
    setBusy(true)
    setIds(undefined)
    setRefresh(previous => previous + 1)
  }

  useEffect(() => {
    function back(event: Event) {
      if (event.defaultPrevented) return
      event.preventDefault()
      if (paused) return
      // This modal lives in a body portal outside the editor's navigation tree.
      // One Android back must not also dismiss a clean editor underneath it.
      const viewer = document.querySelector<HTMLDialogElement>('dialog[data-original-viewer]')
      if (viewer) {
        if (viewer.open) viewer.dispatchEvent(new Event('cancel', { cancelable: true }))
        return
      }
      if (readOnly) { setReadOnly(undefined); return }
      if (pending) {
        if (!reading.current) setPending(undefined)
        return
      }
      if (!editor) {
        // Window dispatch can run this listener before the dialog's own listener.
        if (document.querySelector('dialog[open]') || sending || reading.current) return
        if (area !== 'workbench') navigate('workbench')
        else close(false)
        return
      }
      const view = controller.current
      if (view?.getState().isDraftDirty) view.handleBack()
      else leaveEditor()
    }
    window.addEventListener('eln-device-back', back)
    return () => window.removeEventListener('eln-device-back', back)
  })

  const cover = paused && <VerificationPause checking={pause === 'checking'} retry={() => retry.current?.()} />
  if (editor) return <><div className={styles.editor} hidden={paused} inert={paused}>
    {notice && <p role="alert" className={styles.alert}>{notice}</p>}
    {/* The shared offline banner promises reconnect sync. For local-only
        capture, show the actual storage and network state below the editor. */}
    {connection.current && <PhotoAiEntry connection={connection.current} offline={access.offline}
      paused={paused} expire={() => close(true)}>
    <MobileCapturePage session={access.session} sessionGeneration={access.generation}
      notebook={{ paused, back: () => {
        const view = controller.current
        if (view?.getState().isDraftDirty) view.handleBack()
        else leaveEditor()
      }, storage: (access.offline ? '离线 · ' : '') + (canDeliver() ? '保存到本机，发送需确认' : '仅存本机，暂不上传') }}
      controllerRef={controller} draftPort={editor.port}
      initialDraftId={editor.draftId} initialDraft={{ text: editor.text, items: editor.items }}
      initialSnapshot={editor.version ? { draftId: editor.draftId, version: editor.version, state: { state: 'local' } } : undefined}
      onRootExit={leaveEditor} onSessionExpired={() => close(true)}
      onDraftSnapshotAccepted={() => setNotice('')}
      onCaptureSnapshotChange={snapshot => {
        const loading = capture.current
        if (loading && loading.id !== snapshot.pendingNativeAction?.requestId &&
            controller.current?.getState().pendingNativeAction?.requestId !== loading.id) loading.cancel()
      }}
      onPrepareDraftFiles={(draftId, files, request) => {
        const current = connection.current
        if (!current) throw new Error('STALE_SESSION')
        current.originals.prepare(draftId, files, request)
      }}
      onRequestNativeCapture={action => {
        const current = connection.current
        const view = controller.current
        if (!current || !view || !canCapture()) {
          view?.cancelNativeCapture(action)
          setNotice('此工程版暂未接入相机和文件，请先保存文字。')
          return
        }
        const active = () => !current.life.signal.aborted && connection.current === current &&
          controller.current?.getState().pendingNativeAction?.requestId === action.requestId
        setNotice('')
        const generation = current.store.generation
        const requestId = crypto.randomUUID()
        const abort = new AbortController()
        const request = {
          id: action.requestId,
          cancel() {
            if (abort.signal.aborted) return
            abort.abort()
            void cancelCapture(generation, requestId).catch(error => {
              if (!current.life.signal.aborted && connection.current === current && denied(error)) close(true)
            })
          },
        }
        capture.current?.cancel()
        capture.current = request
        void captureOriginals(action.kind, generation, requestId, abort.signal, current.originals, active)
          .then(({ files, skipped }) => {
            if (!active()) return
            if (capture.current === request) capture.current = null
            if (!view.completeNativeCapture(action, files)) {
              setNotice('本次采集未能加入当前草稿，原件仍保留在本机。')
            } else if (skipped) setNotice('有 ' + skipped + ' 项未能导入，请核对清单。')
          }).catch(error => {
            if (current.life.signal.aborted || connection.current !== current) return
            if (denied(error)) { close(true); return }
            if (!active()) return
            const code = error instanceof Error ? error.message : ''
            if (capture.current === request) capture.current = null
            switch (code) {
              case 'CANCELLED': view.cancelNativeCapture(action); break
              case 'STORAGE_FULL': case 'FILE_TOO_LARGE': case 'CAMERA_DENIED': case 'CAMERA_UNAVAILABLE':
              case 'PERMISSION_DENIED': case 'PICKER_FAILED': view.failNativeCapture(action, code); break
              default: view.failNativeCapture(action, 'CAPTURE_FAILED')
            }
          }).finally(() => { if (capture.current === request) capture.current = null })
      }} />
    </PhotoAiEntry>}
  </div>{cover}</>

  return <><main className={styles.library + ' ' + styles.shell} hidden={paused} inert={paused}>
    <header className={styles.bar}>
      <div className={styles.identity}>
        <strong>溯光 · 格物</strong>
        <span>{access.offline ? '离线' : '已核验'} · {access.session.userId.slice(0, 8)}</span>
      </div>
      <button type="button" disabled={sending} onClick={() => close(false)} aria-label="返回账号"><JournalIcon name="user" />账号</button>
    </header>
    <section ref={panel} className={styles.panel} aria-label={titles[area]}>
      <div className={area === 'workbench' ? styles.landscape : styles.sectionHead}>
        {area === 'workbench' && <span lang="en">AN GENESIS</span>}
        <h1 ref={heading} tabIndex={-1}>{titles[area]}</h1>
        {area === 'workbench' && <InkLine />}
        {((area !== 'find' && area !== 'workbench') || !ids) && <button type="button" disabled={busy} onClick={() => setRefresh(n => n + 1)}>
          <SyncingIcon size={17} />刷新列表
        </button>}
      </div>
      {area === 'workbench' && <div className={styles.compose}>
        <button data-new-draft className={styles.primary} type="button" disabled={busy || !ids}
          onClick={() => void open()}>
          <JournalIcon name="pen" size={23} />{canCapture() ? '写快记' : '新建文字快记'}
        </button>
        {canDeliver() && <button type="button" disabled={blocked || !ids} onClick={showDeliveries} aria-label="查看发送记录">
          <InboxIcon size={20} />发送记录
        </button>}
      </div>}
      {area === 'library' && canDeliver() && !access.offline &&
        <button type="button" onClick={() => navigate('find')}>查找全库已同步记录</button>}
      {area === 'more' && <div className={styles.account}>
        <h2>账号与本机</h2>
        <p>换账号前请先保存草稿，再点“返回账号”和“退出本机”。草稿保留在原账号下。</p>
        <button type="button" onClick={() => navigate('library')}>查看本机草稿{canDeliver() ? '和发送记录' : ''}</button>
      </div>}
      {loading && <p role="status">正在读取本机草稿…</p>}
      {notice && <p role="alert">{notice}</p>}
      <div hidden={!list} className={styles.drafts}>
        <div className={styles.sectionHead}>
          <h2>本机草稿{ids?.length ? ' · ' + ids.length : ''}</h2>
          {area === 'workbench' && ids && <button type="button" disabled={busy} onClick={() => setRefresh(n => n + 1)}>
            <SyncingIcon size={17} />刷新列表
          </button>}
          {canDeliver() && area === 'library' && ids && <button type="button" disabled={blocked} onClick={showDeliveries}>查看发送记录</button>}
        </div>
        {ids?.length === 0 && <p className={styles.empty}>此账号还没有本机草稿。</p>}
        {ids?.slice(0, area === 'workbench' ? 3 : undefined).map((id, index) =>
          <div key={id} className={styles.draft} role="group" aria-label={'本机草稿 ' + (index + 1)}>
          <button type="button" disabled={busy} data-notebook-draft={id}
            onClick={() => void open(id)}>
            <span className={styles.sr}>打开草稿 {index + 1}</span>
            <strong>{labels.get(id)?.title || '草稿 ' + (index + 1)}</strong>
            {labels.has(id) && <small>{labels.get(id)?.detail}</small>}
          </button>
          {canDeliver() && connection.current && <ManualDelivery paused={paused} offline={access.offline}
            receipts={historyPage?.signal === connection.current.life.signal ? historyPage.items : undefined}
            key={access.generation} draftId={id} index={index + 1} store={connection.current.store}
            session={access.session} signal={connection.current.life.signal} disabled={busy || !!pending || paused}
            onBusyChange={setSending} onSettled={() => setSent(n => n + 1)} onExpired={() => close(true)} />}
        </div>)}
        {area === 'workbench' && ids && ids.length > 3 &&
          <button type="button" onClick={() => navigate('library')}>查看全部 {ids.length} 份草稿</button>}
      </div>
      <div hidden={area !== 'more' && area !== 'workbench'}>
        {canCapture() && connection.current && <OriginalRecovery store={connection.current.store}
          busy={busy} signal={connection.current.life.signal} onExpired={() => close(true)}
          onOpen={files => void open(undefined, false, files)} />}
      </div>
      <div hidden={area !== 'library'} ref={deliveries} tabIndex={-1} className={styles.deliveries}>
        {canDeliver() && ids && connection.current && <DeliveryHistory onRead={setHistoryPage} ids={ids} refresh={sent} editRefresh={editRefresh} paused={paused}
          retry={{ session: access.session, disabled: busy || !!pending, onBusyChange: setSending }}
          store={connection.current.store} signal={connection.current.life.signal} offline={access.offline}
          onExpired={() => close(true)} />}
      </div>
      <div hidden={area !== 'find'} className={styles.lookup}>
        {canDeliver() && ids && connection.current && <MobileCatalog paused={paused} inputRef={search}
          store={connection.current.store} onReceiptClosed={() => setEditRefresh(n => n + 1)}
          generation={connection.current.generation} signal={connection.current.life.signal}
          offline={access.offline} disabled={busy || !!pending} onExpired={() => close(true)} />}
        {area === 'find' && !canDeliver() && <p>当前安装包未启用全库查找。</p>}
        {area === 'find' && (!canDeliver() || access.offline) &&
          <button type="button" onClick={() => navigate('library')}>查看本机草稿</button>}
      </div>
    </section>
    <DeviceTabs area={area} disabled={blocked} ready={!!ids} navigate={navigate} add={() => void open()} />
    <Dialog open={!!readOnly && !paused} title="查看已保存版本" onClose={() => setReadOnly(undefined)}>
      {readOnly && <>
        <p>第 {readOnly.version} 版 · 只读。未完成的保存和原件仍在本机。此处仅列出附件清单。</p>
        <p className={styles.preview}>{readOnly.text}</p>
        <ol className={styles.preview}>{readOnly.files.map(file =>
          <li key={file.localFileId}>{file.name} · {file.bytes} 字节</li>)}</ol>
      </>}
    </Dialog>
    <Dialog open={!!pending && !paused} title="继续上次中断的保存？" dismissible={!busy}
      onClose={() => { if (!reading.current) setPending(undefined) }}
      footer={<button className={styles.confirm} type="button" disabled={busy}
        onClick={() => void open(pending?.draftId, true)}>确认保存到本机</button>}>
      {pending && <>
        <p>以下内容尚未确认写入第 {pending.expectedVersion + 1} 版。关闭后可再次打开核对。</p>
        <p className={styles.preview}>{pending.text}</p>
        {pending.files.length > 0 && <ol className={styles.preview}>{pending.files.map(file =>
          <li key={file.localFileId}>{file.name} · {file.bytes} 字节 · {file.localFileId.slice(0, 8)}</li>)}</ol>}
      </>}
    </Dialog>
  </main>{cover}</>
}

function denied(error: unknown) {
  return error instanceof Error && ['SESSION_EXPIRED', 'STALE_SESSION'].includes(error.message)
}
