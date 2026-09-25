/**
 * Captcha circuit breaker: fail fast while gated instead of hammering hh.ru.
 */
import {
  accessErrorFrom403,
  formatCaptchaMessage,
  HhAccessError,
  parseHhErrorBody,
} from "./hhErrors.js";
import { readSharedBreaker, writeSharedBreaker } from "./resumeBudget.js";

export type BreakerState = "closed" | "open" | "half-open";

export interface CaptchaBreakerHealth {
  state: BreakerState;
  openedAt?: number;
  cooldownMs?: number;
  failures?: number;
  retryAfterS?: number;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw == null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

function parseRetryLadder(env: NodeJS.ProcessEnv): number[] {
  const raw = env.HH_CAPTCHA_RETRY_S?.trim();
  if (!raw) return [45, 120, 300];
  const parts = raw
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n >= 0);
  return parts.length ? parts.map((n) => Math.floor(n)) : [45, 120, 300];
}

interface InternalState {
  state: BreakerState;
  openedAt: number;
  cooldownMs: number;
  failures: number;
  halfOpenInFlight: boolean;
}

let state: InternalState = {
  state: "closed",
  openedAt: 0,
  cooldownMs: 0,
  failures: 0,
  halfOpenInFlight: false,
};

function baseCooldown(env: NodeJS.ProcessEnv): number {
  return parsePositiveInt(env.HH_CAPTCHA_COOLDOWN_MS, 60_000);
}

function maxCooldown(env: NodeJS.ProcessEnv): number {
  return parsePositiveInt(env.HH_CAPTCHA_COOLDOWN_MAX_MS, 600_000);
}

function syncFromShared(env: NodeJS.ProcessEnv): void {
  const shared = readSharedBreaker(env);
  if (!shared) return;
  if (shared.state === "open" && state.state !== "open") {
    state = {
      state: "open",
      openedAt: shared.openedAt ?? Date.now(),
      cooldownMs: shared.cooldownMs ?? baseCooldown(env),
      failures: shared.failures ?? state.failures,
      halfOpenInFlight: false,
    };
  }
}

function mirror(env: NodeJS.ProcessEnv): void {
  writeSharedBreaker(
    {
      state: state.state,
      openedAt: state.openedAt,
      cooldownMs: state.cooldownMs,
      failures: state.failures,
    },
    env,
  );
}

function remainingCooldownS(): number {
  if (state.state !== "open") return 0;
  const rem = state.openedAt + state.cooldownMs - Date.now();
  return Math.max(0, Math.ceil(rem / 1000));
}

export function getCaptchaBreakerHealth(
  env: NodeJS.ProcessEnv = process.env,
): CaptchaBreakerHealth {
  syncFromShared(env);
  maybeTransitionToHalfOpen(env);
  return {
    state: state.state,
    openedAt: state.openedAt || undefined,
    cooldownMs: state.cooldownMs || undefined,
    failures: state.failures || undefined,
    retryAfterS: state.state === "open" ? remainingCooldownS() : undefined,
  };
}

function maybeTransitionToHalfOpen(env: NodeJS.ProcessEnv): void {
  if (state.state !== "open") return;
  if (Date.now() >= state.openedAt + state.cooldownMs) {
    state.state = "half-open";
    state.halfOpenInFlight = false;
    mirror(env);
    console.error("[hh-mcp] captcha breaker → half-open");
  }
}

/**
 * Before a gated network call: throw if breaker is open; reserve half-open probe.
 */
export function beforeGatedCall(env: NodeJS.ProcessEnv = process.env): void {
  syncFromShared(env);
  maybeTransitionToHalfOpen(env);

  if (state.state === "open") {
    const retryAfterS = remainingCooldownS() || Math.ceil(state.cooldownMs / 1000);
    const details = parseHhErrorBody(undefined);
    throw new HhAccessError({
      status: 403,
      kind: "captcha",
      statusText:
        formatCaptchaMessage({ details, retryAfterS }) +
        `\n(breaker open, retry_after_s=${retryAfterS})`,
      retryAfterS,
      value: "captcha_required",
      errorType: "employer_resume_view",
    });
  }

  if (state.state === "half-open") {
    if (state.halfOpenInFlight) {
      const retryAfterS = remainingCooldownS() || 45;
      throw new HhAccessError({
        status: 403,
        kind: "captcha",
        statusText:
          formatCaptchaMessage({ details: parseHhErrorBody(undefined), retryAfterS }) +
          `\n(breaker half-open probe in flight, retry_after_s=${retryAfterS})`,
        retryAfterS,
        value: "captcha_required",
        errorType: "employer_resume_view",
      });
    }
    state.halfOpenInFlight = true;
  }
}

export function onGatedSuccess(env: NodeJS.ProcessEnv = process.env): void {
  if (state.state === "half-open" || state.failures > 0 || state.state === "open") {
    console.error("[hh-mcp] captcha breaker → closed");
  }
  state = {
    state: "closed",
    openedAt: 0,
    cooldownMs: 0,
    failures: 0,
    halfOpenInFlight: false,
  };
  mirror(env);
}

export function onCaptcha(
  err: HhAccessError,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const ladder = parseRetryLadder(env);
  const base = baseCooldown(env);
  const max = maxCooldown(env);
  const nextFailures = state.failures + 1;
  // Prefer ladder steps, then escalate ×2 from base.
  const ladderMs =
    ladder[Math.min(nextFailures - 1, ladder.length - 1)]! * 1000;
  const escalated = Math.min(
    max,
    Math.max(base * 2 ** Math.max(0, nextFailures - 1), ladderMs),
  );

  state = {
    state: "open",
    openedAt: Date.now(),
    cooldownMs: escalated,
    failures: nextFailures,
    halfOpenInFlight: false,
  };
  mirror(env);
  console.error(
    `[hh-mcp] captcha breaker → open cooldownMs=${escalated} request_id=${err.requestId ?? "—"}`,
  );
}

/** Re-throw access errors after updating breaker when kind is captcha. */
export function noteGatedFailure(
  error: unknown,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (error instanceof HhAccessError && error.kind === "captcha") {
    onCaptcha(error, env);
    // Refresh retry_after on the error from breaker state.
    error.retryAfterS = remainingCooldownS() || error.retryAfterS;
  } else if (state.state === "half-open") {
    state.halfOpenInFlight = false;
  }
}

export function openBreakerFromBody(
  body?: string,
  env: NodeJS.ProcessEnv = process.env,
): HhAccessError {
  const err = accessErrorFrom403(body);
  onCaptcha(err, env);
  err.retryAfterS = remainingCooldownS() || err.retryAfterS;
  return err;
}

export function __resetCaptchaBreakerForTests(): void {
  state = {
    state: "closed",
    openedAt: 0,
    cooldownMs: 0,
    failures: 0,
    halfOpenInFlight: false,
  };
}
