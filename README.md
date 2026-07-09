# mail-chat-engine

`mail-chat-engine` - TypeScript-библиотека, которая превращает email в доменную модель
мессенджера. Это не почтовый клиент и не UI. Приложения работают с `Chat`, `Topic`, `Message` и
`Attachment`; IMAP, SMTP, MIME, RFC822, папки и заголовки остаются за API движка.

Raw RFC822-письмо хранится без изменений и остается единственным источником истины. Чаты, темы,
сообщения и вложения - это производные проекции, которые можно пересобрать из raw email.

Исходящие сообщения живут по тому же правилу. `sendMessage()`, `reply()`, `replyAll()` и
`forward()` отправляют письмо через настроенный транспорт, собирают нормальный RFC822/MIME,
сохраняют его в папку отправленных и индексируют обратно в чат-проекцию.
SMTP подключается лениво по умолчанию, поэтому чтение почты может стартовать без доступной
отправки.

## Зачем существует библиотека

Email остается транспортом, а чат становится представлением данных. Пользователь приложения не
должен думать про IMAP, SMTP, MIME, RFC822, папки и заголовки. Получатель тоже не должен видеть
никаких следов движка: для него письмо должно выглядеть как обычное сообщение из Outlook, Apple
Mail, Thunderbird или Gmail.

Цель `mail-chat-engine` - дать приложениям готовое ядро для сценария “почта как мессенджер”.
Интерфейс поверх библиотеки может быть любым: desktop, web, mobile, CLI, CRM, helpdesk. Но этот
интерфейс должен работать с доменными сущностями:

- `Chat`: один человек или одна организация.
- `Topic`: одна email-цепочка внутри чата.
- `Message`: одно письмо, показанное как сообщение.
- `Attachment`: вложение сообщения.

Пример: если Иван пишет по темам “Договор”, “Встреча”, “Фото” и “Работа”, это один `Chat` с
несколькими `Topic`, а не четыре независимых почтовых треда в интерфейсе.

## Методология

Raw email - единственный источник истины. Оригинальный RFC822 сохраняется полностью и не
изменяется. Чаты, темы, сообщения, вложения, индексы и счетчики считаются производными данными,
которые можно пересобрать из raw email.

Транспортные адаптеры не содержат бизнес-логики. IMAP только получает raw письма, SMTP только
отправляет подготовленные письма, parser только разбирает MIME/RFC822, storage только хранит
данные. `core` содержит доменную логику и работает через интерфейсы, а `client` собирает удобный
SDK для приложений. Это позволяет тестировать каждый слой отдельно и менять транспорт без
переписывания доменной логики.

