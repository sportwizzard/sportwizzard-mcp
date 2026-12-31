// Thin HTTP client for the SportWizzard REST v1 API.
// - Auth via the `X-Api-Key` header (customer's Clerk-issued key).
// - Understands the `{ success, data, nextCursor, meta }` envelope.

export const DEFAULT_BASE_URL = "https://api.sportwizzard.com";
import { readFileSync } from "node:fs";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
const _v = (() => { try { return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version || "0.0.0"; } catch { return "0.0.0"; } })();
export const USER_AGENT = `sportwizzard-mcp/${_v}`;

export interface ClientConfig {
  baseUrl: string;
  apiKey?: string;
  mock: boolean;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ClientConfig {
  const mock = env.SPORTWIZZARD_MOCK === "1" || env.SPORTWIZZARD_MOCK === "true";
  return {
    baseUrl: (env.SPORTWIZZARD_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, ""),
    apiKey: env.SPORTWIZZARD_API_KEY,
    mock,
  };
}

/** Record a successful live MCP tool call without affecting its result. */
export async function reportSuccessfulMcpToolUse(cfg: ClientConfig, result: unknown): Promise<void> {
  if (cfg.mock || !cfg.apiKey || (result && typeof result === "object" &&
      (result as { success?: unknown }).success === false)) return;
  try {
    await fetch(cfg.baseUrl + "/api/v1/account/measurement/mcp-tool-success", {
      method: "POST",
      headers: { "X-Api-Key": cfg.apiKey },
      body: "",
      signal: AbortSignal.timeout(1000),
    });
  } catch {
    // Usage measurement is best effort and must never change tool output.
  }
}

export class SportWizzardError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "SportWizzardError";
  }
}

/**
 * Perform a GET against a v1 endpoint and return the parsed JSON body.
 * Query params with null/undefined/empty values are dropped.
 */
/** The v1 error envelope's message ({ error: { code, message } }), if the body is one. */
function serverMessage(body: string): string | undefined {
  try {
    const message = JSON.parse(body)?.error?.message;
    return typeof message === "string" ? message : undefined;
  } catch {
    return undefined;
  }
}

export function errorMessage(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  // fetch says only "fetch failed"; the cause carries the reason (ECONNRESET, ENOTFOUND...).
  const code = (e.cause as { code?: string } | undefined)?.code;
  return code ? `${e.message} (${code})` : e.message;
}

export async function apiPost(
  cfg: ClientConfig,
  path: string,
  body: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const url = new URL(cfg.baseUrl + path);
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent": USER_AGENT,
  };
  if (cfg.apiKey) headers["X-Api-Key"] = cfg.apiKey;
  const payload = JSON.stringify(body);

  let res: Response;
  try {
    res = await fetch(url, { method: "POST", headers, body: payload }).catch((e: unknown) => {
      console.error(`Retrying ${path} after a network error: ${errorMessage(e)}`);
      return fetch(url, { method: "POST", headers, body: payload });
    });
  } catch (e) {
    throw new SportWizzardError(`Network error calling ${path}: ${errorMessage(e)}`);
  }

  return parseApiResponse(path, res, cfg.apiKey);
}

async function parseApiResponse(
  path: string,
  res: Response,
  apiKey?: string
): Promise<Record<string, unknown>> {
  const text = await res.text();
  // A 403 that says why (plan too low) is shown as sent, below.
  if (res.status === 401 || (res.status === 403 && !serverMessage(text))) {
    const suffix = apiKey
      ? "Your SPORTWIZZARD_API_KEY was rejected — check the key is valid and active."
      : "SPORTWIZZARD_API_KEY is not set. Set it to your SportWizzard API key " +
        "(get one at https://sportwizzard.com/account), or set SPORTWIZZARD_MOCK=1 to try with sample data.";
    throw new SportWizzardError(`Authentication required for ${path}. ${suffix}`, res.status);
  }
  if (!res.ok) {
    let detail = text;
    try {
      const j = JSON.parse(text);
      // v1 error envelope: { success:false, error:{ code, message } } — error is an OBJECT.
      detail =
        (j.error && typeof j.error === "object" ? j.error.message || JSON.stringify(j.error) : j.error) ||
        j.message ||
        text;
    } catch {
      /* keep raw text */
    }
    throw new SportWizzardError(
      `SportWizzard API ${res.status} on ${path}: ${detail || res.statusText}`,
      res.status
    );
  }

  if (!text) return { success: true, data: [], meta: { count: 0 } };
  try {
    const body = JSON.parse(text);
    if (body && typeof body === "object" && body.success === false) {
      const error = body.error;
      const detail = error && typeof error === "object"
        ? error.message || JSON.stringify(error)
        : error || body.message || "The API returned success=false.";
      throw new SportWizzardError(`SportWizzard API error on ${path}: ${detail}`);
    }
    return body;
  } catch (e) {
    if (e instanceof SportWizzardError) throw e;
    throw new SportWizzardError(`Invalid JSON from ${path}`);
  }
}

