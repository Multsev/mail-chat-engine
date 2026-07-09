import { createHash, randomUUID } from "node:crypto";
import type {
  Chat,
  ConversationExport,
  ConversationExportOptions,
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
  MailboxState,
  Message,
  OutboundEmail,
  ParsedEmail,
  RawEmail,
  RawEmailRepository,
  ReplyInput,
  SearchQuery,
  SearchResult,
  SendMessageInput,
  SendResult,
  StoredAttachment,
  SyncMailboxResult,
  SyncMessageFailure,
  SyncOptions,
  SyncStateRepository,
  Topic,
  WatchHandle,
  WatchOptions,
} from "../../types/src/index.js";
import { MailChatValidationError, sendMessageInputSchema } from "../../types/src/index.js";
import { exportChat, exportTopic } from "./conversation-exporter.js";
import { ConversationIndexer } from "./conversation-indexer.js";

export { exportChat, exportTopic } from "./conversation-exporter.js";
export { ConversationIndexer, stableId } from "./conversation-indexer.js";
export type { TopicAssignment } from "./conversation-indexer.js";
export { createMessagePresentation, normalizeDisplaySubject } from "./message-presentation.js";
export type * from "../../types/src/index.js";

/**
 * Stable application-facing API exposed by the core engine and SDK.
 */
export interface MailChatApi {
  sync(options?: SyncOptions): Promise<SyncResult>;
  listChats(): Promise<readonly Chat[]>;
  listTopics(chatId: EntityId): Promise<readonly Topic[]>;
  listMessages(topicId: EntityId): Promise<readonly Message[]>;
  sendMessage(input: SendMessageInput): Promise<SendResult>;
  reply(input: ReplyInput): Promise<SendResult>;
  forward(input: ForwardInput): Promise<SendResult>;
  markRead(messageId: EntityId): Promise<void>;
  getAttachment(attachmentId: EntityId): Promise<StoredAttachment | undefined>;
  exportTopic(topicId: EntityId, options: ConversationExportOptions): Promise<ConversationExport>;
  exportChat(chatId: EntityId, options: ConversationExportOptions): Promise<ConversationExport>;
}

/**
 * Public library facade. UI code should depend on this class and domain types only.
 */
export class MailChatEngine implements MailChatApi {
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
  private readonly connectTransportOnConnect: boolean;
  private readonly listeners = new Set<MailChatEventListener>();
  private syncInProgress: Promise<SyncResult> | undefined;
  private transportConnected = false;

  public constructor(dependencies: MailChatEngineDependencies) {
    this.source = dependencies.source;
    this.transport = dependencies.transport ?? new ReadOnlyMailTransport();
    this.rawEmails = dependencies.rawEmails;
    this.conversations = dependencies.conversations;
    this.syncStates = dependencies.syncStates;
    this.parser = dependencies.parser;
    this.composer = dependencies.composer;
    this.indexer = dependencies.indexer ?? new ConversationIndexer();
    this.localAddresses = dependencies.localAddresses.map((address) => address.toLowerCase());
    this.outboundAccountId = dependencies.outboundAccountId ?? "outbound";
    this.sentMailbox = dependencies.sentMailbox ?? "Sent";
    this.connectTransportOnConnect = dependencies.connectTransportOnConnect ?? false;
  }

  /**
   * Connects the inbound source. SMTP can stay lazy so read-only clients can start.
   */
  public async connect(): Promise<void> {
    await this.source.connect();
    if (this.connectTransportOnConnect) {
      await this.transport.connect();
      this.transportConnected = true;
    }
  }

  /**
   * Disconnects inbound and outbound transports.
   */
  public async disconnect(): Promise<void> {
    await this.source.disconnect();
    if (this.transportConnected) {
      await this.transport.disconnect();
      this.transportConnected = false;
    }
  }

  /**
   * Fetches new raw emails, stores them, and updates chat projections.
   */
  public async sync(options: SyncOptions = {}): Promise<SyncResult> {
    if (this.syncInProgress) {
      return this.syncInProgress;
    }

    this.emit({ type: "sync.started", options });
    this.syncInProgress = this.runSync(options);
    try {
      const result = await this.syncInProgress;
      this.emit({ type: "sync.completed", result });
      return result;
    } catch (error) {
      this.emit({
        type: "sync.failed",
        failure: {
          failedAt: new Date(),
          reason: error instanceof Error ? error.message : "Unknown sync failure",
        },
      });
      throw error;
    } finally {
      this.syncInProgress = undefined;
    }
  }

