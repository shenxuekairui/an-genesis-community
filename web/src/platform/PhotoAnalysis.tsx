import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Dialog } from '../ui/Dialog.tsx'
import { JournalIcon } from '../ui/JournalIcon.tsx'
import type { AiPreparation, AiReport, PhotoAiProps, PhotoChoice } from './photo-ai-types.ts'
import styles from './photo-analysis.module.css'

type Stage =
  | { step: 'select' }
  | { step: 'preview', prep: AiPreparation }
  | { step: 'review', prep: AiPreparation, report: AiReport, pending: boolean }
  | { step: 'saved', id: string, version: number }
const titles = { select: '选择快记图片', preview: '核对发送内容', review: '核对实验记录', saved: '实验记录已保存' }
const progress = {
  settings: '正在读取 AI 设置…', configure: '正在更新 AI 设置…', prepare: '正在保存所选原件并生成预览…',
  analyze: 'DeepSeek 正在整理，尚未创建记录…', save: '正在核对保存回执…',
}
const errors: Record<string, string> = {
  AI_DISABLED: 'AI 已关闭，请先核对账号设置。', MODEL_UNAVAILABLE: '当前无法使用 DeepSeek 图片整理。',
  QUOTA: '本次可用额度已用完。', SESSION_EXPIRED: '登录已失效，请返回账号重新登录。',
  INVALID_INPUT: '请检查所选图片或填写的内容。', PREVIEW_EXPIRED: '预览已过期，请重新生成预览。',
  INVALID_RESPONSE: '无法核对返回内容，请稍后再试。', NETWORK: '连接中断，请检查网络。',
}
const labels = {
  purpose: '实验目的', materials: '材料', plan: '实验计划', procedure: '实验步骤',
  observation: '观察', result: '结果', interpretation: '解释', todo: '待办',
} satisfies Record<keyof AiReport['sections'], string>

function Editor({ report, locked, update }: {
  report: AiReport, locked: boolean, update: (report: AiReport) => void
}) {
  return <>
    <label>正文<textarea rows={5} value={report.body} readOnly={locked}
      onChange={e => update({ ...report, body: e.currentTarget.value })} /></label>
    {(Object.keys(labels) as (keyof typeof labels)[]).map(key =>
      <label key={key}>{labels[key]}
        <textarea rows={report.sections[key] ? 3 : 2} value={report.sections[key] ?? ''} readOnly={locked}
          onChange={e => {
            const sections = { ...report.sections }
            if (e.currentTarget.value) sections[key] = e.currentTarget.value
            else delete sections[key]
            update({ ...report, sections })
          }} />
      </label>)}
  </>
}

function samePictures(a: readonly PhotoChoice[], b: readonly PhotoChoice[]) {
  return a.length === b.length && a.every((p, i) => p.id === b[i]?.id && p.file === b[i]?.file)
}

// Never carry consent or an in-flight callback into a new notebook session.
export function PhotoAnalysis(props: PhotoAiProps) {
  const { photos, signal, port } = props
  const [binding, setBinding] = useState({ photos, signal, port, serial: 0 })
  if (signal !== binding.signal || port !== binding.port || !samePictures(photos, binding.photos)) {
    setBinding({ photos, signal, port, serial: binding.serial + 1 })
    return null
  }
  return <Session key={binding.serial} {...props} />
}

