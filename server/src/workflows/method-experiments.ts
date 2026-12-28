import { Equal } from '@sinclair/typebox/value'
import type { PoolClient } from 'pg'
import type { TemplateVersion } from '../../../contracts/template-version.ts'
import { experimentStructure, type SaveMethod } from '../../../contracts/workflow-method.ts'
import { invalid } from '../records/store.ts'
import { readTemplate } from '../templates/store.ts'

// Resolve the selected revision, never its current head or another template
// with the same name. This also checks historical bindings on backup read.
export async function verifyExperiments(db: PoolClient, snapshot: SaveMethod['snapshot'],
  pins: SaveMethod['experiments'], cache = new Map<string, TemplateVersion>()) {
  const linked = snapshot.steps.filter(s => s.experiment)
  if (linked.length !== pins.length) throw invalid()
  for (const [i, { templateId, version }] of pins.entries()) {
    const key = templateId + '/' + version
    const template = cache.get(key) ?? await readTemplate(db, templateId, version)
    const { experiment, fields } = linked[i]!
    if (template.removed || !Equal(experimentStructure(template), { experiment, fields })) throw invalid()
    cache.set(key, template)
  }
}
