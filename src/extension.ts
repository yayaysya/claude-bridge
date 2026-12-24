import { PhoneLink } from "./phoneLink";
import * as path from "path";
import * as vscode from "vscode";
import { BridgeManager, BridgeState } from "./bridgeManager";
import { ChatViewProvider, CodeReviewInput } from "./chatViewProvider";
import { ClaudeClient } from "./claudeClient";
import {
  getBridgeConfig,
  setRuntimeDirectFallback,
  setExtensionRootPath,
  setWindowStateStore,
} from "./config";
import { getCloudSession, refreshCloudSessionOnStartup } from "./cloudProfileClient";
import { ContextAttachment, SessionStore } from "./sessionStore";
import { TerminalManager } from "./terminalManager";
import { RulesSyncManager } from "./rulesSync";
import { BridgeLogger } from "./logger";
import { MemoryManager } from "./memoryManager";
import { SettingsPanel } from "./settingsPanel";
import { SetupWizardManager } from "./setupWizard";
import { ProfileStore } from "./profileStore";
import { SkillManager } from "./skillManager";
import { runtimeKind } from "./mcpDevice";
import { LocalMcpManager } from "./localMcpManager";
import {
  syncCurrentWindowWorkspaceRoots,
  unregisterWindowWorkspaceRoots,
} from "./workspaceRoots";

let bridgeManager: BridgeManager | undefined;
let terminalManager: TerminalManager | undefined;

