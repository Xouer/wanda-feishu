import { extname } from "node:path";
import { Client, Domain, EventDispatcher, WSClient } from "@larksuiteoapi/node-sdk";
import { redactSecrets, type OutboundFile } from "wanda/core";
import type { FeishuDomain } from "./config.js";

export type FeishuCard = Record<string, unknown>;

export interface FeishuMention {
  key: string;
  name?: string;
  openId?: string;
}

export interface FeishuInboundMessage {
  messageId: string;
  chatId: string;
  chatType?: string;
  rootId?: string;
  parentId?: string;
  threadId?: string;
  senderOpenId?: string;
  messageType: string;
  content: string;
  mentions?: FeishuMention[];
}

export interface FeishuFetchedMessage {
  messageId: string;
  messageType: string;
  content: string;
  chatId?: string;
}

export interface FeishuCardAction {
  eventId?: string;
  token?: string;
  operatorOpenId?: string;
  chatId?: string;
  messageId?: string;
  value?: unknown;
}

export interface FeishuCardActionResponse {
  toast?: {
    type: "info" | "success" | "warning" | "error";
    content: string;
  };
}

export interface FeishuEventHandlers {
  onMessage(message: FeishuInboundMessage): Promise<void> | void;
  onCardAction(action: FeishuCardAction): Promise<FeishuCardActionResponse | void> | FeishuCardActionResponse | void;
}

export interface FeishuClient {
  getBotOpenId?(): Promise<string | undefined>;
  getMessage?(messageId: string): Promise<FeishuFetchedMessage | undefined>;
  addReaction?(messageId: string, emojiType?: string): Promise<string | undefined>;
  removeReaction?(messageId: string, reactionId: string): Promise<void>;
  sendText(chatId: string, text: string, replyToMessageId?: string): Promise<string>;
  updateText(messageId: string, text: string): Promise<void>;
  sendCard(chatId: string, card: FeishuCard, replyToMessageId?: string): Promise<string>;
  updateCard(messageId: string, card: FeishuCard): Promise<void>;
  downloadMessageResource(messageId: string, fileKey: string, type: "image" | "file"): Promise<Buffer>;
  sendFile(chatId: string, file: OutboundFile, replyToMessageId?: string): Promise<string>;
  start(handlers: FeishuEventHandlers): Promise<void>;
  stop(): Promise<void>;
}

export const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;

export function redactCardValue<T>(value: T): T {
  if (typeof value === "string") return redactSecrets(value) as T;
  if (Array.isArray(value)) return value.map(item => redactCardValue(item)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = redactCardValue(entry);
    }
    return out as T;
  }
  return value;
}

function sdkFileType(filename: string): "opus" | "mp4" | "pdf" | "doc" | "xls" | "ppt" | "stream" {
  switch (extname(filename).toLowerCase()) {
    case ".opus":
    case ".ogg":
      return "opus";
    case ".mp4":
      return "mp4";
    case ".pdf":
      return "pdf";
    case ".doc":
    case ".docx":
      return "doc";
    case ".xls":
    case ".xlsx":
      return "xls";
    case ".ppt":
    case ".pptx":
      return "ppt";
    default:
      return "stream";
  }
}

function extractMessageId(response: { data?: { message_id?: string } } | null | undefined, action: string): string {
  const id = response?.data?.message_id;
  if (!id) throw new Error(`Feishu API ${action} returned no message_id`);
  return id;
}

function toSdkDomain(domain: FeishuDomain): Domain {
  return domain === "lark" ? Domain.Lark : Domain.Feishu;
}

interface RawMessageReceiveEvent {
  sender: {
    sender_id?: {
      open_id?: string;
    };
  };
  message: {
    message_id: string;
    chat_id: string;
    chat_type?: string;
    root_id?: string;
    parent_id?: string;
    thread_id?: string;
    message_type: string;
    content: string;
    mentions?: Array<{
      key: string;
      name: string;
      id: {
        open_id?: string;
      };
    }>;
  };
}

