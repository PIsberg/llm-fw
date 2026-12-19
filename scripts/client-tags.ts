/**
 * Extract the markup tags Claude Code wraps its own text in, from its
 * binary, and keep src/detection/clientTags.ts in step with them.
 *
 *   npm run client-tags -- [--from <claude binary or cli.js>]          rewrite the list
 *   npm run client-tags -- [--from <claude binary or cli.js>] --check  fail on drift
 *
 * Without --from, the `claude` on PATH is read. The binary is only read,
 * never run. The scheduled Client Tags workflow downloads the newest
 * @anthropic-ai/claude-code-linux-x64 and runs --check, so a tag a new
 * release adds fails a job before it blocks anyone's session.
 *
 * Both forms also say whether the release still words its skill listing the
 * way the Tool Filter's dropSkills matches it (SKILL_LISTING in
 * src/modules/builtin/toolFilter.ts), and --check fails when it does not.
 * Likewise for each sentence src/detection/clientEnvelopes.ts matches byte for
 * byte (CLAUDE_CODE_FIXED_TEXT, #1011): a reworded one would only stop matching.
 *
 * Claude Code keeps its tag names as string constants next to each other
 * and lists them in arrays (the one that holds "system-reminder" is the list
 * of tags it treats as its own markup). The extractor anchors on that array,
 * resolves its identifiers and spreads through the constants declared
 * around it, adds the other arrays in that region whose every member
 * resolves to a tag, and adds every constant there that is used as a tag in
 * a template (`<${name}>`). When the anchor is gone the extractor fails
 * instead of guessing: a release that moved it needs a human to look.
 *
 * A Bun bytecode build (2.1.339) carries no source, so the anchor and the
 * constants are gone: scanStringTable reads its tags from the string table
 * instead, with the limits it states (#1029).
 *
 * One kind of tag is taken wherever the bundle declares it: a wrapper whose
 * closing tag repeats an attribute of the opening one
 * (`</pasted_content id="1a2f">`), which Claude Code writes so the text
 * inside cannot end the block. Nobody else writes a closing tag with an
 * attribute, so the shape itself says whose tag it is.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SKILL_LISTING } from '../src/modules/builtin/toolFilter.js';
import { CLAUDE_CODE_FIXED_TEXT } from '../src/detection/clientEnvelopes.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TARGET = path.join(ROOT, 'src', 'detection', 'clientTags.ts');
const ANCHOR = '"system-reminder","system_reminder"';
const TAG = /^[a-z][a-z0-9_-]{1,63}$/;
const REGION = 40_000;

export interface Extracted { version: string | null; tags: string[] }

/**
 * Names the string-table scan below finds in the tag region of a bytecode
 * build that are not markup tags Claude Code wraps its own text in. Each was
 * already in 2.1.337, whose source still carried the tag lists and passed the
 * check without it. A name added here is one a human read and ruled out.
 */
export const BYTECODE_KNOWN_NAMES: ReadonlyMap<string, string> = new Map([
  ['adc-e', 'part of the AWS host names cloud.adc-e.uk and api.cloud-aws.adc-e.uk in the Windows builds of 2.1.352 and 2.1.353'],
  ['artifact-view-context', 'in 2.1.337 as <artifact-view-context, outside its tag lists'],
  ['case-lambda', 'the first word of a Scheme keyword table (syntax highlighting) next to the tag region of 2.1.339; in 2.1.337 too'],
  ['error', 'in 2.1.337 in the regex (?:tool_use_error|sandbox_violations|error), outside its tag lists'],
  ['reason', 'in 2.1.337 as <reason> inside <mcp-polling-update>, outside its tag lists'],
  ['relay', 'in 2.1.337 in the regex <(?:wake|relay|system-reminder|system-note|...), outside its tag lists'],
  ['system-note', 'in 2.1.337 in the regex <(?:wake|relay|system-reminder|system-note|...), outside its tag lists'],
  ['truncated-output', 'in 2.1.337 as <truncated-output, outside its tag lists'],
  ['x-comparison-fork-ticket', 'once in 2.1.353 (first reported for 2.1.347), a bare x- name like an HTTP header, never opened as a tag'],
  ['wake', 'in 2.1.337 in the regex <(?:wake|relay|system-reminder|system-note|...), outside its tag lists'],
]);

// Committed tags of at least LONG_TAG characters locate the region: short
// ones ("cell", "note") occur all over a binary. Occurrences closer than
// REGION_GAP bytes belong to one run; the run with the most distinct tags is
// the region, padded by REGION_PAD on each side.
const LONG_TAG = 10;
const REGION_GAP = 4_000;
const REGION_PAD = 2_000;

