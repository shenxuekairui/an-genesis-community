import { useLayoutEffect, useState } from 'react'
import type { Reading } from '../../../contracts/measurements.ts'
import type { ReportCitation, SavedReport } from '../../../contracts/report-history.ts'
import type { ReportSnapshot } from '../../../contracts/report.ts'
import { citationVersion, states } from '../../../modules/render/report/presentation.ts'
import { Dialog } from '../ui/Dialog.tsx'
import { matchesReportCitation, type ReportHistoryClient } from './report-history-client.ts'
import { SessionRequestError } from './request-error.ts'
import styles from './report-desk.module.css'

type Props = {
  client: ReportHistoryClient, code: string, signal: AbortSignal, onClose: () => void,
  onDenied?: () => void,
} & ({ report: SavedReport } | { preview: ReportSnapshot })

const unavailable = '无法核对此版依据，请关闭后重新打开。'

const sections = {
  purpose: '目的', plan: '计划', procedure: '过程', observation: '观察', materials: '材料',
  result: '结果', interpretation: '解释', todo: '待办',
}
const decisions = {
  pending: '待确认', confirmed: '已确认', disputed: '有争议', rejected: '已拒绝',
  superseded: '已被修订', absent: '未填写',
}
const roles = {
  actual: '实测', planned: '计划', hypothesis: '假设', interpretation: '解释', observation: '观察', result: '结果',
}

function Readings({ rows }: { rows: Reading[] }) {
  return <ul>{rows.map((item, i) => <li key={i}>
    {item.label}{item.timepoint && ' · ' + item.timepoint}　{item.status === 'quantified' ?
      item.raw + ' ' + item.unit : states[item.status]}
  </li>)}</ul>
}

function Detail({ data }: { data: ReportCitation }) {
  if (data.kind === 'record') return <>
    <p dir="auto">{data.body || '无正文'}</p>
    {Object.entries(data.sections).map(([name, text]) => text && <div key={name}>
      <strong>{sections[name as keyof typeof sections]}</strong><p dir="auto">{text}</p>
    </div>)}
    {!!data.hypotheses?.length && <section aria-label="假设原文">
      <h3>假设原文</h3>
      {data.hypotheses.map(({ metric, text }, i) => <div key={i}>
        <strong dir="auto">{metric}</strong><p dir="auto">{text}</p>
      </div>)}
    </section>}
    {data.fields.map((field, i) => <p key={i}>
      <strong>{field.metric}</strong> · {roles[field.role]} · {field.disputed ? '有争议' : decisions[field.decision]}
      {'　'}{field.raw === undefined ? states[field.detection] : field.raw + ' ' + field.unit}
      {field.reference && ' · 参比 ' + field.reference}{field.timepoint && ' · ' + field.timepoint}
    </p>)}
  </>
  if (data.kind === 'measurement') return <>
    <strong>{data.label}</strong><p>对应记录第 {data.recordVersion} 版</p>
    <Readings rows={data.readings} />
  </>
  if (data.selectedVersion === null) return <p>数据截止时尚未选定分析版本。</p>
  return <>
    <strong>{data.label}</strong><p dir="auto">{data.body || '无正文'}</p>
    <Readings rows={data.readings} />
  </>
}

export function ReportEvidence(props: Props) {
  const { client, code, signal, onClose, onDenied } = props
  const report = 'report' in props ? props.report : undefined
  const snapshot = 'report' in props ? props.report.snapshot : props.preview
  const [data, setData] = useState<ReportCitation>()
  const [problem, setProblem] = useState('')
  const pin = snapshot.citations.find(item => item.code === code)
  useLayoutEffect(() => {
    setData(undefined)
    setProblem('')
    if (!pin || signal.aborted) return
    const controller = new AbortController()
    const life = AbortSignal.any([signal, controller.signal])
    const clear = () => setData(undefined)
    signal.addEventListener('abort', clear, { once: true })
    const read = report ? client.citation(report.reportId, report.version, code, life) :
      client.previewCitation(snapshot, code, life)
    void read.then(result => {
      if (life.aborted) return
      if (matchesReportCitation(result, code, pin)) setData(result)
      else setProblem(unavailable)
    }, error => {
      if (life.aborted) return
      if (onDenied && error instanceof SessionRequestError && (error.kind === 'session' || error.status === 403)) {
        return onDenied()
      }
      setProblem(!report && error instanceof SessionRequestError && [404, 409].includes(error.status)
        ? '预览已失效或依据已变化，请关闭后重新生成简报预览。' : unavailable)
    })
    return () => {
      controller.abort()
      signal.removeEventListener('abort', clear)
    }
  }, [client, report, snapshot, code, pin, signal, onDenied])

  return <Dialog open={!signal.aborted} onClose={onClose}
    title={pin ? '简报依据 ' + code + ' · ' + citationVersion(pin) : '简报依据'}>
    {!pin || problem ? <p role="alert">{problem || unavailable}</p> :
      data ? <div className={styles.body}>
        {data.kind === 'record' && snapshot.statements.some(s => s.kind === 'hypothesis' && s.refs.includes(code)) &&
          <p>假设原文只列出已确认且无争议的文字。单选等其他字段请到同版记录核对。</p>}
        <Detail data={data} />
      </div> :
        <p role="status">正在读取这版简报引用的内容…</p>}
  </Dialog>
}
