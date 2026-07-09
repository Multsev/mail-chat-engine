import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  type EmailParser,
  MailChatEngine,
  type MailChatEvent,
  type MailSource,
  type MailTransport,
  type MailboxState,
  type OutboundEmail,
  type ParsedEmail,
  type RawEmail,
  type SendResult,
  stableId,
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

  test("builds chat presentation without forwarded headers and signatures", async () => {
    const { engine, store } = createEngine(tempDirs, [rawForwardedEmail()]);

    await engine.sync();

    const chat = (await engine.listChats())[0];
    const topic = (await engine.listTopics(chat?.id ?? ""))[0];
    const message = (await engine.listMessages(topic?.id ?? ""))[0];

    expect(topic?.subject).toBe("Вопросы Astra / УК Автодор");
    expect(message?.subject).toBe("Fwd: RE: Вопросы Astra / УК Автодор");
    expect(message?.body.text).toContain("-------- Перенаправленное сообщение --------");
    expect(message?.display?.kind).toBe("forward");
    expect(message?.display?.subject).toBe("Вопросы Astra / УК Автодор");
    expect(message?.display?.forwarded?.from?.email).toBe("dronova_d@infars.ru");
    expect(message?.display?.text).toContain("Заказчик попросил помочь разобраться с ALD");
    expect(message?.display?.text).not.toContain("Перенаправленное сообщение");
    expect(message?.display?.text).not.toContain("Тел. +7");
    expect(message?.display?.hiddenParts?.forwardingHeaders).toContain("Тема:");
    expect(message?.display?.hiddenParts?.signature).toContain("dronova_d@infars.ru");

    store.close();
  });

  test("cleans WorksPad and Outlook style forwarded chains", async () => {
    const { engine, store } = createEngine(tempDirs, [rawWorksPadForwardedEmail()]);

    await engine.sync();

    const chat = (await engine.listChats())[0];
    const topic = (await engine.listTopics(chat?.id ?? ""))[0];
    const message = (await engine.listMessages(topic?.id ?? ""))[0];

    expect(message?.display?.kind).toBe("forward");
    expect(message?.display?.forwarded?.from).toEqual({
      name: "Рябов Юрий Сергеевич",
      email: "y.ryabov@nascompany.ru",
    });
    expect(message?.display?.text).toContain("FYI");
    expect(message?.display?.text).toContain("Тестирование закончили. Вопросов нет.");
    expect(message?.display?.text).not.toContain("Отправлено из WorksPad");
    expect(message?.display?.text).not.toContain("От:");
    expect(message?.display?.text).not.toContain("From: Yuri Sermyagin");
    expect(message?.display?.text).not.toContain("Тел.: +7");
    expect(message?.display?.hiddenParts?.forwardingHeaders).toContain("От:");
    expect(message?.display?.hiddenParts?.signature).toContain("Рябов Юрий Сергеевич");

    store.close();
  });

  test("imports Seen messages as read from source flags", async () => {
    const { engine, store } = createEngine(tempDirs, [rawEmail({ flags: ["\\Seen"] })]);

    await engine.sync();

    const chat = (await engine.listChats())[0];
    const topic = (await engine.listTopics(chat?.id ?? ""))[0];
    const message = (await engine.listMessages(topic?.id ?? ""))[0];

    expect(chat?.unreadCount).toBe(0);
    expect(topic?.unreadCount).toBe(0);
    expect(message?.read).toBe(true);

    store.close();
  });

  test("updates read state from latest source flags on reingest", async () => {
    const { engine, store } = createEngine(tempDirs, []);

    await engine.ingest(rawEmail({ flags: ["\\Seen"] }));
    await engine.ingest(rawEmail({ flags: [] }));

    const chat = (await engine.listChats())[0];
    const topic = (await engine.listTopics(chat?.id ?? ""))[0];
    const message = (await engine.listMessages(topic?.id ?? ""))[0];

    expect(message?.read).toBe(false);
    expect(topic?.unreadCount).toBe(1);
    expect(chat?.unreadCount).toBe(1);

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

  test("groups replies from different non-local participants into one group conversation", async () => {
    const { engine, store } = createEngine(tempDirs, [
      rawGroupEmailFromIvan(),
      rawGroupEmailFromOlga(),
    ]);

    await engine.sync();

    const chats = await engine.listChats();
    expect(chats).toHaveLength(1);
    expect(chats[0]?.participants.map((participant) => participant.email).sort()).toEqual([
      "ivan@example.com",
      "olga@example.com",
    ]);

    const topics = await engine.listTopics(chats[0]?.id ?? "");
    expect(topics).toHaveLength(1);
    expect(topics[0]?.messageCount).toBe(2);

    const messages = await engine.listMessages(topics[0]?.id ?? "");
    expect(messages.map((message) => message.from.email)).toEqual([
      "ivan@example.com",
      "olga@example.com",
    ]);

    store.close();
  });

  test("groups messages by Thread-Index when RFC reply headers are absent", async () => {
    const first = rawThreadIndexEmail({
      id: "raw-thread-index-1",
      uid: 21,
      messageId: "<thread-index-1@example.com>",
      subject: "Quarter plan",
      threadIndex: "AQHa2p4+0vZqH8CCTE2+Qm7K2f2e0g==",
    });
    const second = rawThreadIndexEmail({
      id: "raw-thread-index-2",
      uid: 22,
      messageId: "<thread-index-2@example.com>",
      subject: "RE: Quarter plan",
      threadIndex: "AQHa2p4+0vZqH8CCTE2+Qm7K2f2e0gAAABCD",
    });
    const { engine, store } = createEngine(tempDirs, []);

    await engine.ingest(first);
    await engine.ingest(second);

    const chat = (await engine.listChats())[0];
    const topics = await engine.listTopics(chat?.id ?? "");
    const messages = await engine.listMessages(topics[0]?.id ?? "");

    expect(topics).toHaveLength(1);
    expect(messages.map((message) => message.subject)).toEqual([
      "Quarter plan",
      "RE: Quarter plan",
    ]);
    expect(messages[0]?.headers.threadIndex).toBe("AQHa2p4+0vZqH8CCTE2+Qm7K2f2e0g==");

    store.close();
  });

  test("groups localized replies by Thread-Topic and normalized subject", async () => {
    const first = rawThreadTopicEmail({
      id: "raw-thread-topic-1",
      uid: 23,
      messageId: "<thread-topic-1@example.com>",
      subject: "Ответ: Fwd: Budget",
      threadTopic: "Budget",
    });
    const second = rawThreadTopicEmail({
      id: "raw-thread-topic-2",
      uid: 24,
      messageId: "<thread-topic-2@example.com>",
      subject: "Re: [External] Ответ: Budget",
    });
    const { engine, store } = createEngine(tempDirs, []);

    await engine.ingest(first);
    await engine.ingest(second);

    const chat = (await engine.listChats())[0];
    const topics = await engine.listTopics(chat?.id ?? "");
    const messages = await engine.listMessages(topics[0]?.id ?? "");

    expect(topics).toHaveLength(1);
    expect(messages).toHaveLength(2);
    expect(messages[0]?.headers.threadTopic).toBe("Budget");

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

  test("sync hides messages that were deleted or moved out of the mailbox", async () => {
    const source = new FakeSource([rawEmail()]);
    const { engine, store } = createEngine(tempDirs, [], source);

    await engine.sync();
    source.messageStates = [];
    await engine.sync();

    expect(await engine.listChats()).toHaveLength(0);
    expect((await store.get("raw-1"))?.deleted).toBe(true);

    store.close();
  });

  test("sync reflects remote flag changes on existing messages", async () => {
    const source = new FakeSource([rawEmail()]);
    const { engine, store } = createEngine(tempDirs, [], source);

    await engine.sync();
    source.messageStates = [
      {
        accountId: "account-1",
        mailbox: "INBOX",
        uid: 10,
        flags: ["\\Seen"],
      },
    ];
    await engine.sync();

    const chat = (await engine.listChats())[0];
    const topic = (await engine.listTopics(chat?.id ?? ""))[0];
    const message = (await engine.listMessages(topic?.id ?? ""))[0];

    expect(chat?.unreadCount).toBe(0);
    expect(topic?.unreadCount).toBe(0);
    expect(message?.read).toBe(true);
    expect((await store.get("raw-1"))?.flags).toEqual(["\\Seen"]);

    store.close();
  });

  test("sync imports configured mailboxes with independent cursors", async () => {
    const source = new MultiMailboxFakeSource({
      INBOX: [rawEmail()],
      Archive: [
        rawEmail({
          id: "raw-archive-1",
          mailbox: "Archive",
          uid: 21,
          messageId: "<archive-1@example.com>",
          subject: "Archived contract",
        }),
      ],
    });
    const { engine, store } = createEngine(tempDirs, [], source);

    const firstSync = await engine.sync();
    const secondSync = await engine.sync();

    expect(firstSync.imported).toBe(2);
    expect(firstSync.mailboxes.map((mailbox) => mailbox.mailbox)).toEqual(["INBOX", "Archive"]);
    expect(secondSync.imported).toBe(0);
    expect(source.afterUidValues).toEqual({
      INBOX: [undefined],
      Archive: [undefined],
    });
    await expect(store.getSyncState("account-1", "INBOX")).resolves.toMatchObject({ lastUid: 10 });
    await expect(store.getSyncState("account-1", "Archive")).resolves.toMatchObject({
      lastUid: 21,
    });
    expect(await store.list("account-1")).toHaveLength(2);

    store.close();
  });

  test("sync skips a malformed message and continues importing the batch", async () => {
    const first = rawEmail({ id: "raw-good-1", uid: 10, messageId: "<good-1@example.com>" });
    const malformed = rawEmail({
      id: "raw-bad-1",
      uid: 11,
      messageId: "<bad-1@example.com>",
      subject: "Malformed",
    });
    const second = rawEmail({ id: "raw-good-2", uid: 12, messageId: "<good-2@example.com>" });
    const source = new FakeSource([first, malformed, second]);
    const { engine, store } = createEngine(
      tempDirs,
      [],
      source,
      new FakeTransport(),
      new FailingParser("raw-bad-1"),
    );
    const events: MailChatEvent[] = [];
    engine.on((event) => events.push(event));

    const result = await engine.sync();

    const chat = (await engine.listChats())[0];
    const topic = (await engine.listTopics(chat?.id ?? ""))[0];
    const messages = await engine.listMessages(topic?.id ?? "");
    const failedEvent = events.find((event) => event.type === "sync.message.failed");
    expect(result).toMatchObject({ imported: 2, skipped: 1, lastUid: 12 });
    expect(result.mailboxes[0]).toMatchObject({
      mailbox: "INBOX",
      imported: 2,
      skipped: 1,
      lastUid: 12,
    });
    expect(messages).toHaveLength(2);
    expect(events.map((event) => event.type)).toContain("sync.completed");
    expect(
      failedEvent?.type === "sync.message.failed" ? failedEvent.failure : undefined,
    ).toMatchObject({
      rawEmailId: "raw-bad-1",
      accountId: "account-1",
      mailbox: "INBOX",
      uid: 11,
      reason: "Cannot parse raw-bad-1",
    });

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

  test("reply stays in the topic of a thread-start message without References", async () => {
    const transport = new FakeTransport();
    const { engine, store } = createEngine(tempDirs, [], new FakeSource([]), transport);
    await engine.ingest(rawThreadStartEmail());

    const chat = (await engine.listChats())[0];
    const topic = (await engine.listTopics(chat?.id ?? ""))[0];
    const original = (await engine.listMessages(topic?.id ?? ""))[0];

    await engine.reply({
      topicId: topic?.id ?? "",
      messageId: original?.id ?? "",
      from: { email: "me@example.com", name: "Me" },
      text: "Accepted",
    });

    const chats = await engine.listChats();
    expect(chats).toHaveLength(1);
    const topics = await engine.listTopics(chats[0]?.id ?? "");
    expect(topics).toHaveLength(1);
    expect(topics[0]?.id).toBe(topic?.id);
    expect(topics[0]?.messageCount).toBe(2);
    const messages = await engine.listMessages(topics[0]?.id ?? "");
    expect(messages.map((message) => message.direction)).toEqual(["incoming", "outgoing"]);

    store.close();
  });

  test("incoming reply joins the topic started by a message without References", async () => {
    const { engine, store } = createEngine(tempDirs, []);

    await engine.ingest(rawThreadStartEmail());
    await engine.ingest(rawThreadStartReplyEmail());

    const chats = await engine.listChats();
    expect(chats).toHaveLength(1);
    const topics = await engine.listTopics(chats[0]?.id ?? "");
    expect(topics).toHaveLength(1);
    expect(topics[0]?.messageCount).toBe(2);
    const messages = await engine.listMessages(topics[0]?.id ?? "");
    expect(messages.map((message) => message.headers.messageId)).toEqual([
      "<thread-start-1@example.com>",
      "<thread-start-reply-1@example.com>",
    ]);

    store.close();
  });

  test("thread start arriving after its reply joins the same topic", async () => {
    const { engine, store } = createEngine(tempDirs, []);

    await engine.ingest(rawThreadStartReplyEmail());
    await engine.ingest(rawThreadStartEmail());

    const chats = await engine.listChats();
    expect(chats).toHaveLength(1);
    const topics = await engine.listTopics(chats[0]?.id ?? "");
    expect(topics).toHaveLength(1);
    expect(topics[0]?.messageCount).toBe(2);

    store.close();
  });

  test("sendMessage stores the sent message as read", async () => {
    const transport = new FakeTransport();
    const { engine, store } = createEngine(tempDirs, [], new FakeSource([]), transport);

    await engine.sendMessage({
      chatId: "chat-id-from-ui",
      from: { email: "me@example.com", name: "Me" },
      to: [{ email: "ivan@example.com", name: "Ivan Petrov" }],
      subject: "Follow up",
      text: "I will send the file today.",
    });

    const chat = (await engine.listChats())[0];
    const topic = (await engine.listTopics(chat?.id ?? ""))[0];
    const message = (await engine.listMessages(topic?.id ?? ""))[0];

    expect(message?.read).toBe(true);
    expect(topic?.unreadCount).toBe(0);
    expect(chat?.unreadCount).toBe(0);

    store.close();
  });

  test("mailbox reconciliation keeps outgoing messages read without a Seen flag", async () => {
    const { engine, store } = createEngine(tempDirs, []);
    await engine.ingest(rawOutgoingSentEmail());

    await store.applyMailboxState({
      accountId: "account-1",
      mailbox: "Sent",
      messages: [{ accountId: "account-1", mailbox: "Sent", uid: 40, flags: [] }],
    });

    const chat = (await engine.listChats())[0];
    const topic = (await engine.listTopics(chat?.id ?? ""))[0];
    const message = (await engine.listMessages(topic?.id ?? ""))[0];

    expect(message?.read).toBe(true);
    expect(topic?.unreadCount).toBe(0);
    expect(chat?.unreadCount).toBe(0);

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

  test("connect does not require SMTP until a message is sent", async () => {
    const transport = new FailingConnectTransport();
    const { engine, store } = createEngine(
      tempDirs,
      [rawEmail()],
      new FakeSource([rawEmail()]),
      transport,
    );

    await expect(engine.connect()).resolves.toBeUndefined();
    await expect(engine.sync()).resolves.toMatchObject({ imported: 1 });
    await expect(
      engine.sendMessage({
        chatId: "chat-id-from-ui",
        from: { email: "me@example.com", name: "Me" },
        to: [{ email: "ivan@example.com", name: "Ivan Petrov" }],
        subject: "Follow up",
        text: "Sending requires SMTP.",
      }),
    ).rejects.toThrow("SMTP connect unavailable");

    store.close();
  });

  test("read-only engine can connect and sync without SMTP transport", async () => {
    const source = new FakeSource([rawEmail()]);
    const { engine, store } = createEngine(tempDirs, [], source, null);

    await expect(engine.connect()).resolves.toBeUndefined();
    await expect(engine.sync()).resolves.toMatchObject({ imported: 1 });
    await expect(
      engine.sendMessage({
        chatId: "chat-id-from-ui",
        from: { email: "me@example.com", name: "Me" },
        to: [{ email: "ivan@example.com", name: "Ivan Petrov" }],
        subject: "Cannot send",
        text: "SMTP is intentionally absent.",
      }),
    ).rejects.toThrow("SMTP transport is not configured");

    expect(await store.list("outbound")).toHaveLength(0);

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

  test("can store large attachment content outside SQLite", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mail-chat-engine-blobs-"));
    tempDirs.push(dir);
    const store = new SqliteMailChatStore(join(dir, "mail.sqlite"), {
      attachmentBlobDirectory: join(dir, "attachments"),
      attachmentInlineLimitBytes: 1024,
    });
    const engine = new MailChatEngine({
      source: new FakeSource([rawEmailWithLargeAttachment()]),
      transport: new FakeTransport(),
      rawEmails: store,
      conversations: store,
      syncStates: store,
      parser: new MailparserEmailParser(),
      composer: new NodemailerEmailComposer(),
      localAddresses: ["me@example.com"],
    });

    await engine.sync();

    const chat = (await engine.listChats())[0];
    const topic = (await engine.listTopics(chat?.id ?? ""))[0];
    const message = (await engine.listMessages(topic?.id ?? ""))[0];
    const attachment = message?.attachments[0];
    const stored = await engine.getAttachment(attachment?.id ?? "");

    expect(readdirSync(join(dir, "attachments"))).toHaveLength(1);
    expect(existsSync(join(dir, "attachments", `${attachment?.id}.blob`))).toBe(true);
    expect(stored?.content.byteLength).toBe(1024 * 1024);

    store.close();
  });

  test("keeps attachment IDs stable across reindexing", async () => {
    const { engine, store } = createEngine(tempDirs, []);

    await engine.ingest(rawEmailWithAttachment());
    const firstChat = (await engine.listChats())[0];
    const firstTopic = (await engine.listTopics(firstChat?.id ?? ""))[0];
    const firstMessage = (await engine.listMessages(firstTopic?.id ?? ""))[0];
    const firstAttachmentId = firstMessage?.attachments[0]?.id;

    await engine.ingest(rawEmailWithAttachment());
    const secondMessage = (await engine.listMessages(firstTopic?.id ?? ""))[0];

    expect(secondMessage?.attachments[0]?.id).toBe(firstAttachmentId);

    store.close();
  });

  test("derives attachment IDs from message and attachment identity parts", async () => {
    const { engine, store } = createEngine(tempDirs, []);

    await engine.ingest(rawEmailWithDuplicateAttachmentNames());

    const chat = (await engine.listChats())[0];
    const topic = (await engine.listTopics(chat?.id ?? ""))[0];
    const message = (await engine.listMessages(topic?.id ?? ""))[0];
    const attachments = message?.attachments ?? [];

    expect(attachments).toHaveLength(2);
    expect(attachments.map((attachment) => attachment.filename)).toEqual([
      "contract.txt",
      "contract.txt",
    ]);
    expect(new Set(attachments.map((attachment) => attachment.id)).size).toBe(2);
    expect(attachments[0]?.id).toBe(
      stableAttachmentId({
        messageId: message?.id ?? "",
        filename: "contract.txt",
        contentId: "first-contract",
        index: 0,
        content: Buffer.from("first attached contract", "utf8"),
      }),
    );
    expect(attachments[1]?.id).toBe(
      stableAttachmentId({
        messageId: message?.id ?? "",
        filename: "contract.txt",
        contentId: "second-contract",
        index: 1,
        content: Buffer.from("second attached contract", "utf8"),
      }),
    );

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

  test("parses structured DSN fields from delivery-status MIME parts", async () => {
    const { engine, store } = createEngine(tempDirs, [rawDsnBounceEmail()]);

    await engine.sync();

    const chat = (await engine.listChats())[0];
    const topic = (await engine.listTopics(chat?.id ?? ""))[0];
    const message = (await engine.listMessages(topic?.id ?? ""))[0];

    expect(message?.delivery).toMatchObject({
      status: "bounced",
      reason: "smtp; 550 5.1.1 <missing@example.com>: Recipient address rejected: User unknown",
      dsn: {
        finalRecipient: "rfc822; missing@example.com",
        action: "failed",
        status: "5.1.1",
        diagnosticCode:
          "smtp; 550 5.1.1 <missing@example.com>: Recipient address rejected: User unknown",
      },
    });

    store.close();
  });
});

function createEngine(
  tempDirs: string[],
  emails: readonly RawEmail[],
  source: MailSource = new FakeSource(emails),
  transport: MailTransport | null = new FakeTransport(),
  parser: EmailParser = new MailparserEmailParser(),
): { readonly engine: MailChatEngine; readonly store: SqliteMailChatStore } {
  const dir = mkdtempSync(join(tmpdir(), "mail-chat-engine-"));
  tempDirs.push(dir);
  const store = new SqliteMailChatStore(join(dir, "mail.sqlite"));
  const engine = new MailChatEngine({
    source,
    transport: transport ?? undefined,
    rawEmails: store,
    conversations: store,
    syncStates: store,
    parser,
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

function rawEmailWithDuplicateAttachmentNames(): RawEmail {
  return {
    id: "raw-duplicate-attachments-1",
    accountId: "account-1",
    mailbox: "INBOX",
    uid: 16,
    receivedAt: new Date("2026-01-08T03:04:05.000Z"),
    rfc822: Buffer.from(
      [
        "Message-ID: <duplicate-attachments-1@example.com>",
        "From: Ivan Petrov <ivan@example.com>",
        "To: Me <me@example.com>",
        "Subject: Contracts with duplicate names",
        "Date: Thu, 08 Jan 2026 03:04:05 +0000",
        "MIME-Version: 1.0",
        'Content-Type: multipart/mixed; boundary="duplicate-attachment-boundary"',
        "",
        "--duplicate-attachment-boundary",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "Two versions are attached.",
        "--duplicate-attachment-boundary",
        'Content-Type: text/plain; name="contract.txt"',
        "Content-Transfer-Encoding: base64",
        'Content-Disposition: attachment; filename="contract.txt"',
        "Content-ID: <first-contract>",
        "",
        Buffer.from("first attached contract", "utf8").toString("base64"),
        "--duplicate-attachment-boundary",
        'Content-Type: text/plain; name="contract.txt"',
        "Content-Transfer-Encoding: base64",
        'Content-Disposition: attachment; filename="contract.txt"',
        "Content-ID: <second-contract>",
        "",
        Buffer.from("second attached contract", "utf8").toString("base64"),
        "--duplicate-attachment-boundary--",
        "",
      ].join("\r\n"),
    ),
  };
}

function stableAttachmentId(input: {
  readonly messageId: string;
  readonly filename: string;
  readonly contentId?: string | undefined;
  readonly index: number;
  readonly content: Buffer;
}): string {
  return stableId([
    "attachment",
    input.messageId,
    input.filename,
    input.contentId ?? "",
    String(input.index),
    createHash("sha256").update(input.content).digest("hex"),
  ]);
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

function rawDsnBounceEmail(): RawEmail {
  return {
    id: "raw-dsn-bounce-1",
    accountId: "account-1",
    mailbox: "INBOX",
    uid: 15,
    receivedAt: new Date("2026-01-06T04:04:05.000Z"),
    rfc822: Buffer.from(
      [
        "Message-ID: <dsn-bounce-1@example.com>",
        "From: Mail Delivery Subsystem <mailer-daemon@example.com>",
        "To: Me <me@example.com>",
        "Subject: Delivery Status Notification (Failure)",
        "Date: Tue, 06 Jan 2026 04:04:05 +0000",
        "MIME-Version: 1.0",
        'Content-Type: multipart/report; report-type=delivery-status; boundary="dsn-boundary"',
        "",
        "--dsn-boundary",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "Delivery to the following recipient failed permanently.",
        "--dsn-boundary",
        "Content-Type: message/delivery-status",
        "",
        "Reporting-MTA: dns; mx.example.com",
        "",
        "Final-Recipient: rfc822; missing@example.com",
        "Action: failed",
        "Status: 5.1.1",
        "Diagnostic-Code: smtp; 550 5.1.1 <missing@example.com>:",
        " Recipient address rejected: User unknown",
        "--dsn-boundary",
        "Content-Type: message/rfc822",
        "",
        "Message-ID: <original@example.com>",
        "From: Me <me@example.com>",
        "To: Missing <missing@example.com>",
        "Subject: Hello",
        "",
        "Hello.",
        "--dsn-boundary--",
        "",
      ].join("\r\n"),
    ),
  };
}

function rawEmail(overrides: RawEmailOverrides = {}): RawEmail {
  const id = overrides.id ?? "raw-1";
  const mailbox = overrides.mailbox ?? "INBOX";
  const uid = overrides.uid ?? 10;
  const messageId = overrides.messageId ?? "<contract-1@example.com>";
  const subject = overrides.subject ?? "Contract";
  return {
    id,
    accountId: "account-1",
    mailbox,
    uid,
    flags: overrides.flags,
    receivedAt: new Date("2026-01-02T03:04:05.000Z"),
    rfc822: Buffer.from(
      [
        `Message-ID: ${messageId}`,
        "References: <contract-root@example.com>",
        "From: Ivan Petrov <ivan@example.com>",
        "To: Me <me@example.com>",
        `Subject: ${subject}`,
        "Date: Fri, 02 Jan 2026 03:04:05 +0000",
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "Please review the contract.",
      ].join("\r\n"),
    ),
  };
}

function rawThreadStartEmail(): RawEmail {
  return {
    id: "raw-thread-start-1",
    accountId: "account-1",
    mailbox: "INBOX",
    uid: 30,
    receivedAt: new Date("2026-01-10T03:04:05.000Z"),
    rfc822: Buffer.from(
      [
        "Message-ID: <thread-start-1@example.com>",
        "From: Ivan Petrov <ivan@example.com>",
        "To: Me <me@example.com>",
        "Subject: Contract",
        "Date: Sat, 10 Jan 2026 03:04:05 +0000",
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "Please review the contract.",
      ].join("\r\n"),
    ),
  };
}

function rawThreadStartReplyEmail(): RawEmail {
  return {
    id: "raw-thread-start-reply-1",
    accountId: "account-1",
    mailbox: "INBOX",
    uid: 31,
    receivedAt: new Date("2026-01-10T04:04:05.000Z"),
    rfc822: Buffer.from(
      [
        "Message-ID: <thread-start-reply-1@example.com>",
        "In-Reply-To: <thread-start-1@example.com>",
        "References: <thread-start-1@example.com>",
        "From: Ivan Petrov <ivan@example.com>",
        "To: Me <me@example.com>",
        "Subject: Re: Contract",
        "Date: Sat, 10 Jan 2026 04:04:05 +0000",
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "Any update on the contract?",
      ].join("\r\n"),
    ),
  };
}

function rawOutgoingSentEmail(): RawEmail {
  return {
    id: "raw-outgoing-sent-1",
    accountId: "account-1",
    mailbox: "Sent",
    uid: 40,
    receivedAt: new Date("2026-01-11T03:04:05.000Z"),
    rfc822: Buffer.from(
      [
        "Message-ID: <outgoing-sent-1@example.com>",
        "From: Me <me@example.com>",
        "To: Ivan Petrov <ivan@example.com>",
        "Subject: Sent copy",
        "Date: Sun, 11 Jan 2026 03:04:05 +0000",
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "Sending the signed copy.",
      ].join("\r\n"),
    ),
  };
}

function rawForwardedEmail(): RawEmail {
  return {
    id: "raw-forwarded-1",
    accountId: "account-1",
    mailbox: "INBOX",
    uid: 17,
    receivedAt: new Date("2026-07-03T11:38:00.000Z"),
    rfc822: Buffer.from(
      [
        "Message-ID: <forwarded-1@example.com>",
        "From: Evgeny Bastrykin <ebastrykin@astralinux.ru>",
        "To: Me <me@example.com>",
        "Subject: Fwd: RE: =?UTF-8?B?0JLQvtC/0YDQvtGB0YsgQXN0cmEgLyDQo9CaINCQ0LLRgtC+0LTQvtGA?=",
        "Date: Fri, 03 Jul 2026 11:38:00 +0000",
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "-------- Перенаправленное сообщение --------",
        "Тема: RE: Вопросы Astra / УК Автодор",
        "Дата: Fri, 3 Jul 2026 12:02:44 +0300",
        "От: dronova_d@infars.ru",
        "Кому: Евгений Бастрыкин <ebastrykin@astralinux.ru>",
        "Копия: Сергей Прожерин <sprozherin@astralinux.ru>",
        "",
        "Коллеги, приветствую.",
        "",
        "Евгений,",
        "",
        "Заказчик попросил помочь разобраться с ALD, почему не применяются групповые",
        "политики на данной машине.",
        "",
        "Сама ошибка во вложении.",
        "",
        "Спасибо!",
        "",
        "С уважением,",
        "*Дронова Дарья",
        "Ведущий менеджер по работе с ключевыми клиентами *",
        "Тел. +7 (495) 487-34-56",
        "E-mail: dronova_d@infars.ru",
      ].join("\r\n"),
    ),
  };
}

function rawWorksPadForwardedEmail(): RawEmail {
  return {
    id: "raw-workspad-forwarded-1",
    accountId: "account-1",
    mailbox: "INBOX",
    uid: 18,
    receivedAt: new Date("2026-07-09T06:46:00.000Z"),
    rfc822: Buffer.from(
      [
        "Message-ID: <workspad-forwarded-1@example.com>",
        "From: Yuri Sermyagin <yuri.sermyagin@workspad.com>",
        "To: Me <me@example.com>",
        "Subject: FYI",
        "Date: Thu, 09 Jul 2026 06:46:00 +0000",
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "FYI",
        "",
        "Отправлено из WorksPad Х",
        "",
        "",
        "От: Рябов Юрий Сергеевич <y.ryabov@nascompany.ru<mailto:y.ryabov@nascompany.ru>>",
        "Отправлено: четверг, 09 июля 2026 в 08:53",
        "Кому: Yuri Sermyagin <yuri.sermyagin@workspad.com<mailto:yuri.sermyagin@workspad.com>>,",
        "Копия: Евгений Бастрыкин <ebastrykin@astralinux.ru<mailto:ebastrykin@astralinux.ru>>,",
        "Тема: RE: FW: WorksPad - тестирование продукта",
        "",
        "Добрый день!",
        "",
        "Тестирование закончили. Вопросов нет.",
        "Заключение и КП передали руководству.",
        "Решение за руководством. Ждем.",
        "",
        "С уважением,",
        "",
        "Рябов Юрий Сергеевич",
        "Ведущий специалист отдела системного администрирования",
        "Тел.: +7 (495) 540-01-09, доб.917",
        "",
        "From: Yuri Sermyagin <yuri.sermyagin@workspad.com>",
        "Sent: Monday, July 6, 2026 3:51 PM",
        "To: Рябов Юрий Сергеевич <y.ryabov@nascompany.ru>",
        "Subject: Re: FW: WorksPad - тестирование продукта",
        "",
        "Юрий, добрый день!",
      ].join("\r\n"),
    ),
  };
}

interface RawEmailOverrides {
  readonly id?: string | undefined;
  readonly mailbox?: string | undefined;
  readonly uid?: number | undefined;
  readonly messageId?: string | undefined;
  readonly subject?: string | undefined;
  readonly flags?: readonly string[] | undefined;
}

function rawThreadIndexEmail(options: {
  readonly id: string;
  readonly uid: number;
  readonly messageId: string;
  readonly subject: string;
  readonly threadIndex: string;
}): RawEmail {
  return rawThreadingEmail({
    ...options,
    extraHeaders: [`Thread-Index: ${options.threadIndex}`],
  });
}

function rawThreadTopicEmail(options: {
  readonly id: string;
  readonly uid: number;
  readonly messageId: string;
  readonly subject: string;
  readonly threadTopic?: string | undefined;
}): RawEmail {
  return rawThreadingEmail({
    ...options,
    extraHeaders: options.threadTopic ? [`Thread-Topic: ${options.threadTopic}`] : [],
  });
}

function rawThreadingEmail(options: {
  readonly id: string;
  readonly uid: number;
  readonly messageId: string;
  readonly subject: string;
  readonly extraHeaders: readonly string[];
}): RawEmail {
  return {
    id: options.id,
    accountId: "account-1",
    mailbox: "INBOX",
    uid: options.uid,
    receivedAt: new Date("2026-01-07T03:04:05.000Z"),
    rfc822: Buffer.from(
      [
        `Message-ID: ${options.messageId}`,
        ...options.extraHeaders,
        "From: Ivan Petrov <ivan@example.com>",
        "To: Me <me@example.com>",
        `Subject: ${options.subject}`,
        "Date: Wed, 07 Jan 2026 03:04:05 +0000",
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8",
        "",
        `Body for ${options.subject}.`,
      ].join("\r\n"),
    ),
  };
}

function rawGroupEmailFromIvan(): RawEmail {
  return {
    id: "raw-group-ivan-1",
    accountId: "account-1",
    mailbox: "INBOX",
    uid: 20,
    receivedAt: new Date("2026-01-07T03:04:05.000Z"),
    rfc822: Buffer.from(
      [
        "Message-ID: <group-ivan-1@example.com>",
        "References: <group-root@example.com>",
        "From: Ivan Petrov <ivan@example.com>",
        "To: Me <me@example.com>, Olga Smirnova <olga@example.com>",
        "Subject: Launch plan",
        "Date: Wed, 07 Jan 2026 03:04:05 +0000",
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "Olga, please check the launch plan.",
      ].join("\r\n"),
    ),
  };
}

function rawGroupEmailFromOlga(): RawEmail {
  return {
    id: "raw-group-olga-1",
    accountId: "account-1",
    mailbox: "INBOX",
    uid: 21,
    receivedAt: new Date("2026-01-07T04:04:05.000Z"),
    rfc822: Buffer.from(
      [
        "Message-ID: <group-olga-1@example.com>",
        "In-Reply-To: <group-ivan-1@example.com>",
        "References: <group-root@example.com> <group-ivan-1@example.com>",
        "From: Olga Smirnova <olga@example.com>",
        "To: Me <me@example.com>, Ivan Petrov <ivan@example.com>",
        "Subject: Re: Launch plan",
        "Date: Wed, 07 Jan 2026 04:04:05 +0000",
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "I checked it.",
      ].join("\r\n"),
    ),
  };
}

class FakeSource implements MailSource {
  public readonly accountId = "account-1";
  public readonly mailbox = "INBOX";
  public readonly readIds: string[] = [];
  public readonly afterUidValues: Array<number | undefined> = [];
  public messageStates: Array<{
    readonly accountId: string;
    readonly mailbox: string;
    readonly uid: number;
    readonly flags: readonly string[];
    readonly deleted?: boolean | undefined;
  }>;
  private changeHandler: (() => Promise<void> | void) | undefined;

  public constructor(private readonly emails: readonly RawEmail[]) {
    this.messageStates = emails.map((email) => ({
      accountId: email.accountId,
      mailbox: email.mailbox,
      uid: email.uid,
      flags: email.flags ?? [],
      deleted: email.deleted,
    }));
  }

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

  public async *fetchMessageStates(): AsyncIterable<{
    readonly accountId: string;
    readonly mailbox: string;
    readonly uid: number;
    readonly flags: readonly string[];
    readonly deleted?: boolean | undefined;
  }> {
    yield* this.messageStates;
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

class MultiMailboxFakeSource implements MailSource {
  public readonly accountId = "account-1";
  public readonly mailbox = "INBOX";
  public readonly readIds: string[] = [];
  public readonly afterUidValues: Record<string, Array<number | undefined>>;
  private currentMailbox = this.mailbox;
  private readonly emailsByMailbox: Record<string, readonly RawEmail[]>;

  public constructor(emailsByMailbox: Record<string, readonly RawEmail[]>) {
    this.emailsByMailbox = emailsByMailbox;
    this.afterUidValues = Object.fromEntries(
      Object.keys(emailsByMailbox).map((mailbox) => [mailbox, []]),
    );
  }

  public async connect(): Promise<void> {}

  public async disconnect(): Promise<void> {}

  public async getMailboxState(): Promise<MailboxState> {
    return this.selectMailbox(this.mailbox);
  }

  public async getMailboxStates(): Promise<readonly MailboxState[]> {
    return Promise.all(
      Object.keys(this.emailsByMailbox).map((mailbox) => this.selectMailbox(mailbox)),
    );
  }

  public async selectMailbox(mailbox: string): Promise<MailboxState> {
    this.currentMailbox = mailbox;
    const emails = this.emailsByMailbox[mailbox] ?? [];
    const maxUid = emails.reduce((max, email) => Math.max(max, email.uid), 0);
    return {
      accountId: this.accountId,
      mailbox,
      uidValidity: `fixture-validity-${mailbox}`,
      uidNext: maxUid + 1,
    };
  }

  public async *fetchNew(
    options: { readonly mailbox?: string | undefined; readonly afterUid?: number | undefined } = {},
  ): AsyncIterable<RawEmail> {
    const mailbox = options.mailbox ?? this.currentMailbox;
    this.afterUidValues[mailbox] ??= [];
    this.afterUidValues[mailbox].push(options.afterUid);
    for (const email of this.emailsByMailbox[mailbox] ?? []) {
      if (options.afterUid && email.uid <= options.afterUid) {
        continue;
      }
      yield email;
    }
  }

  public async *fetchMessageStates(): AsyncIterable<{
    readonly accountId: string;
    readonly mailbox: string;
    readonly uid: number;
    readonly flags: readonly string[];
    readonly deleted?: boolean | undefined;
  }> {
    for (const email of this.emailsByMailbox[this.currentMailbox] ?? []) {
      yield {
        accountId: email.accountId,
        mailbox: email.mailbox,
        uid: email.uid,
        flags: email.flags ?? [],
        deleted: email.deleted,
      };
    }
  }

  public async listMailboxes(): Promise<
    readonly Array<{ readonly path: string; readonly specialUse?: string | undefined }>
  > {
    return Object.keys(this.emailsByMailbox).map((mailbox) => ({
      path: mailbox,
      specialUse: mailbox === "INBOX" ? "\\Inbox" : undefined,
    }));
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

class FailingConnectTransport implements MailTransport {
  public async connect(): Promise<void> {
    throw new Error("SMTP connect unavailable");
  }

  public async disconnect(): Promise<void> {}

  public async send(): Promise<SendResult> {
    throw new Error("SMTP send unavailable");
  }
}

class FailingParser implements EmailParser {
  private readonly parser = new MailparserEmailParser();

  public constructor(private readonly failingRawEmailId: string) {}

  public async parse(rawEmail: RawEmail): Promise<ParsedEmail> {
    if (rawEmail.id === this.failingRawEmailId) {
      throw new Error(`Cannot parse ${rawEmail.id}`);
    }
    return this.parser.parse(rawEmail);
  }
}
