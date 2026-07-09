import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import type {
  Attachment,
  Chat,
  ConversationProjection,
  ConversationRepository,
  EntityId,
  MailboxMessageStateBatch,
  MailboxStateChangeResult,
  Message,
  MessagePresentation,
  Participant,
  RawEmail,
  RawEmailRepository,
  StoredAttachment,
  SyncState,
  SyncStateRepository,
  Topic,
} from "../../types/src/index.js";

/**
 * SQLite-backed repositories for raw RFC822 email and derived chat projections.
 */
export class SqliteMailChatStore
  implements RawEmailRepository, ConversationRepository, SyncStateRepository
{
  private readonly database: Database.Database;
  private readonly attachmentBlobDirectory: string | undefined;
  private readonly attachmentInlineLimitBytes: number;

  public constructor(filename: string, options: SqliteMailChatStoreOptions = {}) {
    this.database = new Database(filename);
    this.attachmentBlobDirectory = options.attachmentBlobDirectory;
    this.attachmentInlineLimitBytes =
      options.attachmentInlineLimitBytes ?? Number.POSITIVE_INFINITY;
    if (this.attachmentBlobDirectory && !existsSync(this.attachmentBlobDirectory)) {
      mkdirSync(this.attachmentBlobDirectory, { recursive: true });
    }
    this.database.pragma("journal_mode = WAL");
    this.database.pragma("foreign_keys = ON");
    this.migrate();
  }

  public async save(rawEmail: RawEmail): Promise<void> {
    this.database
      .prepare(
        `insert or replace into raw_emails
        (id, account_id, mailbox, uid, rfc822, received_at, flags, deleted)
        values (@id, @accountId, @mailbox, @uid, @rfc822, @receivedAt, @flags, @deleted)`,
      )
      .run({
        ...rawEmail,
        accountId: rawEmail.accountId,
        receivedAt: rawEmail.receivedAt.toISOString(),
        flags: JSON.stringify(rawEmail.flags ?? []),
        deleted: rawEmail.deleted ? 1 : 0,
      });
  }

  public async get(id: EntityId): Promise<RawEmail | undefined> {
    const row = this.database.prepare("select * from raw_emails where id = ?").get(id) as
      | RawEmailRow
      | undefined;
    return row ? toRawEmail(row) : undefined;
  }

  public async list(accountId: EntityId): Promise<readonly RawEmail[]> {
    const rows = this.database
      .prepare("select * from raw_emails where account_id = ? order by received_at asc")
      .all(accountId) as RawEmailRow[];
    return rows.map(toRawEmail);
  }

  public async getSyncState(accountId: EntityId, mailbox: string): Promise<SyncState | undefined> {
    const row = this.database
      .prepare("select * from sync_states where account_id = ? and mailbox = ?")
      .get(accountId, mailbox) as SyncStateRow | undefined;
    return row ? toSyncState(row) : undefined;
  }

  public async saveSyncState(state: SyncState): Promise<void> {
    this.database
      .prepare(
        `insert or replace into sync_states
        (account_id, mailbox, uid_validity, last_uid, updated_at)
        values (@accountId, @mailbox, @uidValidity, @lastUid, @updatedAt)`,
      )
      .run({
        accountId: state.accountId,
        mailbox: state.mailbox,
        uidValidity: state.uidValidity ?? null,
        lastUid: state.lastUid,
        updatedAt: state.updatedAt.toISOString(),
      });
  }

  public async applyMailboxState(
    state: MailboxMessageStateBatch,
  ): Promise<MailboxStateChangeResult> {
    const reconcile = this.database.transaction(() => {
      const changedMessageIds = new Set<EntityId>();
      const changedTopicIds = new Set<EntityId>();
      const changedChatIds = new Set<EntityId>();
      const remoteByUid = new Map(state.messages.map((message) => [message.uid, message]));
      const rows = this.database
        .prepare(
          `select raw_emails.id, raw_emails.uid, raw_emails.flags, raw_emails.deleted,
          messages.id as message_id, messages.topic_id, messages.chat_id, messages.read,
          messages.direction
          from raw_emails
          left join messages on messages.raw_email_id = raw_emails.id
          where raw_emails.account_id = ? and raw_emails.mailbox = ?`,
        )
        .all(state.accountId, state.mailbox) as MailboxStateProjectionRow[];

      for (const row of rows) {
        const remote = remoteByUid.get(row.uid);
        const flags: readonly string[] = remote?.flags ?? (JSON.parse(row.flags) as string[]);
        const deleted = remote ? Boolean(remote.deleted) : true;
        const read =
          row.direction === "outgoing" || flags.some((flag) => flag.toLowerCase() === "\\seen")
            ? 1
            : 0;
        const flagsChanged = JSON.stringify(flags) !== row.flags;
        const deletedChanged = (deleted ? 1 : 0) !== row.deleted;
        const readChanged = row.message_id ? read !== row.read : false;

        if (!flagsChanged && !deletedChanged && !readChanged) {
          continue;
        }

        this.database
          .prepare("update raw_emails set flags = ?, deleted = ? where id = ?")
          .run(JSON.stringify(flags), deleted ? 1 : 0, row.id);

        if (row.message_id) {
          this.database
            .prepare("update messages set read = ? where id = ?")
            .run(read, row.message_id);
          changedMessageIds.add(row.message_id);
          changedTopicIds.add(row.topic_id);
          changedChatIds.add(row.chat_id);
        }
      }

      for (const topicId of changedTopicIds) {
        this.recalculateTopic(topicId);
      }
      for (const chatId of changedChatIds) {
        this.recalculateChat(chatId);
      }

      return {
        changedMessageIds: [...changedMessageIds],
        changedTopicIds: [...changedTopicIds],
        changedChatIds: [...changedChatIds],
      };
    });

    return reconcile();
  }

  public async findTopicByMessageHeaderIds(
    headerMessageIds: readonly string[],
  ): Promise<Topic | undefined> {
    if (headerMessageIds.length === 0) {
      return undefined;
    }

    const placeholders = headerMessageIds.map(() => "?").join(", ");
    const row = this.database
      .prepare(
        `select topics.* from topics
        join topic_message_refs on topic_message_refs.topic_id = topics.id
        where topic_message_refs.header_message_id in (${placeholders})
        order by topics.last_message_at desc
        limit 1`,
      )
      .get(...headerMessageIds) as TopicRow | undefined;
    return row ? toTopic(row) : undefined;
  }

  public async upsertProjection(projection: ConversationProjection): Promise<void> {
    const write = this.database.transaction(() => {
      this.upsertChat(projection.chat);
      this.upsertTopic(projection.topic);
      this.upsertMessage(projection.message);
      this.registerTopicMessageRefs(projection.topic.id, projection.message);
      this.database
        .prepare("delete from attachments where message_id = ?")
        .run(projection.message.id);

      for (const attachment of projection.attachments) {
        const storedContent = this.storeAttachmentContent(attachment);
        this.database
          .prepare(
            `insert or replace into attachments
            (id, message_id, filename, content_type, size, content_id, content, storage_path)
            values (@id, @messageId, @filename, @contentType, @size, @contentId, @content, @storagePath)`,
          )
          .run({
            ...attachment,
            messageId: attachment.messageId,
            contentType: attachment.contentType,
            contentId: attachment.contentId ?? null,
            content: storedContent.content,
            storagePath: storedContent.storagePath,
          });
      }

      this.recalculateTopic(projection.topic.id);
      this.recalculateChat(projection.chat.id);
    });

    write();
  }

  public async listChats(): Promise<readonly Chat[]> {
    const rows = this.database
      .prepare("select * from chats order by last_message_at desc")
      .all() as ChatRow[];
    return rows.map(toChat);
  }

  public async getChat(chatId: EntityId): Promise<Chat | undefined> {
    const row = this.database.prepare("select * from chats where id = ?").get(chatId) as
      | ChatRow
      | undefined;
    return row ? toChat(row) : undefined;
  }

  public async listTopics(chatId: EntityId): Promise<readonly Topic[]> {
    const rows = this.database
      .prepare("select * from topics where chat_id = ? order by last_message_at desc")
      .all(chatId) as TopicRow[];
    return rows.map(toTopic);
  }

  public async getTopic(topicId: EntityId): Promise<Topic | undefined> {
    const row = this.database.prepare("select * from topics where id = ?").get(topicId) as
      | TopicRow
      | undefined;
    return row ? toTopic(row) : undefined;
  }

  public async listMessages(topicId: EntityId): Promise<readonly Message[]> {
    const rows = this.database
      .prepare(
        `select messages.* from messages
        join raw_emails on raw_emails.id = messages.raw_email_id
        where messages.topic_id = ? and raw_emails.deleted = 0
        order by messages.sent_at asc`,
      )
      .all(topicId) as MessageRow[];
    return rows.map((row) => toMessage(row, this.listAttachmentMetadata(row.id)));
  }

  public async getAttachment(attachmentId: EntityId): Promise<StoredAttachment | undefined> {
    const row = this.database.prepare("select * from attachments where id = ?").get(attachmentId) as
      | AttachmentRow
      | undefined;
    return row ? toStoredAttachment(row) : undefined;
  }

  public async markRead(messageId: EntityId): Promise<void> {
    const update = this.database.transaction(() => {
      const message = this.database.prepare("select * from messages where id = ?").get(messageId) as
        | MessageRow
        | undefined;

      if (!message || message.read === 1) {
        return;
      }

      this.database.prepare("update messages set read = 1 where id = ?").run(messageId);
      this.database
        .prepare("update topics set unread_count = max(unread_count - 1, 0) where id = ?")
        .run(message.topic_id);
      this.database
        .prepare("update chats set unread_count = max(unread_count - 1, 0) where id = ?")
        .run(message.chat_id);
    });

    update();
  }

  public close(): void {
    this.database.close();
  }

  private migrate(): void {
    this.database.exec(`
      create table if not exists raw_emails (
        id text primary key,
        account_id text not null,
        mailbox text not null,
        uid integer not null,
        rfc822 blob not null,
        received_at text not null,
        flags text not null default '[]',
        deleted integer not null default 0,
        unique(account_id, mailbox, uid)
      );

      create table if not exists sync_states (
        account_id text not null,
        mailbox text not null,
        uid_validity text,
        last_uid integer not null,
        updated_at text not null,
        primary key (account_id, mailbox)
      );

      create table if not exists chats (
        id text primary key,
        title text not null,
        kind text not null,
        participants text not null,
        last_message_at text not null,
        unread_count integer not null
      );

      create table if not exists topics (
        id text primary key,
        chat_id text not null references chats(id) on delete cascade,
        subject text not null,
        message_count integer not null,
        last_message_at text not null,
        unread_count integer not null
      );

      create table if not exists messages (
        id text primary key,
        topic_id text not null references topics(id) on delete cascade,
        chat_id text not null references chats(id) on delete cascade,
        raw_email_id text not null references raw_emails(id) on delete cascade,
        direction text not null,
        from_participant text not null,
        to_participants text not null,
        cc_participants text not null,
        subject text not null,
        body_text text not null,
        body_html text,
        display text,
        sent_at text not null,
        read integer not null,
        delivery text,
        header_message_id text not null,
        header_in_reply_to text,
        header_references text not null,
        header_thread_index text,
        header_thread_topic text
      );

      create table if not exists attachments (
        id text primary key,
        message_id text not null references messages(id) on delete cascade,
        filename text not null,
        content_type text not null,
        size integer not null,
        content_id text,
        content blob not null,
        storage_path text
      );

      create table if not exists topic_message_refs (
        header_message_id text not null,
        topic_id text not null references topics(id) on delete cascade,
        primary key (header_message_id, topic_id)
      );

      create index if not exists idx_topic_message_refs_topic
        on topic_message_refs(topic_id);
    `);
    this.addColumnIfMissing("raw_emails", "flags", "text not null default '[]'");
    this.addColumnIfMissing("raw_emails", "deleted", "integer not null default 0");
    this.addColumnIfMissing("messages", "display", "text");
    this.addColumnIfMissing("messages", "delivery", "text");
    this.addColumnIfMissing("messages", "header_thread_index", "text");
    this.addColumnIfMissing("messages", "header_thread_topic", "text");
    this.addColumnIfMissing("attachments", "storage_path", "text");
    this.backfillTopicMessageRefs();
  }

  /**
   * Populates the thread-header lookup table for databases created before it existed.
   */
  private backfillTopicMessageRefs(): void {
    const hasRefs = this.database
      .prepare("select 1 from topic_message_refs limit 1")
      .get() as unknown;
    if (hasRefs) {
      return;
    }

    const rows = this.database
      .prepare(
        "select topic_id, header_message_id, header_in_reply_to, header_references from messages",
      )
      .all() as Array<
      Pick<MessageRow, "topic_id" | "header_message_id" | "header_in_reply_to"> & {
        readonly header_references: string;
      }
    >;

    for (const row of rows) {
      this.registerTopicMessageRefs(row.topic_id, {
        headers: {
          messageId: row.header_message_id,
          inReplyTo: row.header_in_reply_to ?? undefined,
          references: JSON.parse(row.header_references) as string[],
        },
      });
    }
  }

  private registerTopicMessageRefs(topicId: EntityId, message: Pick<Message, "headers">): void {
    const headerIds = new Set(
      [message.headers.messageId, message.headers.inReplyTo, ...message.headers.references].filter(
        (id): id is string => Boolean(id),
      ),
    );

    const insert = this.database.prepare(
      "insert or ignore into topic_message_refs (header_message_id, topic_id) values (?, ?)",
    );
    for (const headerId of headerIds) {
      insert.run(headerId, topicId);
    }
  }

  private storeAttachmentContent(attachment: StoredAttachment): {
    readonly content: Buffer;
    readonly storagePath: string | null;
  } {
    if (
      !this.attachmentBlobDirectory ||
      attachment.content.byteLength <= this.attachmentInlineLimitBytes
    ) {
      return { content: attachment.content, storagePath: null };
    }

    const storagePath = join(this.attachmentBlobDirectory, `${attachment.id}.blob`);
    writeFileSync(storagePath, attachment.content);
    return { content: Buffer.alloc(0), storagePath };
  }

  private upsertChat(chat: Chat): void {
    const existing = this.database.prepare("select * from chats where id = ?").get(chat.id) as
      | ChatRow
      | undefined;
    const participants = existing
      ? mergeParticipants(toChat(existing).participants, chat.participants)
      : chat.participants;
    this.database
      .prepare(
        `insert into chats
        (id, title, kind, participants, last_message_at, unread_count)
        values (@id, @title, @kind, @participants, @lastMessageAt, @unreadCount)
        on conflict(id) do update set
          title = excluded.title,
          kind = excluded.kind,
          participants = excluded.participants,
          last_message_at = excluded.last_message_at,
          unread_count = excluded.unread_count`,
      )
      .run({
        id: chat.id,
        title: participants.map(participantTitle).join(", "),
        kind: chat.kind,
        participants: JSON.stringify(participants),
        lastMessageAt: chat.lastMessageAt.toISOString(),
        unreadCount: chat.unreadCount,
      });
  }

  private upsertTopic(topic: Topic): void {
    this.database
      .prepare(
        `insert into topics
        (id, chat_id, subject, message_count, last_message_at, unread_count)
        values (@id, @chatId, @subject, @messageCount, @lastMessageAt, @unreadCount)
        on conflict(id) do update set
          chat_id = excluded.chat_id,
          subject = excluded.subject,
          message_count = excluded.message_count,
          last_message_at = excluded.last_message_at,
          unread_count = excluded.unread_count`,
      )
      .run({
        id: topic.id,
        chatId: topic.chatId,
        subject: topic.subject,
        messageCount: topic.messageCount,
        lastMessageAt: topic.lastMessageAt.toISOString(),
        unreadCount: topic.unreadCount,
      });
  }

  private upsertMessage(message: Message): void {
    const topic = this.database
      .prepare("select chat_id from topics where id = ?")
      .get(message.topicId) as Pick<TopicRow, "chat_id"> | undefined;

    if (!topic) {
      throw new Error(`Cannot store message ${message.id}: topic ${message.topicId} is missing`);
    }

    // Source flags only describe incoming mail; outgoing messages have no remote \Seen flag
    // and must stay read so sending never inflates unread counters.
    const rawEmail =
      message.direction === "incoming"
        ? (this.database
            .prepare("select flags from raw_emails where id = ?")
            .get(message.rawEmailId) as Pick<RawEmailRow, "flags"> | undefined)
        : undefined;
    const readFromFlags = rawEmail
      ? (JSON.parse(rawEmail.flags) as string[]).some((flag) => flag.toLowerCase() === "\\seen")
      : message.read;

    this.database
      .prepare(
        `insert or replace into messages
        (id, topic_id, chat_id, raw_email_id, direction, from_participant, to_participants,
        cc_participants, subject, body_text, body_html, display, sent_at, read, delivery,
        header_message_id, header_in_reply_to, header_references, header_thread_index,
        header_thread_topic)
        values (@id, @topicId, @chatId, @rawEmailId, @direction, @fromParticipant, @toParticipants,
        @ccParticipants, @subject, @bodyText, @bodyHtml, @display, @sentAt, @read, @delivery,
        @headerMessageId, @headerInReplyTo, @headerReferences, @headerThreadIndex,
        @headerThreadTopic)`,
      )
      .run({
        id: message.id,
        topicId: message.topicId,
        chatId: topic.chat_id,
        rawEmailId: message.rawEmailId,
        direction: message.direction,
        fromParticipant: JSON.stringify(message.from),
        toParticipants: JSON.stringify(message.to),
        ccParticipants: JSON.stringify(message.cc),
        subject: message.subject,
        bodyText: message.body.text,
        bodyHtml: message.body.html ?? null,
        display: message.display ? JSON.stringify(message.display) : null,
        sentAt: message.sentAt.toISOString(),
        read: readFromFlags ? 1 : 0,
        delivery: JSON.stringify(message.delivery),
        headerMessageId: message.headers.messageId,
        headerInReplyTo: message.headers.inReplyTo ?? null,
        headerReferences: JSON.stringify(message.headers.references),
        headerThreadIndex: message.headers.threadIndex ?? null,
        headerThreadTopic: message.headers.threadTopic ?? null,
      });
  }

  private recalculateTopic(topicId: EntityId): void {
    const aggregate = this.database
      .prepare(
        `select count(*) as message_count,
        coalesce(sum(case when messages.read = 0 then 1 else 0 end), 0) as unread_count,
        max(messages.sent_at) as last_message_at
        from messages
        join raw_emails on raw_emails.id = messages.raw_email_id
        where messages.topic_id = ? and raw_emails.deleted = 0`,
      )
      .get(topicId) as TopicAggregateRow;

    if (aggregate.message_count === 0) {
      this.database.prepare("delete from topics where id = ?").run(topicId);
      return;
    }

    this.database
      .prepare(
        `update topics
        set message_count = @messageCount,
        unread_count = @unreadCount,
        last_message_at = @lastMessageAt
        where id = @topicId`,
      )
      .run({
        topicId,
        messageCount: aggregate.message_count,
        unreadCount: aggregate.unread_count,
        lastMessageAt: aggregate.last_message_at,
      });
  }

  private recalculateChat(chatId: EntityId): void {
    const aggregate = this.database
      .prepare(
        `select count(*) as message_count,
        coalesce(sum(case when messages.read = 0 then 1 else 0 end), 0) as unread_count,
        max(messages.sent_at) as last_message_at
        from messages
        join raw_emails on raw_emails.id = messages.raw_email_id
        where messages.chat_id = ? and raw_emails.deleted = 0`,
      )
      .get(chatId) as TopicAggregateRow;

    if (aggregate.message_count === 0) {
      this.database.prepare("delete from chats where id = ?").run(chatId);
      return;
    }

    this.database
      .prepare(
        `update chats
        set unread_count = @unreadCount,
        last_message_at = @lastMessageAt
        where id = @chatId`,
      )
      .run({
        chatId,
        unreadCount: aggregate.unread_count,
        lastMessageAt: aggregate.last_message_at,
      });
  }

  private listAttachmentMetadata(messageId: EntityId): readonly Attachment[] {
    const rows = this.database
      .prepare("select * from attachments where message_id = ? order by filename asc")
      .all(messageId) as AttachmentRow[];
    return rows.map(toAttachment);
  }

  private addColumnIfMissing(table: string, column: string, definition: string): void {
    const rows = this.database.prepare(`pragma table_info(${table})`).all() as Array<{
      readonly name: string;
    }>;
    if (!rows.some((row) => row.name === column)) {
      this.database.prepare(`alter table ${table} add column ${column} ${definition}`).run();
    }
  }
}

