import { type AddressObject, type Attachment as MailAttachment, simpleParser } from "mailparser";
import type {
  EmailParser,
  ParsedAttachment,
  ParsedEmail,
  Participant,
  RawEmail,
} from "../../types/src/index.js";

/**
 * MIME parser powered by mailparser.
 */
export class MailparserEmailParser implements EmailParser {
  public async parse(rawEmail: RawEmail): Promise<ParsedEmail> {
    const parsed = await simpleParser(rawEmail.rfc822);
    const from = toParticipant(parsed.from)?.[0];

    if (!from) {
      throw new Error(`Raw email ${rawEmail.id} has no From header`);
    }

    return {
      messageId: parsed.messageId ?? `<${rawEmail.id}@mail-chat-engine.local>`,
      subject: parsed.subject ?? "(no subject)",
      from,
      to: toParticipant(parsed.to),
      cc: toParticipant(parsed.cc),
      date: parsed.date ?? rawEmail.receivedAt,
      body: {
        text: parsed.text ?? "",
        html: parsed.html || undefined,
      },
      attachments: parsed.attachments.map(toParsedAttachment),
      inReplyTo: parsed.inReplyTo ?? undefined,
      references: normalizeReferences(parsed.references),
    };
  }
}

function toParticipant(
  address: AddressObject | AddressObject[] | undefined,
): readonly Participant[] {
  if (!address) {
    return [];
  }

  const objects = Array.isArray(address) ? address : [address];
  return objects.flatMap((item) =>
    item.value.flatMap((value) =>
      value.address
        ? [
            {
              name: value.name || undefined,
              email: value.address.toLowerCase(),
            },
          ]
        : [],
    ),
  );
}

function toParsedAttachment(attachment: MailAttachment): ParsedAttachment {
  return {
    filename: attachment.filename ?? "attachment",
    contentType: attachment.contentType,
    content: attachment.content,
    contentId: attachment.cid ?? undefined,
  };
}

function normalizeReferences(references: string[] | string | undefined): readonly string[] {
  if (!references) {
    return [];
  }

  return Array.isArray(references) ? references : references.split(/\s+/).filter(Boolean);
}
