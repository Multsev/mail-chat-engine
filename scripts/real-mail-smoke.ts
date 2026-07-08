import { mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  ImapFlowMailSource,
  type MailTransport,
  type OutboundEmail,
  type SendResult,
  createSqliteEngine,
} from "../packages/client/src/index.js";

const env = loadEnv(resolve(".env"));
const databasePath = required(env, "MAIL_CHAT_DATABASE_PATH");
const maxMessages = Number(env.MAIL_CHAT_MAX_MESSAGES ?? "20");
const smtpEnabled = parseBoolean(env.MAIL_CHAT_SMTP_ENABLED ?? "false");

mkdirSync(dirname(databasePath), { recursive: true });

const transport = smtpEnabled ? await createSmtpTransport(env) : createDisabledMailTransport();

const engine = createSqliteEngine({
  databasePath,
  localAddresses: [required(env, "MAIL_CHAT_LOCAL_ADDRESS")],
  source: new ImapFlowMailSource({
    accountId: env.MAIL_CHAT_ACCOUNT_ID ?? "primary",
    mailbox: env.MAIL_CHAT_MAILBOX ?? "INBOX",
    readOnly: true,
    connection: {
      host: required(env, "MAIL_CHAT_IMAP_HOST"),
      port: Number(required(env, "MAIL_CHAT_IMAP_PORT")),
      secure: parseBoolean(required(env, "MAIL_CHAT_IMAP_SECURE")),
      logger: false,
      auth: {
        user: required(env, "MAIL_CHAT_IMAP_USER"),
        pass: required(env, "MAIL_CHAT_IMAP_PASS"),
      },
    },
  }),
  transport,
});

await engine.connect();
const syncResult = await engine.sync({ maxMessages });
const chats = await engine.listChats();

process.stdout.write(
  [
    `Imported: ${syncResult.imported}`,
    `Last UID: ${syncResult.lastUid ?? "none"}`,
    `UIDVALIDITY: ${syncResult.uidValidity ?? "unknown"}`,
    `Chats: ${chats.length}`,
    "",
  ].join("\n"),
);

for (const chat of chats.slice(0, 10)) {
  process.stdout.write(`${chat.title} (${chat.unreadCount} unread)\n`);
  const topics = await engine.listTopics(chat.id);
  for (const topic of topics.slice(0, 3)) {
    const messages = await engine.listMessages(topic.id);
    process.stdout.write(`  - ${topic.subject}: ${messages.length} messages\n`);
  }
}

await engine.disconnect();

function loadEnv(path: string): Record<string, string> {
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

    const key = trimmed.slice(0, separatorIndex).trim();
    const value = trimmed.slice(separatorIndex + 1).trim();
    values[key] = unquote(value);
  }

  return values;
}

function required(env: Record<string, string>, key: string): string {
  const value = env[key];
  if (!value) {
    throw new Error(`Missing ${key} in .env`);
  }
  return value;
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

async function createSmtpTransport(env: Record<string, string>): Promise<MailTransport> {
  const { NodemailerMailTransport } = await import("../packages/client/src/index.js");
  const servername = env.MAIL_CHAT_SMTP_SERVERNAME ?? env.MAIL_CHAT_SMTP_HOST;
  return new NodemailerMailTransport({
    host: env.MAIL_CHAT_SMTP_CONNECT_HOST ?? required(env, "MAIL_CHAT_SMTP_HOST"),
    port: Number(required(env, "MAIL_CHAT_SMTP_PORT")),
    secure: parseBoolean(required(env, "MAIL_CHAT_SMTP_SECURE")),
    tls: servername ? { servername } : undefined,
    auth: {
      user: required(env, "MAIL_CHAT_SMTP_USER"),
      pass: required(env, "MAIL_CHAT_SMTP_PASS"),
    },
  });
}

function createDisabledMailTransport(): MailTransport {
  return {
    async connect(): Promise<void> {},

    async disconnect(): Promise<void> {},

    async send(_message: OutboundEmail): Promise<SendResult> {
      throw new Error("SMTP is disabled for this smoke run");
    },
  };
}
