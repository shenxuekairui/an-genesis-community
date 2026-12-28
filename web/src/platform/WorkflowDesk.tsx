import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Equal } from '@sinclair/typebox/value'
import type { MarkdownPreview } from '../../../contracts/markdown-export.ts'
import type { RecordDetail } from '../../../contracts/records.ts'
import { exportableMethod } from '../../../contracts/workflow-method.ts'
import type { CreateWorkflow, WorkflowList, WorkflowReceipt } from '../../../contracts/workflows.ts'
import { Dialog } from '../ui/Dialog.tsx'
import { WorkflowView, type WorkflowExportPayload } from '../views/workflow/index.ts'
import { WorkflowEditor } from './WorkflowEditor.tsx'
import { compose, draftFor } from './workflow-draft.ts'
import { workflowClient, WorkflowRejection, type WorkflowPage } from './workflow-client.ts'
import type { WebAccess } from './web-access.ts'
import styles from './workflow-desk.module.css'
import { viewRelations } from './workflow-graph.ts'
import { WorkflowMethod } from './WorkflowMethod.tsx'
import { HandoffDesk } from './HandoffDesk.tsx'

type Props = {
  access: Pick<WebAccess, 'owner' | 'client' | 'signal' | 'account'>
  active: boolean
  offline: boolean
  onDirtyChange?: (dirty: boolean) => void
}
type Port = ReturnType<typeof workflowClient>
type Attempt = { body: CreateWorkflow, operationId: string, base: WorkflowReceipt | undefined }

export function WorkflowDesk(props: Props) {
  return <Desk key={props.access.owner.generation} {...props} />
}

