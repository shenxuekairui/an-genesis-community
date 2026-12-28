import { Type as T, type Static } from '@sinclair/typebox'
import { contentKey } from './field-definition.ts'

// The server resolves the catalog entry after checking for a previous receipt.
// A catalog update must not prevent replay of an already completed installation.
export const installStarter = T.Object({ key: contentKey }, { additionalProperties: false })
export type InstallStarter = Static<typeof installStarter>
