import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { Duplex } from "node:stream";
import type { MailChatApi } from "../../core/src/index.js";
import type {
  ConversationExport,
  ConversationExportOptions,
  EntityId,
  ForwardInput,
  MailChatEvent,
  MailChatEventListener,
  ReplyInput,
  SearchQuery,
  SendMessageInput,
  SyncOptions,
} from "../../types/src/index.js";

/**
 * HTTP/WebSocket port over the core engine. Hosts can adapt this contract to Fastify,
 * Express, native Node HTTP, or another runtime without leaking transport details into core.
 */
export interface MailChatServerPort {
  readonly engine: MailChatRealtimeApi;
  handleHttp(request: MailChatHttpRequest): Promise<MailChatHttpResponse>;
  subscribe(listener: MailChatServerEventListener): () => void;
  handleUpgrade?(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<void>;
}

export type MailChatServerEventListener = (event: MailChatEvent) => void;

export interface MailChatRealtimeApi extends MailChatApi {
  on(listener: MailChatEventListener): () => void;
  replyAll(input: ReplyInput): Promise<unknown>;
  search(query: SearchQuery): Promise<unknown>;
}

export interface MailChatHttpRequest {
  readonly method: "GET" | "POST" | "OPTIONS";
  readonly path: string;
  readonly query?: Record<string, string | undefined> | undefined;
  readonly body?: unknown;
}

export interface MailChatHttpResponse {
  readonly status: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string> | undefined;
  readonly rawBody?: string | Buffer | undefined;
}

export interface MailChatApiError {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly details?: unknown;
  };
}

export interface LocalMailChatService {
  readonly api: MailChatHttpApi;
  readonly server: Server;
  readonly url: string;
  close(): Promise<void>;
}

export interface LocalMailChatServiceOptions {
  readonly host?: string | undefined;
  readonly port?: number | undefined;
}

/**
 * Framework-neutral route adapter for applications exposing the engine over HTTP.
 */
export class MailChatHttpApi implements MailChatServerPort {
  public readonly engine: MailChatRealtimeApi;

  public constructor(engine: MailChatRealtimeApi) {
    this.engine = engine;
  }

  public subscribe(listener: MailChatServerEventListener): () => void {
    return this.engine.on(listener);
  }

  public async handleHttp(request: MailChatHttpRequest): Promise<MailChatHttpResponse> {
    try {
      return await this.route(request);
    } catch (error) {
      return apiError(500, "internal_error", errorMessage(error));
    }
  }

  private async route(request: MailChatHttpRequest): Promise<MailChatHttpResponse> {
    if (request.method === "OPTIONS") {
      return { status: 204, headers: corsHeaders() };
    }

    if (request.method === "GET" && request.path === "/openapi.json") {
      return ok(mailChatOpenApiSchema);
    }

    if (request.method === "POST" && request.path === "/sync") {
      return ok(await this.engine.sync(asObject<SyncOptions>(request.body)));
    }

    if (request.method === "GET" && request.path === "/chats") {
      return ok(await this.engine.listChats());
    }

    const chatTopics = matchPath(request.path, /^\/chats\/([^/]+)\/topics$/);
    if (request.method === "GET" && chatTopics) {
      return ok(await this.engine.listTopics(decodeId(chatTopics[1])));
    }

    const topicMessages = matchPath(request.path, /^\/topics\/([^/]+)\/messages$/);
    if (request.method === "GET" && topicMessages) {
      return ok(await this.engine.listMessages(decodeId(topicMessages[1])));
    }

    const topicExport = matchPath(request.path, /^\/topics\/([^/]+)\/export\.(md|json)$/);
    if (request.method === "GET" && topicExport) {
      return exportResponse(
        await this.engine.exportTopic(
          decodeId(topicExport[1]),
          exportOptions(topicExport[2], request.query),
        ),
      );
    }

    const chatExport = matchPath(request.path, /^\/chats\/([^/]+)\/export\.(md|json)$/);
    if (request.method === "GET" && chatExport) {
      return exportResponse(
        await this.engine.exportChat(
          decodeId(chatExport[1]),
          exportOptions(chatExport[2], request.query),
        ),
      );
    }

    if (request.method === "POST" && request.path === "/messages") {
      return ok(await this.engine.sendMessage(asObject<SendMessageInput>(request.body)));
    }

    if (request.method === "POST" && request.path === "/messages/reply") {
      return ok(await this.engine.reply(asObject<ReplyInput>(request.body)));
    }

    if (request.method === "POST" && request.path === "/messages/reply-all") {
      return ok(await this.engine.replyAll(asObject<ReplyInput>(request.body)));
    }

    if (request.method === "POST" && request.path === "/messages/forward") {
      return ok(await this.engine.forward(asObject<ForwardInput>(request.body)));
    }

    if (request.method === "POST" && request.path === "/search") {
      return ok(await this.engine.search(asObject<SearchQuery>(request.body)));
    }

    const markRead = matchPath(request.path, /^\/messages\/([^/]+)\/read$/);
    if (request.method === "POST" && markRead) {
      await this.engine.markRead(decodeId(markRead[1]));
      return { status: 204 };
    }

    const attachment = matchPath(request.path, /^\/attachments\/([^/]+)$/);
    if (request.method === "GET" && attachment) {
      const stored = await this.engine.getAttachment(decodeId(attachment[1]));
      return stored ? ok(stored) : apiError(404, "not_found", "Attachment not found");
    }

    return apiError(404, "not_found", "Route not found");
  }
}

