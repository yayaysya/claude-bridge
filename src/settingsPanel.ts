import * as crypto from "crypto";
import * as vscode from "vscode";
import { BridgeManager } from "./bridgeManager";
import {
  BridgeConfig,
  ChatTheme,
  getBridgeConfig,
  getEngineDisplayName,
  normalizeEngineType,
  resolveSshProxy,
  updateBridgeConfigValues,
  updateChatTheme,
} from "./config";
import {
  clearCloudSessionAndKey,
  getCloudSession,
  loginWithCloudAccount,
} from "./cloudProfileClient";
import { BridgeLogger } from "./logger";
import { LocalMcpManager, parseLocalMcpImportText } from "./localMcpManager";
import { MemoryManager, RemoteMemoryItem } from "./memoryManager";
import { ProfileStore } from "./profileStore";
import { RulesSyncManager } from "./rulesSync";
import { SessionStore } from "./sessionStore";
import { SetupWizardManager } from "./setupWizard";
import { SkillManager } from "./skillManager";

export type SettingsTabId = "server" | "knowledge" | "preferences" | "wizard";

/**
 * 极简三卡片「个人偏好设置」面板（纯用户终端形态）
 * 所有服务器装机与账号签发已剥离至独立网页管理后台 duduniao-admin，
 * 本面板仅保留：1. 账号状态与登录/退出  2. 外观与主题色卡  3. 个人对话偏好与本地扩展。
 */
export class SettingsPanel {
  private static currentPanel: SettingsPanel | undefined;

  private readonly panel: vscode.WebviewPanel;
  private readonly disposables: vscode.Disposable[] = [];
  private cachedMemories: RemoteMemoryItem[] = [];