function Desk({ access, active, offline, onDirtyChange }: Props) {
  const [flows, setFlows] = useState<WorkflowList['items']>([])
  const [records, setRecords] = useState<readonly RecordDetail[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [page, setPage] = useState<WorkflowPage>()
  const [draft, setDraft] = useState(() => draftFor())
  const [editorKey, setEditorKey] = useState(0)
  const [discard, setDiscard] = useState(false)
  const [conflict, setConflict] = useState(false)
  const [attempt, setAttempt] = useState<Attempt>()
  const [problem, setProblem] = useState('')
  const [busy, setBusy] = useState('')
  const [extracting, setExtracting] = useState(false)
  const waiting = useRef(false)
  const { base } = draft
  const dirty = !!(extracting || base || draft.question || draft.title || draft.steps.length || attempt ||
    draft.gaps.some(Boolean) || draft.todos.some(Boolean))
  useLayoutEffect(() => {
    onDirtyChange?.(dirty)
    return () => onDirtyChange?.(false)
  }, [dirty, onDirtyChange])

  const binding = useMemo(() => {
    if (!active || offline || !access.client || access.signal.aborted) return
    const controller = new AbortController()
    const signal = AbortSignal.any([access.signal, controller.signal])
    return { controller, signal, port: workflowClient(access.client, access.account, signal),
      handoffs: access.client.bindHandoffs(access.account) }
  }, [access, active, offline])

  async function perform(label: string, work: (port: Port) => Promise<void>) {
    if (!binding || binding.signal.aborted || waiting.current) return
    waiting.current = true
    setBusy(label)
    setProblem('')
    try {
      await work(binding.port)
    } catch {
      if (!binding.signal.aborted) setProblem(label + '未完成，请检查连接和记录状态后重试。')
    } finally {
      if (!binding.signal.aborted) {
        waiting.current = false
        setBusy('')
      }
    }
  }

  function refresh() {
    return perform('读取工作流列表', async port => {
      const [list, result] = await Promise.all([port.list(), port.records()])
      binding!.signal.throwIfAborted()
      setFlows(list)
      setPage(prev => list.some(item => item.workflowId === prev?.workflowId) ? prev : undefined)
      setRecords(result.items)
      setCursor(result.nextCursor)
    })
  }

  useLayoutEffect(() => {
    waiting.current = false
    setBusy('')
    if (binding && !extracting) void refresh()
    return () => binding?.controller.abort()
  }, [binding])

  function show(workflowId: string, version: number) {
    void perform('读取工作流', async port => {
      const next = await port.read({ workflowId, version })
      binding!.signal.throwIfAborted()
      setPage(next)
    })
  }
  function reset() {
    // Discard the editor's undo snapshot along with the parent's draft.
    setEditorKey(key => key + 1)
    setDraft(draftFor())
    setAttempt(undefined)
    setConflict(false)
    setProblem('')
    setDiscard(false)
  }
  const body = compose(draft)
  function save(copy = false) {
    if (!body || (blocked && !copy)) return
    void perform('保存工作流', async port => {
      const request = attempt ?? { operationId: crypto.randomUUID(), body, base: copy ? undefined : base }
      setAttempt(request)
      let next: WorkflowPage
      try {
        next = await port.save(request.body, request.operationId, request.base)
      } catch (error) {
        binding!.signal.throwIfAborted()
        if (!(error instanceof WorkflowRejection)) throw error
        setAttempt(undefined)
        if (error.message === 'VERSION_CONFLICT') {
          setConflict(true)
        } else {
          setProblem('未能保存，已保留输入。请检查记录是否仍可访问、步骤状态和账号权限。')
        }
        return
      }
      binding!.signal.throwIfAborted()
      const { workflowId, snapshot: { version, title, code } } = next
      setFlows(rows => [{ workflowId, version, title, code }, ...rows.filter(item => item.workflowId !== workflowId)])
      setPage(next)
      reset()
    })
  }

  function remember(next: WorkflowPage, open: boolean) {
    if (binding?.signal.aborted) return
    const { workflowId, version, title, code } = next.detail
    setFlows(rows => [{ workflowId, version, title, code }, ...rows.filter(item => item.workflowId !== workflowId)])
    if (open) {
      setExtracting(false)
      setPage(next)
    }
  }
  if (!active && !extracting) return null
  const disabled = !binding || !!busy || extracting
  const latest = flows.find(row => row.workflowId === page?.workflowId)?.version
  const method = page?.detail.method
  const pin = method?.kind === 'plan' ? method : undefined
  const origins = pin ? flows.filter(row => row.code === pin.code) : []
  const origin = origins.length === 1 ? origins[0] : undefined
  const canDownload = !!(pin && origin && exportableMethod(pin.snapshot))
  function downloadPinned() {
    if (disabled || !binding || !canDownload || !pin || !origin) return
    void perform('下载方法模板包', async port => {
      // The list identifies the source, never the version to share.
      const template = await port.read({ workflowId: origin.workflowId, version: pin.snapshot.version })
      binding.signal.throwIfAborted()
      const fixed = template.detail.method
      if (template.detail.code !== pin.code || fixed?.kind !== 'template' || !Equal(fixed.snapshot, pin.snapshot) ||
          !Equal(fixed.experiments ?? [], pin.experiments ?? [])) throw new Error('METHOD_MISMATCH')
      await port.downloadMethod(template, 'package')
    })
  }
  const stale = base && flows.some(row => row.workflowId === base.workflowId && row.version > base.version)
  const blocked = !!(conflict || stale) && !attempt
  return <section className={styles.desk} aria-label="工作流" hidden={!active}>
    <header className={styles.bar}>
      <h2>工作流</h2>
      <button className={styles.secondary} type="button" disabled={disabled} onClick={() => void refresh()}>刷新列表</button>
    </header>
    {!binding && <p role="status">联网并验证账号后才能读取和保存工作流。</p>}
    {busy && <p role="status">{busy}中…</p>}
    {problem && <p role="alert">{problem}</p>}
    <div className={styles.columns}>
      <aside className={styles.saved} aria-label="已保存的工作流">
        <button type="button" className={styles.flow} aria-pressed={!page} disabled={!!busy || extracting}
          onClick={() => setPage(undefined)}>{base ? '继续修订工作流' : dirty ? '继续新建工作流' : '新建工作流'}</button>
        {flows.map(({ workflowId, version, title, code }) =>
          <button key={workflowId} type="button" className={styles.flow} disabled={disabled}
            aria-pressed={page?.workflowId === workflowId}
            onClick={() => show(workflowId, version)}>
            <small>{code} · 第 {version} 版</small>{title}
          </button>)}
        {!flows.length && binding && !busy && !problem && <p>还没有保存的工作流。</p>}
      </aside>
      {page ? <article className={styles.card}>
        <div className={styles.controls}>
          <strong aria-live="polite">第 {page.snapshot.version} 版</strong>
          <button className={styles.secondary} type="button" disabled={disabled || page.snapshot.version <= 1}
            onClick={() => show(page.workflowId, page.snapshot.version - 1)}>上一版</button>
          <button className={styles.secondary} type="button" disabled={disabled || !latest || page.snapshot.version >= latest}
            onClick={() => show(page.workflowId, page.snapshot.version + 1)}>下一版</button>
          {page.detail.method?.kind !== 'template' &&
            <button className={styles.secondary} type="button" disabled={disabled || dirty || latest !== page.snapshot.version}
              onClick={() => { setDraft(draftFor(page)); setPage(undefined); setProblem('') }}>修订工作流</button>}
        </div>
        {dirty && !extracting && <p>已有未保存的编辑，请先返回继续处理。</p>}
        {latest && latest > page.snapshot.version && <p>正在查看历史版本，可单独导出。修订请打开最新版本。</p>}
        <WorkflowMethod key={'method/' + page.workflowId + '/' + page.detail.version} page={page} port={binding?.port}
          canEdit={latest === page.detail.version && !busy && (!dirty || extracting)} remember={remember}
          extracting={extracting} onExtract={setExtracting} onBusy={setBusy} />
        {binding && !extracting && page.detail.method?.kind !== 'template' &&
          <Timeline key={'timeline/' + page.workflowId + '/' + page.snapshot.version} page={page}
            port={binding.port} disabled={disabled}>
            <div className={styles.exportRow}>
              <div>
                <h4>仅方法模板 · ZIP</h4>
                {pin ? <>
                  <small>沿用 {pin.code} 第 {pin.snapshot.version} 版的空白方法和必要定义，不含执行记录和附件。</small>
                  {!canDownload && <small>无法确认可导出的原模板，请刷新列表并核对方法版本。</small>}
                </> : <small>本版未绑定方法模板。{!page.detail.steps.length ? '请先补充步骤。' :
                  latest !== page.snapshot.version ? '可在最新版提取方法。' :
                    '可先在上方选择“提取方法”，核对并保存后再下载。'}</small>}
              </div>
              {canDownload && <button type="button" className={styles.secondary}
                disabled={disabled} onClick={downloadPinned}>下载方法模板包</button>}
            </div>
            <HandoffDesk target={{ workflowId: page.workflowId, version: page.detail.version }}
              client={binding.handoffs} signal={binding.signal} disabled={disabled} />
          </Timeline>}
      </article> : <form className={styles.card} onSubmit={e => { e.preventDefault(); save() }}>
        {base && <h3>基于第 {base.version} 版修订</h3>}
        {blocked && <p role="alert">已有更新版本，未覆盖任何内容。请刷新列表，打开新版核对。
          可点“继续修订工作流”返回本次输入，另存为新工作流。</p>}
        <fieldset className={styles.editor} disabled={!!busy || !!attempt}>
          <WorkflowEditor key={editorKey} draft={draft} records={records} onChange={setDraft}>
            {!records.length && binding && !busy && !problem && <p>还没有可引用的记录，可新增文字步骤。</p>}
            {cursor && <button type="button" className={styles.secondary} disabled={disabled}
              onClick={() => void perform('加载更多记录', async port => {
                const result = await port.records(cursor)
                binding!.signal.throwIfAborted()
                setRecords(rows => [...rows, ...result.items.filter(item => !rows.some(r => r.recordId === item.recordId))])
                setCursor(result.nextCursor)
              })}>更多记录</button>}
          </WorkflowEditor>
        </fieldset>
        {attempt && !busy && <p role="alert">保存结果尚未核实。请用原请求重试，避免重复创建。</p>}
        <div className={styles.bar}>
          {blocked ? <button className={styles.primary} disabled={disabled || !body} type="button"
            onClick={() => save(true)}>另存为新工作流</button> :
            <button className={styles.primary} disabled={disabled || !body} type="submit">
              {attempt ? '核实保存结果' : base ? '保存修订' : '保存工作流'}
            </button>}
          {dirty && <button type="button" disabled={!!busy} className={styles.secondary}
            onClick={() => setDiscard(true)}>放弃本次编辑</button>}
        </div>
        <Dialog open={discard} title="放弃工作流编辑？" onClose={() => setDiscard(false)}
          footer={<button type="button" className={styles.secondary} onClick={reset}>确认放弃</button>}>
          {attempt ? '上次保存可能已生效。请先核对列表，放弃后将无法用原请求重试。' :
            '将清空本次未保存的输入，已保存的版本不会改变。'}
        </Dialog>
      </form>}
    </div>
  </section>
}

type Preview = {
  view: MarkdownPreview
  trigger: HTMLElement | null
  operationId: string
  finish: (saved: boolean) => void
}

function Timeline({ page, port, disabled, children }: {
  page: WorkflowPage, port: Port, disabled: boolean, children: ReactNode
}) {
  const [preview, setPreview] = useState<Preview>()
  const [busy, setBusy] = useState(false)
  const [allowMissing, setAllowMissing] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const { snapshot } = page

  async function open(payload?: WorkflowExportPayload, button?: HTMLButtonElement) {
    if (disabled || busy) throw new Error('BUSY')
    // Once disabled during the request, the opener is no longer active.
    const trigger = button ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    setBusy(true)
    setError('')
    setNotice('')
    setAllowMissing(false)
    let view: MarkdownPreview
    try {
      const code = payload?.snapshot.scope === 'record' ? payload.snapshot.record.code : undefined
      view = await port.preview(page, code)
    } catch (cause) {
      setError('预览未完成，请核对记录和原件后重试。')
      throw cause
    } finally {
      setBusy(false)
    }
    // The embedded timeline also offers single-record export. Its success
    // notice must wait for the same server confirmation and byte checks.
    return new Promise<void>((resolve, reject) => {
      const active = document.activeElement
      const returnTo = active instanceof HTMLElement && active !== document.body ? active : trigger
      setPreview({ view, trigger: returnTo, operationId: crypto.randomUUID(), finish: saved =>
        saved ? resolve() : reject(new Error('EXPORT_CANCELLED')) })
    })
  }

  async function download() {
    if (disabled || busy || !preview || (preview.view.missing && !allowMissing)) return
    setError('')
    setBusy(true)
    try {
      await port.download(preview.view, allowMissing, preview.operationId)
      setNotice('已发起下载，请在浏览器下载列表中查看 Markdown。')
      preview.finish(true)
      setPreview(undefined)
    } catch {
      setError('未能确认下载。请重试，或关闭后重新预览。')
    } finally {
      setBusy(false)
    }
  }
  const view = preview?.view
  return <>
    <h3>{snapshot.title}</h3>
    <section className={styles.exports} aria-label="导出选择">
      <div className={styles.exportRow}>
        <div>
          <h4>本次经过 · Markdown</h4>
          <small>列出本版的步骤、记录、依据和缺项，不附原件。
            {snapshot.records.some(row => row.kind === 'discussion') && '本版含讨论，分享前请核对正文。'}</small>
        </div>
        <button type="button" className={styles.primary} disabled={disabled || busy}
          onClick={event => void open(undefined, event.currentTarget).catch(() => {})}>预览导出</button>
      </div>
      {children}
    </section>
    {notice && <p role="status">{notice}</p>}
    {!preview && error && <p role="alert">{error}</p>}
    <WorkflowView readOnly workflowKey={page.workflowId} snapshot={snapshot} onExportMarkdown={open}
      methodVersion={page.detail.method?.snapshot.version}
      stepRelations={viewRelations(page.detail)} />
    <Dialog open={!!preview} title="核对 Markdown 导出" returnFocusTo={preview?.trigger} dismissible={!busy} onClose={() => {
      if (busy) return
      preview?.finish(false)
      setPreview(undefined)
      setError('')
    }} footer={<button type="button" className={styles.primary}
      disabled={disabled || busy || (!!view?.missing && !allowMissing)} onClick={() => void download()}>
      确认导出 Markdown
    </button>}>
      {view && <>
        <strong>{view.counts.records} 条记录 · {view.counts.steps} 个步骤 · {view.counts.distinctRuns} 次实验</strong>
        <p>{view.bytes} 字节 · 外部引用 {view.external} 项 · 缺失 {view.missing} 项</p>
        {view.privateWarnings.map((warning, index) => <p key={index}>{warning}</p>)}
        {view.missing > 0 && <label><input type="checkbox" checked={allowMissing} disabled={busy}
          onChange={e => setAllowMissing(e.target.checked)} />我已核对缺失项，同意继续导出</label>}
        {error && <p role="alert">{error}</p>}
        <pre className={styles.preview}>{view.markdown}</pre>
      </>}
    </Dialog>
  </>
}
