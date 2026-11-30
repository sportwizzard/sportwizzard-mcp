// Shared MCP `Server` construction — used by both the stdio entry point
// (index.ts) and the remote Streamable HTTP entry point (httpServer.ts).
// Keeping this in one place means both transports register the exact same
// tool set, schemas and call semantics; only the transport differs.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { readFileSync } from "node:fs";
import { apiGet, downloadSnapshot, ClientConfig, SportWizzardError, reportSuccessfulMcpToolUse } from "./client.js";
import { mockFor } from "./mock.js";

/** Package version, read from package.json so serverInfo never drifts from the release. */
const PKG_VERSION: string = (() => {
  try {
    return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version || "0.0.0";
  } catch {
    return "0.0.0";
  }
})();
import { TOOLS, ToolDef, ToolParam } from "./tools.js";

function jsonSchemaType(t: ToolParam["type"]): string {
  return t === "integer" ? "integer" : t; // string | number | integer | boolean
}

interface SchemaProperty {
  type: string;
  description: string;
  enum?: string[];
}

function inputSchema(def: ToolDef) {
  const properties: Record<string, SchemaProperty> = {};
  const required: string[] = [];
  for (const p of def.pathParams ?? []) {
    const s: SchemaProperty = { type: jsonSchemaType(p.type), description: p.description };
    if (p.enum) s.enum = p.enum;
    properties[p.name] = s;
    required.push(p.name);
  }
  for (const p of def.localParams ?? []) {
    properties[p.name] = { type: jsonSchemaType(p.type), description: p.description };
    if (p.name === "save_path") required.push(p.name); // only save_path is mandatory
  }
  for (const p of def.queryParams ?? []) {
    const s: SchemaProperty = { type: jsonSchemaType(p.type), description: p.description };
    if (p.enum) s.enum = p.enum;
    properties[p.name] = s;
    if (p.required) required.push(p.name);
  }
  return {
    type: "object" as const,
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties: false,
  };
}

function okResult(body: unknown) {
  // Surface pagination explicitly so the agent knows when/how to page.
  const nextCursor = body && typeof body === "object" ? (body as { nextCursor?: unknown }).nextCursor : undefined;
  const payload = nextCursor
    ? { ...(body as object), _paging: `More rows available. Call again with cursor="${nextCursor}".` }
    : body;
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  };
}