  public static show(params: {
    extensionUri: vscode.Uri;
    bridge: BridgeManager;
    rulesSync: RulesSyncManager;
    memory: MemoryManager;
    wizard: SetupWizardManager;
    profiles: ProfileStore;
    skills: SkillManager;
    localMcps: LocalMcpManager;
    sessions: SessionStore;
    logger: BridgeLogger;
    focusSection?: "server" | "memory";
    initialTab?: SettingsTabId;
  }): SettingsPanel {
    if (SettingsPanel.currentPanel) {
      SettingsPanel.currentPanel.panel.reveal(vscode.ViewColumn.One);
      SettingsPanel.currentPanel.syncState();
      return SettingsPanel.currentPanel;
    }

    const panel = vscode.window.createWebviewPanel(
      "claudeBridge.settings",
      "渡渡鸟 · 个人偏好设置",
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.joinPath(params.extensionUri, "media"),
          vscode.Uri.joinPath(params.extensionUri, "dist"),
        ],
      }
    );

    SettingsPanel.currentPanel = new SettingsPanel(
      panel,
      params.extensionUri,
      params.bridge,
      params.rulesSync,
      params.memory,
      params.profiles,
      params.skills,
      params.localMcps,
      params.logger
    );

    SettingsPanel.currentPanel.syncState();
    return SettingsPanel.currentPanel;
  }

  private constructor(
    panel: vscode.WebviewPanel,
    private readonly extensionUri: vscode.Uri,
    private readonly bridge: BridgeManager,
    private readonly rulesSync: RulesSyncManager,
    private readonly memory: MemoryManager,
    private readonly profiles: ProfileStore,
    private readonly skills: SkillManager,
    private readonly localMcps: LocalMcpManager,
    private readonly logger: BridgeLogger
  ) {
    this.panel = panel;
    this.cachedMemories = this.memory.listCachedBackups();
    this.panel.webview.html = this.renderHtml(this.panel.webview);

    this.disposables.push(
      this.panel.onDidDispose(() => this.dispose()),
      this.bridge.onDidChangeState(() => this.syncState()),
      this.profiles.onDidChangeActiveProfile(() => this.syncState()),
      this.localMcps.onDidChange(() => this.syncState()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (
          e.affectsConfiguration("claudeBridge") ||
          e.affectsConfiguration("ec2Claude")
        ) {
          this.syncState();
        }
      }),
      this.panel.webview.onDidReceiveMessage((msg) => {
        void this.handleMessage(msg);
      })
    );
  }

  public async triggerPullMemories(): Promise<void> {
    const res = await this.memory.pullRemoteMemories(getBridgeConfig());
    this.cachedMemories = res.items;
    this.syncState();
    this.postToast(res.ok, res.message);
  }

  private postToast(ok: boolean, message: string): void {
    void this.panel.webview.postMessage({ type: "toast", ok, message });
  }

  private syncState(): void {
    const cfg = getBridgeConfig();
    const active = this.profiles.getActiveProfile();
    const cloudSess = getCloudSession();
    const isLoggedIn = Boolean(active.sshHost && active.sshKeyPath);
    const engine = normalizeEngineType(active.engine);

    void this.panel.webview.postMessage({
      type: "state",
      payload: {
        isLoggedIn,
        account: cloudSess
          ? {
              name: cloudSess.account,
              displayName: cloudSess.displayName,
              loggedInAt: cloudSess.loggedInAt,
            }
          : isLoggedIn
            ? { name: active.name || "已授权终端", displayName: "", loggedInAt: 0 }
            : null,
        engineLabel: getEngineDisplayName(engine),
        bridge: this.bridge.getState(),
        preferences: {
          sshProxy: cfg.sshProxy,
          chatTheme: cfg.chatTheme,
          autoConnect: cfg.autoConnect,
          autoReconnect: cfg.autoReconnect,
          autoAttachWorkspaceContext: cfg.autoAttachWorkspaceContext,
          syncLocalRules: cfg.syncLocalRules,
          syncLocalSkills: cfg.syncLocalSkills,
        },
        localMcps: this.localMcps.listServers(),
        memoriesCount: this.cachedMemories.length,
      },
    });
  }

  private async handleMessage(msg: Record<string, unknown>): Promise<void> {
    const type = String(msg.type ?? "");

    switch (type) {
      case "ready":
        this.syncState();
        break;

      case "cloudLogin": {
        const account = String(msg.account ?? "").trim();
        const secret = String(msg.secret ?? "").trim();
        const res = await loginWithCloudAccount(account, secret, this.profiles);
        if (!res.ok) {
          void this.panel.webview.postMessage({
            type: "loginResult",
            ok: false,
            message: res.error || "账号或密码不正确",
          });
          break;
        }
        const connected = await this.bridge.connect(true);
        if (connected) {
          await this.localMcps.syncToRemote(getBridgeConfig(), [], { force: true });
        }
        this.logger.info("Cloud", `终端账号「${res.account}」已登录`);
        this.syncState();
        void this.panel.webview.postMessage({
          type: "loginResult",
          ok: true,
          message: connected
            ? `已登录「${res.account}」并连通安全通道`
            : `已登录「${res.account}」，但当前网络尚未连通：${this.bridge.getState().detail}`,
        });
        break;
      }

      case "cloudLogout": {
        const activeKey = this.profiles.getActiveProfile().sshKeyPath;
        this.bridge.disconnect();
        clearCloudSessionAndKey(activeKey);
        await this.profiles.resetToLoggedOut();
        this.logger.info("Cloud", "已退出当前账号并清理本地临时密钥");
        this.syncState();
        this.postToast(true, "已退出登录并清除本机临时凭证。");
        break;
      }

      case "reconnect": {
        const ok = await this.bridge.connect(true);
        this.syncState();
        this.postToast(
          ok,
          ok ? "安全通道已重新连接。" : `连接未成功：${this.bridge.getState().detail}`
        );
        break;
      }

      case "disconnect": {
        this.bridge.disconnect();
        this.syncState();
        this.postToast(true, "已断开连接并暂停自动重连。");
        break;
      }

      case "saveSshProxy": {
        const sshProxy = String(msg.value ?? "").trim();
        const cfg = getBridgeConfig();
        if (sshProxy !== "off" && sshProxy !== "auto" &&
            (!/^((http|socks5):\/\/)?[\w.-]+:\d+$/i.test(sshProxy) ||
             !resolveSshProxy({ ...cfg, sshProxy }))) {
          this.postToast(false, "请填写 HTTP 或 SOCKS5 代理地址，例如 http://127.0.0.1:7890");
          break;
        }
        await updateBridgeConfigValues({ sshProxy });
        this.syncState();
        const saved = getBridgeConfig().sshProxy === sshProxy;
        this.postToast(saved, saved ? "已保存，已连接的窗口会在切换线路时重连。" : "当前工作区覆盖了用户设置，请检查 sshProxy。");
        break;
      }

      case "setTheme": {
        const theme = String(msg.theme ?? "claude") as ChatTheme;
        await updateChatTheme(theme);
        this.syncState();
        break;
      }

      case "togglePref": {
        const key = String(msg.key ?? "");
        const value = Boolean(msg.value);
        const allowed: Array<keyof BridgeConfig> = [
          "autoConnect",
          "autoReconnect",
          "autoAttachWorkspaceContext",
          "syncLocalRules",
          "syncLocalSkills",
        ];
        if (allowed.includes(key as keyof BridgeConfig)) {
          await updateBridgeConfigValues({ [key]: value } as Partial<BridgeConfig>);
          this.syncState();
        }
        break;
      }

      case "openLocalRules":
        await this.memory.openLocalClaudeMd(getBridgeConfig());
        break;

      case "syncRulesAndSkills": {
        const cfg = getBridgeConfig();
        const r1 = await this.rulesSync.sync(cfg, { force: true });
        const r2 = await this.skills.syncToRemote(cfg, { force: true });
        this.postToast(r1.ok && r2.ok, `${r1.message} · ${r2.message}`);
        break;
      }

      case "importLocalMcp": {
        const raw = String(msg.raw ?? "").trim();
        const parsed = parseLocalMcpImportText(raw);
        if (!parsed.ok) {
          this.postToast(false, parsed.error || "解析本地 MCP 配置失败");
          break;
        }
        const names: string[] = [];
        for (const item of parsed.servers) {
          const saved = this.localMcps.upsertServer(item);
          names.push(saved.name);
        }
        const syncRes = await this.localMcps.syncToRemote(getBridgeConfig(), [], {
          force: true,
        });
        this.syncState();
        this.postToast(
          syncRes.ok,
          `已导入本地 MCP (${names.join(", ")})。${syncRes.message}`
        );
        break;
      }

      case "toggleLocalMcp": {
        const name = String(msg.name ?? "");
        const enabled = Boolean(msg.enabled);
        this.localMcps.setServerEnabled(name, enabled);
        await this.localMcps.syncToRemote(getBridgeConfig(), [], { force: true });
        this.syncState();
        break;
      }

      case "removeLocalMcp": {
        const name = String(msg.name ?? "");
        this.localMcps.deleteServer(name);
        await this.localMcps.syncToRemote(getBridgeConfig(), [name], { force: true });
        this.syncState();
        break;
      }

      case "openLogFile":
        await this.logger.openLogFile();
        break;
    }
  }

  private renderHtml(webview: vscode.Webview): string {
    const nonce = crypto.randomBytes(16).toString("hex");
    const cssUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "media", "settings.css")
    );
    const jsUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "dist", "settings.js")
    );

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>个人偏好设置</title>
  <link rel="stylesheet" href="${cssUri}" />
