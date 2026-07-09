import { EventEmitter } from "node:events";
import { describe, expect, test } from "vitest";
import { MailChatHttpClient } from "../packages/client/src/index.js";
import {
  MailChatHttpApi,
  startLocalMailChatService,
  streamSseEvents,
} from "../packages/server/src/index.js";
import type { MailChatEvent, MailChatEventListener } from "../packages/types/src/index.js";

describe("MailChatHttpApi", () => {
  test("returns OpenAPI schema over HTTP", async () => {
    const api = new MailChatHttpApi(new FakeEngine());

    const response = await api.handleHttp({ method: "GET", path: "/openapi.json" });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      openapi: "3.1.0",
      paths: {
        "/sync": expect.any(Object),
        "/events": expect.any(Object),
      },
    });
  });

  test("uses a single JSON error format", async () => {
    const api = new MailChatHttpApi(new FakeEngine());

    const response = await api.handleHttp({ method: "GET", path: "/missing" });

    expect(response.status).toBe(404);
    expect(response.body).toEqual({
      error: {
        code: "not_found",
        message: "Route not found",
      },
    });
  });

  test("returns topic exports as downloadable artifacts", async () => {
    const api = new MailChatHttpApi(new FakeEngine());

    const markdown = await api.handleHttp({
      method: "GET",
      path: "/topics/topic-id/export.md",
    });
    const json = await api.handleHttp({
      method: "GET",
      path: "/topics/topic-id/export.json",
    });

    expect(markdown.status).toBe(200);
    expect(markdown.rawBody).toContain("# Exported topic");
    expect(markdown.headers?.["content-type"]).toContain("text/markdown");
    expect(json.status).toBe(200);
    expect(json.rawBody).toContain('"type": "topic"');
    expect(json.headers?.["content-type"]).toContain("application/json");
  });

  test("streams real-time events as SSE", () => {
    const engine = new FakeEngine();
    const api = new MailChatHttpApi(engine);
    const response = new FakeSseResponse();

    const unsubscribe = streamSseEvents(api, response as never);
    engine.emitEvent({
      type: "sync.completed",
      result: { imported: 1, lastUid: 10, uidValidity: "validity" },
    });
    unsubscribe();

    expect(response.output()).toContain(": connected\n\n");
    expect(response.output()).toContain("event: sync.completed\n");
    expect(response.output()).toContain('"imported":1');
  });

  test("runs as a local service for desktop clients", async () => {
    const service = await startLocalMailChatService(new FakeEngine());
    const client = new MailChatHttpClient({ baseUrl: service.url });

    await expect(client.listChats()).resolves.toEqual([]);
    await expect(client.sync()).resolves.toEqual({ imported: 0 });

    await service.close();
  });
});

class FakeEngine {
  private readonly listeners = new Set<MailChatEventListener>();

  public on(listener: MailChatEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public emitEvent(event: MailChatEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  public async sync(): Promise<{ readonly imported: number }> {
    return { imported: 0 };
  }

  public async listChats(): Promise<readonly []> {
    return [];
  }

  public async listTopics(): Promise<readonly []> {
    return [];
  }

  public async listMessages(): Promise<readonly []> {
    return [];
  }

  public async sendMessage(): Promise<{ readonly messageId: string }> {
    return { messageId: "message-id" };
  }

  public async reply(): Promise<{ readonly messageId: string }> {
    return { messageId: "message-id" };
  }

  public async replyAll(): Promise<{ readonly messageId: string }> {
    return { messageId: "message-id" };
  }

  public async forward(): Promise<{ readonly messageId: string }> {
    return { messageId: "message-id" };
  }

  public async search(): Promise<{ readonly messages: readonly [] }> {
    return { messages: [] };
  }

  public async exportTopic(
    _topicId: string,
    options: { readonly format: "markdown" | "json" },
  ): Promise<{
    readonly filename: string;
    readonly contentType: string;
    readonly content: string;
  }> {
    return options.format === "json"
      ? {
          filename: "topic.json",
          contentType: "application/json; charset=utf-8",
          content: '{\n  "type": "topic"\n}\n',
        }
      : {
          filename: "topic.md",
          contentType: "text/markdown; charset=utf-8",
          content: "# Exported topic\n",
        };
  }

  public async exportChat(
    _chatId: string,
    options: { readonly format: "markdown" | "json" },
  ): Promise<{
    readonly filename: string;
    readonly contentType: string;
    readonly content: string;
  }> {
    return options.format === "json"
      ? {
          filename: "chat.json",
          contentType: "application/json; charset=utf-8",
          content: '{\n  "type": "chat"\n}\n',
        }
      : {
          filename: "chat.md",
          contentType: "text/markdown; charset=utf-8",
          content: "# Exported chat\n",
        };
  }

  public async markRead(): Promise<void> {}

  public async getAttachment(): Promise<undefined> {
    return undefined;
  }
}

class FakeSseResponse extends EventEmitter {
  private readonly chunks: string[] = [];

  public writeHead(): void {}

  public write(chunk: string): void {
    this.chunks.push(chunk);
  }

  public output(): string {
    return this.chunks.join("");
  }
}