export function activate(context: vscode.ExtensionContext): void {
  setExtensionRootPath(context.extensionPath);
  setWindowStateStore(context.workspaceState);
  syncCurrentWindowWorkspaceRoots();
  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      syncCurrentWindowWorkspaceRoots();
    }),
    new vscode.Disposable(() => {
      unregisterWindowWorkspaceRoots();
    })
  );
  const outputChannel = vscode.window.createOutputChannel("DuDuNiao · 渡渡鸟");
  const logger = new BridgeLogger(outputChannel);
  const profileStore = new ProfileStore(context.workspaceState);
  const localMcpManager = new LocalMcpManager(logger);
  bridgeManager = new BridgeManager(logger, localMcpManager);
  terminalManager = new TerminalManager(logger);
  const claudeClient = new ClaudeClient(logger);
  const sessionStore = new SessionStore(context.globalState);
  const rulesSync = new RulesSyncManager(logger, context.globalState);
  const memoryManager = new MemoryManager(logger);
  const wizardManager = new SetupWizardManager(logger);
  const skillManager = new SkillManager(logger);
  const chatProvider = new ChatViewProvider(
    context.extensionUri,
    bridgeManager,
    claudeClient,
    sessionStore,
    rulesSync,
    profileStore,
    skillManager
  );

  // 云端验证通过后，受信任的工程可被同账号手机发现。
  const phone = new PhoneLink(chatProvider, sessionStore);
  context.subscriptions.push(phone, vscode.commands.registerCommand(
    "claudeBridge.phone", () => phone.manage()
  ));

  // 注册左侧 Agent 聊天面板
  context.subscriptions.push(
    logger,
    profileStore,
    localMcpManager,
    bridgeManager,
    wizardManager,
    vscode.window.registerWebviewViewProvider(
      ChatViewProvider.viewId,
      chatProvider,
      { webviewOptions: { retainContextWhenHidden: true } }
    )
  );

  // 创建左下角状态栏一键按钮
  const statusBar = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    100
  );
  statusBar.command = "claudeBridge.showMenu";
  statusBar.show();
  context.subscriptions.push(statusBar);

  const updateStatusBar = (state: BridgeState) => {
    const profileName = profileStore.getActiveProfile().name;
    switch (state.status) {
      case "connected":
        statusBar.text = `$(plug) ${profileName}: 已连接`;
        statusBar.backgroundColor = undefined;
        statusBar.tooltip = `渡渡鸟 · ${profileName}\n${state.detail}\n${runtimeKind()} · 设备 ${localMcpManager.machineId.slice(0, 8)} · 远程网关端口 ${localMcpManager.remoteGatewayPort(getBridgeConfig())}\n点击打开渡渡鸟快捷菜单`;
        break;
      case "connecting":
        statusBar.text = `$(sync~spin) ${profileName}: 连接中`;
        statusBar.backgroundColor = undefined;
        statusBar.tooltip = state.detail;
        break;
      case "error":
        statusBar.text = `$(error) ${profileName}: 连接异常`;
        statusBar.backgroundColor = new vscode.ThemeColor(
          "statusBarItem.errorBackground"
        );
        statusBar.tooltip = `${state.detail}\n点击重连或查看诊断日志`;
        break;
      default:
        statusBar.text = `$(debug-disconnect) ${profileName}: ${state.detail.includes("手动断开") ? "已断开" : "未连接"}`;
        statusBar.backgroundColor = undefined;
        statusBar.tooltip = `${state.detail || "点击一键连接本地 DevSpace 与远程 Claude"}\n点击打开渡渡鸟快捷菜单`;
        break;
    }
  };

  let prevBridgeStatus = bridgeManager.getState().status;
  updateStatusBar(bridgeManager.getState());
  context.subscriptions.push(
    bridgeManager.onDidChangeState((st) => {
      updateStatusBar(st);
      if (st.status === "connected" && prevBridgeStatus !== "connected") {
        void chatProvider.refreshQuota();
        const cfg = getBridgeConfig();
        void rulesSync.sync(cfg, { includeLocal: cfg.syncLocalRules });
        if (cfg.syncLocalSkills) {
          void skillManager.syncToRemote(cfg, { force: false });
        }
      }
      prevBridgeStatus = st.status;
    }),
    profileStore.onDidChangeActiveProfile(() => {
      bridgeManager?.stopTunnelIfTargetChanged(getBridgeConfig());
      updateStatusBar(bridgeManager!.getState());
    })
  );

  const openSettingsPanel = (
    focusSection?: "server" | "memory",
    initialTab?: "server" | "knowledge" | "preferences" | "wizard"
  ) =>
    SettingsPanel.show({
      extensionUri: context.extensionUri,
      bridge: bridgeManager!,
      rulesSync,
      memory: memoryManager,
      wizard: wizardManager,
      profiles: profileStore,
      skills: skillManager,
      localMcps: localMcpManager,
      sessions: sessionStore,
      logger,
      focusSection,
      initialTab,
    });

  // 代码编辑器就地批注控制器：仅通过右键命令按需在选中代码下方弹出输入框，不在行号槽常驻 + 号
  const codeReviewController = vscode.comments.createCommentController(
    "duduniao-code-review",
    "渡渡鸟代码批注"
  );
  codeReviewController.options = {
    prompt: "写下针对这段代码的疑问或修改意见… (Enter 加入批注，Shift+Enter 换行，Esc 取消)",
    placeHolder: "写下针对这段代码的疑问或修改意见… (Enter 加入批注，Shift+Enter 换行)",
  };
  const draftCodeAnnotations = new Map<
    vscode.CommentThread,
    Omit<CodeReviewInput, "comment">
  >();
  let activeDraftThread: vscode.CommentThread | undefined;
  context.subscriptions.push(codeReviewController, {
    dispose: () => {
      for (const thread of draftCodeAnnotations.keys()) {
        thread.dispose();
      }
      draftCodeAnnotations.clear();
      activeDraftThread = undefined;
    },
  });

  // 注册全部插件命令
  context.subscriptions.push(
    vscode.commands.registerCommand("claudeBridge.annotateSelection", () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        vscode.window.showInformationMessage("请先打开一个代码文件。");
        return;
      }

      // 清理上一次未提交的临时批注框，避免编辑器里残留多个输入框
      for (const oldThread of draftCodeAnnotations.keys()) {
        oldThread.dispose();
      }
      draftCodeAnnotations.clear();
      activeDraftThread = undefined;

      const selection = editor.selection;
      let range: vscode.Range;
      if (selection.isEmpty) {
        range = editor.document.lineAt(selection.active.line).range;
      } else {
        range = new vscode.Range(selection.start, selection.end);
      }

      const startLine = range.start.line + 1;
      let endLine = range.end.line + 1;
      if (!selection.isEmpty && range.end.character === 0 && endLine > startLine) {
        endLine -= 1;
      }

      let quote = editor.document.getText(range).replace(/\r\n/g, "\n").trim();
      if (!quote) {
        quote = editor.document.lineAt(range.start.line).text.trim();
      }
      if (!quote) {
        vscode.window.showInformationMessage("当前行是空行，请选中要批注的代码。");
        return;
      }

      const filePath = editor.document.uri.fsPath;
      const relPath = vscode.workspace.asRelativePath(editor.document.uri, false);
      const lineLabel = startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`;

      const thread = codeReviewController.createCommentThread(editor.document.uri, range, []);
      thread.canReply = true;
      thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
      thread.label = `渡渡鸟批注 · ${path.basename(filePath)}:${lineLabel}`;

      draftCodeAnnotations.set(thread, {
        filePath,
        relPath,
        startLine,
        endLine,
        languageId: editor.document.languageId,
        quote,
      });
      activeDraftThread = thread;

      // 等 VS Code 挂载完行内批注框后，自动把光标聚焦到批注输入框，直接打字即可
      setTimeout(() => {
        if (activeDraftThread === thread) {
          void vscode.commands.executeCommand("editor.action.nextCommentThreadAction");
        }
      }, 80);
    }),

    vscode.commands.registerCommand(
      "claudeBridge.submitCodeAnnotation",
      async (reply?: vscode.CommentReply) => {
        if (!reply || !reply.thread) {
          return;
        }
        const draft = draftCodeAnnotations.get(reply.thread);
        draftCodeAnnotations.delete(reply.thread);
        if (activeDraftThread === reply.thread) {
          activeDraftThread = undefined;
        }
        reply.thread.dispose();
        if (!draft) {
          return;
        }
        await chatProvider.addCodeReview({
          ...draft,
          comment: (reply.text ?? "").trim(),
        });
        vscode.window.setStatusBarMessage("$(comment) 已加入渡渡鸟待发送批注", 2500);
      }
    ),

    vscode.commands.registerCommand(
      "claudeBridge.cancelCodeAnnotation",
      (arg?: vscode.CommentReply | vscode.CommentThread) => {
        const thread = (arg && "thread" in arg ? arg.thread : arg) ?? activeDraftThread;
        if (!thread) {
          return;
        }
        draftCodeAnnotations.delete(thread);
        if (activeDraftThread === thread) {
          activeDraftThread = undefined;
        }
        thread.dispose();
        void vscode.commands.executeCommand("workbench.action.focusActiveEditorGroup");
      }
    ),

    vscode.commands.registerCommand("claudeBridge.connect", async () => {
      const ok = await bridgeManager?.connect(true);
      if (ok) {
        vscode.window.showInformationMessage("渡渡鸟已连接成功。");
      } else {
        vscode.window.showErrorMessage(
          "渡渡鸟连接失败，请点击状态栏查看诊断日志或打开设置中心。"
        );
      }
    }),

    vscode.commands.registerCommand("claudeBridge.disconnect", () => {
      bridgeManager?.disconnect();
      vscode.window.showInformationMessage("渡渡鸟已断开连接。");
    }),

    vscode.commands.registerCommand("claudeBridge.openChat", async () => {
      await vscode.commands.executeCommand("claudeBridge.chatView.focus");
    }),

    vscode.commands.registerCommand("claudeBridge.openTerminal", async () => {
      if (bridgeManager && bridgeManager.getState().status !== "connected") {
        if (!await bridgeManager.connect(false)) {
          void vscode.window.showErrorMessage(bridgeManager.getState().detail);
          return;
        }
      }
      terminalManager?.openRemoteClaudeTerminal(getBridgeConfig());
    }),

    vscode.commands.registerCommand("claudeBridge.sendSelection", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        vscode.window.showInformationMessage("请先打开一个代码文件。");
        return;
      }
      const selection = editor.selection;
      const selectedText = editor.document.getText(selection);
      const filePath = editor.document.uri.fsPath;
      const baseName = path.basename(filePath);

      const att: ContextAttachment = selectedText.trim()
        ? {
            id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            type: "selection",
            filePath,
            startLine: selection.start.line + 1,
            endLine: selection.end.line + 1,
            label: `${baseName}:${selection.start.line + 1}-${selection.end.line + 1}`,
            content: selectedText,
          }
        : {
            id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            type: "file",
            filePath,
            label: baseName,
          };

      await chatProvider.addContextAttachment(att);
    }),

    vscode.commands.registerCommand("claudeBridge.addCurrentFile", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) {
        vscode.window.showInformationMessage("当前没有打开的文件。");
        return;
      }
      const filePath = editor.document.uri.fsPath;
      const att: ContextAttachment = {
        id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        type: "file",
        filePath,
        label: path.basename(filePath),
      };
      await chatProvider.addContextAttachment(att);
    }),

    vscode.commands.registerCommand("claudeBridge.showLogs", () => {
      logger.showChannel();
    }),

    vscode.commands.registerCommand("claudeBridge.openLogFile", async () => {
      await logger.openLogFile();
    }),

    vscode.commands.registerCommand("claudeBridge.openSettings", () => {
      openSettingsPanel("server", "server");
    }),

    vscode.commands.registerCommand("claudeBridge.openSetupWizard", () => {
      openSettingsPanel(undefined, "wizard");
    }),

    vscode.commands.registerCommand("claudeBridge.openLocalRules", async () => {
      await memoryManager.openLocalClaudeMd(getBridgeConfig());
    }),

    vscode.commands.registerCommand("claudeBridge.syncRules", async () => {
      const cfg = getBridgeConfig();
      const res = await rulesSync.sync(cfg, { force: true });
      if (res.ok) {
        vscode.window.showInformationMessage(res.message);
      } else {
        vscode.window.showWarningMessage(res.message);
      }
    }),

    vscode.commands.registerCommand(
      "claudeBridge.viewRemoteMemories",
      async () => {
        const panel = openSettingsPanel("memory", "knowledge");
        await panel.triggerPullMemories();
      }
    ),

    vscode.commands.registerCommand("claudeBridge.showMenu", async () => {
      const state = bridgeManager?.getState();
      const items: Array<vscode.QuickPickItem & { action: string }> = [
        {
          label: "$(comment-discussion) 打开渡渡鸟聊天面板",
          description: "流式对话 + 工具卡片 + 文件行号跳转",
          action: "chat",
        },
        {
          label: "$(gear) 打开可视化设置中心",
          description: "服务器、代理、测试连接、规则与远程记忆",
          action: "settings",
        },
        {
          label: "$(rocket) 打开新机配置向导",
          description: "4 步图形化一键配置本地 DevSpace、新 VPS 与免客户端网页登录",
          action: "wizard",
        },
        {
          label: "$(terminal) 打开原生远程 Claude 终端",
          description: "交互式 CLI（支持 /mcp、/usage 等命令）",
          action: "terminal",
        },
        {
          label:
            state?.status === "connected"
              ? "$(sync) 重新连接（刷新隧道）"
              : "$(plug) 一键连接远程 Claude",
          description: state?.detail ?? "",
          action: "connect",
        },
        {
          label: "$(book) 打开本地 CLAUDE.md",
          description: "编辑个人偏好与编码规范",
          action: "openLocalRules",
        },
        {
          label: "$(cloud-download) 拉取并查看远程 Claude 记忆",
          description: "查看远程自动记住的习惯并备份到本地",
          action: "viewRemoteMemories",
        },
        {
          label: "$(sync) 立即同步本地 CLAUDE.md 到远程",
          description: "无损合并到远程 ~/.claude/CLAUDE.md",
          action: "syncRules",
        },
        {
          label: "$(file-text) 打开诊断日志文件 (bridge.log)",
          description: "~/.claude-bridge/bridge.log（含断线原因与耗时）",
          action: "openLogFile",
        },
        {
          label: "$(debug-disconnect) 断开连接",
          description: "断开本窗口隧道，保留本机 DevSpace",
          action: "disconnect",
        },
      ];

      const picked = await vscode.window.showQuickPick(items, {
        placeHolder: `DuDuNiao · 渡渡鸟 (${state?.detail ?? "未连接"})`,
      });
      if (!picked) {
        return;
      }
      const actionMap: Record<string, string> = {
        chat: "claudeBridge.openChat",
        settings: "claudeBridge.openSettings",
        wizard: "claudeBridge.openSetupWizard",
        terminal: "claudeBridge.openTerminal",
        connect: "claudeBridge.connect",
        disconnect: "claudeBridge.disconnect",
        openLocalRules: "claudeBridge.openLocalRules",
        viewRemoteMemories: "claudeBridge.viewRemoteMemories",
        syncRules: "claudeBridge.syncRules",
        openLogFile: "claudeBridge.openLogFile",
      };
      const cmd = actionMap[picked.action];
      if (cmd) {
        await vscode.commands.executeCommand(cmd);
      }
    }),

    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("claudeBridge.sshProxy")) {
        setRuntimeDirectFallback(getBridgeConfig(), false);
        if (bridgeManager?.getState().status === "connected") {
          void bridgeManager.connect(true);
        }
      }
      if (
        e.affectsConfiguration("claudeBridge") ||
        e.affectsConfiguration("ec2Claude")
      ) {
        chatProvider.syncState();
      }
    })
  );

  // 每次手动重连或断线自动重连前，自动向云端核对最新绑定服务器（后台换机后同事无需重登）
  let lastCloudSyncAt = 0;
  bridgeManager.setBeforeConnectSync(async (forceReconnect) => {
    if (!getCloudSession()) {
      return { status: "ok" };
    }
    const now = Date.now();
    if (!forceReconnect && now - lastCloudSyncAt < 3_000) {
      return { status: "ok" };
    }
    const syncRes = await refreshCloudSessionOnStartup(profileStore);
    if (syncRes.status === "synced") {
      lastCloudSyncAt = Date.now();
      chatProvider.syncState();
      if (syncRes.changed) {
        logger.info("Cloud", "检测到后台已切换绑定服务器，已自动更新连接目标");
      }
      return { status: "ok" };
    }
    if (syncRes.status === "revoked") {
      chatProvider.syncState();
      void vscode.window.showWarningMessage(`渡渡鸟账号已下线：${syncRes.reason}`);
      return { status: "revoked", reason: syncRes.reason };
    }
    return { status: "ok" };
  });

  // 启动时先向云端核对账号启用状态与最新绑定服务器，再自动连接
  void (async () => {
    const syncRes = await refreshCloudSessionOnStartup(profileStore);
    phone.start();
    if (syncRes.status === "synced") {
      lastCloudSyncAt = Date.now();
    }
    chatProvider.syncState();
    if (syncRes.status === "revoked") {
      bridgeManager?.disconnect();
      void vscode.window.showWarningMessage(`渡渡鸟账号已下线：${syncRes.reason}`);
      return;
    }
    const cfg = getBridgeConfig();
    if (cfg.autoConnect && cfg.sshHost && cfg.sshKeyPath) {
      void bridgeManager?.connect(false);
    }
  })();
}

export function deactivate(): void {
  unregisterWindowWorkspaceRoots();
  terminalManager?.dispose();
  bridgeManager?.dispose();
}
