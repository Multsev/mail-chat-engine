import type {
  Chat,
  ConversationExport,
  ConversationExportOptions,
  Message,
  Topic,
} from "../../types/src/index.js";

export interface TopicExportInput {
  readonly chat?: Chat | undefined;
  readonly topic: Topic;
  readonly messages: readonly Message[];
}

export interface ChatExportInput {
  readonly chat: Chat;
  readonly topics: readonly TopicExportInput[];
}

export function exportTopic(
  input: TopicExportInput,
  options: ConversationExportOptions,
): ConversationExport {
  return options.format === "json"
    ? jsonExport(topicJson(input, options), `topic-${safeFilename(input.topic.subject)}.json`)
    : markdownExport(
        topicMarkdown(input, options),
        `topic-${safeFilename(input.topic.subject)}.md`,
      );
}

export function exportChat(
  input: ChatExportInput,
  options: ConversationExportOptions,
): ConversationExport {
  return options.format === "json"
    ? jsonExport(chatJson(input, options), `chat-${safeFilename(input.chat.title)}.json`)
    : markdownExport(chatMarkdown(input, options), `chat-${safeFilename(input.chat.title)}.md`);
}

function topicMarkdown(input: TopicExportInput, options: ConversationExportOptions): string {
  return [
    `# ${input.topic.subject || "(no subject)"}`,
    "",
    input.chat ? `Chat: ${input.chat.title}` : undefined,
    `Topic ID: ${input.topic.id}`,
    `Messages: ${input.messages.length}`,
    "",
    ...input.messages.flatMap((message) => messageMarkdown(message, options)),
  ]
    .filter((line) => line !== undefined)
    .join("\n");
}

function chatMarkdown(input: ChatExportInput, options: ConversationExportOptions): string {
  return [
    `# ${input.chat.title}`,
    "",
    `Chat ID: ${input.chat.id}`,
    `Participants: ${input.chat.participants.map((participant) => participant.email).join(", ")}`,
    "",
    ...input.topics.flatMap((topic) => [
      `## ${topic.topic.subject || "(no subject)"}`,
      "",
      ...topic.messages.flatMap((message) => messageMarkdown(message, options)),
    ]),
  ].join("\n");
}

function messageMarkdown(message: Message, options: ConversationExportOptions): readonly string[] {
  const lines: string[] = [
    `### ${message.sentAt.toISOString()} · ${participantLabel(message.from)} · ${message.direction}`,
    "",
    `Message ID: ${message.id}`,
    `Subject: ${message.display?.subject ?? message.subject}`,
    "",
    message.display?.text ?? message.body.text,
    "",
  ];

  if (message.display?.forwarded) {
    lines.splice(2, 0, `Forwarded from: ${participantLabel(message.display.forwarded.from)}`);
  }

  if (message.attachments.length > 0) {
    lines.push("Attachments:");
    for (const attachment of message.attachments) {
      lines.push(`- ${attachment.filename} (${attachment.contentType}, ${attachment.size} bytes)`);
    }
    lines.push("");
  }

  if (options.includeHiddenParts && message.display?.hiddenParts) {
    lines.push("Hidden parts:");
    appendHiddenPart(lines, "forwardingHeaders", message.display.hiddenParts.forwardingHeaders);
    appendHiddenPart(lines, "quotedText", message.display.hiddenParts.quotedText);
    appendHiddenPart(lines, "signature", message.display.hiddenParts.signature);
    lines.push("");
  }

  if (options.includeRawBody) {
    lines.push("Raw body:", "", "```text", message.body.text, "```", "");
  }

  return lines;
}

function topicJson(input: TopicExportInput, options: ConversationExportOptions): object {
  return {
    type: "topic",
    chat: input.chat,
    topic: input.topic,
    messages: input.messages.map((message) => messageJson(message, options)),
  };
}

function chatJson(input: ChatExportInput, options: ConversationExportOptions): object {
  return {
    type: "chat",
    chat: input.chat,
    topics: input.topics.map((topic) => topicJson(topic, options)),
  };
}

function messageJson(message: Message, options: ConversationExportOptions): object {
  return {
    id: message.id,
    rawEmailId: message.rawEmailId,
    direction: message.direction,
    from: message.from,
    to: message.to,
    cc: message.cc,
    subject: message.subject,
    displaySubject: message.display?.subject ?? message.subject,
    sentAt: message.sentAt.toISOString(),
    text: message.display?.text ?? message.body.text,
    forwarded: message.display?.forwarded,
    attachments: message.attachments.map((attachment) => ({
      id: attachment.id,
      filename: attachment.filename,
      contentType: attachment.contentType,
      size: attachment.size,
    })),
    hiddenParts: options.includeHiddenParts ? message.display?.hiddenParts : undefined,
    rawBody: options.includeRawBody ? message.body : undefined,
  };
}

function appendHiddenPart(lines: string[], name: string, value: string | undefined): void {
  if (!value) {
    return;
  }
  lines.push(`- ${name}:`, "", "```text", value, "```");
}

function markdownExport(content: string, filename: string): ConversationExport {
  return { filename, content, contentType: "text/markdown; charset=utf-8" };
}

function jsonExport(value: unknown, filename: string): ConversationExport {
  return {
    filename,
    content: `${JSON.stringify(value, null, 2)}\n`,
    contentType: "application/json; charset=utf-8",
  };
}

function participantLabel(participant: Message["from"] | undefined): string {
  if (!participant) {
    return "unknown";
  }
  return participant.name ? `${participant.name} <${participant.email}>` : participant.email;
}

function safeFilename(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9а-яё]+/giu, "-")
      .replace(/^-|-$/g, "") || "export"
  );
}
