import { describe, it, expect } from 'vitest'
import { caInstallCommand } from '../../src/cli/setup.js'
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
