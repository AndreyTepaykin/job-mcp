/**
 * Batch resume tools — safe paced path for bulk отклики triage.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { requireToken, RESUME_ACCESS_NOTE } from "../auth.js";
import { HhAccessError } from "../hhErrors.js";
import { hhGet } from "../client.js";
import { fetchResume } from "./resumes.js";
import {
  resolveSubCollection,
} from "./negotiations.js";
import type { NegotiationItem, SearchResult } from "../types.js";
import { getCaptchaBreakerHealth } from "../captchaBreaker.js";
import { fetchResumeQuota, formatQuotaLine } from "../quota.js";

const rawFlag = z
  .boolean()
  .optional()
  .describe("Return structured JSON instead of the compact Russian summary.");

const resumeId = z
  .string()
  .regex(/^[a-zA-Z0-9_-]+$/, "resume_id must be an hh.ru resume id");

function exportDir(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.HH_EXPORT_DIR?.trim();
  return raw || path.join(os.tmpdir(), "hh-mcp-export");
}

function atomicWrite(file: string, data: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, "utf8");
  fs.renameSync(tmp, file);
}

export const getResumesSchema = z.object({
  resume_ids: z
    .array(resumeId)
    .min(1)
    .max(50)
    .describe("Resume ids to fetch (1..50)"),
  topics: z
    .record(z.string())
    .optional()
    .describe("Optional map resume_id → topic_id (negotiation id)"),
  vacancy_id: z
    .string()
    .regex(/^\d+$/)
    .optional()
    .describe("Vacancy id applied with each topic_id"),
  no_cache: z.boolean().optional().default(false),
  max_wait_ms: z
    .number()
    .int()
    .min(1000)
    .max(110_000)
    .default(90_000)
    .describe(
      "Stop starting new gated reads after this many ms (hard-capped at 110000; DSH timeout is 120s). At default 1.5s spacing ≈55 resumes/call.",
    ),
  stop_on_captcha: z.boolean().optional().default(true),
  raw: rawFlag,
});

type RowStatus = "ok" | "cached" | "captcha" | "failed" | "not_attempted";

interface RowResult {
  resume_id: string;
  topic_id?: string;
  status: RowStatus;
  error?: string;
  payload?: unknown;
}

export async function handleGetResumes(
  params: z.infer<typeof getResumesSchema>,
): Promise<string> {
  requireToken(RESUME_ACCESS_NOTE);
  const started = Date.now();
  const maxWait = Math.min(params.max_wait_ms ?? 90_000, 110_000);
  const rows: RowResult[] = [];
  let stoppedForCaptcha = false;
  let stoppedForTime = false;

  for (let i = 0; i < params.resume_ids.length; i++) {
    const id = params.resume_ids[i]!;
    if (Date.now() - started >= maxWait) {
      stoppedForTime = true;
      for (let j = i; j < params.resume_ids.length; j++) {
        rows.push({
          resume_id: params.resume_ids[j]!,
          topic_id: params.topics?.[params.resume_ids[j]!],
          status: "not_attempted",
        });
      }
      break;
    }

    const topic = params.topics?.[id];
    try {
      const result = await fetchResume({
        resume_id: id,
        topic_id: topic,
        vacancy_id: params.vacancy_id,
        no_cache: params.no_cache,
        forceGated: true,
      });
      rows.push({
        resume_id: id,
        topic_id: topic,
        status: result.cached ? "cached" : "ok",
        payload: params.raw ? result.payload : undefined,
      });
    } catch (err) {
      const isCaptcha = err instanceof HhAccessError && err.kind === "captcha";
      rows.push({
        resume_id: id,
        topic_id: topic,
        status: isCaptcha ? "captcha" : "failed",
        error: err instanceof Error ? err.message : String(err),
      });
      if (isCaptcha && params.stop_on_captcha !== false) {
        stoppedForCaptcha = true;
        for (let j = i + 1; j < params.resume_ids.length; j++) {
          rows.push({
            resume_id: params.resume_ids[j]!,
            topic_id: params.topics?.[params.resume_ids[j]!],
            status: "not_attempted",
          });
        }
        break;
      }
    }
  }

  const counts = {
    ok: rows.filter((r) => r.status === "ok").length,
    cached: rows.filter((r) => r.status === "cached").length,
    captcha: rows.filter((r) => r.status === "captcha").length,
    failed: rows.filter((r) => r.status === "failed").length,
    not_attempted: rows.filter((r) => r.status === "not_attempted").length,
  };

  const breaker = getCaptchaBreakerHealth();
  const quota = await fetchResumeQuota().catch(() => null);

  if (params.raw) {
    const inlineOk = rows.length <= 10;
    return JSON.stringify(
      {
        counts,
        stoppedForCaptcha,
        stoppedForTime,
        max_wait_ms: maxWait,
        elapsed_ms: Date.now() - started,
        breaker,
        quota,
        rows: rows.map((r) => ({
          ...r,
          payload: inlineOk ? r.payload : undefined,
        })),
        note: inlineOk
          ? undefined
          : "payloads omitted for batches >10; use out files / single get_resume",
      },
      null,
      2,
    );
  }

  const headerBits = [
    `Резюме: ok ${counts.ok}, из кэша ${counts.cached}, капча ${counts.captcha}, ошибок ${counts.failed}, не тронуто ${counts.not_attempted}`,
  ];
  if (quota) headerBits.push(formatQuotaLine(quota));
  if (stoppedForCaptcha) {
    headerBits.push(
      `остановка по капче (retry_after_s=${breaker.retryAfterS ?? "—"})`,
    );
  } else if (stoppedForTime) {
    headerBits.push(`лимит времени ${maxWait} мс — продолжите с оставшихся id`);
  } else if (counts.not_attempted === 0 && counts.captcha === 0) {
    headerBits.push("готово");
  }

  const table = rows
    .map(
      (r) =>
        `${r.resume_id}${r.topic_id ? ` topic=${r.topic_id}` : ""} → ${r.status}` +
        (r.error ? ` (${r.error.split("\n")[0]})` : ""),
    )
    .join("\n");

  return `${headerBits.join(" · ")}\n\n${table}`;
}

export const collectVacancyResumesSchema = z.object({
  vacancy_id: z
    .string()
    .regex(/^\d+$/)
    .describe("Vacancy id whose responses to collect"),
  collection: z
    .string()
    .regex(/^[a-zA-Z0-9_-]+$/)
    .optional()
    .describe('Funnel stage id, default "response"'),
  sub_collection: z
    .string()
    .optional()
    .describe("Same resolution rules as list_applications"),
  max: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(25)
    .describe("Max resumes to fetch this call (default 25, max 100)"),
  cursor: z
    .string()
    .optional()
    .describe("Opaque resume point from a previous truncated call"),
  out_dir: z.string().optional().describe("Export directory (default HH_EXPORT_DIR)"),
  stop_on_captcha: z.boolean().optional().default(true),
  max_wait_ms: z
    .number()
    .int()
    .min(1000)
    .max(110_000)
    .default(90_000)
    .describe("Stop starting new gated reads after this many ms (cap 110000)"),
  raw: rawFlag,
});

interface CursorState {
  offset: number;
}

function encodeCursor(s: CursorState): string {
  return Buffer.from(JSON.stringify(s), "utf8").toString("base64url");
}

function decodeCursor(raw?: string): CursorState {
  if (!raw) return { offset: 0 };
  try {
    const parsed = JSON.parse(
      Buffer.from(raw, "base64url").toString("utf8"),
    ) as CursorState;
    return { offset: Math.max(0, Number(parsed.offset) || 0) };
  } catch {
    return { offset: 0 };
  }
}

async function listAllNegotiations(opts: {
  vacancyId: string;
  collection: string;
}): Promise<NegotiationItem[]> {
  const items: NegotiationItem[] = [];
  let page = 0;
  let pages = 1;
  while (page < pages && page < 100) {
    const query = new URLSearchParams();
    query.set("vacancy_id", opts.vacancyId);
    query.set("page", String(page));
    query.set("per_page", "50");
    const result = (await hhGet(
      `/negotiations/${encodeURIComponent(opts.collection)}?${query.toString()}`,
      { cost: "normal" },
    )) as SearchResult<NegotiationItem>;
    items.push(...(result.items ?? []));
    pages = result.pages ?? 1;
    page++;
  }
  return items;
}

export async function handleCollectVacancyResumes(
  params: z.infer<typeof collectVacancyResumesSchema>,
): Promise<string> {
  requireToken(RESUME_ACCESS_NOTE);
  const started = Date.now();
  const maxWait = Math.min(params.max_wait_ms ?? 90_000, 110_000);
  const max = params.max ?? 25;
  const outRoot = params.out_dir?.trim() || exportDir();
  const rawDir = path.join(outRoot, "raw");
  fs.mkdirSync(rawDir, { recursive: true });

  let collection = params.collection ?? "response";
  if (params.sub_collection) {
    const resolved = await resolveSubCollection(
      params.vacancy_id,
      params.sub_collection,
      params.collection,
    );
    collection = resolved.collection;
  }

  const negotiations = await listAllNegotiations({
    vacancyId: params.vacancy_id,
    collection,
  });

  const cursor = decodeCursor(params.cursor);
  const slice = negotiations.slice(cursor.offset);
  const todo = slice.slice(0, max);

  let ok = 0;
  let cached = 0;
  let captcha = 0;
  let errors = 0;
  let processed = 0;
  let stoppedForCaptcha = false;
  let stoppedForTime = false;

  const manifestPath = path.join(outRoot, "manifest.json");
  const csvPath = path.join(outRoot, "negotiations.csv");
  let manifest: Array<Record<string, unknown>> = [];
  if (fs.existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Array<
        Record<string, unknown>
      >;
    } catch {
      manifest = [];
    }
  }

  for (const n of todo) {
    if (Date.now() - started >= maxWait) {
      stoppedForTime = true;
      break;
    }
    const rid = n.resume?.id;
    if (!rid) {
      processed++;
      errors++;
      continue;
    }
    const file = path.join(rawDir, `${rid}__${n.id}.json`);
    if (fs.existsSync(file)) {
      cached++;
      processed++;
      continue;
    }

    try {
      const result = await fetchResume({
        resume_id: rid,
        topic_id: String(n.id),
        vacancy_id: params.vacancy_id,
        forceGated: true,
      });
      atomicWrite(file, JSON.stringify(result.payload, null, 2));
      if (result.cached) cached++;
      else ok++;
      processed++;
      const row = {
        negotiation_id: n.id,
        resume_id: rid,
        vacancy_id: params.vacancy_id,
        name: [n.resume?.last_name, n.resume?.first_name, n.resume?.middle_name]
          .filter(Boolean)
          .join(" "),
        title: n.resume?.title,
        file,
        status: result.cached ? "cached" : "ok",
      };
      const idx = manifest.findIndex(
        (m) => m.negotiation_id === n.id && m.resume_id === rid,
      );
      if (idx >= 0) manifest[idx] = row;
      else manifest.push(row);
    } catch (err) {
      processed++;
      const isCaptcha = err instanceof HhAccessError && err.kind === "captcha";
      if (isCaptcha) {
        captcha++;
        if (params.stop_on_captcha !== false) {
          stoppedForCaptcha = true;
          processed--; // this one counted; remaining not processed
          break;
        }
      } else {
        errors++;
      }
    }
  }

  atomicWrite(manifestPath, JSON.stringify(manifest, null, 2));
  const csvHeader = "negotiation_id,resume_id,vacancy_id,name,title,file,status\n";
  const csvBody = manifest
    .map((m) =>
      [m.negotiation_id, m.resume_id, m.vacancy_id, m.name, m.title, m.file, m.status]
        .map((x) => `"${String(x ?? "").replace(/"/g, '""')}"`)
        .join(","),
    )
    .join("\n");
  atomicWrite(csvPath, csvHeader + csvBody + (csvBody ? "\n" : ""));

  const nextOffset = cursor.offset + processed;
  const remaining = Math.max(0, negotiations.length - nextOffset);
  const nextCursor =
    remaining > 0 || stoppedForTime || stoppedForCaptcha
      ? encodeCursor({ offset: nextOffset })
      : undefined;

  const breaker = getCaptchaBreakerHealth();
  const payload = {
    vacancy_id: params.vacancy_id,
    collection,
    всего_откликов: negotiations.length,
    прочитано: ok,
    из_кэша: cached,
    капча: captcha,
    ошибок: errors,
    remaining,
    cursor: nextCursor,
    manifest: manifestPath,
    csv: csvPath,
    stoppedForCaptcha,
    stoppedForTime,
    elapsed_ms: Date.now() - started,
    breaker,
  };

  if (params.raw) return JSON.stringify(payload, null, 2);

  const lines = [
    `Вакансия ${params.vacancy_id} / ${collection}: всего откликов ${negotiations.length}`,
    `прочитано ${ok}, из кэша ${cached}, капча ${captcha}, ошибок ${errors}`,
    `manifest: ${manifestPath}`,
  ];
  if (stoppedForCaptcha) {
    lines.push(
      `остановка по капче — подождите ${breaker.retryAfterS ?? "—"} с, продолжите с cursor=${nextCursor}`,
    );
  } else if (remaining > 0) {
    lines.push(
      `прочитано ${nextOffset} из ${negotiations.length} — продолжите с cursor=${nextCursor}`,
    );
  } else {
    lines.push("готово");
  }
  return lines.join("\n");
}
