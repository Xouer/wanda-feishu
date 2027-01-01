import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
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
import { LarkFeishuClient, type FeishuCard, type FeishuClient, type FeishuFetchedMessage, type FeishuInboundMessage } from "../src/feishu-client.js";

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
  defaultCwd: string;
  downloads: Array<{ messageId: string; fileKey: string; type: "image" | "file" }>;
  setDownloadHandler: (handler: (() => Promise<Buffer>) | undefined) => void;
  logEntries: Array<{ event: string; data?: Record<string, string | number | boolean> }>;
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

function createHarness(options: {
  streamThrottleMs?: number;
  maxDedupIds?: number;
  botOpenId?: string;
  getBotOpenId?: () => Promise<string | undefined>;
  getMessage?: FeishuClient["getMessage"];
} = {}): MockHarness {
  const root = mkdtempSync(join(tmpdir(), "wanda-feishu-bridge-"));
  const defaultCwd = join(root, "workspace");
  const knowledgeRoot = join(root, "knowledge");
  const stateFile = join(root, "state", "state.json");
  let nextId = 1;
  let listener: ((event: BridgeEvent) => void) | undefined;
  let pendingTextQuestion = false;
  let downloadBuffer: Buffer = Buffer.from("sample-binary-data");
  let sendFileError: Error | undefined;
  let downloadHandler: (() => Promise<Buffer>) | undefined;
  const downloads: MockHarness["downloads"] = [];
  const logEntries: MockHarness["logEntries"] = [];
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
    ...(options.getMessage ? { getMessage: options.getMessage } : {}),
    ...(options.botOpenId !== undefined || options.getBotOpenId ? {
      getBotOpenId: options.getBotOpenId ?? (async () => options.botOpenId),
    } : {}),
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
    async downloadMessageResource(messageId, fileKey, type) {
      downloads.push({ messageId, fileKey, type });
      return downloadHandler ? downloadHandler() : downloadBuffer;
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
    onLog: (event, data) => {
      logs.push(event);
      logEntries.push({ event, data });
    },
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
    defaultCwd,
    downloads,
    logEntries,
    setDownloadHandler: handler => { downloadHandler = handler; },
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

test("private files delegate a single save to core submitBatch without a duplicate bridge upload", async () => {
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
    assert.equal(h.batches[0]!.batch.documents[0]!.data.toString(), "hello-attachment");
    assert.equal(h.batches[0]!.batch.documents[0]!.mimeType, "text/plain");
    // The real core submitBatch persists documents; this stub must not observe an earlier bridge save.
    assert.equal(existsSync(join(h.defaultCwd, CORE_UPLOAD_DIR_NAME)), false);
    assert.equal(h.prompts.length, 0);
  } finally {
    h.cleanup();
  }
});

function groupText(messageId: string, overrides: Partial<FeishuInboundMessage> = {}): FeishuInboundMessage {
  return {
    messageId, chatId: "oc_group", chatType: "group", senderOpenId: "ou_allowed",
    messageType: "text", content: JSON.stringify({ text: "@_bot Summarize the attachment" }),
    mentions: [{ key: "@_bot", openId: "ou_bot" }],
    ...overrides,
  };
}

function groupAttachment(messageId: string, kind: "image" | "file" = "file",
  overrides: Partial<FeishuInboundMessage> = {}): FeishuInboundMessage {
  return groupText(messageId, {
    messageType: kind, mentions: undefined,
    content: JSON.stringify(kind === "file"
      ? { file_key: `key_${messageId}`, file_name: `${messageId}.txt` }
      : { image_key: `key_${messageId}` }),
    ...overrides,
  });
}

function uploadPaths(h: MockHarness): string[] {
  const directory = join(h.defaultCwd, CORE_UPLOAD_DIR_NAME);
  return readdirSync(directory).map(name => join(directory, name));
}

test("group chatter, commands and mentions of other people never prompt or reply", async () => {
  const h = createHarness({ botOpenId: "ou_bot" });
  try {
    h.setPendingTextQuestion(true);
    await h.bridge.handleMessage(groupText("chatter", { mentions: undefined }));
    await h.bridge.handleMessage(groupText("command", { mentions: undefined, content: JSON.stringify({ text: "/help" }) }));
    await h.bridge.handleMessage(groupText("other", { mentions: [{ key: "@_bot", openId: "ou_other" }] }));
    assert.equal(h.prompts.length, 0);
    assert.equal(h.textAnswers.length, 0);
    assert.equal(h.sentTexts.length, 0);
    assert.equal(h.batches.length, 0);
    assert.equal(h.downloads.length, 0);
    h.setPendingTextQuestion(false);
    await h.bridge.handleMessage(groupText("bot"));
    assert.deepEqual(h.prompts, [{ chatKey: "feishu:oc_group", text: "Summarize the attachment" }]);
  } finally { h.cleanup(); }
});

test("ignored chatter cannot redirect the reply target of an addressed group question", async () => {
  const h = createHarness({ botOpenId: "ou_bot" });
  try {
    await h.bridge.handleMessage(groupText("addressed"));
    await h.bridge.handleMessage(groupText("chatter", { mentions: undefined }));
    h.emit({ kind: "turn-start", chatKey: "feishu:oc_group", turn: makeTurn("") });
    h.emit({ kind: "turn-end", chatKey: "feishu:oc_group", outcome: "completed", turn: makeTurn("answer") });
    await delay(10);
    assert.equal(h.sentTexts[0]!.replyTo, "addressed");
  } finally { h.cleanup(); }
});

test("unknown bot identity falls back to any mention, but never unmentioned chatter", async () => {
  for (const getBotOpenId of [undefined, async () => undefined, async () => { throw new Error("lookup failed"); }]) {
    const h = createHarness({ getBotOpenId });
    try {
      await h.bridge.handleMessage(groupText("quiet", { mentions: [] }));
      await h.bridge.handleMessage(groupText("mentioned", { mentions: [{ key: "@_bot", openId: "ou_someone" }] }));
      assert.equal(h.prompts.length, 1);
      assert.equal(h.prompts[0]!.text, "Summarize the attachment");
      assert.equal(h.sentTexts.length, 0);
    } finally { h.cleanup(); }
  }
});

test("group files and images save silently and are consumed by the next bot question exactly once", async () => {
  const h = createHarness({ botOpenId: "ou_bot" });
  try {
    h.setDownloadBuffer(Buffer.from("group-attachment-body"));
    const file = groupAttachment("report");
    await h.bridge.handleMessage(file);
    await h.bridge.handleMessage(file); // Redelivery must not download or cache twice.
    await h.bridge.handleMessage(groupAttachment("photo", "image"));
    assert.deepEqual(h.downloads, [
      { messageId: "report", fileKey: "key_report", type: "file" },
      { messageId: "photo", fileKey: "key_photo", type: "image" },
    ]);
    const paths = uploadPaths(h);
    assert.equal(paths.length, 2);
    for (const path of paths) {
      assert.ok(isAbsolute(path));
      assert.equal(basename(dirname(path)), ".wanda-uploads");
      assert.equal(readFileSync(path, "utf8"), "group-attachment-body");
    }
    assert.equal(h.prompts.length, 0);
    assert.equal(h.batches.length, 0);
    assert.equal(h.sentTexts.length, 0);
    assert.equal(h.sentCards.length, 0);
    assert.deepEqual(h.logEntries.filter(entry => entry.event === "feishu_group_attachment_saved"), [
      { event: "feishu_group_attachment_saved", data: { messageType: "file", chatKey: "feishu:oc_group" } },
      { event: "feishu_group_attachment_saved", data: { messageType: "image", chatKey: "feishu:oc_group" } },
    ]);
    await h.bridge.handleMessage(groupText("ignore", { mentions: undefined }));
    await h.bridge.handleMessage(groupText("ignore-other", { mentions: [{ key: "@_bot", openId: "ou_other" }] }));
    await h.bridge.handleMessage(groupText("question"));
    assert.equal(h.prompts.length, 1);
    assert.ok(h.prompts[0]!.text.startsWith("[Attached group file(s) saved locally:]\n"));
    for (const path of paths) assert.ok(h.prompts[0]!.text.includes(path));
    assert.ok(h.prompts[0]!.text.endsWith("\n\nSummarize the attachment"));
    await h.bridge.handleMessage(groupText("next"));
    assert.equal(h.prompts[1]!.text, "Summarize the attachment");
  } finally { h.cleanup(); }
});

test("unauthorized or missing group senders cannot download, save or cache attachments", async () => {
  const h = createHarness({ botOpenId: "ou_bot" });
  try {
    for (const senderOpenId of ["ou_intruder", undefined]) {
      for (const kind of ["image", "file"] as const) {
        await h.bridge.handleMessage(groupAttachment(`${senderOpenId}-${kind}`, kind, { senderOpenId }));
      }
    }
    assert.equal(h.downloads.length, 0);
    assert.equal(existsSync(join(h.defaultCwd, CORE_UPLOAD_DIR_NAME)), false);
    assert.equal(h.sentTexts.length, 0);
    assert.equal(h.prompts.length, 0);
    assert.equal(h.batches.length, 0);
    await h.bridge.handleMessage(groupText("question"));
    assert.equal(h.prompts[0]!.text, "Summarize the attachment");
  } finally { h.cleanup(); }
});

test("a question arriving during a group download waits for its saved attachment", async () => {
  const h = createHarness({ botOpenId: "ou_bot" });
  let release!: (data: Buffer) => void;
  let started!: () => void;
  const downloading = new Promise<void>(resolve => { started = resolve; });
  const download = new Promise<Buffer>(resolve => { release = resolve; });
  h.setDownloadHandler(() => { started(); return download; });
  try {
    const saving = h.bridge.handleMessage(groupAttachment("slow"));
    await downloading;
    const asking = h.bridge.handleMessage(groupText("fast-question"));
    await Promise.resolve();
    assert.equal(h.prompts.length, 0);
    release(Buffer.from("slow-download"));
    await Promise.all([saving, asking]);
    assert.ok(h.prompts[0]!.text.includes(uploadPaths(h)[0]!));
    assert.equal(h.sentTexts.length, 0);
  } finally { release(Buffer.from("cleanup")); h.cleanup(); }
});

test("pending attachments are isolated by chatKey and explicit replies can reuse a same-group file across threads", async () => {
  const h = createHarness({ botOpenId: "ou_bot" });
  try {
    await h.bridge.handleMessage(groupAttachment("original"));
    const original = uploadPaths(h)[0]!;
    await h.bridge.handleMessage(groupText("different-group", { chatId: "oc_elsewhere", parentId: "original" }));
    await h.bridge.handleMessage(groupText("unrelated-thread", { threadId: "thread-other" }));
    assert.equal(h.prompts[0]!.text, "Summarize the attachment");
    assert.equal(h.prompts[1]!.text, "Summarize the attachment");
    await h.bridge.handleMessage(groupText("reply", { threadId: "original", rootId: "original", parentId: "original" }));
    assert.ok(h.prompts[2]!.text.includes(original));
    assert.equal(h.prompts[2]!.chatKey, "feishu:oc_group:original");
    await h.bridge.handleMessage(groupText("no-repeat"));
    assert.equal(h.prompts[3]!.text, "Summarize the attachment");
    await h.bridge.handleMessage(groupText("explicit-reuse", { parentId: "original" }));
    assert.ok(h.prompts[4]!.text.includes(original));
  } finally { h.cleanup(); }
});

test("group quote replies with rootId but no threadId keep the chat session and resolve referenced attachments", async () => {
  const h = createHarness({ botOpenId: "ou_bot" });
  try {
    await h.bridge.handleMessage(groupAttachment("quoted-file"));
    const savedPath = uploadPaths(h)[0]!;
    await h.bridge.handleMessage(groupText("initial-question"));
    assert.equal(h.prompts[0]!.chatKey, "feishu:oc_group");
    assert.ok(h.prompts[0]!.text.includes(savedPath));
    // Pending attachments are already consumed, so these replies must resolve the root reference.
    for (const parentId of [undefined, "reply-without-an-attachment"]) {
      await h.bridge.handleMessage(groupText(`quote-${parentId}`, { rootId: "quoted-file", parentId }));
      const prompt = h.prompts.at(-1)!;
      assert.equal(prompt.chatKey, "feishu:oc_group");
      assert.ok(prompt.text.includes(savedPath));
    }
    await h.bridge.handleMessage(groupText("after-quotes"));
    assert.equal(h.prompts.at(-1)!.chatKey, "feishu:oc_group");
    assert.equal(h.prompts.at(-1)!.text, "Summarize the attachment");
  } finally { h.cleanup(); }
});

test("only the latest ten pending attachments are included and a referenced file has priority", async () => {
  const h = createHarness({ botOpenId: "ou_bot" });
  try {
    for (let index = 0; index < 11; index++) {
      await h.bridge.handleMessage(groupAttachment(`file-${index}`));
    }
    const paths = uploadPaths(h);
    const oldest = paths.find(path => path.endsWith("-file-0.txt"))!;
    const newest = paths.find(path => path.endsWith("-file-10.txt"))!;
    await h.bridge.handleMessage(groupText("latest"));
    assert.equal(h.prompts[0]!.text.split("\n- ").length - 1, 10);
    assert.equal(h.prompts[0]!.text.includes(oldest), false);
    assert.ok(h.prompts[0]!.text.includes(newest));
    // A consumed/evicted pending entry remains explicitly referenceable within the TTL.
    await h.bridge.handleMessage(groupText("reference", { parentId: "file-0" }));
    assert.ok(h.prompts[1]!.text.includes(oldest));
    assert.ok(h.prompts[1]!.text.indexOf(oldest) < h.prompts[1]!.text.indexOf("\n\nSummarize"));
    await h.bridge.handleMessage(groupText("after-reference"));
    assert.equal(h.prompts[2]!.text, "Summarize the attachment");
  } finally { h.cleanup(); }
});

test("an older referenced attachment is first and leaves room for the nine most recent pending files", async () => {
  const h = createHarness({ botOpenId: "ou_bot" });
  try {
    await h.bridge.handleMessage(groupAttachment("reference"));
    await h.bridge.handleMessage(groupText("consume-reference"));
    for (let index = 0; index < 10; index++) {
      await h.bridge.handleMessage(groupAttachment(`pending-${index}`));
    }
    await h.bridge.handleMessage(groupText("prioritize", { parentId: "reference" }));
    const text = h.prompts[1]!.text;
    assert.equal(text.split("\n- ").length - 1, 10);
    assert.ok(text.split("\n")[1]!.includes("reference.txt"));
    assert.equal(text.includes("pending-0.txt"), false);
    assert.ok(text.includes("pending-9.txt"));
  } finally { h.cleanup(); }
});

test("message-reference cache is globally bounded and evictions also clear pending thread entries", async () => {
  const h = createHarness({ botOpenId: "ou_bot" });
  try {
    for (let index = 0; index <= 1024; index++) {
      await h.bridge.handleMessage(groupAttachment(`bounded-${index}`, "file", { threadId: `thread-${index}` }));
    }
    // The first thread's pending file and explicit reference must both have been evicted.
    await h.bridge.handleMessage(groupText("evicted", { threadId: "thread-0", parentId: "bounded-0" }));
    assert.equal(h.prompts[0]!.text, "Summarize the attachment");
    await h.bridge.handleMessage(groupText("retained", { threadId: "thread-1024", parentId: "bounded-1024" }));
    assert.ok(h.prompts[1]!.text.includes("bounded-1024.txt"));
    assert.equal(h.prompts[1]!.text.split("\n- ").length - 1, 1);
    assert.equal(h.sentTexts.length, 0);
  } finally { h.cleanup(); }
});

test("attachments and explicit message references expire after thirty minutes", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const h = createHarness({ botOpenId: "ou_bot" });
  try {
    await h.bridge.handleMessage(groupAttachment("expired"));
    now += 30 * 60 * 1000;
    await h.bridge.handleMessage(groupText("too-late", { parentId: "expired" }));
    assert.equal(h.prompts[0]!.text, "Summarize the attachment");
    await h.bridge.handleMessage(groupAttachment("fresh", "image"));
    await h.bridge.handleMessage(groupText("fresh-question"));
    assert.ok(h.prompts[1]!.text.includes("key_fresh.png"));
    assert.equal(h.prompts[1]!.text.includes("expired.txt"), false);
  } finally { h.cleanup(); }
});

