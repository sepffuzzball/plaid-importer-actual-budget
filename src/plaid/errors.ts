/**
 * Safe extraction of Plaid/Axios error fields.
 *
 * The Plaid SDK (axios-based) throws errors whose `err.response.config.headers`,
 * `err.request._header`, `err.cause` and `err.config.data` can carry the
 * `PLAID-SECRET` / `PLAID-CLIENT-ID` credentials (and access tokens). Logging the
 * raw error object therefore risks leaking credentials. These helpers extract
 * only the primitive, bounded fields that are safe to log or persist and drop
 * everything else (message, stack, config, request, headers, response bodies).
 */

const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,79}$/;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;

/**
 * Upper cap on a raw `response.data` string/Buffer/ArrayBuffer body that we are
 * willing to decode. Larger bodies (or non-JSON binary PDFs) are left to the
 * safe primitive fallback so we never return raw text or binary.
 */
const MAX_RAW_BODY_BYTES = 64 * 1024;

export type SafePlaidError = {
  code?: string;
  errorType?: string;
  requestId?: string;
  status?: number;
};

// Fastify's logger type for `serializers.err` requires `message` and `stack`
// to be present, so the type advertises them even though the runtime object
// deliberately omits them (we never copy the raw error's message/stack).
export type SafeSerializedError = {
  type: string;
  message: string;
  stack: string;
} & SafePlaidError;

type MaybeResponse = {
  response?: { data?: unknown; status?: unknown };
};

function pickBoundedString(value: unknown, pattern: RegExp): string | undefined {
  if (typeof value === "string" && pattern.test(value)) {
    return value;
  }
  return undefined;
}

/** UTF-8 byte length of a string/Buffer/ArrayBuffer, or undefined otherwise. */
function rawBodyBytes(data: unknown): { bytes: number; text?: string } | undefined {
  if (typeof data === "string") {
    return { bytes: Buffer.byteLength(data, "utf8"), text: data };
  }
  if (Buffer.isBuffer(data)) {
    return { bytes: data.byteLength, text: data.toString("utf8") };
  }
  if (data instanceof ArrayBuffer) {
    const buf = Buffer.from(new Uint8Array(data));
    return { bytes: buf.byteLength, text: buf.toString("utf8") };
  }
  if (ArrayBuffer.isView(data)) {
    const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    return { bytes: buf.byteLength, text: buf.toString("utf8") };
  }
  return undefined;
}

/**
 * Return the decoded JSON object for a response body, tolerating raw
 * string/Buffer/ArrayBuffer payloads that carry JSON (the investment/preview
 * text and arraybuffer PDF failure paths) only when bounded to 64 KiB. Already
 * plain objects are used directly; unknown, unparseable or oversized bodies
 * return undefined so the caller falls back to a safe empty primitive set.
 */
function responseDataObject(data: unknown): Record<string, unknown> | undefined {
  if (
    data &&
    typeof data === "object" &&
    !Buffer.isBuffer(data) &&
    !(data instanceof ArrayBuffer) &&
    !ArrayBuffer.isView(data) &&
    !Array.isArray(data)
  ) {
    return data as Record<string, unknown>;
  }

  const raw = rawBodyBytes(data);
  if (raw === undefined || raw.bytes > MAX_RAW_BODY_BYTES) return undefined;
  try {
    const parsed = JSON.parse(raw.text!) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Not valid JSON: fall through to the safe primitive set.
  }
  return undefined;
}

/**
 * Extract only the primitive response fields that carry no credentials:
 * `response.data.error_code`, `response.data.error_type`,
 * `response.data.request_id` and `response.status`. Missing or malformed fields
 * are omitted. `response.data` may be a pre-parsed object OR a bounded
 * raw-JSON string/Buffer/ArrayBuffer; it is decoded only when it is <= 64 KiB
 * so an oversized body (or a binary PDF failure) never leaks raw text/binary.
 * Everything else (message, stack, display_message, config, request, headers,
 * response bodies) is dropped.
 */
export function safePlaidError(error: unknown): SafePlaidError {
  const out: SafePlaidError = {};
  if (!error || typeof error !== "object") {
    return out;
  }

  const response = (error as MaybeResponse).response;
  if (!response || typeof response !== "object") {
    return out;
  }

  const status = response.status;
  if (typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599) {
    out.status = status;
  }

  const record = responseDataObject(response.data);
  if (record !== undefined) {
    const code = pickBoundedString(record.error_code, ERROR_CODE_PATTERN);
    if (code !== undefined) out.code = code;
    const errorType = pickBoundedString(record.error_type, ERROR_CODE_PATTERN);
    if (errorType !== undefined) out.errorType = errorType;
    const requestId = pickBoundedString(record.request_id, REQUEST_ID_PATTERN);
    if (requestId !== undefined) out.requestId = requestId;
  }

  return out;
}

/**
 * Pino `err` serializer: maps any axios/Plaid error to a generic type plus the
 * safe fields only, and maps unknown errors to a generic type with no raw
 * message/stack. Credentials can never leak via `config`, `request`, `response`
 * or `cause` because none of those are copied.
 */
export function safeErrSerializer(err: unknown): SafeSerializedError {
  if (!err || typeof err !== "object") {
    return { type: "Error" } as SafeSerializedError;
  }

  const record = err as { constructor?: { name?: string }; name?: string };
  const name =
    typeof record.name === "string" && record.name.length > 0 ? record.name : null;
  const constructorName =
    typeof record.constructor?.name === "string" && record.constructor.name.length > 0
      ? record.constructor.name
      : null;
  const type = name ?? constructorName ?? "Error";

  // The runtime object intentionally omits `message`/`stack` (and never copies
  // config/request/response/cause), so no credential can surface.
  return { type, ...safePlaidError(err) } as SafeSerializedError;
}
