import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { Equal } from '@sinclair/typebox/value'
import type { Preferences } from '../../../contracts/identity.ts'
import type { ModelOption, SelectedSource } from '../../../contracts/model-preview.ts'
import type { SourcePage } from '../../../contracts/source-catalog.ts'
import { SourceSelection } from '../views/consent/SourceSelection.tsx'
import type { createSessionClient } from './session-client.ts'
import { SessionRequestError } from './request-error.ts'
import type { RecordChoice, RecordPickerPort } from './record-picker-port.ts'
import { ModelReview } from './ModelReview.tsx'
import type { ReviewReferencePort } from './review-reference.ts'
import { ModelReceipts, type Receipt } from './ModelReceipts.tsx'
import { RejectionHistory } from './RejectionHistory.tsx'
import type { RejectionReceipt } from '../../../contracts/review-rejections.ts'
import styles from './model-desk.module.css'

type Client = ReturnType<typeof createSessionClient>
type Props = {
  library?: ReturnType<Client['bindCatalog']> | undefined
  picker?: RecordPickerPort | undefined
  reference?: ReviewReferencePort | undefined
  models: ReturnType<Client['bindModels']>
  preferences: ReturnType<Client['bindPreferences']>
  catalog: ReturnType<Client['bindSourceBrowser']>
  offline: boolean, active: boolean, signal: AbortSignal
}
type Choices = Pick<Preferences, 'aiEnabled' | 'textModelId' | 'visionModelId'>
type PreferenceWrite = { key: string, patch: Choices & { baseVersion: number } }
const empty = { aiEnabled: false, textModelId: null, visionModelId: null }
const choices = ({ aiEnabled, textModelId, visionModelId }: Choices): Choices => ({ aiEnabled, textModelId, visionModelId })

