import { Type as T, type Static } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'

// Read-only, synthetic A-stage comparison input. Not a backup format or restore command.
// A stable ref spans the pair. An alias is local to one side, unrelated to any real ID.
const closed = { additionalProperties: false }
const ref = T.String({ pattern: '^ref-[1-9][0-9]{0,11}$' })
const alias = T.String({ pattern: '^obj-[1-9][0-9]{0,11}$' })
const sha256 = T.String({ pattern: '^[0-9a-f]{64}$' })
const count = T.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })
const version = T.Integer({ minimum: 1, maximum: 2147483647 })
const identity = { ref, alias }
const entity = T.Object({
  ...identity,
  kind: T.Union([
    T.Literal('record'), T.Literal('run'), T.Literal('source'), T.Literal('workflow'),
    T.Literal('folder'), T.Literal('revision'), T.Literal('actor'), T.Literal('field'), T.Literal('template'),
    T.Literal('sample'), T.Literal('measurement'), T.Literal('analysis'), T.Literal('report'),
  ]),
  current: version,
  versions: T.Array(T.Object({ version, sha256 }, closed), { minItems: 1 }),
}, closed)
const file = T.Object({ ...identity, bytes: count, sha256 }, closed)
const endpoint = T.Object({ alias, version }, closed)
const link = T.Object({
  from: endpoint, to: endpoint, position: count,
  relation: T.Union([
    T.Literal('attachment'), T.Literal('evidence'), T.Literal('derived'), T.Literal('related'),
    T.Literal('member'), T.Literal('execution'), T.Literal('revision'), T.Literal('author'),
    T.Literal('step'), T.Literal('dependency'), T.Literal('restore'), T.Literal('undo'), T.Literal('merge'),
  ]),
}, closed)
const external = T.Object({ source: endpoint, needsReview: T.Boolean() }, closed)

export const restoreSnapshot = T.Object({
  counts: T.Object({ objects: count, versions: count, files: count, links: count, external: count }, closed),
  objects: T.Array(entity), files: T.Array(file), links: T.Array(link), external: T.Array(external),
}, closed)
export const restoreEvidence = T.Object({
  format: T.Literal('restore-evidence/1'),
  before: restoreSnapshot, after: restoreSnapshot,
  mapping: T.Array(T.Object({ ref, before: alias, after: alias }, closed)),
}, closed)
export type RestoreSnapshot = Static<typeof restoreSnapshot>
export type RestoreEvidence = Static<typeof restoreEvidence>

// Shape only. A13 must inspect both sides and the mapping independently.
// Missing versions or a wrong relation can be well formed and still fail reconciliation.
export function isRestoreEvidence(value: unknown): value is RestoreEvidence {
  return Check(restoreEvidence, value)
}

function syntheticSnapshot(offset: number, restored: boolean): RestoreSnapshot {
  const local = (n: number) => 'obj-' + (n + offset)
  const at = (n: number, version = 1) => ({ alias: local(n), version })
  const identity = (n: number) => ({ ref: 'ref-' + n, alias: local(n) })
  const revision = (version: number, marker: string) => ({ version, sha256: marker.repeat(64) })
  return {
    counts: { objects: 3, versions: 4, files: 1, links: 4, external: 1 },
    objects: [
      { ...identity(1), kind: 'record', current: 1, versions: [revision(1, '1')] },
      { ...identity(2), kind: 'source', current: 2, versions: [revision(1, '2'), revision(2, '3')] },
      { ...identity(3), kind: 'source', current: 1, versions: [revision(1, '4')] },
    ],
    files: [{
      ...identity(4), bytes: 3,
      sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    }],
    links: [
      { from: at(1), to: at(2, 2), relation: 'evidence', position: 0 },
      { from: at(1), to: at(3), relation: 'evidence', position: 1 },
      { from: at(2), to: at(4), relation: 'attachment', position: 0 },
      { from: at(2, 2), to: at(4), relation: 'attachment', position: 0 },
    ],
    external: [{ source: at(3), needsReview: restored }],
  }
}

export function exampleRestoreEvidence(): RestoreEvidence {
  return {
    format: 'restore-evidence/1',
    before: syntheticSnapshot(0, false), after: syntheticSnapshot(10, true),
    mapping: [1, 2, 3, 4].map(n => ({ ref: 'ref-' + n, before: 'obj-' + n, after: 'obj-' + (n + 10) })),
  }
}

// A second fixture keeps the four-object example above backwards compatible.
// The workflow digests are fixed test vectors, independently checked against
// two histories with different local identifiers in the A07 export tests.
export function exampleWorkflowRestoreEvidence(): RestoreEvidence {
  const pair = exampleRestoreEvidence()
  for (const n of [5, 6, 7]) {
    pair.mapping.push({ ref: 'ref-' + n, before: 'obj-' + n, after: 'obj-' + (100 - n) })
  }
  for (const side of ['before', 'after'] as const) {
    const view = pair[side]
    const identity = (n: number) => {
      const item = pair.mapping[n - 1]!
      return { ref: item.ref, alias: item[side] }
    }
    const endpoint = (n: number, version = 1) => ({ alias: identity(n).alias, version })
    view.objects.push(
      { ...identity(5), kind: 'record', current: 2, versions: [
        { version: 1, sha256: '5'.repeat(64) }, { version: 2, sha256: '6'.repeat(64) },
      ] },
      { ...identity(6), kind: 'run', current: 1, versions: [{ version: 1, sha256: '7'.repeat(64) }] },
      { ...identity(7), kind: 'workflow', current: 2, versions: [
        { version: 1, sha256: '249d5c25c2c6a8afde45908c567358a8012c26ccece143af71dede0d05e5749b' },
        { version: 2, sha256: '44c0d0a53069009cdfb7e7a6566e64db3a3df8ef8d95df390fcf3bd516e7c451' },
      ] },
    )
    for (const version of [1, 2]) {
      view.links.push({ from: endpoint(5, version), to: endpoint(6), relation: 'execution', position: 0 })
      const pins = version === 1
        ? [endpoint(1), endpoint(1), endpoint(5)]
        : [endpoint(5, 2), endpoint(1)]
      pins.forEach((to, position) => {
        view.links.push({ from: endpoint(7, version), to, relation: 'step', position })
      })
    }
    view.counts = { ...view.counts, objects: 6, versions: 9, links: 11 }
  }
  return pair
}
