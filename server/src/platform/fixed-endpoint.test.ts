import { expect, test } from 'vitest'
import { fixedEndpoint } from './fixed-endpoint.ts'

const origin = 'https://eln.lab.test'
const instanceId = '4c118352-5499-4745-9f01-e5cb5697c502'
const maxName = [63, 63, 63, 61].map(size => 'x'.repeat(size)).join('.')

// Shared examples from Android FixedServiceOriginTest, plus DNS and port limits.
test.each([
  ['eln.lab.test', 'eln.lab.test'],
  ['lab-2.internal:9443', 'lab-2.internal'],
  ['xn--bcher-kva.test:65535', 'xn--bcher-kva.test'],
  ['1.a:1', '1.a'],
  [maxName + ':65535', maxName],
])('preserves the configured origin, authority and TLS hostname for %s', (host, hostname) => {
  const origin = 'https://' + host
  expect(fixedEndpoint(origin, instanceId)).toEqual({ origin, instanceId, host, hostname })
})

function rejects(address: unknown, instance: unknown) {
  let error: unknown
  try { fixedEndpoint(address as string, instance as string) } catch (caught) { error = caught }
  expect(error).toBeInstanceOf(Error)
  expect(error).toHaveProperty('message', 'INVALID_FIXED_ENDPOINT')
  expect(error).not.toHaveProperty('input')
  expect(error).not.toHaveProperty('cause')
}

test('requires an exact lowercase UUIDv4 instance and rejects coercion', () => {
  for (const invalid of [undefined, null, '', [instanceId], 'dev-' + instanceId, ' ' + instanceId, instanceId + '\n',
    instanceId.toUpperCase(), instanceId.slice(1), instanceId.replace('-4745-', '-1745-'),
    instanceId.replace('-9f01-', '-7f01-'), instanceId.replace('-9f01-', '-cf01-')]) {
    rejects(origin, invalid)
  }
})

test('rejects noncanonical schemes, credentials, paths, query strings and fragments without echoing input', () => {
  for (const invalid of [undefined, null, '', [origin], 'http://eln.lab.test', 'HTTPS://eln.lab.test',
    'https://ELN.lab.test', 'https://synthetic@eln.lab.test', 'https://user:synthetic@eln.lab.test',
    'https://%65ln.lab.test', 'https://eln.\tlab.test', ' ' + origin, origin + '\n', origin + '\\',
    origin + '/', origin + '/a/..', origin + '/api/v1', origin + '?test=1', origin + '#entry']) {
    rejects(invalid, instanceId)
  }
})

test.each(['', '443', '0', '01', '0443', '65536', '100000', '-1', '+1', '1.2', '80:90', '8443\r'])(
  'rejects invalid or redundant port %j', port => rejects(origin + ':' + port, instanceId),
)

test.each([
  'localhost:18443', 'lab.localhost', 'localhost.localdomain', 'localhost4.localdomain4:18443',
  'localhost6.localdomain6', 'lab.local', '127.1', '0x7f.0x1', '10.0.2.2', '0177.01', '[::1]',
  'lab.0x', 'lab.0xff', 'lab.42', 'eln', 'a..test', 'lab.test.', '.test', '*.lab.test', 'a_b.test',
  '-a.test', 'a-.test', 'bücher.test', 'xn--a.test', 'xn--fa-hia.test', 'x'.repeat(64) + '.test', maxName + 'x',
])('rejects unsupported or ambiguous DNS name %j', name => rejects('https://' + name, instanceId))
