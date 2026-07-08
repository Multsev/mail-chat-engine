import { z } from "zod";

/**
 * Stable opaque identifier used by the chat projection.
 */
export type EntityId = string;

/**
 * Original email payload. This is the source of truth for every derived chat object.
 */
export interface RawEmail {
  readonly id: EntityId;
  readonly accountId: EntityId;
  readonly mailbox: string;
  readonly uid: number;
  readonly rfc822: Buffer;
  readonly receivedAt: Date;
}

/**
 * A person or organization shown as one conversation in the product UI.
 */
export interface Chat {
  readonly id: EntityId;
  readonly title: string;
  readonly kind: "person" | "organization";
  readonly participants: readonly Participant[];
  readonly lastMessageAt: Date;
  readonly unreadCount: number;
}

/**
 * Email thread rendered as a topic inside a chat.
 */
export interface Topic {
  readonly id: EntityId;
  readonly chatId: EntityId;
  readonly subject: string;
  readonly messageCount: number;
  readonly lastMessageAt: Date;
  readonly unreadCount: number;
}

/**
 * Message shown in a topic. It is derived from one raw RFC822 email.
 */
export interface Message {
  readonly id: EntityId;
  readonly topicId: EntityId;
  readonly rawEmailId: EntityId;
  readonly direction: "incoming" | "outgoing";
  readonly from: Participant;
  readonly to: readonly Participant[];
  readonly cc: readonly Participant[];
  readonly subject: string;
  readonly body: MessageBody;
  readonly attachments: readonly Attachment[];
  readonly sentAt: Date;
  readonly read: boolean;
  readonly delivery: DeliveryState;
  readonly headers: ThreadHeaders;
}

/**
 * Delivery state suitable for UI badges and retry decisions.
 */
export type DeliveryState =
  | { readonly status: "received" }
  | { readonly status: "sending" }
  | { readonly status: "sent"; readonly deliveredAt: Date }
  | { readonly status: "failed"; readonly failedAt: Date; readonly reason: string }
  | { readonly status: "bounced"; readonly bouncedAt: Date; readonly reason: string };

/**
 * Plain text and HTML variants suitable for UI rendering.
 */
export interface MessageBody {
  readonly text: string;
  readonly html?: string | undefined;
}

/**
 * File attachment metadata. Content is read through the attachment repository API.
 */
export interface Attachment {
  readonly id: EntityId;
  readonly messageId: EntityId;
  readonly filename: string;
  readonly contentType: string;
  readonly size: number;
  readonly contentId?: string | undefined;
}

/**
 * Sender or recipient identity normalized from email headers.
 */
export interface Participant {
  readonly name?: string | undefined;
  readonly email: string;
}

/**
 * RFC thread headers required to preserve email client compatibility.
 */
export interface ThreadHeaders {
  readonly messageId: string;
  readonly inReplyTo?: string | undefined;
  readonly references: readonly string[];
}

/**
 * Parsed email shape used by the conversation indexer.
 */
export interface ParsedEmail {
  readonly messageId: string;
  readonly subject: string;
  readonly from: Participant;
  readonly to: readonly Participant[];
  readonly cc: readonly Participant[];
  readonly date: Date;
  readonly body: MessageBody;
  readonly attachments: readonly ParsedAttachment[];
  readonly inReplyTo?: string | undefined;
  readonly references: readonly string[];
}

/**
 * Attachment content extracted from MIME.
 */
export interface ParsedAttachment {
  readonly filename: string;
  readonly contentType: string;
  readonly content: Buffer;
  readonly contentId?: string | undefined;
}

/**
 * Email parser boundary.
 */
export interface EmailParser {
  parse(rawEmail: RawEmail): Promise<ParsedEmail>;
}

/**
 * Outbound MIME composer boundary used to persist sent email as raw RFC822.
 */
export interface EmailComposer {
  compose(message: OutboundEmail): Promise<Buffer>;
}

/**
 * Durable raw email storage boundary.
 */
export interface RawEmailRepository {
  save(rawEmail: RawEmail): Promise<void>;
  get(id: EntityId): Promise<RawEmail | undefined>;
  list(accountId: EntityId): Promise<readonly RawEmail[]>;
}

