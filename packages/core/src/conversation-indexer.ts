import { createHash, randomUUID } from "node:crypto";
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

/**
 * Builds chat-facing projections from parsed email while preserving raw email as source data.
 */
export class ConversationIndexer {
  public project(
    rawEmail: RawEmail,
    parsed: ParsedEmail,
    localAddresses: readonly string[],
  ): ConversationProjection {
    const local = new Set(localAddresses.map((address) => address.toLowerCase()));
    const direction = local.has(parsed.from.email) ? "outgoing" : "incoming";
    const peer = direction === "incoming" ? parsed.from : (parsed.to[0] ?? parsed.from);
    const chatId = stableId(["chat", peer.email]);
    const topicRoot = parsed.references[0] ?? parsed.inReplyTo ?? parsed.messageId;
    const topicId = stableId(["topic", chatId, topicRoot]);
    const messageId = stableId(["message", rawEmail.id, parsed.messageId]);

    const attachments: readonly StoredAttachment[] = parsed.attachments.map((attachment) => ({
      id: randomUUID(),
      messageId,
      filename: attachment.filename,
      contentType: attachment.contentType,
      size: attachment.content.byteLength,
      contentId: attachment.contentId,
      content: attachment.content,
    }));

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
      attachments,
      sentAt: parsed.date,
      read: direction === "outgoing",
      delivery:
        direction === "outgoing"
          ? { status: "sent", deliveredAt: parsed.date }
          : detectBounce(parsed),
      headers: {
        messageId: parsed.messageId,
        inReplyTo: parsed.inReplyTo,
        references: parsed.references,
      },
    };

    const chat: Chat = {
      id: chatId,
      title: peer.name ?? peer.email,
      kind: peer.email.split("@")[1] ? "person" : "organization",
      participants: [peer],
      lastMessageAt: parsed.date,
      unreadCount: direction === "incoming" ? 1 : 0,
    };

    const topic: Topic = {
      id: topicId,
      chatId,
      subject: parsed.subject,
      messageCount: 1,
      lastMessageAt: parsed.date,
      unreadCount: direction === "incoming" ? 1 : 0,
    };

    return { chat, topic, message, attachments };
  }
}

function detectBounce(parsed: ParsedEmail): Message["delivery"] {
  const sender = parsed.from.email.toLowerCase();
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
