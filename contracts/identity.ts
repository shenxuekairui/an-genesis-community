import { Type as T, type Static } from '@sinclair/typebox'
import { session } from './core.ts'

const closed = { additionalProperties: false }
export const id = session.properties.userId
export const login = T.String({ minLength: 3, maxLength: 80, pattern: '^[a-zA-Z0-9._@-]+$' })
export const password = T.String({ minLength: 12, maxLength: 256, pattern: '^[^\\uD800-\\uDFFF]+$' })
export const token = T.String({ pattern: '^[A-Za-z0-9_-]{43}$' })
// Native transport only. Never forward this receipt through the WebView bridge.
export const deviceReceipt = T.Object({ token, session, expiresAt: T.String() }, closed)
export type DeviceReceipt = Static<typeof deviceReceipt>
export const credentials = T.Object({ login, password }, closed)
export const claim = T.Object({ token, login, password }, closed)
export const invitation = T.Object({ expiresInDays: T.Optional(T.Integer({ minimum: 1, maximum: 30 })) }, closed)
export const invitationReceipt = T.Object({ invitationId: id, token, expiresAt: T.String() }, closed)
export const invitationList = T.Object({
  items: T.Array(T.Object({
    id, expiresAt: T.String(), status: T.Union([
      T.Literal('active'), T.Literal('claimed'), T.Literal('revoked'), T.Literal('expired'),
    ]),
  }, closed)),
}, closed)
export const target = T.Object({ id }, closed)
export const change = T.Object({ oldPassword: password, newPassword: password }, closed)
export const reset = T.Object({ token, newPassword: password }, closed)
export const sessionList = T.Object({
  items: T.Array(T.Object({
    id, current: T.Boolean(), kind: T.Union([T.Literal('web'), T.Literal('device')]), expiresAt: T.String(),
  }, closed)),
}, closed)
const home = T.Union([T.Literal('workbench'), T.Literal('library'), T.Literal('find')])
const pins = T.Array(T.String({ minLength: 1, maxLength: 64 }), { maxItems: 12, uniqueItems: true })
const model = T.Union([T.String({ minLength: 1, maxLength: 128 }), T.Null()])
const version = T.Integer({ minimum: 1 })
export const preferences = T.Object({
  version, home, pins, aiEnabled: T.Boolean(), textModelId: model, visionModelId: model,
}, closed)
export const editPreferences = T.Object({
  baseVersion: version, home: T.Optional(home), pins: T.Optional(pins), aiEnabled: T.Optional(T.Boolean()),
  textModelId: T.Optional(model), visionModelId: T.Optional(model),
}, { ...closed, minProperties: 2 })
export type Credentials = Static<typeof credentials>
export type Claim = Static<typeof claim>
export type Preferences = Static<typeof preferences>
export type EditPreferences = Static<typeof editPreferences>
export type InvitationReceipt = Static<typeof invitationReceipt>
export type SessionList = Static<typeof sessionList>
