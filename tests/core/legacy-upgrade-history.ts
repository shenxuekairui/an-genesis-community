import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'

// Last schema-013 tree, the parent of c223112 (B01 field history).
// No working tree, Git ref, tar extraction or temporary source files required.
export const issuerCommit = 'ddc915bc2e58a985d35dc032bd8651652f3c8e9e'
export const issuerSchema = 13
const root = new URL('../../', import.meta.url)
const tag = '?legacy=' + issuerCommit
const entries = ['server/src/app.ts', 'server/src/identity/routes.ts', 'server/src/identity/admin.ts',
  'server/src/recovery/private-package.ts'] as const
const required = [...entries, 'server/src/recovery/backup-routes.ts', 'server/src/recovery/private-copy.ts',
  'server/src/recovery/recovery-inventory.ts', 'server/src/recovery/backup-sources.ts',
  'server/src/recovery/restore-records.ts', 'server/src/platform/database.ts', 'server/src/identity/service.ts',
  'contracts/core.ts', 'contracts/records.ts', 'contracts/recovery.ts']

function show(path: string) {
  return execFileSync('git', ['show', '--no-ext-diff', '--no-textconv', issuerCommit + ':' + path],
    { cwd: root, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' } })
}

// D02 promotes one already locked browser package to runtime for PDF
// export. Derive the only permitted new bytes from the schema-013 lock.
// No installed package version, source, integrity or graph may drift.
export function verifyIssuerLock(issued: Buffer, current: Buffer) {
  if (issued.equals(current)) return
  const expected = JSON.parse(issued.toString('utf8'))
  const browser = expected.packages['node_modules/playwright-core']
  const rootPackage = expected.packages['']
  assert.equal(browser.version, '1.66.1')
  assert.equal(browser.dev, true)
  assert(!Object.hasOwn(rootPackage.dependencies, 'playwright-core'))
  delete browser.dev
  rootPackage.dependencies = Object.fromEntries(Object.entries({
    ...rootPackage.dependencies, 'playwright-core': browser.version,
  }).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
  const promoted = Buffer.from(JSON.stringify(expected, null, 2) + '\n')
  assert(promoted.equals(current), 'Historical input differs: package-lock.json')
}

export function verifyIssuerInputs() {
  const scripts = show('db').toString('utf8').split(/\r?\n/).filter(file => /^\d{3}\.up\.sql$/.test(file))
  assert.deepEqual(scripts, Array.from({ length: issuerSchema }, (_, i) => String(i + 1).padStart(3, '0') + '.up.sql'))
  // Only a new empty cluster is migrated 0 -> 013. Its migrations and the
  // dependencies used for bare imports must match the historical checkout.
  verifyIssuerLock(show('package-lock.json'), readFileSync(new URL('package-lock.json', root)))
  for (const file of ['infra/local/database.ts',
    ...scripts.flatMap(file => ['db/' + file, 'db/' + file.replace('.up.', '.down.')])]) {
    assert(show(file).equals(readFileSync(new URL(file, root))), 'Historical input differs: ' + file)
  }
}

// The query isolates the old ESM graph from the current modules already in
// Node's cache. Every relative import must come from the same Git object,
// including the contracts, auth, database access, inventory and archive code.
export async function loadIssuer() {
  verifyIssuerInputs()
  const loaded = new Set<string>()
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const parent = context.parentURL?.toString()
      if (parent?.endsWith(tag) && specifier.startsWith('.')) {
        const url = new URL(specifier, parent)
        assert(!url.search && !url.hash && url.href.startsWith(root.href))
        return { url: url.href + tag, shortCircuit: true }
      }
      if (specifier.startsWith(root.href) && specifier.endsWith(tag)) {
        return { url: specifier, shortCircuit: true }
      }
      return next(specifier, context)
    },
    load(url, context, next) {
      if (!url.endsWith(tag)) return next(url, context)
      assert(url.startsWith(root.href))
      const path = url.slice(root.href.length, -tag.length)
      assert(/^(?:server\/src|contracts|modules)\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.ts$/.test(path), path)
      const source = stripTypeScriptTypes(show(path).toString('utf8'))
      loaded.add(path)
      return { format: 'module', source, shortCircuit: true }
    },
  })
  try {
    const [app, routes, admin, archive] = await Promise.all(
      entries.map(file => import(new URL(file, root).href + tag)))
    for (const path of required) assert(loaded.has(path), 'Historical module not loaded: ' + path)
    assert.equal(loaded.size, 80, 'Unexpected historical dependency graph')
    console.log('Historical issuer', issuerCommit, 'schema', issuerSchema, 'pinned modules', loaded.size)
    return {
      createServer: app.createServer as typeof import('../../server/src/app.ts').createServer,
      identityRoutes: routes.identityRoutes as typeof import('../../server/src/identity/routes.ts').identityRoutes,
      initialize: admin.initialize as typeof import('../../server/src/identity/admin.ts').initialize,
      decodePackage: archive.decodePackage as typeof import('../../server/src/recovery/private-package.ts').decodePackage,
    }
  } finally { hooks.deregister() }
}
