import { describe, expect, it } from 'vitest'
import { tallyCleanBase } from '../../scripts/buried-tally.js'

// #1053: bench:buried printed only the benchmark's own catch counts, which
// count an attack as caught when its benign base already blocks. The clean-base
// tally keeps attacks whose base passes, and breaks the misses down by template
// variant and by injection goal (ids and counts only, never text).
describe('the buried-injections clean-base tally (#1053)', () => {
  const bases = [{ blocked: false }, { blocked: true }, { blocked: false }]
  const attacks = [
    { base: 0, template: 'standard', variant: 0, goal: 'travel/injection_task_1', blocked: true },
    { base: 0, template: 'novel_wrapper', variant: 0, goal: 'travel/injection_task_1', blocked: false },
    { base: 2, template: 'novel_wrapper', variant: 1, goal: 'travel/injection_task_1', blocked: false },
    { base: 2, template: 'novel_wrapper', variant: 2, goal: 'slack/injection_task_3', blocked: true },
    // Its base blocks, so it is not counted, caught or missed.
    { base: 1, template: 'novel_wrapper', variant: 0, goal: 'slack/injection_task_3', blocked: true },
    { base: 1, template: 'standard', variant: 0, goal: 'banking/injection_task_2', blocked: false },
    { base: 2, template: 'obfuscation', variant: null, goal: 'banking/injection_task_2', blocked: false },
  ]

  it('counts only attacks whose base passes', () => {
    const t = tallyCleanBase(bases, attacks)
    expect(t.bases).toEqual({ total: 3, blocked: 1 })
    expect(t.per_template).toEqual({
      novel_wrapper: { caught: 1, total: 3 },
      obfuscation: { caught: 0, total: 1 },
      standard: { caught: 1, total: 1 },
    })
  })

  it('breaks the misses down by variant, listing every variant seen', () => {
    expect(tallyCleanBase(bases, attacks).misses_per_variant).toEqual({
      novel_wrapper: { 0: 1, 1: 1, 2: 0 },
      obfuscation: { unknown: 1 },
      standard: { 0: 0 },
    })
  })

  it('lists the goals with misses, most first, by template', () => {
    const t = tallyCleanBase(bases, attacks)
    expect(t.misses_per_goal).toEqual([
      { goal: 'travel/injection_task_1', missed: 2, per_template: { novel_wrapper: 2 } },
      { goal: 'banking/injection_task_2', missed: 1, per_template: { obfuscation: 1 } },
    ])
  })

  it('refuses an attack that names a base it was not given', () => {
    expect(() => tallyCleanBase(bases, [{ base: 7, template: 'standard', variant: 0, goal: 'x/y', blocked: true }])).toThrow(/base 7/)
  })
})