/**
 * Incremental synchronization cursor for one mailbox.
 */
export interface SyncState {
  readonly accountId: EntityId;
  readonly mailbox: string;
  readonly uidValidity?: string | undefined;
  readonly lastUid: number;
  readonly updatedAt: Date;
}

/**
 * Durable sync state storage boundary.
 */
export interface SyncStateRepository {
  getSyncState(accountId: EntityId, mailbox: string): Promise<SyncState | undefined>;
  saveSyncState(state: SyncState): Promise<void>;
}

/**
 * Derived chat projection storage boundary.
 */
export interface ConversationRepository {
  upsertProjection(projection: ConversationProjection): Promise<void>;
  listChats(): Promise<readonly Chat[]>;
  getChat(chatId: EntityId): Promise<Chat | undefined>;
  listTopics(chatId: EntityId): Promise<readonly Topic[]>;
  getTopic(topicId: EntityId): Promise<Topic | undefined>;
  listMessages(topicId: EntityId): Promise<readonly Message[]>;
  getAttachment(attachmentId: EntityId): Promise<StoredAttachment | undefined>;
  markRead(messageId: EntityId): Promise<void>;
}

/**
 * Complete derived projection for one raw email.
 */
export interface ConversationProjection {
  readonly chat: Chat;
  readonly topic: Topic;
  readonly message: Message;
  readonly attachments: readonly StoredAttachment[];
}

/**
 * Attachment metadata and content persisted by storage.
 */
export interface StoredAttachment extends Attachment {
  readonly content: Buffer;
}

/**
 * IMAP-like source of raw emails. Implementations may use real IMAP, local files, or tests.
 */
export interface MailSource {
  readonly accountId: EntityId;
  readonly mailbox: string;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  getMailboxState(): Promise<MailboxState>;
  fetchNew(options?: FetchNewOptions): AsyncIterable<RawEmail>;
  watch?(onChange: () => Promise<void> | void, options?: WatchOptions): Promise<WatchHandle>;
  listMailboxes?(): Promise<readonly MailboxInfo[]>;
  markRead(rawEmailId: EntityId): Promise<void>;
}

/**
 * Handle returned by a long-running mailbox watcher.
 */
export interface WatchHandle {
  close(): Promise<void>;
}

/**
 * Options for a source watch session.
 */
export interface WatchOptions {
  readonly signal?: AbortSignal | undefined;
}

/**
 * Current remote mailbox metadata.
 */
export interface MailboxState {
  readonly accountId: EntityId;
  readonly mailbox: string;
  readonly uidValidity?: string | undefined;
  readonly uidNext?: number | undefined;
}

/**
 * Mailbox discovered from the remote source.
 */
export interface MailboxInfo {
  readonly path: string;
  readonly specialUse?:
    | "\\Inbox"
    | "\\Sent"
    | "\\Archive"
    | "\\Trash"
    | "\\Drafts"
    | "\\Junk"
    | "\\Flagged"
    | "\\All"
    | string
    | undefined;
}

/**
 * Chat-facing mailbox role mapping.
 */
export interface MailboxRoleMap {
  readonly inbox?: string | undefined;
  readonly sent?: string | undefined;
  readonly archive?: string | undefined;
  readonly trash?: string | undefined;
  readonly drafts?: string | undefined;
  readonly junk?: string | undefined;
}

/**
 * Limits for fetching new raw email from a source.
 */
export interface FetchNewOptions {
  readonly afterUid?: number | undefined;
  readonly maxMessages?: number | undefined;
  readonly since?: Date | undefined;
}

/**
 * SMTP-like outbound transport.
 */
export interface MailTransport {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  send(message: OutboundEmail): Promise<SendResult>;
}

/**
 * Email prepared for SMTP delivery.
 */
export interface OutboundEmail {
  readonly from: Participant;
  readonly to: readonly Participant[];
  readonly cc: readonly Participant[];
  readonly bcc: readonly Participant[];
  readonly subject: string;
  readonly text: string;
  readonly html?: string | undefined;
  readonly attachments: readonly OutboundAttachment[];
  readonly headers: ThreadHeaders;
}