test("unsupported types always log, but unaddressed group posts never reply", async () => {
  const h = createHarness({ botOpenId: "ou_bot" });
  try {
    await h.bridge.handleMessage(groupText("post", { messageType: "post", mentions: undefined }));
    await h.bridge.handleMessage(groupText("media", { messageType: "media", mentions: [{ key: "@_bot", openId: "ou_other" }] }));
    assert.equal(h.sentTexts.length, 0);
    assert.deepEqual(h.logEntries.filter(entry => entry.event === "feishu_unsupported_message_type"), [
      { event: "feishu_unsupported_message_type", data: { messageType: "post", chatType: "group" } },
      { event: "feishu_unsupported_message_type", data: { messageType: "media", chatType: "group" } },
    ]);
    await h.bridge.handleMessage(groupText("addressed-post", { messageType: "post" }));
    await h.bridge.handleMessage(groupText("private-media", { chatType: "p2p", messageType: "media", mentions: undefined }));
    assert.equal(h.sentTexts.length, 2);
    assert.match(h.sentTexts[0]!.text, /Unsupported message type: post/);
    assert.match(h.sentTexts[1]!.text, /Unsupported message type: media/);
    assert.equal(h.prompts.length, 0);
  } finally { h.cleanup(); }
});

test("group attachment failures log without unsolicited replies and do not block later questions", async () => {
  const h = createHarness({ botOpenId: "ou_bot" });
  try {
    h.setDownloadHandler(async () => { throw new Error("download unavailable"); });
    await h.bridge.handleMessage(groupAttachment("failed"));
    assert.ok(h.logs.includes("feishu_message_failed"));
    assert.equal(h.sentTexts.length, 0);
    h.setDownloadHandler(undefined);
    await h.bridge.handleMessage(groupAttachment("good"));
    await h.bridge.handleMessage(groupText("question"));
    assert.ok(h.prompts[0]!.text.includes("good.txt"));
    assert.equal(h.prompts[0]!.text.includes("failed.txt"), false);
  } finally { h.cleanup(); }
});

