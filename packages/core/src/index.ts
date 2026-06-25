import { createHash, randomUUID } from "node:crypto";
import { ConversationIndexer } from "../../conversation/src/index.js";
import {
  EmlFileMailSource,
  MailparserEmailParser,
  NodemailerEmailComposer,
} from "../../parser/src/index.js";
import { SqliteMailChatStore } from "../../storage/src/index.js";
import type {
  Chat,
  ConversationRepository,
  EmailComposer,
  EmailParser,
  EntityId,
  ForwardInput,
  MailChatEvent,
  MailChatEventListener,
  MailSource,
  MailTransport,
  MailboxRoleMap,
  Message,
  OutboundEmail,
  RawEmail,
  RawEmailRepository,
  ReplyInput,
  SearchQuery,
  SearchResult,
  SendMessageInput,
  SendResult,
  StoredAttachment,
  SyncOptions,
  SyncStateRepository,
  Topic,
  WatchHandle,
  WatchOptions,
} from "../../types/src/index.js";
import { MailChatValidationError, sendMessageInputSchema } from "../../types/src/index.js";

export { ConversationIndexer } from "../../conversation/src/index.js";
export { ImapFlowMailSource } from "../../imap/src/index.js";
export {
  EmlFileMailSource,
  MailparserEmailParser,
  NodemailerEmailComposer,
} from "../../parser/src/index.js";
export { NodemailerMailTransport } from "../../smtp/src/index.js";
export { SqliteMailChatStore } from "../../storage/src/index.js";
export type * from "../../types/src/index.js";

/**
 * Public library facade. UI code should depend on this class and domain types only.
 */
export class MailChatEngine {
  private readonly source: MailSource;
  private readonly transport: MailTransport;
  private readonly rawEmails: RawEmailRepository;
  private readonly conversations: ConversationRepository;
  private readonly syncStates: SyncStateRepository | undefined;
  private readonly parser: EmailParser;
  private readonly composer: EmailComposer;
  private readonly indexer: ConversationIndexer;
  private readonly localAddresses: readonly string[];
  private readonly outboundAccountId: EntityId;
  private readonly sentMailbox: string;
  private readonly listeners = new Set<MailChatEventListener>();
  private syncInProgress: Promise<SyncResult> | undefined;

  public constructor(dependencies: MailChatEngineDependencies) {
    this.source = dependencies.source;
    this.transport = dependencies.transport;
    this.rawEmails = dependencies.rawEmails;
    this.conversations = dependencies.conversations;
    this.syncStates = dependencies.syncStates;
    this.parser = dependencies.parser ?? new MailparserEmailParser();
    this.composer = dependencies.composer ?? new NodemailerEmailComposer();
    this.indexer = dependencies.indexer ?? new ConversationIndexer();
    this.localAddresses = dependencies.localAddresses.map((address) => address.toLowerCase());
    this.outboundAccountId = dependencies.outboundAccountId ?? "outbound";
    this.sentMailbox = dependencies.sentMailbox ?? "Sent";
  }

  /**
   * Connects inbound and outbound transports.
   */
  public async connect(): Promise<void> {
    await this.source.connect();
    await this.transport.connect();
  }

  /**
   * Disconnects inbound and outbound transports.
   */
  public async disconnect(): Promise<void> {
    await this.source.disconnect();
    await this.transport.disconnect();
  }

  /**
   * Fetches new raw emails, stores them, and updates chat projections.
   */
  public async sync(options: SyncOptions = {}): Promise<SyncResult> {
    if (this.syncInProgress) {
      return this.syncInProgress;
    }

    this.syncInProgress = this.runSync(options);
    try {
      return await this.syncInProgress;
    } finally {
      this.syncInProgress = undefined;
    }
  }

