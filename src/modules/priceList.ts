import type { PriceSource } from './prices.js'

// The published list prices of the providers that sell their own models, at the
// standard rate, in the form of specs/001-provider-usage-cost/contracts/price-entry.md.
// A model is left out where its page gives no API name (Mistral 7B, Magistral)
// or one price for text and another for video in a single count (Gemini Omni),
// and audio, image and live models are: "no price" is right where a guess is not.
// To bring the list up to date, read each page again and set its `read` day.

/** DeepSeek charges double Monday to Friday, 01:00-04:00 and 06:00-10:00 UTC. */
function deepSeekTier(at: Date): string | undefined {
  const weekday = at.getUTCDay() >= 1 && at.getUTCDay() <= 5
  const hour = at.getUTCHours()
  return weekday && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10)) ? 'peak' : undefined
}

export const SHIPPED_PRICES: readonly PriceSource[] = [
  {
    provider: 'OpenAI', source: 'https://developers.openai.com/api/docs/pricing.md', read: '2026-12-25',
    prices: [
      'openai/gpt-6.3-astra input=8 cacheRead=0.4 cacheWrite=10 cacheWriteLong=20 output=40 above=272000 input=16 cacheRead=0.8 cacheWrite=20 cacheWriteLong=40 output=60',
      'openai/gpt-6.2-sol input=2 cacheRead=0.1 cacheWrite=2.5 cacheWriteLong=5 output=10 above=272000 input=4 cacheRead=0.2 cacheWrite=5 cacheWriteLong=10 output=15',
      'openai/gpt-6.1-terra input=1 cacheRead=0.05 cacheWrite=1.25 cacheWriteLong=2.5 output=5 above=272000 input=2 cacheRead=0.1 cacheWrite=2.5 cacheWriteLong=5 output=7.5',
      'openai/gpt-6-luna input=0.1 cacheRead=0.01 cacheWrite=0.125 cacheWriteLong=0.25 output=0.5 above=272000 input=0.2 cacheRead=0.02 cacheWrite=0.25 cacheWriteLong=0.5 output=0.75',
      'openai/gpt-6.2-astra input=8 cacheRead=0.4 cacheWrite=10 cacheWriteLong=20 output=40 above=272000 input=16 cacheRead=0.8 cacheWrite=20 cacheWriteLong=40 output=60',
      'openai/gpt-6-astra input=10 cacheRead=1 cacheWrite=12.5 cacheWriteLong=25 output=50 above=272000 input=20 cacheRead=2 cacheWrite=25 cacheWriteLong=50 output=75',
      'openai/gpt-6.1-sol input=2 cacheRead=0.1 cacheWrite=2.5 cacheWriteLong=5 output=10 above=272000 input=4 cacheRead=0.2 cacheWrite=5 cacheWriteLong=10 output=15',
      'openai/gpt-6-sol input=2 cacheRead=0.2 cacheWrite=2.5 cacheWriteLong=5 output=10 above=272000 input=4 cacheRead=0.4 cacheWrite=5 cacheWriteLong=10 output=15',
      'openai/gpt-5.6-sol input=5 cacheRead=0.5 cacheWrite=6.25 cacheWriteLong=12.5 output=30 above=272000 input=10 cacheRead=1 cacheWrite=12.5 cacheWriteLong=25 output=45',
      'openai/gpt-5.6-terra input=2 cacheRead=0.2 cacheWrite=2.5 cacheWriteLong=5 output=12 above=272000 input=4 cacheRead=0.4 cacheWrite=5 cacheWriteLong=10 output=18',
      'openai/gpt-5.6-luna input=0.2 cacheRead=0.02 cacheWrite=0.25 cacheWriteLong=0.5 output=1.2 above=272000 input=0.4 cacheRead=0.04 cacheWrite=0.5 cacheWriteLong=1 output=1.8',
      'openai/gpt-5.5 input=5 cacheRead=0.5 output=30 above=272000 input=10 cacheRead=1 output=45',
      'openai/gpt-5.5-pro input=30 output=180 above=272000 input=60 output=270',
      'openai/gpt-5.4 input=2.5 cacheRead=0.25 output=15 above=272000 input=5 cacheRead=0.5 output=22.5',
      'openai/gpt-5.4-pro input=30 output=180 above=272000 input=60 output=270',
      'openai/gpt-5.4-mini input=0.75 cacheRead=0.075 output=4.5',
      'openai/gpt-5.4-nano input=0.2 cacheRead=0.02 output=1.25',
      'openai/gpt-5.2 input=1.75 cacheRead=0.175 output=14',
      'openai/gpt-5.2-pro input=21 output=168',
      'openai/gpt-5.1 input=1.25 cacheRead=0.125 output=10',
      'openai/gpt-4.1 input=2 cacheRead=0.5 output=8',
      'openai/gpt-4.1-mini input=0.4 cacheRead=0.1 output=1.6',
      'openai/gpt-4o input=2.5 cacheRead=1.25 output=10',
      'openai/gpt-4o-mini input=0.15 cacheRead=0.075 output=0.6',
      'openai/gpt-6.2-cyber input=40 cacheRead=2 cacheWrite=50 cacheWriteLong=100 output=200 above=272000 input=80 cacheRead=4 cacheWrite=100 cacheWriteLong=200 output=300',
      'openai/gpt-6-cyber input=20 cacheRead=2 cacheWrite=25 cacheWriteLong=50 output=100 above=272000 input=40 cacheRead=4 cacheWrite=50 cacheWriteLong=100 output=150',
      'openai/gpt-5.6-cyber input=12.5 cacheRead=1.25 cacheWrite=15.625 cacheWriteLong=31.25 output=75',
      'openai/gpt-5.5-cyber-preview input=12.5 cacheRead=1.25 output=75',
      'openai/gpt-6-rosalind input=10 cacheRead=1 cacheWrite=12.5 cacheWriteLong=25 output=50 above=272000 input=20 cacheRead=2 cacheWrite=25 cacheWriteLong=50 output=75',
      'openai/gpt-rosalind-research input=5 cacheRead=0.5 output=25',
      'openai/gpt-rosalind-discovery input=5 cacheRead=0.5 output=25',
      'openai/gpt-6.3-astra-law input=8 cacheRead=0.4 cacheWrite=10 cacheWriteLong=20 output=40 above=272000 input=16 cacheRead=0.8 cacheWrite=20 cacheWriteLong=40 output=60',
      'openai/gpt-6.2-astra-law input=8 cacheRead=0.4 cacheWrite=10 cacheWriteLong=20 output=40 above=272000 input=16 cacheRead=0.8 cacheWrite=20 cacheWriteLong=40 output=60',
      'openai/gpt-6-astra-law input=10 cacheRead=1 output=50 above=272000 input=20 cacheRead=2 output=75',
      'openai/gpt-6.3-astra-healthcare input=8 cacheRead=0.4 cacheWrite=10 cacheWriteLong=20 output=40 above=272000 input=16 cacheRead=0.8 cacheWrite=20 cacheWriteLong=40 output=60',
      'openai/gpt-6.2-astra-healthcare input=8 cacheRead=0.4 cacheWrite=10 cacheWriteLong=20 output=40 above=272000 input=16 cacheRead=0.8 cacheWrite=20 cacheWriteLong=40 output=60',
      'openai/gpt-6.2-sol-healthcare input=2 cacheRead=0.1 cacheWrite=2.5 cacheWriteLong=5 output=10 above=272000 input=4 cacheRead=0.2 cacheWrite=5 cacheWriteLong=10 output=15',
      'openai/gpt-6-astra-healthcare input=10 cacheRead=1 output=50 above=272000 input=20 cacheRead=2 output=75',
      'openai/gpt-6.1-sol-healthcare input=2 cacheRead=0.1 output=10 above=272000 input=4 cacheRead=0.2 output=15',
      'openai/gpt-6.1-terra-healthcare input=1 cacheRead=0.05 cacheWrite=1.25 cacheWriteLong=2.5 output=5 above=272000 input=2 cacheRead=0.1 cacheWrite=2.5 cacheWriteLong=5 output=7.5',
      'openai/gpt-6-luna-healthcare input=0.1 cacheRead=0.01 cacheWrite=0.125 cacheWriteLong=0.25 output=0.5 above=272000 input=0.2 cacheRead=0.02 cacheWrite=0.25 cacheWriteLong=0.5 output=0.75',
      'openai/chat-latest input=5 cacheRead=0.5 output=30',
      'openai/gpt-5.3-codex input=1.75 cacheRead=0.175 output=14',
      'openai/gpt-5-search-api input=1.25 cacheRead=0.125 output=10',
    ],
  },
  {
    provider: 'Anthropic', source: 'https://platform.claude.com/docs/en/about-claude/pricing.md', read: '2026-12-25',
    prices: [
      'anthropic/claude-fable-5-2 input=8 cacheRead=0.2 cacheWrite=10 cacheWriteLong=16 output=40',
      'anthropic/claude-mythos-5-2 input=8 cacheRead=0.2 cacheWrite=10 cacheWriteLong=16 output=40',
      'anthropic/claude-fable-5-1 input=10 cacheRead=0.25 cacheWrite=12.5 cacheWriteLong=20 output=50',
      'anthropic/claude-mythos-5-1 input=10 cacheRead=0.25 cacheWrite=12.5 cacheWriteLong=20 output=50',
      'anthropic/claude-fable-5 input=10 cacheRead=1 cacheWrite=12.5 cacheWriteLong=20 output=50',
      'anthropic/claude-mythos-5 input=10 cacheRead=1 cacheWrite=12.5 cacheWriteLong=20 output=50',
      'anthropic/claude-opus-5-6 input=4 cacheRead=0.2 cacheWrite=5 cacheWriteLong=8 output=20',
      'anthropic/claude-opus-5-5 input=4 cacheRead=0.2 cacheWrite=5 cacheWriteLong=8 output=20',
      'anthropic/claude-opus-5 input=5 cacheRead=0.5 cacheWrite=6.25 cacheWriteLong=10 output=25',
      'anthropic/claude-opus-4-8 input=5 cacheRead=0.5 cacheWrite=6.25 cacheWriteLong=10 output=25',
      'anthropic/claude-opus-4-7 input=5 cacheRead=0.5 cacheWrite=6.25 cacheWriteLong=10 output=25',
      'anthropic/claude-opus-4-6 input=5 cacheRead=0.5 cacheWrite=6.25 cacheWriteLong=10 output=25',
      'anthropic/claude-opus-4-5 input=5 cacheRead=0.5 cacheWrite=6.25 cacheWriteLong=10 output=25',
      'anthropic/claude-sonnet-5-6 input=2 cacheRead=0.1 cacheWrite=2.5 cacheWriteLong=4 output=10',
      'anthropic/claude-sonnet-5-5 input=2 cacheRead=0.1 cacheWrite=2.5 cacheWriteLong=4 output=10',
      'anthropic/claude-sonnet-5 input=2 cacheRead=0.2 cacheWrite=2.5 cacheWriteLong=4 output=10',
      'anthropic/claude-sonnet-4-6 input=3 cacheRead=0.3 cacheWrite=3.75 cacheWriteLong=6 output=15',
      'anthropic/claude-haiku-5-5 input=0.1 cacheRead=0.01 cacheWrite=0.125 cacheWriteLong=0.2 output=0.5 above=100000 input=0.5 cacheRead=0.05 cacheWrite=0.625 cacheWriteLong=1 output=2.5',
      'anthropic/claude-haiku-4-5 input=1 cacheRead=0.1 cacheWrite=1.25 cacheWriteLong=2 output=5',
    ],
  },
  {
    provider: 'Google', source: 'https://ai.google.dev/gemini-api/docs/pricing.md.txt', read: '2026-12-25',
    prices: [
      'google/gemini-4-carbon input=4 cacheRead=0.2 output=20',
      'google/gemini-4-neon input=3 cacheRead=0.15 output=15',
      'google/gemini-helium input=1.5 cacheRead=0.075 output=7.5',
      'google/gemini-4-hydrogen input=1.5 cacheRead=0.075 output=7.5',
      'google/gemini-3.8-flash input=0.75 cacheRead=0.075 output=3.75',
      'google/gemini-3.8-flash from=2027-01-01 input=1.5 cacheRead=0.15 output=7.5',
      'google/gemini-3.6-flash input=0.75 cacheRead=0.075 output=3.75',
      'google/gemini-3.6-flash from=2027-01-01 input=1.5 cacheRead=0.15 output=7.5',
      'google/gemini-robotics-er-2-preview input=1 cacheRead=0.1 output=5',
      'google/gemini-robotics-er-2-preview from=2027-01-01 input=2 cacheRead=0.2 output=10',
      'google/gemini-3.5-flash-lite input=0.3 cacheRead=0.03 output=2.5',
      'google/gemini-3.1-flash-lite input=0.25 cacheRead=0.025 output=1.5',
      'google/gemini-3.1-pro-preview input=2 cacheRead=0.2 output=12 above=200000 input=4 cacheRead=0.4 output=18',
      'google/gemini-3.1-pro-preview-customtools input=2 cacheRead=0.2 output=12 above=200000 input=4 cacheRead=0.4 output=18',
      'google/gemini-3-flash-preview input=0.5 cacheRead=0.05 output=3',
      'google/gemini-2.5-flash-lite input=0.1 cacheRead=0.01 output=0.4',
      'google/gemini-decision-2 input=0.1 output=0',
      'google/gemini-decision-1 input=0.1 output=0',
    ],
  },
  {
    provider: 'Mistral', source: 'https://docs.mistral.ai/inference/pricing.md', read: '2026-12-25',
    prices: [
      'mistral/zai-glm-5-3-flash input=0.15 cacheRead=0.03 output=0.5',
      'mistral/deepseek-v4-1-flash-1017 input=0.3 cacheRead=0.007 output=1.2',
      'mistral/zai-glm-5-3 input=1.4 cacheRead=0.14 output=4.4',
      'mistral/zai-glm-5 input=1.4 cacheRead=0.14 output=4.4',
      'mistral/zai-glm-latest input=1.4 cacheRead=0.14 output=4.4',
      'mistral/mistral-small-2603 input=0.15 output=0.6',
      'mistral/mistral-small-latest input=0.15 output=0.6',
      'mistral/mistral-small-4-0-26-03 input=0.15 output=0.6',
      'mistral/mistral-large-4 input=0.7 cacheRead=0.07 output=2.1',
      'mistral/mistral-large-4-0 input=0.7 cacheRead=0.07 output=2.1',
      'mistral/mistral-large-latest input=0.7 cacheRead=0.07 output=2.1',
      'mistral/mistral-large input=0.7 cacheRead=0.07 output=2.1',
      'mistral/ministral-14b-2512 input=0.2 output=0.2',
      'mistral/ministral-14b-latest input=0.2 output=0.2',
      'mistral/ministral-3-14b-25-12 input=0.2 output=0.2',
      'mistral/ministral-8b-2512 input=0.15 output=0.15',
      'mistral/ministral-8b-latest input=0.15 output=0.15',
      'mistral/ministral-3-8b-25-12 input=0.15 output=0.15',
      'mistral/ministral-3b-2512 input=0.1 output=0.1',
      'mistral/ministral-3b-latest input=0.1 output=0.1',
      'mistral/ministral-3-3b-25-12 input=0.1 output=0.1',
      'mistral/mistral-5-nano input=0.105 cacheRead=0.0125 output=0.3',
      'mistral/mistral-5-0-nano input=0.105 cacheRead=0.0125 output=0.3',
      'mistral/mistral-5-flash input=0.21 cacheRead=0.025 output=0.6',
      'mistral/mistral-5-0-flash input=0.21 cacheRead=0.025 output=0.6',
      'mistral/zai-glm-5-4 input=1.4 cacheRead=0.18 output=4.4',
    ],
  },
  {
    provider: 'DeepSeek', source: 'https://api-docs.deepseek.com/quick_start/pricing', read: '2026-12-25', tierAt: deepSeekTier,
    prices: [
      'deepseek/deepseek-flash input=0.15 cacheRead=0.003 output=0.6',
      'deepseek/deepseek-flash tier=peak input=0.3 cacheRead=0.006 output=1.2',
      'deepseek/deepseek-v4-flash input=0.15 cacheRead=0.003 output=0.6',
      'deepseek/deepseek-v4-flash tier=peak input=0.3 cacheRead=0.006 output=1.2',
      'deepseek/deepseek-v4-flash-vision-exp input=0.15 cacheRead=0.003 output=0.6',
      'deepseek/deepseek-v4-flash-vision-exp tier=peak input=0.3 cacheRead=0.006 output=1.2',
      'deepseek/deepseek-v4-pro input=0.66 cacheRead=0.022 output=1.98',
      'deepseek/deepseek-v4-pro tier=peak input=1.32 cacheRead=0.044 output=3.96',
    ],
  },
  {
    provider: 'xAI', source: 'https://docs.x.ai/developers/pricing.md', read: '2026-12-25',
    prices: [
      'xai/grok-4.7 input=2 cacheRead=0.5 output=6 above=199999 input=4 cacheRead=1 output=12',
      'xai/grok-4.6 input=2 cacheRead=0.5 output=6 above=199999 input=4 cacheRead=1 output=12',
      'xai/grok-4.5 input=2 cacheRead=0.3 output=6 above=199999 input=4 cacheRead=0.6 output=12',
      'xai/grok-4.3 input=1.25 cacheRead=0.2 output=2.5 above=199999 input=2.5 cacheRead=0.4 output=5',
      'xai/grok-4.20-multi-agent-0309 input=1.25 cacheRead=0.2 output=2.5 above=199999 input=2.5 cacheRead=0.4 output=5',
      'xai/grok-4.20-0309-reasoning input=1.25 cacheRead=0.2 output=2.5 above=199999 input=2.5 cacheRead=0.4 output=5',
      'xai/grok-4.20-0309-non-reasoning input=1.25 cacheRead=0.2 output=2.5 above=199999 input=2.5 cacheRead=0.4 output=5',
    ],
  },
]

/** The oldest day a page of the list was read. */
export function pricesRead(): string {
  const [oldest = ''] = SHIPPED_PRICES.map(({ read }) => read).sort((a, b) => a.localeCompare(b))
  return oldest
}
