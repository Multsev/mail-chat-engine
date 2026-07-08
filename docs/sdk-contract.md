# SDK Contract

This contract is the source for future Swift and Kotlin SDKs. JS/TS clients can use either the
in-process SDK from `packages/client` or the HTTP SDK over the same contract.

## Transports

- Commands and reads use HTTP/JSON.
- Real-time events use Server-Sent Events at `GET /events`.
- The machine-readable schema is available at `GET /openapi.json` and as `mailChatOpenApiSchema`.
- Desktop apps can start a loopback service with `startLocalMailChatService()` and connect to the
  returned URL.

## Stable API

- `POST /sync`
- `GET /chats`
- `GET /chats/{chatId}/topics`
- `GET /topics/{topicId}/messages`
- `POST /messages`
- `POST /messages/reply`
- `POST /messages/forward`
- `POST /messages/{messageId}/read`
- `GET /attachments/{attachmentId}`
- `GET /events`

Extended endpoints may exist, such as `POST /messages/reply-all` and `POST /search`, but native
SDKs should keep the stable API above as their first compatibility target.

## Errors

All non-2xx JSON responses use one shape:

```json
{
  "error": {
    "code": "not_found",
    "message": "Route not found",
    "details": {}
  }
}
```

SDKs should expose `code`, `message`, HTTP status, and optional `details`.

## Events

SSE event names match the domain event `type` field:

- `message.created`
- `message.updated`
- `topic.updated`
- `chat.updated`
- `delivery.updated`
- `sync.started`
- `sync.completed`
- `sync.failed`

Each SSE message contains a JSON `MailChatEvent` payload in `data`.

## Serialization

- IDs are opaque strings.
- Dates are ISO-8601 strings in JSON.
- Attachment content is represented as JSON after current server serialization. Native SDKs should
  treat attachment payload shape as transport-owned until a binary download endpoint is added.
- Unknown fields must be ignored by SDK decoders.
- Missing optional fields must be decoded as `nil` or `null`.

## Swift/Kotlin Mapping

- Swift async functions should map directly to HTTP calls, for example
  `func listChats() async throws -> [Chat]`.
- Kotlin suspend functions should map directly to HTTP calls, for example
  `suspend fun listChats(): List<Chat>`.
- Events should be exposed as `AsyncSequence<MailChatEvent>` in Swift and `Flow<MailChatEvent>` in
  Kotlin.
- API errors should become typed SDK exceptions while preserving the raw `code` and status.
