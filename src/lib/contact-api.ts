import {
  CONTACT_INTERESTS,
  validateContactForm,
  type ContactFormInput,
  type ContactPayload,
} from "./contact-form";

const MAX_BODY_BYTES = 16_384;
const MIN_COMPLETION_MS = 3_000;
const BREVO_MAX_NAME_LENGTH = 70;
const BREVO_ENDPOINT = "https://api.brevo.com/v3/smtp/email";
const interestLabels = new Map<string, string>(CONTACT_INTERESTS);

export type BrevoMessage = {
  sender: { email: string; name: string };
  to: { email: string; name: string }[];
  replyTo?: { email: string; name: string };
  subject: string;
  htmlContent: string;
  textContent: string;
};
export type BrevoTransport = (input: {
  apiKey: string;
  message: BrevoMessage;
}) => Promise<BrevoResult>;
export type BrevoResult = {
  ok: boolean;
  status: number;
  messageId?: string;
  reason?: BrevoFailureReason;
};
export type BrevoFailureReason =
  | "ip_not_authorised"
  | "api_key_rejected"
  | "no_credits"
  | "account_not_active"
  | "sender_rejected"
  | "rate_limited"
  | "provider_unavailable"
  | "rejected";
export type ContactDeliveryEvent = {
  event: "contact_delivery";
  email: "internal" | "acknowledgement";
  outcome: "accepted" | "failed";
  status?: number;
  messageId?: string;
  reason?: BrevoFailureReason | "timeout" | "network_error";
};
export type ContactEnvironment = {
  BREVO_API_KEY?: string;
  BREVO_SENDER_EMAIL?: string;
  BREVO_SENDER_NAME?: string;
  DEMANDPR_CONTACT_RECIPIENT?: string;
};
export type ContactRateLimiter = {
  check(client: string, now: number): boolean;
  size(): number;
};
export type ContactApiDependencies = {
  env: ContactEnvironment;
  transport: BrevoTransport;
  now: () => number;
  rateLimiter: ContactRateLimiter;
  log: (event: ContactDeliveryEvent) => void;
};

type RateEntry = { startedAt: number; count: number };

export function createContactRateLimiter(options: {
  maxClients: number;
  maxRequests: number;
  windowMs: number;
}): ContactRateLimiter {
  const clients = new Map<string, RateEntry>();
  return {
    check(client, now) {
      const current = clients.get(client);
      if (!current || now - current.startedAt >= options.windowMs) {
        if (!current && clients.size >= options.maxClients) {
          const oldest = clients.keys().next().value as string | undefined;
          if (oldest) clients.delete(oldest);
        }
        clients.set(client, { startedAt: now, count: 1 });
        return true;
      }
      clients.delete(client);
      clients.set(client, current);
      current.count += 1;
      return current.count <= options.maxRequests;
    },
    size: () => clients.size,
  };
}

export const brevoFetchTransport: BrevoTransport = async ({
  apiKey,
  message,
}) => {
  const response = await fetch(BREVO_ENDPOINT, {
    method: "POST",
    headers: {
      accept: "application/json",
      "api-key": apiKey,
      "content-type": "application/json",
    },
    body: JSON.stringify(message),
    signal: AbortSignal.timeout(10_000),
  });
  const body = await readProviderBody(response);
  if (response.ok) {
    return {
      ok: true,
      status: response.status,
      ...(isMessageId(body.messageId) ? { messageId: body.messageId } : {}),
    };
  }
  return {
    ok: false,
    status: response.status,
    reason: classifyBrevoFailure(response.status, body),
  };
};

