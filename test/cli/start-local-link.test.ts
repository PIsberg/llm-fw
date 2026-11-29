import { describe, it, expect } from 'vitest'
import { localDashboardLink } from '../../src/cli/start.js'

// #976: the dashboard link start prints signs a browser in with ?token=. A
// service's output goes to a log (journald, ~/Library/Logs) that more than this
// user may read, so the token goes on the link only when a person is reading
// the terminal.
describe('the dashboard link llm-fw start prints (#976)', () => {
  const TOKEN = '0123456789abcdef'.repeat(3)

  it('carries the local token on a terminal', () => {
    expect(localDashboardLink(7731, TOKEN, '/home/u/.llm-fw', true)).toBe(`http://127.0.0.1:7731/?token=${TOKEN}`)
  })

  it('leaves the token out of a log and says where it is', () => {
    const line = localDashboardLink(7731, TOKEN, '/home/u/.llm-fw', false)
    expect(line).not.toContain(TOKEN)
    expect(line).toContain('http://127.0.0.1:7731')
    expect(line).toContain('local-token')
  })
})
