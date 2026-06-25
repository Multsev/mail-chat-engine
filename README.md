# mail-chat-engine

`mail-chat-engine` - TypeScript-библиотека, которая превращает email в доменную модель
мессенджера. Это не почтовый клиент и не UI. Приложения работают с `Chat`, `Topic`, `Message` и
`Attachment`; IMAP, SMTP, MIME, RFC822, папки и заголовки остаются за API движка.

Raw RFC822-письмо хранится без изменений и остается единственным источником истины. Чаты, темы,
сообщения и вложения - это производные проекции, которые можно пересобрать из raw email.

Исходящие сообщения живут по тому же правилу. `sendMessage()`, `reply()`, `replyAll()` и
`forward()` отправляют письмо через настроенный транспорт, собирают нормальный RFC822/MIME,
сохраняют его в папку отправленных и индексируют обратно в чат-проекцию.

## Требования

- Node.js 22+
- pnpm 9+

## Установка

```bash
pnpm install
```

## Команды

```bash
pnpm build
pnpm test
pnpm check
pnpm format
```

## Базовый пример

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

## Публичный API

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

## Структура проекта

- `packages/types`: публичные доменные типы, интерфейсы и ошибки валидации.
- `packages/parser`: разбор MIME/RFC822 и сборка исходящих RFC822-писем.
- `packages/conversation`: детерминированная логика построения чатов, тем и сообщений.
- `packages/storage`: SQLite-хранилище raw email и производных проекций.
- `packages/imap`: IMAP-адаптер на `imapflow`.
- `packages/smtp`: SMTP-адаптер на `nodemailer`.
- `packages/core`: публичный фасад и сборка зависимостей.
- `tests`: поведенческие тесты с fake-транспортами и временной SQLite-базой.
- `docs`: заметки по архитектуре.
- `examples`: небольшие интеграционные примеры.

## Как начать тестировать на реальных данных

Сейчас движок уже можно подключить к тестовому IMAP/SMTP-ящику, но лучше начинать с отдельного
почтового аккаунта или копии ящика. Текущий IMAP-адаптер читает диапазон `1:*`, поэтому первый
прогон может забрать всю папку `INBOX`.

Минимальный безопасный сценарий:

1. Создать отдельный тестовый email-аккаунт.
2. Включить IMAP/SMTP и выпустить app password, если провайдер требует отдельный пароль.
3. Запустить синхронизацию только на небольшой папке или тестовом ящике.
4. Проверить `listChats()`, `listTopics()` и `listMessages()` на нескольких реальных цепочках.
5. Только после этого проверять `sendMessage()`, `reply()`, `replyAll()` и `forward()`.

Перед работой с боевым ящиком стоит дописать:

- хранение sync state: `uidValidity`, последний обработанный UID, дата последней синхронизации;
- инкрементальный IMAP-sync вместо чтения `1:*` на каждом запуске;
- настройку папок: `INBOX`, `Sent`, архив, пользовательские папки;
- dry-run/example CLI для ручного запуска синхронизации без написания своего скрипта;
- импорт `.eml` fixture-файлов, чтобы проверять реальные письма без подключения к IMAP;
- ограничения на первый прогон: `maxMessages`, `since`, `mailbox`;
- тесты на реальные MIME-случаи: Gmail, Outlook, Apple Mail, кириллица, HTML+plain, вложения,
  длинные `References`;
- явную политику отправки: когда сохранять исходящее письмо, что делать при SMTP-ошибке, как
  показывать неотправленные сообщения.

## Добавление новых возможностей

Новые бизнес-правила лучше добавлять в `packages/conversation` или `packages/core`. IMAP и SMTP
адаптеры должны оставаться транспортным слоем. Если функции нужно хранение, сначала добавьте
контракт в `packages/types`, затем реализацию в `packages/storage`, и только потом тесты в `tests`.