test("private text ignores group mention requirements and private images retain immediate multimodal delivery", async () => {
  const h = createHarness({ botOpenId: "ou_bot" });
  try {
    await h.bridge.handleMessage(groupText("private-text", { chatType: "p2p", mentions: undefined, content: JSON.stringify({ text: "hello" }) }));
    assert.deepEqual(h.prompts, [{ chatKey: "feishu:oc_group", text: "hello" }]);
    h.setDownloadBuffer(Buffer.from("private-image"));
    await h.bridge.handleMessage(groupAttachment("private-photo", "image", { chatType: "p2p" }));
    assert.equal(h.batches.length, 1);
    const batch = h.batches[0]!.batch;
    assert.equal(batch.images.length, 1);
    assert.equal(batch.images[0]!.mimeType, "image/png");
    assert.equal(batch.images[0]!.data.toString(), "private-image");
    assert.equal(batch.documents.length, 0);
    assert.equal(uploadPaths(h).length, 1);
    const path = batch.text!.replace("Saved attachment: ", "");
    assert.equal(readFileSync(path, "utf8"), "private-image");
    assert.equal(h.logs.includes("feishu_group_attachment_saved"), false);
  } finally { h.cleanup(); }
});

function fetchedAttachment(messageId: string, kind: "file" | "image" = "file",
  overrides: Partial<FeishuFetchedMessage> = {}): FeishuFetchedMessage {
  const { messageType, content } = groupAttachment(messageId, kind);
  return { messageId, messageType, content, chatId: "oc_group", ...overrides };
}