Совместимость с обычной почтой обязательна. Исходящие письма сохраняют `Message-ID`,
`In-Reply-To`, `References`, MIME, `text/plain`, `text/html`, вложения, reply, reply-all и forward.
Почтовые цепочки должны продолжать корректно открываться в обычных клиентах.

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
pnpm client:light
pnpm smoke:real-mail
```

## GitHub

Репозиторий готов к публикации на GitHub:

- добавлена MIT-лицензия;
- добавлен GitHub Actions workflow `.github/workflows/ci.yml`;
- `.env` и локальные базы исключены из git;
- `.env.example` хранит только названия переменных и безопасные примеры;
- `pnpm check` и `pnpm test` используются как обязательные CI-проверки;
- пакет собирается в `dist/index.js` и `dist/index.d.ts`;
- перед упаковкой запускается `pnpm build`.

GitHub metadata хранится в `package.json`.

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
- `forward(input)`
- `markRead(messageId)`
- `getAttachment(attachmentId)`

Дополнительные методы ядра остаются доступны для расширенных сценариев: `connect()`, `disconnect()`,
`ingest(rawEmail)`, `getChat(chatId)`, `getTopic(topicId)`, `replyAll(input)`, `search(query)`,
`watch(options)`, `on(listener)`, `off(listener)`, `getMailboxRoles()` и совместимый алиас
`downloadAttachment(attachmentId)`.

## События

`on(listener)` подписывает приложение на стабильную событийную модель:

- `message.created`
- `message.updated`
- `topic.updated`
- `chat.updated`
- `delivery.updated`
- `sync.started`
- `sync.completed`
- `sync.failed`

## API-слой

`packages/server` дает framework-neutral API поверх ядра:

- HTTP/JSON команды: `POST /sync`, `POST /messages`, `POST /messages/reply`,
  `POST /messages/reply-all`, `POST /messages/forward`, `POST /messages/{messageId}/read`,
  `POST /search`.
- HTTP/JSON чтение: `GET /chats`, `GET /chats/{chatId}/topics`,
  `GET /topics/{topicId}/messages`, `GET /attachments/{attachmentId}`.
- Real-time события: `GET /events` через Server-Sent Events.
- OpenAPI: `GET /openapi.json` или экспорт `mailChatOpenApiSchema`.
- Единый формат ошибок: `{ "error": { "code": "...", "message": "..." } }`.

## SDK и локальный сервис

JS/TS SDK поддерживает три сценария:

- desktop/web/backend in-process: `createSqliteEngine()` и прямой вызов `MailChatEngine`;
- desktop/web/backend через HTTP: `new MailChatHttpClient({ baseUrl })`;
- desktop-приложения с локальным loopback-сервисом: `startLocalMailChatService(engine)`.

Контракт для будущих Swift/Kotlin SDK описан в `docs/sdk-contract.md`. Он опирается на HTTP/JSON,
SSE, единый формат ошибок и OpenAPI, а не на внутренние TypeScript-классы.

## Структура проекта

- `packages/core`: доменная логика писем, чатов, тем, сообщений, событий и портов ядра.
  Здесь же строится `Message.display` - чат-ориентированное представление письма без
  forwarding-заголовков, длинных подписей и цитат, при сохранении исходного `Message.body`.
- `packages/imap`: IMAP-адаптер на `imapflow`, который получает raw RFC822-письма.
- `packages/smtp`: SMTP-адаптер на `nodemailer`, который отправляет подготовленные письма.
- `packages/storage`: SQLite-хранилище raw email, cursor-состояний и производных проекций.
  Крупные вложения можно вынести во внешний blob-каталог.
- `packages/server`: framework-neutral HTTP/WebSocket API поверх `MailChatEngine`.
- `packages/client`: SDK для приложений, публичный entrypoint пакета и удобные фабрики.
- `packages/types`: публичные доменные типы, интерфейсы и ошибки валидации.
- `packages/parser`: MIME/RFC822 parser/composer адаптеры.
- `packages/conversation`: совместимый re-export доменного indexer из `core`.
- `tests`: поведенческие тесты с fake-транспортами и временной SQLite-базой.
- `docs`: заметки по архитектуре.
- `examples`: небольшие интеграционные примеры.

## Как начать тестировать на реальных данных

Сейчас движок уже можно подключить к тестовому IMAP/SMTP-ящику. Начинайте с отдельного почтового
аккаунта или копии ящика. IMAP-адаптер открывает mailbox в read-only режиме по умолчанию, хранит
cursor по UID для каждой папки и поддерживает ограничение `maxMessages`, поэтому повторный запуск
не перечитывает уже обработанные письма при неизменном `UIDVALIDITY`.

Минимальный безопасный сценарий:

1. Создать отдельный тестовый email-аккаунт.
2. Включить IMAP/SMTP и выпустить app password, если провайдер требует отдельный пароль.
3. Скопировать `.env.example` в `.env` и заполнить параметры подключения.
4. Запустить smoke-проверку:

```bash
pnpm smoke:real-mail
```

5. Проверить вывод `Chat -> Topic -> Message` на нескольких реальных цепочках. Smoke-скрипт
   использует `MAIL_CHAT_MAX_MESSAGES`, чтобы первый запуск не забрал весь ящик.
6. Только после этого проверять `sendMessage()`, `reply()`, `replyAll()` и `forward()`.

Для ручной проверки рядом есть легковесный веб-клиент:

```bash
pnpm client:light
```

Он открывается на `http://127.0.0.1:5177` по умолчанию и показывает Mattermost-подобный UI.
Настройки IMAP/SMTP можно ввести прямо в окне `Mail server settings`; если `.env` есть, форма
будет предзаполнена из него. После `Connect and sync` клиент синхронизирует реальный IMAP-ящик
через `mail-chat-engine` и показывает интерфейс `Chat -> Topic -> Message`.
Если SMTP выключен, клиент работает в режиме чтения: синхронизация, просмотр чатов, тем,
сообщений и событий. Чтобы отправлять новые сообщения и ответы, включите SMTP в форме настроек
или через `MAIL_CHAT_SMTP_ENABLED=true` в `.env`.

То, что уже есть для безопасного первого запуска:

- IMAP read-only по умолчанию;
- ленивое SMTP-подключение для read-only режима;
- `uidValidity` и последний UID в SQLite для каждой папки;
- инкрементальная синхронизация через сохраненный cursor;
- синхронизация нескольких папок через `mailboxes` и `includeSpecialUse`;
- импорт IMAP flags, включая `\Seen`, и пересчет read/unread;
- сверка удаленных, перемещенных и измененных сообщений по mailbox state;
- ограничение `maxMessages`;
- IMAP IDLE/watch через `watch()`;
- события `message.created`, `message.updated`, `topic.updated`, `chat.updated`,
  `delivery.updated`, `sync.started`, `sync.completed`, `sync.failed`,
  `sync.message.failed`;
- special-use mapping для `INBOX`, `Sent`, `Archive`, `Trash`, `Drafts`, `Junk`;
- расширенный DSN-разбор bounce-писем: `Final-Recipient`, `Action`, `Status`,
  `Diagnostic-Code`;
- стабильные ID вложений при повторной индексации;
- `Message.display` для чатового отображения писем с возможностью раскрыть скрытую подпись,
  цитату и заголовки пересылки;
- опциональное внешнее хранение крупных вложений через `attachmentBlobDirectory` и
  `attachmentInlineLimitBytes`;
- импорт локальных `.eml` файлов через `EmlFileMailSource`;
- локальная SQLite-база в `tmp/`, если использовать `.env.example` как основу.

Перед работой с боевым ящиком стоит дописать:

- retry/outbox для повторной отправки после SMTP-ошибки;
- тесты на реальные `.eml` файлы из Gmail, Outlook и Apple Mail, если такие fixture-файлы можно
  добавить в репозиторий без персональных данных.

## Добавление новых возможностей

Новые бизнес-правила лучше добавлять в `packages/core`. IMAP, SMTP, parser, storage и server
должны оставаться адаптерами вокруг ядра. Если функции нужно хранение, сначала добавьте контракт в
`packages/types`, затем реализацию в `packages/storage`, и только потом тесты в `tests`.
