import { Config, McpConfig } from '../../types.js'
import { DlpScanner } from '../dlp/scanner.js'
import { stringsIn } from '../jsonStrict.js'
import { CommandScanner } from './commands.js'

export interface McpCheckResult {
  action: 'block' | 'pass'
  reason?: string
  // True when a policy matched and WOULD have blocked, but `auditOnly` mode
  // suppressed the block. The traffic still passes, but callers should surface
  // a 'warned' audit event rather than a silent 'passed' — otherwise audit
  // mode would log nothing, defeating its purpose.
  audit?: boolean
}

// Compared case-insensitively: Claude Code calls its shell tools Bash and
// PowerShell, and an exact match scanned none of them (#285). `shell` and
// `run_shell_command` are other agent CLIs' names for the same thing. Codex
// CLI uses `shell_command`, `exec_command` and `local_shell`, and in code
// mode one custom tool, `exec`, whose input is JavaScript that calls
// `tools.exec_command({cmd: ...})`: that input is scanned as text.
const EXECUTION_TOOLS = ['execute_command', 'bash', 'ctx_shell', 'powershell', 'shell', 'run_shell_command', 'shell_command', 'exec_command', 'local_shell', 'exec']

export function extractCommandString(args: unknown): string {
  if (typeof args === 'string') {
    return args
  }
  if (args && typeof args === 'object') {
    const obj = args as Record<string, unknown>
    const commandKeys = ['command', 'cmd', 'code', 'script', 'arguments', 'args']
    for (const key of commandKeys) {
      if (typeof obj[key] === 'string') {
        return obj[key]
      }
    }
    // No recognized command key: scan EVERY string value (including nested
    // objects/arrays) so a destructive payload can't hide behind a benign
    // earlier field. Previously only the FIRST string value was returned,
    // which a caller could exploit by ordering a harmless string first.
    const strings = stringsIn(args)
    if (strings.length) return strings.join('\n')
    return JSON.stringify(args)
  }
  return ''
}

export class McpScanner {
  private config: McpConfig
  private dlp: DlpScanner | null
  private commandScanner = new CommandScanner()

  constructor(private readonly root: Config, dlp: DlpScanner | null, private readonly observing = false) {
    this.config = root.mcp
    this.dlp = dlp
  }

  /**
   * This scanner for a request that is only observed (#1085): the same policy,
   * and nothing blocked. `mcp.auditOnly` covers a deployment that observes, not
   * one tenant of a gateway that enforces.
   */
  forObserver(): McpScanner {
    return this.observing ? this : new McpScanner(this.root, this.dlp, true)
  }

  private auditOnly(): boolean {
    return this.observing || this.config.auditOnly === true
  }

  /** Whether MCP inspection is on, read live (hot reload toggles it). */
  isEnabled(): boolean {
    return this.config.enabled
  }

  checkToolDefinitions(tools: unknown[]): McpCheckResult {
    if (!this.config.enabled) return { action: 'pass' }

    for (const tool of tools) {
      const name = (tool as { name?: unknown } | null)?.name
      if (typeof name === 'string' && this.config.blockedTools.includes(name)) {
        const reason = `Tool '${name}' is blocked by policy.`
        if (!this.auditOnly()) {
          return { action: 'block', reason }
        }
        return { action: 'pass', audit: true, reason }
      }
    }
    return { action: 'pass' }
  }

  /**
   * True when this tool's verdict depends on its arguments (the command
   * guardrails), not on its name alone. A streaming gate has to hold such a
   * call until its arguments are complete before it can decide (#529).
   */
  scansArguments(toolName: string): boolean {
    if (!this.config.enabled || !(this.config.guardrailsEnabled ?? true)) return false
    if (this.config.blockedTools.includes(toolName)) return false
    return EXECUTION_TOOLS.includes(toolName.toLowerCase())
  }

  checkToolInvocation(toolName: string, args: unknown): McpCheckResult {
    if (!this.config.enabled) return { action: 'pass' }

    // Name-based blocklist takes precedence over command-content guardrails: a
    // blocked tool is refused here regardless of its arguments, so the Category
    // A–D scan below only ever applies to execution tools NOT on blockedTools.
    if (this.config.blockedTools.includes(toolName)) {
      const reason = `Invocation of tool '${toolName}' is blocked.`
      if (!this.auditOnly()) {
        return { action: 'block', reason }
      }
      return { action: 'pass', audit: true, reason }
    }

    const guardrailsEnabled = this.config.guardrailsEnabled ?? true
    if (guardrailsEnabled && EXECUTION_TOOLS.includes(toolName.toLowerCase())) {
      const command = extractCommandString(args)
      const categories = this.config.guardrailsCategories ?? { a: true, b: true, c: true, d: true }
      const scanResult = this.commandScanner.scan(command, categories)
      if (scanResult.isBlocked) {
        const reason = `Execution blocked by local security policy: ${scanResult.reason}`
        if (!this.auditOnly()) {
          return { action: 'block', reason }
        }
        return { action: 'pass', audit: true, reason }
      }
    }

    return { action: 'pass' }
  }

  checkToolResult(toolUseId: string, result: string): McpCheckResult {
    if (!this.config.enabled) return { action: 'pass' }

    if (this.dlp) {
      const findings = this.dlp.scan(result)
      if (findings.length > 0) {
        // We cannot redact the tool_result payload at this layer, so when DLP is
        // in block mode we drop the whole request to prevent exfiltration.
        const reason = `Sensitive data (${findings[0]?.type ?? 'unknown'}) found in tool result (${toolUseId}).`
        if (this.dlp.config.mode === 'block') {
          if (!this.auditOnly()) {
            return { action: 'block', reason }
          }
          return { action: 'pass', audit: true, reason }
        }
      }
    }
    return { action: 'pass' }
  }
}
