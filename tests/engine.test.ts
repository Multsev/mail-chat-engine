import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  MailChatEngine,
  type MailChatEvent,
  type MailSource,
  type MailTransport,
  type MailboxState,
  type OutboundEmail,
  type RawEmail,
  type SendResult,
} from "../packages/core/src/index.js";
import {
  EmlFileMailSource,
  MailparserEmailParser,
  NodemailerEmailComposer,
} from "../packages/parser/src/index.js";
import { SqliteMailChatStore } from "../packages/storage/src/index.js";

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

  test("emits chat-facing events when a message is created", async () => {
    const { engine, store } = createEngine(tempDirs, [rawEmail()]);
    const events: MailChatEvent[] = [];
    engine.on((event) => events.push(event));

    await engine.sync();

    expect(events.map((event) => event.type)).toEqual([
      "sync.started",
      "message.created",
      "topic.updated",
      "chat.updated",
      "sync.completed",
    ]);
    expect(events[1]?.type === "message.created" ? events[1].message.subject : "").toBe("Contract");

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

  test("sync uses stored cursor for incremental fetches", async () => {
    const source = new FakeSource([rawEmail()]);
    const { engine, store } = createEngine(tempDirs, [], source);

    await engine.sync();
    await engine.sync();

    expect(source.afterUidValues).toEqual([undefined]);
    expect((await engine.listChats())[0]?.unreadCount).toBe(1);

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

  test("sendMessage persists sent raw email into chat projection", async () => {
    const transport = new FakeTransport();
    const { engine, store } = createEngine(tempDirs, [], new FakeSource([]), transport);

    await engine.sendMessage({
      chatId: "chat-id-from-ui",
      from: { email: "me@example.com", name: "Me" },
      to: [{ email: "ivan@example.com", name: "Ivan Petrov" }],
      subject: "Follow up",
      text: "I will send the file today.",
    });

    const chats = await engine.listChats();
    const topics = await engine.listTopics(chats[0]?.id ?? "");
    const messages = await engine.listMessages(topics[0]?.id ?? "");
    const rawEmails = await store.list("outbound");

    expect(transport.sent).toHaveLength(1);
    expect(rawEmails).toHaveLength(1);
    expect(rawEmails[0]?.mailbox).toBe("Sent");
    expect(messages[0]?.direction).toBe("outgoing");
    expect(messages[0]?.headers.messageId).toBe(transport.sent[0]?.headers.messageId);
    expect(messages[0]?.body.text).toContain("I will send the file");

    store.close();
  });

  test("sendMessage does not persist outbound email when transport fails", async () => {
    const transport = new FailingTransport();
    const { engine, store } = createEngine(tempDirs, [], new FakeSource([]), transport);

    const events: MailChatEvent[] = [];
    engine.on((event) => events.push(event));

    await expect(
      engine.sendMessage({
        chatId: "chat-id-from-ui",
        from: { email: "me@example.com", name: "Me" },
        to: [{ email: "ivan@example.com", name: "Ivan Petrov" }],
        subject: "This must not be persisted",
        text: "SMTP is down.",
      }),
    ).rejects.toThrow("SMTP unavailable");

    expect(await engine.listChats()).toHaveLength(0);
    expect(await store.list("outbound")).toHaveLength(0);
    expect(events[0]?.type).toBe("delivery.updated");

    store.close();
  });

  test("sendMessage rejects invalid input before transport send", async () => {
    const transport = new FakeTransport();
    const { engine, store } = createEngine(tempDirs, [], new FakeSource([]), transport);

    await expect(
      engine.sendMessage({
        chatId: "",
        from: { email: "me@example.com", name: "Me" },
        to: [],
        subject: "",
        text: "",
      }),
    ).rejects.toThrow("String must contain at least 1 character");

    expect(transport.sent).toHaveLength(0);

    store.close();
  });

  test("forward includes stored attachments from the original message", async () => {
    const transport = new FakeTransport();
    const { engine, store } = createEngine(tempDirs, [], new FakeSource([]), transport);
    await engine.ingest(rawEmailWithAttachment());

    const chat = (await engine.listChats())[0];
    const topic = (await engine.listTopics(chat?.id ?? ""))[0];
    const original = (await engine.listMessages(topic?.id ?? ""))[0];

    await engine.forward({
      messageId: original?.id ?? "",
      from: { email: "me@example.com", name: "Me" },
      to: [{ email: "legal@example.com", name: "Legal" }],
      text: "Forwarding for review.",
    });

    expect(transport.sent[0]?.attachments).toHaveLength(1);
    expect(transport.sent[0]?.attachments[0]?.filename).toBe("contract.txt");
    expect(transport.sent[0]?.attachments[0]?.content.toString("utf8")).toBe("attached contract");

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

  test("emits message.updated when a message is marked read", async () => {
    const source = new FakeSource([rawEmail()]);
    const { engine, store } = createEngine(tempDirs, [], source);
    await engine.ingest(rawEmail());
    const events: MailChatEvent[] = [];
    engine.on((event) => events.push(event));

    const result = await engine.search({ text: "review" });
    await engine.markRead(result.messages[0]?.id ?? "");

    expect(events.map((event) => event.type)).toEqual([
      "message.updated",
      "topic.updated",
      "chat.updated",
    ]);
    expect(events[0]?.type === "message.updated" ? events[0].message.read : false).toBe(true);

    store.close();
  });

  test("emits sync.failed when synchronization fails", async () => {
    const { engine, store } = createEngine(tempDirs, [], new FailingSource());
    const events: MailChatEvent[] = [];
    engine.on((event) => events.push(event));

    await expect(engine.sync()).rejects.toThrow("IMAP unavailable");

    expect(events.map((event) => event.type)).toEqual(["sync.started", "sync.failed"]);
    expect(events[1]?.type === "sync.failed" ? events[1].failure.reason : "").toBe(
      "IMAP unavailable",
    );

    store.close();
  });

  test("watch syncs when the source reports mailbox changes", async () => {
    const source = new FakeSource([rawEmail()]);
    const { engine, store } = createEngine(tempDirs, [], source);

    await engine.watch();
    await source.emitChange();

    expect(await engine.listChats()).toHaveLength(1);

    store.close();
  });

  test("discovers mailbox roles from special-use folders", async () => {
    const source = new FakeSource([]);
    const { engine, store } = createEngine(tempDirs, [], source);

    await expect(engine.getMailboxRoles()).resolves.toEqual({
      inbox: "INBOX",
      sent: "Sent",
      archive: "Archive",
      trash: "Trash",
    });

    store.close();
  });

  test("imports .eml files as raw email", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mail-chat-engine-eml-"));
    tempDirs.push(dir);
    const file = join(dir, "gmail.eml");
    writeFileSync(file, rawEmail().rfc822);
    const source = new EmlFileMailSource({ accountId: "fixtures", files: [file] });
    const { engine, store } = createEngine(tempDirs, [], source);

    await engine.sync({ useStoredCursor: false });

    expect((await engine.listChats())[0]?.title).toBe("Ivan Petrov");
    expect(await store.list("fixtures")).toHaveLength(1);

    store.close();
  });

  test("parses html-only email body", async () => {
    const { engine, store } = createEngine(tempDirs, [rawHtmlOnlyEmail()]);

    await engine.sync();

    const chat = (await engine.listChats())[0];
    const topic = (await engine.listTopics(chat?.id ?? ""))[0];
    const message = (await engine.listMessages(topic?.id ?? ""))[0];
    expect(message?.body.html).toContain("<strong>Hello</strong>");

    store.close();
  });

  test("stores large attachments without changing raw email", async () => {
    const { engine, store } = createEngine(tempDirs, [rawEmailWithLargeAttachment()]);

    await engine.sync();

    const chat = (await engine.listChats())[0];
    const topic = (await engine.listTopics(chat?.id ?? ""))[0];
    const message = (await engine.listMessages(topic?.id ?? ""))[0];
    const attachment = message?.attachments[0];
    expect(attachment?.size).toBe(1024 * 1024);
    expect(await engine.getAttachment(attachment?.id ?? "")).toMatchObject({
      filename: "large.bin",
      size: 1024 * 1024,
    });

    store.close();
  });

  test("marks delivery status notifications as bounced", async () => {
    const { engine, store } = createEngine(tempDirs, [rawBounceEmail()]);

    await engine.sync();

    const chat = (await engine.listChats())[0];
    const topic = (await engine.listTopics(chat?.id ?? ""))[0];
    const message = (await engine.listMessages(topic?.id ?? ""))[0];
    expect(message?.delivery.status).toBe("bounced");

    store.close();
  });
});

function createEngine(
  tempDirs: string[],
  emails: readonly RawEmail[],
  source: MailSource = new FakeSource(emails),
  transport: MailTransport = new FakeTransport(),
): { readonly engine: MailChatEngine; readonly store: SqliteMailChatStore } {
  const dir = mkdtempSync(join(tmpdir(), "mail-chat-engine-"));
  tempDirs.push(dir);
  const store = new SqliteMailChatStore(join(dir, "mail.sqlite"));
  const engine = new MailChatEngine({
    source,
    transport,
    rawEmails: store,
    conversations: store,
    syncStates: store,
    parser: new MailparserEmailParser(),
    composer: new NodemailerEmailComposer(),
    localAddresses: ["me@example.com"],
  });
  return { engine, store };
}

function rawEmailWithAttachment(): RawEmail {
  return {
    id: "raw-attachment-1",
    accountId: "account-1",
    mailbox: "INBOX",
    uid: 11,
    receivedAt: new Date("2026-01-03T03:04:05.000Z"),
    rfc822: Buffer.from(
      [
        "Message-ID: <attachment-1@example.com>",
        "From: Ivan Petrov <ivan@example.com>",
        "To: Me <me@example.com>",
        "Subject: Contract with attachment",
        "Date: Sat, 03 Jan 2026 03:04:05 +0000",
        "MIME-Version: 1.0",
        'Content-Type: multipart/mixed; boundary="mail-chat-boundary"',
        "",
        "--mail-chat-boundary",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "The file is attached.",
        "--mail-chat-boundary",
        'Content-Type: text/plain; name="contract.txt"',
        "Content-Transfer-Encoding: base64",
        'Content-Disposition: attachment; filename="contract.txt"',
        "",
        Buffer.from("attached contract", "utf8").toString("base64"),
        "--mail-chat-boundary--",
        "",
      ].join("\r\n"),
    ),
  };
}

function rawEmailWithLargeAttachment(): RawEmail {
  return {
    id: "raw-large-attachment-1",
    accountId: "account-1",
    mailbox: "INBOX",
    uid: 12,
    receivedAt: new Date("2026-01-04T03:04:05.000Z"),
    rfc822: Buffer.from(
      [
        "Message-ID: <large-attachment-1@example.com>",
        "From: Gmail Sender <gmail.sender@example.com>",
        "To: Me <me@example.com>",
        "Subject: Large attachment",
        "Date: Sun, 04 Jan 2026 03:04:05 +0000",
        "MIME-Version: 1.0",
        'Content-Type: multipart/mixed; boundary="large-boundary"',
        "",
        "--large-boundary",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "Large file attached.",
        "--large-boundary",
        'Content-Type: application/octet-stream; name="large.bin"',
        "Content-Transfer-Encoding: base64",
        'Content-Disposition: attachment; filename="large.bin"',
        "",
        Buffer.alloc(1024 * 1024, 7).toString("base64"),
        "--large-boundary--",
        "",
      ].join("\r\n"),
    ),
  };
}

function rawHtmlOnlyEmail(): RawEmail {
  return {
    id: "raw-html-only-1",
    accountId: "account-1",
    mailbox: "INBOX",
    uid: 13,
    receivedAt: new Date("2026-01-05T03:04:05.000Z"),
    rfc822: Buffer.from(
      [
        "Message-ID: <html-only-1@example.com>",
        "From: Apple Mail <apple@example.com>",
        "To: Me <me@example.com>",
        "Subject: HTML only",
        "Date: Mon, 05 Jan 2026 03:04:05 +0000",
        "MIME-Version: 1.0",
        "Content-Type: text/html; charset=utf-8",
        "",
        "<html><body><strong>Hello</strong> from Apple Mail</body></html>",
      ].join("\r\n"),
    ),
  };
}

function rawBounceEmail(): RawEmail {
  return {
    id: "raw-bounce-1",
    accountId: "account-1",
    mailbox: "INBOX",
    uid: 14,
    receivedAt: new Date("2026-01-06T03:04:05.000Z"),
    rfc822: Buffer.from(
      [
        "Message-ID: <bounce-1@example.com>",
        "From: MAILER-DAEMON@example.com",
        "To: Me <me@example.com>",
        "Subject: Delivery Status Notification (Failure)",
        "Date: Tue, 06 Jan 2026 03:04:05 +0000",
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "Delivery failed.",
      ].join("\r\n"),
    ),
  };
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
  public readonly accountId = "account-1";
  public readonly mailbox = "INBOX";
  public readonly readIds: string[] = [];
  public readonly afterUidValues: Array<number | undefined> = [];
  private changeHandler: (() => Promise<void> | void) | undefined;

  public constructor(private readonly emails: readonly RawEmail[]) {}

  public async connect(): Promise<void> {}

  public async disconnect(): Promise<void> {}

  public async getMailboxState(): Promise<MailboxState> {
    return {
      accountId: this.accountId,
      mailbox: this.mailbox,
      uidValidity: "fixture-validity",
      uidNext: 11,
    };
  }

  public async *fetchNew(
    options: { readonly afterUid?: number | undefined } = {},
  ): AsyncIterable<RawEmail> {
    this.afterUidValues.push(options.afterUid);
    for (const email of this.emails) {
      if (options.afterUid && email.uid <= options.afterUid) {
        continue;
      }
      yield email;
    }
  }

  public async listMailboxes(): Promise<
    readonly Array<{ readonly path: string; readonly specialUse?: string | undefined }>
  > {
    return [
      { path: "INBOX", specialUse: "\\Inbox" },
      { path: "Sent", specialUse: "\\Sent" },
      { path: "Archive", specialUse: "\\Archive" },
      { path: "Trash", specialUse: "\\Trash" },
    ];
  }

  public async watch(onChange: () => Promise<void> | void): Promise<{ close(): Promise<void> }> {
    this.changeHandler = onChange;
    return {
      close: async () => {
        this.changeHandler = undefined;
      },
    };
  }

  public async emitChange(): Promise<void> {
    await this.changeHandler?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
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

class FailingSource extends FakeSource {
  public constructor() {
    super([]);
  }

  public override async getMailboxState(): Promise<MailboxState> {
    throw new Error("IMAP unavailable");
  }
}

class FailingTransport implements MailTransport {
  public async connect(): Promise<void> {}

  public async disconnect(): Promise<void> {}

  public async send(): Promise<SendResult> {
    throw new Error("SMTP unavailable");
  }
}