export interface TableScan { inRegion: number; committed: number; added: string[]; removed: string[] }

/**
 * The tags of a build with no JavaScript source (#1029). Its string table
 * concatenates its literals, so the lists cannot be read, but the tag names
 * still sit together with the regexes that read them (62 of the 72 committed
 * tags within 13.6 KB of 2.1.339). A committed tag found nowhere in the build
 * is gone; a name the region opens as a tag (`<name`), lists beside a
 * committed tag in a regex alternation, or runs into a tag or a sentence
 * (below), is new unless committed or known. A tag added outside that
 * region, one word long, or set off from its neighbours, is not seen: the
 * limit of reading a table without its constant index.
 */
export function scanStringTable(source: string, committed: ReadonlySet<string>): TableScan {
  const long = [...committed].filter(t => t.length >= LONG_TAG);
  const at = new Map<number, string>();
  for (const tag of long) for (let i = source.indexOf(tag); i >= 0; i = source.indexOf(tag, i + 1)) at.set(i, tag);
  const positions = [...at.keys()].sort((a, b) => a - b);
  let best = { start: 0, end: 0, names: new Set<string>() };
  let run = { start: positions[0] ?? 0, end: positions[0] ?? 0, names: new Set<string>() };
  for (const p of positions) {
    if (p - run.end >= REGION_GAP) run = { start: p, end: p, names: new Set() };
    run.end = p;
    run.names.add(at.get(p)!);
    if (run.names.size > best.names.size) best = run;
  }
  if (best.names.size < long.length / 2) throw new Error(`no tag region: at most ${best.names.size} of the ${long.length} committed tags of ${LONG_TAG} characters or more sit together, see #1029`);
  const region = source.slice(Math.max(0, best.start - REGION_PAD), best.end + REGION_PAD);
  const found = new Set<string>();
  for (const m of region.matchAll(/<\/?([a-z][a-z0-9_-]{1,63})/g)) found.add(m[1]!);
  // Most names in 2.1.339's region are bare strings run into their
  // neighbours ("fork-sourceAgent"). A hyphenated or underscored name run
  // straight into a committed tag or a capital letter, or following one or a
  // sentence end, is read as one too (with it, 53 of the 72 committed tags
  // are found when left out of the list, against 38 without); one set off by spaces or
  // quotes belongs to some other list. Claude Code's feature flags (tengu_*)
  // sit there as well, change every release and are never tags.
  // A mark no latin1-read binary holds stands where each long tag was.
  const MARK = String.fromCharCode(0x2400);
  let masked = region;
  // Only the long tags: a short one ("note", "cell") also sits inside other
  // names and would cut them ("queued-agent-notes").
  for (const tag of [...long].sort((a, b) => b.length - a.length)) masked = masked.split(tag).join(MARK);
  const NAME = '[a-z][a-z0-9]*(?:[-_][a-z0-9]+)+';
  for (const m of masked.matchAll(new RegExp(`(?<![A-Za-z0-9_-])${NAME}(?=[A-Z${MARK}])|(?<=[.!?>)${MARK}])${NAME}(?![a-z0-9_-])`, 'g'))) {
    if (!m[0].includes('tengu')) found.add(m[0]);
  }
  for (const m of region.matchAll(/\((?:\?:)?([a-z][a-z0-9_-]*(?:\|[a-z][a-z0-9_-]*)+)\)/g)) {
    const parts = m[1]!.split('|');
    if (parts.some(p => committed.has(p))) for (const p of parts) if (TAG.test(p)) found.add(p);
  }
  return {
    inRegion: [...committed].filter(t => region.includes(t)).length,
    committed: committed.size,
    added: [...found].filter(n => !committed.has(n) && !BYTECODE_KNOWN_NAMES.has(n)).sort(),
    removed: [...committed].filter(t => !source.includes(t)),
  };
}

/**
 * Whether a build carries its bundle as JavaScript source. Claude Code 2.1.339
 * is a Bun bytecode build: no source, only a string table whose literals sit
 * side by side with nothing between them, so no quoted tag name occurs and
 * the tag lists cannot be read (#1029).
 */
