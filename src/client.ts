import { VERSION } from "./version.js";
import {
  accessErrorFrom403,
  HhApiError,
} from "./hhErrors.js";
import {
  beforeGatedCall,
  noteGatedFailure,
  onGatedSuccess,
  getCaptchaBreakerHealth,
} from "./captchaBreaker.js";
import {
  acquireGatedSlot,
  getResumeBudgetHealth,
} from "./resumeBudget.js";
import { logHhEvent, logHhRequest } from "./requestLog.js";

export { HhApiError, HhAccessError } from "./hhErrors.js";
export { getResumeBudgetHealth } from "./resumeBudget.js";
export { getCaptchaBreakerHealth } from "./captchaBreaker.js";

const BASE_URL = "https://api.hh.ru";
const TIMEOUT = 10_000;
const MAX_RETRIES = 3;

const DEFAULT_USER_AGENT = `hh-mcp/${VERSION} (+https://github.com/AndreyTepaykin/hh-mcp)`;
const USER_AGENT = process.env.HH_USER_AGENT?.trim() || DEFAULT_USER_AGENT;

// Rate limiter: 5 requests per second (normal traffic).
const RATE_LIMIT = 5;
const RATE_WINDOW = 1000;
const timestamps: number[] = [];
let rateLimitTail: Promise<void> = Promise.resolve();

async function waitForRateLimit(): Promise<void> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const previous = rateLimitTail;
  rateLimitTail = previous.then(() => gate);
  await previous;

  try {
    const trim = (now: number) => {
      while (timestamps.length > 0 && timestamps[0]! <= now - RATE_WINDOW) {
        timestamps.shift();
      }
    };

    trim(Date.now());
    if (timestamps.length >= RATE_LIMIT) {
      const oldest = timestamps[0]!;
      const waitMs = oldest + RATE_WINDOW - Date.now();
      if (waitMs > 0) {
        await new Promise((r) => setTimeout(r, waitMs));
      }
      trim(Date.now());
    }
    timestamps.push(Date.now());
  } finally {
    release();
  }
}

export type HhCost = "gated" | "normal";

export interface HhGetOptions {
  /** Override auto path classification. */
  cost?: HhCost;
  resumeId?: string;
  topicId?: string;
}

/**
 * Paths that hit hh.ru's resume anti-bot / paid-view gate when unscoped.
 * Scoped `/resumes/{id}?topic_id=` is treated as normal unless forced gated.
 */
export function isGatedPath(path: string): boolean {
  const bare = path.split("?")[0] ?? path;
  if (bare === "/resumes" || bare.startsWith("/resumes?")) return true;
  // /resumes/{id}/negotiations_history
  if (/^\/resumes\/[^/]+\/negotiations_history$/.test(bare)) return true;
  // /resumes/{id} without topic_id in query → gated
  if (/^\/resumes\/[^/]+$/.test(bare)) {
    const q = path.includes("?") ? path.slice(path.indexOf("?") + 1) : "";
    if (/(?:^|&)topic_id=/.test(q)) return false;
    return true;
  }
  return false;
}

function resolveCost(path: string, opts?: HhGetOptions): HhCost {
  if (opts?.cost) return opts.cost;
  return isGatedPath(path) ? "gated" : "normal";
}

export async function hhGet(
  path: string,
  opts: HhGetOptions = {},
): Promise<unknown> {
  const cost = resolveCost(path, opts);
  const gated = cost === "gated";

  if (gated) {
    beforeGatedCall();
  }

  let slot: { release: () => Promise<void> } | null = null;
  if (gated) {
    slot = await acquireGatedSlot();
  }

  const started = Date.now();
  try {
    await waitForRateLimit();

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), TIMEOUT);

      const headers: Record<string, string> = {
        "HH-User-Agent": USER_AGENT,
        "User-Agent": USER_AGENT,
        Accept: "application/json",
      };

      const token = process.env.HH_ACCESS_TOKEN;
      if (token) {
        headers["Authorization"] = `Bearer ${token}`;
      }

      try {
        const response = await fetch(`${BASE_URL}${path}`, {
          headers,
          signal: controller.signal,
        });
        clearTimeout(timer);
        const ms = Date.now() - started;

        if (response.ok) {
          const json = await response.json();
          if (gated) onGatedSuccess();
          logHhRequest({
            path,
            status: response.status,
            ms,
            attempt,
            gated,
            resume_id: opts.resumeId,
            topic_id: opts.topicId,
          });
          return json;
        }

        const body = await response.text().catch(() => "");

        if (response.status === 401) {
          logHhRequest({
            path,
            status: 401,
            ms,
            attempt,
            gated,
            resume_id: opts.resumeId,
            topic_id: opts.topicId,
          });
          throw new HhApiError(
            401,
            "Unauthorized — set HH_ACCESS_TOKEN env var with a valid OAuth2 bearer token",
            body,
          );
        }

        if (response.status === 403) {
          const err = accessErrorFrom403(body);
          if (gated && err.kind === "captcha") {
            noteGatedFailure(err);
            logHhEvent("breaker.open", {
              cooldownMs: err.retryAfterS ? err.retryAfterS * 1000 : undefined,
              requestId: err.requestId,
            });
          }
          logHhRequest({
            path,
            status: 403,
            ms,
            attempt,
            gated,
            resume_id: opts.resumeId,
            topic_id: opts.topicId,
            request_id: err.requestId,
            kind: err.kind,
          });
          throw err;
        }

        if (response.status === 429) {
          const retryAfter = response.headers.get("Retry-After");
          const delay = retryAfter
            ? parseInt(retryAfter, 10) * 1000
            : Math.min(1000 * 2 ** (attempt - 1), 8000);
          if (attempt < MAX_RETRIES) {
            console.error(
              `[hh-mcp] 429 rate limited, retry in ${delay}ms (${attempt}/${MAX_RETRIES})`,
            );
            await new Promise((r) => setTimeout(r, delay));
            continue;
          }
          logHhRequest({
            path,
            status: 429,
            ms,
            attempt,
            gated,
            resume_id: opts.resumeId,
            topic_id: opts.topicId,
          });
          throw new HhApiError(429, "Rate limited — all retries exhausted", body);
        }

        if (response.status >= 500 && attempt < MAX_RETRIES) {
          const delay = Math.min(1000 * 2 ** (attempt - 1), 8000);
          console.error(
            `[hh-mcp] ${response.status}, retry in ${delay}ms (${attempt}/${MAX_RETRIES})`,
          );
          await new Promise((r) => setTimeout(r, delay));
          continue;
        }

        logHhRequest({
          path,
          status: response.status,
          ms,
          attempt,
          gated,
          resume_id: opts.resumeId,
          topic_id: opts.topicId,
        });
        throw new HhApiError(response.status, response.statusText, body);
      } catch (error) {
        clearTimeout(timer);
        const isAbort = error instanceof Error && error.name === "AbortError";
        if (isAbort && attempt < MAX_RETRIES) {
          console.error(`[hh-mcp] Timeout, retry (${attempt}/${MAX_RETRIES})`);
          continue;
        }
        throw error;
      }
    }
    throw new Error("hh.ru: all retries exhausted");
  } finally {
    if (slot) await slot.release();
  }
}

/** Health extras for GET /health. */
export function getClientHealth(): {
  resumeBudget: ReturnType<typeof getResumeBudgetHealth>;
  captchaBreaker: ReturnType<typeof getCaptchaBreakerHealth>;
} {
  return {
    resumeBudget: getResumeBudgetHealth(),
    captchaBreaker: getCaptchaBreakerHealth(),
  };
}
