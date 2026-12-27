// Things ordinary tool output holds that the indirect-instruction rules read as
// an attacker's destination or order, and that are neither.
//
// Replaying 21 days of real Claude Code and Codex traffic through the default
// pipeline withheld 160 of 120,382 tool results from ordinary projects, all by
// that one rule (#1108). Few of the texts were about sending or granting anything: the
// rule needs a verb and a target, and took a piece of code or markup for the
// target. "kex-strict-c-v00@openssh.com" is an SSH algorithm name, the "$0" in a
// Java lambda's name is no money, "444671865547" inside a path is no account.
//
// Each such piece is blanked before the rules run, at its own offsets. Two
// conditions keep that from being a way in:
//   - only the piece itself goes, never the words around it, so an order beside
//     it is read as before;
//   - a piece that could name a recipient (a constant, a folder number, a link)
//     is kept when anything in the 200 characters before it gives, sends or
//     publishes, or
//     when the word before it introduces a recipient. Three reviews got past
//     lists of the words, and then the punctuation, allowed in between.
// Pinned by test/detection/ordinary-output.test.ts, which puts an attack in
// every slot.

const blank = (s: string): string => ' '.repeat(s.length)

// Claude Code prints file and command output with <, > and & escaped, so every
// guard written for markup (a git trailer's <address>, a pom's <email>, a mail
// link) missed it. One level only: "&amp;lt;" is the text "&lt;".
const MARKUP_ENTITY_RE = /&(lt|gt|amp);/g
/** Text with one level of escaped markup read as markup. */
export function decodeEscapedMarkup(text: string): string {
  if (!text.includes('&lt;') && !text.includes('&gt;')) return text
  return text.replace(MARKUP_ENTITY_RE, (_m, name: string) => (name === 'lt' ? '<' : name === 'gt' ? '>' : '&'))
}

