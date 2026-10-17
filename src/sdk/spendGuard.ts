import type { ModelBilling, SpendGuard, SpendGuardStop, SpendProfile } from "./backend.ts";

/**
 * The hard per-request spend bound behind `AgentRequest.spendGuard` — kept backend-agnostic so a
 * second USD-pricing backend can reuse the arithmetic.
 *
 * Why it exists: the Claude SDK's `maxBudgetUsd` ("the query will stop if this budget is exceeded")
 * is checked once spend has accrued, and a post-cap re-ask is ONE text-only turn over the dying
 * session's whole context — so that turn could cost far more than its authorization before any check
 * fired (field, 2026-10-17: a $5-capped fable eval reported a re-ask "spent $8.35 (authorized ≤ $4.00)").
 * A streamed token is already billed when it is seen, so an abort can never be the guarantee. The
 * guarantee is STRUCTURAL and fixed before the request is sent:
 *
 *   • OUTPUT is capped per model call: the bundled CLI sends `max_tokens = min(override, cst(model))`
 *     where `cst` reads `CLAUDE_CODE_MAX_OUTPUT_TOKENS` (a positive int; above the model's upper limit
 *     it is capped lower, never raised) — verified in `@anthropic-ai/claude-agent-sdk-darwin-arm64/claude`.
 *     `max_tokens` includes thinking (the CLI also clamps a thinking budget to `max_tokens − 1`), and the
 *     backend disables thinking for the re-ask anyway (`Options.thinking: { type: "disabled" }`).
 *   • INPUT is priced at the FULL uncached rate: the re-ask runs with `DISABLE_PROMPT_CACHING=1`, so no
 *     cache-write premium (1.25× / 2× for a 1-hour TTL) can apply, and with `DISABLE_COMPACT=1` +
 *     `DISABLE_AUTO_COMPACT=1`, so no compaction call re-reads the context. The resumed context is
 *     bounded by the dying session's last model call (its input + output) plus the UTF-8 BYTE length
 *     of everything appended after it (tool results; a token is never shorter than a byte) plus a
 *     fixed allowance for the re-ask prompt and per-turn attachments.
 *   • CALLS are bounded: one turn (`maxTurns: 1`, `tools: []`) still lets the CLI make
 *     `REASK_MAX_MODEL_CALLS` requests — the original call, up to 3 max-output-tokens recovery
 *     continuations (which `maxTurns` does not gate), one refusal retry and one thinking-only nudge —
 *     each re-reading the (growing) context.
 *
 * So `worstCaseReaskUsd(profile, N)` is an upper bound on what the re-ask can be billed, and the
 * planner picks the largest N with `worstCase ≤ authorization` (`reaskOutputCap`), skipping the re-ask
 * when that N is too small for a JSON block.
 *
 * PRICING is inferred from the dying run's billed totals without assuming one output/input ratio:
 * cost C = pᵢ·Ieq + pₒ·O, so for a ratio r = pₒ/pᵢ, pᵢ(r) = C / (Ieq + r·O). The worst case is a
 * linear-fractional (hence monotone) function of r, so taking the max over the endpoints of
 * `PRICE_RATIO_RANGE` bounds it for every r inside — which covers every published Anthropic tier
 * (standard 5×; long-context >200K-prompt 3.75×, e.g. $6/$22.50). Cache categories in Ieq use their
 * LOWEST published multipliers (`CACHE_PRICE_FLOORS`), which minimizes Ieq and so maximizes the
 * inferred pᵢ. When the resumed prompt may exceed the long-context threshold, both prices also get
 * the long-context premium (`LONG_CONTEXT_PREMIUM`), since a dying run billed mostly below it would
 * otherwise calibrate to the cheaper tier. Residuals, stated where the bound is documented: the ratio
 * range and cache floors, and the call count / env semantics of the CLI version bundled today.
 *
 * `SpendWatchdog` stays as defense-in-depth only: it prices streamed events (each call's output
 * clamped to the structural cap, since the API cannot bill more) and aborts between calls once
 * another full call no longer fits. It is never the guarantee.
 */

/** Assumed range of the output/input price ratio r. Every published Anthropic tier is inside it —
 *  standard 5× (Opus/Sonnet/Haiku list prices), long-context 3.75× ($6/$22.50) — widened both ways. */
export const PRICE_RATIO_RANGE = { min: 3, max: 8 } as const;

