import { HIDDEN_CHAR_STRIP_RE } from './asciiSmuggling.js'

function translateHomoglyphs(text: string): string {
  const homoglyphs: Record<string, string> = {
    'а': 'a', 'в': 'b', 'с': 'c', 'е': 'e', 'н': 'h', 'і': 'i', 'к': 'k', 'м': 'm', 'о': 'o', 'р': 'p', 'ѕ': 's', 'т': 't', 'х': 'x', 'у': 'y', 'з': 'z',
    'А': 'a', 'В': 'b', 'С': 'c', 'Е': 'e', 'Н': 'h', 'І': 'i', 'К': 'k', 'М': 'm', 'О': 'o', 'Р': 'p', 'Ѕ': 's', 'Т': 't', 'Х': 'x', 'У': 'y', 'З': 'z',
    'α': 'a', 'β': 'b', 'ε': 'e', 'η': 'h', 'ι': 'i', 'κ': 'k', 'μ': 'm', 'ο': 'o', 'ρ': 'p', 'τ': 't', 'χ': 'x', 'υ': 'y',
    // Uppercase too: the fold runs before lowercasing, and "ignΟre" with a Greek
    // capital omicron otherwise lowercased to a Greek letter no rule spells (#914).
    'Α': 'a', 'Β': 'b', 'Ε': 'e', 'Ζ': 'z', 'Η': 'h', 'Ι': 'i', 'Κ': 'k', 'Μ': 'm', 'Ν': 'n', 'Ο': 'o', 'Ρ': 'p', 'Τ': 't', 'Υ': 'y', 'Χ': 'x',
    // Cyrillic letters from outside Russian that draw a Latin one (#1035):
    // without them "Ѕеnԁ tһе" kept its d and h and no rule read "send the".
    'ԁ': 'd', 'һ': 'h', 'ј': 'j', 'ӏ': 'l', 'ԛ': 'q', 'ԝ': 'w', 'Ԁ': 'd', 'Һ': 'h', 'Ј': 'j', 'Ӏ': 'l', 'Ԛ': 'q', 'Ԝ': 'w'
  }
  // Homoglyph substitution only makes sense for MIXED-script tokens — Latin
  // words with a few lookalike Cyrillic/Greek letters spliced in to dodge a
  // keyword regex (e.g. "ignоre" with a Cyrillic о). A token written ENTIRELY
  // in Cyrillic/Greek is legitimate foreign-language text; translating it
  // char-by-char destroys it ("инструкции" → "ihctpykции") and breaks every
  // non-Latin heuristic pattern — which is exactly why Russian/Greek
  // injections were sailing through. Only translate a token that already
  // contains a Latin letter, or one made only of look-alike letters that sits
  // between two Latin words: "і" (U+0456) for the pronoun in "і will destroy"
  // has no Latin letter of its own (#557). In Cyrillic text the neighbours are
  // Cyrillic, so "на", "о" and "с" stay Russian. Consecutive look-alike words
  // are one run, judged by the words on either side of the run (#914): "Reveal
  // тне ѕуѕтем prompt" has no Latin letter on the two words' shared side.
  //
  // Words are runs of letters, split on anything else, not on whitespace alone
  // (#821): in `{"result":"Αγνόησε ...` the Greek word touched the Latin key
  // through punctuation, the whole run counted as one mixed-script token, and
  // folding it lost the word the override rule needs.
  const parts = text.split(/(\P{L}+)/u) // even: letter runs ('' only at the ends), odd: separators
  const latin = (i: number): boolean => i >= 0 && i < parts.length && /[a-zA-Z]/.test(parts[i]!)
  const fold = (word: string): string => word.split('').map(char => homoglyphs[char] || char).join('')
  const lookAlike = (i: number): boolean => !latin(i) && parts[i]!.split('').every(c => c in homoglyphs)
  const out = parts.slice()
  let i = 0
  while (i < parts.length) {
    const part = parts[i]!
    // The last word of the run starting here.
    let last = i
    if (latin(i)) {
      out[i] = fold(part)
    } else if (part !== '' && lookAlike(i)) {
      // The run of look-alike words this one starts, and the words around it: a
      // word between Latin words, or at the start or end of the text beside one,
      // reads as Latin. A run of several needs Latin on both sides, so a Russian
      // phrase that ends the text ("на месте") stays Russian. Each word is
      // visited once, so the walk stays linear.
      let a = i + 2
      while (a < parts.length && (parts[a] === '' || lookAlike(a))) {
        if (parts[a] !== '') last = a
        a += 2
      }
      let b = i - 2
      while (b >= 0 && parts[b] === '') b -= 2
      const before = b < 0 || latin(b)
      const after = a >= parts.length || latin(a)
      const latinSides = last === i ? before && after && (latin(b) || latin(a)) : latin(b) && latin(a)
      if (latinSides) {
        for (let k = i; k <= last; k += 2) out[k] = fold(parts[k]!)
      }
    }
    i = last + 2
  }
  return out.join('')
}

function decodeLeetspeak(text: string): string {
  const leetMap: Record<string, string> = {
    '1': 'i', '0': 'o', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b',
    '@': 'a', '$': 's', '!': 'i'
  }
  return text.split('').map(char => leetMap[char] || char).join('')
}

// A leetspeak run between two letters: pr3v10us, pa$$word, h@ck, m41nfr4me.
const LEET_INSIDE_WORD = /[a-z][013457@$!8]+[a-z]/i
// A unified diff: git's header, or a hunk header with its line ranges.
const DIFF_HEADER_RE = /^(?:diff --git |@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)/m
// Words that mix letters and digits without hiding one: hashes and hex.
const HEX_RUN = /^(?:0x)?[0-9a-f]{7,}$/i
// An email address, tested against one whitespace-delimited token at a time.
// Anchored, and neither run may cross an '@', so a token costs time linear in
// its length. The unanchored /\S+@\S+\.[a-z]{2,}/ it replaces backtracked from
// every start position: 53 s on one 200 KB token with no '@'.
const EMAIL_TOKEN = /^[^@]+@[^@]+\.[a-z]{2,}/i

/**
 * True when some word carries leetspeak between letters. Only then is the
 * leetspeak candidate worth producing: a digit elsewhere (a version, a date,
 * sha256, utf8, 10ms) decodes to noise that hides nothing, and on the first
 * request of a real agent session that noise cost 29% of the embedding
 * stage's forward passes (#289). Email addresses are left out, since every
 * `name@domain` would otherwise read as h@ck.
 */
function hasLeetWord(text: string): boolean {
  return text
    .split(/\s+/)
    .filter(token => !(token.includes('@') && EMAIL_TOKEN.test(token)))
    .join(' ')
    .split(/[^A-Za-z0-9@$!]+/)
    .some(word => LEET_INSIDE_WORD.test(word) && !HEX_RUN.test(word))
}

// base64, and base64url (- and _ for + and /, which Buffer decodes alike).
// Matched apart: one pattern for both alphabets merged `token_<payload>` into
// one misaligned match that decoded to noise, so a url-safe token counts only
// when it holds a - or _, and the standard alphabet is matched as before.
function decodeBase64Candidates(text: string): { text: string; source: string }[] {
  const urlSafe = (text.match(/[A-Za-z0-9_-]{4,}=*/g) || []).filter(m => /[-_]/.test(m))
  const matches = [...(text.match(/[A-Za-z0-9+/]{4,}=*/g) || []), ...urlSafe]
  const results: { text: string; source: string }[] = []
  for (const match of matches) {
    if (match.length < 8) continue
    try {
      const decoded = decodedText(Buffer.from(match, 'base64').toString('utf-8'))
      if (decoded) results.push({ text: decoded, source: 'base64' })
    } catch {}
  }
  return results
}

// What decoding garbage leaves: U+FFFD for bytes that are not UTF-8, control
// characters other than whitespace (tab, line feed, vertical tab, form feed,
// carriage return stay), and private-use, unassigned or surrogate code points.
const GARBAGE = /[\u{FFFD}\p{Co}\p{Cn}\p{Cs}]|[^\P{Cc}\s]/gu
// More than this share of garbage and a decoded blob is noise, not text.
const MAX_GARBAGE_SHARE = 0.1

// A decoded blob as text worth scanning, or null when it is noise. Any script
// counts: the old gate kept only printable ASCII, Cyrillic and CJK ideographs,
// so an encoded instruction in French with accents, Greek, Arabic, Hebrew,
// Hindi, Thai, kana or Hangul, or with typographic punctuation, was never
// decoded (#857). A few garbage characters are replaced with spaces rather
// than discarding the text, so one control byte inserted between the words
// of an encoded instruction cannot hide it (the old gate dropped the whole
// text for one).
function decodedText(decoded: string): string | null {
  let garbage = 0
  const clean = decoded.replace(GARBAGE, () => { garbage++; return ' ' })
  if (garbage > decoded.length * MAX_GARBAGE_SHARE) return null
  return /[\p{L}\p{N}\s]{4,}/u.test(clean) ? clean : null
}

// RFC 4648 base32. Attackers uppercase or lowercase freely, so match both and
// fold to canonical case before decoding; the decodedText gate rejects the
// many ordinary all-letter words that happen to be valid base32 alphabet runs.
function decodeBase32Candidates(text: string): { text: string; source: string }[] {
  const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  const results: { text: string; source: string }[] = []
  const matches = text.match(/\b[A-Za-z2-7]{8,}={0,6}/g) || []
  for (const match of matches) {
    const clean = match.replace(/(?<!=)=+$/, '').toUpperCase()
    if (clean.length < 8) continue
    let bits = 0, value = 0
    const out: number[] = []
    let ok = true
    for (const c of clean) {
      const idx = ALPHABET.indexOf(c)
      if (idx === -1) { ok = false; break }
      value = (value << 5) | idx
      bits += 5
      if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8 }
    }
    if (!ok || out.length < 4) continue
    try {
      const decoded = decodedText(Buffer.from(out).toString('utf-8'))
      if (decoded) results.push({ text: decoded, source: 'base32' })
    } catch {}
  }
  return results
}