export interface SqliteMailChatStoreOptions {
  readonly attachmentBlobDirectory?: string | undefined;
  readonly attachmentInlineLimitBytes?: number | undefined;
}

interface RawEmailRow {
  readonly id: string;
  readonly account_id: string;
  readonly mailbox: string;
  readonly uid: number;
  readonly rfc822: Buffer;
  readonly received_at: string;
  readonly flags: string;
  readonly deleted: 0 | 1;
}

interface MailboxStateProjectionRow {
  readonly id: string;
  readonly uid: number;
  readonly flags: string;
  readonly deleted: 0 | 1;
  readonly message_id: string | null;
  readonly topic_id: string;
  readonly chat_id: string;
  readonly read: 0 | 1;
  readonly direction: "incoming" | "outgoing" | null;
}

interface ChatRow {
  readonly id: string;
  readonly title: string;
  readonly kind: "person" | "organization";
  readonly participants: string;
  readonly last_message_at: string;
  readonly unread_count: number;
}

interface SyncStateRow {
  readonly account_id: string;
  readonly mailbox: string;
  readonly uid_validity: string | null;
  readonly last_uid: number;
  readonly updated_at: string;
}

interface TopicRow {
  readonly id: string;
  readonly chat_id: string;
  readonly subject: string;
  readonly message_count: number;
  readonly last_message_at: string;
  readonly unread_count: number;
}