test("historical quoted files are fetched, downloaded by their own ID and cached without unsolicited reuse", async () => {
  const fetchedIds: string[] = [];
  const h = createHarness({
    botOpenId: "ou_bot",
    getMessage: async id => {
      fetchedIds.push(id);
      return fetchedAttachment("historic-canonical");
    },
  });
  try {
    h.setDownloadBuffer(Buffer.from("historical-file-contents"));
    await h.bridge.handleMessage(groupText("quote-history", { parentId: "historic-ref" }));
    assert.deepEqual(fetchedIds, ["historic-ref"]);
    assert.deepEqual(h.downloads, [{ messageId: "historic-canonical", fileKey: "key_historic-canonical", type: "file" }]);
    const paths = uploadPaths(h);
    assert.equal(paths.length, 1);
    assert.ok(isAbsolute(paths[0]!));
    assert.equal(readFileSync(paths[0]!, "utf8"), "historical-file-contents");
    assert.equal(h.prompts[0]!.chatKey, "feishu:oc_group");
    assert.ok(h.prompts[0]!.text.startsWith("[Attached group file(s) saved locally:]\n"));
    assert.ok(h.prompts[0]!.text.includes(paths[0]!));
    assert.ok(h.prompts[0]!.text.endsWith("\n\nSummarize the attachment"));
    assert.deepEqual(h.logEntries.filter(entry => entry.event === "feishu_quoted_attachment_saved"), [
      { event: "feishu_quoted_attachment_saved", data: { messageType: "file", chatKey: "feishu:oc_group" } },
    ]);
    await h.bridge.handleMessage(groupText("quote-again", { parentId: "historic-ref" }));
    await h.bridge.handleMessage(groupText("quote-canonical", { rootId: "historic-canonical" }));
    assert.ok(h.prompts[1]!.text.includes(paths[0]!));
    assert.ok(h.prompts[2]!.text.includes(paths[0]!));
    assert.deepEqual(fetchedIds, ["historic-ref"]);
    assert.equal(h.downloads.length, 1);
    assert.equal(uploadPaths(h).length, 1);
    await h.bridge.handleMessage(groupText("unrelated"));
    assert.equal(h.prompts[3]!.text, "Summarize the attachment");
    assert.equal(h.batches.length, 0);
    assert.equal(h.sentTexts.length, 0);
  } finally { h.cleanup(); }
});

