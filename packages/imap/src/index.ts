import { createHash } from "node:crypto";
import { type FetchMessageObject, ImapFlow, type ImapFlowOptions } from "imapflow";
import type { EntityId, MailSource, RawEmail } from "../../types/src/index.js";

/**
 * IMAP source adapter. It fetches raw RFC822 messages and leaves parsing/indexing to core modules.
 */
export class ImapFlowMailSource implements MailSource {
  private readonly client: ImapFlow;
  private readonly accountId: EntityId;
  private readonly mailbox: string;

  public constructor(options: ImapMailSourceOptions) {
    this.client = new ImapFlow(options.connection);
    this.accountId = options.accountId;
    this.mailbox = options.mailbox ?? "INBOX";
  }

  public async connect(): Promise<void> {
    await this.client.connect();
    await this.client.mailboxOpen(this.mailbox);
  }

  public async disconnect(): Promise<void> {
    await this.client.logout();
  }

  public async *fetchNew(): AsyncIterable<RawEmail> {
    for await (const message of this.client.fetch("1:*", {
      source: true,
      uid: true,
      envelope: true,
    })) {
      if (!message.source) {
        continue;
      }

      yield {
        id: stableRawEmailId(this.accountId, this.mailbox, message.uid),
        accountId: this.accountId,
        mailbox: this.mailbox,
        uid: message.uid,
        rfc822: Buffer.from(message.source),
        receivedAt: message.envelope?.date ?? new Date(),
      };
    }
  }

  public async markRead(rawEmailId: EntityId): Promise<void> {
    const uid = Number(rawEmailId.split(":").at(-1));
    if (Number.isFinite(uid)) {
      await this.client.messageFlagsAdd(uid, ["\\Seen"], { uid: true });
    }
  }
}

/**
 * Configuration for the IMAP source adapter.
 */
export interface ImapMailSourceOptions {
  readonly accountId: EntityId;
  readonly mailbox?: string;
  readonly connection: ImapFlowOptions;
}

function stableRawEmailId(accountId: EntityId, mailbox: string, uid: number): EntityId {
  return `imap:${createHash("sha256").update(`${accountId}:${mailbox}:${uid}`).digest("hex").slice(0, 24)}:${uid}`;
}

export type ImapFetchedMessage = FetchMessageObject;