  private async runSync(options: SyncOptions): Promise<SyncResult> {
    const mailboxes = await this.resolveSyncMailboxStates(options);
    const results: SyncMailboxResult[] = [];

    for (const mailboxState of mailboxes) {
      results.push(await this.syncMailbox(mailboxState, options));
    }

    const lastMailbox = results.at(-1);
    return {
      imported: results.reduce((total, result) => total + result.imported, 0),
      skipped: results.reduce((total, result) => total + result.skipped, 0),
      mailboxes: results,
      lastUid: lastMailbox?.lastUid,
      uidValidity: lastMailbox?.uidValidity,
    };
  }

  private async resolveSyncMailboxStates(options: SyncOptions): Promise<readonly MailboxState[]> {
    const requestedMailboxes = await this.resolveRequestedMailboxes(options);
    if (requestedMailboxes.length > 0) {
      return Promise.all(requestedMailboxes.map((mailbox) => this.getMailboxState(mailbox)));
    }

    return this.source.getMailboxStates
      ? this.source.getMailboxStates()
      : [await this.source.getMailboxState()];
  }

  private async resolveRequestedMailboxes(options: SyncOptions): Promise<readonly string[]> {
    const mailboxes = [...(options.mailboxes ?? [])];
    if (options.includeSpecialUse?.length) {
      const roles = await this.getMailboxRoles();
      for (const role of options.includeSpecialUse) {
        const mailbox = roles[role];
        if (mailbox) {
          mailboxes.push(mailbox);
        }
      }
    }

    return [...new Set(mailboxes)];
  }

  private async getMailboxState(mailbox: string): Promise<MailboxState> {
    return this.source.selectMailbox
      ? this.source.selectMailbox(mailbox)
      : {
          ...(await this.source.getMailboxState()),
          mailbox,
        };
  }

  private async syncMailbox(
    mailboxState: MailboxState,
    options: SyncOptions,
  ): Promise<SyncMailboxResult> {
    let imported = 0;
    let skipped = 0;
    let lastUid: number | undefined;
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
      await this.reconcileMailboxState(mailboxState.accountId, mailboxState.mailbox);
      return {
        mailbox: mailboxState.mailbox,
        imported,
        skipped,
        lastUid: storedState.lastUid,
        uidValidity: mailboxState.uidValidity,
      };
    }

    if (this.source.selectMailbox) {
      await this.source.selectMailbox(mailboxState.mailbox);
    }

    for await (const rawEmail of this.source.fetchNew({
      mailbox: mailboxState.mailbox,
      afterUid: canUseStoredCursor ? storedState.lastUid : undefined,
      maxMessages: options.maxMessages,
      since: options.since,
    })) {
      lastUid = Math.max(lastUid ?? 0, rawEmail.uid);
      const result = await this.ingestSyncMessage(rawEmail);
      if (result === "imported") {
        imported += 1;
      } else {
        skipped += 1;
      }
    }

