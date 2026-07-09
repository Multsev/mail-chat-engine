import type { SyncResult } from "../../core/src/index.js";
import type { MailChatApiError } from "../../server/src/index.js";
import type {
  Chat,
  EntityId,
  ForwardInput,
  MailChatEvent,
  Message,
  ReplyInput,
  SearchQuery,
  SearchResult,
  SendMessageInput,
  SendResult,
  StoredAttachment,
  SyncOptions,
  Topic,
} from "../../types/src/index.js";

export interface MailChatHttpClientOptions {
  readonly baseUrl: string;
  readonly fetch?: typeof fetch | undefined;
  readonly headers?: Record<string, string> | undefined;
  readonly eventSourceFactory?: MailChatEventSourceFactory | undefined;
}

export type MailChatEventSourceFactory = (
  url: string,
  onEvent: (event: MailChatEvent) => void,
) => MailChatEventSubscription;

export interface MailChatEventSubscription {
  close(): void;
}

/**
 * JS/TS SDK for web, desktop, and backend clients talking to a local or remote API service.
 */
export class MailChatHttpClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly headers: Record<string, string>;
  private readonly eventSourceFactory: MailChatEventSourceFactory | undefined;

  public constructor(options: MailChatHttpClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.fetchImpl = options.fetch ?? fetch;
    this.headers = options.headers ?? {};
    this.eventSourceFactory = options.eventSourceFactory;
  }

  public sync(options: SyncOptions = {}): Promise<SyncResult> {
    return this.post("/sync", options);
  }

  public listChats(): Promise<readonly Chat[]> {
    return this.get("/chats");
  }

  public listTopics(chatId: EntityId): Promise<readonly Topic[]> {
    return this.get(`/chats/${encodeURIComponent(chatId)}/topics`);
  }

  public listMessages(topicId: EntityId): Promise<readonly Message[]> {
    return this.get(`/topics/${encodeURIComponent(topicId)}/messages`);
  }

  public sendMessage(input: SendMessageInput): Promise<SendResult> {
    return this.post("/messages", input);
  }

  public reply(input: ReplyInput): Promise<SendResult> {
    return this.post("/messages/reply", input);
  }

  public replyAll(input: ReplyInput): Promise<SendResult> {
    return this.post("/messages/reply-all", input);
  }

  public forward(input: ForwardInput): Promise<SendResult> {
    return this.post("/messages/forward", input);
  }

  public async markRead(messageId: EntityId): Promise<void> {
    await this.post(`/messages/${encodeURIComponent(messageId)}/read`, {});
  }

  public getAttachment(attachmentId: EntityId): Promise<StoredAttachment | undefined> {
    return this.get(`/attachments/${encodeURIComponent(attachmentId)}`);
  }

  public search(query: SearchQuery): Promise<SearchResult> {
    return this.post("/search", query);
  }

  public exportTopic(topicId: EntityId, format: "md" | "json"): Promise<string> {
    return this.getText(`/topics/${encodeURIComponent(topicId)}/export.${format}`);
  }

  public exportChat(chatId: EntityId, format: "md" | "json"): Promise<string> {
    return this.getText(`/chats/${encodeURIComponent(chatId)}/export.${format}`);
  }

  public subscribe(onEvent: (event: MailChatEvent) => void): MailChatEventSubscription {
    if (!this.eventSourceFactory) {
      throw new Error("MailChatHttpClient requires eventSourceFactory to subscribe to events");
    }

    return this.eventSourceFactory(`${this.baseUrl}/events`, onEvent);
  }

  private get<T>(path: string): Promise<T> {
    return this.request<T>("GET", path);
  }

  private async getText(path: string): Promise<string> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: "GET",
      headers: this.headers,
    });
    if (!response.ok) {
      const payload = (await response.json()) as MailChatApiError;
      throw new MailChatHttpClientError(response.status, payload);
    }
    return response.text();
  }

  private post<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>("POST", path, body);
  }

  private async request<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const request: RequestInit = {
      method,
      headers: {
        ...this.headers,
        ...(method === "POST" ? { "content-type": "application/json" } : {}),
      },
    };
    if (method === "POST") {
      request.body = JSON.stringify(body ?? {});
    }

    const response = await this.fetchImpl(`${this.baseUrl}${path}`, request);

    if (response.status === 204) {
      return undefined as T;
    }

    const payload = (await response.json()) as T | MailChatApiError;
    if (!response.ok) {
      throw new MailChatHttpClientError(response.status, payload as MailChatApiError);
    }

    return payload as T;
  }
}

export class MailChatHttpClientError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly details: unknown;

  public constructor(status: number, body: MailChatApiError) {
    super(body.error.message);
    this.name = "MailChatHttpClientError";
    this.status = status;
    this.code = body.error.code;
    this.details = body.error.details;
  }
}
