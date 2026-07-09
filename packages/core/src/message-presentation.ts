import type {
  MessageHiddenParts,
  MessagePresentation,
  ParsedEmail,
  Participant,
} from "../../types/src/index.js";

const FORWARDED_MARKER =
  /^\s*-{2,}\s*(?:forwarded message|перенаправленное сообщение|пересланное сообщение)\s*-{2,}\s*$/iu;
const FORWARD_SUBJECT_PREFIX = /^\s*(?:(?:fw|fwd|пер|пересылка)\s*[:：]\s*)+/iu;
const REPLY_SUBJECT_PREFIX = /^\s*(?:(?:re|aw|ответ|отв)\s*[:：]\s*)+/iu;
const SUBJECT_PREFIX =
  /^\s*(?:(?:re|fw|fwd|aw|wg|sv|答复|回复|转发|ответ|отв|пересылка|пер)\s*[:：]\s*)+/iu;
const HEADER_SEPARATOR = /^\s*-{2,}\s*$/;
const QUOTE_MARKER =
  /^\s*(?:on .+ wrote:|.+\s(?:писал|писала|написал|написала)\(?.*\)?:|_{5,}|-{5,}\s*original message\s*-{5,}|_{10,})\s*$/iu;
const SIGNATURE_MARKER =
  /^\s*(?:--\s*$|с уважением,?\s*$|с наилучшими пожеланиями,?\s*$|best regards,?\s*$|kind regards,?\s*$|regards,?\s*$)/iu;
const DEVICE_FOOTER_MARKER = /^\s*отправлено из .+$/iu;

const FORWARDED_HEADER_KEYS: Record<string, keyof ForwardedHeaders> = {
  subject: "subject",
  тема: "subject",
  date: "date",
  дата: "date",
  sent: "date",
  отправлено: "date",
  from: "from",
  от: "from",
  to: "to",
  кому: "to",
  cc: "cc",
  копия: "cc",
};

interface ForwardedHeaders {
  readonly subject?: string | undefined;
  readonly date?: string | undefined;
  readonly from?: string | undefined;
  readonly to?: string | undefined;
  readonly cc?: string | undefined;
}

/**
 * Builds a chat-facing, reversible view of an email message body.
 */
export function createMessagePresentation(parsed: ParsedEmail): MessagePresentation {
  const subject = normalizeDisplaySubject(parsed.subject);
  const body = normalizeNewlines(parsed.body.text);
  const forwarded = extractForwardedMessage(body);
  const withoutForwarding = forwarded?.remainingText ?? body;
  const withoutQuote = splitQuotedText(withoutForwarding);
  const withoutSignature = splitSignature(withoutQuote.visibleText);
  const text = normalizeVisibleText(withoutSignature.visibleText);
  const hiddenParts: MessageHiddenParts = removeEmptyFields({
    forwardingHeaders: forwarded?.hiddenHeaders,
    quotedText: withoutQuote.quotedText,
    signature: withoutSignature.signature,
  });

  return {
    subject,
    text: text || subject,
    kind: forwarded ? "forward" : isReply(parsed) ? "reply" : "normal",
    forwarded: forwarded
      ? removeEmptyFields({
          from: parseParticipant(forwarded.headers.from),
          sentAt: parseDate(forwarded.headers.date),
          subject: forwarded.headers.subject
            ? normalizeDisplaySubject(forwarded.headers.subject)
            : undefined,
        })
      : undefined,
    hiddenParts: Object.keys(hiddenParts).length ? hiddenParts : undefined,
  };
}

export function normalizeDisplaySubject(subject: string): string {
  let normalized = subject.normalize("NFKC").trim().replace(/\s+/g, " ");

  let previous = "";
  while (previous !== normalized) {
    previous = normalized;
    normalized = normalized.replace(/^\s*(?:\[[^\]]+\]\s*)+/, "");
    normalized = normalized.replace(SUBJECT_PREFIX, "").trim();
  }

  return normalized || subject.trim();
}

