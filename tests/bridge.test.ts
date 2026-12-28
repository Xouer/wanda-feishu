import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import {
  CORE_UPLOAD_DIR_NAME,
  OutboundFileError,
  registerSecret,
  type ActiveTurn,
  type BridgeEvent,
  type InboundBatch,
  type OutboundFile,
  type PendingApproval,
  type PendingQuestion,
} from "wanda/core";
import { FeishuBridge, type BridgeSessionManager } from "../src/bridge.js";
import type { FeishuCard, FeishuClient } from "../src/feishu-client.js";

function makeTurn(text: string): ActiveTurn {
  return {
    replayRisk: false,
    hadToolCalls: false,
    turnId: "turn-1",
    sessionId: "sess-1",
    inFlightPrompts: new Set(),
    steerCount: 0,
    canceling: false,
    substantiveProgress: true,
    thoughtChars: 0,
    currentSegmentText: text,
    completedSegments: [],
    completedTools: 0,
    failedTools: 0,
    cancelledTools: 0,
    launchedAgents: 0,
    usedSkills: new Set(),
    explicitSkills: new Set(),
    activeTools: new Map(),
    pendingApprovals: new Set(),
    pendingQuestions: new Set(),
    startedAt: Date.now(),
    lastActivityAt: Date.now(),
  };
}

interface MockHarness {
  bridge: FeishuBridge;
  sentTexts: Array<{ id: string; chatId: string; text: string; replyTo?: string }>;
  updatedTexts: Array<{ id: string; text: string }>;
  sentCards: Array<{ id: string; chatId: string; card: FeishuCard; replyTo?: string }>;
  updatedCards: Array<{ id: string; card: FeishuCard }>;
  sentFiles: Array<{ chatId: string; file: OutboundFile; replyTo?: string }>;
  prompts: Array<{ chatKey: string; text: string }>;
  batches: Array<{ chatKey: string; batch: InboundBatch }>;
  approvals: Array<{ chatKey: string; token: string; index: number }>;
  questionAnswers: Array<{ chatKey: string; token: string; action: string; callbackId?: string }>;
  textAnswers: Array<{ chatKey: string; text: string }>;
  newSessions: Array<{ chatKey: string; cwd?: string }>;
  cancels: string[];
  modeChanges: Array<{ chatKey: string; id: string; value: string }>;
  emit: (event: BridgeEvent) => void;
  setPendingTextQuestion: (value: boolean) => void;
  setPrepareFile: (fn: (chatKey: string, rawPath: string, caption?: string) => OutboundFile) => void;
  setSendFileError: (err: Error | undefined) => void;
  setDownloadBuffer: (buf: Buffer) => void;
  capturedNotes: Array<{ content: string; mode?: string }>;
  logs: string[];
  cleanup: () => void;
}

