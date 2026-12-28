import { writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { RenderedInputs } from '../../contracts/model-preview.ts'
import { trialLimit } from '../../server/src/ai/trial-deployments.ts'

// The instance root is private, outside both database restores and backups.
// Reserve before sending. A crash can forfeit a slot but cannot refund a send.
// Each empty marker contains no material, endpoint, account or credential.
export function trialBudget(instance: string) {
  return () => {
    for (let i = 1; i <= trialLimit; i++) {
      try {
        writeFileSync(join(instance, 'c03-request-' + i + '.used'), '', { flag: 'wx', mode: 0o600 })
        return true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new Error('TRIAL_STORAGE_UNAVAILABLE')
      }
    }
    return false
  }
}

// An operator can separately authorize repeat previews of specific synthetic
// pages. Match the pixels actually sent, not a filename or a client claim.
export function photoTrial(instance: string, approved: string) {
  const hashes = new Set(approved.split(','))
  if (hashes.size > 4 || [...hashes].some(hash => !/^[a-f0-9]{64}$/.test(hash))) {
    throw new Error('INVALID_PHOTO_TRIAL')
  }
  return (input: RenderedInputs) => {
    if (input.context !== '' || !input.items.length || input.items.length > 4) return false
    for (const image of input.items) {
      if (image.kind !== 'image') return false
      const bytes = Buffer.from(image.pngBase64, 'base64')
      if (bytes.toString('base64') !== image.pngBase64 || !hashes.has(createHash('sha256').update(bytes).digest('hex'))) {
        return false
      }
    }
    writeFileSync(join(instance, 'c03-photo-' + randomUUID() + '.used'), '', { flag: 'wx', mode: 0o600 })
    return true
  }
}