function extractForwardedMessage(text: string):
  | {
      readonly headers: ForwardedHeaders;
      readonly hiddenHeaders: string;
      readonly remainingText: string;
    }
  | undefined {
  const lines = text.split("\n");
  const markerIndex = lines.findIndex((line) => FORWARDED_MARKER.test(line));
  const blockStart = markerIndex >= 0 ? markerIndex : findForwardedHeaderBlock(lines);
  if (blockStart < 0) {
    return undefined;
  }

  const hasMarker = markerIndex >= 0;
  const prefix = hasMarker ? "" : cleanForwardPrefix(lines.slice(0, blockStart).join("\n"));
  const headerLines: string[] = hasMarker ? [lines[blockStart] ?? ""] : [];
  const headers: Record<string, string> = {};
  let cursor = hasMarker ? blockStart + 1 : blockStart;

  for (; cursor < lines.length; cursor += 1) {
    const line = lines[cursor] ?? "";
    if (!line.trim()) {
      headerLines.push(line);
      cursor += 1;
      break;
    }
    if (HEADER_SEPARATOR.test(line)) {
      headerLines.push(line);
      cursor += 1;
      break;
    }

    const match = /^([^:：]{1,32})[:：]\s*(.*)$/.exec(line);
    if (!match) {
      break;
    }

    const key = FORWARDED_HEADER_KEYS[match[1]?.trim().toLowerCase() ?? ""];
    if (!key) {
      break;
    }
    headers[key] = match[2]?.trim() ?? "";
    headerLines.push(line);
  }

  if (Object.keys(headers).length === 0) {
    return undefined;
  }

  return {
    headers,
    hiddenHeaders: normalizeVisibleText(headerLines.join("\n")),
    remainingText: [prefix, lines.slice(cursor).join("\n")].filter(Boolean).join("\n\n"),
  };
}

function findForwardedHeaderBlock(lines: readonly string[]): number {
  for (let index = 0; index < lines.length; index += 1) {
    const keys = new Set<keyof ForwardedHeaders>();
    let firstHeaderIndex = -1;
    let scanned = 0;

    for (let cursor = index; cursor < lines.length && scanned < 10; cursor += 1) {
      const line = lines[cursor] ?? "";
      if (!line.trim()) {
        if (keys.size > 0) {
          break;
        }
        continue;
      }

      const match = /^([^:：]{1,32})[:：]\s*(.*)$/.exec(line);
      const key = match ? FORWARDED_HEADER_KEYS[match[1]?.trim().toLowerCase() ?? ""] : undefined;
      if (!key) {
        break;
      }

      if (firstHeaderIndex < 0) {
        firstHeaderIndex = cursor;
      }
      keys.add(key);
      scanned += 1;
    }

    if (firstHeaderIndex >= 0 && keys.has("from") && keys.has("to") && keys.has("subject")) {
      return firstHeaderIndex;
    }
  }

  return -1;
}

function cleanForwardPrefix(text: string): string {
  return normalizeVisibleText(
    text
      .split("\n")
      .filter((line) => line.trim() && !DEVICE_FOOTER_MARKER.test(line))
      .join("\n"),
  );
}

function splitQuotedText(text: string): {
  readonly visibleText: string;
  readonly quotedText?: string | undefined;
} {
  const lines = text.split("\n");
  const quoteIndex = lines.findIndex(
    (line) => QUOTE_MARKER.test(line) || line.trim().startsWith(">"),
  );
  if (quoteIndex < 0) {
    return { visibleText: text };
  }

  return {
    visibleText: lines.slice(0, quoteIndex).join("\n"),
    quotedText: normalizeVisibleText(lines.slice(quoteIndex).join("\n")),
  };
}

function splitSignature(text: string): {
  readonly visibleText: string;
  readonly signature?: string | undefined;
} {
  const lines = text.split("\n");
  const signatureIndex = lines.findIndex((line) => SIGNATURE_MARKER.test(line));
  if (signatureIndex < 0) {
    return { visibleText: text };
  }

  return {
    visibleText: lines.slice(0, signatureIndex).join("\n"),
    signature: normalizeVisibleText(lines.slice(signatureIndex).join("\n")),
  };
}

function normalizeVisibleText(text: string): string {
  return text
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function normalizeNewlines(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[\u00a0\u202f]/g, " ");
}

function isReply(parsed: ParsedEmail): boolean {
  return (
    Boolean(parsed.inReplyTo || parsed.references.length) ||
    REPLY_SUBJECT_PREFIX.test(parsed.subject)
  );
}

function parseParticipant(value: string | undefined): Participant | undefined {
  if (!value) {
    return undefined;
  }

  const cleaned = value.replace(/<mailto:[^>]+>/giu, "").trim();
  const angleMatch = /^(.*)<([^>]+)>$/.exec(cleaned);
  if (angleMatch) {
    const name = angleMatch[1]?.trim().replace(/^["']|["']$/g, "");
    const email = extractEmail(angleMatch[2]?.trim() ?? "");
    return email ? { name: name || undefined, email } : undefined;
  }

  const email = extractEmail(cleaned);
  return email ? { email } : { name: cleaned, email: cleaned };
}

function extractEmail(value: string): string | undefined {
  return /[^\s<>"']+@[^\s<>"']+/.exec(value)?.[0];
}

function parseDate(value: string | undefined): Date | undefined {
  if (!value) {
    return undefined;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

function removeEmptyFields<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined && entry !== ""),
  ) as T;
}
