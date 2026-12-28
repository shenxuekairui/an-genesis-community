import { isTraceSnapshot, type TracePort, type TraceRef, type TraceSnapshot } from './trace.ts'

const id = (n: number) => '00000000-0000-4000-b000-' + String(n).padStart(12, '0')
const ref = <K extends TraceRef['kind']>(kind: K, n: number, version = 1) => ({ kind, id: id(n), version })
const link = (n: number, from: TraceRef, to: TraceRef, role: string) => ({ id: id(n), from, to, role })
const fid = ref('source', 1)
const other = ref('source', 2)
const measurement = ref('measurement', 3)
const repeated = ref('measurement', 4)
const sample = ref('sample', 5, 2)
const later = ref('sample', 5, 3)
const run = ref('run', 6)
const electrode = ref('sample', 7)
const batch = ref('run', 8)
const v1 = ref('analysis', 9)
const v2 = ref('analysis', 9, 2)

// K4 synthetic port response, upstream -> downstream. No raw location in the projection.
export function exampleTrace() {
  return structuredClone({
    root: fid, truncated: false,
    nodes: [
      { ...fid, label: 'fid', availability: 'external' as const },
      { ...other, label: 'fid', availability: 'external' as const },
      { ...measurement, label: '初测' }, { ...repeated, label: '重测' },
      { ...sample, label: 'L-18', state: '取样后' }, { ...later, label: 'L-18', state: '转移后' },
      { ...run, label: 'E-018' }, { ...electrode, label: 'T-18', state: '使用时' },
      { ...batch, label: 'P-06' }, { ...v1, label: '处理' }, { ...v2, label: '重新处理' },
    ],
    edges: [
      link(11, batch, electrode, '制备'), link(12, electrode, run, '输入'), link(13, run, sample, '取样'),
      link(14, sample, measurement, '初测'), link(15, measurement, fid, '原始谱'),
      link(16, sample, later, '转移'), link(17, later, repeated, '重测'), link(18, repeated, other, '原始谱'),
      link(19, measurement, v1, '分析'), link(20, measurement, v2, '分析'), link(21, fid, v2, '处理输入'),
    ],
  })
}

// Synthetic fixtures only. The upstream sample split is followed by
// a blend. Both branches point back to the same preparation operation.
export function exampleBlendTrace(): TraceSnapshot {
  const file = ref('file', 101)
  const spectrum = ref('source', 102, 3)
  const reading = ref('measurement', 103)
  const blend = ref('sample', 104, 2)
  const left = ref('sample', 105)
  const right = ref('sample', 106)
  const parent = ref('sample', 107, 4)
  const prep = ref('run', 108)
  return {
    root: file, truncated: false,
    nodes: [
      { ...file, label: '同名原件', availability: 'managed' },
      { ...spectrum, label: '谱图第三版', availability: 'managed' },
      { ...reading, label: '合批后测量' },
      { ...blend, label: '合批', state: '测量时' },
      { ...left, label: '分装 A', state: '混合前' },
      { ...right, label: '分装 B', state: '混合前' },
      { ...parent, label: '母液', state: '分装时' },
      { ...prep, label: '合成批次' },
    ],
    edges: [
      link(201, prep, parent, '制备'), link(202, parent, left, '分装'), link(203, parent, right, '分装'),
      link(204, left, blend, '混合'), link(205, right, blend, '混合'), link(206, blend, reading, '取用'),
      link(207, reading, spectrum, '原始谱'), link(208, spectrum, file, '托管原件'),
    ],
  }
}

export function exampleStationTrace(): TraceSnapshot {
  const config = ref('file', 301)
  const execution = ref('run', 302)
  const analysis = ref('analysis', 303)
  return {
    root: config, truncated: true,
    nodes: [
      { ...config, label: '同名原件', availability: 'missing' },
      { ...execution, label: '站点计算' }, { ...analysis, label: '计算结果' },
    ],
    edges: [link(401, config, execution, '输入配置'), link(402, execution, analysis, '输出')],
  }
}

// One synthetic scope with a fixed allowlist of roots. Every read returns
// a new projection; no shared state or projection from another mock space.
export function exampleTracePort(): TracePort {
  const projections = [exampleTrace(), exampleBlendTrace(), exampleStationTrace()]
  return {
    async read(root, signal) {
      signal?.throwIfAborted()
      const match = projections.find(view => isTraceSnapshot(view, root))
      return match ? structuredClone(match) : null
    },
  }
}
