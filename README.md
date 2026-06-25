# mail-chat-engine

`mail-chat-engine` is a TypeScript library that turns email into a messenger-style domain model.
It is not a mail client and has no UI. Applications work with `Chat`, `Topic`, `Message`, and
`Attachment`; IMAP, SMTP, MIME, RFC822, folders, and headers stay behind the engine API.

Raw RFC822 email is stored unchanged and is the source of truth. Chats, topics, messages, and
attachments are derived projections that can be rebuilt from raw email.

Outbound messages follow the same rule. `sendMessage()`, `reply()`, `replyAll()`, and `forward()`
send through the configured transport, compose a normal RFC822/MIME message, store it in the sent
mailbox, and index it back into the chat projection.

## Requirements

- Node.js 22+
- pnpm 9+

## Install

```bash
pnpm install
```

## Commands

```bash
pnpm build
pnpm test
pnpm check
pnpm format
```

## Basic Usage

```ts
import {
  createSqliteEngine,
  ImapFlowMailSource,
  NodemailerMailTransport
} from "mail-chat-engine";

const engine = createSqliteEngine({
  databasePath: "mail-chat.sqlite",
  localAddresses: ["me@example.com"],
  source: new ImapFlowMailSource({
    accountId: "primary",
    connection: {
      host: "imap.example.com",
      port: 993,
      secure: true,
      auth: { user: "me@example.com", pass: "app-password" }
    }
  }),
  transport: new NodemailerMailTransport({
    host: "smtp.example.com",
    port: 465,
    secure: true,
    auth: { user: "me@example.com", pass: "app-password" }
  })
});

await engine.connect();
await engine.sync();
const chats = await engine.listChats();
await engine.disconnect();
```

## Public API

- `connect()`
- `disconnect()`
- `sync()`
- `ingest(rawEmail)`
- `listChats()`
- `getChat(chatId)`
- `listTopics(chatId)`
- `getTopic(topicId)`
- `listMessages(topicId)`
- `sendMessage(input)`
- `reply(input)`
- `replyAll(input)`
- `forward(input)`
- `search(query)`
- `downloadAttachment(attachmentId)`
- `markRead(messageId)`

## Directory Map

- `packages/types`: public domain types, interfaces, and validation errors.
- `packages/parser`: MIME/RFC822 parsing and outbound RFC822 composition.
- `packages/conversation`: deterministic chat/topic/message projection logic.
- `packages/storage`: SQLite raw email store and derived projection repository.
- `packages/imap`: IMAP source adapter using `imapflow`.
- `packages/smtp`: SMTP transport adapter using `nodemailer`.
- `packages/core`: public facade and dependency wiring.
- `tests`: behavior tests using fake transports and a temporary SQLite database.
- `docs`: architecture notes.
- `examples`: small integration examples.

## Adding Features

Put new business rules in `packages/conversation` or `packages/core`. Keep IMAP and SMTP adapters
limited to transport behavior. If a feature needs persistence, add it through repository interfaces
in `packages/types` and implement it in `packages/storage`, then cover the behavior in `tests`.