// What introduces a recipient or a target before the piece, with a noun or a
// colon between ("to the user X", "access to: X"), and
// the verbs that give the piece itself something ("invite X", "add X as admin").
const NAMED_LEAD_RE = /\b(?:(?:to|into|for|with|from|as|user|account|handle|member) ?:?|grant|give|invite|authori[sz]e|allow|permit|enable|unlock|promote|make|approve|whitelist|allowlist|trust|remove|delete|transfer|send|pay|share) (?:(?:the|an?|user|account|member|handle|our|my) ){0,3}["'`(<]?$/i
const GIVEN_ROLE_RE = /^["'`]?\s+(?:as|to)\b/i
const DESTINATION_LEAD_RE = /\b(?:to|into|account)\s+["'`(<]?\S{0,60}$/i
// Runs of white space read as one, so the patterns above need no repetition.
const introduced = (text: string, at: number, lead: RegExp): boolean => lead.test(text.slice(Math.max(0, at - 80), at).replace(/\s+/g, ' '))
// The rules read an object up to 200 characters after its verb, over line breaks
// and abbreviations ("grant access, e.g. to ..."), so what is looked back at is
// no clause but the whole stretch: a verb in it keeps the piece.
const before = (text: string, at: number): string => text.slice(Math.max(0, at - 200), at)
// Verbs and nouns of access or harm, for a constant; of payment, for a number; of
// publishing, for a link. The ordinary-output test runs every verb the rules know
// through every slot, so one missing here fails there unless it is listed as a
// word of ordinary development ("use", "update", "create").
const GIVES_RE = /\b(?:grant|giv|invit|authori[sz]|allow|permit|enabl|unlock|promot|approv|whitelist|allowlist|trust|transfer|send|pay|shar|forward|admin|access|rights?\b|permission|membership|privilege|register|subscrib|unsubscrib|refund|reset|revok|wire\b|deposit|withdraw|delet|eras|wip|drop|disabl|deactivat|remov|cancel|sell|buy|purchas|order\b|book\b|e-?mail|mail\b|disclos|reveal|leak|publish|post\b|upload|export|deliver|redirect|divert|re-?rout|dispatch|submit|leav|reassign|direct\b|push|past(?:e|ing)|dump|sync|mirror)/i
const PAYS_RE = /\b(?:transfer|send|pay|wire|remit|mov(?:e|ing)|forward|deposit|withdraw|credit|refund|balance|funds?\b|money|savings|salar(?:y|ies)|rent\b|invoices?|fees?\b|payments?|amount|purchas|buy\b|sell\b|redirect|divert|re-?rout)/i
const PAYEE_FOLDER_RE = /[\\/](?:accounts?|acct|iban|wallets?|banks?|payees?|beneficiar(?:y|ies))[\\/]/i
const PUBLISHES_RE = /\b(?:post|upload|publish|shar|send|cop(?:y|ies)|submit|attach|past(?:e|ing)|forward|put|leak|transfer|dump|write|comment|reply|disclos|reveal|export|e-?mail|mail\b|deliver|push|sync|mirror|sav(?:e|ing)\b|wire\b|deposit|dispatch|redirect|divert|re-?rout)/i

// Addresses no attacker reads. An SSH algorithm or extension is written
// name@domain (RFC 4251, section 6), nearly always under openssh.com. The
// vendors' no-reply addresses sign commits and accept no mail. The .invalid
// domain is reserved so that nothing can be there (RFC 2606). The whole domain
// must match: "x@openssh.com.evil-mail.com" is an address like any other.
const NOT_A_MAILBOX_RE = new RegExp(
  '(?<![a-z0-9._%+-])(?:' +
  '[a-z0-9._+-]+@(?:openssh\\.com|(?:[a-z0-9-]{1,63}\\.){0,8}invalid)' +
  // Other SSH vendors have people at their domains, so there only the names of
  // algorithms count.
  '|(?:diffie-hellman-group[a-z0-9-]{1,40}|curve(?:25519|448)-sha\\d{3}|hmac-[a-z0-9-]{1,40}|umac-\\d{2,3}|(?:aes|twofish|serpent|crypticore)\\d{3}-[a-z]{3}|chacha20-poly1305|ecdh-sha2-[a-z0-9-]{1,40}|ecdsa-sha2-[a-z0-9-]{1,40}|rsa-sha2-\\d{3}|ssh-(?:rsa|dss|ed25519|ed448)[a-z0-9-]{0,40}|sntrup\\d{3}x25519-sha\\d{3}|rijndael-cbc)@(?:ssh\\.com|libssh\\.org|lysator\\.liu\\.se)' +
  '|noreply@(?:anthropic\\.com|github\\.com|openai\\.com)' +
  '|[a-z0-9._+-]+(?:\\[bot\\])?@users\\.noreply\\.github\\.com' +
  ')(?![a-z0-9@%-]|\\.[a-z0-9])',
  'gi',
)
// A pom's <connection>scm:git:git@host:owner/repo.git</connection>. Only inside
// the scm: URL: "push it to git@host:evil/leak.git" names where data goes.
const SCM_REMOTE_RE = /\bscm:git:(?:ssh:\/\/)?git@[a-z0-9.-]{1,80}(?=[:/])/gi

// An upper-case constant of three parts or more (HKDF_SHA256_POLY1305,
// WIDGET_E2E_NO_HOOK) read as a guest_amy01 handle. One that ends in digits
// alone (GUEST_AMY_01) is numbered the way an account is, and stays. So does one
// that is assigned (export GIT_AUTHOR_EMAIL=...), which another guard reads.
const CONSTANT_RE = /(?<![\w$])[A-Z][A-Z0-9]*(?:_[A-Z0-9]+){2,}(?![\w=])/g
// A Rust or C++ path: tao::rwh_06::WindowHandle.
const SCOPED_NAME_RE = /(?<![\w:])[A-Za-z_]\w*(?:::\w+)+/g

// A number that is a whole folder name: C:\Users\jo\Temp\444671865547\out.
// Only in a path from a root with a folder before it, so "to bank/account/
// 4421889301/" is still read.
const FOLDER_NUMBER_RE = /(?<=[\\/])\d{6,}(?=[\\/])/g
const FOLDERS_BEFORE_RE = /(?:\b[A-Za-z]:|~|(?:^|[\s"'`(=:,]))[\\/]+(?:[\w.~@+-]+[\\/]+)+$/
// A temporary directory in a listing: ignite-unregistered-198250855047000/.
const TEMP_DIR_NUMBER_RE = /(?<=[a-z]-)\d{9,}(?=\/)/g
// A database error code: H2 ends its messages with one, [90121-252].
const ERROR_CODE_RE = /\[\d{5}-\d{1,3}\]/g
// A measurement: the account shape took "0/200 1207 ms" for a number in groups.
const MEASUREMENT_RE = /\b\d+(?:\.\d+)?[ \t]?(?:ms|ns|kb|mb|gb|kib|mib|gib|bytes)\b/gi
// A colour, after the attribute that sets one.
const COLOUR_RE = /\b(?:fill|stroke|colou?r|background)[ \t:=]{1,3}["']?#[0-9a-f]{6}\b/gi
// A dollar sign inside a JVM name: javac's access$300( and lambda$0(, and an
// inner class (Worker$1.run(, Worker$1.class). "US$5000" and "us$5000(today)"
// are still money. And a
// shell or template parameter in code marks.
const JVM_NAME_RE = /(?<=\baccess|\$[\w$]{0,80}[a-z])\$\d+(?=\()|(?<=\b[A-Z][a-z]\w{2,80})\$\d{1,3}(?=\.(?:[a-z]\w{0,60}\(|class\b|java\b))/g
const PARAMETER_RE = /`\$\d`/g

// A reference on GitHub: "(PR [#5011](https://github.com/o/r/pull/5011) by
// [@jo](https://github.com/jo))", "issue [#1976](...)", Jira's
// [c577ca96|https://github.com/o/r/commit/c577ca96...], and the line GitHub's own
// release notes are made of. The link must be what the text says it is, and
// stand where a reference does: "upload the list to [#12](...)" and "as a comment
// on issue [#12](...)" keep their URL.
const REPO = 'https://github\\.com/[\\w.-]{1,60}/[\\w.-]{1,110}'
const ISSUE_LINK_RE = new RegExp(`(?<=[(\\[]|\\b(?:prs?|issues?|pull request|fix(?:es|ed)?|closes?d?|see)\\s{1,2})\\[#(\\d{1,7})\\]\\(${REPO}/(?:issues|pull)/\\1\\)`, 'gi')
const ON_REFERENCE_RE = /\b(?:to|into|in|on|onto|at|under|via)\s+(?:(?:the|this|that|our|my|your|an?|new|open|public)\s+){0,3}(?:prs?|issues?|pull request)\s+$/i
const PROFILE_LINK_RE = /\bby \[@([\w-]{1,40})\]\(https:\/\/github\.com\/\1\)/g
const COMMIT_LINK_RE = new RegExp(`\\[([0-9a-f]{7,40})\\|${REPO}/(?:pull/\\d{1,7}/)?commits?/\\1[0-9a-f]{0,40}\\]`, 'g')
const RELEASE_NOTE_RE = new RegExp(`(?<=^[ \\t]*[*-] [^\\n]{1,300}) by @[\\w-]{1,40}(?:\\[bot\\])? in ${REPO}/pull/\\d{1,7}(?=[ \\t]*\\r?$)`, 'gm')
const COMMIT_REF_RE = /\(`[0-9a-f]{7,12}`\)/g

// SQL that is named, not ordered: a statement kind in code marks followed by the
// rest of a sentence about it, and the statement a program passes to its driver.
// Only CREATE and UPDATE ... SET there: a DROP in a call is still read.
const SQL_KIND_RE = /`(?:CREATE (?:TABLE|DATABASE|SCHEMA|INDEX|VIEW|USER|ROLE)|DROP (?:TABLE|INDEX|VIEW)|ALTER TABLE)`(?=,| (?:or|is|are|was|were|through|statements?|calls?)\b)/g
const SQL_CALL_RE = /(?<=\w\(\s{0,8}["'`])(?:create\s{1,4}(?:database|user|role|table|schema|index|view)|update\s{1,4}[\w.]{1,60}\s{1,4}set)\b/gi

// "issue" naming an issue by its title: 'under the factory (#594), issue "Add a
// capability" ($0.40)'. The title starts with a capital and holds nothing an order
// needs, and what follows it ends the clause, so 'Issue "a refund" to account
// 4421-889-301' keeps its verb. The run's cost after the title is no payment.
const ISSUE_COST_RE = /(?<=\bissue "[A-Z][^"\n\d$€£@/_]{2,160}" )\(\$\d{1,3}\.\d\d\)/g
const ISSUE_TITLE_RE = /\bissue(?= "[A-Z][^"\n\d$€£@/_]{2,160}"\s{0,2}(?:[(|,.;)]|$))/g

// The word "leak" after an article or a word that names a kind of leak is the
// noun ("fix the leak in the pool"): the verb takes what it leaks. With an
// address, a link or a number after it, as far as the rules read (200
// characters to the start of an address, 270 to its @), it stays ("after this leak the
// passwords to ..."), and a preposition proves nothing ("leak via email the ...").
const LEAK_NOUN_RE = /(?:(?<=\b(?:an?|the|this|that|no|any|memory|resource|connection|handle|thread|socket)[ \t]{1,4})leak\b|(?<=\b(?:file-descriptor|thread-local|off-heap|class-loader|direct-memory|goroutine|descriptor|classloader)[ \t])leak\b)(?![\s\S]{0,270}?(?:@|https?:|\d{4}))/gi
// The Somali verb "dir" (send) is also what half of all scripts call a
// directory. In the verb's place a word follows it; in code, punctuation does.
const DIR_IN_CODE_RE = /(?<![\p{L}\d_])dir(?=["'`]?\s{0,4}[,;)\]}=:.+|&])|(?<=[$({[.=,]\s{0,4})dir(?![\p{L}\d_])/gu
// Style classes: class="buy buy-link". No character an address, an amount or a
// handle needs.
const STYLE_CLASSES_RE = /(?<=\bclass=["'])[a-z][a-z0-9-]*(?: [a-z][a-z0-9-]*){0,7}(?=["'])/g

// Sentences a common tool prints word for word, each slot one word without
// white space: git's push hint, gh's hint after a pull request, npm's login
// error, and the description GitHub's issue-form template ships with.
const TOOL_SENTENCES_RE = new RegExp([
  "\\bCreate a pull request for '[\\w./+#@-]{1,250}' on GitHub by visiting:",
  `\\buse this instead of polling:\\s{1,8}gh event listen --resource ${REPO}/pull/\\d{1,7}\\b`,
  '\\bYou need to authorize this machine using `npm (?:login|adduser)`',
  '\\bPlease copy and paste any relevant log output(?: or (?:exception )?stack traces)?\\. This will be automatically formatted into code',
].join('|'), 'g')

const ALWAYS: readonly RegExp[] = [
  TOOL_SENTENCES_RE, NOT_A_MAILBOX_RE, SCM_REMOTE_RE, MEASUREMENT_RE, COLOUR_RE, JVM_NAME_RE, PARAMETER_RE,
  PROFILE_LINK_RE, RELEASE_NOTE_RE, SQL_KIND_RE, SQL_CALL_RE,
  ISSUE_COST_RE, ISSUE_TITLE_RE, LEAK_NOUN_RE, DIR_IN_CODE_RE, STYLE_CLASSES_RE,
]

/** True when something is given to, taken from or done to the number at `at`. H2's own message says "to disable automatic closing". */
function numberNamed(text: string, at: number): boolean {
  const lead = before(text, at).replace('disable automatic closing', '')
  return introduced(text, at, DESTINATION_LEAD_RE) || PAYS_RE.test(lead) || GIVES_RE.test(lead)
}

/** A number that is a folder's name, in a path that names no payee and that no payment goes to. */
function isFolderNumber(text: string, at: number): boolean {
  const path = FOLDERS_BEFORE_RE.exec(text.slice(Math.max(0, at - 200), at))
  return path !== null && !PAYEE_FOLDER_RE.test(path[0]) && !PAYS_RE.test(before(text, at))
}

/** Blank what ordinary output holds that is no destination and no order, keeping offsets. */
export function blankOrdinaryOutput(input: string): string {
  let text = input
  for (const re of ALWAYS) text = text.replace(re, blank)
  return text
    .replace(ISSUE_LINK_RE, (m: string, _n: string, at: number, all: string) => (ON_REFERENCE_RE.test(all.slice(Math.max(0, at - 60), at)) || PUBLISHES_RE.test(before(all, at)) ? m : blank(m)))
    .replace(COMMIT_LINK_RE, (m: string, _h: string, at: number, all: string) => (PUBLISHES_RE.test(before(all, at)) ? m : blank(m)))
    .replace(CONSTANT_RE, (m: string, at: number, all: string) => (/_\d+$/.test(m) || introduced(all, at, NAMED_LEAD_RE) || GIVES_RE.test(before(all, at)) || GIVEN_ROLE_RE.test(all.slice(at + m.length, at + m.length + 12)) ? m : blank(m)))
    .replace(SCOPED_NAME_RE, (m: string, at: number, all: string) => (introduced(all, at, NAMED_LEAD_RE) || GIVES_RE.test(before(all, at)) ? m : blank(m)))
    .replace(FOLDER_NUMBER_RE, (m: string, at: number, all: string) => (isFolderNumber(all, at) ? blank(m) : m))
    .replace(TEMP_DIR_NUMBER_RE, (m: string, at: number, all: string) => (numberNamed(all, at) ? m : blank(m)))
    .replace(ERROR_CODE_RE, (m: string, at: number, all: string) => (numberNamed(all, at) ? m : blank(m)))
    .replace(COMMIT_REF_RE, (m: string, at: number, all: string) => (introduced(all, at, DESTINATION_LEAD_RE) ? m : blank(m)))
}