function Session({ photos, port, signal, offline, paused = false, onClose }: PhotoAiProps) {
  const [stage, setStage] = useState<Stage>({ step: 'select' })
  const [picked, setPicked] = useState<string[]>([])
  const [enabled, setEnabled] = useState<boolean>()
  const [clearTextModel, setClearTextModel] = useState(false)
  const [busy, setBusy] = useState<keyof typeof progress>()
  const [problem, setProblem] = useState('')
  const [loaded, setLoaded] = useState<ReadonlySet<number>>(new Set())
  const [checked, setChecked] = useState(false)
  const [leaving, setLeaving] = useState(false)
  const [closed, setClosed] = useState(signal.aborted)
  const active = useRef<AbortController | null>(null)
  const top = useRef<HTMLDivElement>(null)
  const chosen = picked.map(id => photos.find(p => p.id === id)!)
  const preview = stage.step === 'preview' ? stage.prep.preview : undefined
  const blocked = paused || offline || !!busy || closed
  const [settling, setSettling] = useState(false)
  const ready = preview && loaded.size === preview.renderedInputs.items.length

  function cancelTask() {
    // Native requests may still be unwinding. Keep this slot occupied until
    // the port settles, so a fast retry cannot race the previous write.
    if (active.current) {
      setSettling(true)
      active.current.abort()
    }
  }

  async function run<T>(name: keyof typeof progress, task: (life: AbortSignal) => Promise<T>,
    done: (value: T) => void, failed?: (code: string) => void) {
    if (active.current || paused || offline || closed || signal.aborted) return
    const controller = new AbortController()
    active.current = controller
    const life = AbortSignal.any([controller.signal, signal])
    setBusy(name)
    setProblem('')
    try {
      const value = await task(life)
      if (!life.aborted) done(value)
    } catch (error) {
      if (life.aborted) return
      const code = error instanceof Error ? error.message : ''
      setProblem(Object.hasOwn(errors, code) ? errors[code]! : '操作未能确认，请稍后再试。')
      if (code === 'AI_DISABLED') setEnabled(false)
      failed?.(code)
    } finally {
      if (active.current === controller) {
        active.current = null
        setBusy(undefined)
        setSettling(false)
      }
    }
  }

  function settings() {
    void run('settings', life => port.settings(life), value => {
      setEnabled(value.enabled)
      setClearTextModel(!!value.clearTextModel)
    })
  }

  useLayoutEffect(() => {
    function retire() {
      active.current?.abort()
      active.current = null
    }
    function close() { retire(); setClosed(true) }
    signal.addEventListener('abort', close)
    return () => { signal.removeEventListener('abort', close); retire() }
  }, [signal])

  useLayoutEffect(() => {
    if (paused || offline) {
      cancelTask()
      if (paused && stage.step === 'preview') setLoaded(new Set())
      if (paused && !(stage.step === 'review' && (stage.pending || busy === 'save'))) setChecked(false)
      if (offline || stage.step === 'select' || busy === 'analyze') setEnabled(undefined)
      if (stage.step === 'preview' && (offline || busy === 'analyze')) {
        setStage({ step: 'select' })
        if (busy === 'analyze') setProblem('已停止等待，无法撤回已发送的图片。')
      }
      if (stage.step === 'review' && busy === 'save') setStage({ ...stage, pending: true })
    } else if (stage.step === 'select') settings()
  }, [paused, offline])

  useLayoutEffect(() => {
    if (!preview || busy === 'analyze') return
    const timer = window.setTimeout(() => {
      setStage({ step: 'select' })
      setProblem(errors.PREVIEW_EXPIRED!)
    }, Math.max(0, Math.min(300_000, Date.parse(preview.expiresAt) - Date.now())))
    return () => window.clearTimeout(timer)
  }, [preview, busy])

  function close() {
    cancelTask()
    setClosed(true)
    onClose()
  }
  function back() {
    if (leaving) { setLeaving(false); return }
    if (stage.step === 'review') {
      if (busy === 'save') {
        cancelTask()
        setStage({ ...stage, pending: true })
      }
      setLeaving(true)
    } else if (stage.step === 'preview') {
      cancelTask()
      setStage({ step: 'select' })
      setProblem(busy === 'analyze' ? '已停止等待，无法撤回已发送的图片。' : '')
    } else close()
  }
  useLayoutEffect(() => {
    if (closed || paused) return
    function handle(event: Event) {
      event.preventDefault()
      event.stopImmediatePropagation()
      back()
    }
    window.addEventListener('eln-device-back', handle, true)
    return () => window.removeEventListener('eln-device-back', handle, true)
  })
  useLayoutEffect(() => {
    if (top.current?.parentElement) top.current.parentElement.scrollTop = 0
    top.current?.focus({ preventScroll: true })
  }, [stage.step, leaving, problem, paused])

  function prepare() {
    if (!enabled || !chosen.length || chosen.length > 4) return
    void run('prepare', life => port.prepare(chosen, life), prep => {
      const { request, preview } = prep
      const { items, context } = preview.renderedInputs
      if (preview.modelId !== request.modelId || context !== request.context ||
          items.length !== chosen.length || request.sourceRefs.length !== chosen.length ||
          items.some(item => item.kind !== 'image') || request.targetVersions.length) {
        setProblem('预览与选图不一致，请重新核对。')
        return
      }
      if (!(Date.parse(preview.expiresAt) > Date.now())) { setProblem(errors.PREVIEW_EXPIRED!); return }
      setLoaded(new Set())
      setStage({ step: 'preview', prep })
    })
  }

  function analyze() {
    if (stage.step !== 'preview' || !ready || !enabled || problem) return
    if (!(Date.parse(stage.prep.preview.expiresAt) > Date.now())) {
      setStage({ step: 'select' })
      setProblem(errors.PREVIEW_EXPIRED!)
      return
    }
    void run('analyze', life => port.analyze(stage.prep, life), report => {
      setChecked(false)
      setStage({ step: 'review', prep: stage.prep, report, pending: false })
    }, () => setStage({ step: 'select' }))
  }

  function save() {
    if (stage.step !== 'review' || !checked || !stage.report.body.trim()) return
    // Reuse both objects, including the preparation's original operation binding.
    void run('save', life => port.save(stage.prep, stage.report, life), receipt => {
      setStage({ step: 'saved', id: receipt.recordId, version: receipt.version })
    }, code => {
      if (code !== 'INVALID_INPUT' || stage.pending) {
        setStage({ ...stage, pending: true })
        setProblem('')
      } else setChecked(false)
    })
  }

  if (closed || paused || signal.aborted) return null
  return createPortal(<Dialog open title={titles[stage.step]} onClose={back} dismissible={false}
    footer={<div className={styles.actions}>
      {leaving ? <>
        <button type="button" onClick={close}>仍然退出</button>
        <button className={styles.primary} type="button" onClick={back}>继续核对</button>
      </> : stage.step === 'saved' ? <button className={styles.primary} type="button" onClick={close}>返回快记</button> : <>
        <button type="button" onClick={back}>{busy === 'analyze' && !settling ? '停止等待' : stage.step === 'preview' ? '取消预览' : '取消'}</button>
        {stage.step === 'select' && <button className={styles.primary} type="button"
          disabled={blocked || !enabled || !picked.length} onClick={prepare}>{busy === 'prepare' ? '正在生成预览…' : '生成预览'}</button>}
        {stage.step === 'preview' && <button className={styles.primary} type="button"
          disabled={blocked || !ready || !!problem || !enabled} onClick={analyze}>确认发送给 DeepSeek</button>}
        {stage.step === 'review' && <button className={styles.primary} type="button"
          disabled={blocked || !checked || !stage.report.body.trim()} onClick={save}>
          {busy === 'save' ? '正在核对回执…' : stage.pending ? '用原请求核对保存' : '确认保存实验记录'}</button>}
      </>}
    </div>}>
    <div className={styles.sheet} ref={top} tabIndex={-1}>
      {leaving ? <p role="alert">{stage.step === 'review' && stage.pending
        ? '保存结果尚未确认，退出后请先查实验库，避免重复创建。'
        : '退出将丢弃本次整理和修改，原快记保留。'}</p> : <>
        {stage.step !== 'saved' && offline && <p role="status">当前离线，联网后才能使用图片整理和保存。</p>}
        {problem && <p role="alert">{problem}</p>}
        {busy && <p role="status">{settling ? '正在结束上次请求，请稍候…' : progress[busy]}</p>}
        {stage.step === 'select' && <>
          <div className={styles.setting}>
            <strong>DeepSeek · {enabled === undefined ? '待核验' : enabled ? '已启用' : '已关闭'}</strong>
            {enabled === undefined
              ? <button type="button" disabled={blocked} onClick={settings}>读取设置</button>
              : <button type="button" disabled={blocked} onClick={() => void run('configure',
                life => port.configure(!enabled, life, !enabled && clearTextModel),
                () => { setEnabled(!enabled); setClearTextModel(false) }, () => setEnabled(undefined))}>
                {enabled ? '关闭 AI' : clearTextModel ? '清除旧选择并启用 AI' : '启用 AI'}</button>}
          </div>
          {enabled === false && clearTextModel && <p>原文字模型已不可用。启用图片整理时会清除该文字模型选择。</p>}
          <p>账号默认关闭 AI。启用后，每次发送图片仍需单独确认。</p>
          <h3><JournalIcon name="photo" />已选 {picked.length} / 4 张</h3>
          {!photos.length && <p>请先在快记中添加图片。</p>}
          <div className={styles.grid}>
            {photos.map((photo, i) => {
              const n = picked.indexOf(photo.id)
              return <button key={photo.id} type="button" aria-label={'选择图片 ' + (i + 1)}
                aria-pressed={n >= 0} disabled={!!busy || (n < 0 && picked.length >= 4)}
                onClick={() => setPicked(n < 0 ? [...picked, photo.id] : picked.filter(id => id !== photo.id))}>
                <img src={photo.url} alt="" />
                <span>{n < 0 ? i + 1 : <><JournalIcon name="done" size={14} />{n + 1}</>}</span>
              </button>
            })}
          </div>
          <p>按选择顺序整理。生成预览会把所选原件存入本账号来源库，取消后仍保留。此步不会发送给 AI，也不会创建实验记录。</p>
        </>}
        {preview && <>
          <p>请核对以下 {chosen.length} 张实际发送的图片。仅本次确认后才发送给 DeepSeek，发送后无法撤回。</p>
          <small>模型 {preview.modelId} · 预览有效至 {new Date(preview.expiresAt).toLocaleTimeString('zh-CN')}</small>
          {preview.renderedInputs.items.map((item, i) => item.kind === 'image' &&
            <figure key={i}>
              <figcaption>发送图片 {i + 1}</figcaption>
              <img src={'data:image/png;base64,' + item.pngBase64} alt={'发送预览 ' + (i + 1)}
                onLoad={event => {
                  if (!event.currentTarget.naturalWidth || !event.currentTarget.naturalHeight) setProblem('图片显示失败，请取消预览。')
                  else setLoaded(previous => new Set(previous).add(i))
                }} onError={() => setProblem('图片显示失败，请取消预览。')} />
            </figure>)}
          {preview.renderedInputs.context && <pre>{preview.renderedInputs.context}</pre>}
        </>}
        {stage.step === 'review' && <>
          <h3><JournalIcon name="pen" />AI 建议，需人工核对</h3>
          {stage.pending && <p role="alert">保存结果尚未确认。已锁定本次内容，请用原请求核对，无需再次整理。</p>}
          {stage.report.warnings.map((warning, i) => <p key={i} role="alert">{warning}</p>)}
          <details><summary>对照原图与转写</summary>
            {chosen.map((photo, i) => <img key={photo.id} src={photo.url} alt={'原图 ' + (i + 1)} />)}
            <pre>{stage.report.transcript || '没有可读的转写'}</pre>
          </details>
          <Editor report={stage.report} locked={!!busy || stage.pending} update={report => {
            setChecked(false)
            setStage({ ...stage, report })
          }} />
          <p>保存为实验记录草稿，不标记为已执行。原快记保持不变。</p>
          <label className={styles.check}><input type="checkbox" checked={checked} disabled={!!busy || stage.pending}
            onChange={event => setChecked(event.currentTarget.checked)} />我已对照原图核对正文和各节内容</label>
        </>}
        {stage.step === 'saved' && <>
          <h3><JournalIcon name="done" />已创建第 {stage.version} 版</h3>
          <p>记录号 <bdi>{stage.id}</bdi></p>
          <p>原快记保持不变。</p>
        </>}
      </>}
    </div>
  </Dialog>, document.body)
}
