import type { EditPreferences, Preferences } from '../../../contracts/identity.ts'
import { isPreviewRequest, type PreviewRequest } from '../../../contracts/model-preview.ts'
import type { Deployment, Deployments } from './deployments.ts'
import type { PreviewAuthority } from './previews.ts'

type Selection = Pick<Preferences, 'aiEnabled' | 'textModelId' | 'visionModelId'>
type Principal = Pick<PreviewAuthority, 'spaceId' | 'userId' | 'sessionId'>

function supports(registry: Deployments, id: string | null, kind: 'text' | 'vision') {
  return id !== null && registry.resolve(id)?.model[kind] === true
}

export function canUseModels(registry: Deployments, pref: Selection) {
  return pref.aiEnabled && (supports(registry, pref.textModelId, 'text') ||
    supports(registry, pref.visionModelId, 'vision'))
}

// A removed deployment must never prevent switching off AI or saving unrelated
// settings. Preserve the user's versioned choices until explicitly replaced.
export function editSelection(registry: Deployments, pref: Selection, patch: EditPreferences): Selection | null {
  const next = {
    aiEnabled: patch.aiEnabled ?? pref.aiEnabled,
    textModelId: patch.textModelId === undefined ? pref.textModelId : patch.textModelId,
    visionModelId: patch.visionModelId === undefined ? pref.visionModelId : patch.visionModelId,
  }
  for (const kind of ['text', 'vision'] as const) {
    const key = kind === 'text' ? 'textModelId' : 'visionModelId'
    if (!next.aiEnabled && next[key] === pref[key]) continue
    if (next[key] !== null && (patch.aiEnabled === true || patch[key] !== undefined) &&
        !supports(registry, next[key], kind)) return null
  }
  const changing = patch.aiEnabled === true || patch.textModelId !== undefined || patch.visionModelId !== undefined
  return next.aiEnabled && changing && !canUseModels(registry, next) ? null : next
}

function authority(actor: Principal, pref: Preferences, binding: Deployment, model = binding.model): PreviewAuthority {
  return {
    userId: actor.userId, spaceId: actor.spaceId, sessionId: actor.sessionId,
    preferencesVersion: pref.version, enabled: true, model, deploymentRevision: binding.revision,
  }
}

// Prose has its own saved-report selection. Its consent is bound to the
// explicit account text choice, even when a vision model also handles text.
export function authorizeProse(registry: Deployments, actor: Principal, pref: Preferences,
  modelId: string): PreviewAuthority | null {
  if (pref.aiEnabled !== true || typeof modelId !== 'string' || pref.textModelId !== modelId) return null
  const binding = registry.resolve(modelId)
  if (!binding?.model.text || !Object.hasOwn(binding, 'proseAdapter') ||
      typeof binding.proseAdapter !== 'function' || binding.proseAdapter === binding.adapter) return null
  return authority(actor, pref, binding, Object.freeze({ ...binding.model, vision: false }))
}

// Rebuild from the locked account at every authorization boundary. A mixed
// selection requires one explicitly selected model with both capabilities.
export function authorizePreview(registry: Deployments, actor: Principal, pref: Preferences,
  request: PreviewRequest): PreviewAuthority | null {
  if (!pref.aiEnabled || !isPreviewRequest(request)) return null
  const binding = registry.resolve(request.modelId)
  if (!binding) return null
  const hasText = request.sourceRefs.some(s => s.locator.kind === 'text')
  const hasImage = request.sourceRefs.some(s => s.locator.kind !== 'text')
  if (hasText && pref.textModelId !== request.modelId ||
      hasImage && pref.visionModelId !== request.modelId ||
      (hasText || request.context.length > 0) && !binding.model.text ||
      hasImage && !binding.model.vision) return null
  return authority(actor, pref, binding)
}
