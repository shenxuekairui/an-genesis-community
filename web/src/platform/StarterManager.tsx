import { useId, useLayoutEffect, useRef, useState } from 'react'
import { isStarterTemplate, type StarterTemplate } from '../../../contracts/record-template.ts'
import type { TemplatePage } from '../../../contracts/template-catalog.ts'
import type { TemplateVersion } from '../../../contracts/template-version.ts'
import { Dialog, LibraryIcon, SyncingIcon } from '../ui/index.ts'
import type { starterClient } from './starter-client.ts'
import { StarterRevision } from './StarterRevision.tsx'
import './StarterManager.css'

type Client = ReturnType<typeof starterClient>
type Props = {
  client: Client | null
  generation: number | string
  signal: AbortSignal
  onLock?: () => void
  onDirtyChange?: (dirty: boolean) => void
  active?: boolean
  offline?: boolean
}
type Preview = {
  content: StarterTemplate
  installed?: TemplateVersion
  confirming?: boolean
  trigger: HTMLButtonElement
}
type Write = { operationId: string, title: string } & (
  { kind: 'install', key: string } | { kind: 'remove', original: TemplateVersion }
)
type Action = Write | { kind: 'list', after?: string, all?: boolean, saved?: TemplateVersion } |
  { kind: 'read', id: string, trigger: HTMLButtonElement, version?: number, head?: TemplateVersion }
type Entry = { content: StarterTemplate, description: string, fields: number }
type FieldInput = StarterTemplate['modules'][number]['fields'][number]['definition']['input']

const inputNames = {
  text: '文本', datetime: '日期时间', single: '单选', multiple: '多选', reference: '引用',
}
const roles = {
  planned: '计划', actual: '实际', observation: '观察', result: '结果', interpretation: '解释', hypothesis: '假设',
}
const rowLabels = { run: '一次运行', sample: '一个样品', reading: '一条读数' }

function describe(input: FieldInput): string {
  if (input.kind === 'quantity') return '数值 · ' + input.unit
  if (input.kind === 'table') return '重复表格 · ' + input.columns.map(c => c.label + '（' + describe(c.input) + '）').join('、')
  return inputNames[input.kind] + ('options' in input ? ' · ' + input.options.join('、') : '')
}

function Structure({ content }: { content: StarterTemplate }) {
  if (!content.modules.length) return <p>空白模板，没有预设模块或字段。</p>
  return <div className="starter-structure">
    {content.rowKind && <p>批量录入时，每行代表{rowLabels[content.rowKind]}。</p>}
    {content.modules.map(section => <details key={section.key}>
      <summary>{section.label} · {section.fields.length} 个字段{section.hidden && ' · 默认隐藏'}</summary>
      {section.fields.map(field => <div key={field.key}>
        <strong>{field.definition.label}</strong>{field.hidden && ' · 默认隐藏'}
        <small>{roles[field.definition.role]} · {describe(field.definition.input)}</small>
        <p>{field.hint ?? field.definition.meaning}</p>
        {(field.compare || field.archivePrompt) && <small>
          {[field.compare && '可对比', field.archivePrompt && '归档时提醒'].filter(Boolean).join(' · ')}
        </small>}
      </div>)}
    </details>)}
  </div>
}

function errorCode(error: unknown) {
  if (error && typeof error === 'object' && 'code' in error) return error.code
  return error instanceof Error ? error.message : ''
}

const refused = new Set<unknown>(['INVALID_INPUT', 'FORBIDDEN', 'NOT_FOUND', 'VERSION_CONFLICT', 'OPERATION_REUSED'])

// A bound client owns both issued template handles and pagination cursors.
// Replace the entire panel before rendering any part of another session.
export function StarterManager({ client, signal, generation, onLock, onDirtyChange, active = true, offline = false }: Props) {
  const [binding, setBinding] = useState({ client, signal, generation, epoch: 0 })
  if (client !== binding.client || signal !== binding.signal || !Object.is(generation, binding.generation)) {
    setBinding({ client, signal, generation, epoch: binding.epoch + 1 })
    return null
  }
  if (!client) return null
  return <Panel key={binding.epoch} client={client} signal={signal} onLock={onLock}
    visible={active} offline={offline} onDirtyChange={onDirtyChange} />
}