/**
 * Outbound attachment payload.
 */
export interface OutboundAttachment {
  readonly filename: string;
  readonly contentType: string;
  readonly content: Buffer;
  readonly contentId?: string | undefined;
}

/**
 * Delivery result returned by the mail transport.
 */
export interface SendResult {
  readonly messageId: string;
}

/**
 * Result for failed outbound delivery attempts.
 */
export interface DeliveryFailure {
  readonly message: OutboundEmail;
  readonly failedAt: Date;
  readonly reason: string;
}

/**
 * Synchronization failure details emitted for observability.
 */
export interface SyncFailure {
  readonly failedAt: Date;
  readonly reason: string;
}

/**
 * Input for a new outgoing topic message.
 */
export interface SendMessageInput {
  readonly chatId: EntityId;
  readonly from: Participant;
  readonly to: readonly Participant[];
  readonly cc?: readonly Participant[] | undefined;
  readonly bcc?: readonly Participant[] | undefined;
  readonly subject: string;
  readonly text: string;
  readonly html?: string | undefined;
  readonly attachments?: readonly OutboundAttachment[] | undefined;
}

/**
 * Input for reply and reply-all.
 */
export interface ReplyInput {
  readonly topicId: EntityId;
  readonly messageId: EntityId;
  readonly from: Participant;
  readonly text: string;
  readonly html?: string | undefined;
  readonly attachments?: readonly OutboundAttachment[] | undefined;
}

/**
 * Input for forwarding a message.
 */
export interface ForwardInput {
  readonly messageId: EntityId;
  readonly from: Participant;
  readonly to: readonly Participant[];
  readonly cc?: readonly Participant[] | undefined;
  readonly bcc?: readonly Participant[] | undefined;
  readonly text: string;
  readonly html?: string | undefined;
}

/**
 * Search request for chat-facing data.
 */
export interface SearchQuery {
  readonly text: string;
  readonly chatId?: EntityId | undefined;
  readonly topicId?: EntityId | undefined;
  readonly limit?: number | undefined;
}

/**
 * Search result returned as message hits.
 */
export interface SearchResult {
  readonly messages: readonly Message[];
}

/**
 * Options for one synchronization pass.
 */
export interface SyncOptions {
  readonly maxMessages?: number | undefined;
  readonly since?: Date | undefined;
  readonly useStoredCursor?: boolean | undefined;
}

/**
 * Event payloads emitted by MailChatEngine.
 */
export type MailChatEvent =
  | {
      readonly type: "message.created";
      readonly chat: Chat;
      readonly topic: Topic;
      readonly message: Message;
    }
  | {
      readonly type: "message.updated";
      readonly chat: Chat;
      readonly topic: Topic;
      readonly message: Message;
    }
  | { readonly type: "topic.updated"; readonly chat: Chat; readonly topic: Topic }
  | { readonly type: "chat.updated"; readonly chat: Chat }
  | { readonly type: "delivery.updated"; readonly failure: DeliveryFailure }
  | { readonly type: "sync.started"; readonly options: SyncOptions }
  | { readonly type: "sync.completed"; readonly result: SyncResultSnapshot }
  | { readonly type: "sync.failed"; readonly failure: SyncFailure };

/**
 * Event-safe snapshot of a completed sync pass.
 */
export interface SyncResultSnapshot {
  readonly imported: number;
  readonly lastUid?: number | undefined;
  readonly uidValidity?: string | undefined;
}

/**
 * MailChatEngine event listener.
 */
export type MailChatEventListener = (event: MailChatEvent) => void;

export const participantSchema = z.object({
  name: z.string().min(1).optional(),
  email: z.string().email(),
});

export const sendMessageInputSchema = z.object({
  chatId: z.string().min(1),
  from: participantSchema,
  to: z.array(participantSchema).min(1),
  cc: z.array(participantSchema).optional(),
  bcc: z.array(participantSchema).optional(),
  subject: z.string().min(1),
  text: z.string().min(1),
  html: z.string().optional(),
  attachments: z.array(z.unknown()).optional(),
});

/**
 * Error raised by public APIs when input validation fails.
 */
export class MailChatValidationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "MailChatValidationError";
  }
}
