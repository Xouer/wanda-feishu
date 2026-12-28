import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeFeishuChatKey, parseFeishuChatKey } from "../src/chat-map.js";

test("encodeFeishuChatKey and parseFeishuChatKey round-trip direct chats", () => {
  const key = encodeFeishuChatKey("oc_abc123_XYZ");
  assert.equal(key, "feishu:oc_abc123_XYZ");
  assert.deepEqual(parseFeishuChatKey(key), { chatId: "oc_abc123_XYZ" });
});

test("encodeFeishuChatKey and parseFeishuChatKey round-trip threaded chats", () => {
  const key = encodeFeishuChatKey("oc_group_1", "om_root_99");
  assert.equal(key, "feishu:oc_group_1:om_root_99");
  assert.deepEqual(parseFeishuChatKey(key), { chatId: "oc_group_1", threadId: "om_root_99" });
});

test("encodeFeishuChatKey treats empty or whitespace threadId as direct chat", () => {
  assert.equal(encodeFeishuChatKey("oc_chat", "   "), "feishu:oc_chat");
});

test("encodeFeishuChatKey rejects invalid chatId and threadId segments", () => {
  assert.throws(() => encodeFeishuChatKey(""));
  assert.throws(() => encodeFeishuChatKey("oc_bad:id"));
  assert.throws(() => encodeFeishuChatKey("oc_bad id"));
  assert.throws(() => encodeFeishuChatKey("oc_ok", "om_bad:thread"));
  assert.throws(() => encodeFeishuChatKey("oc_ok", "om/bad"));
});

test("parseFeishuChatKey returns undefined for malformed or foreign keys", () => {
  assert.equal(parseFeishuChatKey("12345"), undefined);
  assert.equal(parseFeishuChatKey("telegram:oc_abc"), undefined);
  assert.equal(parseFeishuChatKey("feishu:"), undefined);
  assert.equal(parseFeishuChatKey("feishu:a:b:c"), undefined);
  assert.equal(parseFeishuChatKey("feishu:oc_bad id"), undefined);
  assert.equal(parseFeishuChatKey("feishu:oc_ok:"), undefined);
});