    await this.reconcileMailboxState(mailboxState.accountId, mailboxState.mailbox);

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
      mailbox: mailboxState.mailbox,
      imported,
      skipped,
      lastUid,
      uidValidity: mailboxState.uidValidity,
    };
  }

  private async ingestSyncMessage(rawEmail: RawEmail): Promise<"imported" | "skipped"> {
    try {
      await this.ingest(rawEmail);
      return "imported";
    } catch (error) {
      this.emit({
        type: "sync.message.failed",
        failure: createSyncMessageFailure(rawEmail, error),
      });
      return "skipped";
    }
  }

  private async reconcileMailboxState(accountId: EntityId, mailbox: string): Promise<void> {
    if (!this.source.fetchMessageStates || !this.rawEmails.applyMailboxState) {
      return;
    }

    if (this.source.selectMailbox) {
      await this.source.selectMailbox(mailbox);
    }

    const messages = [];
    for await (const message of this.source.fetchMessageStates()) {
      messages.push(message);
    }

    const result = await this.rawEmails.applyMailboxState({
      accountId,
      mailbox,
      messages,
    });

    for (const messageId of result.changedMessageIds) {
      await this.emitProjectionUpdate(messageId);
    }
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
    const existingTopic = await this.findExistingTopic(parsed);
    const projection = this.indexer.project(
      rawEmail,
      parsed,
      this.localAddresses,
      existingTopic ? { topicId: existingTopic.id, chatId: existingTopic.chatId } : undefined,
    );
    await this.conversations.upsertProjection(projection);
    this.emit({ type: "message.created", ...projection });
    this.emit({ type: "topic.updated", chat: projection.chat, topic: projection.topic });
    this.emit({ type: "chat.updated", chat: projection.chat });
  }

  /**
   * Resolves the topic an email belongs to through its RFC thread headers. Looking up the
   * message's own Message-ID as well keeps threading stable when a thread start arrives
   * after replies that already reference it.
   */
  private async findExistingTopic(parsed: ParsedEmail): Promise<Topic | undefined> {
    if (!this.conversations.findTopicByMessageHeaderIds) {
      return undefined;
    }

    const headerIds = [
      ...new Set(
        [parsed.messageId, parsed.inReplyTo, ...parsed.references].filter((id): id is string =>
          Boolean(id),
        ),
      ),
    ];
    if (headerIds.length === 0) {
      return undefined;
    }

    return this.conversations.findTopicByMessageHeaderIds(headerIds);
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

  public async exportTopic(
    topicId: EntityId,
    options: ConversationExportOptions,
  ): Promise<ConversationExport> {
    const topic = await this.conversations.getTopic(topicId);
    if (!topic) {
      throw new Error(`Topic ${topicId} was not found`);
    }

    return exportTopic(
      {
        chat: await this.conversations.getChat(topic.chatId),
        topic,
        messages: await this.conversations.listMessages(topicId),
      },
      options,
    );
  }

  public async exportChat(
    chatId: EntityId,
    options: ConversationExportOptions,
  ): Promise<ConversationExport> {
    const chat = await this.conversations.getChat(chatId);
    if (!chat) {
      throw new Error(`Chat ${chatId} was not found`);
    }

    const topics = await this.conversations.listTopics(chatId);
    return exportChat(
      {
        chat,
        topics: await Promise.all(
          topics.map(async (topic) => ({
            chat,
            topic,
            messages: await this.conversations.listMessages(topic.id),
          })),
        ),
      },
      options,
    );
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
   * Returns persisted attachment metadata and content.
   */
  public async getAttachment(attachmentId: EntityId): Promise<StoredAttachment | undefined> {
    return this.conversations.getAttachment(attachmentId);
  }

  /**
   * @deprecated Use getAttachment().
   */
  public async downloadAttachment(attachmentId: EntityId): Promise<StoredAttachment | undefined> {
    return this.getAttachment(attachmentId);
  }

  /**
   * Marks one message as read in the chat projection and source mailbox when possible.
   */
  public async markRead(messageId: EntityId): Promise<void> {
    const message = await this.findMessageById(messageId);
    await this.conversations.markRead(messageId);
    await this.source.markRead(message.rawEmailId);
    await this.emitProjectionUpdate(messageId);
  }

  private async emitProjectionUpdate(messageId: EntityId): Promise<void> {
    let updated: Message;
    try {
      updated = await this.findMessageById(messageId);
    } catch {
      return;
    }

    const topic = await this.conversations.getTopic(updated.topicId);
    const chats = await this.conversations.listChats();
    const chat = topic ? chats.find((item) => item.id === topic.chatId) : undefined;

    if (chat && topic) {
      this.emit({ type: "message.updated", chat, topic, message: updated });
      this.emit({ type: "topic.updated", chat, topic });
      this.emit({ type: "chat.updated", chat });
    }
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
      if (!this.transportConnected) {
        await this.transport.connect();
        this.transportConnected = true;
      }
      result = await this.transport.send(message);
    } catch (error) {
      this.emit({
        type: "delivery.updated",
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
 * Dependencies required by the domain engine.
 */
export interface MailChatEngineDependencies {
  readonly source: MailSource;
  readonly transport?: MailTransport | undefined;
  readonly rawEmails: RawEmailRepository;
  readonly conversations: ConversationRepository;
  readonly syncStates?: SyncStateRepository | undefined;
  readonly localAddresses: readonly string[];
  readonly parser: EmailParser;
  readonly composer: EmailComposer;
  readonly indexer?: ConversationIndexer | undefined;
  readonly outboundAccountId?: EntityId | undefined;
  readonly sentMailbox?: string | undefined;
  readonly connectTransportOnConnect?: boolean | undefined;
}

type MutableMailboxRoleMap = {
  -readonly [Key in keyof MailboxRoleMap]: MailboxRoleMap[Key];
};

class ReadOnlyMailTransport implements MailTransport {
  public async connect(): Promise<void> {
    throw new Error("SMTP transport is not configured");
  }

  public async disconnect(): Promise<void> {}

  public async send(): Promise<SendResult> {
    throw new Error("SMTP transport is not configured");
  }
}

/**
 * Result of a sync pass.
 */
export interface SyncResult {
  readonly imported: number;
  readonly skipped: number;
  readonly mailboxes: readonly SyncMailboxResult[];
  readonly lastUid?: number | undefined;
  readonly uidValidity?: string | undefined;
}

function createSyncMessageFailure(rawEmail: RawEmail, error: unknown): SyncMessageFailure {
  return {
    rawEmailId: rawEmail.id,
    accountId: rawEmail.accountId,
    mailbox: rawEmail.mailbox,
    uid: rawEmail.uid,
    failedAt: new Date(),
    reason: error instanceof Error ? error.message : "Unknown message sync failure",
  };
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
