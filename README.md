# mail-chat-engine

`mail-chat-engine` - TypeScript-библиотека, которая превращает email в доменную модель
мессенджера. Это не почтовый клиент и не UI. Приложения работают с `Chat`, `Topic`, `Message` и
`Attachment`; IMAP, SMTP, MIME, RFC822, папки и заголовки остаются за API движка.

Raw RFC822-письмо хранится без изменений и остается единственным источником истины. Чаты, темы,
сообщения и вложения - это производные проекции, которые можно пересобрать из raw email.

Исходящие сообщения живут по тому же правилу. `sendMessage()`, `reply()`, `replyAll()` и
`forward()` отправляют письмо через настроенный транспорт, собирают нормальный RFC822/MIME,
сохраняют его в папку отправленных и индексируют обратно в чат-проекцию.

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
данные, а `core` связывает модули через интерфейсы. Это позволяет тестировать каждый слой отдельно
и менять транспорт без переписывания доменной логики.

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

После создания репозитория замените `your-org` в `package.json` на реальный owner GitHub.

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
- `watch(options)`
- `on(listener)`
- `off(listener)`
- `getMailboxRoles()`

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

Сейчас движок уже можно подключить к тестовому IMAP/SMTP-ящику. Начинайте с отдельного почтового
аккаунта или копии ящика. IMAP-адаптер открывает mailbox в read-only режиме по умолчанию, хранит
cursor по UID и поддерживает ограничение `maxMessages`, поэтому повторный запуск не перечитывает
уже обработанные письма при неизменном `UIDVALIDITY`.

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

То, что уже есть для безопасного первого запуска:

- IMAP read-only по умолчанию;
- `uidValidity` и последний UID в SQLite;
- инкрементальная синхронизация через сохраненный cursor;
- ограничение `maxMessages`;
- IMAP IDLE/watch через `watch()`;
- события `message.created`, `topic.updated`, `chat.updated`, `delivery.failed`;
- special-use mapping для `INBOX`, `Sent`, `Archive`, `Trash`, `Drafts`, `Junk`;
- импорт локальных `.eml` файлов через `EmlFileMailSource`;
- локальная SQLite-база в `tmp/`, если использовать `.env.example` как основу.

Перед работой с боевым ящиком стоит дописать:

- retry/outbox для повторной отправки после SMTP-ошибки;
- расширенный разбор delivery status notification по RFC 3464;
- синхронизацию удаления/архивации/перемещения писем между IMAP и проекцией;
- тесты на реальные `.eml` файлы из Gmail, Outlook и Apple Mail, если такие fixture-файлы можно
  добавить в репозиторий без персональных данных.

## Добавление новых возможностей

Новые бизнес-правила лучше добавлять в `packages/conversation` или `packages/core`. IMAP и SMTP
адаптеры должны оставаться транспортным слоем. Если функции нужно хранение, сначала добавьте
контракт в `packages/types`, затем реализацию в `packages/storage`, и только потом тесты в `tests`.
