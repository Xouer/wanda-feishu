import { homedir } from "node:os";
import {
  expandPath,
  loadCoreRuntimeConfig,
  normalizeLaunchEnv,
  registerSecret,
  resolveRuntimeBotRouting,
  type CoreRuntimeConfig,
  type RuntimeBotRouting,
} from "wanda/core";

export type FeishuDomain = "feishu" | "lark";

export interface FeishuConfig {
  appId: string;
  appSecret: string;
  allowedOpenIds: ReadonlySet<string>;
  domain: FeishuDomain;
  core: CoreRuntimeConfig;
  routing: RuntimeBotRouting;
  launchEnv: NodeJS.ProcessEnv;
}

const OPEN_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

function requireNonEmpty(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
}

export function parseAllowedOpenIds(raw: string | undefined): Set<string> {
  const trimmed = raw?.trim();
  if (!trimmed) {
    throw new Error("Missing required environment variable: FEISHU_ALLOWED_OPEN_IDS");
  }
  const ids = trimmed
    .split(",")
    .map(item => item.trim())
    .filter(Boolean);
  if (ids.length === 0 || ids.some(id => !OPEN_ID_PATTERN.test(id))) {
    throw new Error("Invalid FEISHU_ALLOWED_OPEN_IDS (expected comma-separated open_id values)");
  }
  return new Set(ids);
}

export function parseFeishuDomain(raw: string | undefined): FeishuDomain {
  const value = raw?.trim().toLowerCase();
  if (!value || value === "feishu") return "feishu";
  if (value === "lark") return "lark";
  throw new Error("Invalid FEISHU_DOMAIN (expected 'feishu' or 'lark')");
}

export function loadFeishuConfig(
  rawEnv: NodeJS.ProcessEnv = process.env,
  baseDir: string = process.cwd(),
  home: string = homedir(),
  options: { readOnly?: boolean } = {},
): FeishuConfig {
  const appId = requireNonEmpty(rawEnv, "FEISHU_APP_ID");
  const appSecret = requireNonEmpty(rawEnv, "FEISHU_APP_SECRET");
  // Register before any subsequent validation or logging can inspect error strings.
  registerSecret(appSecret);

  const allowedOpenIds = parseAllowedOpenIds(rawEnv.FEISHU_ALLOWED_OPEN_IDS);
  const domain = parseFeishuDomain(rawEnv.FEISHU_DOMAIN);

  const effectiveEnv: NodeJS.ProcessEnv = { ...rawEnv };
  const feishuStateFile = rawEnv.FEISHU_STATE_FILE?.trim();
  if (feishuStateFile) {
    effectiveEnv.STATE_FILE = expandPath(feishuStateFile, home);
  }

  const launchEnv = normalizeLaunchEnv(effectiveEnv, baseDir, home);
  const core = loadCoreRuntimeConfig(launchEnv, home, options);
  const routing = resolveRuntimeBotRouting(core, { env: launchEnv, baseDir, home });

  return {
    appId,
    appSecret,
    allowedOpenIds,
    domain,
    core,
    routing,
    launchEnv,
  };
}
