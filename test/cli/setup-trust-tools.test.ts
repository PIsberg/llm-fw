import { describe, it, expect } from 'vitest'
import { caInstallCommand, caUntrustCommands } from '../../src/cli/setup.js'
import { systemTool } from '../../src/systemTool.js'

// #981. setup runs as root on macOS and Linux and installed the CA with
// `security` and `update-ca-certificates` looked up through PATH, which sudo
// -E, a root shell with a user PATH, or an empty PATH element (read as the
// working directory) can point at a planted program. uninstall already named
// both by path; GHSA-rhc4-5qxh-r96m fixed the Windows half.
describe('setup installs the CA with absolute tool paths (#981)', () => {
  it.each([
    ['darwin', '/usr/bin/security'],
    ['linux', '/usr/sbin/update-ca-certificates'],
  ] as const)('on %s it runs %s', (os, tool) => {
    const [file] = caInstallCommand(os, '/home/u/.llm-fw/ca.crt')
    expect(file).toBe(tool)
  })

  it('on Windows it runs certutil from System32', () => {
    const [file, args] = caInstallCommand('win32', 'C:\\Users\\u\\.llm-fw\\ca.crt', { SystemRoot: 'C:\\Windows' })
    expect(file).toBe('C:\\Windows\\System32\\certutil.exe')
    expect(args).toContain('Root')
  })

  it('names every POSIX tool the CLI runs as root by its path', () => {
    expect(systemTool('security', 'darwin')).toBe('/usr/bin/security')
    expect(systemTool('update-ca-certificates', 'linux')).toBe('/usr/sbin/update-ca-certificates')
  })
})

// #980: a CA replaced for its lifetime (--renew-ca, expiring, expired) was left
// trusted beside the new one, so a leaked key of the old one kept working until
// it expired, ten years for a CA made before #980. Setup removes it by thumbprint.
describe('setup takes a replaced CA out of the trust store by thumbprint (#980)', () => {
  const fp = 'ab'.repeat(20)

  it('on Windows it deletes from the machine and the user Root store, by thumbprint, with certutil from System32', () => {
    const cmds = caUntrustCommands('win32', fp, { SystemRoot: 'C:\\Windows' })
    expect(cmds.map(c => c.label)).toEqual(['machine', 'user'])
    for (const c of cmds) {
      expect(c.file).toBe('C:\\Windows\\System32\\certutil.exe')
      expect(c.args.slice(-3)).toEqual(['-delstore', 'Root', fp])
    }
    expect(cmds[1]!.args[0]).toBe('-user')
  })

  it('on macOS it deletes by SHA-1 hash from the System keychain with /usr/bin/security', () => {
    const [c, ...rest] = caUntrustCommands('darwin', fp)
    expect(rest).toEqual([])
    expect(c!.file).toBe('/usr/bin/security')
    expect(c!.args).toEqual(['delete-certificate', '-Z', fp.toUpperCase(), '/Library/Keychains/System.keychain'])
  })

  it('on Linux it needs none: setup overwrites the one installed copy', () => {
    expect(caUntrustCommands('linux', fp)).toEqual([])
  })
})