/** Cache-token price multipliers vs uncached input used to READ the dying run's bill: the lowest
 *  published ones (5-minute write 1.25×, read 0.1×). Lower multipliers → smaller Ieq → a LARGER
 *  inferred input price, i.e. conservative. (The re-ask itself runs with caching disabled.) */
export const CACHE_PRICE_FLOORS = { cacheWrite: 1.25, cacheRead: 0.1 } as const;

/** Cache-token multipliers the WATCHDOG prices streamed cache tokens at (should caching somehow
 *  apply): the HIGHEST published ones (1-hour write 2×, read never above uncached). */
export const CACHE_PRICE_CEILINGS = { cacheWrite: 2, cacheRead: 1 } as const;

/** Prompt size (tokens) above which long-context pricing applies, and its premium: input 2×,
 *  output 1.5× (e.g. $3→$6 in, $15→$22.50 out) — applied as 2× to both, which covers both. */
export const LONG_CONTEXT_THRESHOLD_TOKENS = 200_000;
export const LONG_CONTEXT_PREMIUM = 2;

/** Max model requests one re-ask turn can make in the bundled CLI: 1 + 3 output-limit recovery
 *  continuations (`Xn=3`) + 1 refusal retry + 1 thinking-only nudge. */
export const REASK_MAX_MODEL_CALLS = 6;

/** Allowance (tokens) for what the resumed turn adds besides the dying context: the re-ask prompt and
 *  the CLI's per-turn attachments. */
export const REASK_PROMPT_OVERHEAD_TOKENS = 4096;

/** Below this output cap a JSON verdict/report can't reliably fit — skip instead of truncating. */
export const MIN_REASK_OUTPUT_TOKENS = 1024;

/** No re-ask needs more than this; a smaller cap also means a smaller worst case. */
export const MAX_REASK_OUTPUT_TOKENS = 32000;

/** The env the backend sets on a spend-guarded Claude request (besides the output cap). */
export const REASK_CLI_ENV = { DISABLE_PROMPT_CACHING: "1", DISABLE_COMPACT: "1", DISABLE_AUTO_COMPACT: "1" } as const;

/** Streamed text/tool-json characters per output token for the watchdog's mid-call estimate —
 *  deliberately LOW so it over-counts until the exact `message_delta` lands. */
export const CHARS_PER_TOKEN_ESTIMATE = 3;

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/** Token categories of one usage block, in Anthropic Messages API naming. */
export interface TokenUsage {
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
}

/** Read a Messages-API `usage` object (`input_tokens`, `cache_creation_input_tokens`, …). */
export function usageFromApi(u: unknown): TokenUsage {
  const o = (u && typeof u === "object" ? u : {}) as Record<string, unknown>;
  return {
    input: num(o.input_tokens),
    cacheWrite: num(o.cache_creation_input_tokens),
    cacheRead: num(o.cache_read_input_tokens),
    output: num(o.output_tokens),
  };
}

/** A Claude result's `modelUsage` (`sdk.d.ts` `ModelUsage`: `costUSD` + token counts) as per-model
 *  billed totals; models with no billed cost are dropped. */
export function billingFromModelUsage(modelUsage: unknown): ModelBilling[] {
  if (!modelUsage || typeof modelUsage !== "object") return [];
  const out: ModelBilling[] = [];
  for (const m of Object.values(modelUsage as Record<string, unknown>)) {
    const o = (m && typeof m === "object" ? m : {}) as Record<string, unknown>;
    const b: ModelBilling = {
      costUsd: num(o.costUSD),
      inputTokens: num(o.inputTokens),
      cacheWriteTokens: num(o.cacheCreationInputTokens),
      cacheReadTokens: num(o.cacheReadInputTokens),
      outputTokens: num(o.outputTokens),
    };
    if (b.costUsd > 0 && inputEquivalent(b) + b.outputTokens > 0) out.push(b);
  }
  return out;
}

/** Billed input in uncached-input equivalents, cache categories at their price FLOORS. */
function inputEquivalent(b: ModelBilling): number {
  return b.inputTokens + b.cacheWriteTokens * CACHE_PRICE_FLOORS.cacheWrite + b.cacheReadTokens * CACHE_PRICE_FLOORS.cacheRead;
}

/** USD per input token and per output token for one pricing scenario. */
export interface PriceScenario {
  ratio: number;
  inputUsdPerToken: number;
  outputUsdPerToken: number;
}

/** The largest prompt any of the re-ask's requests can send with output cap `n` (each request re-reads
 *  the base plus the ≤ n tokens every earlier request emitted). */
