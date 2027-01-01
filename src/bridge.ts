import {
  CORE_UPLOAD_DIR_NAME,
  OutboundFileError,
  isApprovalMode,
  knowledgeCapture,
  parseAgentOutput,
  queryHistory,
  redactSecrets,
  saveUpload,
  singleCardOptions,
  turnText,
  type BridgeEvent,
  type ChannelInstructions,
  type InboundBatch,
  type Locale,
  type OutboundFile,
  type PendingApproval,
  type PendingQuestion,
  type SessionManager,
} from "wanda/core";
import { encodeFeishuChatKey, parseFeishuChatKey } from "./chat-map.js";
import type {
  FeishuCard,
  FeishuCardAction,
  FeishuCardActionResponse,
  FeishuClient,
  FeishuInboundMessage,
  FeishuMention,
} from "./feishu-client.js";

export const FEISHU_CHANNEL_INSTRUCTIONS: ChannelInstructions = {
  label: "Feishu Bridge",
  includeCron: false,
  intro: [
    "You are talking to the user through a Feishu (Lark) chat bridge.",
    "Ordinary replies: do not emit file directives or commentary about file delivery.",
    "Only for user-requested final artifacts, put one directive per file on its own line outside fenced code blocks (never a Markdown link):",
    "[[send-file: <path> | optional short caption]]",
    "Use absolute, ~/ or session-cwd-relative paths, never file:// URLs. Never send intermediate drafts, logs, unrequested scripts, or sensitive/credential files.",
    "Directives are stripped from text and delivered as attachments where supported (50 MB/file, 10 files/turn).",
  ].join("\n"),
};

const DEFAULT_STREAM_THROTTLE_MS = 800;
const DEFAULT_MAX_DEDUP_IDS = 1024;
const MAX_ERROR_LOG_LEN = 300;
const MAX_PENDING_ATTACHMENTS = 10;
const MAX_ATTACHMENT_MESSAGE_IDS = 1024;
const ATTACHMENT_TTL_MS = 30 * 60 * 1000;

function errorLogData(err: unknown): Record<string, string | number | boolean> {
  const raw = err instanceof Error ? err.message : String(err);
  const error = redactSecrets(raw).slice(0, MAX_ERROR_LOG_LEN);
  const codeRaw = isRecord(err) ? err.code : undefined;
  const code = typeof codeRaw === "string" || typeof codeRaw === "number" ? String(codeRaw).slice(0, 64) : undefined;
  return code ? { error, code } : { error };
}
const MAX_FEISHU_TEXT_CHARS = 4000;

export type BridgeSessionManager = Pick<
  SessionManager,
  | "onEvent"
  | "prompt"
  | "submitBatch"
  | "cancel"
  | "newSession"
  | "setConfig"
  | "snapshot"
  | "memoryOptions"
  | "outboundBaseCwd"
  | "prepareOutboundFile"
  | "approve"
  | "answerQuestion"
  | "hasPendingTextQuestion"
  | "answerQuestionText"
  | "locale"
>;

export interface FeishuBridgeOptions {
  allowedOpenIds: ReadonlySet<string>;
  streamThrottleMs?: number;
  maxDedupIds?: number;
  onLog?: (event: string, data?: Record<string, string | number | boolean>) => void;
  captureKnowledge?: typeof knowledgeCapture;
}

interface TurnPreviewState {
  chatId: string;
  replyToMessageId?: string;
  messageId?: string;
  lastSentText: string;
  lastSentAt: number;
  timer?: ReturnType<typeof setTimeout>;
  latestText: string;
  sendChain: Promise<void>;
}

interface ApprovalCardState {
  messageId: string;
  chatId: string;
}

interface QuestionCardState {
  messageId: string;
  chatId: string;
}

interface GroupAttachment {
  savedPath: string;
  filename: string;
  mimeType: string;
  messageId: string;
  kind: "file" | "image";
  savedAt: number;
  chatKey: string;
  chatId: string;
}

interface ParsedTextContent {
  text?: string;
}

interface ParsedImageContent {
  image_key?: string;
}

interface ParsedFileContent {
  file_key?: string;
  file_name?: string;
}

