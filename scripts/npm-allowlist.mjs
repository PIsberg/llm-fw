// The npm dependency allowlist: refuses a package-lock.json that holds a package
// nobody approved. Runs on plain Node with no dependency of its own, because CI
// runs it before `npm ci`.
//
//   node scripts/npm-allowlist.mjs            check (exit 1 and a reason per problem)
//   node scripts/npm-allowlist.mjs --write    approve what the lockfile holds now
//
// An optional last argument names the project directory (the tests use it).
//
// `runtime` is what a user of llm-fw can receive, `development` is what only this
// repository installs, so a build tool that starts shipping is a change somebody
// approves. Versions are not listed: the lockfile pins those, with a hash each.
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const REGISTRY = 'https://registry.npmjs.org/'
const args = process.argv.slice(2)
const write = args.includes('--write')
const root = resolve(args.find((a) => !a.startsWith('--')) ?? '.')
const allowlistPath = join(root, '.github', 'npm-allowlist.json')

const { packages } = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'))
const problems = []
const found = { runtime: { packages: new Set(), licenses: new Set() }, development: { packages: new Set(), licenses: new Set() } }
/** "group name" and "group licence" to the first lockfile path that has it, for the messages. */
const entries = []

for (const [path, p] of Object.entries(packages)) {
  if (path === '') continue
  // An npm alias installs `name` under another directory; the real name counts.
  const name = p.name ?? path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length)
  const license = p.license ?? 'NONE'
  const group = p.dev ? 'development' : 'runtime'
  found[group].packages.add(name)
  found[group].licenses.add(license)
  entries.push({ name, license, group })

  // A "/" or "%" in the version could climb out of the package's own path below.
  if (!/^[\w.+-]+$/.test(p.version ?? '')) problems.push(`${name}: ${p.version} is not a version`)
  // The registry's own URL for this name and version, so neither another host
  // nor another package can hide behind an approved name.
  const expected = `${REGISTRY}${name}/-/${name.split('/').pop()}-${p.version}.tgz`
  if (p.resolved !== expected) problems.push(`${name}: resolves to ${p.resolved ?? 'nothing'}, expected ${expected}`)
  if (!p.integrity?.startsWith('sha512-')) problems.push(`${name}: has no sha512 integrity hash`)
}

const sorted = (set) => [...set].sort()

if (write) {
  // Where a tarball comes from and its hash are never approvable.
  if (problems.length === 0) {
    const list = Object.fromEntries(Object.entries(found).map(([group, g]) => [group, { licenses: sorted(g.licenses), packages: sorted(g.packages) }]))
    writeFileSync(allowlistPath, `${JSON.stringify({ '//': 'Approved npm packages. Checked by scripts/npm-allowlist.mjs before npm ci; see docs/DEPENDENCIES.md before adding a name.', ...list }, null, 2)}\n`)
  }
} else {
  const allowed = JSON.parse(readFileSync(allowlistPath, 'utf8'))
  const seen = new Set()
  for (const { name, license, group } of entries) {
    if (seen.has(`${group} ${name} ${license}`)) continue
    seen.add(`${group} ${name} ${license}`)
    if (!allowed[group].packages.includes(name)) problems.push(`${name}: not approved as a ${group} package`)
    if (!allowed[group].licenses.includes(license)) problems.push(`${name}: licence ${license} is not approved for ${group} packages`)
  }
  for (const group of ['runtime', 'development']) {
    for (const name of allowed[group].packages) {
      if (!found[group].packages.has(name)) problems.push(`${name}: approved as a ${group} package but no longer in the lockfile`)
    }
  }
}

if (problems.length > 0) {
  console.error(`npm allowlist: ${problems.length} problem(s)\n${problems.map((p) => `  - ${p}`).join('\n')}`)
  console.error('Look each package up (who publishes it, since when, what pulls it in: npm ls <name>), then approve with: npm run deps:approve')
  process.exit(1)
}
console.log(`npm allowlist: ${found.runtime.packages.size} runtime and ${found.development.packages.size} development packages approved`)
