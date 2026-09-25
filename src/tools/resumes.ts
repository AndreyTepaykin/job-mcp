import { z } from "zod";
import { hhGet } from "../client.js";
import { requireToken, RESUME_ACCESS_NOTE } from "../auth.js";
import type {
  Resume,
  SearchResult,
  NegotiationsHistory,
  SavedResumeSearch,
} from "../types.js";
import {
  formatResumeSearch,
  formatResume,
  formatNegotiationsHistory,
  formatSavedResumeSearchList,
  formatSavedResumeSearch,
} from "../format.js";
import {
  formatCacheNote,
  readResumeCache,
  writeResumeCache,
} from "../resumeCache.js";
import { appendLedger } from "../requestLog.js";
import { fetchResumeQuota, formatQuotaLine } from "../quota.js";
import { HhAccessError } from "../hhErrors.js";

const rawFlag = z
  .boolean()
  .optional()
  .describe("Return the full raw hh.ru JSON instead of the compact summary.");

// Resume ids are alphanumeric hashes, not numeric.
const resumeId = z
  .string()
  .regex(/^[a-zA-Z0-9_-]+$/, "resume_id must be an hh.ru resume id");

const topicId = z
  .string()
  .regex(/^\d+$/)
  .optional()
  .describe(
    "Negotiation (отклик) topic id the resume came through. Supplying it reads the " +
      "resume in the context of your own response instead of the resume database.",
  );

const vacancyId = z
  .string()
  .regex(/^\d+$/)
  .optional()
  .describe("Vacancy id the negotiation belongs to. Used together with topic_id.");

export function buildResumePath(
  resume_id: string,
  topic_id?: string,
  vacancy_id?: string,
): { path: string; warning?: string } {
  const query = new URLSearchParams();
  if (topic_id) query.set("topic_id", topic_id);
  if (vacancy_id && topic_id) query.set("vacancy_id", vacancy_id);
  let warning: string | undefined;
  if (vacancy_id && !topic_id) {
    warning =
      "vacancy_id ignored without topic_id — unscoped resume database read";
  }
  const suffix = query.size > 0 ? `?${query.toString()}` : "";
  return {
    path: `/resumes/${encodeURIComponent(resume_id)}${suffix}`,
    warning,
  };
}

export const searchResumesSchema = z.object({
  text: z.string().optional().describe("Search keywords (skills, job title, etc.)"),
  area: z.number().optional().describe("Region code (1=Moscow, 2=Saint Petersburg)"),
  professional_role: z
    .number()
    .optional()
    .describe("Professional role ID. Use get_professional_roles or suggest_professional_roles to find IDs."),
  salary: z.number().optional().describe("Expected salary amount"),
  experience: z
    .enum(["noExperience", "between1And3", "between3And6", "moreThan6"])
    .optional()
    .describe("Experience level"),
  per_page: z.number().int().min(1).max(100).default(20).describe("Results per page"),
  page: z.number().int().min(0).default(0).describe("Page number (0-based)"),
  raw: rawFlag,
});

export async function handleSearchResumes(
  params: z.infer<typeof searchResumesSchema>,
): Promise<string> {
  requireToken(RESUME_ACCESS_NOTE);
  const query = new URLSearchParams();
  if (params.text) query.set("text", params.text);
  if (params.area != null) query.set("area", String(params.area));
  if (params.professional_role != null)
    query.set("professional_role", String(params.professional_role));
  if (params.salary != null) query.set("salary", String(params.salary));
  if (params.experience) query.set("experience", params.experience);
  query.set("per_page", String(params.per_page));
  query.set("page", String(params.page));

  const result = await hhGet(`/resumes?${query.toString()}`);
  if (params.raw) return JSON.stringify(result, null, 2);
  return formatResumeSearch(result as SearchResult<Resume>);
}

export const getResumeSchema = z.object({
  resume_id: resumeId.describe("Resume ID"),
  topic_id: topicId,
  vacancy_id: vacancyId,
  no_cache: z
    .boolean()
    .optional()
    .default(false)
    .describe("Skip disk cache and force a fresh read."),
  raw: rawFlag,
});

export interface FetchResumeResult {
  payload: unknown;
  path: string;
  cached: boolean;
  fetchedAt?: number;
  warning?: string;
}