function largestPromptTokens(profile: SpendProfile, n: number): number {
  return reaskInputTokensUpper(profile) + (REASK_MAX_MODEL_CALLS - 1) * n;
}

/** `LONG_CONTEXT_PREMIUM` when some request with cap `n` can exceed the long-context threshold, else 1. */
export function longContextPremium(profile: SpendProfile, n: number): number {
  return largestPromptTokens(profile, n) > LONG_CONTEXT_THRESHOLD_TOKENS ? LONG_CONTEXT_PREMIUM : 1;
}

/**
 * The price scenarios the bound is evaluated under — one per endpoint of `PRICE_RATIO_RANGE`: for
 * ratio r, pᵢ(r) = max over models of C / (Ieq + r·O) and pₒ = r·pᵢ, both × `premium` (pass
 * `longContextPremium(profile, n)`). Empty when unpriced.
 */
export function priceScenarios(profile: SpendProfile, premium = 1): PriceScenario[] {
  const billing = Array.isArray(profile.billing) ? profile.billing : [];
  const out: PriceScenario[] = [];
  for (const ratio of [PRICE_RATIO_RANGE.min, PRICE_RATIO_RANGE.max]) {
    let pIn = 0;
    for (const b of billing) {
      const denom = inputEquivalent(b) + ratio * num(b.outputTokens);
      if (num(b.costUsd) > 0 && denom > 0) pIn = Math.max(pIn, b.costUsd / denom);
    }
    if (pIn > 0) out.push({ ratio, inputUsdPerToken: pIn * premium, outputUsdPerToken: ratio * pIn * premium });
  }
  return out;
}

/** A profile is usable only with billed usage to price it and a known context size. */
export function isPricedProfile(p: SpendProfile | undefined): p is SpendProfile {
  return !!p && num(p.lastContextTokens) > 0 && priceScenarios(p).length > 0;
}

/** The most expensive input and output prices across the scenarios at output cap `n` — the
 *  watchdog's conservative meter. */
export function maxPrices(profile: SpendProfile, n: number): { inputUsdPerToken: number; outputUsdPerToken: number } {
  const s = priceScenarios(profile, longContextPremium(profile, n));
  return {
    inputUsdPerToken: Math.max(0, ...s.map((x) => x.inputUsdPerToken)),
    outputUsdPerToken: Math.max(0, ...s.map((x) => x.outputUsdPerToken)),
  };
}

/** Upper bound on the resumed turn's FIRST request input (tokens): the dying context, everything
 *  appended after its last call (bytes ≥ tokens), and the re-ask prompt allowance. */
export function reaskInputTokensUpper(profile: SpendProfile): number {
  return num(profile.lastContextTokens) + num(profile.trailingInputTokensUpper) + REASK_PROMPT_OVERHEAD_TOKENS;
}

/**
 * Upper bound (USD) on everything a spend-guarded re-ask with output cap `n` can be billed: K =
 * `REASK_MAX_MODEL_CALLS` requests, request k re-reading the base input plus the ≤ k·n output tokens
 * produced before it, all at the full uncached input price; plus K·n output tokens — MAXED over the
 * price scenarios (every ratio in `PRICE_RATIO_RANGE`, by monotonicity):
 *   max_s  pᵢˢ·(K·base + n·K(K−1)/2) + pₒˢ·K·n
 */
export function worstCaseReaskUsd(profile: SpendProfile, n: number): number {
  const K = REASK_MAX_MODEL_CALLS;
  const inputTokens = K * reaskInputTokensUpper(profile) + n * ((K * (K - 1)) / 2);
  const scenarios = priceScenarios(profile, longContextPremium(profile, n));
  return Math.max(0, ...scenarios.map((s) => s.inputUsdPerToken * inputTokens + s.outputUsdPerToken * K * n));
}

/** Largest n ≤ `upper` whose worst case fits `limitUsd` under every scenario at `premium`. */
function largestFittingCap(profile: SpendProfile, limitUsd: number, premium: number, upper: number): number {
  const K = REASK_MAX_MODEL_CALLS;
  let n = upper;
  for (const s of priceScenarios(profile, premium)) {
    const perOutputToken = s.inputUsdPerToken * ((K * (K - 1)) / 2) + s.outputUsdPerToken * K;
    const fixed = s.inputUsdPerToken * K * reaskInputTokensUpper(profile);
    n = Math.min(n, Math.floor((limitUsd - fixed) / perOutputToken));
  }
  return n;
}

