import { z } from "zod";
import { hhGet } from "../client.js";
import { requireToken } from "../auth.js";
import type {
  NegotiationsCollectionsResponse,
  NegotiationItem,
  NegotiationMessagesResponse,
  SearchResult,
} from "../types.js";
import {
  formatApplicationCollections,
  formatApplicationList,
  formatApplication,
  formatApplicationMessages,
  formatNegotiationsStatistics,
  formatPreferredOrder,
} from "../format.js";

const rawFlag = z
  .boolean()
  .optional()
  .describe("Return the full raw hh.ru JSON instead of the compact summary.");

const vacancyId = z.string().regex(/^\d+$/, "vacancy_id must be a numeric hh.ru id");
const employerId = z.string().regex(/^\d+$/, "employer_id must be a numeric hh.ru id");
const negotiationId = z
  .string()
  .regex(/^\d+$/, "id must be a numeric hh.ru negotiation id");
const collectionId = z
  .string()
  .regex(/^[a-zA-Z0-9_-]+$/, "collection must be an hh.ru collection id");

export const listApplicationCollectionsSchema = z.object({
  vacancy_id: vacancyId.describe("Vacancy ID to list negotiation collections for"),
  raw: rawFlag,
});

export async function handleListApplicationCollections(
  params: z.infer<typeof listApplicationCollectionsSchema>,
): Promise<string> {
  requireToken();
  const query = new URLSearchParams();
  query.set("vacancy_id", params.vacancy_id);
  const result = await hhGet(`/negotiations?${query.toString()}`);
  if (params.raw) return JSON.stringify(result, null, 2);
  return formatApplicationCollections(
    result as NegotiationsCollectionsResponse,
    params.vacancy_id,
  );
}

export interface ResolvedSubCollection {
  collection: string;
  label: string;
}

/** Resolve a sub-stage by id, bare numeric id, exact name, or name substring. */
export async function resolveSubCollection(
  vacancyIdValue: string,
  wanted: string,
  collectionScope?: string,
): Promise<ResolvedSubCollection> {
  const root = (await hhGet(
    `/negotiations?vacancy_id=${encodeURIComponent(vacancyIdValue)}`,
  )) as NegotiationsCollectionsResponse;

  const available: { id: string; name: string; parent: string; root?: string }[] = [];
  for (const collection of root.collections ?? []) {
    for (const sub of collection.sub_collections ?? []) {
      // hh.ru sometimes sends root_collection as a boolean `true` instead of the
      // parent collection id string — fall back to the enclosing collection.id.
      const rootId =
        typeof sub.root_collection === "string" && sub.root_collection
          ? sub.root_collection
          : collection.id;
      available.push({
        id: String(sub.id),
        name: sub.name,
        parent: collection.name,
        root: rootId,
      });
    }
  }

  const scoped = collectionScope
    ? available.filter((s) => s.root === collectionScope)
    : available;

  const shortId = (id: string) => String(id).replace(/^[a-z_]+_/, "");
  const needle = String(wanted).trim().toLowerCase();
  const match =
    scoped.find((s) => s.id.toLowerCase() === needle) ??
    scoped.find((s) => shortId(s.id).toLowerCase() === needle) ??
    scoped.find((s) => s.name?.toLowerCase() === needle) ??
    scoped.find((s) => s.name?.toLowerCase().includes(needle));

  if (!match) {
    const list = available
      .map((s) => `"${s.name}" (id ${s.id}, в «${s.parent}»)`)
      .join(", ");
    throw new Error(
      `Подэтап воронки "${wanted}" не найден. Доступны: ${list || "нет"} ` +
        `(полный список — через list_application_collections)`,
    );
  }
  return { collection: match.id, label: `${match.name} (${match.parent})` };
}

export const listApplicationsSchema = z.object({
  collection: collectionId
    .optional()
    .describe(
      "Collection id or sub-collection id from list_application_collections " +
        '(e.g. "response", "invited", or "response_107261719"). Defaults to "response" ' +
        "when sub_collection is not set.",
    ),
  sub_collection: z
    .string()
    .optional()
    .describe(
      'Sub-stage id ("response_107261719"), bare funnel-stage id ("107261719"), ' +
        'or a name / name substring ("Подходят"), case-insensitive; account-specific — ' +
        "see list_application_collections.",
    ),
  vacancy_id: vacancyId.describe("Vacancy ID"),
  page: z.number().int().min(0).default(0).describe("Page number (0-based)"),
  per_page: z.number().int().min(1).max(50).default(20).describe("Results per page"),
  order_by: z
    .string()
    .optional()
    .describe(
      "Sort order (e.g. created_at, relevance, last_change_time_except_employer_inbox). Use get_preferred_negotiations_order for the vacancy default.",
    ),
  with_updates_only: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      "If true, keep only items with has_updates after fetch. Header shows filtered/total split.",
    ),
  raw: rawFlag,
});