test("private quotes fetch historical images and accept an absent API chatId", async () => {
  const fetchedIds: string[] = [];
  const h = createHarness({
    getMessage: async id => {
      fetchedIds.push(id);
      return fetchedAttachment(id, "image", { chatId: undefined });
    },
  });
  try {
    h.setDownloadBuffer(Buffer.from("historical-image"));
    await h.bridge.handleMessage(groupText("private-image-quote", {
      chatType: "p2p", mentions: undefined, parentId: "old-image", rootId: "old-image",
      content: JSON.stringify({ text: "Describe this image" }),
    }));
    assert.deepEqual(fetchedIds, ["old-image"]);
    assert.deepEqual(h.downloads, [{ messageId: "old-image", fileKey: "key_old-image", type: "image" }]);
    const savedPath = uploadPaths(h)[0]!;
    assert.equal(readFileSync(savedPath, "utf8"), "historical-image");
    assert.ok(h.prompts[0]!.text.includes(savedPath));
    assert.ok(h.prompts[0]!.text.endsWith("\n\nDescribe this image"));
    assert.equal(h.batches.length, 0);
    assert.equal(h.sentTexts.length, 0);
  } finally { h.cleanup(); }
});

test("historical quote lookup tries parent then root and preserves pending group attachments", async () => {
  const fetchedIds: string[] = [];
  const h = createHarness({
    botOpenId: "ou_bot",
    getMessage: async id => {
      fetchedIds.push(id);
      return id === "old-file" ? fetchedAttachment(id) : { messageId: id, messageType: "text", content: "{}" };
    },
  });
  try {
    await h.bridge.handleMessage(groupAttachment("pending"));
    await h.bridge.handleMessage(groupText("quote-root", { parentId: "text-reply", rootId: "old-file" }));
    assert.deepEqual(fetchedIds, ["text-reply", "old-file"]);
    assert.ok(h.prompts[0]!.text.split("\n")[1]!.includes("old-file.txt"));
    for (const path of uploadPaths(h)) assert.ok(h.prompts[0]!.text.includes(path));
    await h.bridge.handleMessage(groupText("after-quote"));
    assert.equal(h.prompts[1]!.text, "Summarize the attachment");
  } finally { h.cleanup(); }
});

