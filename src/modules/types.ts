import type { PayloadParser, ModuleEvent } from '../types.js'
import type { CapturedResponse } from './responseTap.js'

export interface GatewayModuleContext {
  target: string;
  method: string;
  path: string;
  isLlmRequest: boolean;
  parser: PayloadParser | null;
  sessionKey?: string | undefined;
  tenant?: string | undefined;
  /** Observe mode: the caller forwards the original body whatever the module
   *  returns, so any event it emits should say the change was not applied. */
  dryRun?: boolean | undefined;
  /** The client's request headers, for modules that key on credentials. */
  headers?: Record<string, string | string[] | undefined> | undefined;
  /** The URL as the client sent it, query included: a credential can ride in `?key=`. */
  url?: string | undefined;
  /**
   * Set by the stream usage reporter when it asked for usage the client did
   * not: the listener then drops the usage-only chunk from the stream the
   * client receives, after the response tap has seen it (#421).
   */
  stripStreamUsage?: boolean | undefined;
}

/** A response a module serves in place of the provider's. */
export interface ModuleResponse {
  response: CapturedResponse;
  events?: ModuleEvent[];
}

export interface ModuleTransformResult {
  body: string;
  modified: boolean;
  metadata?: Record<string, unknown>;
  events?: ModuleEvent[];
  /**
   * Request headers to set on the upstream call, lower-case names, each
   * value replacing the client's. The proxy and the gateway apply them with
   * the body; under observe mode neither is applied. A module that appends
   * to a header (a beta list) builds the whole value from `ctx.headers`.
   */
  headers?: Record<string, string>;
}

export interface ModuleStats {
  id: string;
  name: string;
  enabled: boolean;
  totalInvocations: number;
  tokensOriginal: number;
  tokensPruned: number;
  tokensSaved: number;
  percentSaved: number;
  recentEvents: ModuleEvent[];
  /** Replaces the default savings KPIs on the module's dashboard card. */
  kpis?: Array<{ key: string; label: string; value: number | string }>;
  /** One line of text under the KPIs, for findings a number cannot carry. */
  detail?: string;
  /**
   * A change the card offers as one click: a `POST /api/modules` with the
   * target module's id, its switch and options, sent after a second click.
   */
  action?: ModuleAction;
  /** Tables under the KPIs, for figures with a row each. */
  tables?: ModuleTable[];
  /** Where the card's Clear figures button sends its DELETE, after a second click. */
  clearPath?: string;
}

/** A table of a module's card, as it is shown: every cell is text. */
export interface ModuleTable {
  title: string;
  columns: string[];
  rows: string[][];
  /** Lines under the table. */
  notes: string[];
}

export interface ModuleAction {
  label: string;
  /** The module the change is posted to. */
  module: string;
  enabled?: boolean;
  options: Record<string, unknown>;
}

export interface GatewayModule {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  enabled: boolean;

  /** Transform request body prior to upstream dispatch. */
  transformRequest(
    body: string,
    ctx: GatewayModuleContext
  ): Promise<ModuleTransformResult> | ModuleTransformResult;

  /**
   * See the complete response to a request the pipeline forwarded, as the
   * client received it. `requestBody` is the body that went upstream, after
   * every later module and DLP redaction, so it need not match what this
   * module returned; `ctx` is the same object `transformRequest` got for this
   * request, the key to tie the response to state the module kept. Not
   * called when the response was larger than the capture cap or did not
   * arrive whole: see observeUnread. The client has the response already.
   */
  observeResponse?(requestBody: string, ctx: GatewayModuleContext, response: CapturedResponse): void;

  /**
   * Told of a successful answer observeResponse cannot get: one that broke
   * off or that the client left, or one larger than the capture cap.
   */
  observeUnread?(ctx: GatewayModuleContext, reason: 'cut off' | 'not readable'): void;

  /**
   * Answer the request without contacting the provider. Asked after
   * detection has passed the request, with the body that would go upstream;
   * undefined means forward it.
   */
  respond?(requestBody: string, ctx: GatewayModuleContext): ModuleResponse | undefined;

  /**
   * Called after detection withheld a tool result from the request, with the
   * body detection returned. A module that rewrote a part of the request into
   * a reference to that withheld text undoes it here, so the reference does
   * not lead the model to a notice. Returns the body to scan again, or
   * undefined when there is nothing to restore (#708).
   */
  restoreWithheld?(body: string, ctx: GatewayModuleContext): string | undefined;

  /** Return live statistics for dashboard telemetry. */
  getStats(): ModuleStats;

  /** Reset in-memory statistics. */
  resetStats?(): void;

  /** Release processes, timers or handles the module holds; called on shutdown. */
  close?(): void;
}
