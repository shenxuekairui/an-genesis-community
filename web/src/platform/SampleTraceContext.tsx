import { useMemo, useState } from 'react'
import type { TraceRef } from '../../../contracts/trace.ts'
import {
  TraceWorkspace, traceRefKey, type ReverseTraceProjection, type TraceTargetOption, type TraceWorkspacePort,
} from '../features/trace/index.ts'
import styles from './sample-trace-context.module.css'

type Props = {
  port: TraceWorkspacePort, scopeId: string, initialRoot: TraceRef, availableTargets?: readonly TraceTargetOption[]
}

// Only a direct sample -> run input edge asserts a use. A parent, another
// version of the same sample, or a measurement in this graph cannot stand in.
function inputRows(projection: ReverseTraceProjection) {
  const nodes = new Map(projection.nodes.map(node => [traceRefKey(node), node]))
  return projection.edges.flatMap(edge => {
    if (edge.role !== '输入' || edge.from.kind !== 'sample' || edge.to.kind !== 'run') return []
    const sample = nodes.get(traceRefKey(edge.from))
    const run = nodes.get(traceRefKey(edge.to))
    if (sample?.kind !== 'sample' || run?.kind !== 'run') return []
    return [{ sample, run, ref: edge.from, key: edge.id }]
  })
}

export function SampleTraceContext(props: Props) {
  const [binding, setBinding] = useState({ port: props.port, epoch: 0 })
  if (props.port !== binding.port) {
    setBinding({ port: props.port, epoch: binding.epoch + 1 })
    return null
  }
  return <Context key={JSON.stringify([binding.epoch, props.scopeId, traceRefKey(props.initialRoot)])} {...props} />
}

function Context({ port, scopeId, initialRoot, availableTargets }: Props) {
  const [projection, setProjection] = useState<ReverseTraceProjection>()
  const [focus, setFocus] = useState<{ target: TraceRef, origin: TraceRef }>()
  const [back, setBack] = useState<TraceRef>()
  const observed = useMemo<TraceWorkspacePort>(() => ({
    loadTrace(root, signal) {
      setProjection(undefined)
      return port.loadTrace(root, signal)
    },
  }), [port])
  const rows = useMemo(() => projection ? inputRows(projection) : [], [projection])
  const root = focus?.target ?? back ?? initialRoot
  return <>
    {focus && <button type="button" className={styles.back} onClick={() => {
      setProjection(undefined)
      setBack(focus.origin)
      setFocus(undefined)
    }}>返回原追溯起点</button>}
    {projection && rows.length > 0 && <section className={styles.inputs} aria-label="运行输入时的样品">
      <h3>运行输入时的样品</h3>
      <p>按运行列出直接输入的样品版本。{projection.truncated && '追溯结果已截断，仅列出当前可见的输入。'}</p>
      {rows.map(({ sample, run, ref, key }) => <article key={key} aria-label={'运行输入 ' + run.id}>
        <strong><bdi>{run.label}</bdi></strong>
        <small>运行标识 {run.id}</small>
        <p><bdi>{sample.label}</bdi> · 第 {sample.version} 版 · <bdi>{sample.state}</bdi></p>
        <small>样品标识 {sample.id}</small>
        <button type="button" disabled={traceRefKey(ref) === projection.rootKey}
          onClick={() => {
            setProjection(undefined)
            setFocus({ target: ref, origin: focus?.origin ?? projection.root })
          }}>{traceRefKey(ref) === projection.rootKey ? '当前追溯起点' : '查看输入时的样品版本'}</button>
      </article>)}
    </section>}
    <TraceWorkspace key={(focus ? 'input/' : 'origin/') + traceRefKey(root)} port={observed} scopeId={scopeId} initialRoot={root}
      availableTargets={focus ? undefined : availableTargets} onTraceLoaded={setProjection} />
  </>
}
