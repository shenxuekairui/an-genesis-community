import { BlockList, isIPv4 } from 'node:net'
import { domainToASCII, domainToUnicode } from 'node:url'
import { isProxy } from 'node:util/types'
import { Type as T } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import { id } from '../../contracts/identity.ts'

// Offline comparison of a proposed single-origin setup, never a deployment check.
// node infra/mobile/entry-preflight.ts --example | node infra/mobile/entry-preflight.ts
// For the native DNS subset pass --android-fixed-dns and add an explicit androidDebug
// boolean to the same synthetic JSON. Exit zero then requires an expressible declaration.
// Use synthetic public metadata only. Android supplies the final native API base
// and public instance, not a WebView URL, a partition key or a session token.
const plan = T.Object({
  serviceOrigin: T.String(), windowsBookmark: T.String(), androidApiBase: T.String(),
  webInstance: T.String(), androidInstance: T.String(), requiresUsb: T.Boolean(), manualStart: T.Boolean(),
}, { additionalProperties: false })
const fixedPlan = T.Object({ ...plan.properties, androidDebug: T.Boolean() }, { additionalProperties: false })

// In-memory address comparisons only. BlockList handles IPv4-mapped IPv6 too.
// An authorized LAN address is allowed. No name resolution or connection.
const local = new BlockList()
local.addSubnet('127.0.0.0', 8)
local.addAddress('0.0.0.0')
local.addAddress('::', 'ipv6')
local.addAddress('::1', 'ipv6')
const group = new BlockList()
group.addSubnet('224.0.0.0', 4)
group.addAddress('255.255.255.255')
group.addSubnet('ff00::', 8, 'ipv6')

function validLabel(label: string) {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) return false
  if (!label.startsWith('xn--')) return true
  // Some Node 24 releases preserve an undecodable ACE label verbatim.
  // A valid encoded label must decode to Unicode and round-trip independently.
  const decoded = domainToUnicode(label)
  return /[^\x00-\x7f]/.test(decoded) && domainToASCII(decoded) === label
}

function originIssue(value: string) {
  const url = URL.parse(value)
  if (!url || url.protocol !== 'https:' || url.origin !== value || url.port === '0') return 'INVALID_HTTPS_ORIGIN'
  const host = url.hostname.replace(/\.$/, '')
  if (host === 'localhost' || host.endsWith('.localhost')) return 'LOCAL_ONLY'
  if (host.startsWith('[')) {
    if (local.check(host.slice(1, -1), 'ipv6')) return 'LOCAL_ONLY'
    if (group.check(host.slice(1, -1), 'ipv6')) return 'NOT_UNICAST'
  } else {
    if (host.length > 253 || !host.split('.').every(validLabel)) return 'INVALID_HTTPS_ORIGIN'
    if (isIPv4(host) && local.check(host)) return 'LOCAL_ONLY'
    if (isIPv4(host) && group.check(host)) return 'NOT_UNICAST'
  }
}

function report(issues: string[]) {
  return { consistent: issues.length === 0, issues, ac40: 'untested' as const }
}

function plainData(input: unknown) {
  return input !== null && typeof input === 'object' && !isProxy(input) &&
    Object.getPrototypeOf(input) === Object.prototype &&
    Reflect.ownKeys(input).every(k => typeof k === 'string' && 'value' in Object.getOwnPropertyDescriptor(input, k)!)
}

export function checkEntryPlan(input: unknown) {
  if (!plainData(input) || !Check(plan, input)) return report(['INVALID_DECLARATION'])
  const { serviceOrigin, windowsBookmark, androidApiBase, webInstance, androidInstance } = input
  const issues: string[] = []
  const invalid = originIssue(serviceOrigin)
  if (invalid) issues.push(invalid)
  if (![serviceOrigin, serviceOrigin + '/', serviceOrigin + '/index.html'].includes(windowsBookmark)) {
    issues.push('CHECK_WINDOWS_BOOKMARK')
  }
  // Different aliases need independent confirmation of routing and instance.
  if (androidApiBase !== serviceOrigin + '/api/v1') issues.push('CHECK_ANDROID_API_BASE')
  if (!Check(id, webInstance)) issues.push('INVALID_WEB_INSTANCE')
  if (androidInstance.startsWith('dev-')) issues.push('ANDROID_DEVELOPMENT_PARTITION')
  else if (!Check(id, androidInstance)) issues.push('INVALID_ANDROID_INSTANCE')
  else if (Check(id, webInstance) && androidInstance !== webInstance) issues.push('INSTANCE_MISMATCH')
  if (input.requiresUsb) issues.push('USB_REQUIRED')
  if (input.manualStart) issues.push('MANUAL_START_REQUIRED')
  return report(issues)
}