function errorResult(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

/** Quote one argument for a POSIX shell command returned to the remote caller. */
function quotePosixShellArgument(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Build a fully-wired MCP `Server` bound to a specific caller's config
 * (base URL / API key / mock flag) and tool set. Callers connect it to
 * whichever `Transport` they're using (stdio, Streamable HTTP, ...).
 *
 * @param cfg   Per-connection client config (the caller's API key, for HTTP).
 * @param tools Tool set to expose. Defaults to the full TOOLS registry
 *              (stdio); the HTTP transport passes a filtered subset that
 *              excludes tools that don't make sense over a remote connection
 *              (see tools.ts `remoteSafe`).
 */
export function buildServer(cfg: ClientConfig, tools: ToolDef[] = TOOLS): Server {
  const byName = new Map(tools.map((t) => [t.name, t]));

  const server = new Server(
    { name: "sportwizzard-mcp", version: PKG_VERSION },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: inputSchema(t),
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const def = byName.get(req.params.name);
    if (!def) {
      return errorResult(`Unknown tool: ${req.params.name}`);
    }
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;

    // Remote variant: hand the agent the CDN URL + a command to run in ITS OWN
    // shell (the hosted server cannot and should not touch customer disks).
    if (def.name === "download_snapshot" && def.snapshotUrlMode) {
      const savePath = String(args.save_path ?? "/tmp/sportwizzard-snapshot.json.gz");
      const withHistory = args.include_history === true || args.include_history === "true";
      // Price history is paid. With an API key the history comes from the keyed route, which
      // answers 302 to a short-lived private link (the key never goes to the storage host).
      const keyed = withHistory && Boolean(cfg.apiKey);
      const url = keyed
        ? `${cfg.baseUrl}/api/v1/snapshot?include_history=true`
        : withHistory
          ? (process.env.SPORTWIZZARD_SNAPSHOT_HISTORY_URL ?? "https://data.sportwizzard.com/snapshot-with-history.json.gz")
          : (process.env.SPORTWIZZARD_SNAPSHOT_URL ?? "https://data.sportwizzard.com/snapshot.json.gz");
      try {
        // A keyed history call is charged, so it is not probed with HEAD first.
        const head = keyed ? undefined : await fetch(url, { method: "HEAD" });
        if (head && !head.ok) return errorResult(`Snapshot CDN returned HTTP ${head.status}.`);
        const etag = head?.headers.get("etag") ?? undefined;
        const size = head?.headers.get("content-length") ?? undefined;
        if (args.etag && etag && String(args.etag) === etag) {
          const result = { not_modified: true, etag, note: "Board unchanged since your last download — nothing to do." };
          await reportSuccessfulMcpToolUse(cfg, result);
          return okResult(result);
        }
        // The CDN stores gzip but transparently DECOMPRESSES in transit unless
        // the client asks for gzip (verified live: plain GET streams ~600MB
        // JSON; Accept-Encoding: gzip delivers the ~70MB stored object).
        const gz = savePath.endsWith(".gz");
        const quotedPath = quotePosixShellArgument(savePath);
        const quotedUrl = quotePosixShellArgument(url);
        // The keyed route answers the stored bytes (.gz) or a 302 (history, switched off). The
        // key is read from SPORTWIZZARD_API_KEY in the agent's shell, never printed here.
        const keyedCommand = `u=$(curl -sS ${gz ? "" : "--compressed "}-H "X-Api-Key: $SPORTWIZZARD_API_KEY" -o ${quotedPath} -w '%{redirect_url}' ${quotedUrl}) && if [ -n "$u" ]; then curl -sS ${gz ? "" : "--compressed "}-o ${quotedPath} "$u"; fi`;
        const saveCommand = keyed
          ? keyedCommand
          : gz
            ? `curl -sS -H 'Accept-Encoding: gzip' -o ${quotedPath} ${quotedUrl}`
            : `curl -sS -o ${quotedPath} ${quotedUrl}`;
        const result = {
          download_url: keyed ? undefined : url,
          etag,
          size_bytes_compressed: size ? Number(size) : undefined,
          format: withHistory
            ? "full live board WITH every selection's selectionPrice, refreshed ~every 5 min; .gz save_path keeps the gzip, other paths save decompressed JSON (~10x larger)"
            : "full live board (selectionPrice null on every selection — pass include_history=true for line movement), refreshed ~every 30s; .gz save_path keeps the gzip, other paths save decompressed JSON (~10x larger)",
          save_command: saveCommand,
          instructions: keyed
            ? "Run save_command in your own shell where SPORTWIZZARD_API_KEY is exported (paid history, charged per call). The download goes straight from SportWizzard storage to your disk and does not pass through this MCP server."
            : "Run save_command in your own shell on the machine where you want the file. The download goes straight from the CDN to your disk — it does not pass through this MCP server and will not enter your context window. Keep the etag and pass it on the next call to skip unchanged downloads.",
        };
        await reportSuccessfulMcpToolUse(cfg, result);
        return okResult(result);
      } catch (e) {
        return errorResult(`Could not reach the snapshot CDN: ${String(e)}`);
      }
    }

    // Custom handler: snapshot download streams to disk instead of returning the body.
    if (def.name === "download_snapshot") {
      const savePath = String(args.save_path ?? "");
      if (!savePath || !savePath.startsWith("/")) {
        return errorResult("Parameter 'save_path' must be an absolute file path (e.g. /tmp/snapshot.json or /tmp/snapshot.json.gz).");
      }
      try {
        const meta = await downloadSnapshot(cfg, savePath, args.etag ? String(args.etag) : undefined,
          args.include_history === true || args.include_history === "true");
        await reportSuccessfulMcpToolUse(cfg, meta);
        return okResult(meta);
      } catch (e) {
        const msg = e instanceof SportWizzardError ? e.message : `Unexpected error: ${String(e)}`;
        return errorResult(msg);
      }
    }

    // Build path (fill {placeholders}) and split remaining args into query.
    let path = def.path;
    const pathNames = new Set((def.pathParams ?? []).map((p) => p.name));
    for (const p of def.pathParams ?? []) {
      // Accept `id` as a forgiving alias for a sole `*_id` path param — agents
      // commonly guess `id` (e.g. get_event) since the REST detail routes are
      // conceptually keyed by id.
      let v = args[p.name];
      if ((v === undefined || v === null || v === "") && p.name.endsWith("_id") && args.id != null) {
        v = args.id;
      }
      if (v === undefined || v === null || v === "") {
        return errorResult(`Missing required parameter '${p.name}' for ${def.name}`);
      }
      path = path.replace(`{${p.name}}`, encodeURIComponent(String(v)));
      pathNames.add("id"); // don't also forward the alias as a query param
    }
    const query: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(args)) {
      if (!pathNames.has(k)) query[k] = v;
    }

    if (def.name === "get_event_odds") {
      const eventId = query.event_id ?? query.id;
      if (typeof eventId !== "string" || !/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(eventId)) {
        return errorResult("event_id must be an event UUID from list_events.");
      }
      query.event_id = eventId.toLowerCase();
      delete query.id;
      const limit = query.limit ?? 10;
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 50) {
        return errorResult("limit must be an integer from 1 to 50.");
      }
      query.limit = limit;
    }

    // Mock mode: return canned data, no network, no key required.
    if (cfg.mock) {
      return okResult(mockFor(def.mockKey));
    }

    // Live mode. Data endpoints are currently permitAll (pre-billing), so we make
    // the call even without a key. Once metering is enforced the server replies
    // 401/403 and the client turns that into a clear "set your API key" message.
    try {
      const body = await apiGet(cfg, path, query);
      await reportSuccessfulMcpToolUse(cfg, body);
      return okResult(body);
    } catch (e) {
      const msg =
        e instanceof SportWizzardError ? e.message : `Unexpected error: ${String(e)}`;
      return errorResult(msg);
    }
  });

  return server;
}