test("local root attachment hits bypass historical API lookup even when parent is not cached", async () => {
  let fetched = 0;
  const h = createHarness({ botOpenId: "ou_bot", getMessage: async () => { fetched++; return undefined; } });
  try {
    await h.bridge.handleMessage(groupAttachment("local-root"));
    await h.bridge.handleMessage(groupText("consume-local"));
    await h.bridge.handleMessage(groupText("reuse-local", { parentId: "uncached-reply", rootId: "local-root" }));
    assert.equal(fetched, 0);
    assert.ok(h.prompts[1]!.text.includes(uploadPaths(h)[0]!));
    assert.equal(h.downloads.length, 1);
  } finally { h.cleanup(); }
});

test("historical quoted attachments from a different chat are never downloaded in groups or private chats", async () => {
  for (const chatType of ["group", "p2p"]) {
    const h = createHarness({
      botOpenId: "ou_bot",
      getMessage: async id => fetchedAttachment(id, "file", { chatId: "oc_forbidden" }),
    });
    try {
      await h.bridge.handleMessage(groupText("cross-chat-quote", { chatType, parentId: "foreign-file" }));
      assert.equal(h.downloads.length, 0);
      assert.equal(existsSync(join(h.defaultCwd, CORE_UPLOAD_DIR_NAME)), false);
      assert.equal(h.prompts[0]!.text, "Summarize the attachment");
      assert.equal(h.logs.includes("feishu_quoted_attachment_saved"), false);
      assert.equal(h.sentTexts.length, 0);
    } finally { h.cleanup(); }
  }
});

test("historical quote API errors log redacted warnings, deduplicate reference IDs and leave text replies working", async () => {
  const secret = "sk-quoted-message-secret-for-redaction";
  registerSecret(secret);
  const fetchedIds: string[] = [];
  const h = createHarness({
    botOpenId: "ou_bot",
    getMessage: async id => { fetchedIds.push(id); throw new Error(`API request failed: ${secret}`); },
  });
  try {
    await h.bridge.handleMessage(groupText("failed-quote", { parentId: "old-file", rootId: "old-file" }));
    assert.deepEqual(fetchedIds, ["old-file"]);
    assert.equal(h.prompts[0]!.text, "Summarize the attachment");
    const warnings = h.logEntries.filter(entry => entry.event === "feishu_quoted_message_fetch_failed");
    assert.equal(warnings.length, 1);
    assert.equal(JSON.stringify(warnings).includes(secret), false);
    assert.equal(h.downloads.length, 0);
    assert.equal(h.sentTexts.length, 0);
    assert.equal(h.logs.includes("feishu_message_failed"), false);
  } finally { h.cleanup(); }
});

test("failed historical attachment downloads do not block the normal text prompt", async () => {
  const h = createHarness({ botOpenId: "ou_bot", getMessage: async id => fetchedAttachment(id) });
  try {
    h.setDownloadHandler(async () => { throw new Error("resource unavailable"); });
    await h.bridge.handleMessage(groupText("failed-resource", { parentId: "old-resource" }));
    assert.equal(h.prompts[0]!.text, "Summarize the attachment");
    assert.ok(h.logs.includes("feishu_quoted_message_fetch_failed"));
    assert.equal(existsSync(join(h.defaultCwd, CORE_UPLOAD_DIR_NAME)), false);
    assert.equal(h.sentTexts.length, 0);
  } finally { h.cleanup(); }
});