export async function handleListApplications(
  params: z.infer<typeof listApplicationsSchema>,
): Promise<string> {
  requireToken();

  let collection = params.collection;
  let label: string | undefined;
  if (params.sub_collection) {
    const resolved = await resolveSubCollection(
      params.vacancy_id,
      params.sub_collection,
      params.collection,
    );
    collection = resolved.collection;
    label = resolved.label;
  } else {
    collection = collection ?? "response";
  }

  const query = new URLSearchParams();
  query.set("vacancy_id", params.vacancy_id);
  query.set("page", String(params.page ?? 0));
  query.set("per_page", String(params.per_page ?? 20));
  if (params.order_by) query.set("order_by", params.order_by);
  const result = (await hhGet(
    `/negotiations/${encodeURIComponent(collection)}?${query.toString()}`,
  )) as SearchResult<NegotiationItem>;

  if (params.raw) return JSON.stringify(result, null, 2);

  const onlyWithUpdates = params.with_updates_only === true;
  const filtered: SearchResult<NegotiationItem> = onlyWithUpdates
    ? { ...result, items: (result.items ?? []).filter((it) => it.has_updates) }
    : result;

  return formatApplicationList(filtered, {
    vacancyId: params.vacancy_id,
    collection,
    label,
    onlyWithUpdates,
  });
}

export const getApplicationSchema = z.object({
  id: negotiationId.describe("Negotiation / application topic ID"),
  raw: rawFlag,
});

export async function handleGetApplication(
  params: z.infer<typeof getApplicationSchema>,
): Promise<string> {
  requireToken();
  const result = await hhGet(`/negotiations/${encodeURIComponent(params.id)}`);
  if (params.raw) return JSON.stringify(result, null, 2);
  return formatApplication(result as NegotiationItem);
}

export const getApplicationMessagesSchema = z.object({
  nid: negotiationId.describe("Negotiation / application topic ID"),
  page: z.number().int().min(0).default(0).describe("Page number (0-based)"),
  per_page: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(20)
    .describe("Messages per page (hh.ru caps at 50)"),
  raw: rawFlag,
});

export async function handleGetApplicationMessages(
  params: z.infer<typeof getApplicationMessagesSchema>,
): Promise<string> {
  requireToken();
  const query = new URLSearchParams();
  query.set("page", String(params.page ?? 0));
  query.set("per_page", String(params.per_page ?? 20));
  const result = await hhGet(
    `/negotiations/${encodeURIComponent(params.nid)}/messages?${query.toString()}`,
  );
  if (params.raw) return JSON.stringify(result, null, 2);
  return formatApplicationMessages(result as NegotiationMessagesResponse, params.nid);
}

export const getNegotiationsStatisticsSchema = z.object({
  employer_id: employerId.describe("Employer ID"),
  raw: rawFlag,
});

export async function handleGetNegotiationsStatistics(
  params: z.infer<typeof getNegotiationsStatisticsSchema>,
): Promise<string> {
  requireToken();
  const result = await hhGet(
    `/employers/${encodeURIComponent(params.employer_id)}/negotiations_statistics`,
  );
  if (params.raw) return JSON.stringify(result, null, 2);
  return formatNegotiationsStatistics(result);
}

export const getPreferredNegotiationsOrderSchema = z.object({
  vacancy_id: vacancyId.describe("Vacancy ID"),
  raw: rawFlag,
});

export async function handleGetPreferredNegotiationsOrder(
  params: z.infer<typeof getPreferredNegotiationsOrderSchema>,
): Promise<string> {
  requireToken();
  const result = await hhGet(
    `/vacancies/${encodeURIComponent(params.vacancy_id)}/preferred_negotiations_order`,
  );
  if (params.raw) return JSON.stringify(result, null, 2);
  return formatPreferredOrder(result);
}