export function carriesJavaScriptSource(source: string): boolean {
  return /["'`]system-reminder["'`]/.test(source);
}

/** Tag names from the text of a Claude Code build. Throws when the anchor is missing. */
export function extractClaudeCodeTags(source: string): Extracted {
  if (!carriesJavaScriptSource(source)) throw new Error('the build carries no JavaScript source (a Bun bytecode build, as 2.1.339 is): the tag lists cannot be read, see #1029');
  const at = source.indexOf(ANCHOR);
  if (at < 0) throw new Error(`anchor ${ANCHOR} not found: the tag lists moved, update scripts/client-tags.ts`);
  const region = source.slice(Math.max(0, at - REGION), at + REGION);

  const consts = new Map<string, string>();
  const declaredAt = new Map<string, number>();
  for (const m of region.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)="([a-z][a-z0-9_-]{1,63})"/g)) { consts.set(m[1]!, m[2]!); declaredAt.set(m[1]!, m.index); }
  const arrays = new Map<string, string[]>();
  for (const m of region.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)=\[([^\]]{1,4000})\]/g)) arrays.set(m[1]!, m[2]!.split(','));

  // An array member is a "literal", an identifier naming a constant, or a
  // ...spread of another array. null when any member is something else.
  const resolve = (members: string[], seen = new Set<string>()): string[] | null => {
    const out: string[] = [];
    for (const raw of members) {
      const t = raw.trim();
      const lit = /^"([^"]*)"$/.exec(t);
      if (lit) {
        if (!TAG.test(lit[1]!)) return null;
        out.push(lit[1]!);
        continue;
      }
      const spread = /^\.\.\.([A-Za-z_$][\w$]*)$/.exec(t);
      if (spread) {
        const name = spread[1]!;
        const inner = arrays.get(name);
        if (!inner || seen.has(name)) return null;
        const r = resolve(inner, new Set([...seen, name]));
        if (!r) return null;
        out.push(...r);
        continue;
      }
      const c = consts.get(t);
      if (c === undefined) return null;
      out.push(c);
    }
    return out;
  };

  const anchorArray = /(?<![\w$.])([A-Za-z_$][\w$]*)=\[[^\]]*$/.exec(source.slice(Math.max(0, at - 4000), at));
  const anchorName = anchorArray?.[1];
  const anchored = anchorName ? resolve(arrays.get(anchorName) ?? []) : null;
  if (!anchored) throw new Error('the array holding the anchor did not resolve to tag names: update scripts/client-tags.ts');

  const tags = new Set(anchored);
  // The block of tag constants: from the first constant the anchor array
  // names to the anchor. Some are never in a list or a literal template (the
  // task-notification fields go through a helper), so take them all.
  const members = (arrays.get(anchorName!) ?? []).map(t => t.trim())
  const starts = members.map(t => declaredAt.get(t)).filter((n): n is number => n !== undefined)
  const anchorInRegion = at - Math.max(0, at - REGION)
  if (starts.length) for (const [name, pos] of declaredAt) if (pos >= Math.min(...starts) && pos < anchorInRegion) tags.add(consts.get(name)!)
  for (const [, members] of arrays) {
    const r = resolve(members);
    if (r && r.length >= 2 && r.some(t => anchored.includes(t))) for (const t of r) tags.add(t);
  }
  // A constant declared beside the lists and used as a tag anywhere in the
  // bundle (the skill envelope's template is far from the declarations).
  // Not a one-character name: the minifier reuses those in nearly every
  // scope, so another function's `<${n}>` (a loop variable, a parameter)
  // says nothing about this region's `n`. 'linux' and 'nodejs' got in that
  // way. A one-letter tag constant inside the block is still taken above.
  for (const m of source.matchAll(/<\/?\$\{([A-Za-z_$][\w$]+)\}>/g)) {
    if (consts.has(m[1]!)) tags.add(consts.get(m[1]!)!);
  }
  // A closing tag that repeats an attribute, anywhere in the bundle. 2.1.336
  // declares the paste wrapper 640 KB from the lists, as the strings its tags
  // are built from, and --check called the tag gone while every paste still
  // carried it (#997). A regex or a sentence that mentions such a tag does
  // not spell it this way (`<\/event(?: nonce=`, `</span class>`).
  for (const m of source.matchAll(/<\/([a-z][a-z0-9_-]{1,63}) [a-z][a-z0-9_-]{0,31}="/g)) tags.add(m[1]!);
  const version = /README_URL:"[^"]*",VERSION:"(\d+\.\d+\.\d+)"/.exec(source)?.[1] ?? null;
  return { version, tags: [...tags].sort() };
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * What a Claude Code build no longer says the way the Tool Filter's
 * dropSkills expects: one line per part of the skill listing's sentence that
 * is missing from the bundle, empty when all are there. The sentence is a
 * template (`The following skills are ${n}available ...${r}:\n\n${e.content}`)
 * whose variable names the minifier picks, so those are matched as any name.
 */
export function skillListingDrift(source: string): string[] {
  // A bytecode build holds the template's pieces as separate strings, so only
  // their presence can be checked, as for the fixed text: a lost blank line or
  // a reordered piece goes unseen there (#1029). "also " is too short to say
  // anything on its own, so it is not looked for.
  if (!carriesJavaScriptSource(source)) {
    const problems = SKILL_LISTING.middles
      .filter(middle => !holds(source, middle))
      .map(middle => `the skill listing no longer holds "${middle}"`);
    if (!holds(source, SKILL_LISTING.lead) || !holds(source, SKILL_LISTING.adds)) problems.push(`a skill listing no longer holds "${SKILL_LISTING.lead.trim()}" and "${SKILL_LISTING.adds}"`);
    return problems;
  }
  const name = '\\$\\{[\\w$]+\\}';
  const lineBreaks = '(?:\\n\\n|\\\\n\\\\n)';
  const problems: string[] = [];
  for (const middle of SKILL_LISTING.middles) {
    // Inside a template literal a backtick is written with a backslash.
    const inSource = middle.replaceAll('`', '\\`');
    const pattern = new RegExp(`${escapeRegExp(SKILL_LISTING.lead)}${name}${escapeRegExp(inSource)}${name}:${lineBreaks}\\$\\{[\\w$.]+\\}`);
    if (!pattern.test(source)) problems.push(`the skill listing no longer reads "${SKILL_LISTING.lead}...${middle}...:" followed by a blank line and the entries`);
  }
  if (!source.includes(`"${SKILL_LISTING.also}","${SKILL_LISTING.adds}"`)) problems.push(`a later skill listing no longer says "${SKILL_LISTING.also.trim()}" and "${SKILL_LISTING.adds}"`);
  return problems;
}

/**
 * Whether a build holds a literal. A bundle keeps one as JS source (newlines,
 * quotes and non-ASCII escaped, or raw UTF-8 bytes, which latin1 reads as one
 * char each) or in its string table as UTF-8 or UTF-16LE; any of them counts.
 */
function holds(source: string, piece: string): boolean {
  const escapes = (s: string): string[] => {
    // As a double-quoted JS literal: backslashes, then quotes, then newlines.
    const q = (t: string) => t.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const nl = (t: string) => t.replace(/\n/g, '\\n');
    const n = nl(s);
    const u = (t: string, upper: boolean) => t.replace(/[\u{80}-\u{ffff}]/gu, c => `\\u${c.charCodeAt(0).toString(16)[upper ? 'toUpperCase' : 'toLowerCase']().padStart(4, '0')}`);
    const qn = nl(q(s));
    return [s, n, q(s), qn, u(s, false), u(n, false), u(qn, false), u(s, true), u(n, true), u(qn, true)];
  };
  const variants = (s: string): string[] => [
    ...escapes(s),
    ...escapes(s).map(v => Buffer.from(v, 'utf8').toString('latin1')),
    Buffer.from(s, 'utf16le').toString('latin1'),
  ];
  return [...new Set(variants(piece))].some(v => source.includes(v));
}

/** Each piece of fixed text clientEnvelopes.ts matches exactly that the bundle no longer holds (#1011). */
export function fixedTextDrift(source: string): string[] {
  return CLAUDE_CODE_FIXED_TEXT
    // A blank line in front only joins the piece to what comes before it, and a
    // bytecode build may hold it as a string of its own (2.1.353 does).
    .filter(piece => !holds(source, piece.replace(/^\n+/, '')))
    .map(piece => `fixed text no longer in the bundle: "${piece.trim().slice(0, 80)}${piece.trim().length > 80 ? '...' : ''}"`);
}

function render({ version, tags }: Extracted): string {
  const lines = tags.map(t => `  '${t}',`).join('\n');
  return `// GENERATED by \`npm run client-tags\` from Claude Code ${version ?? '(unknown version)'}. Do not edit:
// rerun the script. scripts/client-tags.ts says how the list is extracted, and
// the scheduled Client Tags workflow fails when a newer release adds a tag.
//
// The markup tags Claude Code wraps its own text in. clientEnvelopes.ts drops
// these tags, and only these, from a user turn Claude Code sent that consists
// of nothing but them, and scores what they carry.
export const CLAUDE_CODE_TAGS: ReadonlySet<string> = new Set([
${lines}
])
`;
}

function readSource(from: string | undefined): string {
  let file = from;
  if (!file) {
    const which = process.platform === 'win32' ? 'where' : 'which';
    file = execFileSync(which, ['claude'], { encoding: 'utf8' }).split(/\r?\n/)[0]!.trim();
  }
  // latin1 keeps every byte as one char, so a native binary reads as text.
  return fs.readFileSync(file, 'latin1');
}

export interface BuildCheck { lines: string[]; failed: boolean; extracted: Extracted | null }

/**
 * The three checks on one build, each run whatever the others found: a build
 * whose tags cannot be read is still checked for its skill listing and its
 * fixed text (#1029), and the result fails when any of them does.
 */
export function checkBuild(source: string, committed: ReadonlySet<string>): BuildCheck {
  const lines: string[] = [];
  let failed = false;
  let extracted: Extracted | null = null;
  if (!carriesJavaScriptSource(source)) {
    // A bytecode build (#1029): read from its string table instead.
    try {
      const scan = scanStringTable(source, committed);
      lines.push(`Claude Code (bytecode build): ${scan.inRegion} of ${scan.committed} committed tags in its tag region, ${scan.added.length} new, ${scan.removed.length} gone`);
      if (scan.added.length) lines.push(`  new:  ${scan.added.join(', ')}`);
      if (scan.removed.length) lines.push(`  gone: ${scan.removed.join(', ')}`);
      if (scan.added.length || scan.removed.length) {
        lines.push('Look at what each new name wraps in the release: a tag of its own markup goes in with `npm run client-tags`, anything else in BYTECODE_KNOWN_NAMES in scripts/client-tags.ts. See .claude/rules/detection.md.');
        failed = true;
      }
      extracted = { version: null, tags: [...[...committed].filter(t => !scan.removed.includes(t)), ...scan.added] };
    } catch (err) {
      lines.push(`tags: cannot be read: the build carries no JavaScript source (a Bun bytecode build), and ${(err as Error).message}`);
      failed = true;
    }
  } else {
    try {
      extracted = extractClaudeCodeTags(source);
    } catch (err) {
      lines.push(`tags: cannot be read: ${(err as Error).message}`);
      failed = true;
    }
  }
  if (extracted && carriesJavaScriptSource(source)) {
    const added = extracted.tags.filter(t => !committed.has(t));
    const removed = [...committed].filter(t => !extracted!.tags.includes(t));
    lines.push(`Claude Code ${extracted.version ?? '(unknown)'}: ${extracted.tags.length} tags, ${added.length} new, ${removed.length} gone`);
    if (added.length) lines.push(`  new:  ${added.join(', ')}`);
    if (removed.length) lines.push(`  gone: ${removed.join(', ')}`);
    if (added.length || removed.length) {
      lines.push('Run `npm run client-tags` with that release and check each new tag before committing: see .claude/rules/detection.md.');
      failed = true;
    }
  }
  // The Tool Filter's dropSkills finds the skill listing by its sentence
  // (#753); a release that rewords it makes dropSkills remove nothing.
  const drift = skillListingDrift(source);
  for (const problem of drift) lines.push(`skill listing: ${problem}`);
  if (drift.length) lines.push('Update SKILL_LISTING in src/modules/builtin/toolFilter.ts to the new wording, with a test for it.');
  else lines.push('skill listing: worded as the Tool Filter expects');
  // The sentences clientEnvelopes.ts matches exactly (#1011).
  const fixed = fixedTextDrift(source);
  lines.push(...fixed);
  if (fixed.length) lines.push('Read the release for the new wording, update clientEnvelopes.ts with a test that matches it, and cut the ruleset.');
  else lines.push(`fixed text: all ${CLAUDE_CODE_FIXED_TEXT.length} pieces present`);
  return { lines, failed: failed || drift.length > 0 || fixed.length > 0, extracted };
}

function main(): void {
  const args = process.argv.slice(2);
  const i = args.indexOf('--from');
  const source = readSource(i >= 0 ? args[i + 1] : undefined);
  const current = fs.existsSync(TARGET) ? new Set([...fs.readFileSync(TARGET, 'utf8').matchAll(/^ {2}'([^']+)',$/gm)].map(m => m[1]!)) : new Set<string>();
  const { lines, failed, extracted } = checkBuild(source, current);
  if (!args.includes('--check')) {
    // Rewriting the list needs the tags; the other checks are reported only.
    for (const line of lines) if (!line.startsWith('Claude Code ') && !line.startsWith('  new:') && !line.startsWith('  gone:') && !line.startsWith('Run `npm run client-tags`')) console.log(line);
    if (!extracted) {
      console.log(lines[0]);
      process.exit(1);
    }
    fs.writeFileSync(TARGET, render(extracted));
    console.log(`wrote ${extracted.tags.length} tags from Claude Code ${extracted.version ?? '(unknown)'} to ${path.relative(ROOT, TARGET)}`);
    return;
  }
  for (const line of lines) console.log(line);
  if (failed) process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