// Mounted only on explicit navigation. The parent keys this workspace to the
// authenticated account generation. Only an already submitted confirmation
// survives a temporary loss of visibility or connectivity.
export function ModelDesk({ picker, reference, models, preferences, catalog, library, signal, offline, active }: Props) {
  const [base, setBase] = useState<Preferences>()
  const [edit, setEdit] = useState<Choices>(empty)
  const [options, setOptions] = useState<ModelOption[]>([])
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState('')
  const [problem, setProblem] = useState('')
  const [conflict, setConflict] = useState<Preferences>()
  const [page, setPage] = useState<SourcePage>()
  const [refs, setRefs] = useState<SelectedSource[]>([])
  const [context, setContext] = useState('')
  const [pageError, setPageError] = useState(false)
  const [loading, setLoading] = useState<'read' | 'refresh'>()
  const [refreshNotice, setRefreshNotice] = useState('')
  const openedPages = useRef(0)
  const [target, setTarget] = useState<RecordChoice>()
  const [receipts, setReceipts] = useState<Receipt[]>([])
  const [reversals, setReversals] = useState<readonly RejectionReceipt[]>([])
  const updateReceipt = useCallback((next: Receipt) => {
    setReceipts(list => list.map(item => item.job.jobId === next.job.jobId ? next : item))
  }, [])
  const [submitting, setSubmitting] = useState(false)
  const [pending, setPending] = useState<PreferenceWrite>()
  const busyRef = useRef(false)
  const lifetime = useRef(signal)
  const dirty = !!base && !Equal(choices(base), choices(edit))
  const enabled = base?.aiEnabled && !dirty && !pending && !conflict && !busy && !problem
  const available = active && !offline && !signal.aborted
  const ready = available && enabled
  const validChoice = !edit.aiEnabled || !!(edit.textModelId || edit.visionModelId) &&
    (!edit.textModelId || options.some(item => item.modelId === edit.textModelId && item.text)) &&
    (!edit.visionModelId || options.some(item => item.modelId === edit.visionModelId && item.vision))

  function apply(value: Preferences) {
    setBase(value); setEdit(choices(value)); setConflict(undefined); setProblem('')
    setPending(undefined)
  }
  function accepted(value: Preferences) {
    apply(value)
    setSaved(value.aiEnabled ? '已保存模型设置。每次发送前仍需你确认。' : 'AI 整理已关闭。')
  }
  async function load(life: AbortSignal) {
    if (life.aborted || busyRef.current) return
    busyRef.current = true
    setBusy(true); setProblem(''); setSaved('')
    try {
      const [availableModels, current] = await Promise.all([models.list(life), preferences.read(life)])
      if (life.aborted) return
      setOptions(availableModels)
      if (!base || !dirty) return apply(current)
      // A GET can beat an interrupted PATCH. An unchanged baseline does not
      // disprove the write, and a newer unrelated change is not our receipt.
      if (current.version <= base.version) {
        setProblem(pending ? '设置版本未变，已保留本次选择。可用原请求重试保存。' : '设置版本未变，已保留本次选择。')
      } else if (Equal(choices(current), pending ? choices(pending.patch) : edit)) {
        accepted(current)
      } else {
        setPending(undefined)
        setConflict(current)
      }
    } catch {
      if (!life.aborted) setProblem('暂时无法核对模型设置。你仍可在手记中继续记录。')
    } finally {
      if (!life.aborted) { setBusy(false); busyRef.current = false }
    }
  }
  useLayoutEffect(() => {
    const ctrl = new AbortController()
    lifetime.current = AbortSignal.any([signal, ctrl.signal])
    busyRef.current = false
    return () => { ctrl.abort(); models.discard() }
  }, [signal, models])
  useLayoutEffect(() => {
    if (available && !base) void load(lifetime.current)
  }, [available, base, models])
  useLayoutEffect(() => {
    if (!ready && !submitting) models.discard()
  }, [ready, models, submitting])

  async function save() {
    const life = lifetime.current
    if (!base || !dirty || !available || (!pending && !validChoice) || busyRef.current ||
        life.aborted || submitting || conflict) return
    models.discard()
    const attempt = pending ?? { key: crypto.randomUUID(), patch: { baseVersion: base.version, ...edit } }
    busyRef.current = true
    setBusy(true); setProblem(''); setSaved('')
    try {
      const value = await preferences.save(attempt.patch, attempt.key, life)
      if (life.aborted) return
      accepted(value)
    } catch (error) {
      if (life.aborted) return
      if (error instanceof SessionRequestError && error.code === 'VERSION_CONFLICT' && error.status === 409) {
        // bindPreferences has already checked account, base and the monotone version.
        const { current } = error.details as { current: Preferences }
        setPending(undefined)
        setConflict(current)
      } else if (!pending && error instanceof SessionRequestError && error.written === false) {
        setProblem('设置未能保存，已保留本次选择。请核对后重试。')
      } else {
        setPending(attempt)
        setProblem('设置尚未确认。请用原请求重试保存，或重新读取已保存设置。')
      }
    } finally {
      if (!life.aborted) { setBusy(false); busyRef.current = false }
    }
  }

  function change(patch: Partial<Choices>) {
    if (pending || submitting || busyRef.current || conflict || !available) return
    models.discard()
    setEdit(previous => ({ ...previous, ...patch }))
    setSaved('')
  }
  function selector(kind: 'text' | 'vision', key: 'textModelId' | 'visionModelId', label: string) {
    const list = options.filter(option => option[kind])
    const selected = edit[key]
    return <label>{label}
      <select aria-label={label} disabled={!!pending || !edit.aiEnabled} value={selected ?? ''}
        onChange={event => change({ [key]: event.target.value || null })}>
        <option value="">未选择</option>
        {selected && !list.some(option => option.modelId === selected) && <option value={selected} disabled>原模型已下线</option>}
        {list.map(option => <option key={option.modelId} value={option.modelId}>{option.service} · {option.name}</option>)}
      </select>
    </label>
  }

  async function loadSources(old?: SourcePage) {
    if (!ready || submitting || loading || lifetime.current.aborted) return
    const life = lifetime.current
    const refresh = !old && page
    setLoading(refresh ? 'refresh' : 'read'); setPageError(false)
    if (refresh) {
      // Even an unsuccessful refresh ends the previous preview. Do not
      // invalidate a confirmation whose outcome is still unknown.
      models.discard()
      setRefreshNotice('')
    }
    try {
      const items = [...(old?.items ?? [])]
      const found = new Set(old?.items.map(source => source.sourceId))
      let after: string | null = old?.nextCursor ?? null
      // Refresh only the already opened pages. Do not walk the whole library
      // or publish a partial result if a later page fails.
      const count = refresh ? openedPages.current : 1
      let loaded = old ? openedPages.current : 0
      for (let i = 0; i < count; i++) {
        const next: SourcePage = await catalog.list({ limit: 30, ...(after && { after }) }, life)
        if (life.aborted) return
        loaded++
        for (const row of next.items) {
          if (!found.has(row.sourceId)) items.push(row)
          found.add(row.sourceId)
        }
        after = next.nextCursor
        if (!after) break
      }
      if (refresh) {
        const kept = refs.filter(ref => {
          const previous = refresh.items.find(row => row.sourceId === ref.sourceId && row.version === ref.version)
          return previous && items.some(row => row.sourceId === ref.sourceId && Equal(row, previous))
        })
        setRefs(kept)
        const removed = refs.length - kept.length
        setRefreshNotice(removed ? `已移除 ${removed} 个选区。来源已变化或不在当前列表，请重新选择并预览。` :
          '已刷新来源。发送前请重新预览。')
      }
      openedPages.current = loaded
      setPage({ items, nextCursor: after })
    } catch {
      if (life.aborted) return
      if (refresh) setRefreshNotice('未能刷新，已保留原列表和选区。请重试刷新来源。')
      else setPageError(true)
    } finally { if (!life.aborted) setLoading(undefined) }
  }
  useLayoutEffect(() => {
    if (ready && !page) void loadSources()
  }, [ready, page])
  if (signal.aborted) return null
  return <section className={styles.desk} aria-label="AI 整理工作区">
    <header><p className={styles.kicker}>辅助整理</p><h2>先选材料，再看预览</h2>
      <p>只发送你确认的内容。模型生成的建议不会直接写入实验记录。</p></header>
    <section className={styles.panel} aria-label="模型设置">
      <h3>本账号的模型</h3>
      {offline && <p role="status">已离线，发送暂停。你仍可手动记录。</p>}
      {busy && <p role="status">正在核对设置…</p>}
      {base && <>
        {!options.length && <p>当前服务未配置模型。可以继续手动整理，原件不会发送。</p>}
        <fieldset disabled={busy || submitting || !available || !!conflict}>
          <label className={styles.toggle}><input type="checkbox" checked={edit.aiEnabled}
            disabled={!!pending || (!options.length && !edit.aiEnabled)} onChange={event => change({ aiEnabled: event.target.checked })} />
            启用 AI 整理</label>
          <div className={styles.grid}>
            {selector('text', 'textModelId', '文字模型')}
            {selector('vision', 'visionModelId', '图片模型')}
          </div>
          {!validChoice && <p>请至少选择一种可用模型。图文混合时两项须选择同一模型。</p>}
          <div className={styles.actions}>
            <button type="button" className={styles.primary} disabled={(!pending && !validChoice) || !dirty}
              onClick={() => void save()}>保存模型设置</button>
            {dirty && !pending && <button type="button" onClick={() => { apply(base); setSaved('') }}>放弃修改</button>}
          </div>
        </fieldset>
      </>}
      {saved && <p role="status">{saved}</p>}
      {problem && <p role="alert">{problem} <button type="button" disabled={busy || !available}
        onClick={() => void load(lifetime.current)}>重新读取设置</button></p>}
      {conflict && <div role="alert">
        <p>另一处已更新设置到第 {conflict.version} 版，AI 整理{conflict.aiEnabled ? '已开启' : '已关闭'}。请核对后决定。</p>
        <button type="button" disabled={!available} onClick={() => apply(conflict)}>使用新版设置</button>
        <button type="button" disabled={!available} onClick={() => { setBase(conflict); setConflict(undefined) }}>保留我的选择，重新核对</button>
      </div>}
    </section>
    {(ready || submitting) && base && <section hidden={!ready} className={ready ? styles.panel : undefined} aria-label="发送范围">
      <h3>选择材料</h3>
      {library && base.visionModelId && <p>要生成可编辑的实验草稿，请添加 1 至 4 张整页图片，留空上下文和目标记录。单张图内有明确分组时，可逐组核对并保存。</p>}
      {loading && <p role="status">正在读取来源…</p>}
      {pageError && <button type="button" disabled={submitting} onClick={() => void loadSources(page)}>重试读取来源</button>}
      {page && <button type="button" disabled={submitting || !!loading} onClick={() => void loadSources()}>刷新来源</button>}
      {refreshNotice && <p role="status">{refreshNotice}</p>}
      {page && <>
        <fieldset disabled={submitting}>
          <SourceSelection page={page} selected={refs} disabled={submitting || loading === 'refresh'}
            onChange={value => { models.discard(); setRefs(value); setRefreshNotice('') }} />
          {page.nextCursor && <button type="button" disabled={!!loading} onClick={() => void loadSources(page)}>加载更多来源</button>}
          <label htmlFor="model-note">本次上下文</label>
          <textarea id="model-note" maxLength={8192} rows={3} value={context}
            placeholder="可选。只填写允许随材料发送的说明。" onChange={event => { models.discard(); setContext(event.target.value) }} />
        </fieldset>
        {loading !== 'refresh' && <ModelReview picker={picker} reference={reference} target={target} setTarget={setTarget}
          models={models} base={base} options={options} page={page} refs={refs} active={available}
          context={context} signal={signal} last={receipts[0]} onBusy={setSubmitting}
          onReceipt={item => setReceipts(list => [item, ...list.filter(old => old.job.jobId !== item.job.jobId)])} />}
      </>}
    </section>}
    <ModelReceipts items={receipts} models={models} library={library} signal={signal} active={available} reversals={reversals}
      update={updateReceipt} />
    <RejectionHistory models={models} signal={signal} available={available}
      onRead={rows => setReversals(rows.filter(row => row.reversal && row.origin))}
      liveJobs={receipts.filter(row => row.result).map(row => row.job.jobId)} />
  </section>
}
