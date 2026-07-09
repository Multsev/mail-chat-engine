import { createReadStream, existsSync, mkdirSync, readFileSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { dirname, extname, join, resolve } from "node:path";
import {
  ImapFlowMailSource,
  MailChatHttpApi,
  type MailTransport,
  NodemailerMailTransport,
  type OutboundEmail,
  type SendResult,
  createSqliteEngine,
  handleNodeJsonRequest,
} from "../packages/client/src/index.js";

interface UiMailSettings {
  readonly localAddress: string;
  readonly accountId?: string | undefined;
  readonly databasePath?: string | undefined;
  readonly maxMessages?: number | undefined;
  readonly imap: {
    readonly host: string;
    readonly port: number;
    readonly secure: boolean;
    readonly user: string;
    readonly pass: string;
    readonly mailbox?: string | undefined;
  };
  readonly smtp?: {
    readonly enabled: boolean;
    readonly host?: string | undefined;
    readonly connectHost?: string | undefined;
    readonly servername?: string | undefined;
    readonly port?: number | undefined;
    readonly secure?: boolean | undefined;
    readonly user?: string | undefined;
    readonly pass?: string | undefined;
  };
}

interface Runtime {
  readonly api: MailChatHttpApi;
  readonly localAddress: string;
  readonly maxMessages: number;
  readonly smtpEnabled: boolean;
  disconnect(): Promise<void>;
}

const env = loadEnv(resolve(".env"));
const host = env.MAIL_CHAT_CLIENT_HOST ?? "127.0.0.1";
const port = Number(env.MAIL_CHAT_CLIENT_PORT ?? "5177");
const staticRoot = resolve("ui/public");
let runtime: Runtime | undefined;

const webServer = createServer((request, response) => {
  void routeRequest(request, response);
});

await new Promise<void>((resolveListen, rejectListen) => {
  webServer.once("error", rejectListen);
  webServer.listen(port, host, () => {
    webServer.off("error", rejectListen);
    resolveListen();
  });
});

process.stdout.write(`Mail chat UI: http://${host}:${port}\n`);

process.once("SIGINT", () => {
  void shutdown();
});
process.once("SIGTERM", () => {
  void shutdown();
});

async function routeRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? "/", `http://${host}:${port}`);

  try {
    if (url.pathname === "/client-config.json") {
      writeJson(response, {
        connected: Boolean(runtime),
        localAddress: runtime?.localAddress ?? env.MAIL_CHAT_LOCAL_ADDRESS ?? "",
        maxMessages: runtime?.maxMessages ?? Number(env.MAIL_CHAT_MAX_MESSAGES ?? "20"),
        smtpEnabled: runtime?.smtpEnabled ?? parseBoolean(env.MAIL_CHAT_SMTP_ENABLED ?? "false"),
        defaults: defaultsFromEnv(env),
      });
      return;
    }

    if (url.pathname === "/api/connect" && request.method === "POST") {
      const nextRuntime = await connectRuntime(normalizeSettings(await readJsonBody(request)));
      let result: Awaited<ReturnType<typeof nextRuntime.api.engine.sync>>;
      try {
        result = await nextRuntime.api.engine.sync({
          maxMessages: nextRuntime.maxMessages,
          useStoredCursor: false,
        });
      } catch (error) {
        await nextRuntime.disconnect();
        throw error;
      }
      runtime = nextRuntime;
      writeJson(response, {
        connected: true,
        localAddress: runtime.localAddress,
        maxMessages: runtime.maxMessages,
        smtpEnabled: runtime.smtpEnabled,
        sync: result,
      });
      return;
    }

    if (url.pathname === "/api/disconnect" && request.method === "POST") {
      await disconnectRuntime(runtime);
      runtime = undefined;
      writeJson(response, { connected: false });
      return;
    }

    if (url.pathname.startsWith("/api/")) {
      if (!runtime) {
        writeError(response, 409, "not_connected", "Connect a mail account first");
        return;
      }
      request.url = url.pathname.slice(4) + url.search;
      await handleNodeJsonRequest(runtime.api, request, response);
      return;
    }

    serveStatic(url.pathname, response);
  } catch (error) {
    writeError(response, 500, "ui_error", errorMessage(error));
  }
}