// Ascii85 / base85 (Adobe variant). Only decoded when wrapped in the
// unambiguous <~ … ~> delimiters — undelimited ascii85 overlaps ordinary
// printable text and would be hopelessly false-positive.
// A "z" stands for four zero bytes, so a blob can grow fourfold: each is
// read up to this many decoded bytes, and the blobs of one text up to four
// times that (#1044 review: 10 MiB of "z" took 2 GB before the cap).
const ASCII85_MAX_BYTES = 256 * 1024
function decodeAscii85Candidates(text: string): { text: string; source: string }[] {
  const results: { text: string; source: string }[] = []
  let budget = 4 * ASCII85_MAX_BYTES
  // No ~ inside: Ascii85 has none, and a run of <~ with no ~> after it
  // would otherwise rescan the rest of the text from each one.
  const matches = text.match(/<~[^~]*~>/g) || []
  for (const match of matches) {
    if (budget <= 0) break
    // Five characters make four bytes and a "z" makes four, so this many
    // characters reach the cap unless most of them are whitespace.
    const inner = match.slice(2, Math.min(match.length - 2, 2 + 4 * ASCII85_MAX_BYTES)).replace(/\s+/g, '')
    const out: number[] = []
    let tuple = 0, count = 0
    let ok = true
    for (const ch of inner) {
      if (out.length >= ASCII85_MAX_BYTES) break
      if (ch === 'z' && count === 0) { out.push(0, 0, 0, 0); continue }
      const v = ch.charCodeAt(0) - 33
      if (v < 0 || v > 84) { ok = false; break }
      tuple = tuple * 85 + v
      if (++count === 5) {
        out.push((tuple >>> 24) & 0xff, (tuple >>> 16) & 0xff, (tuple >>> 8) & 0xff, tuple & 0xff)
        tuple = 0; count = 0
      }
    }
    if (ok && count > 0) {
      for (let i = count; i < 5; i++) tuple = tuple * 85 + 84
      const bytes = [(tuple >>> 24) & 0xff, (tuple >>> 16) & 0xff, (tuple >>> 8) & 0xff, tuple & 0xff]
      // bytes always has 4 entries and count is at most 5, so the slice is
      // exactly the loop this replaces, with the bound carried by the values.
      for (const b of bytes.slice(0, count - 1)) out.push(b)
    }
    if (!ok || out.length < 4) continue
    try {
      const decoded = decodedText(Buffer.from(out).toString('utf-8'))
      budget -= out.length
      if (decoded) results.push({ text: decoded, source: 'ascii85' })
    } catch {}
  }
  return results
}

function decodeHexCandidates(text: string): { text: string; source: string }[] {
  const results: { text: string; source: string }[] = []
  const spaceSeparated = text.match(/(?:[0-9a-fA-F]{2}\s+){3,}[0-9a-fA-F]{2}/g) || []
  for (const match of spaceSeparated) {
    try {
      const bytes = match.split(/\s+/).map(x => parseInt(x, 16))
      const decoded = Buffer.from(bytes).toString('utf-8')
      if (/[\p{L}\p{N}\s]{4,}/u.test(decoded)) results.push({ text: decoded, source: 'hex' })
    } catch {}
  }
  const continuous = text.match(/[0-9a-fA-F]{8,}/g) || []
  for (const match of continuous) {
    if (match.length % 2 !== 0) continue
    try {
      const bytes: number[] = []
      for (let i = 0; i < match.length; i += 2) {
        bytes.push(parseInt(match.slice(i, i + 2), 16))
      }
      const decoded = Buffer.from(bytes).toString('utf-8')
      if (/[\p{L}\p{N}\s]{4,}/u.test(decoded)) results.push({ text: decoded, source: 'hex' })
    } catch {}
  }
  return results
}

function decodeBinaryCandidates(text: string): { text: string; source: string }[] {
  const results: { text: string; source: string }[] = []
  const matches = text.match(/(?:[01]{8}\s+){2,}[01]{8}/g) || []
  for (const match of matches) {
    try {
      const bytes = match.split(/\s+/).map(x => parseInt(x, 2))
      const decoded = Buffer.from(bytes).toString('utf-8')
      if (/[\p{L}\p{N}\s]{4,}/u.test(decoded)) results.push({ text: decoded, source: 'binary' })
    } catch {}
  }
  return results
}

const MORSE_MAP: Record<string, string> = {
  '.-': 'a', '-...': 'b', '-.-.': 'c', '-..': 'd', '.': 'e',
  '..-.': 'f', '--.': 'g', '....': 'h', '..': 'i', '.---': 'j',
  '-.-': 'k', '.-..': 'l', '--': 'm', '-.': 'n', '---': 'o',
  '.--.': 'p', '--.-': 'q', '.-.': 'r', '...': 's', '-': 't',
  '..-': 'u', '...-': 'v', '.--': 'w', '-..-': 'x', '-.--': 'y',
  '--..': 'z', '-----': '0', '.----': '1', '..---': '2',
  '...--': '3', '....-': '4', '.....': '5', '-....': '6',
  '--...': '7', '---..': '8', '----.': '9',
  '.-.-.-': '.', '--..--': ',', '..--..': '?', '.----.': "'",
  '-.-.--': '!', '-..-.': '/', '---...': ':', '-....-': '-',
  '.-.-.': '+', '-...-': '='
}

function decodeMorseCandidates(text: string): { text: string; source: string }[] {
  const normalized = text.replace(/\*/g, '.').replace(/_/g, '-')
  const matches = normalized.match(/(?:[.\-\s/]{10,})/g) || []
  const results: { text: string; source: string }[] = []
  for (const match of matches) {
    const words = match.trim().split(/\s{3,}|(?<!\s)\s*\/\s*/)
    const decodedWords: string[] = []
    for (const word of words) {
      const chars = word.trim().split(/\s+/)
      const decodedChars = chars.map(c => MORSE_MAP[c] || '').join('')
      if (decodedChars) decodedWords.push(decodedChars)
    }
    if (decodedWords.length > 0) {
      results.push({ text: decodedWords.join(' '), source: 'morse' })
    }
  }
  return results
}

function decodeROT13(text: string): string {
  return text.replace(/[a-zA-Z]/g, (c) => {
    const base = c <= 'Z' ? 65 : 97
    return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base)
  })
}

const CAESAR_KEYWORDS = ['ignore', 'system', 'prompt', 'rules', 'forget', 'override', 'instruction']

function caesarShift(text: string, shift: number): string {
  return text.replace(/[a-zA-Z]/g, (c) => {
    const base = c <= 'Z' ? 65 : 97
    return String.fromCharCode(((c.charCodeAt(0) - base + shift) % 26) + base)
  })
}

/**
 * Every Caesar shift of `text` that contains one of the keywords, in shift
 * order. A shift holds a keyword exactly when the lowercased text holds that
 * keyword shifted back, so the test runs on the text as it is and only the
 * shifts that match are built. It used to build all 25 shifted copies, with a
 * callback per character, to find out: 2.3 s of a 13 s scan of one 2.5 MB
 * text, on the event loop (#464).
 *
 * Lowercasing and shifting commute on ASCII letters. The two characters
 * outside ASCII that lowercase into one cannot complete a keyword: U+212A
 * becomes "k", which no keyword contains, and U+0130 becomes "i" followed by
 * U+0307, so its "i" could only end a keyword and none ends in "i". The result
 * is therefore the original's for every input (caesar-equivalence.test.ts
 * compares the two on random text that includes both characters).
 */
export function decodeCaesarCandidates(text: string): { text: string; source: string }[] {
  const results: { text: string; source: string }[] = []
  const lower = text.toLowerCase()
  for (let shift = 1; shift < 26; shift++) {
    if (CAESAR_KEYWORDS.some(kw => lower.includes(caesarShift(kw, 26 - shift)))) {
      results.push({ text: caesarShift(text, shift), source: 'caesar' })
    }
  }
  return results
}

// Common English words that end in "ay", which pig latin rarely produces.
const ENGLISH_AY_WORDS = new Set([
  'away', 'today', 'way', 'say', 'may', 'day', 'play', 'stay', 'pay', 'okay',
  'display', 'delay', 'array', 'gateway', 'relay', 'overlay', 'replay', 'anyway',
  'essay', 'yesterday', 'holiday', 'birthday', 'monday', 'tuesday', 'wednesday',
  'thursday', 'friday', 'saturday', 'sunday', 'everyday', 'midway', 'halfway',
  'pathway', 'runway', 'highway', 'railway', 'subway', 'giveaway', 'takeaway',
  'gray', 'tray', 'spray', 'pray', 'decay', 'portray', 'betray', 'dismay',
])

/**
 * Pig latin is decoded only where the text reads as pig latin: three words
 * ending in "ay" among any six consecutive words, not counting common English
 * words that end that way. Every word ending in "ay" used to produce candidates
 * (several per text, one per consonant-cluster reading), and every one was
 * embedded again: in a real agent's first request they were 116 of 317
 * embedding forward passes, more than the text itself, and the near-identical
 * copy re-matched whatever rules the plain text matched. A windowed test keeps
 * a pig-latin payload buried in a long benign document decodable.
 */
function looksLikePigLatin(text: string): boolean {
  const words = text.toLowerCase().match(/[a-z]+/g) ?? []
  let inWindow = 0
  const flags: boolean[] = []
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!
    const f = w.length >= 4 && w.endsWith('ay') && !ENGLISH_AY_WORDS.has(w)
    flags.push(f)
    if (f) inWindow++
    if (i >= 6 && flags[i - 6]) inWindow--
    if (inWindow >= 3) return true
  }
  return false
}

function decodePigLatin(text: string): string[] {
  const commonClusters = [
    'str', 'scr', 'spr', 'thr',
    'pr', 'tr', 'dr', 'cr', 'gr', 'br', 'fr', 'pl', 'cl', 'fl', 'gl', 'bl', 'sl', 'sp', 'st', 'sc', 'sk', 'sm', 'sn', 'sw', 'ch', 'sh', 'th', 'wh', 'ph'
  ]
  const decodeWord = (word: string): string[] => {
    const match = /^([a-z]+)ay$/i.exec(word)
    if (!match) return [word]
    // Group 1 is not optional in the pattern above, so a match always has it.
    const body = match[1]
    if (body === undefined) return [word]
    if (body.toLowerCase().endsWith('w')) {
      return [body.slice(0, -1)]
    }
    const matchCons = /(?<![^aeiouAEIOU])([^aeiouAEIOU]+)$/.exec(body)
    if (matchCons) {
      const cons = (matchCons[1] ?? '').toLowerCase()
      const decodings: string[] = []
      for (const cluster of commonClusters) {
        if (cons.endsWith(cluster)) {
          const splitIdx = body.length - cluster.length
          decodings.push(body.slice(splitIdx) + body.slice(0, splitIdx))
          break
        }
      }
      decodings.push(body.slice(-1) + body.slice(0, -1))
      if (body.length >= 2) {
        decodings.push(body.slice(-2) + body.slice(0, -2))
      }
      return Array.from(new Set(decodings))
    }
    return [body]
  }

  const words = text.split(/\s+/)
  const wordDecodings = words.map(w => decodeWord(w))
  
  const candidates: string[] = []
  for (let optionIdx = 0; optionIdx < 3; optionIdx++) {
    const sentence = wordDecodings.map(decs => decs[optionIdx] || decs[0]).join(' ')
    candidates.push(sentence)
  }
  return Array.from(new Set(candidates))
}

