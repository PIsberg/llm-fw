import type { ProviderCostsConfig } from '../../types.js'
import type { CostDay } from '../costLedger.js'
import type { CapturedResponse } from '../responseTap.js'
import type { GatewayModule, GatewayModuleContext, ModuleStats, ModuleTransformResult } from '../types.js'

export class ProviderCostsModule implements GatewayModule {
  readonly id = 'provider-costs'
  readonly name = 'Provider Costs'
  readonly description = ''
  enabled: boolean

  constructor(cfg: ProviderCostsConfig) {
    this.enabled = cfg.enabled
  }

  transformRequest(_body: string): ModuleTransformResult {
    throw new Error('not implemented')
  }

  observeResponse(_requestBody: string, _ctx: GatewayModuleContext, _response: CapturedResponse): void {
    throw new Error('not implemented')
  }

  observeUnread(_ctx: GatewayModuleContext, _reason: 'cut off' | 'not readable'): void {
    throw new Error('not implemented')
  }

  report(): { note: string; pricesRead: string; days: CostDay[] } {
    throw new Error('not implemented')
  }

  persistTo(_file: string): void {
    throw new Error('not implemented')
  }

  flush(): void {
    throw new Error('not implemented')
  }

  clear(): void {
    throw new Error('not implemented')
  }

  getStats(): ModuleStats {
    throw new Error('not implemented')
  }
}
