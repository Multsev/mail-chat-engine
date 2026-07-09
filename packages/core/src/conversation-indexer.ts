import { createHash } from "node:crypto";
import type {
  Chat,
  ConversationProjection,
  EntityId,
  Message,
  ParsedEmail,
  RawEmail,
  StoredAttachment,
  Topic,
} from "../../types/src/index.js";
import { createMessagePresentation, normalizeDisplaySubject } from "./message-presentation.js";

/**
 * Existing topic that a message must join instead of deriving new topic and chat IDs.
 */
export interface TopicAssignment {
  readonly topicId: EntityId;
  readonly chatId: EntityId;
}

/**
 * Builds chat-facing projections from parsed email while preserving raw email as source data.
 */
export class ConversationIndexer {
  public project(
    rawEmail: RawEmail,
    parsed: ParsedEmail,
    localAddresses: readonly string[],
    existingTopic?: TopicAssignment,
  ): ConversationProjection {
    const local = new Set(localAddresses.map((address) => address.toLowerCase()));
    const direction = local.has(parsed.from.email.toLowerCase()) ? "outgoing" : "incoming";
    const peer = direction === "incoming" ? parsed.from : (parsed.to[0] ?? parsed.from);
    const topicRoot = topicRootFor(parsed);
    const groupParticipants = conversationParticipants(parsed, local);
    const isGroup = groupParticipants.length > 1;
    const chatId =
      existingTopic?.chatId ??
      (isGroup
        ? stableId(["chat", "group", topicRoot])
        : stableId(["chat", peer.email.toLowerCase()]));
    const topicId = existingTopic?.topicId ?? stableId(["topic", chatId, topicRoot]);
    const messageId = stableId(["message", rawEmail.id, parsed.messageId]);
    const display = createMessagePresentation(parsed);
    const topicSubject = normalizeDisplaySubject(parsed.subject);

    const attachments: readonly StoredAttachment[] = parsed.attachments.map(
      (attachment, index) => ({
        id: attachmentIdFor({
          messageId,
          filename: attachment.filename,
          contentId: attachment.contentId,
          index,
          content: attachment.content,
        }),
        messageId,
        filename: attachment.filename,
        contentType: attachment.contentType,
        size: attachment.content.byteLength,
        contentId: attachment.contentId,
        content: attachment.content,
      }),
    );

    const message: Message = {
      id: messageId,
      topicId,
      rawEmailId: rawEmail.id,
      direction,
      from: parsed.from,
      to: parsed.to,
      cc: parsed.cc,
      subject: parsed.subject,
      body: parsed.body,
      display,
      attachments,
      sentAt: parsed.date,
      read: direction === "outgoing" || hasSeenFlag(rawEmail.flags ?? []),
      delivery:
        direction === "outgoing"
          ? { status: "sent", deliveredAt: parsed.date }
          : detectBounce(parsed),
      headers: {
        messageId: parsed.messageId,
        inReplyTo: parsed.inReplyTo,
        references: parsed.references,
        threadIndex: parsed.threadIndex,
        threadTopic: parsed.threadTopic,
      },
    };

    const chat: Chat = {
      id: chatId,
      title: isGroup
        ? groupParticipants.map(participantTitle).join(", ")
        : (peer.name ?? peer.email),
      kind: peer.email.split("@")[1] ? "person" : "organization",
      participants: isGroup ? groupParticipants : [peer],
      lastMessageAt: parsed.date,
      unreadCount: message.read ? 0 : 1,
    };

    const topic: Topic = {
      id: topicId,
      chatId,
      subject: topicSubject,
      messageCount: 1,
      lastMessageAt: parsed.date,
      unreadCount: message.read ? 0 : 1,
    };

    return { chat, topic, message, attachments };
  }
}

function hasSeenFlag(flags: readonly string[]): boolean {
  return flags.some((flag) => flag.toLowerCase() === "\\seen");
}

function topicRootFor(parsed: ParsedEmail): string {
  return (
    parsed.references[0] ??
    parsed.inReplyTo ??
    normalizeThreadIndexRoot(parsed.threadIndex) ??
    normalizeTopicText(parsed.threadTopic) ??
    normalizeTopicText(parsed.subject) ??
    parsed.messageId
  );
}

function normalizeThreadIndexRoot(threadIndex: string | undefined): string | undefined {
  if (!threadIndex) {
    return undefined;
  }

  const normalized = threadIndex.replace(/\s+/g, "");
  if (!normalized) {
    return undefined;
  }

  try {
    const bytes = Buffer.from(normalized, "base64");
    if (bytes.length >= 22) {
      return `thread-index:${bytes.subarray(0, 22).toString("base64")}`;
    }
  } catch {
    return undefined;
  }

  return `thread-index:${normalized}`;
}

function normalizeTopicText(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }

  let normalized = value.normalize("NFKC").trim().toLowerCase();
  normalized = normalized.replace(/\s+/g, " ");

  let previous = "";
  while (previous !== normalized) {
    previous = normalized;
    normalized = normalized
      .replace(/^\s*(?:\[[^\]]+\]\s*)+/, "")
      .replace(
        /^\s*(?:(?:re|fw|fwd|aw|wg|sv|答复|回复|转发|ответ|отв|пересылка|пер|fwd?)\s*[:：]\s*)+/iu,
        "",
      )
      .trim();
  }

  return normalized ? `subject:${normalized}` : undefined;
}

function conversationParticipants(
  parsed: ParsedEmail,
  localAddresses: ReadonlySet<string>,
): readonly ParsedEmail["from"][] {
  const participants = [parsed.from, ...parsed.to, ...parsed.cc];
  const seen = new Set<string>();
  const result: ParsedEmail["from"][] = [];

  for (const participant of participants) {
    const email = participant.email.toLowerCase();
    if (localAddresses.has(email) || seen.has(email)) {
      continue;
    }
    seen.add(email);
    result.push({ ...participant, email });
  }

  return result.sort((left, right) => left.email.localeCompare(right.email));
}

function participantTitle(participant: ParsedEmail["from"]): string {
  return participant.name ?? participant.email;
}

function detectBounce(parsed: ParsedEmail): Message["delivery"] {
  const sender = parsed.from.email.toLowerCase();
  if (parsed.deliveryStatus) {
    return {
      status: "bounced",
      bouncedAt: parsed.date,
      reason:
        parsed.deliveryStatus.diagnosticCode ?? parsed.deliveryStatus.status ?? parsed.subject,
      dsn: parsed.deliveryStatus,
    };
  }

  if (
    sender.includes("mailer-daemon") ||
    sender.startsWith("postmaster@") ||
    parsed.subject.toLowerCase().includes("delivery status notification")
  ) {
    return {
      status: "bounced",
      bouncedAt: parsed.date,
      reason: parsed.subject,
    };
  }

  return { status: "received" };
}

/**
 * Creates stable internal IDs from deterministic parts.
 */
export function stableId(parts: readonly string[]): EntityId {
  return createHash("sha256").update(parts.join("\u001f")).digest("hex").slice(0, 32);
}

function attachmentIdFor(input: {
  readonly messageId: EntityId;
  readonly filename: string;
  readonly contentId?: string | undefined;
  readonly index: number;
  readonly content: Buffer;
}): EntityId {
  const contentHash = createHash("sha256").update(input.content).digest("hex");
  return stableId([
    "attachment",
    input.messageId,
    input.filename,
    input.contentId ?? "",
    String(input.index),
    contentHash,
  ]);
}