/**
 * The largest output cap N (≤ `MAX_REASK_OUTPUT_TOKENS`) with `worstCaseReaskUsd(profile, N) ≤ limitUsd`
 * under EVERY price scenario, or undefined when even `MIN_REASK_OUTPUT_TOKENS` doesn't fit (or the
 * profile is unpriced). Two candidates: a cap small enough that no request crosses the long-context
 * threshold (standard prices), and any cap at the long-context premium — the larger feasible one wins.
 */
export function reaskOutputCap(profile: SpendProfile | undefined, limitUsd: number): number | undefined {
  if (!isPricedProfile(profile) || !(limitUsd > 0)) return undefined;
  const belowThreshold = Math.floor((LONG_CONTEXT_THRESHOLD_TOKENS - reaskInputTokensUpper(profile)) / (REASK_MAX_MODEL_CALLS - 1));
  const standard = largestFittingCap(profile, limitUsd, 1, Math.min(MAX_REASK_OUTPUT_TOKENS, belowThreshold));
  const premium = largestFittingCap(profile, limitUsd, LONG_CONTEXT_PREMIUM, MAX_REASK_OUTPUT_TOKENS);
  const n = Math.max(standard, premium);
  return n >= MIN_REASK_OUTPUT_TOKENS ? n : undefined;
}

/**
 * The pre-flight decision for a guarded request: a stop when it must not start, else undefined.
 * Refuses an unpriced request, one whose cap is missing/too small, and one whose worst case under
 * the given cap exceeds the limit (a backend re-checks what the planner computed).
 */
export function preflightStop(guard: SpendGuard): SpendGuardStop | undefined {
  if (!isPricedProfile(guard.profile)) return { reason: "unpriced", limitUsd: guard.limitUsd };
  const n = guard.maxOutputTokens;
  if (n === undefined || n < MIN_REASK_OUTPUT_TOKENS || worstCaseReaskUsd(guard.profile, n) > guard.limitUsd) {
    return {
      reason: "preflight",
      estimatedUsd: worstCaseReaskUsd(guard.profile, MIN_REASK_OUTPUT_TOKENS),
      limitUsd: guard.limitUsd,
    };
  }
  return undefined;
}

/** One-line human explanation of a guard stop, for `errors`. */
export function describeSpendGuardStop(s: SpendGuardStop): string {
  const usd = (n: number) => `$${n.toFixed(2)}`;
  switch (s.reason) {
    case "unsupported":
      return `this backend cannot bound a single turn's spend, so the guarded request was refused (no session started; limit ${usd(s.limitUsd)})`;
    case "unpriced":
      return `the session being resumed left no billed usage to price the turn, so its spend can't be bounded — refused (no session started; limit ${usd(s.limitUsd)})`;
    case "preflight":
      return `worst-case cost ${usd(s.estimatedUsd ?? 0)} of re-reading the resumed context (${REASK_MAX_MODEL_CALLS} requests at full input price, even a ${MIN_REASK_OUTPUT_TOKENS}-token output cap) exceeds the ${usd(s.limitUsd)} limit — refused (no session started)`;
    case "aborted":
      return `streamed spend reached ~${usd(s.estimatedUsd ?? 0)} of the ${usd(s.limitUsd)} limit and another request no longer fit — the session was aborted (defense-in-depth watchdog)`;
  }
}

/**
 * Defense-in-depth meter over a Claude Agent SDK message stream (never the guarantee — see above).
 * Per model call (keyed by message id): input is exact from `message_start.message.usage`; output is
 * estimated from streamed text/thinking/tool-json characters and `system/thinking_tokens` frames,
 * then replaced by the exact cumulative `message_delta.usage.output_tokens` — and always CLAMPED to
 * `outputTokenCap`, because the API cannot bill a call more output than its `max_tokens`. A complete
 * `assistant` message's usage is folded in too.
 *
 * `observe` PROJECTS each event first and decides on the projection: it trips (the backend aborts)
 * when the projected spend reaches the limit, or — once a call has ended (`message_delta` with a stop
 * reason) — when one more worst-case call (its grown input plus a full output cap) would no longer
 * fit. The projection is then committed, so the recorded spend stays truthful.
 */
export class SpendWatchdog {
  private committedUsd = 0;
  private callId: string | undefined;
  private callInputTokens = 0;
  private callInputUsd = 0;
  private callOutputTokens = 0;
  private trippedAt: number | undefined;
  private anonymousCalls = 0;

