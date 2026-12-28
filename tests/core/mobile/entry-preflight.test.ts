import assert from 'node:assert/strict'
import { test } from 'vitest'
import { checkEntryPlan, checkFixedDnsPlan } from '../../../infra/mobile/entry-preflight.ts'

const instance = '8bd56030-37cd-477d-9daf-52c842cda326'
const origin = 'https://eln.lab.test:9443'

function plan(serviceOrigin = origin) {
  return {
    serviceOrigin, windowsBookmark: serviceOrigin + '/', androidApiBase: serviceOrigin + '/api/v1',
    webInstance: instance, androidInstance: instance, requiresUsb: false, manualStart: false,
  }
}

function blocked(input: unknown) {
  const report = checkEntryPlan(input)
  assert.equal(report.consistent, false)
  assert.equal(report.ac40, 'untested')
  assert.ok(Array.isArray(report.issues) && report.issues.length > 0)
  assert.ok(report.issues.every(code => typeof code === 'string' && code.trim().length > 0))
  return report
}

test('a matching fixed HTTPS plan still needs real AC40 evidence', () => {
  for (const service of ['https://eln.lab.test', origin]) {
    for (const suffix of ['', '/']) {
      const input = Object.freeze({ ...plan(service), windowsBookmark: service + suffix })
      assert.deepEqual(checkEntryPlan(input), { consistent: true, issues: [], ac40: 'untested' })
    }
  }
})

test('matching three strings does not make a development or noncanonical origin a fixed entry', () => {
  for (const service of [
    'https://localhost:18443', 'https://app.localhost', 'https://localhost.',
    'https://127.0.0.1', 'https://127.3.2.1', 'https://127.1', 'https://2130706433',
    'https://[::1]', 'https://[::ffff:7f00:1]',
    'http://eln.lab.test', 'https://ELN.lab.test', 'https://eln.lab.test:443',
    origin + '/', origin + '/ui', 'https://user@eln.lab.test', '',
  ]) blocked(plan(service))
  blocked({ ...plan(), requiresUsb: true })
  blocked({ ...plan(), manualStart: true })
})

test('both clients must use their exact paths on the declared origin', () => {
  for (const windowsBookmark of [
    'https://eln.lab.test/', 'https://other.lab.test:9443/', origin + '/api/v1',
    origin + '/folder/..', origin + '/?next=home', origin + '/#home', origin + '//',
  ]) blocked({ ...plan(), windowsBookmark })
  for (const androidApiBase of [
    'https://eln.lab.test/api/v1', 'https://other.lab.test:9443/api/v1', origin, origin + '/api/v1/',
    origin + '/%61pi/v1', origin + '/ui/../api/v1', origin + '/api/v1?', origin + '/api/v1#',
  ]) blocked({ ...plan(), androidApiBase })
})

test('a group address cannot identify a fixed HTTPS server, including mapped IPv4', () => {
  for (const host of ['224.0.0.1', '239.255.255.255', '255.255.255.255',
    '[ff02::1]', '[::ffff:e000:1]', '[::ffff:ffff:ffff]']) {
    const result = blocked(plan('https://' + host))
    assert.deepEqual(result.issues, ['NOT_UNICAST'])
  }
})

test('matching text must also identify one valid public instance', () => {
  blocked({ ...plan(), androidInstance: 'a238cb91-f0ae-4d6e-9922-db930bea7c52' })
  for (const id of ['', 'dev-' + instance, instance.toUpperCase(), instance.replace('-477d-', '-177d-')]) {
    blocked({ ...plan(), webInstance: id, androidInstance: id })
  }
})

test('an incomplete or extended declaration cannot silently acquire a passing default', () => {
  for (const key of Object.keys(plan())) {
    const input = plan()
    Reflect.deleteProperty(input, key)
    blocked(input)
  }
  for (const value of [null, 0, 'false']) {
    blocked({ ...plan(), requiresUsb: value })
    blocked({ ...plan(), manualStart: value })
  }
  for (const input of [null, [], 'https://eln.lab.test', { ...plan(), consistent: true }]) blocked(input)
})

test('failures preserve the declaration and never echo submitted values or extra keys', () => {
  const marker = 'synthetic-marker-018'
  for (const input of [
    { ...plan(), windowsBookmark: origin + '/?note=' + marker },
    { ...plan(), androidInstance: marker },
    { ...plan(), [marker]: marker },
  ]) {
    const before = structuredClone(input)
    const output = JSON.stringify(blocked(input))
    assert.deepEqual(input, before)
    for (const value of [marker, 'eln.lab.test', instance]) assert.equal(output.includes(value), false)
  }
})