export async function handleNodeJsonRequest(
  api: MailChatHttpApi,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const url = new URL(request.url ?? "/", "http://localhost");

  if (request.method === "GET" && url.pathname === "/events") {
    streamSseEvents(api, response);
    return;
  }

  const result = await api.handleHttp({
    method: toHttpMethod(request.method),
    path: url.pathname,
    query: Object.fromEntries(url.searchParams.entries()),
    body: await readJsonBody(request),
  });
  writeJsonResponse(response, result);
}

export async function startLocalMailChatService(
  engine: MailChatRealtimeApi,
  options: LocalMailChatServiceOptions = {},
): Promise<LocalMailChatService> {
  const api = new MailChatHttpApi(engine);
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  const server = createServer((request, response) => {
    void handleNodeJsonRequest(api, request, response);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;

  return {
    api,
    server,
    url: `http://${host}:${actualPort}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      }),
  };
}

export function streamSseEvents(api: MailChatHttpApi, response: ServerResponse): () => void {
  response.writeHead(200, {
    ...corsHeaders(),
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "content-type": "text/event-stream; charset=utf-8",
  });
  response.write(": connected\n\n");

  const unsubscribe = api.subscribe((event) => {
    response.write(`event: ${event.type}\n`);
    response.write(`data: ${JSON.stringify(event)}\n\n`);
  });

  response.on("close", unsubscribe);
  return unsubscribe;
}

export function writeJsonResponse(response: ServerResponse, result: MailChatHttpResponse): void {
  response.statusCode = result.status;
  response.setHeader(
    "content-type",
    result.headers?.["content-type"] ?? "application/json; charset=utf-8",
  );
  for (const [name, value] of Object.entries({ ...corsHeaders(), ...result.headers })) {
    response.setHeader(name, value);
  }
  if (result.rawBody !== undefined) {
    response.end(result.rawBody);
    return;
  }
  response.end(result.body === undefined ? "" : JSON.stringify(result.body));
}

function ok(body: unknown): MailChatHttpResponse {
  return { status: 200, body, headers: corsHeaders() };
}

function exportResponse(artifact: ConversationExport): MailChatHttpResponse {
  return {
    status: 200,
    rawBody: artifact.content,
    headers: {
      ...corsHeaders(),
      "content-type": artifact.contentType,
      "content-disposition": `attachment; filename="${escapeFilename(artifact.filename)}"`,
    },
  };
}

function apiError(
  status: number,
  code: string,
  message: string,
  details?: unknown,
): MailChatHttpResponse {
  const body: MailChatApiError = details
    ? { error: { code, message, details } }
    : { error: { code, message } };
  return { status, body, headers: corsHeaders() };
}

function asObject<T>(body: unknown): T {
  if (!body || typeof body !== "object") {
    return {} as T;
  }
  return body as T;
}

function matchPath(path: string, pattern: RegExp): RegExpMatchArray | undefined {
  return path.match(pattern) ?? undefined;
}

function decodeId(value: string | undefined): EntityId {
  return decodeURIComponent(value ?? "");
}

function exportOptions(
  extension: string | undefined,
  query: Record<string, string | undefined> | undefined,
): ConversationExportOptions {
  return {
    format: extension === "json" ? "json" : "markdown",
    includeHiddenParts: parseBoolean(query?.includeHiddenParts),
    includeRawBody: parseBoolean(query?.includeRawBody),
  };
}

function parseBoolean(value: string | undefined): boolean {
  return value === "true" || value === "1";
}

function escapeFilename(value: string): string {
  return value.replace(/["\\]/g, "_");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown server error";
}

function corsHeaders(): Record<string, string> {
  return {
    "access-control-allow-headers": "content-type",
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-origin": "*",
  };
}

function toHttpMethod(method: string | undefined): MailChatHttpRequest["method"] {
  return method === "GET" || method === "POST" || method === "OPTIONS" ? method : "GET";
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  if (request.method !== "POST") {
    return undefined;
  }

  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text ? JSON.parse(text) : undefined;
}

export const mailChatOpenApiSchema = {
  openapi: "3.1.0",
  info: {
    title: "mail-chat-engine API",
    version: "0.1.0",
  },
  paths: {
    "/sync": {
      post: {
        summary: "Synchronize mail and update chat projections",
        requestBody: jsonBodyRef("SyncOptions"),
        responses: jsonResponses("SyncResult"),
      },
    },
    "/chats": {
      get: {
        summary: "List chats",
        responses: jsonResponses("ChatList"),
      },
    },
    "/chats/{chatId}/topics": {
      get: {
        summary: "List topics for a chat",
        parameters: [pathParameter("chatId")],
        responses: jsonResponses("TopicList"),
      },
    },
    "/topics/{topicId}/messages": {
      get: {
        summary: "List messages for a topic",
        parameters: [pathParameter("topicId")],
        responses: jsonResponses("MessageList"),
      },
    },
    "/messages": {
      post: {
        summary: "Send a new message",
        requestBody: jsonBodyRef("SendMessageInput"),
        responses: jsonResponses("SendResult"),
      },
    },
    "/messages/reply": {
      post: {
        summary: "Reply to a message",
        requestBody: jsonBodyRef("ReplyInput"),
        responses: jsonResponses("SendResult"),
      },
    },
    "/messages/reply-all": {
      post: {
        summary: "Reply to all message participants",
        requestBody: jsonBodyRef("ReplyInput"),
        responses: jsonResponses("SendResult"),
      },
    },
    "/messages/forward": {
      post: {
        summary: "Forward a message",
        requestBody: jsonBodyRef("ForwardInput"),
        responses: jsonResponses("SendResult"),
      },
    },
    "/messages/{messageId}/read": {
      post: {
        summary: "Mark a message as read",
        parameters: [pathParameter("messageId")],
        responses: {
          "204": { description: "Message marked as read" },
          default: errorResponse(),
        },
      },
    },
    "/attachments/{attachmentId}": {
      get: {
        summary: "Get attachment metadata and content",
        parameters: [pathParameter("attachmentId")],
        responses: jsonResponses("StoredAttachment"),
      },
    },
    "/search": {
      post: {
        summary: "Search messages",
        requestBody: jsonBodyRef("SearchQuery"),
        responses: jsonResponses("SearchResult"),
      },
    },
    "/events": {
      get: {
        summary: "Subscribe to real-time events with Server-Sent Events",
        responses: {
          "200": {
            description: "SSE stream of MailChatEvent payloads",
            content: { "text/event-stream": { schema: { type: "string" } } },
          },
        },
      },
    },
    "/openapi.json": {
      get: {
        summary: "Get the OpenAPI schema",
        responses: jsonResponses("OpenApiSchema"),
      },
    },
  },
  components: {
    schemas: {
      ApiError: {
        type: "object",
        required: ["error"],
        properties: {
          error: {
            type: "object",
            required: ["code", "message"],
            properties: {
              code: { type: "string" },
              message: { type: "string" },
              details: {},
            },
          },
        },
      },
      ChatList: { type: "array", items: { $ref: "#/components/schemas/Chat" } },
      TopicList: { type: "array", items: { $ref: "#/components/schemas/Topic" } },
      MessageList: { type: "array", items: { $ref: "#/components/schemas/Message" } },
      Chat: entitySchema(["id", "title", "kind", "participants", "lastMessageAt", "unreadCount"]),
      Topic: entitySchema([
        "id",
        "chatId",
        "subject",
        "messageCount",
        "lastMessageAt",
        "unreadCount",
      ]),
      Message: entitySchema([
        "id",
        "topicId",
        "rawEmailId",
        "direction",
        "from",
        "to",
        "cc",
        "subject",
        "body",
        "attachments",
        "sentAt",
        "read",
        "delivery",
        "headers",
      ]),
      StoredAttachment: entitySchema([
        "id",
        "messageId",
        "filename",
        "contentType",
        "size",
        "content",
      ]),
      SyncOptions: { type: "object", additionalProperties: true },
      SyncResult: entitySchema(["imported"]),
      SendMessageInput: { type: "object", additionalProperties: true },
      ReplyInput: { type: "object", additionalProperties: true },
      ForwardInput: { type: "object", additionalProperties: true },
      SearchQuery: { type: "object", additionalProperties: true },
      SearchResult: entitySchema(["messages"]),
      SendResult: entitySchema(["messageId"]),
      OpenApiSchema: { type: "object", additionalProperties: true },
    },
  },
} as const;

function jsonBodyRef(schema: string): object {
  return {
    required: false,
    content: {
      "application/json": { schema: { $ref: `#/components/schemas/${schema}` } },
    },
  };
}

function jsonResponses(schema: string): object {
  return {
    "200": {
      description: "Successful response",
      content: {
        "application/json": { schema: { $ref: `#/components/schemas/${schema}` } },
      },
    },
    default: errorResponse(),
  };
}

function errorResponse(): object {
  return {
    description: "Error response",
    content: {
      "application/json": { schema: { $ref: "#/components/schemas/ApiError" } },
    },
  };
}

function pathParameter(name: string): object {
  return {
    name,
    in: "path",
    required: true,
    schema: { type: "string" },
  };
}

function entitySchema(required: readonly string[]): object {
  return {
    type: "object",
    required,
    additionalProperties: true,
  };
}