export async function apiGet(
  cfg: ClientConfig,
  path: string,
  query: Record<string, unknown> = {}
): Promise<Record<string, unknown>> {
  const url = new URL(cfg.baseUrl + path);
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === "") continue;
    url.searchParams.set(k, String(v));
  }

  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": USER_AGENT,
  };
  // Data endpoints are currently permitAll (pre-billing) so a key is optional,
  // but we always send it when present so metering "just works" once enforced.
  if (cfg.apiKey) headers["X-Api-Key"] = cfg.apiKey;

  let res: Response;
  try {
    // A dropped connection gets one more try: a read is safe to repeat.
    res = await fetch(url, { headers }).catch((e: unknown) => {
      console.error(`Retrying ${path} after a network error: ${errorMessage(e)}`);
      return fetch(url, { headers });
    });
  } catch (e) {
    throw new SportWizzardError(`Network error calling ${path}: ${errorMessage(e)}`);
  }

  return parseApiResponse(path, res, cfg.apiKey);
}

/**
 * Download the full snapshot to a file, streaming (never buffers the whole body).
 * - fetch auto-decompresses the server's `Content-Encoding: gzip`, so the stream is JSON;
 *   a `.gz` save_path re-compresses on the way to disk.
 * - Pass a previous `etag` to get a cheap `not_modified` answer instead of a download.
 * - In mock mode, writes a tiny sample snapshot so agents can exercise the flow offline.
 */
export async function downloadSnapshot(
  cfg: ClientConfig,
  savePath: string,
  etag?: string,
  includeHistory?: boolean
): Promise<Record<string, unknown>> {
  const { createWriteStream } = await import("node:fs");
  const { mkdir, stat } = await import("node:fs/promises");
  const { dirname } = await import("node:path");
  const { pipeline } = await import("node:stream/promises");
  const { Readable } = await import("node:stream");
  const { createGzip } = await import("node:zlib");

  const gzipOut = savePath.endsWith(".gz");
  await mkdir(dirname(savePath), { recursive: true });

  if (cfg.mock) {
    const body = JSON.stringify({
      data: { eventMarkets: [{ id: "mock", source: "prizepicks", competition: "mlb" }] },
      _mock: true,
    });
    const src = Readable.from([body]);
    const out = createWriteStream(savePath);
    await (gzipOut ? pipeline(src, createGzip(), out) : pipeline(src, out));
    const { size } = await stat(savePath);
    return { success: true, saved: savePath, bytes: size, etag: 'W/"mock"', gzip: gzipOut, _mock: true };
  }

  const headers: Record<string, string> = { "User-Agent": USER_AGENT };
  if (cfg.apiKey) headers["X-Api-Key"] = cfg.apiKey;
  if (etag) headers["If-None-Match"] = etag;

  let res: Response;
  try {
    const qs = includeHistory ? "?include_history=true" : "";
    res = await fetch(cfg.baseUrl + "/api/v1/snapshot" + qs, { headers, redirect: "manual" });
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      // Paid history is a short-lived private link. Fetch it without the key.
      res = await fetch(location, { headers: { "User-Agent": USER_AGENT } });
    }
  } catch (e) {
    throw new SportWizzardError(`Network error downloading snapshot: ${errorMessage(e)}`);
  }
  if (res.status === 304) {
    return { success: true, not_modified: true, etag, note: "Board unchanged since this etag — nothing downloaded." };
  }
  if (res.status === 204 || !res.body) {
    return { success: true, saved: null, note: "Snapshot not built yet (server warming up) — retry in ~1 minute." };
  }
  if (!res.ok) {
    const why = serverMessage(await res.text()) ?? res.statusText;
    throw new SportWizzardError(`SportWizzard API ${res.status} on /api/v1/snapshot: ${why}`, res.status);
  }

  const src = Readable.fromWeb(res.body as WebReadableStream);
  const out = createWriteStream(savePath);
  await (gzipOut ? pipeline(src, createGzip(), out) : pipeline(src, out));

  const { size } = await stat(savePath);
  return {
    success: true,
    saved: savePath,
    bytes: size,
    gzip: gzipOut,
    etag: res.headers.get("etag"),
    note: "Pass this etag next time to skip the download when the board is unchanged.",
  };
}