interface RawCardTriggerEvent {
  event_id?: string;
  token?: string;
  context?: {
    open_chat_id?: string;
    open_message_id?: string;
  };
  open_chat_id?: string;
  open_message_id?: string;
  operator?: {
    open_id?: string;
  };
  action?: {
    value?: unknown;
  };
}

export class LarkFeishuClient implements FeishuClient {
  private readonly api: Client;
  private readonly wsClient: WSClient;
  private stopped = false;
  private botOpenIdQuery?: Promise<string | undefined>;

  constructor(private readonly options: { appId: string; appSecret: string; domain?: FeishuDomain }) {
    const domain = toSdkDomain(options.domain ?? "feishu");
    this.api = new Client({
      appId: options.appId,
      appSecret: options.appSecret,
      domain,
    });
    this.wsClient = new WSClient({
      appId: options.appId,
      appSecret: options.appSecret,
      domain,
    });
  }

  getBotOpenId(): Promise<string | undefined> {
    this.botOpenIdQuery ??= (async () => {
      try {
        const response = await this.api.request<{ code?: number; bot?: { open_id?: string } }>({
          url: "/open-apis/bot/v3/info",
          method: "GET",
          timeout: 10_000,
        });
        const openId = response.bot?.open_id?.trim();
        if ((response.code === undefined || response.code === 0) && openId) return openId;
      } catch {
        // Never log SDK error payloads: they may contain credentials or request headers.
      }
      console.error(JSON.stringify({
        ts: new Date().toISOString(),
        event: "feishu_bot_identity_unavailable",
        warning: "Bot identity lookup failed; group replies will require any mention.",
      }));
      return undefined;
    })();
    return this.botOpenIdQuery;
  }

  private async postMessage(
    chatId: string,
    msgType: string,
    content: string,
    replyToMessageId?: string,
  ): Promise<string> {
    if (replyToMessageId) {
      const response = await this.api.im.message.reply({
        path: { message_id: replyToMessageId },
        data: {
          msg_type: msgType,
          content,
        },
      });
      return extractMessageId(response, "im.message.reply");
    }
    const response = await this.api.im.message.create({
      params: { receive_id_type: "chat_id" },
      data: {
        receive_id: chatId,
        msg_type: msgType,
        content,
      },
    });
    return extractMessageId(response, "im.message.create");
  }

  async sendText(chatId: string, text: string, replyToMessageId?: string): Promise<string> {
    const safeText = redactSecrets(text);
    return this.postMessage(chatId, "text", JSON.stringify({ text: safeText }), replyToMessageId);
  }

  async updateText(messageId: string, text: string): Promise<void> {
    const safeText = redactSecrets(text);
    await this.api.im.message.update({
      path: { message_id: messageId },
      data: {
        msg_type: "text",
        content: JSON.stringify({ text: safeText }),
      },
    });
  }

  async sendCard(chatId: string, card: FeishuCard, replyToMessageId?: string): Promise<string> {
    const safeCard = redactCardValue(card);
    return this.postMessage(chatId, "interactive", JSON.stringify(safeCard), replyToMessageId);
  }

  async updateCard(messageId: string, card: FeishuCard): Promise<void> {
    const safeCard = redactCardValue(card);
    await this.api.im.message.patch({
      path: { message_id: messageId },
      data: {
        content: JSON.stringify(safeCard),
      },
    });
  }

  async getMessage(messageId: string): Promise<FeishuFetchedMessage | undefined> {
    const response = await this.api.im.message.get({ path: { message_id: messageId } });
    const item = response?.data?.items?.[0];
    if (!item?.msg_type) return undefined;
    return {
      messageId: item.message_id ?? messageId,
      messageType: item.msg_type,
      content: item.body?.content ?? "",
      chatId: item.chat_id,
    };
  }

