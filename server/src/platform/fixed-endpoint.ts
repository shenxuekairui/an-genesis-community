import { domainToASCII, domainToUnicode } from 'node:url'
import { Check } from '@sinclair/typebox/value'
import { id } from '../../../contracts/identity.ts'

const originPattern = /^https:\/\/([a-z0-9.-]{1,253})(?::([1-9][0-9]{0,4}))?$/
const labelPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const loopbackNames = new Set(['localhost.localdomain', 'localhost4.localdomain4', 'localhost6.localdomain6'])

function validLabel(label: string) {
  if (!labelPattern.test(label)) return false
  if (!label.startsWith('xn--')) return true
  const decoded = domainToUnicode(label)
  // Java's IDN mapping folds sharp s and final sigma and drops joiners.
  // Reject labels that would identify a different name on the native host.
  return decoded !== '' && decoded !== label && !/[\u00df\u03c2\u200c\u200d]/u.test(decoded) &&
    domainToASCII(decoded) === label
}

function validHostname(hostname: string) {
  if (loopbackNames.has(hostname) || hostname.endsWith('.localhost') || hostname.endsWith('.local')) return false
  const labels = hostname.split('.')
  // URL parsers can treat numeric suffixes as abbreviated, octal or hex IPv4.
  return labels.length >= 2 && !/^(?:[0-9]+|0x[0-9a-f]*)$/.test(labels.at(-1)!) && labels.every(validLabel)
}

// Match Android FixedServiceOrigin before any URL parsing can normalize the
// configured partition. No DNS resolution or network authorization happens here.
export function fixedEndpoint(origin: string, instanceId: string) {
  const match = typeof origin === 'string' ? originPattern.exec(origin) : null
  const hostname = match?.[1]
  const port = match?.[2]
  if (!hostname || !validHostname(hostname) || port === '443' || (port && Number(port) > 65535) ||
      !Check(id, instanceId)) throw new Error('INVALID_FIXED_ENDPOINT')
  return { origin, instanceId, host: origin.slice('https://'.length), hostname }
}