function truncateText(text: string, limit = MAX_FEISHU_TEXT_CHARS): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 16)}\n...[truncated]`;
}

function safeJsonParse<T>(raw: string): T | undefined {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

function stripMentions(text: string, mentions: FeishuMention[] | undefined): string {
  let result = text;
  if (mentions?.length) {
    for (const mention of mentions) {
      if (mention.key) {
        result = result.replaceAll(mention.key, "");
      }
    }
  }
  return result.trim();
}

function inferImageMimeType(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  return "image/png";
}

function inferFileMimeType(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".txt") || lower.endsWith(".md")) return "text/plain";
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".csv")) return "text/csv";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  return "application/octet-stream";
}

function cardStatusLabel(status: PendingApproval["status"] | PendingQuestion["status"]): string | undefined {
  if (!status) return undefined;
  switch (status.code) {
    case "selected":
      return status.value ? `Selected: ${status.value}` : "Selected";
    case "submitted":
      return "Submitted";
    case "textSubmitted":
      return "Answer submitted";
    case "cancelled":
    case "questionCancelled":
      return "Cancelled";
    case "closed":
      return "Closed";
    default:
      return status.code;
  }
}

function buildApprovalCard(chatKey: string, approval: PendingApproval, finished: boolean): FeishuCard {
  const statusText = finished ? (cardStatusLabel(approval.status) ?? "Completed") : undefined;
  const elements: Array<Record<string, unknown>> = [
    {
      tag: "markdown",
      content: redactSecrets(truncateText(approval.text, 2400)),
    },
  ];
  if (finished) {
    elements.push({
      tag: "note",
      elements: [{ tag: "plain_text", content: redactSecrets(statusText!) }],
    });
  } else {
    const choices = singleCardOptions(approval.request);
    if (choices.length > 0) {
      elements.push({
        tag: "action",
        actions: choices.map(({ option, index }) => ({
          tag: "button",
          type: option.kind === "allow_once" ? "primary" : "danger",
          text: {
            tag: "plain_text",
            content: redactSecrets(option.name || (option.kind === "allow_once" ? "Allow" : "Deny")),
          },
          value: {
            kind: "approval",
            chatKey,
            token: approval.token,
            index,
          },
        })),
      });
    }
  }
  return {
    header: {
      title: { tag: "plain_text", content: finished ? "Approval Resolved" : "Approval Required" },
      template: finished ? "grey" : "orange",
    },
    elements,
  };
}

function buildQuestionCard(chatKey: string, question: PendingQuestion, finished: boolean): FeishuCard {
  const elements: Array<Record<string, unknown>> = [
    {
      tag: "markdown",
      content: redactSecrets(truncateText(question.text, 2400)),
    },
  ];

  if (finished) {
    elements.push({
      tag: "note",
      elements: [{ tag: "plain_text", content: redactSecrets(cardStatusLabel(question.status) ?? "Completed") }],
    });
  } else if (question.form.kind === "single") {
    const buttons = question.form.options.map((option, index) => ({
      tag: "button",
      type: "default",
      text: { tag: "plain_text", content: redactSecrets(option.label) },
      value: {
        kind: "question",
        chatKey,
        token: question.token,
        action: String(index),
      },
    }));
    buttons.push({
      tag: "button",
      type: "danger",
      text: { tag: "plain_text", content: "Cancel" },
      value: {
        kind: "question",
        chatKey,
        token: question.token,
        action: "cancel",
      },
    });
    elements.push({ tag: "action", actions: buttons });
    if (question.form.other) {
      elements.push({
        tag: "note",
        elements: [{ tag: "plain_text", content: "Or reply with a text message to provide a custom answer." }],
      });
    }
  } else if (question.form.kind === "multiple") {
    const buttons = question.form.options.map((option, index) => {
      const checked = question.selected.has(index);
      return {
        tag: "button",
        type: checked ? "primary" : "default",
        text: { tag: "plain_text", content: redactSecrets(`${checked ? "[x]" : "[ ]"} ${option.label}`) },
        value: {
          kind: "question",
          chatKey,
          token: question.token,
          action: `t:${index}`,
        },
      };
    });
    buttons.push({
      tag: "button",
      type: "primary",
      text: { tag: "plain_text", content: `Submit (${question.selected.size})` },
      value: {
        kind: "question",
        chatKey,
        token: question.token,
        action: "submit",
      },
    });
    buttons.push({
      tag: "button",
      type: "danger",
      text: { tag: "plain_text", content: "Cancel" },
      value: {
        kind: "question",
        chatKey,
        token: question.token,
        action: "cancel",
      },
    });
    elements.push({ tag: "action", actions: buttons });
  } else {
    elements.push({
      tag: "note",
      elements: [{ tag: "plain_text", content: "Reply with a text message to answer this question." }],
    });
    elements.push({
      tag: "action",
      actions: [
        {
          tag: "button",
          type: "danger",
          text: { tag: "plain_text", content: "Cancel" },
          value: {
            kind: "question",
            chatKey,
            token: question.token,
            action: "cancel",
          },
        },
      ],
    });
  }

  return {
    header: {
      title: { tag: "plain_text", content: finished ? "Question Closed" : "Input Needed" },
      template: finished ? "grey" : "blue",
    },
    elements,
  };
}

function formatNotice(code: string, values?: Record<string, string | number>): string {
  switch (code) {
    case "quietNotice":
      return "Still working on your request...";
    case "answerLength":
      return "Answer length is out of the allowed range. Please try again.";
    case "toolLoopAborted":
      return "Stopped due to repeated tool calls.";
    case "contextCompacted":
      return "Session context was compacted.";
    default: {
      const detail = values && Object.keys(values).length > 0 ? ` (${JSON.stringify(values)})` : "";
      return `Notice: ${code}${detail}`;
    }
  }
}

function formatHelp(locale: Locale): string {
  if (locale === "zh" || locale === "zh-TW") {
    return [
      "可用命令：",
      "/help — 显示帮助",
      "/new [cwd] — 开启新会话（可选切换工作目录）",
      "/cancel — 取消当前回复",
      "/status — 查看当前会话状态",
      "/mode [default|auto|plan] — 查看或切换审批模式",
      "/note <文本> — 零 Token 快速记录到知识库收件箱",
      "/history <关键词> — 搜索历史归档",
    ].join("\n");
  }
  return [
    "Available commands:",
    "/help — Show this help message",
    "/new [cwd] — Start a new session (optionally switch working directory)",
    "/cancel — Cancel the current turn",
    "/status — Show current session status",
    "/mode [default|auto|plan] — View or change approval mode",
    "/note <text> — Zero-token quick capture to knowledge inbox",
    "/history <query> — Search archived plain-text history",
  ].join("\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export class FeishuBridge {
  private readonly allowedOpenIds: ReadonlySet<string>;
  private readonly streamThrottleMs: number;
  private readonly maxDedupIds: number;
  private readonly report: (event: string, data?: Record<string, string | number | boolean>) => void;
  private readonly captureKnowledge: typeof knowledgeCapture;
  private readonly seenMessageIds = new Set<string>();
  private readonly turns = new Map<string, TurnPreviewState>();
  private readonly approvalCards = new Map<string, ApprovalCardState>();
  private readonly questionCards = new Map<string, QuestionCardState>();
  private readonly activeReactions = new Map<string, { messageId: string; reactionId: string }>();
  private readonly lastInboundMessageId = new Map<string, string>();
  private readonly pendingAttachments = new Map<string, GroupAttachment[]>();
  private readonly attachmentsByMessageId = new Map<string, GroupAttachment>();
  private readonly groupMessageChains = new Map<string, Promise<void>>();
  private botOpenIdQuery?: Promise<string | undefined>;
  private readonly unsubscribe: () => void;

  constructor(
    private readonly manager: BridgeSessionManager,
    private readonly feishu: FeishuClient,
    options: FeishuBridgeOptions,
  ) {
    this.allowedOpenIds = options.allowedOpenIds;
    this.streamThrottleMs = options.streamThrottleMs ?? DEFAULT_STREAM_THROTTLE_MS;
    this.maxDedupIds = options.maxDedupIds ?? DEFAULT_MAX_DEDUP_IDS;
    this.report = options.onLog ?? ((event, data) => {
      const entry = { ts: new Date().toISOString(), event, ...(data ? { data } : {}) };
      console.error(redactSecrets(JSON.stringify(entry)));
    });
    this.captureKnowledge = options.captureKnowledge ?? knowledgeCapture;
    this.unsubscribe = this.manager.onEvent(event => {
      void this.handleBridgeEvent(event);
    });
  }

  dispose(): void {
    this.unsubscribe();
    for (const turn of this.turns.values()) {
      if (turn.timer) clearTimeout(turn.timer);
    }
    this.turns.clear();
    for (const chatKey of [...this.activeReactions.keys()]) {
      void this.clearTurnReaction(chatKey);
    }
    this.pendingAttachments.clear();
    this.attachmentsByMessageId.clear();
    this.groupMessageChains.clear();
  }

  private async removeReactionSafely(messageId: string, reactionId: string): Promise<void> {
    if (!this.feishu.removeReaction) return;
    try {
      await this.feishu.removeReaction(messageId, reactionId);
    } catch (err) {
      this.report("feishu_reaction_failed", errorLogData(err));
    }
  }

  private clearTurnReaction(chatKey: string): Promise<void> {
    const rec = this.activeReactions.get(chatKey);
    if (!rec) return Promise.resolve();
    this.activeReactions.delete(chatKey);
    return this.removeReactionSafely(rec.messageId, rec.reactionId);
  }

  private async addTurnReaction(chatKey: string, state: TurnPreviewState, messageId: string): Promise<void> {
    if (!this.feishu.addReaction) return;
    let reactionId: string | undefined;
    try {
      reactionId = await this.feishu.addReaction(messageId, "Typing");
    } catch (err) {
      this.report("feishu_reaction_failed", errorLogData(err));
      return;
    }
    if (!reactionId) return;
    // If turn-end or dispose already superseded this turn before addReaction resolved, clean up immediately.
    if (this.turns.get(chatKey) !== state) {
      await this.removeReactionSafely(messageId, reactionId);
      return;
    }
    const previous = this.activeReactions.get(chatKey);
    this.activeReactions.set(chatKey, { messageId, reactionId });
    if (previous) {
      await this.removeReactionSafely(previous.messageId, previous.reactionId);
    }
  }

  private isAllowed(openId: string | undefined): boolean {
    return typeof openId === "string" && openId.length > 0 && this.allowedOpenIds.has(openId);
  }

  private recordMessageId(messageId: string): boolean {
    if (this.seenMessageIds.has(messageId)) return false;
    this.seenMessageIds.add(messageId);
    if (this.seenMessageIds.size > this.maxDedupIds) {
      const oldest = this.seenMessageIds.values().next().value;
      if (oldest !== undefined) this.seenMessageIds.delete(oldest);
    }
    return true;
  }

  private async safeSendText(chatId: string, text: string, replyToMessageId?: string): Promise<void> {
    const safe = redactSecrets(truncateText(text));
    if (!safe.trim()) return;
    await this.feishu.sendText(chatId, safe, replyToMessageId);
  }

  private enqueueTurnSend(state: TurnPreviewState, text: string): Promise<void> {
    const safe = redactSecrets(truncateText(text));
    if (!safe.trim() || safe === state.lastSentText) {
      return state.sendChain;
    }
    state.lastSentText = safe;
    state.lastSentAt = Date.now();
    state.sendChain = state.sendChain
      .then(async () => {
        if (!state.messageId) {
          state.messageId = await this.feishu.sendText(state.chatId, safe, state.replyToMessageId);
        } else {
          await this.feishu.updateText(state.messageId, safe);
        }
      })
      .catch(err => {
        this.report("feishu_send_failed", errorLogData(err));
      });
    return state.sendChain;
  }

  private scheduleStreamFlush(chatKey: string, state: TurnPreviewState): void {
    const elapsed = Date.now() - state.lastSentAt;
    if (elapsed >= this.streamThrottleMs) {
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = undefined;
      }
      void this.enqueueTurnSend(state, state.latestText);
      return;
    }
    if (state.timer) return;
    const waitMs = Math.max(0, this.streamThrottleMs - elapsed);
    state.timer = setTimeout(() => {
      state.timer = undefined;
      if (this.turns.get(chatKey) !== state) return;
      void this.enqueueTurnSend(state, state.latestText);
    }, waitMs);
    state.timer.unref?.();
  }

  private async handleBridgeEvent(event: BridgeEvent): Promise<void> {
    switch (event.kind) {
      case "turn-start": {
        const target = parseFeishuChatKey(event.chatKey);
        if (!target) return;
        const previous = this.turns.get(event.chatKey);
        if (previous?.timer) clearTimeout(previous.timer);
        void this.clearTurnReaction(event.chatKey);
        const replyToMessageId = this.lastInboundMessageId.get(event.chatKey);
        const state: TurnPreviewState = {
          chatId: target.chatId,
          replyToMessageId,
          lastSentText: "",
          lastSentAt: 0,
          latestText: "",
          sendChain: Promise.resolve(),
        };
        this.turns.set(event.chatKey, state);
        if (replyToMessageId) {
          void this.addTurnReaction(event.chatKey, state, replyToMessageId);
        }
        return;
      }
      case "turn-update": {
        const state = this.turns.get(event.chatKey);
        if (!state) return;
        const preview = turnText(event.turn, true);
        if (!preview.trim()) return;
        state.latestText = preview;
        this.scheduleStreamFlush(event.chatKey, state);
        return;
      }
      case "turn-end": {
        const target = parseFeishuChatKey(event.chatKey);
        if (!target) return;
        const state = this.turns.get(event.chatKey) ?? {
          chatId: target.chatId,
          replyToMessageId: this.lastInboundMessageId.get(event.chatKey),
          lastSentText: "",
          lastSentAt: 0,
          latestText: "",
          sendChain: Promise.resolve(),
        };
        if (state.timer) {
          clearTimeout(state.timer);
          state.timer = undefined;
        }
        this.turns.delete(event.chatKey);
        void this.clearTurnReaction(event.chatKey);

        const parsed = parseAgentOutput(turnText(event.turn));
        let finalText = redactSecrets(parsed.outbound.text.trim());
        if (!finalText) {
          if (event.outcome === "cancelled") finalText = "[Cancelled]";
          else if (event.outcome === "failed") finalText = "[Request failed]";
        }
        if (finalText) {
          await this.enqueueTurnSend(state, finalText);
        }

        for (const req of parsed.outbound.requests) {
          let file: OutboundFile;
          try {
            file = this.manager.prepareOutboundFile(event.chatKey, req.rawPath, req.caption);
          } catch (error) {
            const label = error instanceof OutboundFileError ? `${error.label} (${error.code})` : "file";
            await this.safeSendText(
              state.chatId,
              `Unable to send file: ${label}`,
              state.replyToMessageId,
            ).catch(err => this.report("feishu_send_failed", errorLogData(err)));
            continue;
          }
          try {
            await this.feishu.sendFile(state.chatId, file, state.replyToMessageId);
          } catch {
            await this.safeSendText(
              state.chatId,
              `Failed to deliver file: ${file.filename}`,
              state.replyToMessageId,
            ).catch(err => this.report("feishu_send_failed", errorLogData(err)));
          }
        }
        return;
      }
      case "approval": {
        const target = parseFeishuChatKey(event.chatKey);
        if (!target) return;
        const card = buildApprovalCard(event.chatKey, event.approval, false);
        try {
          const messageId = await this.feishu.sendCard(
            target.chatId,
            card,
            this.lastInboundMessageId.get(event.chatKey),
          );
          this.approvalCards.set(event.approval.token, { messageId, chatId: target.chatId });
        } catch (err) {
          this.report("feishu_card_send_failed", errorLogData(err));
        }
        return;
      }
      case "approval-end": {
        const cardState = this.approvalCards.get(event.approval.token);
        if (!cardState) return;
        this.approvalCards.delete(event.approval.token);
        try {
          await this.feishu.updateCard(
            cardState.messageId,
            buildApprovalCard(event.chatKey, event.approval, true),
          );
        } catch (err) {
          this.report("feishu_card_update_failed", errorLogData(err));
        }
        return;
      }
      case "question": {
        const target = parseFeishuChatKey(event.chatKey);
        if (!target) return;
        const card = buildQuestionCard(event.chatKey, event.question, false);
        try {
          const messageId = await this.feishu.sendCard(
            target.chatId,
            card,
            this.lastInboundMessageId.get(event.chatKey),
          );
          this.questionCards.set(event.question.token, { messageId, chatId: target.chatId });
        } catch (err) {
          this.report("feishu_card_send_failed", errorLogData(err));
        }
        return;
      }
      case "question-update": {
        const cardState = this.questionCards.get(event.question.token);
        if (!cardState) return;
        try {
          await this.feishu.updateCard(
            cardState.messageId,
            buildQuestionCard(event.chatKey, event.question, false),
          );
        } catch (err) {
          this.report("feishu_card_update_failed", errorLogData(err));
        }
        return;
      }
      case "question-end": {
        const cardState = this.questionCards.get(event.question.token);
        if (!cardState) return;
        this.questionCards.delete(event.question.token);
        try {
          await this.feishu.updateCard(
            cardState.messageId,
            buildQuestionCard(event.chatKey, event.question, true),
          );
        } catch (err) {
          this.report("feishu_card_update_failed", errorLogData(err));
        }
        return;
      }
      case "async-output": {
        const target = parseFeishuChatKey(event.chatKey);
        if (!target) return;
        const parsed = parseAgentOutput(event.text);
        await this.safeSendText(target.chatId, parsed.outbound.text).catch(err =>
          this.report("feishu_send_failed", errorLogData(err)),
        );
        return;
      }
      case "notice": {
        const target = parseFeishuChatKey(event.chatKey);
        if (!target) return;
        await this.safeSendText(target.chatId, formatNotice(event.code, event.values)).catch(err =>
          this.report("feishu_send_failed", errorLogData(err)),
        );
        return;
      }
      default:
        return;
    }
  }

  async handleMessage(message: FeishuInboundMessage): Promise<void> {
    if (!this.isAllowed(message.senderOpenId)) {
      this.report("feishu_unauthorized_sender", message.senderOpenId ? { openId: message.senderOpenId } : undefined);
      return;
    }
    if (!message.messageId || !this.recordMessageId(message.messageId)) {
      return;
    }

    const threadId = message.threadId;
    let chatKey: string;
    try {
      chatKey = encodeFeishuChatKey(message.chatId, threadId);
    } catch {
      this.report("feishu_invalid_chat_id");
      return;
    }

    if (message.chatType !== "group") {
      await this.processMessage(chatKey, message);
      return;
    }

    // WS callbacks can overlap. A following question must wait for preceding downloads,
    // including replies whose thread gives them a different chatKey in the same group.
    const previous = this.groupMessageChains.get(message.chatId) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(() => this.processMessage(chatKey, message));
    this.groupMessageChains.set(message.chatId, current);
    try {
      await current;
    } finally {
      if (this.groupMessageChains.get(message.chatId) === current) {
        this.groupMessageChains.delete(message.chatId);
      }
    }
  }

  private async isBotMentioned(message: FeishuInboundMessage): Promise<boolean> {
    this.botOpenIdQuery ??= Promise.resolve()
      .then(() => this.feishu.getBotOpenId?.())
      .catch(() => {
        this.report("feishu_bot_identity_unavailable");
        return undefined;
      });
    const botOpenId = await this.botOpenIdQuery;
    return botOpenId
      ? Boolean(message.mentions?.some(mention => mention.openId === botOpenId))
      : Boolean(message.mentions?.length);
  }

  private pruneAttachments(now = Date.now()): void {
    for (const [messageId, attachment] of this.attachmentsByMessageId) {
      if (now - attachment.savedAt >= ATTACHMENT_TTL_MS) this.attachmentsByMessageId.delete(messageId);
    }
    while (this.attachmentsByMessageId.size > MAX_ATTACHMENT_MESSAGE_IDS) {
      const oldest = this.attachmentsByMessageId.keys().next().value!;
      this.attachmentsByMessageId.delete(oldest);
    }
    for (const [chatKey, attachments] of this.pendingAttachments) {
      const retained = attachments.filter(item => this.attachmentsByMessageId.has(item.messageId))
        .slice(-MAX_PENDING_ATTACHMENTS);
      if (retained.length) this.pendingAttachments.set(chatKey, retained);
      else this.pendingAttachments.delete(chatKey);
    }
  }

  private async resolveQuotedAttachment(chatKey: string, message: FeishuInboundMessage): Promise<GroupAttachment | undefined> {
    this.pruneAttachments();
    const referenceIds = [...new Set([message.parentId, message.rootId].filter((id): id is string => Boolean(id)))];
    // Prefer an existing local reference before making any API calls.
    for (const referenceId of referenceIds) {
      const cached = this.attachmentsByMessageId.get(referenceId);
      if (cached?.chatId === message.chatId) return cached;
    }
    for (const referenceId of referenceIds) {
      // A known attachment from another chat must never be reused or downloaded here.
      if (this.attachmentsByMessageId.has(referenceId)) continue;
      try {
        const quoted = await this.feishu.getMessage?.(referenceId);
        if (!quoted || (quoted.chatId && quoted.chatId !== message.chatId)) continue;
        if (quoted.messageType !== "file" && quoted.messageType !== "image") continue;
        const kind = quoted.messageType;
        const parsed = safeJsonParse<ParsedFileContent & ParsedImageContent>(quoted.content);
        const fileKey = (kind === "image" ? parsed?.image_key : parsed?.file_key)?.trim();
        if (!fileKey) continue;
        const filename = kind === "image" ? `${fileKey}.png` : parsed?.file_name?.trim() || `${fileKey}.bin`;
        const mimeType = kind === "image" ? inferImageMimeType(filename) : inferFileMimeType(filename);
        const data = await this.feishu.downloadMessageResource(quoted.messageId, fileKey, kind);
        const savedPath = saveUpload(this.manager.outboundBaseCwd(chatKey), filename, data, CORE_UPLOAD_DIR_NAME);
        const attachment: GroupAttachment = {
          savedPath, filename, mimeType, messageId: quoted.messageId, kind,
          savedAt: Date.now(), chatKey, chatId: message.chatId,
        };
        this.attachmentsByMessageId.set(quoted.messageId, attachment);
        // Keep the lookup ID too, in case the API returned a canonical message ID.
        this.attachmentsByMessageId.set(referenceId, attachment);
        this.pruneAttachments();
        this.report("feishu_quoted_attachment_saved", { messageType: kind, chatKey: redactSecrets(chatKey) });
        return attachment;
      } catch (err) {
        this.report("feishu_quoted_message_fetch_failed", errorLogData(err));
      }
    }
    return undefined;
  }

  private consumeGroupAttachments(chatKey: string, referenced?: GroupAttachment): GroupAttachment[] {
    const pending = (this.pendingAttachments.get(chatKey) ?? []).filter(item => item !== referenced);
    const attachments = [
      ...(referenced ? [referenced] : []),
      ...pending.slice(-(MAX_PENDING_ATTACHMENTS - (referenced ? 1 : 0))),
    ];
    const consumed = new Set(attachments.map(item => item.messageId));
    for (const key of new Set(attachments.map(item => item.chatKey))) {
      const remaining = (this.pendingAttachments.get(key) ?? []).filter(item => !consumed.has(item.messageId));
      if (remaining.length) this.pendingAttachments.set(key, remaining);
      else this.pendingAttachments.delete(key);
    }
    // Keep bounded message references so an explicit later reply can reuse a consumed file.
    return attachments;
  }

  private async processMessage(chatKey: string, message: FeishuInboundMessage): Promise<void> {
    const isGroup = message.chatType === "group";
    let canReply = !isGroup;
    try {
      if (isGroup) this.pruneAttachments();
      if (message.messageType === "file" || message.messageType === "image") {
        const kind = message.messageType;
        const parsed = safeJsonParse<ParsedFileContent & ParsedImageContent>(message.content);
        const fileKey = (kind === "image" ? parsed?.image_key : parsed?.file_key)?.trim();
        if (!fileKey) return;
        const filename = kind === "image" ? `${fileKey}.png` : parsed?.file_name?.trim() || `${fileKey}.bin`;
        const mimeType = kind === "image" ? inferImageMimeType(filename) : inferFileMimeType(filename);
        const data = await this.feishu.downloadMessageResource(message.messageId, fileKey, kind);

        if (isGroup) {
          const savedPath = saveUpload(this.manager.outboundBaseCwd(chatKey), filename, data, CORE_UPLOAD_DIR_NAME);
          const attachment: GroupAttachment = {
            savedPath, filename, mimeType, messageId: message.messageId, kind,
            savedAt: Date.now(), chatKey, chatId: message.chatId,
          };
          this.attachmentsByMessageId.set(message.messageId, attachment);
          this.pendingAttachments.set(chatKey, [...(this.pendingAttachments.get(chatKey) ?? []), attachment]);
          this.pruneAttachments();
          this.report("feishu_group_attachment_saved", { messageType: kind, chatKey: redactSecrets(chatKey) });
          return;
        }

        this.lastInboundMessageId.set(chatKey, message.messageId);
        const batch: InboundBatch = kind === "image"
          ? {
            images: [{ data, mimeType }], documents: [],
            text: `Saved attachment: ${saveUpload(this.manager.outboundBaseCwd(chatKey), filename, data, CORE_UPLOAD_DIR_NAME)}`,
          }
          // Core submitBatch saves documents itself; do not save the same file twice.
          : { images: [], documents: [{ data, name: filename, mimeType }] };
        await this.manager.submitBatch(chatKey, batch);
        return;
      }

      if (message.messageType !== "text") {
        this.report("feishu_unsupported_message_type", {
          messageType: redactSecrets(message.messageType),
          chatType: redactSecrets(message.chatType ?? "unknown"),
        });
      }
      canReply = !isGroup || await this.isBotMentioned(message);
      if (!canReply) return;
      this.lastInboundMessageId.set(chatKey, message.messageId);

      if (message.messageType === "text") {
        const parsed = safeJsonParse<ParsedTextContent>(message.content);
        const text = stripMentions(parsed?.text ?? "", message.mentions);
        if (!text) return;
        await this.handleTextMessage(chatKey, message.chatId, message.messageId, text, message);
        return;
      }

      await this.safeSendText(message.chatId, `Unsupported message type: ${message.messageType}`, message.messageId);
    } catch (err) {
      const code = isRecord(err) && (typeof err.code === "string" || typeof err.code === "number")
        ? String(err.code)
        : undefined;
      if (code === "turnBusy") {
        this.report("feishu_turn_busy", errorLogData(err));
        if (canReply) {
          await this.safeSendText(
            message.chatId,
            "正在处理上一条消息，请稍候再发。",
            message.messageId,
          ).catch(() => {});
        }
        return;
      }
      this.report("feishu_message_failed", errorLogData(err));
      if (canReply) {
        await this.safeSendText(message.chatId, "Sorry, failed to process your message.", message.messageId)
          .catch(() => {});
      }
    }
  }

  private async handleTextMessage(
    chatKey: string,
    chatId: string,
    messageId: string,
    text: string,
    message: FeishuInboundMessage,
  ): Promise<void> {
    if (text.startsWith("/")) {
      const handled = await this.handleCommand(chatKey, chatId, messageId, text);
      if (handled) return;
    }

    if (this.manager.hasPendingTextQuestion(chatKey)) {
      await this.manager.answerQuestionText(chatKey, text);
      return;
    }

    const referenced = await this.resolveQuotedAttachment(chatKey, message);
    const attachments = message.chatType === "group"
      ? this.consumeGroupAttachments(chatKey, referenced)
      : referenced ? [referenced] : [];
    if (attachments.length) {
      const paths = attachments.map(item => `- ${JSON.stringify(item.filename)}: ${item.savedPath}`);
      text = `[Attached group file(s) saved locally:]\n${paths.join("\n")}\n\n${text}`;
    }
    await this.manager.prompt(chatKey, text);
  }

  private async handleCommand(
    chatKey: string,
    chatId: string,
    messageId: string,
    text: string,
  ): Promise<boolean> {
    const match = /^\/([a-zA-Z]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
    if (!match) return false;
    const command = match[1]!.toLowerCase();
    const arg = (match[2] ?? "").trim();

    switch (command) {
      case "help": {
        await this.safeSendText(chatId, formatHelp(this.manager.locale(chatKey)), messageId);
        return true;
      }
      case "new": {
        await this.manager.newSession(chatKey, arg || undefined);
        await this.safeSendText(
          chatId,
          arg ? `Started new session in ${arg}.` : "Started new session.",
          messageId,
        );
        return true;
      }
      case "cancel": {
        const cancelled = await this.manager.cancel(chatKey);
        await this.safeSendText(chatId, cancelled ? "Cancelled current turn." : "No active turn to cancel.", messageId);
        return true;
      }
      case "status": {
        const snap = this.manager.snapshot(chatKey);
        const mode = snap.options.find(o => o.id === "mode")?.currentValue ?? snap.state.preferredMode ?? "default";
        const model = snap.options.find(o => o.id === "model")?.currentValue ?? "(default)";
        const lines = [
          `Status: ${snap.sessionStatus}`,
          `CWD: ${snap.state.activeSessionCwd ?? snap.state.defaultCwd}`,
          `Mode: ${mode}`,
          `Model: ${model}`,
          `Active turn: ${snap.turn ? "yes" : "no"}`,
        ];
        await this.safeSendText(chatId, lines.join("\n"), messageId);
        return true;
      }
      case "mode": {
        if (!arg) {
          const snap = this.manager.snapshot(chatKey);
          const current = snap.options.find(o => o.id === "mode")?.currentValue ?? snap.state.preferredMode ?? "default";
          await this.safeSendText(chatId, `Current mode: ${current}\nUsage: /mode [default|auto|plan]`, messageId);
          return true;
        }
        const normalized = arg.toLowerCase();
        if (!isApprovalMode(normalized)) {
          await this.safeSendText(chatId, "Invalid mode. Use: default, auto, or plan.", messageId);
          return true;
        }
        await this.manager.setConfig(chatKey, "mode", normalized);
        await this.safeSendText(chatId, `Mode set to: ${normalized}`, messageId);
        return true;
      }
      case "note": {
        if (!arg) {
          await this.safeSendText(chatId, "Usage: /note <text>", messageId);
          return true;
        }
        const result = this.captureKnowledge(this.manager.memoryOptions(), { content: arg, mode: "append" });
        const reply =
          result.kind === "ok"
            ? `Saved note to ${result.path}`
            : `Capture failed: ${result.message}`;
        await this.safeSendText(chatId, reply, messageId);
        return true;
      }
      case "history": {
        if (!arg) {
          await this.safeSendText(chatId, "Usage: /history <query>", messageId);
          return true;
        }
        const result = queryHistory(this.manager.memoryOptions(), { query: arg, limit: 5 });
        if (result.kind !== "ok") {
          await this.safeSendText(chatId, `History query failed: ${result.error}`, messageId);
          return true;
        }
        const messages = result.messages ?? [];
        if (messages.length === 0) {
          await this.safeSendText(chatId, "No matching history entries found.", messageId);
          return true;
        }
        const formatted = messages.map(
          item => `[${item.ts}] (${item.role}) ${truncateText(item.text, 240)}`,
        );
        await this.safeSendText(chatId, formatted.join("\n\n"), messageId);
        return true;
      }
      default:
        return false;
    }
  }

  async handleCardAction(action: FeishuCardAction): Promise<FeishuCardActionResponse> {
    if (!this.isAllowed(action.operatorOpenId)) {
      this.report("feishu_unauthorized_card_action", action.operatorOpenId ? { openId: action.operatorOpenId } : undefined);
      return { toast: { type: "error", content: "Unauthorized" } };
    }
    if (!isRecord(action.value)) {
      return { toast: { type: "warning", content: "Invalid card action" } };
    }
    const { kind, chatKey, token } = action.value;
    if (typeof chatKey !== "string" || typeof token !== "string" || !parseFeishuChatKey(chatKey)) {
      return { toast: { type: "warning", content: "Invalid card target" } };
    }

    if (kind === "approval") {
      const index = action.value.index;
      if (typeof index !== "number" || !Number.isInteger(index)) {
        return { toast: { type: "warning", content: "Invalid approval option" } };
      }
      const ok = await this.manager.approve(chatKey, token, index);
      return ok
        ? { toast: { type: "success", content: "Approval recorded" } }
        : { toast: { type: "warning", content: "Approval expired" } };
    }

    if (kind === "question") {
      const qAction = action.value.action;
      if (typeof qAction !== "string" || !qAction) {
        return { toast: { type: "warning", content: "Invalid question action" } };
      }
      const result = await this.manager.answerQuestion(chatKey, token, qAction, action.eventId ?? action.token);
      switch (result) {
        case "submitted":
          return { toast: { type: "success", content: "Answer submitted" } };
        case "updated":
          return { toast: { type: "info", content: "Selection updated" } };
        case "expired":
          return { toast: { type: "warning", content: "Question expired" } };
        default:
          return { toast: { type: "warning", content: "Invalid selection" } };
      }
    }

    return { toast: { type: "warning", content: "Unknown card action" } };
  }
}