async function readProviderBody(
  response: Response,
): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await response.json();
    return body && typeof body === "object"
      ? (body as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function isMessageId(value: unknown): value is string {
  return typeof value === "string" && /^<[\w.@+-]{1,200}>$/.test(value);
}

/**
 * Reduces a Brevo error to a fixed label. The provider's own message can quote
 * email addresses, so it is only inspected here and is never returned or logged.
 */
export function classifyBrevoFailure(
  status: number,
  body: Record<string, unknown>,
): BrevoFailureReason {
  const code = typeof body.code === "string" ? body.code : "";
  const message = typeof body.message === "string" ? body.message : "";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "provider_unavailable";
  if (code === "not_enough_credits") return "no_credits";
  if (code === "account_under_validation") return "account_not_active";
  if (status === 401)
    return /\bIP\b/i.test(message) ? "ip_not_authorised" : "api_key_rejected";
  if (status === 402) return "no_credits";
  if (status === 403 && /\bactivated\b/i.test(message))
    return "account_not_active";
  if (/\bsender\b|\bdomain\b/i.test(message)) return "sender_rejected";
  return "rejected";
}

export function createContactPostHandler(dependencies: ContactApiDependencies) {
  return async function POST(request: Request): Promise<Response> {
    const contentType = request.headers
      .get("content-type")
      ?.split(";", 1)[0]
      ?.trim()
      .toLowerCase();
    if (contentType !== "application/json")
      return failure(415, "invalid_request", "Send the enquiry as JSON.");

    const origin = request.headers.get("origin");
    if (!origin || !isAllowedOrigin(request, origin))
      return failure(
        403,
        "origin_rejected",
        "The enquiry request was rejected.",
      );

    const declaredLength = Number(request.headers.get("content-length") ?? 0);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES)
      return failure(413, "invalid_request", "The enquiry is too large.");

    let raw: string;
    try {
      raw = await request.text();
    } catch {
      return failure(
        400,
        "invalid_request",
        "The enquiry request could not be read.",
      );
    }
    if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES)
      return failure(413, "invalid_request", "The enquiry is too large.");

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return failure(400, "invalid_request", "The enquiry request is invalid.");
    }

    const input = parseInput(parsed);
    if (!input)
      return failure(
        400,
        "validation_error",
        "Check the enquiry information and try again.",
      );
    if (
      input.website.trim() ||
      dependencies.now() - input.startedAt < MIN_COMPLETION_MS
    )
      return failure(
        429,
        "spam_detected",
        "The enquiry could not be accepted.",
      );

    const validation = validateContactForm(input);
    if (!validation.ok)
      return failure(
        400,
        "validation_error",
        "Check the enquiry information and try again.",
      );

    const client = clientIdentifier(request);
    if (!dependencies.rateLimiter.check(client, dependencies.now()))
      return failure(
        429,
        "rate_limited",
        "Too many enquiries were submitted. Please wait and try again.",
      );

    const configuration = readConfiguration(dependencies.env);
    if (!configuration)
      return failure(
        503,
        "configuration_error",
        "The enquiry service is temporarily unavailable.",
      );

    const messages = buildMessages(
      validation.payload,
      configuration,
      new Date(dependencies.now()),
    );
    const deliver = (
      email: ContactDeliveryEvent["email"],
      message: BrevoMessage,
    ) => deliverMessage(dependencies, configuration.apiKey, email, message);

    // The acknowledgement says the enquiry was received, so it is only sent
    // once Brevo has accepted Demand PR's own copy.
    if (!(await deliver("internal", messages.internal)))
      return providerFailure();

    // Demand PR has the enquiry by now. Reporting a failure would prompt the
    // visitor to send it again, so only the confirmation wording changes.
    const acknowledged = await deliver(
      "acknowledgement",
      messages.acknowledgement,
    );
    return jsonResponse(200, {
      ok: true,
      message: acknowledged
        ? "Your enquiry has been sent to Demand PR. A confirmation email is on its way."
        : "Your enquiry has been sent to Demand PR. Your confirmation email may not arrive, but there is no need to submit the form again.",
    });
  };
}