</head>
<body>
  <div class="pref-page">
    <header class="pref-header">
      <div>
        <h1>个人偏好设置</h1>
        <p class="pref-breadcrumb">设置 / 偏好设置 / 账号与外观</p>
      </div>
      <div id="toastPill" class="toast-pill" style="display:none;"></div>
    </header>

    <!-- 卡片 1：账号状态 / 登录卡（重色焦点锚点） -->
    <section class="pref-card focal-card" id="accountCard">
      <div id="accountLoggedInView" style="display:none;">
        <div class="account-status-row">
          <div class="account-status-left">
            <div class="node-glyph">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
                <circle cx="6" cy="6" r="2.2"/><circle cx="18" cy="6" r="2.2"/><circle cx="6" cy="18" r="2.2"/><circle cx="18" cy="18" r="2.2"/>
                <path d="M8 8l8 8M16 8l-8 8"/>
              </svg>
            </div>
            <div>
              <div class="account-title-line">
                <span id="accTitleText" class="account-name">账号状态</span>
                <span id="accBadgeTag" class="badge-tag">端到端加密</span>
              </div>
              <div class="account-conn-line">
                <span id="accConnDot" class="status-dot"></span>
                <span id="accConnText" class="conn-label">检测中</span>
              </div>
              <div id="accMetaText" class="account-sub">默认 AI 引擎 · 本地工作区隔离保护</div>
            </div>
          </div>
          <div class="account-actions">
            <button id="reconnectBtn" type="button" class="btn-subtle">重新连接</button>
            <button id="disconnectBtn" type="button" class="btn-subtle">断开连接</button>
            <button id="logoutBtn" type="button" class="btn-subtle danger-hover">退出登录</button>
          </div>
        </div>
      </div>

      <div id="accountLoginView" style="display:none;">
        <div class="login-card-head">
          <h2>账号登录</h2>
          <p>输入分配的账号和密码即可连通 AI 安全通道（支持直接粘贴「账号 + 密码」整段文本）。</p>
        </div>
        <div class="login-grid">
          <div class="input-group">
            <label for="loginAccInput">账号</label>
            <input id="loginAccInput" type="text" placeholder="请输入账号" autocomplete="off" />
          </div>
          <div class="input-group">
            <label for="loginSecInput">密码</label>
            <input id="loginSecInput" type="password" placeholder="••••••••" autocomplete="off" />
          </div>
          <div class="input-group action-col">
            <button id="loginSubmitBtn" type="button" class="btn-terracotta">登录并连接</button>
          </div>
        </div>
        <div id="loginMsgBox" class="login-msg"></div>
      </div>
    </section>

    <!-- 卡片 2：外观与主题色卡 -->
    <section class="pref-card">
      <h2 class="card-title">外观与主题</h2>
      <div class="theme-swatches" id="themeSwatches">
        <button type="button" class="swatch-card" data-theme="claude">
          <span class="swatch-dot" style="background:#cb5d38;"></span>
          <span>碳黑暖橙</span>
        </button>
        <button type="button" class="swatch-card" data-theme="codex">
          <span class="swatch-dot" style="background:#e5e5e5;"></span>
          <span>极简黑白</span>
        </button>
        <button type="button" class="swatch-card" data-theme="feishu">
          <span class="swatch-dot" style="background:#3370ff;"></span>
          <span>深蓝夜空</span>
        </button>
        <button type="button" class="swatch-card" data-theme="wechat">
          <span class="swatch-dot" style="background:#2aae67;"></span>
          <span>清爽绿意</span>
        </button>
        <button type="button" class="swatch-card" data-theme="vscode">
          <span class="swatch-dot" style="background:#8b8b8b;"></span>
          <span>跟随编辑器</span>
        </button>
      </div>
    </section>

    <!-- 卡片 3：偏好设置开关卡 -->
    <section class="pref-card">
      <h2 class="card-title">SSH 连接方式</h2>
      <div class="input-group">
        <select id="proxyMode" aria-label="SSH 连接方式">
          <option value="auto">自动（读取环境变量，失败时可直连）</option>
          <option value="off">直连（不使用代理）</option>
          <option value="custom">指定代理（仅使用代理）</option>
        </select>
        <input id="proxyAddress" type="text" aria-label="代理地址" placeholder="http://127.0.0.1:7890" hidden>
        <div class="switch-desc">支持 HTTP 和 SOCKS5。切换线路会重连已连接的窗口，请先等当前任务结束。</div>
        <button id="saveProxy" type="button" class="btn-subtle">保存连接方式</button>
      </div>
    </section>
    <section class="pref-card">
      <h2 class="card-title">偏好设置</h2>
      <div class="switch-list">
        <div class="switch-row">
          <div>
            <div class="switch-label">启动时自动连接安全通道</div>
            <div class="switch-desc">打开 VS Code 时自动建立加密桥接</div>
          </div>
          <button type="button" class="ios-switch" data-pref="autoConnect"><span class="knob"></span></button>
        </div>
        <div class="switch-row">
          <div>
            <div class="switch-label">断线后自动恢复连接</div>
            <div class="switch-desc">网络波动或电脑休眠唤醒后自动重连</div>
          </div>
          <button type="button" class="ios-switch" data-pref="autoReconnect"><span class="knob"></span></button>
        </div>
        <div class="switch-row">
          <div>
            <div class="switch-label">自动附带当前工作区上下文</div>
            <div class="switch-desc">提问时自动携带活动文件、光标行号与 Git 变更摘要</div>
          </div>
          <button type="button" class="ios-switch" data-pref="autoAttachWorkspaceContext"><span class="knob"></span></button>
        </div>
        <div class="switch-row">
          <div>
            <div class="switch-label">自动同步本地个人规则 (CLAUDE.md)</div>
            <div class="switch-desc">连接就绪时将本地编码习惯无损同步至云端会话</div>
          </div>
          <button type="button" class="ios-switch" data-pref="syncLocalRules"><span class="knob"></span></button>
        </div>
        <div class="switch-row">
          <div>
            <div class="switch-label">自动同步本地 Skill 技能包</div>
            <div class="switch-desc">增量同步 ~/.claude/skills 目录下的个人技能</div>
          </div>
          <button type="button" class="ios-switch" data-pref="syncLocalSkills"><span class="knob"></span></button>
        </div>
      </div>

      <!-- 低调的个人扩展与诊断抽屉 -->
      <details class="ext-drawer">
        <summary>个人本地规则、自定义 MCP 与诊断日志</summary>
        <div class="ext-drawer-body">
          <div class="drawer-actions">
            <button id="openRulesBtn" type="button" class="btn-subtle">编辑本地 CLAUDE.md</button>
            <button id="syncNowBtn" type="button" class="btn-subtle">立即同步规则与 Skill</button>
            <button id="openLogBtn" type="button" class="btn-subtle">查看连接诊断日志</button>
          </div>
          <div class="mcp-mini-box">
            <div class="mcp-mini-label">导入个人本地 stdio MCP（可选，粘贴 claude mcp add 命令或 JSON）：</div>
            <div class="mcp-input-row">
              <input id="mcpRawInput" type="text" placeholder="例如 claude mcp add my-tool -- npx -y @modelcontextprotocol/server-..." />
              <button id="mcpAddBtn" type="button" class="btn-subtle">导入</button>
            </div>
            <div id="mcpItemsList" class="mcp-items-list"></div>
          </div>
        </div>
      </details>
    </section>
  </div>

  <script nonce="${nonce}" src="${jsUri}"></script>
</body>
</html>`;
  }

  public dispose(): void {
    SettingsPanel.currentPanel = undefined;
    while (this.disposables.length) {
      this.disposables.pop()?.dispose();
    }
  }
}
