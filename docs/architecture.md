# Architecture

`mail-chat-engine` treats email as transport and raw RFC822 as the only source of truth.

The public model is:

- `Chat`: one person or organization.
- `Topic`: one email thread inside a chat.
- `Message`: one email rendered as a messenger message.
- `Attachment`: metadata and content access for message files.

UI code should depend on `MailChatEngine` and these domain types. It should not call IMAP, SMTP,
MIME, folders, headers, or RFC822 directly.

## Flow

1. `MailSource` fetches `RawEmail` from IMAP or another source.
2. `RawEmailRepository` stores the original bytes unchanged.
3. `EmailParser` extracts MIME, addresses, bodies, attachments, and thread headers.
4. `ConversationIndexer` derives `Chat`, `Topic`, `Message`, and `Attachment`.
5. `ConversationRepository` persists the projection.
6. `MailChatEngine` exposes chat-facing APIs.

Outbound email is built by `MailChatEngine`, composed to RFC822 by `EmailComposer`, and sent through
`MailTransport`. After a successful send, the same RFC822 bytes are saved as raw email in the sent
mailbox and ingested back through the normal parser and indexer path. Reply, reply-all, and forward
keep normal email compatibility by setting `Message-ID`, `In-Reply-To`, `References`, text, HTML,
MIME, and attachments.