async function connectRuntime(settings: UiMailSettings): Promise<Runtime> {
  await disconnectRuntime(runtime);

  const databasePath =
    settings.databasePath ?? `tmp/ui-${sanitizeFileName(settings.localAddress)}.sqlite`;
  const maxMessages = settings.maxMessages ?? 50;
  mkdirSync(dirname(databasePath), { recursive: true });

  const smtpEnabled = Boolean(settings.smtp?.enabled);
  const engine = createSqliteEngine({
    databasePath,
    localAddresses: [settings.localAddress],
    source: new ImapFlowMailSource({
      accountId: settings.accountId ?? "primary",
      mailbox: settings.imap.mailbox ?? "INBOX",
      readOnly: true,
      connection: {
        host: settings.imap.host,
        port: settings.imap.port,
        secure: settings.imap.secure,
        logger: false,
        auth: {
          user: settings.imap.user,
          pass: settings.imap.pass,
        },
      },
    }),
    transport: smtpEnabled ? createSmtpTransport(settings) : createDisabledMailTransport(),
  });

  await engine.connect();

  return {
    api: new MailChatHttpApi(engine),
    localAddress: settings.localAddress,
    maxMessages,
    smtpEnabled,
    disconnect: () => engine.disconnect(),
  };
}

function normalizeSettings(body: unknown): UiMailSettings {
  const value = asRecord(body);
  const imap = asRecord(value.imap);
  const smtp = value.smtp === undefined ? undefined : asRecord(value.smtp);

  return {
    localAddress: requiredString(value.localAddress, "localAddress"),
    accountId: optionalString(value.accountId),
    databasePath: optionalString(value.databasePath),
    maxMessages: optionalNumber(value.maxMessages),
    imap: {
      host: requiredString(imap.host, "imap.host"),
      port: requiredNumber(imap.port, "imap.port"),
      secure: Boolean(imap.secure),
      user: requiredString(imap.user, "imap.user"),
      pass: requiredString(imap.pass, "imap.pass"),
      mailbox: optionalString(imap.mailbox),
    },
    smtp: smtp
      ? {
          enabled: Boolean(smtp.enabled),
          host: optionalString(smtp.host),
          connectHost: optionalString(smtp.connectHost),
          servername: optionalString(smtp.servername),
          port: optionalNumber(smtp.port),
          secure: smtp.secure === undefined ? undefined : Boolean(smtp.secure),
          user: optionalString(smtp.user),
          pass: optionalString(smtp.pass),
        }
      : undefined,
  };
}

function createSmtpTransport(settings: UiMailSettings): MailTransport {
  const smtp = settings.smtp;
  if (!smtp?.host || !smtp.port || !smtp.user || !smtp.pass) {
    throw new Error("SMTP is enabled, but host, port, user, or password is missing");
  }

  const servername = smtp.servername ?? smtp.host;
  return new NodemailerMailTransport({
    host: smtp.connectHost || smtp.host,
    port: smtp.port,
    secure: Boolean(smtp.secure),
    tls: servername ? { servername } : undefined,
    auth: {
      user: smtp.user,
      pass: smtp.pass,
    },
  });
}

function createDisabledMailTransport(): MailTransport {
  return {
    async connect(): Promise<void> {},
    async disconnect(): Promise<void> {},
    async send(_message: OutboundEmail): Promise<SendResult> {
      throw new Error("SMTP is disabled for this UI session");
    },
  };
}