test("historical API lookup stays behind sender authorization and group mention gates", async () => {
  let fetched = 0;
  const h = createHarness({ botOpenId: "ou_bot", getMessage: async id => { fetched++; return fetchedAttachment(id); } });
  try {
    await h.bridge.handleMessage(groupText("unaddressed", { parentId: "old-file", mentions: undefined }));
    await h.bridge.handleMessage(groupText("mentions-other", { parentId: "old-file", mentions: [{ key: "@_bot", openId: "ou_other" }] }));
    await h.bridge.handleMessage(groupText("unauthorized", { parentId: "old-file", senderOpenId: "ou_intruder" }));
    assert.equal(fetched, 0);
    assert.equal(h.downloads.length, 0);
    assert.equal(h.prompts.length, 0);
    assert.equal(h.sentTexts.length, 0);
  } finally { h.cleanup(); }
});

function stubLarkTransport(client: LarkFeishuClient) {
  return client as unknown as {
    api: {
      request: (options: { url: string; method: string }) => Promise<unknown>;
      im: { message: { get: (options: { path: { message_id: string } }) => Promise<unknown> } };
    };
    wsClient: { start: (options: { eventDispatcher: { invoke: (data: unknown) => Promise<unknown> } }) => Promise<void> };
  };
}

test("Lark client caches bot identity, resolves before WS startup and forwards parent_id", async () => {
  const client = new LarkFeishuClient({ appId: "test-app", appSecret: "test-secret" });
  const transport = stubLarkTransport(client);
  let requests = 0;
  transport.api.request = async options => {
    requests++;
    assert.equal(options.url, "/open-apis/bot/v3/info");
    assert.equal(options.method, "GET");
    return { code: 0, bot: { open_id: "ou_bot" } };
  };
  transport.wsClient.start = async ({ eventDispatcher }) => {
    assert.equal(requests, 1);
    await eventDispatcher.invoke({
      schema: "2.0", header: { event_type: "im.message.receive_v1", event_id: "evt-1" },
      event: {
        sender: { sender_id: { open_id: "ou_allowed" } },
        message: {
          message_id: "reply", chat_id: "oc_group", chat_type: "group", parent_id: "file-parent",
          root_id: "root", thread_id: "thread", message_type: "text", content: JSON.stringify({ text: "question" }),
          mentions: [{ key: "@_bot", name: "Wanda", id: { open_id: "ou_bot" } }],
        },
      },
    });
  };
  const messages: FeishuInboundMessage[] = [];
  await client.start({ onMessage: message => { messages.push(message); }, onCardAction: () => {} });
  assert.equal(await client.getBotOpenId(), "ou_bot");
  assert.equal(requests, 1);
  assert.equal(messages[0]!.parentId, "file-parent");
  assert.equal(messages[0]!.rootId, "root");
  assert.equal(messages[0]!.mentions![0]!.openId, "ou_bot");
});

test("Lark getMessage maps the first API item and returns undefined for empty or untyped messages", async () => {
  const client = new LarkFeishuClient({ appId: "test-app", appSecret: "test-secret" });
  const transport = stubLarkTransport(client);
  const cases: Array<{ response: unknown; expected: FeishuFetchedMessage | undefined }> = [
    {
      response: { data: { items: [{ message_id: "canonical", msg_type: "file", body: { content: '{"file_key":"key"}' }, chat_id: "oc_group" }] } },
      expected: { messageId: "canonical", messageType: "file", content: '{"file_key":"key"}', chatId: "oc_group" },
    },
    { response: { data: { items: [{ msg_type: "image" }] } }, expected: { messageId: "requested", messageType: "image", content: "", chatId: undefined } },
    { response: { data: { items: [{}] } }, expected: undefined },
    { response: { data: { items: [] } }, expected: undefined },
    { response: {}, expected: undefined },
  ];
  for (const { response, expected } of cases) {
    transport.api.im.message.get = async options => {
      assert.deepEqual(options, { path: { message_id: "requested" } });
      return response;
    };
    assert.deepEqual(await client.getMessage("requested"), expected);
  }
});

test("Lark bot lookup failures are cached and warn without SDK secrets or blocking startup", async t => {
  const secret = "do-not-log-this-credential";
  for (const response of [undefined, { code: 0, bot: {} }, { code: 1, bot: { open_id: "ou_invalid" } }]) {
    const warnings: string[] = [];
    const stderr = t.mock.method(console, "error", (value: unknown) => { warnings.push(String(value)); });
    try {
      const client = new LarkFeishuClient({ appId: "test-app", appSecret: secret });
      const transport = stubLarkTransport(client);
      let requests = 0;
      let started = false;
      transport.api.request = async () => {
        requests++;
        if (!response) throw new Error(`Authorization: ${secret}`);
        return response;
      };
      transport.wsClient.start = async () => { started = true; };
      await client.start({ onMessage: () => {}, onCardAction: () => {} });
      assert.equal(await client.getBotOpenId(), undefined);
      assert.equal(requests, 1);
      assert.equal(started, true);
      assert.equal(warnings.length, 1);
      assert.ok(warnings[0]!.includes("feishu_bot_identity_unavailable"));
      assert.equal(warnings[0]!.includes(secret), false);
    } finally { stderr.mock.restore(); }
  }
});