  private async runSync(options: SyncOptions): Promise<SyncResult> {
    let imported = 0;
    let lastUid: number | undefined;
    const mailboxState = await this.source.getMailboxState();
    const storedState =
      options.useStoredCursor === false
        ? undefined
        : await this.syncStates?.getSyncState(mailboxState.accountId, mailboxState.mailbox);
    const canUseStoredCursor =
      storedState &&
      (!mailboxState.uidValidity ||
        !storedState.uidValidity ||
        storedState.uidValidity === mailboxState.uidValidity);
    const cursorIsAtMailboxEnd =
      canUseStoredCursor &&
      mailboxState.uidNext !== undefined &&
      storedState.lastUid >= mailboxState.uidNext - 1;

    if (cursorIsAtMailboxEnd) {
      return {
        imported,
        lastUid: storedState.lastUid,
        uidValidity: mailboxState.uidValidity,
      };
    }

    for await (const rawEmail of this.source.fetchNew({
      afterUid: canUseStoredCursor ? storedState.lastUid : undefined,
      maxMessages: options.maxMessages,
      since: options.since,
    })) {
      await this.ingest(rawEmail);
      imported += 1;
      lastUid = Math.max(lastUid ?? 0, rawEmail.uid);
    }

    if (this.syncStates && lastUid !== undefined) {
      await this.syncStates.saveSyncState({
        accountId: mailboxState.accountId,
        mailbox: mailboxState.mailbox,
        uidValidity: mailboxState.uidValidity,
        lastUid,
        updatedAt: new Date(),
      });
    }

    return {
      imported,
      lastUid,
      uidValidity: mailboxState.uidValidity,
    };
  }

  /**
   * Subscribes to chat-facing engine events.
   */
  public on(listener: MailChatEventListener): () => void {
    this.listeners.add(listener);
    return () => this.off(listener);
  }

  /**
   * Removes a previously registered event listener.
   */
  public off(listener: MailChatEventListener): void {
    this.listeners.delete(listener);
  }

  /**
   * Watches the underlying source and syncs when new mailbox changes arrive.
   */
  public async watch(options: WatchOptions = {}): Promise<WatchHandle> {
    if (!this.source.watch) {
      throw new Error("Configured mail source does not support watch()");
    }

    return this.source.watch(async () => {
      await this.sync();
    }, options);
  }

  /**
   * Discovers source mailboxes mapped to common roles.
   */
  public async getMailboxRoles(): Promise<MailboxRoleMap> {
    const mailboxes = (await this.source.listMailboxes?.()) ?? [];
    const roles: MutableMailboxRoleMap = {};

    for (const mailbox of mailboxes) {
      switch (mailbox.specialUse) {
        case "\\Inbox":
          roles.inbox = mailbox.path;
          break;
        case "\\Sent":
          roles.sent = mailbox.path;
          break;
        case "\\Archive":
          roles.archive = mailbox.path;
          break;
        case "\\Trash":
          roles.trash = mailbox.path;
          break;
        case "\\Drafts":
          roles.drafts = mailbox.path;
          break;
        case "\\Junk":
          roles.junk = mailbox.path;
          break;
      }
    }

    return roles;
  }

  /**
   * Stores one raw email and refreshes its derived chat projection.
   */
  public async ingest(rawEmail: RawEmail): Promise<void> {
    await this.rawEmails.save(rawEmail);
    const parsed = await this.parser.parse(rawEmail);
    const projection = this.indexer.project(rawEmail, parsed, this.localAddresses);
    await this.conversations.upsertProjection(projection);
    this.emit({ type: "message.created", ...projection });
    this.emit({ type: "topic.updated", chat: projection.chat, topic: projection.topic });
    this.emit({ type: "chat.updated", chat: projection.chat });
  }

  /**
   * Lists chats ordered by last message time.
   */
  public async listChats(): Promise<readonly Chat[]> {
    return this.conversations.listChats();
  }

  /**
   * Returns one chat by id.
   */
  public async getChat(chatId: EntityId): Promise<Chat | undefined> {
    return this.conversations.getChat(chatId);
  }

  /**
   * Lists topics inside one chat.
   */
  public async listTopics(chatId: EntityId): Promise<readonly Topic[]> {
    return this.conversations.listTopics(chatId);
  }

  /**
   * Returns one topic by id.
   */
  public async getTopic(topicId: EntityId): Promise<Topic | undefined> {
    return this.conversations.getTopic(topicId);
  }

  /**
   * Lists messages inside one topic.
   */
  public async listMessages(topicId: EntityId): Promise<readonly Message[]> {
    return this.conversations.listMessages(topicId);
  }

  /**
   * Sends a new email-compatible message.
   */
  public async sendMessage(input: SendMessageInput): Promise<SendResult> {
    const validation = sendMessageInputSchema.safeParse(input);
    if (!validation.success) {
      throw new MailChatValidationError(validation.error.message);
    }

    return this.sendAndIngest({
      from: input.from,
      to: input.to,
      cc: input.cc ?? [],
      bcc: input.bcc ?? [],
      subject: input.subject,
      text: input.text,
      html: input.html,
      attachments: input.attachments ?? [],
      headers: {
        messageId: createMessageId(input.from.email),
        references: [],
      },
    });
  }

