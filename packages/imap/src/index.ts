import { createHash } from "node:crypto";
import { type FetchMessageObject, ImapFlow, type ImapFlowOptions } from "imapflow";
import type {
  EntityId,
  FetchNewOptions,
  MailSource,
  MailboxInfo,
  MailboxMessageState,
  MailboxRole,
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
  private readonly mailboxes: readonly string[];
  private readonly includeSpecialUse: readonly MailboxRole[];
  private readonly readOnly: boolean;
  private currentMailbox: string | undefined;
  private readonly rawEmailMailboxes = new Map<EntityId, string>();

  public constructor(options: ImapMailSourceOptions) {
    this.client = options.clientFactory
      ? options.clientFactory(options.connection)
      : new ImapFlow(options.connection);
    this.accountId = options.accountId;
    this.mailbox = options.mailbox ?? "INBOX";
    this.mailboxes = uniqueMailboxes(options.mailboxes ?? [this.mailbox]);
    this.includeSpecialUse = options.includeSpecialUse ?? [];
    this.readOnly = options.readOnly ?? true;
  }

  public async connect(): Promise<void> {
    await this.client.connect();
    await this.selectMailbox(this.mailbox);
  }

  public async disconnect(): Promise<void> {
    await this.client.logout();
  }

  public async getMailboxState(): Promise<MailboxState> {
    return this.selectMailbox(this.mailbox);
  }

  public async getMailboxStates(): Promise<readonly MailboxState[]> {
    const states: MailboxState[] = [];
    for (const mailbox of await this.resolveSyncMailboxes()) {
      states.push(await this.selectMailbox(mailbox));
    }
    return states;
  }

  /**
   * Always re-selects the mailbox: SELECT/EXAMINE is the only way to get a current uidNext,
   * and a cached value would make repeated sync passes skip mail that arrived in between.
   */
  public async selectMailbox(mailbox: string): Promise<MailboxState> {
    const openedMailbox = await this.client.mailboxOpen(mailbox, { readOnly: this.readOnly });
    this.currentMailbox = mailbox;
    return {
      accountId: this.accountId,
      mailbox,
      uidValidity: openedMailbox.uidValidity.toString(),
      uidNext: openedMailbox.uidNext,
    };
  }

  public async *fetchNew(options: FetchNewOptions = {}): AsyncIterable<RawEmail> {
    const mailbox = options.mailbox ?? this.currentMailbox ?? this.mailbox;
    await this.selectMailbox(mailbox);
    const range = options.afterUid ? `${options.afterUid + 1}:*` : "1:*";
    let fetched = 0;

    for await (const message of this.client.fetch(
      range,
      {
        source: true,
        uid: true,
        envelope: true,
        flags: true,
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

      const rawEmailId = stableRawEmailId(this.accountId, mailbox, message.uid);
      this.rawEmailMailboxes.set(rawEmailId, mailbox);

      yield {
        id: rawEmailId,
        accountId: this.accountId,
        mailbox,
        uid: message.uid,
        flags: Array.from(message.flags ?? []),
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

  public async *fetchMessageStates(): AsyncIterable<MailboxMessageState> {
    const mailbox = this.currentMailbox ?? this.mailbox;
    await this.selectMailbox(mailbox);

    for await (const message of this.client.fetch(
      "1:*",
      {
        uid: true,
        flags: true,
      },
      { uid: true },
    )) {
      yield {
        accountId: this.accountId,
        mailbox,
        uid: message.uid,
        flags: Array.from(message.flags ?? []),
      };
    }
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
      const mailbox = this.rawEmailMailboxes.get(rawEmailId);
      if (mailbox) {
        await this.selectMailbox(mailbox);
      }
      await this.client.messageFlagsAdd(uid, ["\\Seen"], { uid: true });
    }
  }

  private async resolveSyncMailboxes(): Promise<readonly string[]> {
    if (this.includeSpecialUse.length === 0) {
      return this.mailboxes;
    }

    const discoveredMailboxes = await this.listMailboxes();
    const mailboxes = [...this.mailboxes];
    for (const role of this.includeSpecialUse) {
      const mailbox = discoveredMailboxes.find((candidate) => mailboxRole(candidate) === role);
      if (mailbox) {
        mailboxes.push(mailbox.path);
      }
    }
    return uniqueMailboxes(mailboxes);
  }
}

/**
 * Configuration for the IMAP source adapter.
 */
export interface ImapMailSourceOptions {
  readonly accountId: EntityId;
  readonly mailbox?: string;
  readonly mailboxes?: readonly string[];
  readonly includeSpecialUse?: readonly MailboxRole[];
  readonly readOnly?: boolean;
  readonly connection: ImapFlowOptions;
  /** Test seam: builds the IMAP client instead of `new ImapFlow(connection)`. */
  readonly clientFactory?: ((connection: ImapFlowOptions) => ImapFlow) | undefined;
}

function uniqueMailboxes(mailboxes: readonly string[]): readonly string[] {
  return [...new Set(mailboxes.length > 0 ? mailboxes : ["INBOX"])];
}

function mailboxRole(mailbox: MailboxInfo): MailboxRole | undefined {
  switch (mailbox.specialUse) {
    case "\\Inbox":
      return "inbox";
    case "\\Sent":
      return "sent";
    case "\\Archive":
      return "archive";
    case "\\Trash":
      return "trash";
    case "\\Drafts":
      return "drafts";
    case "\\Junk":
      return "junk";
    default:
      return undefined;
  }
}

function stableRawEmailId(accountId: EntityId, mailbox: string, uid: number): EntityId {
  return `imap:${createHash("sha256").update(`${accountId}:${mailbox}:${uid}`).digest("hex").slice(0, 24)}:${uid}`;
}

export type ImapFetchedMessage = FetchMessageObject;