async function deliverMessage(
  { transport, log }: Pick<ContactApiDependencies, "transport" | "log">,
  apiKey: string,
  email: ContactDeliveryEvent["email"],
  message: BrevoMessage,
): Promise<boolean> {
  try {
    const result = await transport({ apiKey, message });
    log({
      event: "contact_delivery",
      email,
      outcome: result.ok ? "accepted" : "failed",
      status: result.status,
      ...(result.messageId ? { messageId: result.messageId } : {}),
      ...(result.reason ? { reason: result.reason } : {}),
    });
    return result.ok;
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    log({
      event: "contact_delivery",
      email,
      outcome: "failed",
      reason: timedOut ? "timeout" : "network_error",
    });
    return false;
  }
}

/** Writes one line of JSON. Events hold no visitor data and no credentials. */
export function logContactDelivery(event: ContactDeliveryEvent) {
  const line = JSON.stringify(event);
  if (event.outcome === "failed") console.error(line);
  else console.info(line);
}

function isAllowedOrigin(request: Request, origin: string) {
  try {
    const requestUrl = new URL(request.url);
    if (origin === requestUrl.origin) return true;
    const host = request.headers.get("host")?.trim();
    if (!host) return false;
    const forwardedProtocol = request.headers
      .get("x-forwarded-proto")
      ?.split(",", 1)[0]
      ?.trim()
      .toLowerCase();
    const protocol =
      forwardedProtocol === "http" || forwardedProtocol === "https"
        ? `${forwardedProtocol}:`
        : requestUrl.protocol;
    return origin === `${protocol}//${host}`;
  } catch {
    return false;
  }
}

function parseInput(
  value: unknown,
): (ContactFormInput & { startedAt: number }) | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const strings = [
    "fullName",
    "organisation",
    "workEmail",
    "phone",
    "country",
    "interest",
    "targetMarkets",
    "contactMethod",
    "message",
    "website",
  ] as const;
  if (strings.some((key) => typeof record[key] !== "string")) return null;
  if (
    typeof record.consent !== "boolean" ||
    typeof record.startedAt !== "number" ||
    !Number.isFinite(record.startedAt)
  )
    return null;
  if (
    record.startedAt < 0 ||
    strings.some((key) =>
      hasUnsafeControls(record[key] as string, key === "message"),
    )
  )
    return null;
  return record as ContactFormInput & { startedAt: number };
}

function hasUnsafeControls(value: string, allowLineBreaks: boolean) {
  return [...value].some((character) => {
    const codePoint = character.charCodeAt(0);
    const isAllowedWhitespace =
      allowLineBreaks && [0x09, 0x0a, 0x0d].includes(codePoint);
    return codePoint === 0x7f || (codePoint < 0x20 && !isAllowedWhitespace);
  });
}

function readConfiguration(env: ContactEnvironment) {
  const apiKey = env.BREVO_API_KEY?.trim();
  const senderEmail = env.BREVO_SENDER_EMAIL?.trim();
  const senderName = env.BREVO_SENDER_NAME?.trim();
  const recipient = env.DEMANDPR_CONTACT_RECIPIENT?.trim();
  if (!apiKey || !senderEmail || !senderName || !recipient) return null;
  return { apiKey, senderEmail, senderName, recipient };
}

function clientIdentifier(request: Request) {
  const forwarded = request.headers
    .get("x-forwarded-for")
    ?.split(",", 1)[0]
    ?.trim();
  return forwarded || request.headers.get("x-real-ip")?.trim() || "unknown";
}

function failure(status: number, code: string, message: string) {
  return jsonResponse(status, { ok: false, code, message });
}

function jsonResponse(status: number, body: object) {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store" },
  });
}
function providerFailure() {
  return failure(
    502,
    "provider_error",
    "The enquiry service could not confirm delivery. Please try again.",
  );
}

function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** Brevo rejects the whole email when a display name exceeds its limit. */
function providerName(value: string) {
  return [...value].slice(0, BREVO_MAX_NAME_LENGTH).join("").trim();
}

