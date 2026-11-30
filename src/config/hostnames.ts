/**
 * Host names in the configuration (#979). In sinkhole mode an elevated
 * `start` or `setup` writes one "127.0.0.1 <target>" line per target into the
 * machine-wide hosts file, so a target holding a newline, a space or a '#'
 * would add an arbitrary hosts entry, or comment, for the whole machine.
 * Config load refuses such an entry, and the hosts writers check again.
 *
 * Linear by construction: each label is matched on its own, after a split
 * on '.', by a pattern with no nested quantifier.
 */
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i
// proxy.interceptDomains also holds '*' within a label, as the built-in
// '*-aiplatform.googleapis.com' and 'bedrock-runtime.*.amazonaws.com' do. It
// is matched against a connection's host and never written to the hosts file.
const PATTERN_LABEL = /^[a-z0-9*](?:[a-z0-9*-]{0,61}[a-z0-9*])?$/i

const allLabels = (name: unknown, label: RegExp): boolean =>
  typeof name === 'string' && name.length > 0 && name.length <= 253 && name.split('.').every(l => label.test(l))

/** A DNS host name or a dotted IPv4 address: letters, digits, '-' and '.', labels of 1 to 63 characters. */
export function isHostname(name: unknown): boolean {
  return allLabels(name, LABEL)
}

/** A host name whose labels may also hold '*', for proxy.interceptDomains. */
export function isDomainPattern(name: unknown): boolean {
  return allLabels(name, PATTERN_LABEL)
}