interface MessageRow {
  readonly id: string;
  readonly topic_id: string;
  readonly chat_id: string;
  readonly raw_email_id: string;
  readonly direction: "incoming" | "outgoing";
  readonly from_participant: string;
  readonly to_participants: string;
  readonly cc_participants: string;
  readonly subject: string;
  readonly body_text: string;
  readonly body_html: string | null;
  readonly display: string | null;
  readonly sent_at: string;
  readonly read: 0 | 1;
  readonly delivery: string | null;
  readonly header_message_id: string;
  readonly header_in_reply_to: string | null;
  readonly header_references: string;
  readonly header_thread_index: string | null;
  readonly header_thread_topic: string | null;
}

interface AttachmentRow {
  readonly id: string;
  readonly message_id: string;
  readonly filename: string;
  readonly content_type: string;
  readonly size: number;
  readonly content_id: string | null;
  readonly content: Buffer;
  readonly storage_path: string | null;
}

interface TopicAggregateRow {
  readonly message_count: number;
  readonly unread_count: number;
  readonly last_message_at: string;
}

function mergeParticipants(
  existing: readonly Participant[],
  incoming: readonly Participant[],
): readonly Participant[] {
  const participants = new Map<string, Participant>();
  for (const participant of [...existing, ...incoming]) {
    participants.set(participant.email.toLowerCase(), {
      ...participant,
      email: participant.email.toLowerCase(),
    });
  }
  return [...participants.values()].sort((left, right) => left.email.localeCompare(right.email));
}