function brandedHtml(title: string, content: string) {
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>@media(max-width:600px){.card{padding:24px!important}.brand{font-size:18px!important}}</style></head><body style="margin:0;background:#f8f1e8;font-family:Arial,Helvetica,sans-serif;color:#32141b"><div style="display:none;max-height:0;overflow:hidden">Demand PR Ltd — ${escapeHtml(title)}</div><table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center" style="padding:24px 12px"><table role="presentation" width="100%" style="max-width:640px;background:#ffffff;border-top:6px solid #6a1b2d"><tr><td class="card" style="padding:36px"><div class="brand" style="color:#32141b;font-size:20px;font-weight:800;letter-spacing:.08em">Demand <span style="color:#6a1b2d">PR</span> <span style="color:#d4b16a">Ltd</span></div><h1 style="color:#32141b;font-size:26px;line-height:1.25">${escapeHtml(title)}</h1>${content}<p style="margin-top:32px;border-top:1px solid #e3d4c6;padding-top:20px;color:#6a1b2d;font-weight:700">Connecting Business. Enabling Growth. Delivering Opportunities.</p></td></tr></table></td></tr></table></body></html>`;
}

function buildMessages(
  payload: ContactPayload,
  config: NonNullable<ReturnType<typeof readConfiguration>>,
  received: Date,
) {
  const interest = interestLabels.get(payload.interest) ?? payload.interest;
  const method =
    payload.contactMethod === "email"
      ? "Email"
      : payload.contactMethod === "telephone"
        ? "Telephone"
        : "WhatsApp";
  const rows: [string, string][] = [
    ["Full name", payload.fullName],
    ["Organisation", payload.organisation],
    ["Work email", payload.workEmail],
    ["Phone", payload.phone || "Not supplied"],
    ["Country / region", payload.country],
    ["Area of interest", interest],
    ["Target markets", payload.targetMarkets],
    ["Preferred contact method", method],
    ["Objectives", payload.message],
    ["Received (UTC)", received.toISOString()],
  ];
  const internalText = `Demand PR — new consultation enquiry\n\n${rows.map(([label, value]) => `${label}: ${value}`).join("\n")}`;
  const internalRows = rows
    .map(
      ([label, value]) =>
        `<tr><th align="left" valign="top" style="padding:8px;color:#6a1b2d">${escapeHtml(label)}</th><td style="padding:8px;white-space:pre-wrap">${escapeHtml(value)}</td></tr>`,
    )
    .join("");
  const firstName = payload.fullName.split(/\s+/)[0] || payload.fullName;
  const acknowledgementText = `Hello ${firstName},\n\nThank you for contacting Demand PR. We confirm receipt of your enquiry about ${interest}, with target-market context: ${payload.targetMarkets}.\n\nFor your privacy, do not reply to this acknowledgement with sensitive information.\n\nDemand PR Ltd\nConnecting Business. Enabling Growth. Delivering Opportunities.`;
  const acknowledgementContent = `<p>Hello ${escapeHtml(firstName)},</p><p>Thank you for contacting Demand PR. We confirm receipt of your enquiry about <strong>${escapeHtml(interest)}</strong>, with target-market context: ${escapeHtml(payload.targetMarkets)}.</p><p>For your privacy, do not reply to this acknowledgement with sensitive information.</p>`;
  const sender = {
    email: config.senderEmail,
    name: providerName(config.senderName),
  };
  const visitor = {
    email: payload.workEmail,
    name: providerName(payload.fullName),
  };
  return {
    internal: {
      sender,
      to: [{ email: config.recipient, name: "Demand PR enquiries" }],
      replyTo: visitor,
      subject: `New Demand PR enquiry — ${interest}`,
      textContent: internalText,
      htmlContent: brandedHtml(
        "New consultation enquiry",
        `<table role="presentation" width="100%">${internalRows}</table>`,
      ),
    },
    acknowledgement: {
      sender,
      to: [visitor],
      subject: "Demand PR — we received your enquiry",
      textContent: acknowledgementText,
      htmlContent: brandedHtml(
        "We received your enquiry",
        acknowledgementContent,
      ),
    },
  };
}