function createHarness(options: { streamThrottleMs?: number; maxDedupIds?: number } = {}): MockHarness {
  const root = mkdtempSync(join(tmpdir(), "wanda-feishu-bridge-"));
  const defaultCwd = join(root, "workspace");
  const knowledgeRoot = join(root, "knowledge");
  const stateFile = join(root, "state", "state.json");
  let nextId = 1;
  let listener: ((event: BridgeEvent) => void) | undefined;
  let pendingTextQuestion = false;
  let downloadBuffer: Buffer = Buffer.from("sample-binary-data");
  let sendFileError: Error | undefined;
  let prepareFile = (_chatKey: string, rawPath: string, caption?: string): OutboundFile => ({
    kind: "document",
    filename: basename(rawPath),
    data: Buffer.from("file-content"),
    ...(caption ? { caption } : {}),
  });

  const sentTexts: MockHarness["sentTexts"] = [];
  const updatedTexts: MockHarness["updatedTexts"] = [];
  const sentCards: MockHarness["sentCards"] = [];
  const updatedCards: MockHarness["updatedCards"] = [];
  const sentFiles: MockHarness["sentFiles"] = [];
  const prompts: MockHarness["prompts"] = [];
  const batches: MockHarness["batches"] = [];
  const approvals: MockHarness["approvals"] = [];
  const questionAnswers: MockHarness["questionAnswers"] = [];
  const textAnswers: MockHarness["textAnswers"] = [];
  const newSessions: MockHarness["newSessions"] = [];
  const cancels: string[] = [];
  const modeChanges: MockHarness["modeChanges"] = [];
  const capturedNotes: MockHarness["capturedNotes"] = [];
  const logs: string[] = [];

  const feishu: FeishuClient = {
    async sendText(chatId, text, replyTo) {
      const id = `msg-${nextId++}`;
      sentTexts.push({ id, chatId, text, replyTo });
      return id;
    },
    async updateText(id, text) {
      updatedTexts.push({ id, text });
    },
    async sendCard(chatId, card, replyTo) {
      const id = `card-${nextId++}`;
      sentCards.push({ id, chatId, card, replyTo });
      return id;
    },
    async updateCard(id, card) {
      updatedCards.push({ id, card });
    },
    async downloadMessageResource() {
      return downloadBuffer;
    },
    async sendFile(chatId, file, replyTo) {
      if (sendFileError) throw sendFileError;
      sentFiles.push({ chatId, file, replyTo });
      return `file-msg-${nextId++}`;
    },
    async start() {},
    async stop() {},
  };

  const manager: BridgeSessionManager = {
    onEvent(handler) {
      listener = handler;
      return () => {
        listener = undefined;
      };
    },
    async prompt(chatKey, content) {
      prompts.push({ chatKey, text: typeof content === "string" ? content : JSON.stringify(content) });
    },
    async submitBatch(chatKey, batch) {
      batches.push({ chatKey, batch });
    },
    async cancel(chatKey) {
      cancels.push(chatKey);
      return true;
    },
    async newSession(chatKey, cwd) {
      newSessions.push({ chatKey, cwd });
    },
    async setConfig(chatKey, id, value) {
      modeChanges.push({ chatKey, id, value });
    },
    snapshot() {
      return {
        state: { defaultCwd, updatedAt: new Date().toISOString(), preferredMode: "default" },
        options: [{ id: "mode", name: "Mode", type: "select", currentValue: "default", options: [] }],
        version: 1,
        turn: undefined,
        loaded: true,
        sessionStatus: "running",
        contextUsage: undefined,
        lastTurnUsage: undefined,
        availableCommands: new Set(),
        availableCommandList: [],
      };
    },
    memoryOptions() {
      return {
        defaultCwd,
        knowledgeRoot,
        allowedRoots: [root],
        stateFile,
      };
    },
    outboundBaseCwd() {
      return defaultCwd;
    },
    prepareOutboundFile(chatKey, rawPath, caption) {
      return prepareFile(chatKey, rawPath, caption);
    },
    async approve(chatKey, token, index) {
      approvals.push({ chatKey, token, index });
      return true;
    },
    async answerQuestion(chatKey, token, action, callbackId) {
      questionAnswers.push({ chatKey, token, action, callbackId });
      return action.startsWith("t:") ? "updated" : "submitted";
    },
    hasPendingTextQuestion() {
      return pendingTextQuestion;
    },
    async answerQuestionText(chatKey, text) {
      textAnswers.push({ chatKey, text });
      return pendingTextQuestion;
    },
    locale() {
      return "en";
    },
  };

  // Ensure defaultCwd and knowledgeRoot exist for saveUpload / knowledgeCapture tests.
  mkdirSync(defaultCwd, { recursive: true });
  mkdirSync(knowledgeRoot, { recursive: true });

  const bridge = new FeishuBridge(manager, feishu, {
    allowedOpenIds: new Set(["ou_allowed"]),
    streamThrottleMs: options.streamThrottleMs ?? 50,
    maxDedupIds: options.maxDedupIds ?? 100,
    onLog: event => logs.push(event),
    // wanda/core's knowledgeCapture relies on POSIX within() separator checks;
    // inject a fake capture handler in unit tests so Windows runs stay deterministic.
    captureKnowledge: (_opts, input) => {
      const parsed = input as { content: string; mode?: "note" | "append" };
      capturedNotes.push(parsed);
      return {
        kind: "ok",
        path: "inbox/2026-12-27-captures.md",
        mode: parsed.mode ?? "append",
        created: true,
        inbox: "inbox",
        inboxSource: "created_default",
        bytes: Buffer.byteLength(parsed.content),
      };
    },
  });

  return {
    bridge,
    sentTexts,
    updatedTexts,
    sentCards,
    updatedCards,
    sentFiles,
    prompts,
    batches,
    approvals,
    questionAnswers,
    textAnswers,
    newSessions,
    cancels,
    modeChanges,
    capturedNotes,
    logs,
    emit: event => listener?.(event),
    setPendingTextQuestion: value => {
      pendingTextQuestion = value;
    },
    setPrepareFile: fn => {
      prepareFile = fn;
    },
    setSendFileError: err => {
      sendFileError = err;
    },
    setDownloadBuffer: buf => {
      downloadBuffer = buf;
    },
    cleanup: () => {
      bridge.dispose();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("rejects unauthorized senders fail-closed for messages and card actions", async () => {
  const h = createHarness();
  try {
    await h.bridge.handleMessage({
      messageId: "m1",
      chatId: "oc_1",
      senderOpenId: "ou_intruder",
      messageType: "text",
      content: JSON.stringify({ text: "hello" }),
    });
    assert.equal(h.prompts.length, 0);
    assert.equal(h.sentTexts.length, 0);
    assert.ok(h.logs.includes("feishu_unauthorized_sender"));

    const res = await h.bridge.handleCardAction({
      operatorOpenId: "ou_intruder",
      value: { kind: "approval", chatKey: "feishu:oc_1", token: "tok1", index: 0 },
    });
    assert.equal(res.toast?.type, "error");
    assert.equal(h.approvals.length, 0);
  } finally {
    h.cleanup();
  }
});

test("deduplicates repeated message_id deliveries", async () => {
  const h = createHarness();
  try {
    const msg = {
      messageId: "m_dup",
      chatId: "oc_1",
      senderOpenId: "ou_allowed",
      messageType: "text",
      content: JSON.stringify({ text: "hi" }),
    };
    await h.bridge.handleMessage(msg);
    await h.bridge.handleMessage(msg);
    assert.equal(h.prompts.length, 1);
    assert.equal(h.prompts[0]!.chatKey, "feishu:oc_1");
  } finally {
    h.cleanup();
  }
});

test("handles /help, /new, /cancel, /mode, /note commands", async () => {
  const h = createHarness();
  try {
    const send = (id: string, text: string) =>
      h.bridge.handleMessage({
        messageId: id,
        chatId: "oc_cmd",
        senderOpenId: "ou_allowed",
        messageType: "text",
        content: JSON.stringify({ text }),
      });

    await send("m1", "/help");
    assert.match(h.sentTexts[0]!.text, /\/note/);

    await send("m2", "/new /tmp/project");
    assert.deepEqual(h.newSessions, [{ chatKey: "feishu:oc_cmd", cwd: "/tmp/project" }]);

    await send("m3", "/cancel");
    assert.deepEqual(h.cancels, ["feishu:oc_cmd"]);

    await send("m4", "/mode plan");
    assert.deepEqual(h.modeChanges, [{ chatKey: "feishu:oc_cmd", id: "mode", value: "plan" }]);

    await send("m5", "/mode bogus");
    assert.match(h.sentTexts.at(-1)!.text, /Invalid mode/);

    await send("m6", "/note Buy milk tomorrow");
    assert.deepEqual(h.capturedNotes, [{ content: "Buy milk tomorrow", mode: "append" }]);
    assert.match(h.sentTexts.at(-1)!.text, /Saved note to inbox\/2026-12-27-captures\.md/);
    assert.equal(h.prompts.length, 0);
  } finally {
    h.cleanup();
  }
});

test("throttles streaming updates, strips directives, and redacts secrets on turn-end", async () => {
  const h = createHarness({ streamThrottleMs: 40 });
  const secret = "sk-feishu-super-secret-value-42";
  registerSecret(secret);
  try {
    h.emit({ kind: "turn-start", chatKey: "feishu:oc_stream", turn: makeTurn("") });
    h.emit({ kind: "turn-update", chatKey: "feishu:oc_stream", turn: makeTurn("Hello") });
    h.emit({ kind: "turn-update", chatKey: "feishu:oc_stream", turn: makeTurn("Hello world") });
    await delay(10);
    // Only the initial chunk should have been sent within the throttle window.
    assert.equal(h.sentTexts.length, 1);
    assert.equal(h.updatedTexts.length, 0);

    await delay(60);
    assert.equal(h.updatedTexts.length, 1);
    assert.equal(h.updatedTexts[0]!.text, "Hello world");

    h.emit({
      kind: "turn-end",
      chatKey: "feishu:oc_stream",
      outcome: "completed",
      turn: makeTurn(`Final token=${secret}\n[[send-file: report.pdf | Summary]]`),
    });
    await delay(20);

    const lastUpdate = h.updatedTexts.at(-1)!;
    assert.equal(lastUpdate.text.includes(secret), false);
    assert.equal(lastUpdate.text.includes("[[send-file:"), false);
    assert.equal(h.sentFiles.length, 1);
    assert.equal(h.sentFiles[0]!.file.filename, "report.pdf");
    assert.equal(h.sentFiles[0]!.file.caption, "Summary");
  } finally {
    h.cleanup();
  }
});

test("degrades gracefully when outbound file preparation or delivery fails", async () => {
  const h = createHarness();
  try {
    h.setPrepareFile(() => {
      throw new OutboundFileError("blocked", "/etc/passwd");
    });
    h.emit({
      kind: "turn-end",
      chatKey: "feishu:oc_file",
      outcome: "completed",
      turn: makeTurn("Here you go\n[[send-file: /etc/passwd]]"),
    });
    await delay(20);
    assert.ok(h.sentTexts.some(item => item.text.includes("Unable to send file")));

    h.setPrepareFile((_k, rawPath) => ({ kind: "document", filename: basename(rawPath), data: Buffer.from("ok") }));
    h.setSendFileError(new Error("upload boom"));
    h.emit({
      kind: "turn-end",
      chatKey: "feishu:oc_file",
      outcome: "completed",
      turn: makeTurn("[[send-file: ok.txt]]"),
    });
    await delay(20);
    assert.ok(h.sentTexts.some(item => item.text.includes("Failed to deliver file: ok.txt")));
  } finally {
    h.cleanup();
  }
});

test("handles approval card lifecycle and button callback", async () => {
  const h = createHarness();
  try {
    const approval: PendingApproval = {
      token: "ap1",
      sessionId: "sess-1",
      chatId: "feishu:oc_ap",
      text: "Run command: ls",
      request: {
        sessionId: "sess-1",
        rpcId: 1,
        toolCall: { title: "Run command", rawInput: {} },
        options: [
          { optionId: "0", name: "Allow", kind: "allow_once" },
          { optionId: "1", name: "Deny", kind: "reject_once" },
        ],
      },
    };
    h.emit({ kind: "approval", chatKey: "feishu:oc_ap", approval });
    await delay(20);
    assert.equal(h.sentCards.length, 1);

    const callback = await h.bridge.handleCardAction({
      operatorOpenId: "ou_allowed",
      value: { kind: "approval", chatKey: "feishu:oc_ap", token: "ap1", index: 0 },
    });
    assert.equal(callback.toast?.type, "success");
    assert.deepEqual(h.approvals, [{ chatKey: "feishu:oc_ap", token: "ap1", index: 0 }]);

    h.emit({
      kind: "approval-end",
      chatKey: "feishu:oc_ap",
      approval: { ...approval, status: { code: "selected", value: "Allow" } },
    });
    await delay(20);
    assert.equal(h.updatedCards.length, 1);
  } finally {
    h.cleanup();
  }
});

test("handles question cards and plain-text question answers", async () => {
  const h = createHarness();
  try {
    const question: PendingQuestion = {
      token: "q1",
      chatId: "feishu:oc_q",
      sessionId: "sess-1",
      text: "Pick environments",
      selected: new Set(),
      seenCallbacks: new Set(),
      request: { rpcId: 2, sessionId: "sess-1", mode: "form", message: "Pick", requestedSchema: {} },
      form: {
        kind: "multiple",
        field: "envs",
        minItems: 1,
        maxItems: 2,
        options: [
          { value: "dev", label: "Dev" },
          { value: "prod", label: "Prod" },
        ],
      },
    };
    h.emit({ kind: "question", chatKey: "feishu:oc_q", question });
    await delay(20);
    assert.equal(h.sentCards.length, 1);

    const toggle = await h.bridge.handleCardAction({
      eventId: "ev-1",
      operatorOpenId: "ou_allowed",
      value: { kind: "question", chatKey: "feishu:oc_q", token: "q1", action: "t:0" },
    });
    assert.equal(toggle.toast?.type, "info");
    assert.deepEqual(h.questionAnswers[0], {
      chatKey: "feishu:oc_q",
      token: "q1",
      action: "t:0",
      callbackId: "ev-1",
    });

    h.emit({ kind: "question-update", chatKey: "feishu:oc_q", question: { ...question, selected: new Set([0]) } });
    await delay(20);
    assert.equal(h.updatedCards.length, 1);

    h.setPendingTextQuestion(true);
    await h.bridge.handleMessage({
      messageId: "m_text_ans",
      chatId: "oc_q",
      senderOpenId: "ou_allowed",
      messageType: "text",
      content: JSON.stringify({ text: "custom answer" }),
    });
    assert.deepEqual(h.textAnswers, [{ chatKey: "feishu:oc_q", text: "custom answer" }]);
    assert.equal(h.prompts.length, 0);
  } finally {
    h.cleanup();
  }
});

test("downloads inbound files via saveUpload into CORE_UPLOAD_DIR_NAME and calls submitBatch", async () => {
  const h = createHarness();
  try {
    h.setDownloadBuffer(Buffer.from("hello-attachment"));
    await h.bridge.handleMessage({
      messageId: "m_file",
      chatId: "oc_upload",
      senderOpenId: "ou_allowed",
      messageType: "file",
      content: JSON.stringify({ file_key: "file_v3_123", file_name: "notes.txt" }),
    });
    assert.equal(h.batches.length, 1);
    assert.equal(h.batches[0]!.batch.documents.length, 1);
    assert.equal(h.batches[0]!.batch.documents[0]!.name, "notes.txt");
    const text = h.batches[0]!.batch.text ?? "";
    assert.ok(text.includes(CORE_UPLOAD_DIR_NAME));
    const savedPath = text.replace("Saved attachment: ", "").trim();
    assert.equal(readFileSync(savedPath, "utf8"), "hello-attachment");
  } finally {
    h.cleanup();
  }
});
