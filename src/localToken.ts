import fs from 'node:fs'
import { join } from 'node:path'
import { getLlmFwDir } from './config/paths.js'
import { generateToken } from './auth.js'
import { writePrivateFile } from './privateFile.js'

/**
 * The per-user local token (#976). TCP loopback carries no user identity, so
 * a listener that trusted every loopback caller served every account on the
 * machine: another user read captured payloads and changed settings through
 * the dashboard, and spent the operator's custody keys through the gateway.
 * Loopback callers now present this token, which lives in LLM_FW_DIR and is
 * readable by the account that owns that directory only (0600 on POSIX; on
 * Windows the directory's ACL, see restrictDirPermissions).
 *
 * It is a file rather than a config key so the dashboard's settings view can
 * never read it back. A new one is written on every start (issueLocalToken).
 */
const FILE = 'local-token'
const SHAPE = /^[0-9a-f]{48}$/

/** Where the local token is kept. */
export function localTokenPath(dir: string = getLlmFwDir()): string {
  return join(dir, FILE)
}

/** The local token, or null when there is none (llm-fw has not started yet) or the file holds something else. */
export function readLocalToken(dir: string = getLlmFwDir()): string | null {
  try {
    const value = fs.readFileSync(localTokenPath(dir), 'utf8').trim()
    return SHAPE.test(value) ? value : null
  } catch {
    return null
  }
}

/**
 * A fresh local token, written over whatever the file held. `start` calls it
 * on every start (#984): while llm-fw is stopped another account can listen
 * on the dashboard port and collect the token from whatever the user runs
 * then (`llm-fw fp`, a script, the sign-in link), and a token from before
 * the start is worthless after it. A script that reads the file on each call
 * keeps working; one that copied the token once does not, by design.
 */
export function issueLocalToken(dir: string = getLlmFwDir()): string {
  const token = generateToken()
  writePrivateFile(localTokenPath(dir), token + '\n')
  return token
}
