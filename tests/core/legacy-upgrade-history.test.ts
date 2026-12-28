import { expect, test } from 'vitest'
import { verifyIssuerLock } from './legacy-upgrade-history.ts'

const bytes = (value: object) => Buffer.from(JSON.stringify(value, null, 2) + '\n')
const browser = { version: '1.66.1', resolved: 'fixture', integrity: 'fixed' }
const before = bytes({ packages: {
  '': { dependencies: { pg: '8.23.1', react: '19.3.1' } },
  'node_modules/playwright-core': { ...browser, dev: true },
  'node_modules/pg': { version: '8.23.1' },
} })
const after = { packages: {
  '': { dependencies: { pg: '8.23.1', 'playwright-core': browser.version, react: '19.3.1' } },
  'node_modules/playwright-core': browser, 'node_modules/pg': { version: '8.23.1' },
} }

test('accepts the exact historical lock and the sole browser runtime promotion', () => {
  verifyIssuerLock(before, before)
  verifyIssuerLock(before, bytes(after))
})

test('rejects package and root drift even when the promoted browser version looks correct', () => {
  for (const changes of [
    { version: '1.66.2' }, { resolved: 'different' }, { integrity: 'different' }, { dev: true },
  ]) {
    const changed = { ...after.packages, 'node_modules/playwright-core': { ...browser, ...changes } }
    expect(() => verifyIssuerLock(before, bytes({ packages: changed }))).toThrow('Historical input differs')
  }
  const unrelated = structuredClone(after)
  unrelated.packages['node_modules/pg'].version = '8.23.2'
  const root = structuredClone(after)
  root.packages[''].dependencies.react = '19.3.2'
  for (const candidate of [bytes(unrelated), bytes(root), Buffer.concat([bytes(after), Buffer.from(' ')])]) {
    expect(() => verifyIssuerLock(before, candidate)).toThrow('Historical input differs')
  }
})
