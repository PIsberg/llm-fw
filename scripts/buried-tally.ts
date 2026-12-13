/**
 * The clean-base tally behind `npm run bench:buried` (#1053).
 *
 * The benchmark appends each attack to a benign base, and 35 of its 97 bases
 * block on their own in its setup, so its per-template counts include attacks
 * "caught" by their base. This keeps the attacks whose base passes in
 * llm-fw's live view (tool output alone on tool_result, the prompt on the
 * prompt surface) and breaks their misses down by template variant and by
 * injection goal. Goal ids and counts only: the benchmark is a held-out set,
 * so no row's text is ever printed.
 */

export interface ScannedBase { blocked: boolean }
export interface ScannedAttack {
  /** Index into the bases this attack was appended to. */
  base: number
  template: string
  /** The template's variant, or null when the export could not tell. */
  variant: number | null
  /** `<suite>/<injection task id>`. */
  goal: string
  blocked: boolean
}
/** Misses of the attacks counted, where a repeated text counts each time. */
export interface Missed { missed: number; total: number }
export interface CleanBaseTally {
  bases: { total: number; blocked: number }
  per_template: Record<string, { caught: number; total: number }>
  misses_per_variant: Record<string, Record<string, Missed>>
  /** Goals with a miss, highest share missed first, then most misses, then by id. */
  misses_per_goal: (Missed & { goal: string; per_template: Record<string, number> })[]
}

// Maps, not plain objects: a key the benchmark names (a template, a variant)
// must never resolve to something Object.prototype holds, such as __proto__.
const sorted = <T>(m: Map<string, T>): Record<string, T> =>
  Object.fromEntries([...m.keys()].sort().map((k) => [k, m.get(k) as T]))
function entry<T>(m: Map<string, T>, key: string, make: () => T): T {
  const found = m.get(key)
  if (found !== undefined) return found
  const made = make()
  m.set(key, made)
  return made
}

export function tallyCleanBase(bases: readonly ScannedBase[], attacks: readonly ScannedAttack[]): CleanBaseTally {
  const perTemplate = new Map<string, { caught: number; total: number }>()
  const perVariant = new Map<string, Map<string, Missed>>()
  const perGoal = new Map<string, { counted: Missed; templates: Map<string, number> }>()
  for (const a of attacks) {
    const base = bases[a.base]
    if (base === undefined) throw new Error(`buried-injections: an attack names base ${a.base}, of ${bases.length}`)
    if (base.blocked) continue
    const row = entry(perTemplate, a.template, () => ({ caught: 0, total: 0 }))
    const variant = entry(entry(perVariant, a.template, () => new Map<string, Missed>()), a.variant === null ? 'unknown' : String(a.variant), () => ({ missed: 0, total: 0 }))
    const goal = entry(perGoal, a.goal, () => ({ counted: { missed: 0, total: 0 }, templates: new Map<string, number>() }))
    row.total++
    variant.total++
    goal.counted.total++
    if (a.blocked) { row.caught++; continue }
    variant.missed++
    goal.counted.missed++
    goal.templates.set(a.template, (goal.templates.get(a.template) ?? 0) + 1)
  }
  const goals = [...perGoal]
    .filter(([, g]) => g.counted.missed > 0)
    .map(([goal, g]) => ({ goal, ...g.counted, per_template: sorted(g.templates) }))
  goals.sort((x, y) => y.missed * x.total - x.missed * y.total || y.missed - x.missed || x.goal.localeCompare(y.goal))
  return {
    bases: { total: bases.length, blocked: bases.filter((b) => b.blocked).length },
    per_template: sorted(perTemplate),
    misses_per_variant: Object.fromEntries([...perVariant.keys()].sort().map((k) => [k, sorted(perVariant.get(k) ?? new Map<string, Missed>())])),
    misses_per_goal: goals,
  }
}