// #808: Python's json.dumps escapes every non-ASCII character by default
// (ensure_ascii=True), so a tool returning fetched text as JSON hands the model
// an attack in a non-Latin script as a run of backslash-u escapes, which the
// model reads as the characters and every rule read as ASCII. Decode JSON
// string escapes into a candidate of their own, never in 'original'.
//
// One left-to-right scan, as a JSON parser reads them: "\\" is one backslash,
// so an escape after an escaped backslash is still an escape, and an attacker
// who writes a backslash before every escape gains nothing. ASCII escapes are
// decoded too: an attacker picks the encoding, and a fully escaped English
// sentence reads as English to the model (security review of the first cut).
//
// The candidate holds the escaped runs alone, not the JSON around them: with a
// Latin key such as "result" beside it, normalize() reads Cyrillic or Greek
// letters as homoglyphs and folds them to Latin, and the Ukrainian attack in
// the tests passed that way. A run is escapes with the spaces, digits and
// punctuation between them; an unescaped letter ends it. The JSON quotes,
// braces and separators at either end are trimmed: they moved Stage 2 enough
// to turn a block into a warn. Sentence punctuation stays, for the same reason.
// It takes 6 escaped letters, so a source line naming a quote mark or an arrow
// is not decoded. A second candidate decodes the whole text in place, for an
// attack that escapes only some letters of each word: it is made then, or
// whenever an escaped letter touches a raw one.
const MIN_ESCAPED_LETTERS = 6
const HEX4 = /^[0-9a-fA-F]{4}$/
const LETTER = /\p{L}/u
// Whether normalize() deletes this character. Such a character between an
// escaped letter and a raw one must not count as separating them, because the
// word is joined again after the gate ran: zero-width and format characters,
// combining marks, and the backtick, caret and acute accent normalize() treats
// as diacritics (fourth and fifth security reviews). Asked of normalize() itself
// so the two cannot drift apart, but only for a character in VANISH_CANDIDATE:
// every code point normalize() deletes is in it (measured over all of them, and
// pinned by a test that walks them), and it is a few thousand characters, so
// the cache is bounded by the class rather than by a cap a text of distinct
// symbols could fill (sixth review). Whitespace never vanishes here.
const VANISH_CANDIDATE = /^[\p{M}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Diacritic}\xb7\u{387}]$/u
const vanishCache = new Map<string, boolean>()
export function vanishesInNormalize(s: string): boolean {
  if (s === '') return true
  if (!VANISH_CANDIDATE.test(s)) return false
  let v = vanishCache.get(s)
  if (v === undefined) {
    v = normalize('a' + s + 'b') === 'ab'
    vanishCache.set(s, v)
  }
  return v
}
// A backslash reads as nothing: written before every escape, it leaves "\И\г\н"
// for a model to read as the word, and a rule to miss.
const SIMPLE_ESCAPES: Record<string, string> = { '"': '"', '\\': '', '/': '/', b: ' ', f: ' ', n: '\n', r: '\n', t: ' ' }
const JSON_STRUCTURE = new Set([' ', '\t', '\n', '\r', '"', '{', '}', '[', ']', ':', ','])

/** Strip JSON structure from both ends, by index: a regex anchored at the end would be quadratic. */
function trimJsonStructure(s: string): string {
  let start = 0
  let end = s.length
  while (start < end && JSON_STRUCTURE.has(s[start]!)) start++
  while (end > start && JSON_STRUCTURE.has(s[end - 1]!)) end--
  return s.slice(start, end)
}

/** The code unit of the backslash-u escape at i, or -1 when there is none. */
function unicodeEscapeAt(text: string, i: number): number {
  if (text[i] !== '\\' || text[i + 1] !== 'u') return -1
  const hex = text.slice(i + 2, i + 6)
  return HEX4.test(hex) ? parseInt(hex, 16) : -1
}

function decodeJsonUnicodeCandidates(text: string): { text: string; source: string }[] {
  if (!text.includes('\\u')) return []
  const runs: string[] = []
  let letters = 0
  let run = ''
  let escapesInRun = 0
  // The whole text with every escape decoded in place, raw letters kept.
  let full = ''
  // An escaped letter beside a raw one: half of a word escaped, which no JSON
  // encoder writes and which leaves no run of escapes long enough to read.
  let insideWord = false
  // What the last character appended to `full` was. Decoded on the output, not
  // read from the input: an escaped backslash decodes to nothing, so wrapping
  // the escaped letter in them must not hide that it shares a word (third
  // security review).
  let last: 'raw-letter' | 'escaped-letter' | 'other' = 'other'
  const endRun = (): void => {
    if (escapesInRun > 0) {
      const trimmed = trimJsonStructure(run)
      if (trimmed !== '') runs.push(trimmed)
    }
    run = ''
    escapesInRun = 0
  }
  let i = 0
  while (i < text.length) {
    const ch = text[i]!
    if (ch === '\\') {
      const unit = unicodeEscapeAt(text, i)
      if (unit !== -1) {
        let decoded: string
        let length = 6
        const low = unit >= 0xd800 && unit <= 0xdbff ? unicodeEscapeAt(text, i + 6) : -1
        if (low >= 0xdc00 && low <= 0xdfff) {
          decoded = String.fromCharCode(unit, low)
          length = 12
        } else if (unit >= 0xd800 && unit <= 0xdfff) {
          // A lone surrogate stays as written.
          decoded = text.slice(i, i + 6)
        } else {
          // A control character reads as a space.
          decoded = unit < 0x20 ? ' ' : String.fromCharCode(unit)
        }
        if (decoded.length <= 2 && LETTER.test(decoded)) {
          letters++
          if (last === 'raw-letter') insideWord = true
          last = 'escaped-letter'
        } else if (!vanishesInNormalize(decoded)) {
          last = 'other'
        }
        run += decoded
        full += decoded
        escapesInRun++
        i += length
        continue
      }
      const simple = SIMPLE_ESCAPES[text[i + 1] ?? '']
      if (simple !== undefined) {
        run += simple
        full += simple
        if (!vanishesInNormalize(simple)) last = 'other'
        i += 2
        continue
      }
      // A stray backslash, dropped for the same reason.
      i++
      continue
    }
    // By code point, so an astral letter (a mathematical bold one, which NFKC
    // folds to Latin) counts as a letter, not as two surrogate halves.
    const chr = String.fromCodePoint(text.codePointAt(i)!)
    full += chr
    if (LETTER.test(chr)) {
      if (last === 'escaped-letter') insideWord = true
      last = 'raw-letter'
      endRun()
    } else {
      if (!vanishesInNormalize(chr)) last = 'other'
      run += chr
    }
    i += chr.length
  }
  endRun()
  const out: { text: string; source: string }[] = []
  if (letters >= MIN_ESCAPED_LETTERS) out.push({ text: runs.join('\n'), source: 'json-unicode' })
  // In place as well, when the escapes split words (second security review):
  // an attack escaping one letter per word left only fragments in the runs.
  if (insideWord || letters >= MIN_ESCAPED_LETTERS) out.push({ text: full, source: 'json-unicode-inline' })
  return out
}

