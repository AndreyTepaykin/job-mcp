/** Structured hh.ru access / anti-bot errors (403 captcha, quota, scope). */

export type HhAccessKind = "captcha" | "quota" | "scope" | "unknown";

export interface HhErrorDetails {
  value?: string;
  type?: string;
  fallbackUrl?: string;
  captchaUrl?: string;
  requestId?: string;
  description?: string;
  rawBody?: string;
}

export class HhApiError extends Error {
  constructor(
    public status: number,
    public statusText: string,
    public body?: string,
  ) {
    super(`hh.ru HTTP ${status}: ${statusText}`);
    this.name = "HhApiError";
  }
}

export class HhAccessError extends HhApiError {
  kind: HhAccessKind;
  retryAfterS?: number;
  fallbackUrl?: string;
  captchaUrl?: string;
  requestId?: string;
  value?: string;
  errorType?: string;

  constructor(opts: {
    status: number;
    kind: HhAccessKind;
    statusText: string;
    body?: string;
    retryAfterS?: number;
    fallbackUrl?: string;
    captchaUrl?: string;
    requestId?: string;
    value?: string;
    errorType?: string;
  }) {
    super(opts.status, opts.statusText, opts.body);
    this.name = "HhAccessError";
    this.kind = opts.kind;
    this.retryAfterS = opts.retryAfterS;
    this.fallbackUrl = opts.fallbackUrl;
    this.captchaUrl = opts.captchaUrl;
    this.requestId = opts.requestId;
    this.value = opts.value;
    this.errorType = opts.errorType;
  }

  /** Machine-readable payload for MCP clients / batch tools. */
  toStructured(): Record<string, unknown> {
    return {
      hh: {
        status: this.status,
        kind: this.kind,
        value: this.value,
        type: this.errorType,
        retry_after_s: this.retryAfterS,
        fallback_url: this.fallbackUrl,
        captcha_url: this.captchaUrl,
        request_id: this.requestId,
      },
    };
  }
}

export function parseHhErrorBody(body?: string): HhErrorDetails {
  if (!body?.trim()) return { rawBody: body };
  try {
    const parsed = JSON.parse(body) as {
      description?: string;
      request_id?: string;
      errors?: Array<{
        value?: string;
        type?: string;
        fallback_url?: string;
        captcha_url?: string;
      }>;
    };
    const first = parsed.errors?.[0];
    return {
      description: parsed.description,
      requestId: parsed.request_id,
      value: first?.value,
      type: first?.type,
      fallbackUrl: first?.fallback_url,
      captchaUrl: first?.captcha_url,
      rawBody: body,
    };
  } catch {
    return { rawBody: body };
  }
}

function looksLikeQuota(details: HhErrorDetails, body?: string): boolean {
  const blob = `${details.value ?? ""} ${details.type ?? ""} ${details.description ?? ""} ${body ?? ""}`.toLowerCase();
  return (
    /quota|limit.*view|view.*limit|exhausted|превышен.*лимит|лимит.*просмотр|too many.*resume|resume.*limit/.test(
      blob,
    ) || details.value === "limit_exceeded"
  );
}

export function classify403(body?: string): {
  kind: HhAccessKind;
  details: HhErrorDetails;
} {
  const details = parseHhErrorBody(body);
  if (details.value === "captcha_required") {
    return { kind: "captcha", details };
  }
  if (looksLikeQuota(details, body)) {
    return { kind: "quota", details };
  }
  if (details.value || details.type) {
    return { kind: "scope", details };
  }
  // Unparseable / empty — hedge as unknown, not a hard scope claim.
  if (!body?.trim() || details.rawBody === body) {
    try {
      JSON.parse(body ?? "");
    } catch {
      return { kind: "unknown", details };
    }
  }
  return { kind: "unknown", details };
}

export function formatCaptchaMessage(opts: {
  details: HhErrorDetails;
  retryAfterS?: number;
}): string {
  const wait = opts.retryAfterS ?? 60;
  const lines = [
    "hh.ru требует капчу на просмотр резюме (антифрод, лимит обращений).",
    `Подождите ${wait}–120 с и повторите ОДИН вызов. Не повторяйте пачкой и не переключайте сервер/токен — блокировка на аккаунте, второй инстанс упрётся так же.`,
  ];
  if (opts.details.fallbackUrl) {
    lines.push(
      `Если доступ нужен сейчас: откройте в браузере ${opts.details.fallbackUrl} под аккаунтом работодателя.`,
    );
  }
  if (opts.details.captchaUrl) {
    lines.push(`captcha_url: ${opts.details.captchaUrl}`);
  }
  if (opts.details.requestId) {
    lines.push(`request_id: ${opts.details.requestId}`);
  }
  return lines.join("\n");
}

export function formatAccessMessage(
  kind: HhAccessKind,
  details: HhErrorDetails,
  retryAfterS?: number,
): string {
  if (kind === "captcha") {
    return formatCaptchaMessage({ details, retryAfterS });
  }
  if (kind === "quota") {
    return (
      "hh.ru: исчерпан лимит просмотров резюме (квота/платный сервис).\n" +
      (details.requestId ? `request_id: ${details.requestId}` : "")
    ).trim();
  }
  if (kind === "scope") {
    return "Forbidden — possible missing OAuth scope for this endpoint";
  }
  return "Forbidden — hh.ru rejected the request (reason unknown)";
}

export function accessErrorFrom403(body?: string, retryAfterS?: number): HhAccessError {
  const { kind, details } = classify403(body);
  return new HhAccessError({
    status: 403,
    kind,
    statusText: formatAccessMessage(kind, details, retryAfterS),
    body,
    retryAfterS: kind === "captcha" ? (retryAfterS ?? 60) : retryAfterS,
    fallbackUrl: details.fallbackUrl,
    captchaUrl: details.captchaUrl,
    requestId: details.requestId,
    value: details.value,
    errorType: details.type,
  });
}
