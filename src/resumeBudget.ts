/**
 * Resume-view budget: concurrency + min interval, optionally shared across
 * processes via a lock file (two MCP instances behind one public IP).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface ResumeBudgetConfig {
  maxConcurrency: number;
  minIntervalMs: number;
  budgetFile: string | null;
  shared: boolean;
}

export interface ResumeBudgetHealth {
  minIntervalMs: number;
  maxConcurrency: number;
  shared: boolean;
  budgetFile: string | null;
}

const STALE_LOCK_MS = 30_000;

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw == null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

export function getResumeBudgetConfig(
  env: NodeJS.ProcessEnv = process.env,
): ResumeBudgetConfig {
  const maxConcurrency = Math.max(
    1,
    parsePositiveInt(env.HH_RESUME_MAX_CONCURRENCY, 1) || 1,
  );
  const minIntervalMs = parsePositiveInt(env.HH_RESUME_MIN_INTERVAL_MS, 1500);
  const explicit = env.HH_BUDGET_FILE?.trim();
  const budgetFile =
    explicit === "" || explicit === "off"
      ? null
      : explicit ||
        path.join(os.tmpdir(), `hh-mcp-budget.${os.userInfo().username}.json`);
  return {
    maxConcurrency,
    minIntervalMs,
    budgetFile,
    shared: budgetFile != null,
  };
}

export function getResumeBudgetHealth(
  env: NodeJS.ProcessEnv = process.env,
): ResumeBudgetHealth {
  const c = getResumeBudgetConfig(env);
  return {
    minIntervalMs: c.minIntervalMs,
    maxConcurrency: c.maxConcurrency,
    shared: c.shared,
    budgetFile: c.budgetFile,
  };
}

/** ±20 % jitter so parallel instances do not re-synchronise. */
export function jitterInterval(ms: number): number {
  if (ms <= 0) return 0;
  const factor = 0.8 + Math.random() * 0.4;
  return Math.max(0, Math.round(ms * factor));
}

// --- in-process state ---
let localLastStartMs = 0;
let localInflight = 0;
let localWarnedCorrupt = false;
let gateTail: Promise<void> = Promise.resolve();

interface SharedState {
  lastStartMs: number;
  inflight: number;
  breaker?: {
    state: "closed" | "open" | "half-open";
    openedAt?: number;
    cooldownMs?: number;
    failures?: number;
  };
}

function lockPath(budgetFile: string): string {
  return `${budgetFile}.lock`;
}

function tryAcquireLock(budgetFile: string): boolean {
  const lp = lockPath(budgetFile);
  try {
    fs.mkdirSync(lp);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EEXIST") return false;
    try {
      const st = fs.statSync(lp);
      if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
        fs.rmSync(lp, { recursive: true, force: true });
        fs.mkdirSync(lp);
        return true;
      }
    } catch {
      /* ignore */
    }
    return false;
  }
}

