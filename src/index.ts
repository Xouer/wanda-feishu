import { pathToFileURL } from "node:url";
import {
  CORE_UPLOAD_DIR_NAME,
  DEFAULT_BACKEND,
  RestartGuard,
  ReviewService,
  SessionManager,
  StateStore,
  backendCli,
  createSessionClient,
  resolveLocale,
  reviewPrompt,
  runGuardedRuntime,
  seedSkillManager,
  type SessionManagerOptions,
} from "wanda/core";
import { FEISHU_CHANNEL_INSTRUCTIONS, FeishuBridge } from "./bridge.js";
import { loadFeishuConfig } from "./config.js";
import { createLarkFeishuClient } from "./feishu-client.js";

function buildSessionManagerOptions(config: ReturnType<typeof loadFeishuConfig>): SessionManagerOptions {
  const c = config.core;
  return {
    knowledgeRoot: c.knowledgeRoot,
    knowledgeSkills: c.knowledgeSkills,
    knowledgeInbox: c.knowledgeInbox,
    rgBinary: c.rgBinary,
    wandaHome: c.wandaHome,
    sharedContextEnabled: c.sharedContextEnabled,
    rosterEnabled: c.rosterEnabled,
    defaultCwd: c.defaultCwd,
    allowedCwdRoots: c.allowedCwdRoots,
    stateFile: c.stateFile,
    cancelTimeoutMs: c.cancelTimeoutMs,
    quietNoticeMs: c.quietNoticeMs,
    locale: c.locale,
    replyFooterEnabled: c.replyFooterEnabled,
    historyArchiveEnabled: c.historyArchiveEnabled,
    capabilityPolicy: c.capabilityPolicy,
    contextWarnPercent: c.contextWarnPercent,
    mcpEnabled: c.mcpEnabled,
    toolLoopGuardEnabled: c.toolLoopGuardEnabled,
    bgTimeoutSeconds: c.bgTimeoutSeconds,
    claudeApprovalMode: c.claudeApprovalMode,
    codexApprovalMode: c.codexApprovalMode,
    piApprovalMode: c.piApprovalMode,
    sessionIdleTimeoutMs: c.sessionIdleTimeoutMs,
    sessionAutoResetIdleMs: c.sessionAutoResetIdleMs,
    sessionRolloverHandoff: c.sessionRolloverHandoff,
    geminiFallbackApiKey: c.geminiFallbackApiKey,
    geminiFallbackModel: c.geminiFallbackModel,
    geminiFallbackEffort: c.geminiFallbackEffort,
    agentBackend: c.agentBackend ?? DEFAULT_BACKEND,
    channel: "feishu",
    channelInstructions: FEISHU_CHANNEL_INSTRUCTIONS,
    uploadDirName: CORE_UPLOAD_DIR_NAME,
  };
}

export async function main(): Promise<number> {
  const config = loadFeishuConfig();
  const guard = new RestartGuard(config.core.stateFile);
  const locale = resolveLocale(undefined, config.core.locale);

  return runGuardedRuntime(
    async hooks => {
      const kind = config.core.agentBackend ?? DEFAULT_BACKEND;
      const cli = backendCli[kind];
      await cli.checkVersion(cli.binary(config.core));
      if (hooks.stopping()) return;

      seedSkillManager({
        defaultCwd: config.core.defaultCwd,
        allowedRoots: config.core.allowedCwdRoots,
        stateFile: config.core.stateFile,
        autoSeedSkillManager: config.core.autoSeedSkillManager,
      });

      const store = new StateStore(config.core.stateFile, locale);
      const client = createSessionClient(kind, config.core, config.routing, config.launchEnv);
      const manager = new SessionManager(client, store, buildSessionManagerOptions(config));
      const review = new ReviewService(
        {
          ...manager.memoryOptions(),
          agentBackend: kind,
          historyArchiveEnabled: config.core.historyArchiveEnabled,
        },
        reviewPrompt(config.core, config.launchEnv),
      );
      void review;

      const feishuClient = createLarkFeishuClient({
        appId: config.appId,
        appSecret: config.appSecret,
        domain: config.domain,
      });
      const bridge = new FeishuBridge(manager, feishuClient, {
        allowedOpenIds: config.allowedOpenIds,
      });

      let stopping: Promise<void> | undefined;
      let resolveStopped: (() => void) | undefined;
      const stopped = new Promise<void>(resolve => {
        resolveStopped = resolve;
      });
      hooks.shutdown(() => {
        stopping ??= (async () => {
          try {
            await feishuClient.stop();
          } finally {
            bridge.dispose();
            await manager.dispose();
            resolveStopped?.();
          }
          console.error(JSON.stringify({ ts: new Date().toISOString(), event: "feishu_stopped" }));
        })();
        return stopping;
      });

      await client.ensureConnected();
      if (hooks.stopping()) return;

      await feishuClient.start({
        onMessage: message => bridge.handleMessage(message),
        onCardAction: action => bridge.handleCardAction(action),
      });
      hooks.started();
      console.error(JSON.stringify({ ts: new Date().toISOString(), event: "feishu_started" }));

      await stopped;
    },
    guard,
    { stateFile: config.core.stateFile, locale },
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main()
    .then(code => {
      process.exitCode = code;
    })
    .catch(() => {
      process.exitCode = 1;
    });
}