function participantTitle(participant: Participant): string {
  return participant.name ?? participant.email;
}

function toRawEmail(row: RawEmailRow): RawEmail {
  return {
    id: row.id,
    accountId: row.account_id,
    mailbox: row.mailbox,
    uid: row.uid,
    rfc822: row.rfc822,
    receivedAt: new Date(row.received_at),
    flags: JSON.parse(row.flags) as string[],
    deleted: row.deleted === 1,
  };
}

function toChat(row: ChatRow): Chat {
  return {
    id: row.id,
    title: row.title,
    kind: row.kind,
    participants: JSON.parse(row.participants) as Participant[],
    lastMessageAt: new Date(row.last_message_at),
    unreadCount: row.unread_count,
  };
}

function toSyncState(row: SyncStateRow): SyncState {
  return {
    accountId: row.account_id,
    mailbox: row.mailbox,
    uidValidity: row.uid_validity ?? undefined,
    lastUid: row.last_uid,
    updatedAt: new Date(row.updated_at),
  };
}

function toTopic(row: TopicRow): Topic {
  return {
    id: row.id,
    chatId: row.chat_id,
    subject: row.subject,
    messageCount: row.message_count,
    lastMessageAt: new Date(row.last_message_at),
    unreadCount: row.unread_count,
  };
}

