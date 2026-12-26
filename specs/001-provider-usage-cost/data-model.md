# Data model: Provider Costs

- **Daily figures** and the file that keeps them: contracts/provider-costs.md (Saved figures, API). Kept by
  `CostLedger` (`src/modules/costLedger.ts`).
- **Price**, a parsed price entry, and **PriceSource**, one provider's shipped list: their fields are in T005,
  their meaning in contracts/price-entry.md.

The cost is worked out when the answer is measured and only the amount is saved, so FR-014 needs nothing more.
