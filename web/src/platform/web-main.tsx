import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import { CaptureDraftWorkspace, type CaptureWorkspaceHandle } from '../features/capture/index.ts'
import { logoutFailureCode, mapAccountError } from '../views/account/account-validation.ts'
import { AllowDirectory } from '../views/capture/DirectoryPicker.tsx'
import { AppShell, type NavId } from '../ui/AppShell.tsx'
import type { Destination } from './CatalogHost.tsx'
import { PinnedSearchViews } from '../features/search/ViewLinks.tsx'
import { reportViewScope } from './report-view-scope.ts'
import { SampleTrace } from './SampleTrace.tsx'
import { WorkflowDesk } from './WorkflowDesk.tsx'
import { Dialog } from '../ui/Dialog.tsx'
import { openOutbox } from '../local/outbox.ts'
import { WebSignIn } from './WebSignIn.tsx'
import { PrivateRestore } from './PrivateRestore.tsx'
import { PrivateTrash } from './PrivateTrash.tsx'
import { PrivateBackup } from './PrivateBackup.tsx'
import { PendingTransfers } from './PendingTransfers.tsx'
import { pendingPort, summarizePending } from './pending-port.ts'
import { LocalDraftList } from './LocalDraftList.tsx'
import { RecordPicker } from './RecordPicker.tsx'
import type { RecordChoice } from './record-picker-port.ts'
import { SourceShelf } from './SourceShelf.tsx'
import { HomePreferences } from './HomePreferences.tsx'
import { authorizeWeb, resetWebPassword, type WebAccess } from './web-access.ts'
import { useWebAccount } from './web-account.ts'
import { openWebCapture } from './web-capture.tsx'
import { captureSession, type TransferNotice, type WritingOffer } from './capture-session.ts'
import styles from './web-main.module.css'

type Editor = { key: string, props: Awaited<ReturnType<typeof openWebCapture>>, lifetime: AbortController, open: boolean }
type Picker = ReturnType<NonNullable<WebAccess['client']>['bindRecordPicker']>
type Area = 'home' | 'local' | 'pending' | 'remote' | 'catalog' | 'samples' | 'plans' | 'runs' | 'batch' | 'templates' | 'backup' | 'trash' | 'workflow' | 'models' | 'reports' | 'more'
const sections: Record<Area, string> = {
  home: '工作台', local: '本机草稿', pending: '待续传', remote: '来源库', catalog: '实验库',
  samples: '样品台账', plans: '实验计划', runs: '运行与测量', batch: '批量预检', templates: '记录模板',
  backup: '私有备份', trash: '回收站', workflow: '工作流', models: 'AI 整理', reports: '比较与简报', more: '更多',
}
function lazyArea<P extends object>(area: Area, load: () => Promise<ComponentType<P>>) {
  return lazy(async (): Promise<{ default: ComponentType<P> }> => {
    try {
      return { default: await load() }
    } catch {
      return { default: () => <p role="alert">{sections[area]}未能加载。请先保存编辑中的内容，联网后刷新页面。</p> }
    }
  })
}
const ReportDesk = lazyArea('reports', async () => (await import('./ReportDesk.tsx')).ReportDesk)
const ModelDesk = lazyArea('models', async () => (await import('./ModelDesk.tsx')).ModelDesk)
const SampleDesk = lazyArea('samples', async () => (await import('./SampleDesk.tsx')).SampleDesk)
const RunDesk = lazyArea('runs', async () => (await import('./RunDesk.tsx')).RunDesk)
const PlanDesk = lazyArea('plans', async () => (await import('./PlanDesk.tsx')).PlanDesk)
const BatchWorkspace = lazyArea('batch', async () => (await import('./BatchWorkspace.tsx')).BatchWorkspace)
const StarterManager = lazyArea('templates', async () => (await import('./StarterManager.tsx')).StarterManager)

type CatalogHandle = import('../features/catalog/index.ts').CatalogWorkspaceHandle
const CatalogWorkspace = lazy<typeof import('./CatalogHost.tsx').CatalogHost>(async () => {
  try {
    return { default: (await import('./CatalogHost.tsx')).CatalogHost }
  } catch {
    // Keep the editor mounted even if the first module request was interrupted.
    return { default: () => <p role="alert">记录与日历未能加载。请先回到录入页保存草稿，联网后刷新页面。</p> }
  }
})
function localDay(date: Date) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('-')
}
const storage = openOutbox()
const keep = mapAccountError('LOCAL_COPY_REQUIRED', 'logout')

