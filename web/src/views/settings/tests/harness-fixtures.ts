import { mountReady as mountReact } from '../../../../../tests/core/mount-react.ts'
import type { Session } from '../../../../../contracts/core.ts'
import type { Preferences } from '../../../../../contracts/identity.ts'
import { mountSettingsViewHarness } from '../harness.ts'

export function mountReady(...args: Parameters<typeof mountSettingsViewHarness>) {
  return mountReact(() => mountSettingsViewHarness(...args))
}

export const SESSION_A: Session = {
  userId: '11111111-1111-4111-8111-111111111111',
  spaceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  canInvite: true,
  aiEnabled: false,
  promptBytes: 26_214_400,
  maxFileBytes: 104_857_600,
}

export const SESSION_B: Session = {
  userId: '22222222-2222-4222-8222-222222222222',
  spaceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  canInvite: false,
  aiEnabled: false,
  promptBytes: 26_214_400,
  maxFileBytes: 104_857_600,
}

export const DEFAULT_PREFS: Preferences = {
  version: 1,
  home: 'workbench',
  pins: ['daily', 'workflow'],
  aiEnabled: false,
  textModelId: null,
  visionModelId: null,
}
