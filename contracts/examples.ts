import type { Session, CreateSource, SourceReceipt, SaveState } from './core.ts'

const localFileId = '00000000-0000-4000-a000-000000000003'
const sourceId = '00000000-0000-4000-a000-000000000004'
const fileId = '00000000-0000-4000-a000-000000000005'

// Synthetic transport examples only. No account or server data.
export const exampleSession: Session = {
  userId: '00000000-0000-4000-a000-000000000001',
  spaceId: '00000000-0000-4000-a000-000000000002',
  canInvite: false, aiEnabled: false, promptBytes: 26214400, maxFileBytes: 104857600,
}
export const exampleSources: CreateSource[] = [
  { kind: 'text', text: '模拟观测，日期待补。' },
  { kind: 'external', locator: 'NMR_L18/1/fid' },
  { kind: 'managed', files: [{
    localFileId, name: 'demo.txt', bytes: 3, mediaType: 'text/plain',
    sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  }] },
]
export const partialReceipt: SourceReceipt = {
  sourceId, version: 1, files: [{ localFileId, fileId, state: 'pending' }],
}
export const saveExamples: SaveState[] = [
  { state: 'unsaved' }, { state: 'local' }, { state: 'syncing' },
  { state: 'partial', pendingCount: 1 }, { state: 'synced' },
  { state: 'failed', code: 'SESSION_EXPIRED', localCopy: true },
  { state: 'conflict', baseVersion: 1, currentVersion: 2 },
]