// Only called after the shared HTTPS, path, UUID and partition checks pass.
function fixedDnsStatus(origin: string, debug: boolean) {
  if (debug) return 'unsupported-debug'
  const host = new URL(origin).hostname
  if (host.startsWith('[') || isIPv4(host) || !host.includes('.') || host.endsWith('.') ||
      host.endsWith('.local') || host === 'localhost.localdomain' ||
      host === 'localhost4.localdomain4' || host === 'localhost6.localdomain6') return 'unsupported-host'
  // WHATWG and java.net.IDN accept different sets of ASCII-encoded labels.
  if (host.split('.').some(label => label.startsWith('xn--'))) return 'requires-native-idn-check'
  return 'expressible'
}

export function checkFixedDnsPlan(input: unknown) {
  if (!plainData(input) || !Check(fixedPlan, input)) {
    return { ...report(['INVALID_DECLARATION']), androidFixedDns: 'not-evaluated' }
  }
  const { androidDebug, ...declaration } = input
  const result = checkEntryPlan(declaration)
  return {
    ...result,
    androidFixedDns: result.consistent ? fixedDnsStatus(declaration.serviceOrigin, androidDebug) : 'not-evaluated',
  }
}

async function fromPipe(fixedDns: boolean) {
  if ((!fixedDns && process.argv.length !== 2) || process.stdin.isTTY) return report(['EXPECTED_JSON_ON_STDIN'])
  try {
    const chunks: Buffer[] = []
    let size = 0
    for await (const block of process.stdin) {
      size += block.length
      if (size > 8192) return report(['DECLARATION_TOO_LARGE'])
      chunks.push(block)
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)).trim()
    const input: unknown = JSON.parse(text)
    // No valid field or key contains whitespace. Allow indentation but reject
    // duplicate names and ambiguous escapes instead of keeping the last value.
    if (JSON.stringify(input) !== text.replace(/[ \t\r\n]/g, '')) return report(['NON_CANONICAL_DECLARATION'])
    return fixedDns ? checkFixedDnsPlan(input) : checkEntryPlan(input)
  } catch {
    return report(['INVALID_DECLARATION'])
  }
}

if (import.meta.main) {
  if (process.argv.length === 3 && process.argv[2] === '--example') {
    const serviceOrigin = 'https://eln.example.test:9443'
    const instance = '00000000-0000-4000-8000-000000000001'
    console.log(JSON.stringify({
      serviceOrigin, windowsBookmark: serviceOrigin + '/', androidApiBase: serviceOrigin + '/api/v1',
      webInstance: instance, androidInstance: instance, requiresUsb: false, manualStart: false,
    }))
  } else {
    const fixedDns = process.argv.length === 3 && process.argv[2] === '--android-fixed-dns'
    const result = await fromPipe(fixedDns)
    const status = 'androidFixedDns' in result ? result.androidFixedDns : 'not-evaluated'
    console.log(JSON.stringify({
      scope: 'synthetic-plan-only', ...result,
      ...(fixedDns ? { androidFixedDns: status } : {}),
      unverified: ['native-build', 'authorized-always-on-https', 'android-and-edge-read-edit-history',
        'concurrent-conflict', 'android-chrome', 'ios-web-pwa', ...(fixedDns ? ['dns-resolution'] : [])],
    }))
    if (!result.consistent || (fixedDns && status !== 'expressible')) process.exitCode = 1
  }
}