test('LAN index bookmarks are valid while listener addresses and debug partitions are blocked', () => {
  for (const service of ['https://lab.internal', 'https://192.168.42.8:9443', 'https://[fd00::1]']) {
    const input = { ...plan(service), windowsBookmark: service + '/index.html' }
    assert.deepEqual(checkEntryPlan(input), { consistent: true, issues: [], ac40: 'untested' })
  }
  for (const service of ['https://0.0.0.0', 'https://[::]', 'https://lab.internal:0', 'https://*.lab.internal']) {
    blocked(plan(service))
  }
  const debug = blocked({ ...plan(), androidInstance: 'dev-' + instance })
  assert.ok(debug.issues.includes('ANDROID_DEVELOPMENT_PARTITION'))
  assert.equal(debug.issues.includes('INSTANCE_MISMATCH'), false)
})

test('an agreed LAN plan can still be outside the fixed Android DNS subset', () => {
  for (const [status, hosts] of [
    ['expressible', ['lab.internal', '010.lab.test:1', 'eln.lab.test:18443', 'lab.test:65535', 'lab.0xg']],
    ['unsupported-host', ['192.168.42.8:9443', '[fd00::1]', '[::ffff:c0a8:2a08]', 'eln', 'eln.local',
      'eln.lab.test.', 'localhost.localdomain', 'localhost4.localdomain4:18443', 'localhost6.localdomain6']],
    ['requires-native-idn-check', ['xn--bcher-kva.test', 'eln.xn--fsqu00a.test', 'xn--fa-hia.lab.test']],
  ] as const) {
    for (const host of hosts) {
      const service = 'https://' + host
      const common = { ...plan(service), windowsBookmark: service + '/index.html' }
      const input = Object.freeze({ ...common, androidDebug: false })
      assert.deepEqual(checkFixedDnsPlan(input), {
        consistent: true, issues: [], ac40: 'untested', androidFixedDns: status,
      })
      assert.deepEqual(checkEntryPlan(common), { consistent: true, issues: [], ac40: 'untested' })
    }
  }
})

test('every encoded DNS label must decode even when another label is valid', () => {
  for (const host of ['xn--a.test', 'xn--bcher-kva.xn--a.test', 'lab.xn--0.test']) {
    const input = plan('https://' + host)
    assert.deepEqual(blocked(input).issues, ['INVALID_HTTPS_ORIGIN'])
    assert.equal(checkFixedDnsPlan({ ...input, androidDebug: false }).androidFixedDns, 'not-evaluated')
  }
})

test('fixed DNS cannot override any common rejection or infer a non-debug build', () => {
  for (const input of [
    ...['app.localhost', '127.1', 'lab.010', 'lab.0x', '0x7f.0x1', 'bücher.test', 'xn--a.test',
      'lab.test:0', 'lab.test:443', 'lab.test:09443', 'lab.test:65536'].map(host => plan('https://' + host)),
    { ...plan(), requiresUsb: true }, { ...plan(), manualStart: true },
    { ...plan(), androidApiBase: origin + '/api/v1/' }, { ...plan(), windowsBookmark: origin + '/?x' },
    { ...plan(), androidInstance: 'dev-' + instance },
    { ...plan(), androidInstance: instance.replace('-9daf-', '-cdaf-') },
    { ...plan(), webInstance: instance.replace('-477d-', '-177d-') },
    { ...plan(), androidInstance: instance.toUpperCase() },
    { ...plan(), androidInstance: instance.replace('-9daf-', '-adaf-') },
  ]) {
    const expected = blocked(input)
    assert.deepEqual(checkFixedDnsPlan({ ...input, androidDebug: false }), {
      ...expected, androidFixedDns: 'not-evaluated',
    })
  }
  assert.deepEqual(checkFixedDnsPlan({ ...plan(), androidDebug: true }), {
    consistent: true, issues: [], ac40: 'untested', androidFixedDns: 'unsupported-debug',
  })
  blocked({ ...plan(), androidDebug: false })
})

test('fixed DNS reports omit input and reject missing flags, accessors and foreign keys', () => {
  const marker = 'synthetic-marker-026'
  const valid = { ...plan(), androidDebug: false }
  let calls = 0
  const unexpected = () => {
    calls += 1
    throw new Error(marker)
  }
  for (const input of [
    plan(), { ...valid, androidDebug: 0 }, { ...valid, androidDebug: 'false' }, { ...valid, [marker]: marker },
    Object.defineProperty({ ...valid }, 'androidDebug', { get: unexpected }),
    Object.defineProperty({ ...valid }, 'serviceOrigin', { get: unexpected }),
    new Proxy(valid, { getPrototypeOf: unexpected }),
  ]) {
    assert.deepEqual(checkFixedDnsPlan(input), {
      consistent: false, issues: ['INVALID_DECLARATION'], ac40: 'untested', androidFixedDns: 'not-evaluated',
    })
  }
  assert.equal(calls, 0)
  for (const input of [valid, { ...valid, androidInstance: marker }, { ...valid, windowsBookmark: origin + '/' + marker }]) {
    const output = JSON.stringify(checkFixedDnsPlan(input))
    for (const value of [marker, instance, 'eln.lab.test']) assert.equal(output.includes(value), false)
  }
})
