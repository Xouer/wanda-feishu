import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { redactSecrets, within } from "wanda/core";
import { loadFeishuConfig, parseAllowedOpenIds, parseFeishuDomain } from "../src/config.js";

function withTempHome(fn: (home: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "wanda-feishu-config-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("parseAllowedOpenIds parses comma-separated allowlist and trims whitespace", () => {
  const ids = parseAllowedOpenIds(" ou_alice , ou_bob , ou_carol ");
  assert.deepEqual([...ids], ["ou_alice", "ou_bob", "ou_carol"]);
});

test("parseAllowedOpenIds fails closed on missing or invalid input", () => {
  assert.throws(() => parseAllowedOpenIds(undefined), /FEISHU_ALLOWED_OPEN_IDS/);
  assert.throws(() => parseAllowedOpenIds("   "), /FEISHU_ALLOWED_OPEN_IDS/);
  assert.throws(() => parseAllowedOpenIds(", ,"), /FEISHU_ALLOWED_OPEN_IDS/);
  assert.throws(() => parseAllowedOpenIds("ou_valid, bad id with spaces"), /FEISHU_ALLOWED_OPEN_IDS/);
});

test("parseFeishuDomain defaults to feishu and supports lark", () => {
  assert.equal(parseFeishuDomain(undefined), "feishu");
  assert.equal(parseFeishuDomain(""), "feishu");
  assert.equal(parseFeishuDomain("FEISHU"), "feishu");
  assert.equal(parseFeishuDomain("lark"), "lark");
  assert.throws(() => parseFeishuDomain("discord"), /FEISHU_DOMAIN/);
});

test("loadFeishuConfig registers FEISHU_APP_SECRET before core path validation", () => {
  withTempHome(home => {
    const secret = "fs_early_secret_registration_123456";
    const env: NodeJS.ProcessEnv = {
      FEISHU_APP_ID: "cli_test_app_123",
      FEISHU_APP_SECRET: secret,
      FEISHU_ALLOWED_OPEN_IDS: "ou_owner_1",
      FEISHU_DOMAIN: "lark",
      FEISHU_STATE_FILE: join(home, "custom-state", "state.json"),
      DEFAULT_CWD: join(home, "workspace"),
      ALLOWED_CWD_ROOTS: home,
    };

    try {
      const config = loadFeishuConfig(env, home, home, { readOnly: true });
      assert.equal(config.core.stateFile, join(home, "custom-state", "state.json"));
    } catch (error) {
      // wanda/core's within() assumes POSIX `/` separators; on Windows sibling state dirs
      // may trip `cwdContainsState` until wanda fixes path.relative separator handling.
      if (!within(join(home, "custom-state", "state.json"), join(home, "workspace"))) {
        throw error;
      }
    }
    assert.equal(redactSecrets(`leak: ${secret}`).includes(secret), false);
  });
});

test("loadFeishuConfig validates required fields, supports FEISHU_STATE_FILE, and registers secret", t => {
  withTempHome(home => {
    const secret = "fs_test_secret_value_9876543210";
    const stateFile = join(home, "custom-state", "state.json");
    const defaultCwd = join(home, "workspace");
    if (within(stateFile, defaultCwd)) {
      t.skip("wanda/core within() assumes POSIX '/' separators on this platform");
      return;
    }
    const env: NodeJS.ProcessEnv = {
      FEISHU_APP_ID: "cli_test_app_123",
      FEISHU_APP_SECRET: secret,
      FEISHU_ALLOWED_OPEN_IDS: "ou_owner_1,ou_owner_2",
      FEISHU_DOMAIN: "lark",
      FEISHU_STATE_FILE: stateFile,
      DEFAULT_CWD: defaultCwd,
      ALLOWED_CWD_ROOTS: home,
    };

    const config = loadFeishuConfig(env, home, home, { readOnly: true });
    assert.equal(config.appId, "cli_test_app_123");
    assert.equal(config.appSecret, secret);
    assert.equal(config.domain, "lark");
    assert.deepEqual([...config.allowedOpenIds], ["ou_owner_1", "ou_owner_2"]);
    assert.equal(config.core.stateFile, stateFile);
    assert.equal(redactSecrets(`leak: ${secret}`).includes(secret), false);
  });
});

test("loadFeishuConfig rejects missing FEISHU_APP_ID or FEISHU_APP_SECRET", () => {
  withTempHome(home => {
    const base: NodeJS.ProcessEnv = {
      FEISHU_ALLOWED_OPEN_IDS: "ou_owner_1",
      DEFAULT_CWD: join(home, "workspace"),
      STATE_FILE: join(home, "state", "state.json"),
      ALLOWED_CWD_ROOTS: home,
    };
    assert.throws(() => loadFeishuConfig({ ...base, FEISHU_APP_SECRET: "secret" }, home, home, { readOnly: true }), /FEISHU_APP_ID/);
    assert.throws(() => loadFeishuConfig({ ...base, FEISHU_APP_ID: "cli_123" }, home, home, { readOnly: true }), /FEISHU_APP_SECRET/);
  });
});