function releaseLock(budgetFile: string): void {
  try {
    fs.rmSync(lockPath(budgetFile), { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

function readShared(budgetFile: string): SharedState {
  try {
    const raw = fs.readFileSync(budgetFile, "utf8");
    const parsed = JSON.parse(raw) as SharedState;
    return {
      lastStartMs: typeof parsed.lastStartMs === "number" ? parsed.lastStartMs : 0,
      inflight: typeof parsed.inflight === "number" ? parsed.inflight : 0,
      breaker: parsed.breaker,
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { lastStartMs: 0, inflight: 0 };
    }
    if (!localWarnedCorrupt) {
      localWarnedCorrupt = true;
      console.error(
        "[hh-mcp] shared budget file unreadable/corrupt — falling back to in-process limiter",
      );
    }
    return { lastStartMs: 0, inflight: 0 };
  }
}

function writeShared(budgetFile: string, state: SharedState): void {
  const tmp = `${budgetFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state), "utf8");
  fs.renameSync(tmp, budgetFile);
}

async function withSharedLock<T>(
  budgetFile: string,
  fn: () => T | Promise<T>,
): Promise<T> {
  const start = Date.now();
  while (!tryAcquireLock(budgetFile)) {
    if (Date.now() - start > 10_000) {
      // Degrade to local — don't hang forever.
      return fn();
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  try {
    return await fn();
  } finally {
    releaseLock(budgetFile);
  }
}

export interface GatedSlot {
  release: () => Promise<void>;
}

/**
 * Reserve a gated slot (concurrency + spacing). Caller must release when the
 * request finishes (success or failure).
 */
export async function acquireGatedSlot(
  env: NodeJS.ProcessEnv = process.env,
): Promise<GatedSlot> {
  const cfg = getResumeBudgetConfig(env);

  // Serialize waiters in-process so we don't stampede the shared file.
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const previous = gateTail;
  gateTail = previous.then(() => gate);
  await previous;

  try {
    // Wait until we can start.
    for (;;) {
      const now = Date.now();
      if (cfg.budgetFile) {
        const decision = await withSharedLock(cfg.budgetFile, () => {
          const state = readShared(cfg.budgetFile!);
          const waitConcurrency =
            state.inflight >= cfg.maxConcurrency
              ? 50
              : 0;
          const due = state.lastStartMs + jitterInterval(cfg.minIntervalMs);
          const waitInterval = Math.max(0, due - now);
          const wait = Math.max(waitConcurrency, waitInterval);
          if (wait > 0) return { wait };
          state.inflight += 1;
          state.lastStartMs = Date.now();
          writeShared(cfg.budgetFile!, state);
          localLastStartMs = state.lastStartMs;
          localInflight = state.inflight;
          return { wait: 0 };
        });
        if (decision.wait > 0) {
          await new Promise((r) => setTimeout(r, decision.wait));
          continue;
        }
        break;
      }

      // In-process only
      if (localInflight >= cfg.maxConcurrency) {
        await new Promise((r) => setTimeout(r, 25));
        continue;
      }
      const due = localLastStartMs + jitterInterval(cfg.minIntervalMs);
      const wait = Math.max(0, due - Date.now());
      if (wait > 0) {
        await new Promise((r) => setTimeout(r, wait));
        continue;
      }
      localInflight += 1;
      localLastStartMs = Date.now();
      break;
    }
  } finally {
    releaseGate();
  }

  return {
    release: async () => {
      if (cfg.budgetFile) {
        await withSharedLock(cfg.budgetFile, () => {
          const state = readShared(cfg.budgetFile!);
          state.inflight = Math.max(0, state.inflight - 1);
          writeShared(cfg.budgetFile!, state);
          localInflight = state.inflight;
        });
      } else {
        localInflight = Math.max(0, localInflight - 1);
      }
    },
  };
}

/** Test helper: reset in-process counters. */
export function __resetResumeBudgetForTests(): void {
  localLastStartMs = 0;
  localInflight = 0;
  localWarnedCorrupt = false;
  gateTail = Promise.resolve();
}

export function readSharedBreaker(
  env: NodeJS.ProcessEnv = process.env,
): SharedState["breaker"] | undefined {
  const cfg = getResumeBudgetConfig(env);
  if (!cfg.budgetFile) return undefined;
  try {
    return readShared(cfg.budgetFile).breaker;
  } catch {
    return undefined;
  }
}

export function writeSharedBreaker(
  breaker: NonNullable<SharedState["breaker"]>,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const cfg = getResumeBudgetConfig(env);
  if (!cfg.budgetFile) return;
  try {
    // Best-effort; don't block callers on lock contention for breaker mirror.
    if (!tryAcquireLock(cfg.budgetFile)) return;
    try {
      const state = readShared(cfg.budgetFile);
      state.breaker = breaker;
      writeShared(cfg.budgetFile, state);
    } finally {
      releaseLock(cfg.budgetFile);
    }
  } catch {
    /* ignore */
  }
}