  async addReaction(messageId: string, emojiType = "Typing"): Promise<string | undefined> {
    const response = await this.api.im.messageReaction.create({
      path: { message_id: messageId },
      data: { reaction_type: { emoji_type: emojiType } },
    });
    return response?.data?.reaction_id;
  }

  async removeReaction(messageId: string, reactionId: string): Promise<void> {
    await this.api.im.messageReaction.delete({
      path: { message_id: messageId, reaction_id: reactionId },
    });
  }

  async downloadMessageResource(messageId: string, fileKey: string, type: "image" | "file"): Promise<Buffer> {
    const resource = await this.api.im.messageResource.get({
      path: { message_id: messageId, file_key: fileKey },
      params: { type },
    });
    const stream = resource.getReadableStream();
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of stream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      total += buffer.byteLength;
      if (total > MAX_DOWNLOAD_BYTES) {
        stream.destroy();
        throw new Error(`Inbound Feishu resource exceeds ${MAX_DOWNLOAD_BYTES} bytes`);
      }
      chunks.push(buffer);
    }
    return Buffer.concat(chunks, total);
  }

  async sendFile(chatId: string, file: OutboundFile, replyToMessageId?: string): Promise<string> {
    let messageId: string;
    if (file.kind === "photo") {
      const uploaded = await this.api.im.image.create({
        data: {
          image_type: "message",
          image: file.data,
        },
      });
      if (!uploaded?.image_key) {
        throw new Error("Feishu im.image.create returned no image_key");
      }
      messageId = await this.postMessage(
        chatId,
        "image",
        JSON.stringify({ image_key: uploaded.image_key }),
        replyToMessageId,
      );
    } else {
      const uploaded = await this.api.im.file.create({
        data: {
          file_type: sdkFileType(file.filename),
          file_name: file.filename,
          file: file.data,
        },
      });
      if (!uploaded?.file_key) {
        throw new Error("Feishu im.file.create returned no file_key");
      }
      messageId = await this.postMessage(
        chatId,
        "file",
        JSON.stringify({ file_key: uploaded.file_key }),
        replyToMessageId,
      );
    }
    if (file.caption) {
      await this.sendText(chatId, file.caption, replyToMessageId);
    }
    return messageId;
  }

  async start(handlers: FeishuEventHandlers): Promise<void> {
    this.stopped = false;
    await this.getBotOpenId();
    const dispatcher = new EventDispatcher({}).register({
      "im.message.receive_v1": async (data: RawMessageReceiveEvent) => {
        const message = data.message;
        await handlers.onMessage({
          messageId: message.message_id,
          chatId: message.chat_id,
          chatType: message.chat_type,
          rootId: message.root_id,
          parentId: message.parent_id,
          threadId: message.thread_id,
          senderOpenId: data.sender.sender_id?.open_id,
          messageType: message.message_type,
          content: message.content,
          mentions: message.mentions?.map(mention => ({
            key: mention.key,
            name: mention.name,
            openId: mention.id.open_id,
          })),
        });
      },
      // `card.action.trigger` is delivered over WS long connection but omitted from SDK IHandles typing.
      "card.action.trigger": async (raw: RawCardTriggerEvent) => {
        const result = await handlers.onCardAction({
          eventId: raw.event_id,
          token: raw.token,
          operatorOpenId: raw.operator?.open_id,
          chatId: raw.context?.open_chat_id ?? raw.open_chat_id,
          messageId: raw.context?.open_message_id ?? raw.open_message_id,
          value: raw.action?.value,
        });
        if (!result?.toast) return undefined;
        return {
          toast: {
            type: result.toast.type,
            content: redactSecrets(result.toast.content),
          },
        };
      },
    } as Record<string, unknown>);

    await this.wsClient.start({ eventDispatcher: dispatcher });
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.wsClient.close({ force: true });
  }
}

export function createLarkFeishuClient(options: {
  appId: string;
  appSecret: string;
  domain?: FeishuDomain;
}): FeishuClient {
  return new LarkFeishuClient(options);
}
