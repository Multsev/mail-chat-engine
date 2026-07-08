# Architecture

`mail-chat-engine` treats email as transport and raw RFC822 as the only source of truth.

The public model is:

- `Chat`: one person or organization.
- `Topic`: one email thread inside a chat.
- `Message`: one email rendered as a messenger message.
- `Attachment`: metadata and content access for message files.

Application code should depend on the `packages/client` SDK, `MailChatEngine`, and domain types. It
should not call IMAP, SMTP, MIME, folders, headers, or RFC822 directly unless it is implementing an
adapter.

The stable application API is intentionally small: `sync()`, `listChats()`, `listTopics(chatId)`,
`listMessages(topicId)`, `sendMessage()`, `reply()`, `forward()`, `markRead()`, and
`getAttachment()`.

Core emits domain events for UI refresh and background observability: `message.created`,
`message.updated`, `topic.updated`, `chat.updated`, `delivery.updated`, `sync.started`,
`sync.completed`, and `sync.failed`.

The API adapter exposes commands and reads over HTTP/JSON, real-time events over Server-Sent Events
at `/events`, and the OpenAPI document at `/openapi.json`. Error responses use one shape:
`{ "error": { "code": "...", "message": "..." } }`.

JS/TS applications can use the engine in-process, through `MailChatHttpClient`, or by starting a
loopback desktop service with `startLocalMailChatService()`. Future Swift and Kotlin SDKs should
follow `docs/sdk-contract.md`.

## Packages

- `core`: domain behavior for mail sync, chat projections, topics, messages, delivery events,
  replies, forwards, search, read state, and attachment access.
- `imap`: inbound mail adapter. It fetches raw RFC822 messages.
- `smtp`: outbound mail adapter. It sends prepared `OutboundEmail` payloads.
- `storage`: local persistence adapter for raw email, sync cursors, chat projections, and
  attachments.
- `server`: HTTP/SSE API port over the core engine, including unified JSON errors and OpenAPI.
- `client`: application SDK, HTTP client, local-service exports, and public package entrypoint.

## Flow

1. `MailSource` fetches `RawEmail` from IMAP or another source.
2. `RawEmailRepository` stores the original bytes unchanged.
3. `EmailParser` extracts MIME, addresses, bodies, attachments, and thread headers.
4. Core `ConversationIndexer` derives `Chat`, `Topic`, `Message`, and `Attachment`.
5. `ConversationRepository` persists the projection.
6. `MailChatEngine` exposes chat-facing APIs.

Outbound email is built by `MailChatEngine`, composed to RFC822 by `EmailComposer`, and sent through
`MailTransport`. After a successful send, the same RFC822 bytes are saved as raw email in the sent
mailbox and ingested back through the normal parser and indexer path. Reply, reply-all, and forward
keep normal email compatibility by setting `Message-ID`, `In-Reply-To`, `References`, text, HTML,
MIME, and attachments.