function Workspace({ access, onExit }: { access: WebAccess, onExit: (message?: string) => void }) {
  const { owner, account, db, signal, client } = access
  const [area, setArea] = useState<Area>('home')
  const [settings, setSettings] = useState(false)
  const [pins, setPins] = useState<string[]>([])
  const preferences = useMemo(() => client?.bindPreferences(account), [client, account])
  const initialHome = useRef(true)
  const pinsSaved = useRef(false)
  const preferencesBusy = useRef(false)
  const protectPreferences = useCallback((active: boolean) => { preferencesBusy.current = active }, [])
  const [changing, setChanging] = useState(false)
  const untouched = useRef(true)
  useLayoutEffect(() => {
    const touched = () => { untouched.current = false }
    window.addEventListener('click', touched, { signal, once: true, capture: true })
    window.addEventListener('pointerdown', touched, { signal, once: true })
    window.addEventListener('keydown', touched, { signal, once: true })
  }, [signal])
  const [query, setQuery] = useState('')
  const [destination, setDestination] = useState<Destination>({ tab: 'library' })
  const [workflowOpened, setWorkflowOpened] = useState(false)
  const [catalogOpened, setCatalogOpened] = useState(false)
  const [samplesOpened, setSamplesOpened] = useState(false)
  const samplesDirty = useRef(false)
  const onSamplesDirty = useCallback((dirty: boolean) => { samplesDirty.current = dirty }, [])
  const [runsOpened, setRunsOpened] = useState(false)
  const runsDirty = useRef(false)
  const onRunsDirty = useCallback((dirty: boolean) => { runsDirty.current = dirty }, [])
  const [plansOpened, setPlansOpened] = useState(false)
  const plansDirty = useRef(false)
  const onPlansDirty = useCallback((dirty: boolean) => { plansDirty.current = dirty }, [])
  const [batchOpened, setBatchOpened] = useState(false)
  const batchDirty = useRef(false)
  const onBatchDirty = useCallback((dirty: boolean) => { batchDirty.current = dirty }, [])
  const templateDirty = useRef(false)
  const onTemplateDirty = useCallback((dirty: boolean) => { templateDirty.current = dirty }, [])
  const [templatesOpened, setTemplatesOpened] = useState(false)
  const [modelsOpened, setModelsOpened] = useState(false)
  const models = useMemo(() => modelsOpened ? client?.bindModels(account) : undefined, [client, account, modelsOpened])
  const [backupOpened, setBackupOpened] = useState(false)
  const workspace = useRef<CatalogHandle>(null)
  const library = useMemo(() => client?.bindCatalog(account, signal), [client, account, signal])
  const [editor, setEditor] = useState<Editor>()
  const [notice, setNotice] = useState<TransferNotice>()
  const [message, setMessage] = useState('')
  const [offline, setOffline] = useState(!navigator.onLine)
  const [shell, setShell] = useState(false)
  const [opening, setOpening] = useState(false)
  const [intent, setIntent] = useState<{ draftId: string, version: number, picker?: Picker }>()
  const [sending, setSending] = useState(false)
  const [checking, setChecking] = useState<AbortController>()
  const [discard, setDiscard] = useState(false)
  const handle = useRef<CaptureWorkspaceHandle>(null)
  const reportDirty = useRef(false)
  const onReportDirty = useCallback((dirty: boolean) => { reportDirty.current = dirty }, [])
  const workflowDirty = useRef(false)
  const onWorkflowDirty = useCallback((dirty: boolean) => { workflowDirty.current = dirty }, [])
  const pending = useRef(false)
  const resuming = useRef(false)
  const onResumeBusy = useCallback((busy: boolean) => { resuming.current = busy }, [])
  const transfers = useMemo(() => pendingPort(access, item => {
    setNotice(previous => previous?.phase === 'finished' && previous.draftId === item.draftId &&
      previous.version === item.version ? undefined : previous)
    const state = handle.current?.getState()
    if (editor && state && !state.dirtySinceCommit && state.draftId === item.draftId &&
        state.loadedBaseVersion === item.version && state.committedVersion === item.version) {
      editor.props.onTransferConfirmed(item.draftId, item.version)
    }
  }), [access, editor])
  const [draftChange, refreshDrafts] = useState(0)
  const [count, setCount] = useState<number>()
  const clear = useRef<Awaited<ReturnType<typeof db.prepareClear>>>(undefined)
  useEffect(() => {
    const controller = new AbortController()
    const life = AbortSignal.any([controller.signal, signal])
    clear.current = undefined
    setCount(undefined)
    void summarizePending(transfers, life).then(async summary => {
      if (life.aborted || summary.damaged) return
      const review = summary.total ? await db.prepareClear(owner, life) : undefined
      if (life.aborted || (review && review.total !== summary.total)) return
      clear.current = review
      setCount(summary.total)
    }).catch(() => { /* Unverified drafts must stay local. */ })
    return () => controller.abort()
  }, [db, owner, transfers, signal, draftChange, area])
  const restore = useMemo(() => client?.bindRestore(account), [client, account])
  const trash = useMemo(() => client?.bindTrash(account), [client, account])
  const [catalogVersion, setCatalogVersion] = useState(0)
  const backup = useMemo(() => client?.bindBackup(account), [client, account])
  const load = useMemo(() => client?.bindOriginal(account), [client, account])
  const catalog = useMemo(() => client?.bindSourceBrowser(account), [client, account])
  const reverse = useMemo(() => client?.bindReverseTrace(account, signal), [client, account, signal])
  const samples = useMemo(() => client?.bindSamples(account, signal), [client, account, signal])
  const runs = useMemo(() => client?.bindRuns(account, signal), [client, account, signal])
  const plans = useMemo(() => client?.bindPlans(account, signal), [client, account, signal])
  const planTemplates = useMemo(() => client?.bindTemplates(account, signal), [client, account, signal])
  const batch = useMemo(() => client?.bindBatchPreview(account, signal), [client, account, signal])
  const templates = useMemo(() => client?.bindTemplates(account, signal), [client, account, signal])
  const trace = useMemo(() => client && ({
    port: client.bindTrace(account, signal), scopeId: owner.generation,
  }), [client, account, signal, owner.generation])

  const lock = useCallback(() => {
    void access.logout().catch(() => access.close())
  }, [access])
  const [sync] = useState(() => captureSession(signal, setNotice, () => refreshDrafts(n => n + 1), lock))
  useLayoutEffect(() => {
    signal.addEventListener('abort', sync.close, { once: true })
    return () => {
      signal.removeEventListener('abort', sync.close)
      sync.close()
    }
  }, [signal, sync])

  // The mounted desks keep their own edits across notebook opens and syncs.
  // Only a session-wide transition could discard those drafts.
  const safeToChangeCapture = useCallback((offer?: WritingOffer) => {
    if (preferencesBusy.current || workflowDirty.current || resuming.current) return false
    if (workspace.current?.canLeave() === false) return false
    return sync.canChange(handle.current?.getState(), offer)
  }, [sync])

  const safeToLeave = useCallback(() =>
    !reportDirty.current && !samplesDirty.current && !runsDirty.current && !plansDirty.current && !templateDirty.current && !batchDirty.current &&
    !sync.busy() && safeToChangeCapture(), [safeToChangeCapture, sync])

  useLayoutEffect(() => access.registerEditor(() => safeToLeave() && !pending.current),
    [access, safeToLeave])

  useEffect(() => {
    function beforeUnload(event: BeforeUnloadEvent) {
      if (!safeToLeave()) { event.preventDefault(); event.returnValue = true }
    }
    window.addEventListener('beforeunload', beforeUnload, { signal })
    window.addEventListener('offline', () => setOffline(true), { signal })
    window.addEventListener('online', () => setOffline(false), { signal })
    if (!client || !('serviceWorker' in navigator)) return
    void navigator.serviceWorker.register('/sw.js', { type: 'module', updateViaCache: 'none' })
      .then(() => navigator.serviceWorker.ready)
      .then(() => { if (!signal.aborted) setShell(true) })
      .catch(() => { if (!signal.aborted) setMessage('当前无法准备离线页面，请在联网时使用。') })
  }, [client, safeToLeave, signal])

  const [reportsOpened, setReportsOpened] = useState(false)
  const reviewPicker = useMemo(() => modelsOpened ? client?.bindRecordPicker(account, lock) : undefined,
    [account, client, lock, modelsOpened])
  const reference = useMemo(() => reviewPicker && library ? {
    verify: reviewPicker.verify, readRecord: library.readRecord, executeRecordCommand: library.executeRecordCommand,
  } : undefined, [reviewPicker, library])
  const reports = useMemo(() => {
    if (!reportsOpened || !client) return
    const history = client.bindReportHistory(account, lock)
    return { picker: client.bindRecordPicker(account, lock).port, preview: history.preview, history,
      catalog: library, views: library && reportViewScope(library) }
  }, [account, client, library, lock, reportsOpened])

  const accountProps = useWebAccount(access,
    setChanging,
    confirmed => {
      onExit()
      void access.logout().then(() => onExit(confirmed ? '口令已修改，请使用新口令重新登录。' : '口令修改结果未确认，请重新登录核实。'),
        () => { access.close(); onExit('请重新打开页面核实账号状态。') })
    })

  const open = useCallback(async (id: string, show: boolean, offer?: WritingOffer) => {
    if (pending.current || signal.aborted) return
    if (sync.owns(id)) { setMessage('这份草稿仍在同步，请等待完成或先停止同步。'); return }
    if (!safeToChangeCapture(offer)) { setMessage(keep); return }
    setMessage('')
    pending.current = true
    setOpening(true)
    const lifetime = new AbortController()
    try {
      const opened = await openWebCapture(db, owner, account, id,
        AbortSignal.any([signal, lifetime.signal]), client, true)
      const props = { ...opened, draftPort: sync.guard({ lifetime, props: opened }, () =>
        setMessage('一次只能同步一份。这份草稿已保存在本机，请稍后再试。')) }
      const key = crypto.randomUUID()
      // The original may finish during the local read. Only continue the
      // user's request if the same clean revision is still displayed.
      if (signal.aborted || !safeToChangeCapture(sync.busy() ? offer : undefined) ||
          (offer && (opened.initialSnapshot || !sync.detach(offer, handle.current?.getState())))) {
        lifetime.abort()
        if (!signal.aborted) setMessage(keep)
        return
      }
      // Any foreground result during the read now belongs to the labelled
      // previous draft. Do not present it as a receipt for the empty editor.
      if (offer) setMessage('')
      else setNotice(previous => previous?.phase === 'finished' && previous.draftId === id ? undefined : previous)
      setEditor({ key, props, lifetime, open: show })
      setArea('home')
      if (initialHome.current && preferences && !show) {
        initialHome.current = false
        void preferences.read(signal).then(value => {
          if (signal.aborted || pinsSaved.current) return
          setPins(value.pins)
          if (!untouched.current || value.home === 'workbench' || !navigator.onLine) return
          setDestination({ tab: value.home })
          setCatalogOpened(true)
          setArea('catalog')
        }).catch(() => { if (!signal.aborted) setMessage('首页设置暂不可用，已打开工作台。') })
      }
    } catch {
      lifetime.abort()
      if (!signal.aborted) {
        setMessage('暂时无法打开这份草稿，原件已保留。请重新打开或使用原账号登录。')
        await access.reconcile()
      }
    } finally {
      pending.current = false
      if (!signal.aborted) setOpening(false)
    }
  }, [access, account, client, db, owner, preferences, safeToChangeCapture, signal, sync])

  useEffect(() => { void open(crypto.randomUUID(), false) }, [open])
  useLayoutEffect(() => {
    if (editor?.open) handle.current?.openCapture()
    return () => {
      if (editor && !sync.retained(editor.lifetime)) editor.lifetime.abort()
    }
  }, [editor, sync])

  function navigate(next: Area) {
    if (resuming.current) { setMessage(keep); return }
    if (next === 'workflow') setWorkflowOpened(true)
    if (next === 'catalog') {
      if (!library || (offline && !catalogOpened)) return
      setCatalogOpened(true)
    }
    if (next === 'samples') {
      if (!samples || (offline && !samplesOpened)) return
      setSamplesOpened(true)
    }
    if (next === 'runs') {
      if (!plans || !samples || !runs || (offline && !runsOpened)) return
      setRunsOpened(true)
    }
    if (next === 'plans') {
      if (!plans || (offline && !plansOpened)) return
      setPlansOpened(true)
    }
    if (next === 'batch') {
      if (!batch || (offline && !batchOpened)) return
      setBatchOpened(true)
    }
    if (next === 'templates') {
      if (!templates || (offline && !templatesOpened)) return
      setTemplatesOpened(true)
    }
    if (next === 'trash' && workspace.current?.canLeave() === false) {
      setMessage('请先保存或处理记录与日历中的编辑，再打开回收站。')
      return
    }
    if (next === 'reports') {
      if (!client || (offline && !reportsOpened)) return
      setReportsOpened(true)
    }
    if (next === 'models') {
      if (!preferences || !catalog || offline) return
      if (preferencesBusy.current) { setMessage('请先保存或放弃首页设置的修改。'); return }
      setSettings(false)
      setModelsOpened(true)
    }
    if (next === 'backup') setBackupOpened(true)
    if (next === 'pending' && area !== next) setMessage('')
    // Unmount the account subview so a receipt (including a late one) cannot
    // survive navigation in the otherwise persistent capture workspace.
    if (next !== 'home' && handle.current?.getState().viewMode === 'account') handle.current.returnToContext()
    setArea(next)
  }

  function goToRecords(next: Destination) {
    if (!library || (offline && !catalogOpened)) { setMessage('请联网后打开实验库。'); return }
    if (resuming.current || workspace.current?.canLeave() === false) { setMessage(keep); return }
    setDestination(next)
    navigate('catalog')
  }

  function goHome(add: boolean) {
    if (resuming.current || opening || !handle.current) { setMessage(keep); return }
    navigate('home')
    if (add) handle.current.openCapture('manual')
    else if (handle.current.getState().viewMode !== 'workbench') handle.current.returnToContext()
  }

  function goToSection(id: NavId) {
    switch (id) {
      case 'workbench': return goHome(false)
      case 'library': return goToRecords({ tab: 'library' })
      case 'daily': return goToRecords({ tab: 'calendar' })
      case 'inbox': return goToRecords({ tab: 'organize' })
      case 'workflow': return navigate('workflow')
      case 'files':
        if (!catalog || offline) { setMessage('请联网后打开来源库。'); return }
        navigate('remote')
    }
  }

  function readyToSend(draftId: string, version: number) {
    if (!editor || signal.aborted) return false
    if (sync.busy()) { setMessage('请等待上一份同步完成，或先停止同步。'); return false }
    try {
      editor.props.assertCanSend(draftId, version)
      return true
    } catch (error) {
      const code = error instanceof Error ? error.message : ''
      if (code === 'SESSION_EXPIRED' || code === 'STALE_SESSION') lock()
      else if (code === 'FILE_TOO_LARGE') setMessage('原件超过当前大小上限，请改为仅登记位置或移除后重新保存。原版本仍保留在本机。')
      else if (code === 'INVALID_INPUT') setMessage('请重新确认大文件上传并保存草稿，再发起同步。已发起的版本请到“待续传”核实。')
      else setMessage(keep)
      return false
    }
  }

  function askToSend(link: boolean) {
    if (!client || pending.current || signal.aborted || intent) return
    const state = handle.current?.getState()
    if (!state || state.sessionLocked || !safeToChangeCapture() || !state.loadedBaseVersion ||
        state.loadedBaseVersion !== state.committedVersion) {
      setMessage('请先保存当前草稿，确认没有冲突或正在进行的操作。')
      return
    }
    if (state.saveState.state === 'synced') {
      setMessage('这个版本已经同步，可在来源库查看。')
      return
    }
    if (!readyToSend(state.draftId, state.loadedBaseVersion)) return
    setMessage('')
    try {
      setIntent({ draftId: state.draftId, version: state.loadedBaseVersion,
        ...(link ? { picker: client.bindRecordPicker(account, lock) } : {}) })
    } catch { lock() }
  }

  async function send(selected?: readonly RecordChoice[]) {
    if (pending.current || signal.aborted || !editor || !client || !intent) return
    const { draftId, version, picker } = intent
    function unchanged() {
      const state = handle.current?.getState()
      return state && state.draftId === draftId && state.loadedBaseVersion === version &&
        state.committedVersion === version && safeToChangeCapture() && !state.sessionLocked
    }
    pending.current = true
    setSending(true)
    try {
      if (!unchanged()) throw new Error('DRAFT_CHANGED')
      if (!readyToSend(draftId, version)) return
      if (picker && selected) {
        const check = new AbortController()
        const lifetime = AbortSignal.any([signal, check.signal, AbortSignal.timeout(30000)])
        setChecking(check)
        const targets = await picker.verify(selected, lifetime)
        lifetime.throwIfAborted()
        setChecking(undefined)
        if (!unchanged() || signal.aborted) throw new Error('DRAFT_CHANGED')
        if (!readyToSend(draftId, version)) return
        await db.pinReference(owner, draftId, version, targets, signal, account)
      } else if (!picker && !selected) await db.pinNote(owner, draftId, version, signal, account)
      else throw new Error('INVALID_INPUT')
      if (!unchanged() || signal.aborted) throw new Error('DRAFT_CHANGED')
      await editor.props.draftPort.retry(draftId, version)
    } catch (cause) {
      if (!signal.aborted) {
        const code = cause instanceof Error ? cause.message : ''
        if (code === 'SESSION_EXPIRED' || code === 'STALE_SESSION') { lock(); return }
        if (code === 'POLICY_CHANGED') { setMessage('上传限制已变化，本次未提交。请重新加载页面后核对草稿。'); return }
        if (code === 'CHECK_CANCELLED') { setMessage('已取消核对，本次未提交。'); return }
        setMessage(code === 'VERSION_CONFLICT' || code === 'NOT_FOUND'
          ? '记录版本已变化或已不可用。本次未提交，请重新选择并核对。'
          : code === 'REFERENCE_ALREADY_PINNED'
            ? '这个版本已确认其他同步目标，无法更改。请到“待续传”核实原操作。'
            : '暂时无法同步。请确认已保存最新版本、上传选择和登录状态，本机草稿仍保留。')
        await access.reconcile()
      }
    } finally {
      pending.current = false
      setChecking(undefined)
      setSending(false)
      setIntent(undefined)
    }
  }

  async function exit(choice: string) {
    function refuse(code: string): never {
      setMessage(mapAccountError(code, 'logout'))
      throw new Error(code)
    }
    function checkLocalEdits() {
      if (safeToLeave() && !pending.current) return
      if (batchDirty.current) refuse('UNSAVED_BATCH')
      if (samplesDirty.current) refuse('UNSAVED_SAMPLES')
      if (runsDirty.current) refuse('UNSAVED_RUNS')
      if (plansDirty.current) refuse('UNSAVED_PLANS')
      if (templateDirty.current) refuse('UNSAVED_TEMPLATES')
      if (preferencesBusy.current) refuse('UNSAVED_PREFERENCES')
      if (reportDirty.current) refuse('UNSAVED_REPORT')
      if (workflowDirty.current) refuse('UNSAVED_WORKFLOW')
      refuse('LOCAL_COPY_REQUIRED')
    }
    const removal = choice === 'clear-local' ? clear.current : undefined
    if (choice === 'clear-local' && (!removal || !count || removal.total !== count)) refuse('DRAFT_CHANGED')
    checkLocalEdits()
    const peersReady = await access.checkPeers()
    checkLocalEdits()
    if (!peersReady) refuse('PEER_NOT_READY')
    try {
      onExit()
      const outcome = await access.logout(removal?.commit)
      if (outcome === 'unchanged') {
        onExit('本次退出未执行，请重新核对本机草稿和登录状态。')
        return
      }
      const result = removal ? '本机未传项已清除。' : '本机草稿已保留。'
      onExit(outcome === 'revoked' ? '已退出，' + result : result + '此浏览器已锁定，服务器会话尚未确认撤销。请联网后重新登录。')
    } catch (error) {
      onExit('')
      refreshDrafts(n => n + 1)
      refuse(logoutFailureCode(error))
    }
  }

  const activeNav = area === 'catalog' ? destination.tab === 'calendar' ? 'daily' :
    destination.tab === 'organize' ? 'inbox' : 'library' :
    area === 'workflow' ? 'workflow' : area === 'remote' ? 'files' : 'workbench'
  return <div className={styles.host} inert={changing}>
    <AppShell activeNav={activeNav} onNavigate={goToSection} pageTitle={sections[area]}
      searchQuery={query} onSearchChange={setQuery} searchPlaceholder="搜索记录、文件和原文"
      onSearchSubmit={value => goToRecords({ tab: 'find', query: value.trim() })}
      onPrimaryAction={() => goHome(true)} onMobileTabAction={tab => {
        if (tab === 'add') goHome(true)
        if (tab === 'find') goToRecords({ tab: 'find' })
        if (tab === 'more') navigate('more')
      }}>
    <div className={styles.tools} data-more={area === 'more'}>
    <nav aria-label="实验手记" className={styles.bar}>
      <button type="button" aria-pressed={area === 'home'} onClick={() => navigate('home')}>录入</button>
      <button type="button" aria-pressed={area === 'local'} onClick={() => navigate('local')}>本机草稿</button>
      <button type="button" aria-pressed={area === 'pending'} onClick={() => navigate('pending')}>待续传</button>
      <button type="button" aria-pressed={area === 'remote'} disabled={!catalog || offline}
        onClick={() => navigate('remote')}>来源库</button>
      <button type="button" aria-pressed={area === 'catalog'} disabled={!library || (offline && !catalogOpened)}
        onClick={() => navigate('catalog')}>记录与日历</button>
      <button type="button" aria-pressed={area === 'samples'} disabled={!samples || (offline && !samplesOpened)}
        onClick={() => navigate('samples')}>样品台账</button>
      <button type="button" aria-pressed={area === 'plans'} disabled={!plans || (offline && !plansOpened)}
        onClick={() => navigate('plans')}>实验计划</button>
      <button type="button" aria-pressed={area === 'runs'} disabled={!plans || !samples || !runs || (offline && !runsOpened)}
        onClick={() => navigate('runs')}>运行与测量</button>
      <button type="button" aria-pressed={area === 'batch'} disabled={!batch || (offline && !batchOpened)}
        onClick={() => navigate('batch')}>批量预检</button>
      <button type="button" aria-pressed={area === 'templates'} disabled={!templates || (offline && !templatesOpened)}
        onClick={() => navigate('templates')}>记录模板</button>
      <button type="button" aria-pressed={area === 'reports'} disabled={!client || (offline && !reportsOpened)}
        onClick={() => navigate('reports')}>比较与简报</button>
      <button type="button" aria-pressed={area === 'models'} disabled={!catalog || !preferences || offline}
        onClick={() => navigate('models')}>AI 整理</button>
      <button type="button" aria-pressed={area === 'backup'} disabled={!backup}
        onClick={() => navigate('backup')}>私有备份</button>
      <button type="button" aria-pressed={area === 'trash'} disabled={!trash}
        onClick={() => navigate('trash')}>回收站</button>
      {area === 'home' && <button type="button" disabled={!client || offline || opening || sending || sync.busy()}
        onClick={() => askToSend(false)}>新建手记并同步</button>}
      {area === 'home' && <button type="button" disabled={!client || offline || opening || sending || sync.busy()}
        onClick={() => askToSend(true)}>关联已有记录</button>}
      {area === 'home' && <button type="button" disabled={opening || sending}
        onClick={() => setDiscard(true)}>放弃本次编辑</button>}
      {!offline && !client && <button type="button" onClick={() => {
        if (safeToLeave() && !pending.current) location.reload()
        else setMessage(keep)
      }}>重新验证登录</button>}
      <span role="status">{offline ? '离线 · 请先保存本机' : !client ? '已联网 · 保存后重新打开页面验证身份' :
        shell ? '已准备离线页面' : '在线'}</span>
      {count !== undefined && count > 0 && <span role="status">有 {count} 项未同步。退出时默认保留，清空需另行确认。</span>}
      <button type="button" onClick={() => void exit('keep-local').catch(() => {})}>保留草稿退出</button>
      <button type="button" disabled={!settings && (!preferences || offline)} aria-expanded={settings}
        onClick={() => {
          if (preferencesBusy.current) setMessage('请先保存或放弃首页修改，等待保存完成后再收起。')
          else { setSettings(value => !value); setMessage('') }
        }}>首页设置</button>
      {pins.includes('daily') && <button type="button" onClick={() => goToSection('daily')}>打开每日记录</button>}
      {pins.includes('workflow') && <button type="button" onClick={() => goToSection('workflow')}>打开工作流</button>}
    </nav>
    {area === 'home' && library && !offline && <PinnedSearchViews catalog={library}
      open={structuredViewId => goToRecords({ tab: 'library', structuredViewId })} />}
    {settings && preferences && <HomePreferences port={preferences} signal={signal} offline={offline} protect={protectPreferences}
      saved={value => { pinsSaved.current = true; setPins(value.pins); setMessage("") }} />}
    </div>
    {area === 'more' && <section className={styles.shortcuts} aria-label="其他功能">
      <button type="button" onClick={() => goToSection('daily')}>每日记录</button>
      <button type="button" onClick={() => goToSection('inbox')}>待整理与拆合</button>
      <button type="button" onClick={() => goToSection('workflow')}>工作流</button>
    </section>}
    {message && <p className={styles.problem} role="alert">{message}</p>}
    {notice?.phase === 'current' && area === 'home' && <div className={styles.transfer}>
      <span role="status">正在同步。连接中断后会自动重试，最多三次。</span>
      <button type="button" disabled={opening || sending}
        onClick={() => void open(crypto.randomUUID(), true, notice)}>另写一份</button>
    </div>}
    {notice && notice.phase !== 'current' && <section className={styles.transfer} aria-label="上一份草稿">
      <span role="status">上一份草稿 {notice.draftId.slice(0, 8)} · 第 {notice.version} 版 · {
        notice.phase === 'finished' ? notice.message : notice.phase === 'stopping'
          ? '正在停止同步，核实已收到的内容…' : '正在后台同步。可继续记录并保存到本机。'}</span>
      {notice.phase === 'finished'
        ? <button type="button" onClick={() => setNotice(undefined)}>收起同步结果</button>
        : <button type="button" disabled={notice.phase === 'stopping'} onClick={sync.cancel}>停止上一份同步</button>}
    </section>}
    {opening && <p role="status">正在打开草稿…</p>}
    <Dialog open={discard} title="放弃本次编辑？" onClose={() => setDiscard(false)}
      footer={<button className={styles.confirm} type="button" onClick={() => {
        const state = handle.current?.getState()
        if (state && state.operationPhase === 'idle' && state.saveState.state !== 'syncing' &&
            !state.pendingNativeRequest && !pending.current) {
          handle.current?.startNewDraft()
          setMessage('')
        } else setMessage(keep)
        setDiscard(false)
      }}>确认放弃</button>}>
      <p>将清除当前页面未保存的文字和附件。已保存的版本和原件不受影响。</p>
    </Dialog>
    {intent?.picker && <RecordPicker port={intent.picker.port} version={intent.version} sending={sending}
      onCancelCheck={checking ? () => checking.abort(new Error('CHECK_CANCELLED')) : undefined}
      onConfirm={rows => void send(rows)} onClose={() => { if (!pending.current) setIntent(undefined) }}
      onError={error => {
        if (error instanceof Error && ['SESSION_EXPIRED', 'STALE_SESSION'].includes(error.message)) lock()
        else void access.reconcile()
      }} />}
    <Dialog open={Boolean(intent && !intent.picker)} onClose={() => { if (!sending) setIntent(undefined) }}
      dismissible={!sending} title="将已保存版本同步为手记"
      footer={<button className={styles.confirm} type="button" disabled={sending}
        onClick={() => void send()}>确认同步</button>}>
      <p>将草稿第 {intent?.version} 版的文字与托管原件上传，外部文件只登记位置。确认后此版本固定为独立手记，重试不会另建一份。修改后保存的新版本会另建手记，不能用来重试旧版本。</p>
    </Dialog>
    <div hidden={area !== 'home'} inert={opening}>
      {editor && <AllowDirectory.Provider value={true}><CaptureDraftWorkspace key={editor.key} {...editor.props}
        unsyncedCount={count} accountProps={accountProps} offline={offline || !client} controllerRef={handle} onLogout={exit} onSessionExpired={lock}
        onDraftSnapshotAccepted={({ state }) => {
          if (sync.retained(editor.lifetime)) return
          if (state.state !== 'syncing') refreshDrafts(n => n + 1)
          if (state.state === 'syncing') setMessage('')
          else if (state.state === 'synced') setMessage('已核验记录和全部来源，可在来源库查看。')
          else if ((state.state === 'failed' || state.state === 'partial') &&
              editor.props.transferFailure() === 'POLICY_CHANGED') {
            setMessage('上传限制已变化。请重新加载页面后核对再续传，本机草稿仍保留。')
          } else if (state.state === 'failed' && state.code === 'QUOTA_EXCEEDED') {
            setMessage('服务器可用空间不足，无法接收全部原件。本机草稿仍在，空间恢复后请到“待续传”核实。')
          } else if (state.state === 'failed' && state.code === 'VERSION_CONFLICT') {
            setMessage('记录版本已变化，关联未确认。请保留本机草稿并核对最新记录，系统不会自动改挂。')
          } else if (state.state === 'failed') setMessage('尚未确认同步，请检查登录、网络和手记关联后重试。')
          else if (state.state === 'partial') {
            const problem = editor.props.transferFailure() === 'QUOTA_EXCEEDED' ? '服务器可用空间不足。' : ''
            setMessage(problem + '正文已收到，附件待传 ' + state.pendingCount + ' 项。请保留本机草稿，稍后到“待续传”核实。')
          }
          else if (state.state === 'local') setMessage('')
        }}
        onOpenPending={() => navigate('pending')} /></AllowDirectory.Provider>}
    </div>
    {area === 'local' && <LocalDraftList db={db} owner={owner} onOpen={id => void open(id, true)} onLock={lock} />}
    {area === 'pending' && (sync.busy()
      ? <p role="status">请等待当前同步完成，或先停止同步，再核对待续传版本。</p>
      : <PendingTransfers port={transfers} offline={offline || !client} onLock={lock} onBusyChange={onResumeBusy} />)}
    {catalogOpened && library && <div hidden={area !== 'catalog'} inert={area !== 'catalog'}>
      <Suspense fallback={<p role="status">正在打开记录与日历…</p>}>
        <CatalogWorkspace key={owner.generation + '/' + catalogVersion} scopeKey={owner.generation} port={library} destination={destination}
          todayDate={localDay(new Date())} embedInShell={false} offline={offline}
          controllerRef={workspace} onOpenCapture={() => goHome(true)} />
      </Suspense>
    </div>}
    {samplesOpened && samples && <div hidden={area !== 'samples'} inert={area !== 'samples'}>
      <Suspense fallback={<p role="status">正在打开样品台账…</p>}>
        <SampleDesk client={samples} active={area === 'samples'} offline={offline}
          onLock={lock} onDirtyChange={onSamplesDirty}
          renderTrace={sample => reverse && area === 'samples' && !offline &&
            <SampleTrace port={reverse} scopeId={owner.generation} sample={sample} />} />
      </Suspense>
    </div>}
    {runsOpened && runs && plans && samples && <div hidden={area !== 'runs'} inert={area !== 'runs'}>
      <Suspense fallback={<p role="status">正在打开运行与测量…</p>}>
        <RunDesk client={runs} plans={plans} samples={samples} active={area === 'runs'} offline={offline}
          onLock={lock} onDirtyChange={onRunsDirty} />
      </Suspense>
    </div>}
    {plansOpened && plans && planTemplates && <div hidden={area !== 'plans'} inert={area !== 'plans'}>
      <Suspense fallback={<p role="status">正在打开实验计划…</p>}>
        <PlanDesk client={plans} templates={planTemplates} active={area === 'plans'} offline={offline}
          onLock={lock} onDirtyChange={onPlansDirty} />
      </Suspense>
    </div>}
    {batchOpened && batch && <div hidden={area !== 'batch'} inert={area !== 'batch'}>
      <Suspense fallback={<p role="status">正在打开批量预检…</p>}>
        <BatchWorkspace client={batch} offline={offline} onDirtyChange={onBatchDirty} />
      </Suspense>
    </div>}
    {templatesOpened && templates && <div hidden={area !== 'templates'} inert={area !== 'templates'}>
      <Suspense fallback={<p role="status">正在打开记录模板…</p>}>
        <StarterManager client={templates} generation={owner.generation} signal={signal} onLock={lock}
          active={area === 'templates'} offline={offline} onDirtyChange={onTemplateDirty} />
      </Suspense>
    </div>}
    {trash && <PrivateTrash port={trash} signal={signal} active={area === 'trash'} offline={offline}
      onLock={lock} onChange={() => {
        setCatalogOpened(false)
        setCatalogVersion(version => version + 1)
      }} />}
    {reports && <div hidden={area !== 'reports'} inert={area !== 'reports'}>
      <Suspense fallback={<p role="status">正在打开比较与简报…</p>}>
        <ReportDesk {...reports} onDirtyChange={onReportDirty} signal={signal} active={area === 'reports'} offline={offline} />
      </Suspense>
    </div>}
    {models && preferences && catalog && <div hidden={area !== 'models'} inert={area !== 'models'}>
      <Suspense fallback={<p role="status">正在打开 AI 整理…</p>}>
        <ModelDesk picker={reviewPicker?.port} reference={reference} models={models} preferences={preferences}
          catalog={catalog} library={library} signal={signal}
          active={area === 'models'} offline={offline} />
      </Suspense>
    </div>}
    {backupOpened && backup && <PrivateBackup active={area === 'backup'} port={backup} transfers={transfers} offline={offline}
      signal={signal} onPending={() => navigate('pending')} />}
    {backupOpened && restore && <div hidden={area !== 'backup'} inert={area !== 'backup'}>
      <PrivateRestore port={restore} signal={signal} offline={offline} />
    </div>}
    {workflowOpened && <div hidden={area !== 'workflow'} inert={area !== 'workflow'}>
      <WorkflowDesk onDirtyChange={onWorkflowDirty} access={access} offline={offline} active={area === 'workflow'} />
    </div>}
    {area === 'remote' && catalog && <SourceShelf catalog={catalog} load={load} trace={trace} onLock={lock} offline={offline}
      drafts={{ db, owner, account, signal, open: id => void open(id, true) }} />}
    </AppShell>
  </div>
}

