import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImapFlow } from "imapflow";
import { afterEach, describe, expect, test } from "vitest";
import { MailChatEngine } from "../packages/core/src/index.js";
import { ImapFlowMailSource } from "../packages/imap/src/index.js";
import { MailparserEmailParser, NodemailerEmailComposer } from "../packages/parser/src/index.js";
import { SqliteMailChatStore } from "../packages/storage/src/index.js";

describe("ImapFlowMailSource", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("repeated sync imports mail that arrived after the previous pass", async () => {
    const client = new FakeImapFlowClient();
    client.messages.push(fakeImapMessage(10, "<imap-first@example.com>", "First question"));

    const dir = mkdtempSync(join(tmpdir(), "mail-chat-engine-imap-"));
    tempDirs.push(dir);
    const store = new SqliteMailChatStore(join(dir, "mail.sqlite"));
    const source = new ImapFlowMailSource({
      accountId: "imap-account",
      connection: {
        host: "imap.test",
        port: 993,
        secure: true,
        auth: { user: "me@example.com", pass: "app-password" },
      },
      clientFactory: () => client as unknown as ImapFlow,
    });
    const engine = new MailChatEngine({
      source,
      rawEmails: store,
      conversations: store,
      syncStates: store,
      parser: new MailparserEmailParser(),
      composer: new NodemailerEmailComposer(),
      localAddresses: ["me@example.com"],
    });

    await engine.connect();
    await expect(engine.sync()).resolves.toMatchObject({ imported: 1 });

    // Mail arrives while the connection stays open; the next sync pass must see the
    // fresh uidNext instead of a state cached at connect time.
    client.messages.push(fakeImapMessage(11, "<imap-second@example.com>", "Second question"));
    await expect(engine.sync()).resolves.toMatchObject({ imported: 1 });

    // A pass without new mail stays a no-op and must not re-import the last message.
    await expect(engine.sync()).resolves.toMatchObject({ imported: 0, skipped: 0 });

    const chats = await engine.listChats();
    expect(chats).toHaveLength(1);
    const topics = await engine.listTopics(chats[0]?.id ?? "");
    const messageCount = topics.reduce((total, topic) => total + topic.messageCount, 0);
    expect(messageCount).toBe(2);

    store.close();
  });
});

interface FakeImapMessage {
  readonly uid: number;
  readonly source: Buffer;
  readonly flags: readonly string[];
  readonly envelope: { readonly date: Date };
}

/**
 * Minimal in-memory stand-in for the ImapFlow surface used by ImapFlowMailSource.
 */
class FakeImapFlowClient {
  public readonly messages: FakeImapMessage[] = [];

  public async connect(): Promise<void> {}

  public async logout(): Promise<void> {}

  public async mailboxOpen(
    path: string,
  ): Promise<{ path: string; uidValidity: bigint; uidNext: number }> {
    return { path, uidValidity: 7n, uidNext: this.maxUid() + 1 };
  }

  public async *fetch(
    range: string,
    _query: unknown,
    _options?: unknown,
  ): AsyncIterable<{
    uid: number;
    source: Buffer;
    flags: Set<string>;
    envelope: { date: Date };
  }> {
    const start = Number(range.split(":")[0] ?? "1");
    const matched = this.messages.filter((message) => message.uid >= start);
    if (matched.length === 0 && this.messages.length > 0) {
      // IMAP quirk: an "N:*" range always includes the message with the highest UID,
      // even when N is greater than that UID.
      matched.push(this.messages.reduce((a, b) => (a.uid > b.uid ? a : b)));
    }

    for (const message of matched) {
      yield {
        uid: message.uid,
        source: message.source,
        flags: new Set(message.flags),
        envelope: message.envelope,
      };
    }
  }

  public async list(): Promise<never[]> {
    return [];
  }

  public on(_event: string, _listener: () => void): void {}

  public off(_event: string, _listener: () => void): void {}

  public async idle(): Promise<boolean> {
    return true;
  }

  public async messageFlagsAdd(): Promise<boolean> {
    return true;
  }

  private maxUid(): number {
    return this.messages.reduce((max, message) => Math.max(max, message.uid), 0);
  }
}

function fakeImapMessage(uid: number, messageId: string, subject: string): FakeImapMessage {
  return {
    uid,
    flags: [],
    envelope: { date: new Date("2026-01-12T03:04:05.000Z") },
    source: Buffer.from(
      [
        `Message-ID: ${messageId}`,
        "From: Ivan Petrov <ivan@example.com>",
        "To: Me <me@example.com>",
        `Subject: ${subject}`,
        "Date: Mon, 12 Jan 2026 03:04:05 +0000",
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8",
        "",
        `Body for ${subject}.`,
      ].join("\r\n"),
    ),
  };
}