  /**
   * Replies to the sender of a message while preserving RFC thread headers.
   */
  public async reply(input: ReplyInput): Promise<SendResult> {
    const original = await this.findMessage(input.topicId, input.messageId);
    const references = appendReference(original.headers.references, original.headers.messageId);
    const outbound: OutboundEmail = {
      from: input.from,
      to: [original.from],
      cc: [],
      bcc: [],
      subject: ensureReplySubject(original.subject),
      text: input.text,
      html: input.html,
      attachments: input.attachments ?? [],
      headers: {
        messageId: createMessageId(input.from.email),
        inReplyTo: original.headers.messageId,
        references,
      },
    };

    return this.sendAndIngest(outbound);
  }

  /**
   * Replies to all visible participants while preserving RFC thread headers.
   */
  public async replyAll(input: ReplyInput): Promise<SendResult> {
    const original = await this.findMessage(input.topicId, input.messageId);
    const recipients = uniqueParticipants(
      [original.from, ...original.to].filter((person) => person.email !== input.from.email),
    );
    const references = appendReference(original.headers.references, original.headers.messageId);

    return this.sendAndIngest({
      from: input.from,
      to: recipients,
      cc: original.cc,
      bcc: [],
      subject: ensureReplySubject(original.subject),
      text: input.text,
      html: input.html,
      attachments: input.attachments ?? [],
      headers: {
        messageId: createMessageId(input.from.email),
        inReplyTo: original.headers.messageId,
        references,
      },
    });
  }

  /**
   * Forwards a message as normal email with original attachments.
   */
  public async forward(input: ForwardInput): Promise<SendResult> {
    const original = await this.findMessageById(input.messageId);
    const attachments = await this.loadStoredAttachments(original);

    return this.sendAndIngest({
      from: input.from,
      to: input.to,
      cc: input.cc ?? [],
      bcc: input.bcc ?? [],
      subject: ensureForwardSubject(original.subject),
      text: `${input.text}\n\n---------- Forwarded message ----------\nFrom: ${original.from.email}\nSubject: ${original.subject}\n\n${original.body.text}`,
      html: input.html,
      attachments: attachments.map((attachment) => ({
        filename: attachment.filename,
        contentType: attachment.contentType,
        content: attachment.content,
        contentId: attachment.contentId,
      })),
      headers: {
        messageId: createMessageId(input.from.email),
        references: [],
      },
    });
  }

  /**
   * Searches loaded messages by subject and text body.
   */
  public async search(query: SearchQuery): Promise<SearchResult> {
    const messages = await this.collectMessages(query);
    const needle = query.text.toLowerCase();
    const limit = query.limit ?? 50;
    return {
      messages: messages
        .filter((message) =>
          `${message.subject}\n${message.body.text}`.toLowerCase().includes(needle),
        )
        .slice(0, limit),
    };
  }

  /**
   * Downloads persisted attachment content.
   */
  public async downloadAttachment(attachmentId: EntityId): Promise<StoredAttachment | undefined> {
    return this.conversations.getAttachment(attachmentId);
  }

  /**
   * Marks one message as read in the chat projection and source mailbox when possible.
   */
  public async markRead(messageId: EntityId): Promise<void> {
    const message = await this.findMessageById(messageId);
    await this.conversations.markRead(messageId);
    await this.source.markRead(message.rawEmailId);
  }

  private async findMessage(topicId: EntityId, messageId: EntityId): Promise<Message> {
    const messages = await this.conversations.listMessages(topicId);
    const message = messages.find((item) => item.id === messageId);
    if (!message) {
      throw new Error(`Message ${messageId} was not found in topic ${topicId}`);
    }
    return message;
  }

  private async findMessageById(messageId: EntityId): Promise<Message> {
    const chats = await this.conversations.listChats();
    for (const chat of chats) {
      const topics = await this.conversations.listTopics(chat.id);
      for (const topic of topics) {
        const message = (await this.conversations.listMessages(topic.id)).find(
          (item) => item.id === messageId,
        );
        if (message) {
          return message;
        }
      }
    }

    throw new Error(`Message ${messageId} was not found`);
  }

  private async collectMessages(query: SearchQuery): Promise<readonly Message[]> {
    if (query.topicId) {
      return this.conversations.listMessages(query.topicId);
    }

    const chats = query.chatId
      ? [await this.conversations.getChat(query.chatId)].filter((chat): chat is Chat =>
          Boolean(chat),
        )
      : await this.conversations.listChats();
    const messages: Message[] = [];

    for (const chat of chats) {
      const topics = await this.conversations.listTopics(chat.id);
      for (const topic of topics) {
        messages.push(...(await this.conversations.listMessages(topic.id)));
      }
    }

    return messages;
  }