/** Shared fetch used by get_resume and batch tools. */
export async function fetchResume(opts: {
  resume_id: string;
  topic_id?: string;
  vacancy_id?: string;
  no_cache?: boolean;
  /** Force gated budget even for scoped reads (batch tools). */
  forceGated?: boolean;
}): Promise<FetchResumeResult> {
  const { path, warning } = buildResumePath(
    opts.resume_id,
    opts.topic_id,
    opts.vacancy_id,
  );
  if (warning) {
    console.error(`[hh-mcp] ${warning}`);
  }

  if (!opts.no_cache) {
    const hit = readResumeCache({
      resumeId: opts.resume_id,
      topicId: opts.topic_id,
      vacancyId: opts.topic_id ? opts.vacancy_id : undefined,
    });
    if (hit) {
      appendLedger({
        resume_id: opts.resume_id,
        topic_id: opts.topic_id,
        status: "cached",
      });
      return {
        payload: hit.payload,
        path: hit.path,
        cached: true,
        fetchedAt: hit.fetchedAt,
        warning,
      };
    }
  }

  const t0 = Date.now();
  try {
    const payload = await hhGet(path, {
      cost: opts.forceGated ? "gated" : undefined,
      resumeId: opts.resume_id,
      topicId: opts.topic_id,
    });
    writeResumeCache({
      resumeId: opts.resume_id,
      topicId: opts.topic_id,
      vacancyId: opts.topic_id ? opts.vacancy_id : undefined,
      pathUsed: path,
      payload,
    });
    appendLedger({
      resume_id: opts.resume_id,
      topic_id: opts.topic_id,
      status: "ok",
      ms: Date.now() - t0,
    });
    return { payload, path, cached: false, warning };
  } catch (err) {
    const kind =
      err instanceof HhAccessError ? err.kind : "failed";
    appendLedger({
      resume_id: opts.resume_id,
      topic_id: opts.topic_id,
      status: kind === "captcha" ? "captcha" : "failed",
      kind: typeof kind === "string" ? kind : undefined,
      ms: Date.now() - t0,
      request_id: err instanceof HhAccessError ? err.requestId : undefined,
    });
    throw err;
  }
}

export async function handleGetResume(
  params: z.infer<typeof getResumeSchema>,
): Promise<string> {
  requireToken(RESUME_ACCESS_NOTE);
  const result = await fetchResume({
    resume_id: params.resume_id,
    topic_id: params.topic_id,
    vacancy_id: params.vacancy_id,
    no_cache: params.no_cache,
  });

  if (params.raw) {
    if (result.warning) {
      console.error(`[hh-mcp] ${result.warning}`);
    }
    return JSON.stringify(result.payload, null, 2);
  }

  const notes: string[] = [];
  if (result.warning) notes.push(result.warning);
  if (result.cached && result.fetchedAt) notes.push(formatCacheNote(result.fetchedAt));
  const quota = await fetchResumeQuota().catch(() => null);
  if (quota) notes.push(formatQuotaLine(quota));

  const body = formatResume(result.payload as Resume);
  return notes.length ? `${notes.join(" · ")}\n${body}` : body;
}

export const getResumeNegotiationsHistorySchema = z.object({
  resume_id: resumeId.describe("Resume ID"),
  raw: rawFlag,
});

export async function handleGetResumeNegotiationsHistory(
  params: z.infer<typeof getResumeNegotiationsHistorySchema>,
): Promise<string> {
  requireToken();
  const result = await hhGet(
    `/resumes/${encodeURIComponent(params.resume_id)}/negotiations_history`,
  );
  if (params.raw) return JSON.stringify(result, null, 2);
  return formatNegotiationsHistory(result as NegotiationsHistory);
}

export const listSavedResumeSearchesSchema = z.object({
  page: z.number().int().min(0).default(0).describe("Page number (0-based)"),
  per_page: z.number().int().min(1).max(100).default(20).describe("Results per page"),
  raw: rawFlag,
});

export async function handleListSavedResumeSearches(
  params: z.infer<typeof listSavedResumeSearchesSchema>,
): Promise<string> {
  requireToken();
  const query = new URLSearchParams();
  query.set("page", String(params.page));
  query.set("per_page", String(params.per_page));
  const result = await hhGet(`/saved_searches/resumes?${query.toString()}`);
  if (params.raw) return JSON.stringify(result, null, 2);
  return formatSavedResumeSearchList(result as SearchResult<SavedResumeSearch>);
}

export const getSavedResumeSearchSchema = z.object({
  id: z
    .string()
    .regex(/^\d+$/, "id must be a numeric saved-search id")
    .describe("Saved resume search ID"),
  raw: rawFlag,
});

export async function handleGetSavedResumeSearch(
  params: z.infer<typeof getSavedResumeSearchSchema>,
): Promise<string> {
  requireToken();
  const result = await hhGet(`/saved_searches/resumes/${encodeURIComponent(params.id)}`);
  if (params.raw) return JSON.stringify(result, null, 2);
  return formatSavedResumeSearch(result as SavedResumeSearch);
}
