import Database from "better-sqlite3";
import type {
  Attachment,
  Chat,
  ConversationProjection,
  ConversationRepository,
  EntityId,
  Message,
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

  public constructor(filename: string) {
    this.database = new Database(filename);
    this.database.pragma("journal_mode = WAL");
    this.database.pragma("foreign_keys = ON");
    this.migrate();
  }

  public async save(rawEmail: RawEmail): Promise<void> {
    this.database
      .prepare(
        `insert or replace into raw_emails
        (id, account_id, mailbox, uid, rfc822, received_at)
        values (@id, @accountId, @mailbox, @uid, @rfc822, @receivedAt)`,
      )
      .run({
        ...rawEmail,
        accountId: rawEmail.accountId,
        receivedAt: rawEmail.receivedAt.toISOString(),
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

  public async upsertProjection(projection: ConversationProjection): Promise<void> {
    const write = this.database.transaction(() => {
      this.upsertChat(projection.chat);
      this.upsertTopic(projection.topic);
      this.upsertMessage(projection.message);
      this.database
        .prepare("delete from attachments where message_id = ?")
        .run(projection.message.id);

      for (const attachment of projection.attachments) {
        this.database
          .prepare(
            `insert or replace into attachments
            (id, message_id, filename, content_type, size, content_id, content)
            values (@id, @messageId, @filename, @contentType, @size, @contentId, @content)`,
          )
          .run({
            ...attachment,
            messageId: attachment.messageId,
            contentType: attachment.contentType,
            contentId: attachment.contentId ?? null,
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
      .prepare("select * from messages where topic_id = ? order by sent_at asc")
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
        sent_at text not null,
        read integer not null,
        delivery text,
        header_message_id text not null,
        header_in_reply_to text,
        header_references text not null
      );

      create table if not exists attachments (
        id text primary key,
        message_id text not null references messages(id) on delete cascade,
        filename text not null,
        content_type text not null,
        size integer not null,
        content_id text,
        content blob not null
      );
    `);
    this.addColumnIfMissing("messages", "delivery", "text");
  }

  private upsertChat(chat: Chat): void {
    this.database
      .prepare(
        `insert or replace into chats
        (id, title, kind, participants, last_message_at, unread_count)
        values (@id, @title, @kind, @participants, @lastMessageAt, @unreadCount)`,
      )
      .run({
        id: chat.id,
        title: chat.title,
        kind: chat.kind,
        participants: JSON.stringify(chat.participants),
        lastMessageAt: chat.lastMessageAt.toISOString(),
        unreadCount: chat.unreadCount,
      });
  }

  private upsertTopic(topic: Topic): void {
    this.database
      .prepare(
        `insert or replace into topics
        (id, chat_id, subject, message_count, last_message_at, unread_count)
        values (@id, @chatId, @subject, @messageCount, @lastMessageAt, @unreadCount)`,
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

    const existing = this.database
      .prepare("select read from messages where id = ?")
      .get(message.id) as Pick<MessageRow, "read"> | undefined;

    this.database
      .prepare(
        `insert or replace into messages
        (id, topic_id, chat_id, raw_email_id, direction, from_participant, to_participants,
        cc_participants, subject, body_text, body_html, sent_at, read, delivery, header_message_id,
        header_in_reply_to, header_references)
        values (@id, @topicId, @chatId, @rawEmailId, @direction, @fromParticipant, @toParticipants,
        @ccParticipants, @subject, @bodyText, @bodyHtml, @sentAt, @read, @delivery, @headerMessageId,
        @headerInReplyTo, @headerReferences)`,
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
        sentAt: message.sentAt.toISOString(),
        read: existing?.read ?? (message.read ? 1 : 0),
        delivery: JSON.stringify(message.delivery),
        headerMessageId: message.headers.messageId,
        headerInReplyTo: message.headers.inReplyTo ?? null,
        headerReferences: JSON.stringify(message.headers.references),
      });
  }

  private recalculateTopic(topicId: EntityId): void {
    const aggregate = this.database
      .prepare(
        `select count(*) as message_count,
        coalesce(sum(case when read = 0 then 1 else 0 end), 0) as unread_count,
        max(sent_at) as last_message_at
        from messages where topic_id = ?`,
      )
      .get(topicId) as TopicAggregateRow;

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
        coalesce(sum(case when read = 0 then 1 else 0 end), 0) as unread_count,
        max(sent_at) as last_message_at
        from messages where chat_id = ?`,
      )
      .get(chatId) as TopicAggregateRow;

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

interface RawEmailRow {
  readonly id: string;
  readonly account_id: string;
  readonly mailbox: string;
  readonly uid: number;
  readonly rfc822: Buffer;
  readonly received_at: string;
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
  readonly sent_at: string;
  readonly read: 0 | 1;
  readonly delivery: string | null;
  readonly header_message_id: string;
  readonly header_in_reply_to: string | null;
  readonly header_references: string;
}

interface AttachmentRow {
  readonly id: string;
  readonly message_id: string;
  readonly filename: string;
  readonly content_type: string;
  readonly size: number;
  readonly content_id: string | null;
  readonly content: Buffer;
}

interface TopicAggregateRow {
  readonly message_count: number;
  readonly unread_count: number;
  readonly last_message_at: string;
}

function toRawEmail(row: RawEmailRow): RawEmail {
  return {
    id: row.id,
    accountId: row.account_id,
    mailbox: row.mailbox,
    uid: row.uid,
    rfc822: row.rfc822,
    receivedAt: new Date(row.received_at),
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
    content: row.content,
  };
}
