import {
  ImapFlowMailSource,
  NodemailerMailTransport,
  createSqliteEngine,
} from "../packages/client/src/index.js";

const engine = createSqliteEngine({
  databasePath: "mail-chat.sqlite",
  localAddresses: ["me@example.com"],
  source: new ImapFlowMailSource({
    accountId: "primary",
    connection: {
      host: "imap.example.com",
      port: 993,
      secure: true,
      auth: {
        user: "me@example.com",
        pass: "app-password",
      },
    },
  }),
  transport: new NodemailerMailTransport({
    host: "smtp.example.com",
    port: 465,
    secure: true,
    auth: {
      user: "me@example.com",
      pass: "app-password",
    },
  }),
});

await engine.connect();
await engine.sync();
const chats = await engine.listChats();
await engine.disconnect();

export { chats };