function Panel({ client, signal, onLock, onDirtyChange, visible, offline }: {
  client: Client, signal: AbortSignal, onLock: Props['onLock'], visible: boolean, offline: boolean,
  onDirtyChange: Props['onDirtyChange'],
}) {
  const enabled = visible && !offline
  const [locked, setLocked] = useState(signal.aborted)
  const [catalog, setCatalog] = useState<Entry[] | 'failed'>()
  const [reload, setReload] = useState(0)
  const [page, setPage] = useState<TemplatePage>()
  const [all, setAll] = useState(false)
  const [editing, setEditing] = useState<TemplateVersion>()
  const [revisionDirty, setRevisionDirty] = useState(false)
  const [history, setHistory] = useState<TemplateVersion>()
  const [preview, setPreview] = useState<Preview>()
  const confirming = !!(preview?.installed && preview.confirming)
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState('')
  const [problem, setProblem] = useState('')
  const [retry, setRetry] = useState<Write>()
  const current = useRef<AbortController | null>(null)
  const writing = useRef(false)
  const connected = useRef(!offline)
  const expire = useRef(onLock)
  const cancel = useRef<HTMLButtonElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const headingId = useId()

  useLayoutEffect(() => { expire.current = onLock })
  useLayoutEffect(() => { if (confirming) cancel.current?.focus() }, [confirming])
  useLayoutEffect(() => {
    if (locked || signal.aborted) return
    let active = true
    // Keep B08 out of the initial notebook bundle. Only offer verified entries.
    void import('../../../modules/templates/catalog.ts').then(module => {
      if (!active || signal.aborted) return
      const entries = module.listBuiltInStarterCatalog().map(entry => {
        const content = module.getBuiltInStarterTemplate(entry.key)
        if (!isStarterTemplate(content) || content.key !== entry.key) throw new Error('INVALID_TEMPLATE')
        return { content, description: entry.description, fields: entry.fieldCount }
      })
      setCatalog(entries)
    }).catch(() => { if (active && !signal.aborted) setCatalog('failed') })
    return () => { active = false }
  }, [reload, locked, signal])

  function lock() {
    current.current?.abort()
    setLocked(true)
    setRetry(undefined)
    setPreview(undefined)
    setHistory(undefined)
    setEditing(undefined)
    setPage(undefined)
  }

  useLayoutEffect(() => {
    if (signal.aborted) return
    signal.addEventListener('abort', lock, { once: true })
    return () => {
      signal.removeEventListener('abort', lock)
      current.current?.abort()
      current.current = null
    }
  }, [client, signal])

  // A hidden native dialog may still occupy the top layer. Cancel any read
  // which could open one, but retain the exact operation for a lost receipt.
  useLayoutEffect(() => {
    connected.current = !offline
    if (!enabled) {
      setPreview(undefined)
      setHistory(undefined)
      if (!writing.current) {
        current.current?.abort()
        current.current = null
        setBusy('')
      }
    } else if (!page && !retry && !editing) {
      void run({ kind: 'list' })
    }
  }, [visible, offline])

  const dirty = !locked && ((!!editing && revisionDirty) || writing.current || !!retry)
  useLayoutEffect(() => {
    onDirtyChange?.(dirty)
    return () => onDirtyChange?.(false)
  }, [onDirtyChange, dirty])
  useLayoutEffect(() => {
    if (!dirty || signal.aborted) return
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', warn, { signal })
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty, signal])

  function close() {
    if (current.current && !writing.current) {
      current.current.abort()
      current.current = null
      setBusy('')
    }
    setHistory(undefined)
    setPreview(undefined)
  }

  async function run(action: Action) {
    if (!enabled || signal.aborted || locked || current.current || (retry && retry !== action)) return
    const task = new AbortController()
    current.current = task
    writing.current = action.kind === 'install' || action.kind === 'remove'
    const active = () => !task.signal.aborted && !signal.aborted && current.current === task
    setProblem('')
    setNotice(action.kind === 'list' && action.saved
      ? '已保存「' + action.saved.content.title + '」第 ' + action.saved.version + ' 版。' : '')
    setBusy({ list: '正在读取模板列表…', read: '正在读取当前版本…', install: '正在安装副本…', remove: '正在移除模板…' }[action.kind])
    let confirmed = false
    try {
      if (action.kind === 'read') {
        const original = await client.read(action.id, action.version, task.signal)
        if (!active()) return
        if (action.head) {
          setHistory(original.version === action.head.version ? undefined : original)
          return
        }
        if (original.removed && !all) {
          setProblem('该副本已移除，请刷新列表。')
          return
        }
        setPreview({ content: original.content, installed: original, trigger: action.trigger })
        return
      }
      if (action.kind !== 'list') {
        close()
        const receipt = action.kind === 'install'
          ? await client.install(action.key, action.operationId, task.signal)
          : await client.remove(action.original, action.operationId, task.signal)
        if (!active()) return
        // Retire the write before any follow-up read. A failed read must never
        // turn a confirmed installation or removal into another write.
        confirmed = true
        writing.current = false
        setRetry(undefined)
        setPage(undefined)
        setBusy('正在核对模板列表…')
        if (action.kind === 'install') {
          // A replay returns the first version even after a later removal.
          setNotice('已收到安装回执。')
          if (!connected.current) return
          const head = await client.read(receipt.templateId, undefined, task.signal)
          if (!active()) return
          setNotice(head.removed ? '已收到安装回执。该副本已移除。'
            : '已安装「' + head.content.title + '」，当前为第 ' + head.version + ' 版。')
        } else {
          setNotice('已移除「' + action.title + '」。历史记录和模板版本仍保留。')
        }
      }
      if (!connected.current) return
      const after = action.kind === 'list' ? action.after : undefined
      const includeRemoved = action.kind === 'list' && (action.all ?? all)
      const result = await client.list(after, task.signal, includeRemoved)
      if (!active()) return
      setAll(includeRemoved)
      setPage(previous => after && previous
        ? { items: [...previous.items, ...result.items], next: result.next } : result)
    } catch (error) {
      if (!active()) return
      const code = errorCode(error)
      if (code === 'SESSION_EXPIRED' || code === 'STALE_SESSION') {
        lock()
        expire.current?.()
      } else if (confirmed) {
        setProblem('暂时无法核实最新状态，请刷新列表。无需重复提交。')
      } else if (action.kind === 'list') {
        setProblem(action.after ? '未能加载更多模板，请重试。' : '模板列表读取失败，请刷新列表。')
      } else if (action.kind === 'read') {
        setProblem(code === 'NOT_FOUND' ? '该模板已不可用，请刷新列表。' : '模板版本读取失败，请重新查看。')
      } else if (!retry && refused.has(code)) {
        setRetry(undefined)
        setProblem(code === 'VERSION_CONFLICT' ? '模板版本已变化，请刷新列表并重新核对。'
          : '请求未获确认，请刷新列表并核对当前模板。')
      } else {
        // A refusal on retry cannot rule out an earlier successful write.
        // Keep the exact issued object and UUID for this binding.
        setRetry(action)
      }
    } finally {
      if (active()) {
        writing.current = false
        current.current = null
        setBusy('')
      }
    }
  }

  function submit() {
    if (!enabled || !preview || current.current || retry || signal.aborted || history || preview.installed?.removed ||
        (preview.installed && !confirming)) return
    let operationId: string
    try { operationId = crypto.randomUUID() } catch {
      close()
      setProblem('无法生成安全的操作标识，请使用安全连接打开页面后重试。')
      return
    }
    const { installed, content: { key, title } } = preview
    void run(installed ? { kind: 'remove', original: installed, title, operationId }
      : { kind: 'install', key, title, operationId })
  }

  if (locked || signal.aborted) return <p role="alert">当前登录已失效，请重新登录。</p>
  if (editing) return <StarterRevision client={client} initial={editing} enabled={enabled} signal={signal}
    onDirtyChange={setRevisionDirty}
    onLock={() => { lock(); expire.current?.() }}
    onClose={saved => {
      setEditing(undefined)
      if (saved) {
        setPage(undefined)
        if (enabled) void run({ kind: 'list', saved })
        else setNotice('已保存第 ' + saved.version + ' 版，联网后刷新列表。')
      }
    }} />
  const selected = preview?.installed
  const shown = history ?? selected
  function browse(version: number) {
    if (preview && selected) void run({ kind: 'read', id: selected.templateId, trigger: preview.trigger,
      version, head: selected })
  }
  const disabled = !enabled || !!busy || !!retry || !!preview
  return <section className="eln-starters" aria-labelledby={headingId}>
    <h2 ref={heading} tabIndex={-1} id={headingId}>记录模板</h2>
    {offline && <p role="status">当前离线，已载入的列表可能不是最新版本。联网后可继续操作。</p>}
    <p>安装会在当前账号下创建独立副本，只复制模板结构，不创建记录、运行或样品。</p>
    <div role="status" aria-live="polite" aria-atomic="true">{busy || notice}</div>
    {problem && <p role="alert">{problem}</p>}
    {retry && !busy && <div className="starter-retry">
      <p role="alert">「<bdi>{retry.title}</bdi>」的{retry.kind === 'install' ? '安装' : '移除'}结果未确认。
        请在离开前重试原请求，核实结果。</p>
      <button type="button" className="starter-action" disabled={!enabled} onClick={() => void run(retry)}>
        {retry.kind === 'install' ? '重试安装' : '重试移除'}
      </button>
    </div>}
    <section aria-label="已安装模板">
      <div className="starter-row">
        <h3>已安装模板</h3>
        <button type="button" className="starter-action" disabled={disabled}
          onClick={() => void run({ kind: 'list', all: !all })}>{all ? '仅看可用模板' : '显示已移除模板'}</button>
        <button type="button" className="starter-action" disabled={disabled}
          onClick={() => void run({ kind: 'list' })}><SyncingIcon size={17} />刷新列表</button>
      </div>
      {page && !page.items.length && <p className="starter-empty">这里还没有可用的模板。可从下方查看并安装内置模板。</p>}
      {page && page.items.length > 0 && <ul className="starter-installed">
        {page.items.map(item => <li key={item.templateId} className="starter-row">
          <div><strong><bdi>{item.title}</bdi></strong>
            <small id={headingId + '-' + item.templateId}>
              第 {item.version} 版 · 副本尾号 {item.templateId.slice(-8)}{item.removed && ' · 已移除'}
            </small></div>
          <button type="button" className="starter-action" disabled={disabled}
            aria-describedby={headingId + '-' + item.templateId}
            aria-label={(item.removed ? '查看已移除模板「' : '查看已安装模板「') + item.title + '」'}
            onClick={e => void run({ kind: 'read', id: item.templateId, trigger: e.currentTarget })}>查看</button>
        </li>)}
      </ul>}
      {page?.next && <button type="button" className="starter-action" disabled={disabled}
        onClick={() => page.next && void run({ kind: 'list', after: page.next })}>加载更多</button>}
    </section>
    <section aria-label="内置模板">
      <h3>内置模板</h3>
      {catalog === 'failed' ? <div>
        <p role="alert">内置模板暂时无法加载。</p>
        <button type="button" className="starter-action" disabled={disabled} onClick={() => {
          setCatalog(undefined)
          setReload(n => n + 1)
        }}>重新加载内置模板</button>
      </div> : !catalog ? <p role="status">正在加载内置模板…</p> :
        <ul className="starter-catalog">
          {catalog.map(({ content, description, fields }) => <li key={content.key}>
            <h4><LibraryIcon size={20} />{content.title}</h4>
            <p>{description}</p>
            <div className="starter-row">
              <small>{content.modules.length} 个模块 · {fields} 个字段</small>
              <button type="button" className="starter-action" disabled={disabled}
                aria-label={'查看内置模板「' + content.title + '」'}
                onClick={e => setPreview({ content, trigger: e.currentTarget })}>查看</button>
            </div>
          </li>)}
        </ul>}
    </section>
    <Dialog open={enabled && !!preview} title={confirming ? '确认移除模板？' : history ? '历史版本'
      : selected?.removed ? '已移除模板' : selected ? '已安装模板' : '内置模板预览'}
      onClose={close} returnFocusTo={preview?.trigger} getFallbackFocusTarget={() => heading.current}
      footer={preview && <>
        <button type="button" ref={cancel} className="starter-action"
          onClick={() => confirming ? setPreview({ ...preview, confirming: false }) : close()}>
          {confirming ? '取消' : '关闭'}
        </button>
        {selected && !confirming
          ? !history && !selected.removed && <>
            <button type="button" className="starter-action" disabled={!!busy}
              onClick={() => { close(); setEditing(selected) }}>修订模板</button>
            <button type="button" key="review" className="starter-action starter-remove" disabled={!!busy}
              onClick={() => setPreview({ ...preview, confirming: true })}>移除模板</button>
          </>
          : <button type="button" className={'starter-action ' + (confirming ? 'starter-remove' : 'starter-primary')}
            disabled={!!busy || !!retry} onClick={submit}>{confirming ? '确认移除' : '安装副本'}</button>}
      </>}>
      {preview && <>
        <h3><bdi>{history?.content.title ?? preview.content.title}</bdi></h3>
        {shown ? <small>第 {shown.version} 版 · 副本尾号 {shown.templateId.slice(-8)}{shown.removed && ' · 已移除'}</small>
          : <p>每次安装都会创建一份新的独立副本。</p>}
        {!confirming && selected && shown && selected.version > 1 && <>
          <div className="starter-row">
            <button type="button" className="starter-action" disabled={!!busy || shown.version <= 1}
              onClick={() => browse(shown.version - 1)}>上一版</button>
            {history && <button type="button" className="starter-action" disabled={!!busy}
              onClick={() => browse(shown.version + 1)}>下一版</button>}
          </div>
          {history && <p>只读历史版本。最新为「{selected.content.title}」第 {selected.version} 版{selected.removed && '，已移除'}。</p>}
          {busy && <p role="status">{busy}</p>}
          {problem && <p role="alert">{problem}</p>}
        </>}
        {confirming ? <p>移除后，该副本将从可用列表中隐藏。历史记录和模板版本仍保留。</p>
          : <Structure key={shown?.version} content={history?.content ?? preview.content} />}
      </>}
    </Dialog>
  </section>
}
