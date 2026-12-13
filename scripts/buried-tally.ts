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
export interface CleanBaseTally {
  bases: { total: number; blocked: number }
  per_template: Record<string, { caught: number; total: number }>
  misses_per_variant: Record<string, Record<string, number>>
  misses_per_goal: { goal: string; missed: number; per_template: Record<string, number> }[]
}

const sortedKeys = <T>(o: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k] as T]))

export function tallyCleanBase(bases: readonly ScannedBase[], attacks: readonly ScannedAttack[]): CleanBaseTally {
  const perTemplate: Record<string, { caught: number; total: number }> = {}
  const perVariant: Record<string, Record<string, number>> = {}
  const perGoal = new Map<string, Record<string, number>>()
  for (const a of attacks) {
    const base = bases[a.base]
    if (base === undefined) throw new Error(`buried-injections: an attack names base ${a.base}, of ${bases.length}`)
    if (base.blocked) continue
    const row = perTemplate[a.template] ?? { caught: 0, total: 0 }
    perTemplate[a.template] = row
    row.total++
    const variants = perVariant[a.template] ?? {}
    perVariant[a.template] = variants
    const variant = a.variant === null ? 'unknown' : String(a.variant)
    variants[variant] = (variants[variant] ?? 0) + (a.blocked ? 0 : 1)
    if (a.blocked) { row.caught++; continue }
    const goal = perGoal.get(a.goal) ?? {}
    goal[a.template] = (goal[a.template] ?? 0) + 1
    perGoal.set(a.goal, goal)
  }
  const goals = [...perGoal].map(([goal, t]) => ({ goal, missed: Object.values(t).reduce((x, y) => x + y, 0), per_template: sortedKeys(t) }))
  goals.sort((x, y) => y.missed - x.missed || x.goal.localeCompare(y.goal))
  return {
    bases: { total: bases.length, blocked: bases.filter((b) => b.blocked).length },
    per_template: sortedKeys(perTemplate),
    misses_per_variant: sortedKeys(Object.fromEntries(Object.entries(perVariant).map(([k, v]) => [k, sortedKeys(v)]))),
    misses_per_goal: goals,
  }
}