function App() {
  const [access, setAccess] = useState<WebAccess>()
  const [starting, setStarting] = useState(true)
  const [notice, setNotice] = useState('')
  const [leaving, setLeaving] = useState(false)
  const locked = useCallback(() => {
    setAccess(undefined)
    setNotice('本机已锁定，请重新登录。')
  }, [])

  useEffect(() => {
    void storage.then(db => authorizeWeb(db, locked)).then(next => {
      if (next && !next.signal.aborted) setAccess(next)
    }).catch(() => setNotice('登录已失效或本机存储不可用，请联网后重新登录。'))
      .finally(() => setStarting(false))
  }, [locked])

  async function login(login: string, password: string, token?: string) {
    setNotice('')
    const next = await authorizeWeb(await storage, locked, { login, password, token })
    if (!next || next.signal.aborted) throw new Error('STALE_SESSION')
    setAccess(next)
  }

  if (starting) return <p role="status">正在检查本机登录…</p>
  if (!access) return <WebSignIn onLogin={login} onReset={async (code, secret) => resetWebPassword(await storage, code, secret)} busy={leaving} notice={notice} />
  return <Workspace key={access.owner.generation} access={access} onExit={message => {
    setLeaving(message === undefined)
    if (message !== undefined) setNotice(message)
  }} />
}

const root = document.getElementById('root')
if (!root) throw new Error('Missing root')
createRoot(root).render(<App />)