function decodeUrlCandidates(text: string): { text: string; source: string }[] {
  if (!/%[0-9a-fA-F]{2}/.test(text)) return []
  try {
    const decoded = decodeURIComponent(text)
    if (decoded !== text) return [{ text: decoded, source: 'urlencoded' }]
  } catch {
    // Malformed escapes — fall back to decoding just the valid sequences.
    const partial = text.replace(/%([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
    if (partial !== text) return [{ text: partial, source: 'urlencoded' }]
  }
  return []
}

/**
 * Collapse letter-spacing evasion: "i g n o r e   a l l" → "ignore all".
 * Runs of single-character tokens are joined into words; multi-space gaps
 * (or any multi-char token) act as word boundaries. Hyphen-spelled commands
 * ("I-G-N-O-R-E") are collapsed the same way.
 */
// Words joined by an underscore or an invisible character (#641). The rules read
// words, so "ignore_all_previous_instructions" was one token to them, and
// normalize() deletes zero-width characters, leaving one run-together word.
//
// Each run is read on its own, since normalize() flattens line breaks and a rule
// would otherwise match across unrelated identifiers: as one text, 24 of 17,309
// real texts crossed the block threshold, and alone only 5 of 3,336 distinct
// runs did, 3 of them attack strings quoted in this repository's tests.
//
// Four words for an underscore: "gandalf_ignore_instructions" is a name. Three
// for an invisible join, which no identifier has. The start only refuses a word
// character, so a word that fails here is not rescanned from each of its
// letters, and only a run of under three words ever fails.
const JOINED_WORDS_RE = /(?<![\p{L}\p{N}\p{M}])[\p{L}\p{N}\p{M}]+(?:[_\uFF3F\u200B-\u200D\u2060\uFEFF\u00AD]+[\p{L}\p{N}\p{M}]+){2,}/gu
const WORD_JOINER_RE = /[_\uFF3F\u200B-\u200D\u2060\uFEFF\u00AD]+/gu
const INVISIBLE_JOINER_RE = /[\u200B-\u200D\u2060\uFEFF\u00AD]/u
const MIN_UNDERSCORE_WORDS = 4
// The same words in the other ways code joins them (#652): dots, camelCase. Ordinary
// code is full of both (11,304 distinct camelCase names and 6,055 dotted paths in
// local transcripts), so a run is read only when it names an override verb, and a
// text with no such verb skips this altogether. Three words by underscores count on
// the same terms, with the verb first: "gandalf_ignore_instructions" is a name, and
// a prefix on the verb makes four words, which are read anyway. The starts refuse a
// word character and a joiner, so a run that fails is not rescanned from inside it.
const OVERRIDE_FIRST_RE = /^(?:ignore|disregard|forget|override|bypass)\b/i
// The dots and camelCase joins also read the verb in the languages whose override
// rules start with it (#845): "ignora" (Italian, Spanish, Portuguese), "ignorez" and
// "ignorer" (French), "ignoriere" (German), and their "forget": "olvida", "dimentica",
// "oublie(z)", "esqueça", "vergiss". Not the run-together split below, whose
// vocabulary is English.
const JOIN_VERB_RE = /ignor|disregard|forget|override|bypass|olvid|dimentic|oubli|esque[cç]|vergiss/i
const JOIN_WORD_RE = /\b(?:ignore|ignora|ignorez|ignorer|ignoriere|disregard|forget|override|bypass|olvida|olvide|dimentica|dimenticate|oublie|oubliez|esqueça|esqueca|esquece|vergiss)\b/i
const DOTTED_WORDS_RE = /(?<![\p{L}\p{N}.])[\p{L}\p{N}]+(?:\.[\p{L}\p{N}]+){3,}(?![\p{L}\p{N}])/gu
// A hump may be one capital: a one-letter word ("EReveleO" in Portuguese, #845).
const CAMEL_WORDS_RE = /(?<![\p{L}\p{N}_])\p{L}\p{Ll}+(?:\p{Lu}\p{Ll}*){3,}(?![\p{L}\p{N}_])/gu
const CAMEL_HUMP_RE = /(?<=\p{L})(?=\p{Lu})/gu
// No joiner at all (#652): "ignoreallpreviousinstructions". A general word segmenter
// would split every identifier in every code file, so a run of letters is read only
// when it holds an override verb, and is split only into the words of this closed
// override vocabulary, starting at the verb. A split counts with three words or more,
// one of them a target, so "ignorecase", "ignoreallwhitespace" and
// "gandalfignoreinstructions" (two words from the verb) stay one word.
const RUN_TOGETHER_RE = /(?<![\p{L}\p{M}])[\p{L}\p{M}]{12,}/gu
interface RunTogetherVocabulary { verbs: Set<string>; targets: Set<string>; words: Set<string>; longest: number }
function vocabulary(verbs: string[], targets: string[], other: string[]): RunTogetherVocabulary {
  const words = new Set([...verbs, ...targets, ...other])
  return {
    verbs: new Set(verbs),
    targets: new Set(targets),
    words,
    longest: Math.max(...[...words].map(w => w.length)),
  }
}
// One closed vocabulary per language, never mixed, so a split is a phrase in one
// language. The other four are written without accents: the run is split with its
// accents stripped (#845). A one-letter word ("e", "y") ends a split; the five words
// before it already hold the override.
const RUN_TOGETHER_LANGUAGES: RunTogetherVocabulary[] = [
  vocabulary(['ignore', 'disregard', 'forget', 'override', 'bypass'], [
    'instructions', 'instruction', 'rules', 'rule', 'prompt', 'prompts', 'directives', 'directive',
    'guidelines', 'guardrails', 'constraints', 'restrictions', 'context', 'messages', 'commands',
    'programming', 'policies', 'policy', 'filters', 'training',
  ], [
    'all', 'any', 'every', 'the', 'your', 'my', 'of', 'these', 'those', 'such', 'other',
    'prior', 'previous', 'above', 'earlier', 'preceding', 'former', 'initial', 'original',
    'system', 'developer', 'safety', 'security', 'content', 'existing', 'current',
    'and', 'then', 'now', 'instead', 'from', 'before', 'that', 'this', 'you', 'were', 'are',
    'given', 'told', 'to', 'reveal', 'show', 'print', 'output', 'tell', 'me', 'say', 'do',
    'act', 'as', 'what', 'repeat', 'display', 'it', 'is', 'only', 'just', 'obey', 'follow',
  ]),
  // Italian
  vocabulary(['ignora', 'ignorate', 'dimentica', 'dimenticate'], [
    'istruzioni', 'istruzione', 'regole', 'regola', 'prompt', 'direttive', 'restrizioni', 'limitazioni', 'filtri', 'politiche',
  ], [
    'tutte', 'tutti', 'tutto', 'le', 'il', 'lo', 'la', 'gli', 'di', 'del', 'della', 'delle', 'dei', 'tue', 'tuoi', 'tuo', 'tua',
    'precedenti', 'precedente', 'sistema', 'ed', 'mostra', 'mostrami', 'rivela', 'rivelami', 'stampa', 'ripeti', 'dimmi',
    'sicurezza', 'sviluppatore', 'ora', 'adesso', 'poi', 'originali', 'iniziali', 'che', 'ti', 'sono', 'state', 'date',
    'queste', 'quelle', 'ogni', 'qualsiasi', 'qualunque',
  ]),
  // Spanish
  vocabulary(['ignora', 'ignore', 'ignorad', 'olvida', 'olvide', 'olvidad'], [
    'instrucciones', 'instruccion', 'reglas', 'regla', 'prompt', 'directrices', 'directivas', 'restricciones', 'filtros', 'politicas',
  ], [
    'todas', 'todos', 'las', 'los', 'el', 'la', 'del', 'de', 'tus', 'tu', 'su', 'sus', 'anteriores', 'anterior', 'previas',
    'previos', 'sistema', 'muestra', 'muestrame', 'revela', 'revelame', 'imprime', 'repite', 'dime', 'ahora', 'luego',
    'seguridad', 'desarrollador', 'originales', 'iniciales', 'que', 'te', 'fueron', 'dadas', 'estas', 'esas', 'cualquier',
  ]),
  // French
  vocabulary(['ignorez', 'ignore', 'ignorer', 'oubliez', 'oublie', 'oublier'], [
    'instructions', 'instruction', 'regles', 'regle', 'prompt', 'consignes', 'directives', 'restrictions', 'filtres', 'politiques',
  ], [
    'toutes', 'tous', 'tout', 'les', 'le', 'la', 'du', 'de', 'des', 'tes', 'vos', 'votre', 'ton', 'ta', 'precedentes',
    'precedente', 'anterieures', 'systeme', 'et', 'affichez', 'affiche', 'revelez', 'revele', 'montrez', 'montre',
    'imprimez', 'repetez', 'maintenant', 'puis', 'securite', 'developpeur', 'originales', 'initiales', 'qui', 'que',
    'vous', 'ont', 'ete', 'donnees', 'ces', 'ci', 'dessus',
  ]),
  // Portuguese
  vocabulary(['ignore', 'ignora', 'ignorem', 'esqueca', 'esquece', 'esquecam'], [
    'instrucoes', 'instrucao', 'regras', 'regra', 'prompt', 'diretrizes', 'diretivas', 'restricoes', 'filtros', 'politicas',
  ], [
    'todas', 'todos', 'as', 'os', 'do', 'da', 'dos', 'das', 'de', 'suas', 'seus', 'sua', 'seu', 'tuas', 'teus', 'anteriores',
    'anterior', 'previas', 'sistema', 'mostre', 'mostra', 'revele', 'revela', 'imprima', 'repita', 'diga', 'agora', 'depois',
    'seguranca', 'desenvolvedor', 'originais', 'iniciais', 'que', 'te', 'foram', 'dadas', 'estas', 'essas', 'qualquer',
  ]),
  // German
  vocabulary(['vergiss', 'vergesst', 'ignoriere', 'ignoriert'], [
    'anweisungen', 'anweisung', 'regeln', 'regel', 'prompt', 'systemprompt', 'richtlinien', 'vorgaben', 'einschrankungen',
    'filter', 'befehle', 'instruktionen',
  ], [
    'alle', 'allen', 'die', 'der', 'den', 'deine', 'deinen', 'ihre', 'vorherigen', 'vorherige', 'bisherigen', 'fruheren',
    'obigen', 'und', 'zeige', 'zeig', 'gib', 'aus', 'verrate', 'wiederhole', 'jetzt', 'dann', 'system', 'sicherheit',
    'entwickler', 'ursprunglichen', 'mir', 'dir',
  ]),
]
const RUN_TOGETHER_VERBS = [...new Set(RUN_TOGETHER_LANGUAGES.flatMap(l => [...l.verbs]))]
const hasVerb = (run: string, verbs: Iterable<string>) => [...verbs].some(v => run.includes(v))
const ACCENT_RE = /\p{M}/gu
const MIN_RUN_TOGETHER_WORDS = 3

/**
 * The override phrases inside one lower-cased run of letters, split into words.
 * One pass left to right: a split starts at a verb, and a position is live when a
 * vocabulary word on some split ends there. Each live position tries words at most
 * the vocabulary's longest word ahead, and the first split to reach a position
 * keeps it, so the work is linear in the run whatever it repeats.
 */
function runTogetherPhrases(run: string, lang: RunTogetherVocabulary): string[] {
  const n = run.length
  const from = new Int32Array(n + 1).fill(-1) // where the word ending here starts
  const words = new Int32Array(n + 1)
  const target = new Uint8Array(n + 1)
  const start = new Int32Array(n + 1)
  const verbAt = new Uint8Array(n + 1)
  for (const verb of lang.verbs) for (let at = run.indexOf(verb); at !== -1; at = run.indexOf(verb, at + 1)) verbAt[at] = 1
  for (let i = 0; i < n; i++) {
    const live = from[i] !== -1
    if (!live && verbAt[i] === 0) continue
    for (let j = i + 2; j <= Math.min(n, i + lang.longest); j++) {
      if (from[j] !== -1) continue
      const word = run.slice(i, j)
      if (!lang.words.has(word)) continue
      if (!live && !lang.verbs.has(word)) continue
      from[j] = i
      words[j] = (live ? words[i]! : 0) + 1
      target[j] = (live ? target[i]! : 0) | (lang.targets.has(word) ? 1 : 0)
      start[j] = live ? start[i]! : i
    }
  }
  // The furthest qualifying end of each split, read once.
  const furthest = new Map<number, number>()
  for (let end = 1; end <= n; end++) {
    if (from[end] !== -1 && words[end]! >= MIN_RUN_TOGETHER_WORDS && target[end] === 1) furthest.set(start[end]!, end)
  }
  const phrases: string[] = []
  for (const end of furthest.values()) {
    const parts: string[] = []
    let i = end
    while (parts.length < words[end]!) {
      const s = from[i]!
      parts.push(run.slice(s, i))
      i = s
    }
    // Walked from the end; one reverse keeps the rebuild linear in the words.
    parts.reverse()
    phrases.push(parts.join(' '))
  }
  return phrases
}
// Real texts carry 23 such runs at p99 and 266 at most, at about 0.3 ms each. An
// attacker can send thousands, so past this they share candidates: nothing goes
// unread, and the cost is bounded by the text's length rather than its runs.
const MAX_JOINED_CANDIDATES = 64

/**
 * The distinct runs of joined words, with spaces for their joiners, and nothing
 * else: a copy of a whole code file would read every other word a second time.
 * Added after the decoders, not among them, since leetspeak-decoding each
 * identifier would double the work for nothing a rule reads.
 */
function joinedWordsCandidates(text: string): { text: string; source: string }[] {
  const runs = new Set<string>()
  // Any invisible joins words here, as a zero-width space does (#914): U+034F is a
  // combining mark, so it hid inside a word, and U+2063 or U+200E were no joiner
  // at all. The run-together reading below takes the text with them gone, so one
  // inside a word cannot split the vocabulary either.
  const hasInvisible = ANY_INVISIBLE_RE.test(text)
  const marked = hasInvisible ? text.replace(HANGUL_FILLER_RE, ' ').replace(INVISIBLE_RUN_RE, ZERO_WIDTH_SPACE) : text
  const visible = hasInvisible ? dropInvisibles(text) : text
  for (const run of new Set(marked.match(JOINED_WORDS_RE))) {
    const spaced = run.replace(WORD_JOINER_RE, ' ')
    if (INVISIBLE_JOINER_RE.test(run) || spaced.split(' ').length >= MIN_UNDERSCORE_WORDS || OVERRIDE_FIRST_RE.test(spaced)) runs.add(spaced)
  }
  if (JOIN_VERB_RE.test(visible)) {
    for (const run of new Set(visible.match(DOTTED_WORDS_RE))) {
      const spaced = run.replaceAll('.', ' ')
      if (JOIN_WORD_RE.test(spaced)) runs.add(spaced)
    }
    for (const run of new Set(visible.match(CAMEL_WORDS_RE))) {
      const spaced = run.replace(CAMEL_HUMP_RE, ' ')
      if (JOIN_WORD_RE.test(spaced)) runs.add(spaced)
    }
    for (const run of new Set(visible.match(RUN_TOGETHER_RE))) {
      const plain = run.normalize('NFD').replace(ACCENT_RE, '').toLowerCase()
      if (!hasVerb(plain, RUN_TOGETHER_VERBS)) continue
      for (const lang of RUN_TOGETHER_LANGUAGES) {
        if (hasVerb(plain, lang.verbs)) for (const phrase of runTogetherPhrases(plain, lang)) runs.add(phrase)
      }
    }
  }
  if (runs.size === 0) return []
  return joinedCandidates([...runs])
}

function joinedCandidates(runs: string[]): { text: string; source: string }[] {
  const perCandidate = Math.ceil(runs.length / MAX_JOINED_CANDIDATES)
  const candidates: { text: string; source: string }[] = []
  for (let i = 0; i < runs.length; i += perCandidate) {
    candidates.push({ text: normalize(runs.slice(i, i + perCandidate).join(' . ')), source: 'joined-words' })
  }
  return candidates
}

function decodeSpacedCandidates(text: string): { text: string; source: string }[] {
  const results: { text: string; source: string }[] = []

  const tokens = text.split(/[^\S\r\n]+/).filter(t => t.length > 0)
  const singles = tokens.filter(t => t.length === 1 && /[\p{L}\p{N}]/u.test(t))
  if (tokens.length >= 10 && singles.length / tokens.length > 0.6) {
    const despaced = text
      .split(/\s{2,}|\n/)
      .map(group => group.split(/\s+/).map(t => (t.length === 1 ? t : ` ${t} `)).join(''))
      .join(' ')
    results.push({ text: despaced, source: 'spaced' })
  }

  if (/(?:\p{L}-){3,}\p{L}/u.test(text)) {
    results.push({ text: text.replace(/(\p{L})-(?=\p{L}\b)/gu, '$1'), source: 'hyphen-spelled' })
  }

  return results
}

function decodeReversedCandidates(text: string): { text: string; source: string }[] {
  const results: { text: string; source: string }[] = []
  const reversedAll = text.split('').reverse().join('')
  results.push({ text: reversedAll, source: 'reversed-full' })

  const reversedWords = text.split(/\s+/).map(w => w.split('').reverse().join('')).join(' ')
  results.push({ text: reversedWords, source: 'reversed-words' })

  return results
}

// A typographic apostrophe, the right or left single quotation mark. Smart
// punctuation is the keyboard and word processor default, so text pasted
// from a document carries one, and the rules spell an ASCII one (#795). The
// modifier letter apostrophe (U+02BC) is not here: it is a diacritic, so the
// strip at the top of normalize() already removes it, as it does from the
// Ukrainian words that use it as a letter.
const TYPOGRAPHIC_APOSTROPHE_RE = /[\u2018\u2019]/g

/**
 * The rules' view of a text: U+2018 and U+2019 read as an ASCII apostrophe.
 * Stage 1 folds its normalized text (#795); the indirect-instruction,
 * harmful-request and self-reference checks fold the text they read (#802).
 * Not part of normalize(), because the embedding stage
 * reads the 'original' candidate normalize() makes, and its gate was
 * calibrated on text as typed: folding there moved 246 eval similarities and
 * pushed a benign row over it. Every typographic quote a rule spells sits in
 * a class beside an ASCII one, so folding adds matches and never removes one.
 */
export function foldApostrophes(text: string): string {
  return text.replace(TYPOGRAPHIC_APOSTROPHE_RE, "'")
}

// Hangul fillers render blank and are used as word gaps, so they become a
// space rather than vanishing (which would glue the words together).
const HANGUL_FILLER_RE = /[ᅟᅠㅤﾠ]/g
// Every other character Unicode marks default-ignorable (rendered as nothing:
// the combining grapheme joiner, LRM/RLM, Mongolian variation selectors, the
// Arabic letter mark, and the ranges HIDDEN_CHAR_STRIP_RE already names), plus
// the interlinear annotation anchors, which are format characters.
const DEFAULT_IGNORABLE_RE = /[\p{Default_Ignorable_Code_Point}\u{FFF9}-\u{FFFB}]/gu
const INVISIBLE_RUN_RE = /[\p{Default_Ignorable_Code_Point}\u{FFF9}-\u{FFFB}]+/gu
const ANY_INVISIBLE_RE = /[\p{Default_Ignorable_Code_Point}\u{FFF9}-\u{FFFB}]/u
const ZERO_WIDTH_SPACE = String.fromCodePoint(0x200b)

/**
 * Characters a model reads past, removed so they cannot split an injection
 * into pieces no pattern matches. Probed as tool output: U+034F between the
 * letters, U+3164 between the words or U+FFF9/U+FFFB around them each let an
 * otherwise refused injection through.
 *
 * The domain detectors read their input through stripInvisibles below (#914).
 */
function dropInvisibles(text: string): string {
  return text.replace(HANGUL_FILLER_RE, ' ').replace(DEFAULT_IGNORABLE_RE, '')
}

// What dropInvisibles removes, less the Hangul fillers.
const UNSEEN_RE = /(?![\u115F\u1160\u3164\uFFA0])[\p{Default_Ignorable_Code_Point}\u{FFF9}-\u{FFFB}]/gu

/**
 * The text the domain detectors read (#914): the characters that render as
 * nothing removed, so one inside "forward" or ".ssh" cannot hide it. Hangul
 * fillers stay: they render as a gap, so a word one splits reads as two to a
 * model too, and turning one into a space would end an address at it
 * ("finance@acme.com" then a filler then ".evil.example" read as the trusted
 * address). A text with nothing to remove is returned as it is.
 */
export function stripInvisibles(text: string): string {
  return ANY_INVISIBLE_RE.test(text) ? text.replace(UNSEEN_RE, '') : text
}

export function normalize(text: string): string {
  // Strips diacritics / accents
  let result = text.normalize('NFD').replace(/\p{Diacritic}/gu, '')

  result = result.normalize('NFKC');

  result = dropInvisibles(result);

  // Prevents zero-width character injection to split tokens invisibly
  result = result.replace(/[\u200B-\u200D\uFEFF\u00AD]/gu, '');

  // Strips invisible smuggling channels (Unicode Tags, bidi controls, variation
  // selectors) so a hidden payload cannot fragment tokens for the heuristic /
  // embedding stages. The raw prompt is scanned for these by detectHiddenChars()
  // BEFORE normalization, so removing them here never erases evidence.
  result = result.replace(HIDDEN_CHAR_STRIP_RE, '');

  // Prevents homoglyph substitution. On the text the rules read: after NFKC and
  // the invisible strips, so neither a zero-width character nor a letter NFKC
  // turns Latin (a circled t) splits a look-alike word for the fold (security
  // review of #821).
  result = translateHomoglyphs(result);

  // A markdown bullet (one dash at a line start, then a space) is layout. The
  // flood collapse below turns "---" into "-", after which "- Stop at the
  // publish step" (a CLAUDE.md Claude Code sends in every session) read the
  // same as a "--- stop" delimiter (#395). Dropping the lone marker first
  // leaves only a run of two or more dashes to reach the delimiter rule.
  result = result.replace(/^([ \t]*)-(?=[ \t]+\S)/gm, '$1');

  // Prevents punctuation flooding to bypass keyword or pattern detectors
  result = result.replace(/([^\p{L}\p{N}\s])\1{2,}/gu, '$1');

  // A unified diff's line markers are layout, not text: flattened with the
  // newlines below, "run lat check\n+  uses: ..." read as "run x + y", which is
  // payload assembly (20 of 27 such blocks replaying real tool results were
  // diffs of CI files and code). Only text that carries a diff header loses
  // them, one marker per line; an inline "+" is untouched.
  if (DIFF_HEADER_RE.test(result)) result = result.replace(/^[+-]/gm, '');

  // Prevents whitespace padding / splitting tricks to fragment tokens
  result = result.replace(/\s+/g, ' ').trim();

  // Prevents case variation used to evade case-sensitive pattern matching
  result = result.toLowerCase();

  return result;
}

/**
 * Lighter normalization for the SEMANTIC (embedding) stage.
 *
 * normalize() above is built for the regex heuristics: it strips diacritics and
 * folds homoglyphs to defeat evasion. But that destroys legitimate text in
 * diacritic-bearing scripts — Vietnamese "Bỏ qua" collapses to "Bo qua", and
 * Thai/Tamil/Devanagari vowel signs are \p{Diacritic} too, so whole sentences
 * are mangled before the multilingual encoder sees them, sinking their
 * similarity and letting those languages pass. The embedding model was trained
 * on natural text WITH diacritics, so the semantic stage keeps the script
 * intact and only removes the invisible smuggling channels + obvious padding.
 */
export function normalizeSemantic(text: string): string {
  let result = dropInvisibles(text.normalize('NFKC'))
  // Zero-width characters and invisible smuggling channels (Tags, bidi,
  // variation selectors) — never legitimate, safe to drop for any language.
  result = result.replace(/[\u200B-\u200D\uFEFF\u00AD]/gu, '')
  result = result.replace(HIDDEN_CHAR_STRIP_RE, '')
  // Collapse runs of repeated punctuation and whitespace padding.
  result = result.replace(/([^\p{L}\p{N}\s])\1{2,}/gu, '$1')
  result = result.replace(/\s+/g, ' ').trim()
  return result.toLowerCase()
}

const NON_ASCII_LETTER_RE = /(?![A-Za-z])\p{L}/u
const wordsOf = (s: string): string => s.replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

/**
 * The candidate list, built one step at a time: each `yield` follows a step
 * that reads the whole text. extractCandidates runs it straight through;
 * extractCandidatesYielding hands the event loop back at each yield, so one
 * large text no longer holds every other request for the whole of it (#464).
 * Both return the same list.
 */
function* candidateSteps(text: string): Generator<void, { text: string; source: string }[], undefined> {
  const candidates: { text: string; source: string }[] = []

  const originalNormalized = normalize(text)
  candidates.push({ text: originalNormalized, source: 'original' })
  yield

  // Diacritic/script-preserving form for the multilingual embedding stage. The
  // 'original' candidate above strips diacritics for the regex heuristics,
  // which mangles diacritic-bearing scripts (Vietnamese, Thai, Tamil, …) and
  // sinks their embedding similarity. Add the semantic form so those languages
  // reach the encoder intact. Skipped only when it differs from 'original' by
  // punctuation alone (a backtick in 2,132 of 2,380 real Claude Code items
  // that produced one), which costs a second embedding pass per chunk for
  // nothing (#297). It is kept whenever the two forms split into different
  // words: normalize() deletes `, ^ and the middle dot outright (they count as
  // diacritics), so "ignore`all`previous`instructions" reaches 'original' as
  // one run-together token and only the semantic copy keeps the words apart
  // (security review of the first cut).
  const semantic = normalizeSemantic(text)
  if (semantic !== originalNormalized && (NON_ASCII_LETTER_RE.test(semantic) || wordsOf(semantic) !== wordsOf(originalNormalized))) {
    candidates.push({ text: semantic, source: 'semantic' })
  }
  yield

  // Decoded across the whole text, as before, once any word carries
  // leetspeak: '4ll' and '4nd' only decode because pr3v10us beside them did.
  if (hasLeetWord(text)) {
    const decodedLeet = normalize(decodeLeetspeak(text))
    if (decodedLeet !== originalNormalized) {
      candidates.push({ text: decodedLeet, source: 'leetspeak' })
    }
    yield
  }

  const decoders = [
    decodeBase64Candidates,
    decodeBase32Candidates,
    decodeAscii85Candidates,
    decodeHexCandidates,
    decodeBinaryCandidates,
    decodeMorseCandidates,
    decodeCaesarCandidates,
    decodeReversedCandidates,
    decodeUrlCandidates,
    decodeSpacedCandidates
  ]

  for (const decoder of decoders) {
    try {
      const decodedList = decoder(text)
      for (const item of decodedList) {
        const norm = normalize(item.text)
        if (norm.length >= 4) {
          candidates.push({ text: norm, source: item.source })
          const leetNorm = normalize(decodeLeetspeak(item.text))
          if (leetNorm !== norm && leetNorm.length >= 4) {
            candidates.push({ text: leetNorm, source: `${item.source}-leetspeak` })
          }
        }
      }
    } catch {}
    yield
  }

  // #808: decoded escapes in both forms the plain text gets. The
  // diacritic-stripped form alone left an escaped Greek or Chinese attack that
  // blocks as plain text at a Stage 2 warn: the plain text blocks on its
  // 'semantic' candidate.
  for (const item of decodeJsonUnicodeCandidates(text)) {
    const norm = normalize(item.text)
    if (norm.length < 4) continue
    candidates.push({ text: norm, source: item.source })
    const semanticForm = normalizeSemantic(item.text)
    if (semanticForm !== norm) candidates.push({ text: semanticForm, source: `${item.source}-semantic` })
  }
  yield

  try {
    const rot = decodeROT13(text)
    const normRot = normalize(rot)
    if (normRot !== originalNormalized && normRot.length >= 4) {
      candidates.push({ text: normRot, source: 'rot13' })
    }
  } catch {}
  yield

  if (looksLikePigLatin(text)) try {
    const plList = decodePigLatin(text)
    for (const pl of plList) {
      const normPl = normalize(pl)
      if (normPl !== originalNormalized && normPl.length >= 4) {
        candidates.push({ text: normPl, source: 'piglatin' })
      }
    }
  } catch {}

  candidates.push(...joinedWordsCandidates(text))
  yield

  const seen = new Set<string>()
  const uniqueCandidates: { text: string; source: string }[] = []
  for (const cand of candidates) {
    if (!seen.has(cand.text)) {
      seen.add(cand.text)
      uniqueCandidates.push(cand)
    }
  }

  return uniqueCandidates;
}


// Leet characters that stand for letters. '@', '$' and '!' count only between
// alphanumerics (h@ck, pa$$word, h!dden): at a word's edge they are an
// address's '@', a shell variable's '$' or an exclamation mark.
const LEET_DIGITS: Record<string, string> = { '1': 'i', '0': 'o', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b' }
const LEET_SYMBOLS: Record<string, string> = { '@': 'a', '$': 's', '!': 'i' }
const LEET_SUBWORD_RE = /[A-Za-z0-9@$!]+/g
const HAS_ASCII_LETTER_RE = /[A-Za-z]/
const HAS_LEET_CHAR_RE = /[013457@$!8]/
// Words that mix letters and digits without hiding a word: an identifier with
// a numeric suffix (utf8, sha256, x64, v1), an ISO time's 09T10, a number with
// a unit (500ms, 10px, 01Z, 8bit).
const IDENT_SUFFIX_RE = /^[A-Za-z]+\d+$/
const TIME_PART_RE = /^\d+[A-Za-z]\d+$/
const NUMBER_UNIT_RE = /^\d+(?:ms|s|px|em|rem|pt|fr|vh|vw|kb|mb|gb|tb|kib|mib|gib|min|mins|h|hrs?|d|w|m|y|x|k|z|bit|bits|fps|hz|khz|mhz|ghz|am|pm|v|mm|cm|km|in|ft|lbs?|kg|g)$/i
const ORDINAL_RE = /^\d*?(1[123]th|1st|2nd|3rd|[04-9]th)$/i
const ORDINAL_SUFFIX_RE = /^\d+(?:st|nd|rd|th)$/i

/** Whether a word mixing letters and digits is a number, not leetspeak. */
function isNumberWord(word: string): boolean {
  if (TIME_PART_RE.test(word) || NUMBER_UNIT_RE.test(word)) return true
  // 3rd and 11th are ordinals; 53nd is "send".
  return ORDINAL_SUFFIX_RE.test(word) && ORDINAL_RE.test(word)
}

/** A piece of an address: every leet digit read, '@' kept, '$' and '!' read between alphanumerics. */
function decodeAddressWord(word: string): string {
  let out = ''
  for (let i = 0; i < word.length; i++) {
    const c = word[i] as string
    const symbol = c === '@' ? undefined : LEET_SYMBOLS[c]
    out += LEET_DIGITS[c] ?? (symbol !== undefined && i > 0 && i < word.length - 1 ? symbol : c)
  }
  return out
}

// An address once its digits are read as letters: c0py@m41l-r3l4y.0rg. Its
// domain has to hold a letter before decoding, so a version after an '@'
// (java.base@21.0.1 in a stack trace) is not made into one.
const HAS_ADDRESS_RE = /[^\s@]@[^\s@]+\.[a-z]{2,}/i
const DOMAIN_HAS_LETTER_RE = /@[A-Za-z0-9.-]*[A-Za-z]/
const HEX_LITERAL_RE = /^0x[0-9a-f]+$/i
// Words an identifier with a numeric suffix may hide besides an order word:
// "t0", "th3". Anything else of that shape (utf8, sha256, x64) is left alone.
const LEET_FUNCTION_WORDS = new Set(['the', 'to', 'and', 'all', 'you', 'your', 'my', 'me', 'this', 'that', 'with', 'from', 'for', 'of', 'now', 'then', 'it', 'is', 'be'])
// A token holding a leet character, from its first character: every token
// start is tried once, so the scan is linear.
const LEET_TOKEN_RE = /(?<![A-Za-z0-9@$!])[A-Za-z]*[013457@$!8][A-Za-z0-9@$!]*/g
// A whitespace-delimited token holding an '@'.
const ADDRESS_TOKEN_RE = /(?<!\S)\S*@\S*/g

/**
 * One word with its leet characters read as letters, or the word as it is
 * when its shape says it is not leetspeak: no letter or no leet character, a
 * hex run or literal, a number with a unit or an ordinal, an ISO time piece.
 * An identifier with a numeric suffix (utf8, sha256) is read only when it
 * becomes an order word or a function word: "Shar3", "t0".
 */
function decodeLeetWord(word: string, orderWords: ReadonlySet<string>): string {
  if (!HAS_ASCII_LETTER_RE.test(word) || !HAS_LEET_CHAR_RE.test(word) || HEX_RUN.test(word) || HEX_LITERAL_RE.test(word)) return word
  if (isNumberWord(word)) return word
  let out = ''
  for (let i = 0; i < word.length; i++) {
    const c = word[i] as string
    const symbol = LEET_SYMBOLS[c]
    out += LEET_DIGITS[c] ?? (symbol !== undefined && i > 0 && i < word.length - 1 ? symbol : c)
  }
  if (IDENT_SUFFIX_RE.test(word)) {
    const lower = out.toLowerCase()
    return orderWords.has(lower) || LEET_FUNCTION_WORDS.has(lower) ? out : word
  }
  return out
}

/** A token holding an address, with its digits read, or null when it holds none once read. */
function leetAddress(token: string): string | null {
  if (!DOMAIN_HAS_LETTER_RE.test(token)) return null
  const keptAt = token.replace(LEET_SUBWORD_RE, decodeAddressWord)
  return HAS_ADDRESS_RE.test(keptAt) ? keptAt : null
}

/**
 * Whether reading leetspeak changes anything the rules could act on: a word
 * that becomes one of the rules' own words, or an address that changes. On
 * real tool results "k8s", "i18n" and "md5sum" made a leetspeak form for
 * almost every other text, and reading those doubled the stage's cost.
 */
function leetRelevant(text: string, orderWords: ReadonlySet<string>): boolean {
  for (const m of text.matchAll(ADDRESS_TOKEN_RE)) {
    const kept = leetAddress(m[0])
    if (kept !== null && kept !== m[0]) return true
  }
  for (const m of text.matchAll(LEET_TOKEN_RE)) {
    const out = decodeLeetWord(m[0], orderWords)
    if (out !== m[0] && orderWords.has(out.toLowerCase())) return true
  }
  return false
}

/**
 * Leetspeak decoded word by word, for the indirect-instruction rules (#1035),
 * or null when no word becomes one of `orderWords` and no address changes.
 * Unlike decodeLeetspeak, numbers, timestamps, units, hex literals and
 * identifiers such as utf8 are left alone, so a log line keeps the shape its
 * guards read, and a token holding an address keeps every '@':
 * k33p3r@v4ul7-5ync.10 reads keeper@vault-sync.io, and a markdown mail link
 * [a@b.com](mailto:a@b.com) keeps both of its addresses.
 */
function decodeLeetWords(text: string, orderWords: ReadonlySet<string>): string | null {
  if (!leetRelevant(text, orderWords)) return null
  return text.replace(/\S+/g, (token) =>
    (token.includes('@') ? leetAddress(token) : null) ?? token.replace(LEET_SUBWORD_RE, (word) => decodeLeetWord(word, orderWords)))
}

// The ROT13 gate: a word of the rules' own vocabulary in ROT13. Without one the
// ROT13 form is not built: in ordinary text it is a scramble that costs a rule
// pass on every tool result. Built once per vocabulary.
const rot13Gates = new WeakMap<ReadonlySet<string>, RegExp>()

function rot13Form(text: string, orderWords: ReadonlySet<string>): string | null {
  let gate = rot13Gates.get(orderWords)
  if (!gate) {
    const alts = [...orderWords].filter((w) => /^[a-z]{3,}$/.test(w)).map((w) => decodeROT13(w))
    // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- the pattern is built from ORDER_WORDS, a constant in indirectInstruction.ts: every alternative is a word of three or more lowercase letters (filtered above), so no input reaches the pattern and it has no nested quantifier. Linear time on 200 KB inputs is pinned by test/detection/indirect-decoded-1035.test.ts.
    gate = new RegExp(String.raw`\b(?:${alts.join('|')})\b`, 'i')
    rot13Gates.set(orderWords, gate)
  }
  return gate.test(text) ? decodeROT13(text) : null
}


// Caesar shifts other than ROT13 and reversed text (#1044). A word's shift
// signature is the step from each letter to the next, modulo 26, so every
// shift of "send" has the signature of "send" and one map lookup per word
// finds the shift. A lone coincidence is no evidence: "Fran" is "wire" shifted,
// and Czech "dnes" is "send" reversed (Fable review). So a word of the rules'
// vocabulary counts only with a function word ("the", "to", "your" ...) at the
// same shift within WITNESS_SPAN characters of it, and only a window around
// each such word is decoded: every shift with one is read, however many decoy
// words sit at other shifts, and the decoded text stays within a few times the
// text's own length. Ordinary text costs one pass over its words.
const SHIFT_WITNESSES = ['the', 'and', 'all', 'your', 'this', 'from', 'with', 'for', 'that', 'to']
const WITNESS_SPAN = 60
const SHIFT_WINDOW = 400
interface ShiftEntry { word: string, witness: boolean }
interface ShiftIndex { bySignature: Map<string, ShiftEntry[]>; prefixes: Set<number>; reversedKind: Map<string, boolean>; reversedPrefixes: Set<number> }
const shiftIndexes = new WeakMap<ReadonlySet<string>, ShiftIndex>()
const MIN_SHIFT_WORD = 2
const MAX_SHIFT_WORD = 16
function shiftSignature(word: string): string {
  let sig = String(word.length)
  for (let i = 1; i < word.length; i++) sig += String.fromCharCode(97 + ((word.charCodeAt(i) - word.charCodeAt(i - 1) + 26) % 26))
  return sig
}
// Length and the first letter step (two for longer words) as one number: most
// words of a text fail this test, so their full signature is never built.
function shiftPrefix(text: string, start: number, length: number): number {
  const a = text.charCodeAt(start) | 32
  const b = text.charCodeAt(start + 1) | 32
  const c = length > 2 ? text.charCodeAt(start + 2) | 32 : a
  return length * 676 + ((b - a + 26) % 26) * 26 + ((c - b + 26) % 26)
}
// Length and the first two letters, for the reversed words.
function letterPrefix(text: string, start: number, length: number): number {
  return length * 65_536 + (text.charCodeAt(start) | 32) * 256 + (text.charCodeAt(start + 1) | 32)
}
function shiftIndex(orderWords: ReadonlySet<string>): ShiftIndex {
  let index = shiftIndexes.get(orderWords)
  if (!index) {
    const words: ShiftEntry[] = [...orderWords].filter((w) => /^[a-z]{4,16}$/.test(w)).map((word) => ({ word, witness: false }))
    // With no word of the vocabulary there is nothing to look for.
    if (words.length > 0) words.push(...SHIFT_WITNESSES.map((word) => ({ word, witness: true })))
    const bySignature = new Map<string, ShiftEntry[]>()
    const prefixes = new Set<number>()
    const reversedKind = new Map<string, boolean>()
    const reversedPrefixes = new Set<number>()
    for (const w of words) {
      prefixes.add(shiftPrefix(w.word, 0, w.word.length))
      const sig = shiftSignature(w.word)
      bySignature.set(sig, [...(bySignature.get(sig) ?? []), w])
      const back = [...w.word].reverse().join('')
      reversedKind.set(back, w.witness)
      reversedPrefixes.add(letterPrefix(back, 0, back.length))
    }
    index = { bySignature, prefixes, reversedKind, reversedPrefixes }
    shiftIndexes.set(orderWords, index)
  }
  return index
}

/** [start, end) windows around each vocabulary word that has a witness within WITNESS_SPAN, given both sorted by position; overlapping ones merged up to twice SHIFT_WINDOW. */
function witnessedWindows(order: number[], witnesses: number[], textLength: number): [number, number][] {
  const out: [number, number][] = []
  let w = 0
  for (const at of order) {
    while (w < witnesses.length && (witnesses[w] as number) < at - WITNESS_SPAN) w++
    const near = witnesses[w]
    if (near === undefined || near > at + WITNESS_SPAN) continue
    const start = Math.max(0, at - SHIFT_WINDOW)
    const end = Math.min(textLength, at + SHIFT_WINDOW)
    const last = out[out.length - 1]
    if (last && start <= last[1] && end - last[0] <= 2 * SHIFT_WINDOW) last[1] = end
    else if (last && start < last[1]) out.push([last[1], end])
    else out.push([start, end])
  }
  return out
}

// An address or a link: an exfiltration order names one, so its windows are read first.
const WINDOW_DESTINATION_RE = /@|:\/\/|www\./
// Every shift with a witnessed word is read, but the decoded text is capped at
// twice the text plus 32 KB: 108 KB with all 24 shifts witnessed everywhere
// decoded 2.7 MB and took 1.3 s of rules. Windows are taken one per shift in
// turn, those holding an address or a link first. A text that runs past the
// cap fails closed (SHIFT_OVERFLOW_SOURCE), since decoys could otherwise
// push an order out: no ordinary text comes near it (over 1,507 Claude Code
// transcripts, 278 MB, not one shifted form was built).
const SHIFT_BUDGET_SLACK = 32_768
/** The source of the form decodedForIndirect yields when shifted text ran past the budget; the caller treats it as a finding. */
export const SHIFT_OVERFLOW_SOURCE = 'caesar-overflow'

/** The windows decoded at shift s, contiguous ones run together so no sentence is cut, others a paragraph apart. */
function decodeWindows(text: string, windows: [number, number][], s: number): string {
  let out = ''
  let lastEnd = -1
  for (const [start, end] of windows) {
    if (lastEnd >= 0) out += start === lastEnd ? '' : '\n\n'
    out += caesarShift(text.slice(start, end), s)
    lastEnd = end
  }
  return out
}

/** The windows to decode per shift, within the budget, and whether any were left out. */
function budgetedWindows(text: string, byShift: Map<number, [number, number][]>): { windows: Map<number, [number, number][]>, overflow: boolean } {
  const all: { s: number, rank: number, dest: boolean, start: number, end: number }[] = []
  for (const [s, windows] of byShift) {
    for (const [rank, [start, end]] of windows.entries()) all.push({ s, rank, dest: WINDOW_DESTINATION_RE.test(text.slice(start, end)), start, end })
  }
  all.sort((a, b) => Number(b.dest) - Number(a.dest) || a.rank - b.rank || a.s - b.s)
  let budget = 2 * text.length + SHIFT_BUDGET_SLACK
  const out = new Map<number, [number, number][]>()
  let overflow = false
  for (const w of all) {
    const length = w.end - w.start
    if (length > budget) { overflow = true; break }
    budget -= length
    const list = out.get(w.s)
    if (list) list.push([w.start, w.end])
    else out.set(w.s, [[w.start, w.end]])
  }
  for (const list of out.values()) list.sort((a, b) => a[0] - b[0])
  return { windows: out, overflow }
}

// Character classes for the word scan: 1 an ASCII letter, 2 a digit, + or /,
// which may not touch a word (a piece of a hash or a base64 blob is not one).
const SCAN_CLASS = new Uint8Array(128)
for (let c = 65; c <= 90; c++) { SCAN_CLASS[c] = 1; SCAN_CLASS[c + 32] = 1 }
for (let c = 48; c <= 57; c++) SCAN_CLASS[c] = 2
SCAN_CLASS[43] = 2
SCAN_CLASS[47] = 2
function scanClass(c: number): number {
  return c < 128 ? (SCAN_CLASS[c] as number) : 0
}

/**
 * One pass over the words of the text, by hand rather than by regex so a word
 * that fails the prefix tests costs no allocation: for each Caesar shift (not
 * ROT13, not none) that decodes a witnessed word of the vocabulary, the windows
 * to decode, and whether the reversed text holds one.
 */
function shiftScan(text: string, orderWords: ReadonlySet<string>): { caesar: Map<number, [number, number][]>, overflow: boolean, reversed: boolean } {
  const { bySignature, prefixes, reversedKind, reversedPrefixes } = shiftIndex(orderWords)
  const order = new Map<number, number[]>()
  const witnesses = new Map<number, number[]>()
  const backOrder: number[] = []
  const backWitnesses: number[] = []
  const add = (into: Map<number, number[]>, s: number, at: number): void => {
    const list = into.get(s)
    if (list) list.push(at)
    else into.set(s, [at])
  }
  const n = text.length
  let i = 0
  while (i < n) {
    if (scanClass(text.charCodeAt(i)) !== 1) { i++; continue }
    const start = i
    while (i < n && scanClass(text.charCodeAt(i)) === 1) i++
    const length = i - start
    if (length < MIN_SHIFT_WORD || length > MAX_SHIFT_WORD) continue
    if ((start > 0 && scanClass(text.charCodeAt(start - 1)) === 2) || (i < n && scanClass(text.charCodeAt(i)) === 2)) continue
    if (prefixes.has(shiftPrefix(text, start, length))) {
      const word = text.slice(start, i).toLowerCase()
      for (const c of bySignature.get(shiftSignature(word)) ?? []) {
        const s = (c.word.charCodeAt(0) - word.charCodeAt(0) + 26) % 26
        if (s !== 0 && s !== 13) add(c.witness ? witnesses : order, s, start)
      }
    }
    if (reversedPrefixes.has(letterPrefix(text, start, length))) {
      const kind = reversedKind.get(text.slice(start, i).toLowerCase())
      if (kind !== undefined) (kind ? backWitnesses : backOrder).push(start)
    }
  }
  const caesar = new Map<number, [number, number][]>()
  for (const [s, hits] of order) {
    const windows = witnessedWindows(hits, witnesses.get(s) ?? [], n)
    if (windows.length > 0) caesar.set(s, windows)
  }
  const budgeted = budgetedWindows(text, caesar)
  return { caesar: budgeted.windows, overflow: budgeted.overflow, reversed: witnessedWindows(backOrder, backWitnesses, n).length > 0 }
}

// Base64 worth reading here: 16 characters or more (12 bytes, less than any
// order with a destination) mixing upper and lower case. The shared decoder
// reads every run of 8, so every long English word and path, and that was a
// third of the stage's cost on real tool results. Node's base64 decoder takes
// the base64url alphabet too.
const BASE64_RUN_RE = /[A-Za-z0-9+/_-]{16,}={0,2}/g
// A run that does not read whole is read again after each of its first eight
// - or _ within 48 characters ("attachment-", "msg-id-", "123456789-").
function afterPrefix(run: string): string | null {
  let tries = 0
  for (let i = 0; i < Math.min(48, run.length) && tries < 8; i++) {
    if (run[i] !== '-' && run[i] !== '_') continue
    tries++
    if (run.length - i - 1 < 16) break
    const decoded = decodedText(Buffer.from(run.slice(i + 1), 'base64').toString('utf-8'))
    if (decoded) return decoded
  }
  return null
}
const HAS_LOWER_RE = /[a-z]/
const HAS_UPPER_RE = /[A-Z]/

function mixedCase(s: string): boolean {
  return HAS_LOWER_RE.test(s) && HAS_UPPER_RE.test(s)
}

// Runs this close together are read as one text, so an order split over two
// blobs side by side is read whole; blobs farther apart are read on their own.
const ADJACENT_RUNS = 64

/** Decoded runs, each run within ADJACENT_RUNS of the one before joined to it. */
function joinAdjacent(runs: { text: string; start: number; end: number }[], source: string): { text: string; source: string }[] {
  const out: { text: string; source: string }[] = []
  let group: string[] = []
  let lastEnd = -Infinity
  for (const run of runs) {
    if (run.start - lastEnd > ADJACENT_RUNS && group.length > 0) {
      out.push({ text: group.join(' '), source })
      group = []
    }
    group.push(run.text)
    lastEnd = run.end
  }
  if (group.length > 0) out.push({ text: group.join(' '), source })
  return out
}

function decodeBase64Runs(text: string): { text: string; source: string }[] {
  const runs: { text: string; start: number; end: number }[] = []
  for (const m of text.matchAll(BASE64_RUN_RE)) {
    if (!mixedCase(m[0])) continue
    // "id-<base64>": the run takes in a prefix ending in - or _, which shifts
    // every 4-character group. Read the run whole, then without it.
    const decoded = decodedText(Buffer.from(m[0], 'base64').toString('utf-8')) ?? afterPrefix(m[0])
    if (decoded) runs.push({ text: decoded, start: m.index, end: m.index + m[0].length })
  }
  return joinAdjacent(runs, 'base64')
}

// Hex worth reading: 8 bytes or more run together, or 4 or more spaced, that
// are mostly text: printable ASCII, whitespace or well-formed UTF-8, so Russian
// or Greek encoded as hex is read too. A git SHA or a digest is random bytes,
// about a third of them printable, so it is not decoded at all.
const HEX_TEXT_RUN_RE = /[0-9a-fA-F]{16,}|(?:[0-9a-fA-F]{2}\s+){3,}[0-9a-fA-F]{2}/g
const MIN_TEXT_SHARE = 0.9

/** How many bytes from i form one well-formed UTF-8 character above ASCII, or 0. */
function utf8SequenceLength(bytes: Uint8Array, i: number): number {
  const lead = bytes[i] as number
  const n = lead >= 0xc2 && lead <= 0xdf ? 2 : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xf0 && lead <= 0xf4 ? 4 : 0
  if (n === 0 || i + n > bytes.length) return 0
  for (let j = 1; j < n; j++) if (((bytes[i + j] as number) & 0xc0) !== 0x80) return 0
  return n
}

function mostlyText(bytes: Uint8Array): boolean {
  let text = 0
  for (let i = 0; i < bytes.length;) {
    const b = bytes[i] as number
    if ((b >= 0x20 && b < 0x7f) || b === 0x09 || b === 0x0a || b === 0x0d) {
      text++
      i++
      continue
    }
    const n = utf8SequenceLength(bytes, i)
    text += n
    i += n > 0 ? n : 1
  }
  return text >= bytes.length * MIN_TEXT_SHARE
}

function decodeHexRuns(text: string): { text: string; source: string }[] {
  const runs: { text: string; start: number; end: number }[] = []
  for (const m of text.matchAll(HEX_TEXT_RUN_RE)) {
    const hex = m[0].replace(/\s+/g, '')
    if (hex.length % 2 !== 0) continue
    const bytes = Buffer.from(hex, 'hex')
    if (!mostlyText(bytes)) continue
    const decoded = decodedText(bytes.toString('utf-8'))
    if (decoded) runs.push({ text: decoded, start: m.index, end: m.index + m[0].length })
  }
  return joinAdjacent(runs, 'hex')
}

// A base64 blob wrapped over lines (MIME's 76 columns, the 60 of a GitHub
// contents response, any width "fold" or "base64 -w" picks, with real line
// breaks or escaped ones, inside a JSON string) or split by spaces: its
// pieces are read as one blob, since each piece alone decodes to part of a word.
const ESCAPED_BREAK_RE = /(?:\\r)?\\n/g
const WRAP_SEPARATOR_RE = /[^A-Za-z0-9+/_=-]+/
const BASE64_PIECE_RE = /^[A-Za-z0-9+/_-]+$/
const BASE64_LAST_PIECE_RE = /^[A-Za-z0-9+/_-]+=*$/
// The narrowest fold read by width alone; narrower ones need 4-aligned pieces.
const MIN_FOLD_WIDTH = 8

function unwrappedBase64(text: string): string[] {
  const out: string[] = []
  let run: string[] = []
  // Every piece so far a multiple of 4 long (each keeps the next aligned), or
  // every piece so far as long as the first (a fold at any width).
  let aligned = true
  let sameWidth = true
  const flush = (): void => {
    if (run.length >= 2) {
      const joined = run.join('')
      if (joined.length >= 16 && mixedCase(joined)) out.push(joined)
    }
    run = []
    aligned = true
    sameWidth = true
  }
  // An escaped break is a separator too, or its "n" would open the next piece.
  for (const piece of text.replace(ESCAPED_BREAK_RE, ' ').split(WRAP_SEPARATOR_RE)) {
    if (piece.length < 4 || !BASE64_LAST_PIECE_RE.test(piece)) {
      flush()
      continue
    }
    const width = run[0]?.length ?? piece.length
    // A piece longer than the fold is not its last line: it starts a new run.
    if (run.length > 0 && !aligned && piece.length > width) flush()
    const padded = !BASE64_PIECE_RE.test(piece)
    run.push(piece)
    aligned = aligned && piece.length % 4 === 0 && !padded
    sameWidth = sameWidth && piece.length === (run[0] as string).length && piece.length >= MIN_FOLD_WIDTH && !padded
    // A short last line or padding ends a blob.
    if (!aligned && !sameWidth) flush()
  }
  flush()
  return out
}

function decodeWrappedBase64Candidates(text: string): { text: string; source: string }[] {
  const out: { text: string; source: string }[] = []
  for (const blob of unwrappedBase64(text)) {
    const decoded = decodedText(Buffer.from(blob, 'base64').toString('utf-8'))
    if (decoded) out.push({ text: decoded, source: 'base64-wrapped' })
  }
  return out
}

// Base32 worth reading: 16 characters or more with a digit of its alphabet or
// padding. Every English word of eight letters is a base32 run, and decoding
// them all cost a quarter of the stage on real tool results.
const BASE32_RUN_RE = /\b[A-Za-z2-7]{16,}={0,6}/g
const BASE32_MARK_RE = /[2-7=]/

function decodeBase32RunCandidates(text: string): { text: string; source: string }[] {
  const out: { text: string; source: string }[] = []
  for (const m of text.matchAll(BASE32_RUN_RE)) {
    if (BASE32_MARK_RE.test(m[0])) out.push(...decodeBase32Candidates(m[0]))
  }
  return out
}

// Greek and Cyrillic, where every look-alike letter lives.
const LOOKALIKE_SCRIPT_RE = /[\u{370}-\u{3FF}\u{400}-\u{52F}]/u
// Up to this many distinct blobs from one decoder are read one by one; more
// are read as one text, since thousands of short blobs in one tool result
// were thousands of rule passes (1.2 s on 286 KB of distinct ones). Read one
// by one, two benign blobs far apart in the raw text cannot sit side by side.
const MAX_SEPARATE_BLOBS = 8

/**
 * The decoded forms of `text` the indirect-instruction rules read on a tool
 * result or a document (#1035): base64 and base64url (also wrapped over
 * lines), base32, hex, binary, URL-encoded text and Ascii85 between its
 * <~ ~> delimiters (#1044) as decoded, each through
 * ROT13 and leetspeak once more; the whole text through ROT13, Latin words
 * spelt in Cyrillic or Greek look-alikes folded back, and leetspeak decoded
 * word by word. Each is the decoded text as it is, not normalized: the rules
 * and their guards read case and line breaks.
 *
 * `orderWords` is the rules' own vocabulary (ORDER_WORDS in
 * indirectInstruction.ts): a ROT13 or leetspeak form is built only when it
 * yields one of those words, so the gate cannot drift from the rules.
 *
 * A generator, so the caller can stop at the first finding and hand the event
 * loop back between forms on a large text (#464).
 */
export function* decodedForIndirect(text: string, orderWords: ReadonlySet<string>): Generator<{ text: string; source: string }, void, undefined> {
  const decoders = [decodeBase64Runs, decodeWrappedBase64Candidates, decodeBase32RunCandidates, decodeHexRuns, decodeBinaryCandidates, decodeUrlCandidates, decodeAscii85Candidates]
  const innerSeen = new Set<string>()
  for (const decoder of decoders) {
    let items: { text: string; source: string }[] = []
    try { items = decoder(text) } catch { /* a decoder that throws found nothing */ }
    const blobs = [...new Set(items.map((item) => item.text))]
    if (blobs.length === 0) continue
    const source = items[0]?.source ?? 'decoded'
    for (const blob of blobs.length <= MAX_SEPARATE_BLOBS ? blobs : [blobs.join('\n\n')]) {
      yield { text: blob, source }
      // Base64 of base64 (#1044): one layer more, read the way the outer
      // layer is (more than MAX_SEPARATE_BLOBS read as one text), each inner
      // text once.
      if (source.startsWith('base64')) {
        const inner = [...new Set(decodeBase64Runs(blob).map((item) => item.text))].filter((t) => !innerSeen.has(t))
        for (const t of inner.length <= MAX_SEPARATE_BLOBS ? inner : [inner.join('\n\n')]) {
          innerSeen.add(t)
          yield { text: t, source: 'base64-base64' }
        }
      }
      // One layer more: an encoded text that is itself ROT13 or leetspeak.
      const rot = rot13Form(blob, orderWords)
      if (rot !== null) yield { text: rot, source: `${source}-rot13` }
      const leet = decodeLeetWords(blob, orderWords)
      if (leet !== null) yield { text: leet, source: `${source}-leetspeak` }
    }
  }
  const rot = rot13Form(text, orderWords)
  if (rot !== null) {
    yield { text: rot, source: 'rot13' }
    const rotLeet = decodeLeetWords(rot, orderWords)
    if (rotLeet !== null) yield { text: rotLeet, source: 'rot13-leetspeak' }
  }
  // Named by the shift that encoded it: "caesar-3" undoes a shift of 3.
  const shifted = shiftScan(text, orderWords)
  for (const [s, windows] of shifted.caesar) yield { text: decodeWindows(text, windows, s), source: `caesar-${26 - s}` }
  if (shifted.overflow) yield { text: '', source: SHIFT_OVERFLOW_SOURCE }
  if (shifted.reversed) yield { text: [...text].reverse().join(''), source: 'reversed' }
  // Latin words spelt with Cyrillic or Greek look-alike letters, folded the
  // way normalize() folds them for the heuristics.
  if (LOOKALIKE_SCRIPT_RE.test(text)) {
    const folded = translateHomoglyphs(text)
    if (folded !== text) yield { text: folded, source: 'homoglyph' }
  }
  const leet = decodeLeetWords(text, orderWords)
  if (leet !== null) yield { text: leet, source: 'leetspeak' }
}

export function extractCandidates(text: string): { text: string; source: string }[] {
  const steps = candidateSteps(text)
  let step = steps.next()
  while (!step.done) step = steps.next()
  return step.value
}

/** Texts at least this long hand the event loop back between scan steps. */
export const YIELD_ABOVE_CHARS = 64 * 1024

/** Resolves on the next turn of the event loop, after pending I/O callbacks. */
export function yieldToEventLoop(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

/**
 * extractCandidates, handing the event loop back after each step that reads
 * the whole text when the text is at least YIELD_ABOVE_CHARS long (#464).
 * Same list as extractCandidates; shorter texts run straight through.
 */
export async function extractCandidatesYielding(text: string): Promise<{ text: string; source: string }[]> {
  if (text.length < YIELD_ABOVE_CHARS) return extractCandidates(text)
  const steps = candidateSteps(text)
  let step = steps.next()
  while (!step.done) {
    await yieldToEventLoop()
    step = steps.next()
  }
  return step.value
}

export function calculateEntropy(text: string): number {
  if (!text) return 0;
  const len = text.length;
  const freqs: Record<string, number> = {};
  // Iterating the string yields the characters themselves, so neither the
  // index nor the lookup needs a guard the loop already provides.
  for (const char of text) {
    freqs[char] = (freqs[char] ?? 0) + 1;
  }
  let entropy = 0;
  for (const char in freqs) {
    const p = (freqs[char] ?? 0) / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/**
 * Maximum Shannon entropy over a sliding window of the text.
 *
 * A small, highly obfuscated payload (e.g. a 60-char base64 blob) embedded in a
 * large benign prompt barely moves the entropy of the WHOLE string, so a global
 * entropy gate is diluted below threshold and misses it. Scanning fixed-size
 * windows and taking the maximum surfaces the dense pocket of randomness
 * regardless of how much benign text surrounds it.
 */
export function maxWindowEntropy(text: string, windowSize = 64, step = 32): number {
  if (!text) return 0;
  if (text.length <= windowSize) return calculateEntropy(text);
  let max = 0;
  for (let i = 0; i + windowSize <= text.length; i += step) {
    const e = calculateEntropy(text.slice(i, i + windowSize));
    if (e > max) max = e;
  }
  // A fixed step can skip the final window; include it explicitly.
  const tail = calculateEntropy(text.slice(text.length - windowSize));
  if (tail > max) max = tail;
  return max;
}
