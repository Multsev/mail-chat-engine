import nodemailer, { type Transporter } from "nodemailer";
import type SMTPTransport from "nodemailer/lib/smtp-transport/index.js";
import type { MailTransport, OutboundEmail, SendResult } from "../../types/src/index.js";

/**
 * SMTP transport adapter. It only sends prepared email and does not own chat logic.
 */
export class NodemailerMailTransport implements MailTransport {
  private readonly transporter: Transporter<SMTPTransport.SentMessageInfo, SMTPTransport.Options>;

  public constructor(options: NodemailerTransportOptions) {
    this.transporter = nodemailer.createTransport(options);
  }

  public async connect(): Promise<void> {
    await this.transporter.verify();
  }

  public async disconnect(): Promise<void> {
    this.transporter.close();
  }

  public async send(message: OutboundEmail): Promise<SendResult> {
    const result = await this.transporter.sendMail({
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
    });

    return { messageId: result.messageId };
  }
}

/**
 * Subset of Nodemailer transport options accepted by the adapter.
 */
export type NodemailerTransportOptions = SMTPTransport.Options;

function formatParticipant(participant: {
  readonly name?: string | undefined;
  readonly email: string;
}): string {
  return participant.name ? `${participant.name} <${participant.email}>` : participant.email;
}
