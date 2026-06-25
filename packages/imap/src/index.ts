import { createHash } from "node:crypto";
import { type FetchMessageObject, ImapFlow, type ImapFlowOptions } from "imapflow";
import type {
  EntityId,
  FetchNewOptions,
  MailSource,
  MailboxInfo,
  MailboxState,
  RawEmail,
  WatchHandle,
  WatchOptions,
} from "../../types/src/index.js";

/**
 * IMAP source adapter. It fetches raw RFC822 messages and leaves parsing/indexing to core modules.
 */
export class ImapFlowMailSource implements MailSource {
  private readonly client: ImapFlow;
  public readonly accountId: EntityId;
  public readonly mailbox: string;
  private readonly readOnly: boolean;
  private mailboxState: MailboxState | undefined;

  public constructor(options: ImapMailSourceOptions) {
    this.client = new ImapFlow(options.connection);
    this.accountId = options.accountId;
    this.mailbox = options.mailbox ?? "INBOX";
    this.readOnly = options.readOnly ?? true;
  }

  public async connect(): Promise<void> {
    await this.client.connect();
    const mailbox = await this.client.mailboxOpen(this.mailbox, { readOnly: this.readOnly });
    this.mailboxState = {
      accountId: this.accountId,
      mailbox: this.mailbox,
      uidValidity: mailbox.uidValidity.toString(),
      uidNext: mailbox.uidNext,
    };
  }

  public async disconnect(): Promise<void> {
    await this.client.logout();
  }

  public async getMailboxState(): Promise<MailboxState> {
    if (!this.mailboxState) {
      const mailbox = await this.client.mailboxOpen(this.mailbox, { readOnly: this.readOnly });
      this.mailboxState = {
        accountId: this.accountId,
        mailbox: this.mailbox,
        uidValidity: mailbox.uidValidity.toString(),
        uidNext: mailbox.uidNext,
      };
    }

    return this.mailboxState;
  }

  public async *fetchNew(options: FetchNewOptions = {}): AsyncIterable<RawEmail> {
    const range = options.afterUid ? `${options.afterUid + 1}:*` : "1:*";
    let fetched = 0;

    for await (const message of this.client.fetch(
      range,
      {
        source: true,
        uid: true,
        envelope: true,
      },
      { uid: true },
    )) {
      if (!message.source) {
        continue;
      }

      const receivedAt = message.envelope?.date ?? new Date();
      if (options.since && receivedAt < options.since) {
        continue;
      }

      yield {
        id: stableRawEmailId(this.accountId, this.mailbox, message.uid),
        accountId: this.accountId,
        mailbox: this.mailbox,
        uid: message.uid,
        rfc822: Buffer.from(message.source),
        receivedAt,
      };

      fetched += 1;
      if (options.maxMessages && fetched >= options.maxMessages) {
        break;
      }
    }
  }

  public async listMailboxes(): Promise<readonly MailboxInfo[]> {
    const mailboxes = await this.client.list();
    return mailboxes.map((mailbox) => ({
      path: mailbox.path,
      specialUse: mailbox.specialUse,
    }));
  }

  public async watch(
    onChange: () => Promise<void> | void,
    options: WatchOptions = {},
  ): Promise<WatchHandle> {
    const existsListener = (): void => {
      void onChange();
    };
    this.client.on("exists", existsListener);

    if (options.signal) {
      options.signal.addEventListener(
        "abort",
        () => {
          this.client.off("exists", existsListener);
        },
        { once: true },
      );
    }

    void this.client.idle();

    return {
      close: async () => {
        this.client.off("exists", existsListener);
      },
    };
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
  readonly readOnly?: boolean;
  readonly connection: ImapFlowOptions;
}

function stableRawEmailId(accountId: EntityId, mailbox: string, uid: number): EntityId {
  return `imap:${createHash("sha256").update(`${accountId}:${mailbox}:${uid}`).digest("hex").slice(0, 24)}:${uid}`;
}

export type ImapFetchedMessage = FetchMessageObject;