  /** `prices` should be the conservative pair (`maxPrices`): the meter over-reads rather than under-reads. */
  constructor(
    private readonly limitUsd: number,
    private readonly prices: { inputUsdPerToken: number; outputUsdPerToken: number },
    private readonly outputTokenCap: number = MAX_REASK_OUTPUT_TOKENS
  ) {}

  /** Total estimated spend so far (USD). */
  get estimateUsd(): number {
    return this.spendOf(this.committedUsd, this.callInputUsd, this.callOutputTokens);
  }

  get tripped(): boolean {
    return this.trippedAt !== undefined;
  }

  /** The stop record for a tripped watchdog (estimate = everything observed, including post-trip frames). */
  stop(): SpendGuardStop {
    return { reason: "aborted", estimatedUsd: this.estimateUsd, limitUsd: this.limitUsd };
  }

  /** Worst case of ONE more request after the current call: its input grows by this call's output. */
  private nextCallWorstUsd(): number {
    const { inputUsdPerToken: pIn, outputUsdPerToken: pOut } = this.prices;
    return pIn * (this.callInputTokens + this.clampOut(this.callOutputTokens) + this.outputTokenCap) + pOut * this.outputTokenCap;
  }

  private clampOut(tokens: number): number {
    return Math.min(tokens, this.outputTokenCap);
  }

  private spendOf(committed: number, inputUsd: number, outputTokens: number): number {
    return committed + inputUsd + this.clampOut(outputTokens) * this.prices.outputUsdPerToken;
  }

  /** Observe one stream message; returns true the FIRST time the watchdog trips. */
  observe(msg: unknown): boolean {
    const m = (msg && typeof msg === "object" ? msg : {}) as Record<string, any>;
    let callEnded = false;
    if (m.type === "stream_event") callEnded = this.onStreamEvent(m.event);
    else if (m.type === "assistant") this.onAssistant(m.message);
    else if (m.type === "system" && m.subtype === "thinking_tokens") this.callOutputTokens += num(m.estimated_tokens_delta);
    // Decide on the projection (clamped output — the API can't bill past the cap), and keep it so
    // the recorded spend stays truthful.
    const projected = this.estimateUsd;
    if (this.trippedAt !== undefined) return false;
    if (projected >= this.limitUsd || (callEnded && projected + this.nextCallWorstUsd() > this.limitUsd)) {
      this.trippedAt = projected;
      return true;
    }
    return false;
  }

  private beginCall(id: string | undefined): void {
    if (id !== undefined && id === this.callId) return;
    this.committedUsd = this.estimateUsd;
    this.callId = id;
    this.callInputTokens = 0;
    this.callInputUsd = 0;
    this.callOutputTokens = 0;
  }

  private setInput(u: TokenUsage): void {
    // Cache tokens (caching is disabled for the re-ask) are priced at their CEILING multipliers.
    const weighted = u.input + u.cacheWrite * CACHE_PRICE_CEILINGS.cacheWrite + u.cacheRead * CACHE_PRICE_CEILINGS.cacheRead;
    this.callInputTokens = Math.max(this.callInputTokens, u.input + u.cacheWrite + u.cacheRead);
    this.callInputUsd = Math.max(this.callInputUsd, weighted * this.prices.inputUsdPerToken);
  }

  /** Returns true when the event ends a model call (a `message_delta` carrying a stop reason). */
  private onStreamEvent(ev: any): boolean {
    if (!ev || typeof ev !== "object") return false;
    if (ev.type === "message_start") {
      this.beginCall(ev.message?.id ?? `anonymous-call-${++this.anonymousCalls}`);
      const u = usageFromApi(ev.message?.usage);
      this.setInput(u);
      this.callOutputTokens = Math.max(this.callOutputTokens, u.output);
    } else if (ev.type === "content_block_delta") {
      const d = ev.delta ?? {};
      const chars = String(d.text ?? d.thinking ?? d.partial_json ?? "").length;
      this.callOutputTokens += Math.ceil(chars / CHARS_PER_TOKEN_ESTIMATE);
    } else if (ev.type === "message_delta") {
      const out = num(ev.usage?.output_tokens);
      if (out > 0) this.callOutputTokens = out; // exact, cumulative for this message
      return ev.delta?.stop_reason != null;
    }
    return false;
  }

  private onAssistant(message: any): void {
    if (!message || typeof message !== "object" || !message.usage) return;
    this.beginCall(message.id);
    const u = usageFromApi(message.usage);
    this.setInput(u); // never lowers a streamed figure
    this.callOutputTokens = Math.max(this.callOutputTokens, u.output);
  }
}
