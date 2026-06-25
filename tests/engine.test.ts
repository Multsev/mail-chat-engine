import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  MailChatEngine,
  type MailSource,
  type MailTransport,
  type OutboundEmail,
  type RawEmail,
  type SendResult,
  SqliteMailChatStore,
} from "../packages/core/src/index.js";

describe("MailChatEngine", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ingests raw email and exposes chat projections", async () => {
    const { engine, store } = createEngine(tempDirs, [rawEmail()]);

    await engine.sync();

    const chats = await engine.listChats();
    expect(chats).toHaveLength(1);
    expect(chats[0]?.title).toBe("Ivan Petrov");
    expect(chats[0]?.unreadCount).toBe(1);

    const topics = await engine.listTopics(chats[0]?.id ?? "");
    expect(topics).toHaveLength(1);
    expect(topics[0]?.subject).toBe("Contract");

    const messages = await engine.listMessages(topics[0]?.id ?? "");
    expect(messages).toHaveLength(1);
    expect(messages[0]?.body.text).toContain("Please review");

    store.close();
  });

  test("sync is idempotent for the same raw email", async () => {
    const { engine, store } = createEngine(tempDirs, [rawEmail(), rawEmail()]);

    await engine.sync();

    const chat = (await engine.listChats())[0];
    const topic = (await engine.listTopics(chat?.id ?? ""))[0];
    const messages = await engine.listMessages(topic?.id ?? "");

    expect(chat?.unreadCount).toBe(1);
    expect(topic?.messageCount).toBe(1);
    expect(messages).toHaveLength(1);

    store.close();
  });

  test("reply preserves in-reply-to and references headers", async () => {
    const source = new FakeSource([rawEmail()]);
    const transport = new FakeTransport();
    const { engine, store } = createEngine(tempDirs, [], source, transport);
    await engine.ingest(rawEmail());

    const chat = (await engine.listChats())[0];
    const topic = (await engine.listTopics(chat?.id ?? ""))[0];
    const message = (await engine.listMessages(topic?.id ?? ""))[0];

    await engine.reply({
      topicId: topic?.id ?? "",
      messageId: message?.id ?? "",
      from: { email: "me@example.com", name: "Me" },
      text: "Accepted",
    });

    expect(transport.sent[0]?.headers.inReplyTo).toBe("<contract-1@example.com>");
    expect(transport.sent[0]?.headers.references).toEqual([
      "<contract-root@example.com>",
      "<contract-1@example.com>",
    ]);

    store.close();
  });

  test("search and markRead work through chat-facing APIs", async () => {
    const source = new FakeSource([rawEmail()]);
    const { engine, store } = createEngine(tempDirs, [], source);
    await engine.ingest(rawEmail());

    const result = await engine.search({ text: "review" });
    expect(result.messages).toHaveLength(1);

    await engine.markRead(result.messages[0]?.id ?? "");

    const chats = await engine.listChats();
    expect(chats[0]?.unreadCount).toBe(0);
    expect(source.readIds).toEqual([result.messages[0]?.rawEmailId]);

    store.close();
  });
});

function createEngine(
  tempDirs: string[],
  emails: readonly RawEmail[],
  source: FakeSource = new FakeSource(emails),
  transport: FakeTransport = new FakeTransport(),
): { readonly engine: MailChatEngine; readonly store: SqliteMailChatStore } {
  const dir = mkdtempSync(join(tmpdir(), "mail-chat-engine-"));
  tempDirs.push(dir);
  const store = new SqliteMailChatStore(join(dir, "mail.sqlite"));
  const engine = new MailChatEngine({
    source,
    transport,
    rawEmails: store,
    conversations: store,
    localAddresses: ["me@example.com"],
  });
  return { engine, store };
}

function rawEmail(): RawEmail {
  return {
    id: "raw-1",
    accountId: "account-1",
    mailbox: "INBOX",
    uid: 10,
    receivedAt: new Date("2026-01-02T03:04:05.000Z"),
    rfc822: Buffer.from(
      [
        "Message-ID: <contract-1@example.com>",
        "References: <contract-root@example.com>",
        "From: Ivan Petrov <ivan@example.com>",
        "To: Me <me@example.com>",
        "Subject: Contract",
        "Date: Fri, 02 Jan 2026 03:04:05 +0000",
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "Please review the contract.",
      ].join("\r\n"),
    ),
  };
}

class FakeSource implements MailSource {
  public readonly readIds: string[] = [];

  public constructor(private readonly emails: readonly RawEmail[]) {}

  public async connect(): Promise<void> {}

  public async disconnect(): Promise<void> {}

  public async *fetchNew(): AsyncIterable<RawEmail> {
    for (const email of this.emails) {
      yield email;
    }
  }

  public async markRead(rawEmailId: string): Promise<void> {
    this.readIds.push(rawEmailId);
  }
}

class FakeTransport implements MailTransport {
  public readonly sent: OutboundEmail[] = [];

  public async connect(): Promise<void> {}

  public async disconnect(): Promise<void> {}

  public async send(message: OutboundEmail): Promise<SendResult> {
    this.sent.push(message);
    return { messageId: message.headers.messageId };
  }
}