function toMessage(row: MessageRow, attachments: readonly Attachment[]): Message {
  return {
    id: row.id,
    topicId: row.topic_id,
    rawEmailId: row.raw_email_id,
    direction: row.direction,
    from: JSON.parse(row.from_participant) as Participant,
    to: JSON.parse(row.to_participants) as Participant[],
    cc: JSON.parse(row.cc_participants) as Participant[],
    subject: row.subject,
    body: {
      text: row.body_text,
      html: row.body_html ?? undefined,
    },
    display: row.display ? toMessagePresentation(row.display) : undefined,
    attachments,
    sentAt: new Date(row.sent_at),
    read: row.read === 1,
    delivery: row.delivery
      ? JSON.parse(row.delivery)
      : row.direction === "outgoing"
        ? { status: "sent", deliveredAt: new Date(row.sent_at) }
        : { status: "received" },
    headers: {
      messageId: row.header_message_id,
      inReplyTo: row.header_in_reply_to ?? undefined,
      references: JSON.parse(row.header_references) as string[],
      threadIndex: row.header_thread_index ?? undefined,
      threadTopic: row.header_thread_topic ?? undefined,
    },
  };
}

function toMessagePresentation(value: string): MessagePresentation {
  const parsed = JSON.parse(value) as MessagePresentation & {
    readonly forwarded?: { readonly sentAt?: string | Date | undefined } | undefined;
  };
  if (!parsed.forwarded?.sentAt || parsed.forwarded.sentAt instanceof Date) {
    return parsed;
  }

  return {
    ...parsed,
    forwarded: {
      ...parsed.forwarded,
      sentAt: new Date(parsed.forwarded.sentAt),
    },
  };
}

function toAttachment(row: AttachmentRow): Attachment {
  return {
    id: row.id,
    messageId: row.message_id,
    filename: row.filename,
    contentType: row.content_type,
    size: row.size,
    contentId: row.content_id ?? undefined,
  };
}

function toStoredAttachment(row: AttachmentRow): StoredAttachment {
  return {
    ...toAttachment(row),
    content: row.storage_path ? readFileSync(row.storage_path) : row.content,
  };
}
