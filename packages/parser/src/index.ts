import { type AddressObject, type Attachment as MailAttachment, simpleParser } from "mailparser";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import type {
  EmailComposer,
  EmailParser,
  OutboundEmail,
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

/**
 * RFC822 composer powered by Nodemailer's MIME builder.
 */
export class NodemailerEmailComposer implements EmailComposer {
  public async compose(message: OutboundEmail): Promise<Buffer> {
    return new MailComposer({
      from: formatParticipant(message.from),
      to: message.to.map(formatParticipant),
      cc: message.cc.map(formatParticipant),
      bcc: message.bcc.map(formatParticipant),
      subject: message.subject,
      text: message.text,
      html: message.html,
      messageId: message.headers.messageId,
      inReplyTo: message.headers.inReplyTo,
      references: [...message.headers.references],
      attachments: message.attachments.map((attachment) => ({
        filename: attachment.filename,
        contentType: attachment.contentType,
        content: attachment.content,
        cid: attachment.contentId,
      })),
    })
      .compile()
      .build();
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

function formatParticipant(participant: Participant): string {
  return participant.name ? `${participant.name} <${participant.email}>` : participant.email;
}
