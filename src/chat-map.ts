const PREFIX = "feishu:";
const SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;

export interface FeishuChatTarget {
  chatId: string;
  threadId?: string;
}

function assertValidSegment(value: string, label: string): string {
  if (!value || !SEGMENT_PATTERN.test(value)) {
    throw new Error(`Invalid Feishu ${label}`);
  }
  return value;
}

/**
 * Deterministically maps a Feishu chat_id (and optional root_id / thread_id)
 * to a Wanda chatKey string prefixed with `feishu:` so string thread IDs never
 * collide with numeric thread IDs parsed by Wanda's core chat-key helper.
 */
export function encodeFeishuChatKey(chatId: string, threadId?: string): string {
  const safeChatId = assertValidSegment(chatId.trim(), "chatId");
  const normalizedThread = threadId?.trim();
  if (!normalizedThread) {
    return `${PREFIX}${safeChatId}`;
  }
  const safeThreadId = assertValidSegment(normalizedThread, "threadId");
  return `${PREFIX}${safeChatId}:${safeThreadId}`;
}

export function parseFeishuChatKey(chatKey: string): FeishuChatTarget | undefined {
  if (!chatKey.startsWith(PREFIX)) return undefined;
  const rest = chatKey.slice(PREFIX.length);
  const parts = rest.split(":");
  if (parts.length === 1) {
    const chatId = parts[0]!;
    return SEGMENT_PATTERN.test(chatId) ? { chatId } : undefined;
  }
  if (parts.length === 2) {
    const [chatId, threadId] = parts;
    if (chatId && threadId && SEGMENT_PATTERN.test(chatId) && SEGMENT_PATTERN.test(threadId)) {
      return { chatId, threadId };
    }
  }
  return undefined;
}
