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
import { apiGet, apiPost, downloadSnapshot, ClientConfig, SportWizzardError, reportSuccessfulMcpToolUse } from "./client.js";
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
  if (def.bodySchema) return def.bodySchema;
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

    // Remote variant: the hosted server cannot and should not touch customer disks, so it hands the
    // agent a command that downloads with the customer's own key from the same route stdio uses.
    if (def.name === "download_snapshot" && def.snapshotUrlMode) {
      const savePath = String(args.save_path ?? "/tmp/sportwizzard-snapshot.json.gz");
      const withHistory = args.include_history === true || args.include_history === "true";
      const url = `${cfg.baseUrl}/api/v1/snapshot${withHistory ? "?include_history=true" : ""}`;
      // The route answers gzip bytes, so a .gz save_path keeps them and --compressed unpacks them.
      const compressed = savePath.endsWith(".gz") ? "" : "--compressed ";
      const quotedPath = quotePosixShellArgument(savePath);
      const quotedUrl = quotePosixShellArgument(url);
      // With history the route may answer a 302 to private storage, fetched without the key.
      // The key is read from SPORTWIZZARD_API_KEY in the agent's shell, never printed here.
      const saveCommand = `u=$(curl -fsS ${compressed}-H "X-Api-Key: $SPORTWIZZARD_API_KEY" -o ${quotedPath} -w '%{redirect_url}' ${quotedUrl}) && if [ -n "$u" ]; then curl -fsS ${compressed}-o ${quotedPath} "$u"; fi`;
      const result = {
        url,
        format: withHistory
          ? "full live board WITH every selection's selectionPrice; .gz save_path keeps the gzip, other paths save decompressed JSON (~10x larger)"
          : "full live board (selectionPrice null on every selection — pass include_history=true for line movement); .gz save_path keeps the gzip, other paths save decompressed JSON (~10x larger)",
        save_command: saveCommand,
        instructions:
          "Run save_command in your own shell with SPORTWIZZARD_API_KEY set to your API key. It needs the Wizard or Archmage plan: curl fails with 401 without a valid key, 403 on a lower plan and 402 when the plan's monthly credits are used up (email support@sportwizzard.com for more). The file goes straight to your disk and does not pass through this MCP server.",
      };
      await reportSuccessfulMcpToolUse(cfg, result);
      return okResult(result);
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
      const body =
        def.method === "POST"
          ? await apiPost(cfg, path, args)
          : await apiGet(cfg, path, query);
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
