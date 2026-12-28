import { randomUUID } from 'node:crypto'
import { isFieldVersion } from '../../../contracts/field-definition.ts'
import type { InstallStarter } from '../../../contracts/starter-install.ts'
import { isTemplateVersion, type TemplatePin } from '../../../contracts/template-version.ts'
import {
  buildCreateTemplateCommand, extractStarterFieldDescriptors, getBuiltInStarterTemplate,
} from '../../../modules/templates/index.ts'
import { saveField } from '../fields/store.ts'
import { command, invalid, type Context } from '../records/store.ts'
import { saveTemplate } from '../templates/store.ts'

// Called by the outer command under its account lock and transaction. Every
// immutable history entry also needs a distinct operation for backup and replay.
export async function installStarterTemplate(ctx: Context, input: InstallStarter) {
  const content = getBuiltInStarterTemplate(input.key)
  if (!content) throw invalid()

  const pins: TemplatePin[] = []
  for (const { key, definition } of extractStarterFieldDescriptors(content)) {
    const child = { ...ctx, operation: randomUUID() }
    const payload = { definition }
    const field = await command(child, 'POST /api/v1/field-definitions', payload,
      () => saveField(child, payload))
    if (!isFieldVersion(field)) throw new Error('INVALID_FIELD_HISTORY')
    pins.push({ key, fieldId: field.fieldId, fieldVersionId: field.fieldVersionId, version: field.version })
  }

  const child = { ...ctx, operation: randomUUID() }
  const create = buildCreateTemplateCommand(content, pins)
  const template = await command(child, 'POST /api/v1/record-templates', create,
    () => saveTemplate(child, create))
  if (!isTemplateVersion(template)) throw new Error('INVALID_TEMPLATE_HISTORY')
  return template
}