  private async sendAndIngest(message: OutboundEmail): Promise<SendResult> {
    const rawEmail = await this.composeRawSentEmail(message);
    let result: SendResult;
    try {
      result = await this.transport.send(message);
    } catch (error) {
      this.emit({
        type: "delivery.failed",
        failure: {
          message,
          failedAt: new Date(),
          reason: error instanceof Error ? error.message : "Unknown delivery failure",
        },
      });
      throw error;
    }
    await this.ingest(rawEmail);
    return result;
  }

  private async composeRawSentEmail(message: OutboundEmail): Promise<RawEmail> {
    const rfc822 = await this.composer.compose(message);
    return {
      id: createRawSentEmailId(message.headers.messageId),
      accountId: this.outboundAccountId,
      mailbox: this.sentMailbox,
      uid: createRawSentUid(message.headers.messageId),
      rfc822,
      receivedAt: new Date(),
    };
  }

  private async loadStoredAttachments(message: Message): Promise<readonly StoredAttachment[]> {
    const attachments: StoredAttachment[] = [];
    for (const attachment of message.attachments) {
      const stored = await this.conversations.getAttachment(attachment.id);
      if (stored) {
        attachments.push(stored);
      }
    }
    return attachments;
  }

  private emit(event: MailChatEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}

/**
 * Dependencies required by the engine facade.
 */
export interface MailChatEngineDependencies {
  readonly source: MailSource;
  readonly transport: MailTransport;
  readonly rawEmails: RawEmailRepository;
  readonly conversations: ConversationRepository;
  readonly syncStates?: SyncStateRepository | undefined;
  readonly localAddresses: readonly string[];
  readonly parser?: EmailParser | undefined;
  readonly composer?: EmailComposer | undefined;
  readonly indexer?: ConversationIndexer | undefined;
  readonly outboundAccountId?: EntityId | undefined;
  readonly sentMailbox?: string | undefined;
}

type MutableMailboxRoleMap = {
  -readonly [Key in keyof MailboxRoleMap]: MailboxRoleMap[Key];
};

/**
 * Result of a sync pass.
 */
export interface SyncResult {
  readonly imported: number;
  readonly lastUid?: number | undefined;
  readonly uidValidity?: string | undefined;
}

/**
 * Convenience factory for SQLite-backed projects.
 */
export function createSqliteEngine(options: CreateSqliteEngineOptions): MailChatEngine {
  const store = new SqliteMailChatStore(options.databasePath);
  return new MailChatEngine({
    source: options.source,
    transport: options.transport,
    rawEmails: store,
    conversations: store,
    syncStates: store,
    localAddresses: options.localAddresses,
    outboundAccountId: options.outboundAccountId,
    sentMailbox: options.sentMailbox,
  });
}

/**
 * Options for createSqliteEngine.
 */
export interface CreateSqliteEngineOptions {
  readonly databasePath: string;
  readonly source: MailSource;
  readonly transport: MailTransport;
  readonly localAddresses: readonly string[];
  readonly outboundAccountId?: EntityId | undefined;
  readonly sentMailbox?: string | undefined;
}

function createRawSentEmailId(messageId: string): EntityId {
  return `sent:${createHash("sha256").update(messageId).digest("hex").slice(0, 32)}`;
}

function createRawSentUid(messageId: string): number {
  return createHash("sha256").update(messageId).digest().readUInt32BE(0);
}

function createMessageId(domainSource: string): string {
  const domain = domainSource.split("@")[1] ?? "mail-chat-engine.local";
  return `<${randomUUID()}@${domain}>`;
}

function appendReference(references: readonly string[], messageId: string): readonly string[] {
  return [...references.filter((reference) => reference !== messageId), messageId];
}

function ensureReplySubject(subject: string): string {
  return subject.toLowerCase().startsWith("re:") ? subject : `Re: ${subject}`;
}

function ensureForwardSubject(subject: string): string {
  return subject.toLowerCase().startsWith("fwd:") ? subject : `Fwd: ${subject}`;
}

function uniqueParticipants<T extends { readonly email: string }>(
  participants: readonly T[],
): readonly T[] {
  const seen = new Set<string>();
  return participants.filter((participant) => {
    const key = participant.email.toLowerCase();
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}
