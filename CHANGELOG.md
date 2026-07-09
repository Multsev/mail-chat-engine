# Changelog

## 0.2.0 - 2026-07-08

### Added

- Added group-aware chat projection so multi-participant email threads stay in one group conversation.
- Added broader topic detection using `References`, `In-Reply-To`, `Thread-Index`, `Thread-Topic`, and normalized localized reply/forward subject prefixes.
- Added IMAP flag import, including `\Seen`, so read/unread state can come from the mailbox.
- Added multi-folder sync with independent cursors and support for configured mailboxes and special-use folders.
- Added mailbox state reconciliation for deleted, moved, archived, and flag-changed messages.
- Added per-message sync error isolation with `sync.message.failed` events.
- Added structured DSN bounce parsing for `Final-Recipient`, `Action`, `Status`, and `Diagnostic-Code`.
- Added deterministic attachment IDs based on message and attachment content metadata.
- Added optional external blob storage for large attachments via `attachmentBlobDirectory` and `attachmentInlineLimitBytes`.
- Added lazy SMTP connection support so read-only mail sync can start without an available SMTP server.

### Changed

- Updated SQLite projection storage so chat/topic upserts preserve existing messages instead of replacing parent rows in a way that can cascade-delete children.
- Updated README documentation for the new sync, delivery, attachment, and read-only behavior.

### Fixed

- Fixed old read messages being imported as unread when IMAP exposes `\Seen`.
- Fixed malformed individual emails stopping an entire sync batch.
- Fixed attachment IDs changing after reindexing the same email.
