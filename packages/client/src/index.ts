import { MailChatEngine } from "../../core/src/index.js";
import { MailparserEmailParser, NodemailerEmailComposer } from "../../parser/src/index.js";
import { SqliteMailChatStore } from "../../storage/src/index.js";
import type {
  EmailComposer,
  EmailParser,
  EntityId,
  MailSource,
  MailTransport,
} from "../../types/src/index.js";

export {
  MailChatHttpClient,
  MailChatHttpClientError,
} from "./http-client.js";
export type {
  MailChatEventSourceFactory,
  MailChatEventSubscription,
  MailChatHttpClientOptions,
} from "./http-client.js";
export { MailChatEngine, ConversationIndexer, stableId } from "../../core/src/index.js";
export { ImapFlowMailSource } from "../../imap/src/index.js";
export {
  EmlFileMailSource,
  MailparserEmailParser,
  NodemailerEmailComposer,
} from "../../parser/src/index.js";
export { NodemailerMailTransport } from "../../smtp/src/index.js";
export { SqliteMailChatStore } from "../../storage/src/index.js";
export {
  handleNodeJsonRequest,
  mailChatOpenApiSchema,
  MailChatHttpApi,
  startLocalMailChatService,
  streamSseEvents,
  writeJsonResponse,
} from "../../server/src/index.js";
export type * from "../../types/src/index.js";
export type {
  MailChatApiError,
  MailChatHttpRequest,
  MailChatHttpResponse,
  LocalMailChatService,
  LocalMailChatServiceOptions,
  MailChatServerEventListener,
  MailChatServerPort,
} from "../../server/src/index.js";

/**
 * Convenience SDK factory for applications that want local SQLite storage.
 */
export function createSqliteEngine(options: CreateSqliteEngineOptions): MailChatEngine {
  const store = new SqliteMailChatStore(options.databasePath, {
    attachmentBlobDirectory: options.attachmentBlobDirectory,
    attachmentInlineLimitBytes: options.attachmentInlineLimitBytes,
  });
  return new MailChatEngine({
    source: options.source,
    transport: options.transport,
    rawEmails: store,
    conversations: store,
    syncStates: store,
    parser: options.parser ?? new MailparserEmailParser(),
    composer: options.composer ?? new NodemailerEmailComposer(),
    localAddresses: options.localAddresses,
    outboundAccountId: options.outboundAccountId,
    sentMailbox: options.sentMailbox,
    connectTransportOnConnect: options.connectTransportOnConnect,
  });
}

/**
 * Options for the local SQLite SDK factory.
 */
export interface CreateSqliteEngineOptions {
  readonly databasePath: string;
  readonly source: MailSource;
  readonly transport: MailTransport;
  readonly localAddresses: readonly string[];
  readonly parser?: EmailParser | undefined;
  readonly composer?: EmailComposer | undefined;
  readonly outboundAccountId?: EntityId | undefined;
  readonly sentMailbox?: string | undefined;
  readonly connectTransportOnConnect?: boolean | undefined;
  readonly attachmentBlobDirectory?: string | undefined;
  readonly attachmentInlineLimitBytes?: number | undefined;
}