function serveStatic(pathname: string, response: ServerResponse): void {
  const safePath = pathname === "/" ? "/index.html" : pathname;
  const filePath = resolve(join(staticRoot, safePath));

  if (!filePath.startsWith(staticRoot) || !existsSync(filePath)) {
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("Not found");
    return;
  }

  response.writeHead(200, { "content-type": contentType(filePath) });
  createReadStream(filePath).pipe(response);
}

function contentType(path: string): string {
  switch (extname(path)) {
    case ".css":
      return "text/css; charset=utf-8";
    case ".js":
      return "text/javascript; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    default:
      return "text/html; charset=utf-8";
  }
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const content = Buffer.concat(chunks).toString("utf8").trim();
  return content ? JSON.parse(content) : {};
}

function writeJson(response: ServerResponse, body: unknown): void {
  response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

function writeError(response: ServerResponse, status: number, code: string, message: string): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify({ error: { code, message } }));
}

async function shutdown(): Promise<void> {
  await new Promise<void>((resolveClose) => webServer.close(() => resolveClose()));
  await disconnectRuntime(runtime);
  process.exit(0);
}

async function disconnectRuntime(target: Runtime | undefined): Promise<void> {
  if (!target) {
    return;
  }

  try {
    await target.disconnect();
  } catch {
    // The mail server may already have closed the connection; shutdown should still finish.
  }
}

function loadEnv(path: string): Record<string, string> {
  if (!existsSync(path)) {
    return {};
  }

  const content = readFileSync(path, "utf8");
  const values: Record<string, string> = {};

  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const separatorIndex = trimmed.indexOf("=");
    if (separatorIndex <= 0) {
      continue;
    }

    values[trimmed.slice(0, separatorIndex).trim()] = unquote(
      trimmed.slice(separatorIndex + 1).trim(),
    );
  }

  return values;
}

function defaultsFromEnv(envValues: Record<string, string>): Partial<UiMailSettings> {
  return {
    localAddress: envValues.MAIL_CHAT_LOCAL_ADDRESS,
    accountId: envValues.MAIL_CHAT_ACCOUNT_ID,
    databasePath: envValues.MAIL_CHAT_DATABASE_PATH,
    maxMessages: optionalNumber(envValues.MAIL_CHAT_MAX_MESSAGES),
    imap: {
      host: envValues.MAIL_CHAT_IMAP_HOST ?? "",
      port: Number(envValues.MAIL_CHAT_IMAP_PORT ?? "993"),
      secure: parseBoolean(envValues.MAIL_CHAT_IMAP_SECURE ?? "true"),
      user: envValues.MAIL_CHAT_IMAP_USER ?? "",
      pass: envValues.MAIL_CHAT_IMAP_PASS ?? "",
      mailbox: envValues.MAIL_CHAT_MAILBOX ?? "INBOX",
    },
    smtp: {
      enabled: parseBoolean(envValues.MAIL_CHAT_SMTP_ENABLED ?? "false"),
      host: envValues.MAIL_CHAT_SMTP_HOST,
      connectHost: envValues.MAIL_CHAT_SMTP_CONNECT_HOST,
      servername: envValues.MAIL_CHAT_SMTP_SERVERNAME,
      port: optionalNumber(envValues.MAIL_CHAT_SMTP_PORT),
      secure: parseBoolean(envValues.MAIL_CHAT_SMTP_SECURE ?? "true"),
      user: envValues.MAIL_CHAT_SMTP_USER,
      pass: envValues.MAIL_CHAT_SMTP_PASS,
    },
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

function requiredString(value: unknown, key: string): string {
  const normalized = optionalString(value);
  if (!normalized) {
    throw new Error(`Missing ${key}`);
  }
  return normalized;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function requiredNumber(value: unknown, key: string): number {
  const normalized = optionalNumber(value);
  if (normalized === undefined) {
    throw new Error(`Missing ${key}`);
  }
  return normalized;
}

function optionalNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function parseBoolean(value: string): boolean {
  return value === "true" || value === "1";
}

function unquote(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }

  return value;
}

function sanitizeFileName(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "mail"
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown UI error";
}
