/**
 * Diagnostics tools (no network when ledger/log are local).
 */
import { z } from "zod";
import { getCaptchaBreakerHealth } from "../captchaBreaker.js";
import { getResumeBudgetHealth } from "../resumeBudget.js";
import { getCacheDir } from "../resumeCache.js";
import { getLedgerFile, getLogDir, summarizeUsage } from "../requestLog.js";

export const hhUsageReportSchema = z.object({
  raw: z
    .boolean()
    .optional()
    .describe("Return JSON instead of the compact Russian summary."),
});

export async function handleHhUsageReport(
  params: z.infer<typeof hhUsageReportSchema> = {},
): Promise<string> {
  const usage = summarizeUsage();
  const breaker = getCaptchaBreakerHealth();
  const budget = getResumeBudgetHealth();
  const report = {
    usage,
    captchaBreaker: breaker,
    resumeBudget: budget,
    cacheDir: getCacheDir(),
    ledgerFile: getLedgerFile(),
    logDir: getLogDir(),
    note:
      "Счётчик resume_view_limits на стороне hh.ru может не отражать реальные просмотры — только информативно, не сигнал капчи.",
  };

  if (params.raw) return JSON.stringify(report, null, 2);

  const lines = [
    `Отчёт hh-mcp (источник: ${usage.source})`,
    `Гейтед-чтения: сегодня ${usage.gatedReadsToday}, за 7 дней ${usage.gatedReads7d}`,
    `ok ${usage.okCount} · кэш-хиты ${usage.cacheHits} · капча ${usage.captchaCount}` +
      (usage.lastCaptchaAt ? ` (последняя ${usage.lastCaptchaAt})` : ""),
    `Breaker: ${breaker.state}` +
      (breaker.retryAfterS != null ? ` · retry_after_s=${breaker.retryAfterS}` : ""),
    `Budget: concurrency=${budget.maxConcurrency} · intervalMs=${budget.minIntervalMs} · shared=${budget.shared}`,
    report.note,
  ];
  return lines.join("\n");
}
