/**
 * Optional JSONL request log + gated-read ledger for post-mortems.
 */
import fs from "node:fs";
import path from "node:path";

function todayStamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function redactPath(p: string): string {
  // No secrets in query today; keep a helper for future-proofing.
  return p.replace(/([?&](?:token|access_token|authorization)=)[^&]*/gi, "$1***");
}

function appendLine(file: string, obj: Record<string, unknown>): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(obj)}\n`, "utf8");
  } catch (err) {
    console.error("[hh-mcp] log write failed:", (err as Error).message);
  }
}

export function getLogDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.HH_LOG_DIR?.trim();
  if (!raw || raw === "off") return null;
  return raw;
}

export function getLedgerFile(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.HH_LEDGER_FILE?.trim();
  if (!raw || raw === "off") return null;
  return raw;
}

function logFilePath(env: NodeJS.ProcessEnv): string | null {
  const dir = getLogDir(env);
  if (!dir) return null;
  const port = env.HTTP_PORT || env.PORT || process.pid;
  return path.join(dir, `hh-mcp-${port}-${todayStamp()}.jsonl`);
}

export function logHhRequest(
  entry: {
    method?: string;
    path: string;
    status?: number;
    ms?: number;
    attempt?: number;
    gated?: boolean;
    cached?: boolean;
    resume_id?: string;
    topic_id?: string;
    request_id?: string;
    kind?: string;
  },
  env: NodeJS.ProcessEnv = process.env,
): void {
  const file = logFilePath(env);
  if (!file) return;
  appendLine(file, {
    ts: new Date().toISOString(),
    method: entry.method ?? "GET",
    path: redactPath(entry.path),
    status: entry.status,
    ms: entry.ms,
    attempt: entry.attempt,
    gated: entry.gated,
    cached: entry.cached,
    resume_id: entry.resume_id,
    topic_id: entry.topic_id,
    request_id: entry.request_id,
    kind: entry.kind,
  });
}

export function logHhEvent(
  event: string,
  fields: Record<string, unknown> = {},
  env: NodeJS.ProcessEnv = process.env,
): void {
  const file = logFilePath(env);
  if (!file) return;
  appendLine(file, {
    ts: new Date().toISOString(),
    event,
    ...fields,
  });
}

export function appendLedger(
  entry: {
    resume_id: string;
    topic_id?: string;
    status: string;
    kind?: string;
    ms?: number;
    request_id?: string;
  },
  env: NodeJS.ProcessEnv = process.env,
): void {
  const file = getLedgerFile(env);
  if (!file) return;
  appendLine(file, {
    ts: new Date().toISOString(),
    resume_id: entry.resume_id,
    topic_id: entry.topic_id,
    status: entry.status,
    kind: entry.kind,
    ms: entry.ms,
    request_id: entry.request_id,
  });
}

export interface UsageReport {
  gatedReadsToday: number;
  gatedReads7d: number;
  captchaCount: number;
  lastCaptchaAt?: string;
  cacheHits: number;
  okCount: number;
  failCount: number;
}

function parseJsonl(file: string): Record<string, unknown>[] {
  try {
    const raw = fs.readFileSync(file, "utf8");
    return raw
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((x): x is Record<string, unknown> => x != null);
  } catch {
    return [];
  }
}

export function summarizeUsage(
  env: NodeJS.ProcessEnv = process.env,
): UsageReport & { source: string } {
  const ledger = getLedgerFile(env);
  const logDir = getLogDir(env);
  let rows: Record<string, unknown>[] = [];
  let source = "none";

  if (ledger) {
    rows = parseJsonl(ledger);
    source = "ledger";
  } else if (logDir) {
    try {
      const files = fs
        .readdirSync(logDir)
        .filter((f) => f.startsWith("hh-mcp-") && f.endsWith(".jsonl"))
        .map((f) => path.join(logDir, f));
      for (const f of files) rows.push(...parseJsonl(f));
      source = "log";
    } catch {
      source = "log-unreadable";
    }
  }

  const now = Date.now();
  const dayMs = 86_400_000;
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const todayMs = startOfToday.getTime();

  let gatedReadsToday = 0;
  let gatedReads7d = 0;
  let captchaCount = 0;
  let lastCaptchaAt: string | undefined;
  let cacheHits = 0;
  let okCount = 0;
  let failCount = 0;

  for (const row of rows) {
    if (row.event === "breaker.open" || row.kind === "captcha" || row.status === "captcha") {
      captchaCount++;
      const ts = typeof row.ts === "string" ? row.ts : undefined;
      if (ts && (!lastCaptchaAt || ts > lastCaptchaAt)) lastCaptchaAt = ts;
    }

    const ts = typeof row.ts === "string" ? Date.parse(row.ts) : NaN;
    const isGated =
      row.gated === true ||
      row.status === "ok" ||
      row.status === "cached" ||
      row.status === "captcha" ||
      row.status === "failed";

    if (source === "ledger" && isGated && Number.isFinite(ts)) {
      if (ts >= todayMs) gatedReadsToday++;
      if (ts >= now - 7 * dayMs) gatedReads7d++;
    } else if (source === "log" && row.gated === true && Number.isFinite(ts)) {
      if (ts >= todayMs) gatedReadsToday++;
      if (ts >= now - 7 * dayMs) gatedReads7d++;
    }

    if (row.cached === true || row.status === "cached") cacheHits++;
    if (row.status === "ok") okCount++;
    if (row.status === "failed" || row.status === "captcha") failCount++;
  }

  return {
    source,
    gatedReadsToday,
    gatedReads7d,
    captchaCount,
    lastCaptchaAt,
    cacheHits,
    okCount,
    failCount,
  };
}