test("turnBusy replies with a friendly Chinese hint and logs feishu_turn_busy", async () => {
  const sentTexts: string[] = [];
  const logEntries: Array<{ event: string; data?: Record<string, string | number | boolean> }> = [];
  const manager = {
    onEvent: () => () => {},
    hasPendingTextQuestion: () => false,
    prompt: async () => {
      const err = new Error("turnBusy") as Error & { code: string };
      err.code = "turnBusy";
      throw err;
    },
  } as unknown as BridgeSessionManager;
  const feishu = {
    sendText: async (_chatId: string, text: string) => { sentTexts.push(text); return "m1"; },
  } as unknown as FeishuClient;
  const bridge = new FeishuBridge(manager, feishu, {
    allowedOpenIds: new Set(["ou_allowed"]),
    onLog: (event, data) => { logEntries.push({ event, data }); },
  });
  try {
    await bridge.handleMessage({
      messageId: "msg-busy-1",
      chatId: "oc_direct",
      chatType: "p2p",
      senderOpenId: "ou_allowed",
      messageType: "text",
      content: JSON.stringify({ text: "hello" }),
    });
    assert.deepEqual(sentTexts, ["正在处理上一条消息，请稍候再发。"]);
    assert.ok(logEntries.some(e => e.event === "feishu_turn_busy"));
    assert.ok(!logEntries.some(e => e.event === "feishu_message_failed"));
  } finally {
    bridge.dispose();
  }
});

test("Typing reaction is added on turn-start, removed on turn-end, and cleaned up on slow addReaction race", async () => {
  let listener: ((event: BridgeEvent) => void) | undefined;
  const added: Array<{ messageId: string; emojiType?: string }> = [];
  const removed: Array<{ messageId: string; reactionId: string }> = [];
  let resolveSlowAdd: ((value: string) => void) | undefined;
  let callIndex = 0;

  const manager = {
    onEvent: (fn: (event: BridgeEvent) => void) => { listener = fn; return () => { listener = undefined; }; },
    hasPendingTextQuestion: () => false,
    prompt: async () => {},
  } as unknown as BridgeSessionManager;
  const feishu = {
    sendText: async () => "m-reply",
    updateText: async () => {},
    addReaction: async (messageId: string, emojiType?: string) => {
      added.push({ messageId, emojiType });
      callIndex++;
      if (callIndex === 1) return "rx-1";
      return await new Promise<string>(resolve => { resolveSlowAdd = resolve; });
    },
    removeReaction: async (messageId: string, reactionId: string) => {
      removed.push({ messageId, reactionId });
    },
  } as unknown as FeishuClient;

  const bridge = new FeishuBridge(manager, feishu, {
    allowedOpenIds: new Set(["ou_allowed"]),
    onLog: () => {},
  });
  try {
    // 1. Normal lifecycle: add on turn-start, remove on turn-end
    await bridge.handleMessage({
      messageId: "msg-1", chatId: "oc_direct", chatType: "p2p",
      senderOpenId: "ou_allowed", messageType: "text", content: JSON.stringify({ text: "hi" }),
    });
    const chatKey = "feishu:oc_direct";
    listener!({ kind: "turn-start", chatKey, turn: makeTurn("") });
    await delay(10);
    assert.deepEqual(added, [{ messageId: "msg-1", emojiType: "Typing" }]);
    listener!({ kind: "turn-end", chatKey, turn: makeTurn("done"), outcome: "completed" });
    await delay(10);
    assert.deepEqual(removed, [{ messageId: "msg-1", reactionId: "rx-1" }]);

    // 2. Race: turn-end fires before addReaction resolves -> still removed immediately
    await bridge.handleMessage({
      messageId: "msg-2", chatId: "oc_direct", chatType: "p2p",
      senderOpenId: "ou_allowed", messageType: "text", content: JSON.stringify({ text: "hi2" }),
    });
    listener!({ kind: "turn-start", chatKey, turn: makeTurn("") });
    listener!({ kind: "turn-end", chatKey, turn: makeTurn("fast"), outcome: "completed" });
    await delay(10);
    assert.equal(removed.length, 1);
    resolveSlowAdd!("rx-2");
    await delay(10);
    assert.deepEqual(removed, [
      { messageId: "msg-1", reactionId: "rx-1" },
      { messageId: "msg-2", reactionId: "rx-2" },
    ]);
  } finally {
    bridge.dispose();
  }
});
