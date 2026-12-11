import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFile } from "child_process";
import * as vscode from "vscode";
import { BridgeManager } from "./bridgeManager";
import {
  AgentEngineType,
  BridgeConfig,
  buildBaseSshArgs,
  ChatTheme,
  EffortLevel,
  expandHomePath,
  getBridgeConfig,
  getEngineDisplayName,
  normalizeEngineType,
  PermissionMode,
  resolveRemoteCliPath,
  resolveSshProxy,
  updateBridgeConfigValues,
  updateChatTheme,
  updateWindowEffort,
  updateWindowModel,
  updateWindowPermissionMode,
} from "./config";
import { BridgeLogger } from "./logger";
import { MemoryManager, RemoteMemoryItem } from "./memoryManager";
import { RulesSyncManager } from "./rulesSync";
import { LocalSetupStatus, SetupWizardManager } from "./setupWizard";
import {
  ProfileStore,
  ServerProfile,
  profileToBridgeConfig,
} from "./profileStore";
import {
  buildDefaultExportFileName,
  decryptProfileBundle,
  encryptProfileBundle,
  installImportedSshKey,
  parseEncryptedProfileBundle,
} from "./profileShare";
import { HabitSuggestion, SkillManager } from "./skillManager";
import {
  LocalMcpManager,
  parseLocalMcpImportText,
} from "./localMcpManager";
import { SessionStore } from "./sessionStore";

export type SettingsTabId = "server" | "knowledge" | "preferences" | "wizard";

/**
 * 专属可视化「设置中心」+「新机配置向导」WebviewPanel
 * 单例模式：重复打开时自动聚焦已有标签页。
 */
export class SettingsPanel {
  private static currentPanel: SettingsPanel | undefined;

  private readonly panel: vscode.WebviewPanel;
  private readonly disposables: vscode.Disposable[] = [];
  private cachedMemories: RemoteMemoryItem[] = [];
  private cachedHabits: HabitSuggestion[] = [];
  private cachedLocalStatus: LocalSetupStatus | undefined;
  private wizardTargetProfileId = "";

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
      SettingsPanel.currentPanel.syncState(
        params.focusSection,
        params.initialTab
      );
      if (params.initialTab === "wizard") {
        void SettingsPanel.currentPanel.refreshLocalWizardStatus();
      }
      return SettingsPanel.currentPanel;
    }

    const panel = vscode.window.createWebviewPanel(
      "claudeBridge.settings",
      "DuDuNiao · 渡渡鸟 设置中心",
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
      params.wizard,
      params.profiles,
      params.skills,
      params.localMcps,
      params.sessions,
      params.logger
    );

    SettingsPanel.currentPanel.syncState(
      params.focusSection,
      params.initialTab
    );
    void SettingsPanel.currentPanel.refreshLocalWizardStatus();
    return SettingsPanel.currentPanel;
  }

  private constructor(
    panel: vscode.WebviewPanel,
    private readonly extensionUri: vscode.Uri,
    private readonly bridge: BridgeManager,
    private readonly rulesSync: RulesSyncManager,
    private readonly memory: MemoryManager,
    private readonly wizard: SetupWizardManager,
    private readonly profiles: ProfileStore,
    private readonly skills: SkillManager,
    private readonly localMcps: LocalMcpManager,
    private readonly sessions: SessionStore,
    private readonly logger: BridgeLogger
  ) {
    this.panel = panel;
    this.cachedMemories = this.memory.listCachedBackups();
    this.wizardTargetProfileId = this.profiles.getActiveProfile().id;
    this.panel.webview.html = this.renderHtml(this.panel.webview);

    this.disposables.push(
      this.panel.onDidDispose(() => this.dispose()),
      this.bridge.onDidChangeState(() => this.syncState()),
      this.wizard.onDidChangeDesktopState(() => this.syncState()),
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

  private async refreshLocalWizardStatus(): Promise<void> {
    this.cachedLocalStatus = await this.wizard.inspectLocalStatus(
      getBridgeConfig()
    );
    this.syncState();
  }

  /** 外部直接触发拉取远程记忆并刷新设置中心记忆列表 */
  public async triggerPullMemories(): Promise<void> {
    await this.handlePullMemories();
  }

  private getWizardTargetProfile(): ServerProfile {
    const found = this.wizardTargetProfileId
      ? this.profiles.getProfileById(this.wizardTargetProfileId)
      : undefined;
    if (found) {
      return found;
    }
    const active = this.profiles.getActiveProfile();
    this.wizardTargetProfileId = active.id;
    return active;
  }

  private getWizardTargetConfig(profile?: ServerProfile): BridgeConfig {
    return profileToBridgeConfig(
      getBridgeConfig(),
      profile ?? this.getWizardTargetProfile()
    );
  }

  private async saveWizardTargetPatch(
    raw: Record<string, unknown> | undefined,
    makeActive = false
  ): Promise<ServerProfile> {
    const target = this.getWizardTargetProfile();
    if (!raw) {
      return makeActive
        ? (await this.profiles.switchProfile(target.id)) ?? target
        : target;
    }
    const patch: Partial<ServerProfile> & { id: string } = { id: target.id };
    if (typeof raw.name === "string" && raw.name.trim()) {
      patch.name = raw.name.trim();
    }
    if (raw.engine === "claude" || raw.engine === "antigravity") {
      patch.engine = raw.engine;
    }
    if (typeof raw.sshHost === "string") {
      patch.sshHost = raw.sshHost.trim();
    }
    if (typeof raw.sshUser === "string" && raw.sshUser.trim()) {
      patch.sshUser = raw.sshUser.trim();
    }
    if (raw.sshPort !== undefined && Number(raw.sshPort) > 0) {
      patch.sshPort = Number(raw.sshPort);
    }
    if (raw.remotePort !== undefined && Number(raw.remotePort) > 0) {
      patch.remotePort = Number(raw.remotePort);
    }
    if (typeof raw.sshKeyPath === "string") {
      patch.sshKeyPath = raw.sshKeyPath.trim();
    }
    if (typeof raw.sshProxy === "string" && raw.sshProxy.trim()) {
      patch.sshProxy = raw.sshProxy.trim();
    }
    if (typeof raw.remoteClaudePath === "string") {
      patch.remoteClaudePath = raw.remoteClaudePath.trim();
    }
    return this.profiles.saveProfile(patch, makeActive);
  }

  public syncState(focusSection?: string, activeTab?: SettingsTabId): void {
    const cfg = getBridgeConfig();
    const wizardTargetProfile = this.getWizardTargetProfile();
    const envProxy =
      process.env.HTTPS_PROXY ||
      process.env.https_proxy ||
      process.env.HTTP_PROXY ||
      process.env.http_proxy ||
      process.env.ALL_PROXY ||
      process.env.all_proxy ||
      "";

    void this.panel.webview.postMessage({
      type: "state",
      payload: {
        config: cfg,
        activeProfile: this.profiles.getActiveProfile(),
        wizardTargetProfile,
        profiles: this.profiles.listProfiles(),
        bridge: this.bridge.getState(),
        envProxy,
        logFilePath: this.logger.getLogFilePath(),
        memoryBackupDir: this.memory.getBackupDir(),
        skillsDir: this.skills.getLocalSkillsDir(),
        skills: this.skills.listLocalSkills(),
        localMcps: this.localMcps.listServers(),
        localMcpConfigPath: this.localMcps.getConfigFilePath(),
        localMcpGateway: this.localMcps.getGatewayStatus(cfg),
        memories: this.cachedMemories,
        habits: this.cachedHabits,
        localStatus: this.cachedLocalStatus ?? null,
        desktopState: this.wizard.getDesktopState(),
        focusSection: focusSection ?? null,
        activeTab: activeTab ?? null,
      },
    });
  }

  private async handleMessage(msg: Record<string, unknown>): Promise<void> {
    const type = String(msg.type ?? "");
    switch (type) {
      case "ready":
        this.syncState();
        void this.refreshLocalWizardStatus();
        break;

      case "copyText": {
        const text = String(msg.text ?? "");
        if (text) {
          await vscode.env.clipboard.writeText(text);
          void this.panel.webview.postMessage({
            type: "toast",
            ok: true,
            message: "已复制到剪贴板。",
          });
        }
        break;
      }

      case "wizardRefreshLocal":
        await this.refreshLocalWizardStatus();
        break;

      case "wizardPickProjectRoot": {
        const picked = await vscode.window.showOpenDialog({
          canSelectFiles: false,
          canSelectFolders: true,
          canSelectMany: false,
          openLabel: "选择要授权给 DevSpace 的项目根目录",
          defaultUri: vscode.Uri.file(os.homedir()),
        });
        if (picked && picked[0]) {
          void this.panel.webview.postMessage({
            type: "wizardPickedRoot",
            path: picked[0].fsPath,
          });
        }
        break;
      }

      case "wizardSetupLocal": {
        const projectRoot = String(msg.projectRoot ?? "").trim();
        void this.panel.webview.postMessage({ type: "wizardBusy", step: "local", busy: true });
        const res = await this.wizard.setupLocalDevspace(
          getBridgeConfig(),
          projectRoot,
          (line) => {
            void this.panel.webview.postMessage({ type: "wizardLog", target: "local", line });
          }
        );
        this.cachedLocalStatus = res.status;
        void this.panel.webview.postMessage({ type: "wizardBusy", step: "local", busy: false });
        this.syncState();
        void this.panel.webview.postMessage({ type: "toast", ok: res.ok, message: res.message });
        break;
      }

      case "selectWizardTarget": {
        const pid = String(msg.profileId ?? "");
        const found = this.profiles.getProfileById(pid);
        if (!found) {
          return;
        }
        this.wizardTargetProfileId = found.id;
        this.syncState();
        break;
      }

      case "createWizardProfile": {
        const name = String(msg.name ?? "").trim();
        const engine = normalizeEngineType(msg.engine);
        const sshHost = String(msg.sshHost ?? "").trim();
        const active = this.profiles.getActiveProfile();
        const created = await this.profiles.createProfile(name, {
          makeActive: false,
          engine,
          sshHost,
        });
        this.wizardTargetProfileId = created.id;
        this.syncState();
        void this.panel.webview.postMessage({
          type: "toast",
          ok: true,
          message: `已在向导中新建目标档案「${created.name}」（远程端口 ${created.remotePort}），当前聊天仍保持在「${active.name}」不受影响。`,
        });
        break;
      }

      case "suggestRemotePort": {
        const sshHost = String(msg.sshHost ?? "").trim();
        const target = this.getWizardTargetProfile();
        const suggested = this.profiles.suggestNextRemotePort(sshHost, target.id);
        void this.panel.webview.postMessage({
          type: "suggestedRemotePort",
          port: suggested,
        });
        break;
      }

      case "saveWizardTarget": {
        const makeActive = Boolean(msg.makeActive);
        const reconnect = Boolean(msg.reconnect);
        const saved = await this.saveWizardTargetPatch(
          msg.target as Record<string, unknown> | undefined,
          makeActive
        );
        this.syncState();
        if (makeActive && reconnect && saved.sshHost && saved.sshKeyPath) {
          const ok = await this.bridge.connect(true);
          void this.panel.webview.postMessage({
            type: "toast",
            ok,
            message: ok
              ? `已保存并切换到「${saved.name}」，隧道连接成功！`
              : `已保存并切换到「${saved.name}」，但连接失败：${this.bridge.getState().detail}`,
          });
        } else {
          void this.panel.webview.postMessage({
            type: "toast",
            ok: true,
            message: makeActive
              ? `已保存并切换当前服务器为「${saved.name}」。`
              : `已保存服务器「${saved.name}」的连接参数。`,
          });
        }
        break;
      }

      case "pickWizardKeyFile": {
        const picked = await vscode.window.showOpenDialog({
          canSelectMany: false,
          openLabel: "选择目标服务器的 SSH 私钥文件",
          defaultUri: vscode.Uri.file(os.homedir()),
          filters: {
            "SSH 私钥": ["pem", "key", "pub"],
            "所有文件": ["*"],
          },
        });
        if (picked && picked[0]) {
          void this.panel.webview.postMessage({
            type: "pickedWizardKeyFile",
            path: picked[0].fsPath,
          });
        }
        break;
      }

      case "wizardSetupVps": {
        const target = await this.saveWizardTargetPatch(
          msg.target as Record<string, unknown> | undefined
        );
        this.syncState();
        const targetCfg = this.getWizardTargetConfig(target);
        const timezone = String(msg.timezone ?? "America/New_York");
        const withDesktop = Boolean(msg.withDesktop);
        const geometry = String(msg.geometry ?? "1366x768");

        void this.panel.webview.postMessage({
          type: "wizardBusy",
          step: "vps",
          busy: true,
          profileId: target.id,
        });
        const res = await this.wizard.setupRemoteVps(
          targetCfg,
          { timezone, withDesktop, geometry },
          (line) => {
            void this.panel.webview.postMessage({
              type: "wizardLog",
              target: "vps",
              profileId: target.id,
              line,
            });
          }
        );
        void this.panel.webview.postMessage({
          type: "wizardBusy",
          step: "vps",
          busy: false,
          profileId: target.id,
        });
        void this.panel.webview.postMessage({ type: "toast", ok: res.ok, message: res.message });
        break;
      }

      case "wizardSetupPasswordless": {
        const target = await this.saveWizardTargetPatch(
          msg.target as Record<string, unknown> | undefined
        );
        const targetCfg = this.getWizardTargetConfig(target);
        const host = String(msg.host ?? target.sshHost ?? "").trim();
        const port = Number(msg.port ?? target.sshPort) || 22;
        const loginUser = String(msg.loginUser ?? "root").trim() || "root";
        const password = String(msg.password ?? "");
        const createNonRootUser = Boolean(msg.createNonRootUser);
        const newUserName = String(msg.newUserName ?? "claude").trim() || "claude";

        void this.panel.webview.postMessage({
          type: "wizardBusy",
          step: "passwordless",
          busy: true,
          profileId: target.id,
        });
        const res = await this.wizard.setupPasswordlessSsh(
          targetCfg,
          {
            host,
            port,
            loginUser,
            password,
            createNonRootUser,
            newUserName,
          },
          (line) => {
            void this.panel.webview.postMessage({
              type: "wizardLog",
              target: "passwordless",
              profileId: target.id,
              line,
            });
          }
        );
        void this.panel.webview.postMessage({
          type: "wizardBusy",
          step: "passwordless",
          busy: false,
          profileId: target.id,
        });

        if (res.ok) {
          await this.profiles.saveProfile(
            {
              id: target.id,
              sshHost: host,
              sshPort: port,
              sshUser: res.finalUser,
              sshKeyPath: res.keyPath,
            },
            false
          );
          this.syncState();
        }
        void this.panel.webview.postMessage({
          type: "passwordlessDone",
          ok: res.ok,
          profileId: target.id,
          message: res.message,
        });
        void this.panel.webview.postMessage({
          type: "toast",
          ok: res.ok,
          message: res.message,
        });
        break;
      }

      case "wizardStartDesktop": {
        const target = await this.saveWizardTargetPatch(
          msg.target as Record<string, unknown> | undefined
        );
        const targetCfg = this.getWizardTargetConfig(target);
        const isActiveTarget = target.id === this.profiles.getActiveProfile().id;
        const geometry = String(msg.geometry ?? "1366x768");
        void this.panel.webview.postMessage({
          type: "wizardBusy",
          step: "desktop",
          busy: true,
          profileId: target.id,
        });
        // 若目标是当前主力机则确保主隧道连接；若目标是新机则只保证本机 DevSpace 存活，由临时桌面隧道顺带转发 /mcp，完全不打断主力机
        if (isActiveTarget) {
          if (this.bridge.getState().status !== "connected") {
            await this.bridge.connect(false);
          }
        } else {
          await this.bridge.ensureLocalDevspace(targetCfg);
        }
        const res = await this.wizard.startRemoteLoginDesktop(targetCfg, geometry, {
          profileId: target.id,
          profileName: target.name,
          forwardDevspace: !isActiveTarget,
        });
        void this.panel.webview.postMessage({
          type: "wizardBusy",
          step: "desktop",
          busy: false,
          profileId: target.id,
        });
        this.syncState();
        void this.panel.webview.postMessage({ type: "toast", ok: res.ok, message: res.message });
        break;
      }

      case "wizardOpenDesktopUrl": {
        const st = this.wizard.getDesktopState();
        if (st.running && st.url) {
          await vscode.env.openExternal(vscode.Uri.parse(st.url));
        }
        break;
      }

      case "wizardStopDesktop": {
        const ds = this.wizard.getDesktopState();
        const ownerProfile =
          (ds.profileId && this.profiles.getProfileById(ds.profileId)) ||
          this.getWizardTargetProfile();
        const res = await this.wizard.stopRemoteLoginDesktop(
          this.getWizardTargetConfig(ownerProfile)
        );
        this.syncState();
        void this.panel.webview.postMessage({ type: "toast", ok: res.ok, message: res.message });
        break;
      }

      case "wizardSyncClipboard": {
        const ds = this.wizard.getDesktopState();
        const ownerProfile =
          (ds.running && ds.profileId && this.profiles.getProfileById(ds.profileId)) ||
          this.getWizardTargetProfile();
        const text = await vscode.env.clipboard.readText();
        void this.panel.webview.postMessage({
          type: "wizardBusy",
          step: "clipboard",
          busy: true,
        });
        const res = await this.wizard.syncClipboardToRemote(
          this.getWizardTargetConfig(ownerProfile),
          text,
          "本机剪贴板"
        );
        void this.panel.webview.postMessage({
          type: "wizardBusy",
          step: "clipboard",
          busy: false,
        });
        void this.panel.webview.postMessage({ type: "toast", ok: res.ok, message: res.message });
        break;
      }

      case "wizardPushDevspacePassword": {
        if (!this.cachedLocalStatus) {
          this.cachedLocalStatus = await this.wizard.inspectLocalStatus(getBridgeConfig());
        }
        const token = this.cachedLocalStatus?.ownerToken || "";
        if (!token) {
          void this.panel.webview.postMessage({
            type: "toast",
            ok: false,
            message: "尚未检测到本机 DevSpace 密码，请先完成第 1 步。",
          });
          break;
        }
        const ds = this.wizard.getDesktopState();
        const ownerProfile =
          (ds.running && ds.profileId && this.profiles.getProfileById(ds.profileId)) ||
          this.getWizardTargetProfile();
        void this.panel.webview.postMessage({
          type: "wizardBusy",
          step: "clipboard",
          busy: true,
        });
        const res = await this.wizard.syncClipboardToRemote(
          this.getWizardTargetConfig(ownerProfile),
          token,
          "DevSpace 密码"
        );
        void this.panel.webview.postMessage({
          type: "wizardBusy",
          step: "clipboard",
          busy: false,
        });
        void this.panel.webview.postMessage({ type: "toast", ok: res.ok, message: res.message });
        break;
      }

      case "wizardVerify": {
        const target = this.getWizardTargetProfile();
        const targetCfg = this.getWizardTargetConfig(target);
        const isActiveTarget = target.id === this.profiles.getActiveProfile().id;
        void this.panel.webview.postMessage({
          type: "wizardBusy",
          step: "verify",
          busy: true,
          profileId: target.id,
        });
        if (isActiveTarget) {
          if (this.bridge.getState().status !== "connected") {
            await this.bridge.connect(false);
          }
        } else {
          await this.bridge.ensureLocalDevspace(targetCfg);
        }
        const verify = await this.wizard.verifyRemoteReady(targetCfg, {
          forwardDevspace: !isActiveTarget,
        });
        void this.panel.webview.postMessage({
          type: "wizardBusy",
          step: "verify",
          busy: false,
          profileId: target.id,
        });
        void this.panel.webview.postMessage({
          type: "wizardVerifyResult",
          profileId: target.id,
          result: verify,
        });
        break;
      }

      case "wizardFinish": {
        const target = this.getWizardTargetProfile();
        const ds = this.wizard.getDesktopState();
        const ownerProfile =
          (ds.profileId && this.profiles.getProfileById(ds.profileId)) || target;
        await this.wizard.stopRemoteLoginDesktop(this.getWizardTargetConfig(ownerProfile));

        const switched = target.id !== this.profiles.getActiveProfile().id;
        if (switched) {
          await this.profiles.switchProfile(target.id);
          await this.bridge.connect(true);
        } else {
          await this.bridge.connect(false);
        }
        this.syncState();
        await vscode.commands.executeCommand("claudeBridge.openChat");
        break;
      }

      case "save": {
        const form = (msg.config as (Partial<BridgeConfig> & { profileName?: string }) | undefined) ?? {};
        const reconnect = Boolean(msg.reconnect);
        await this.saveConfig(form, reconnect);
        break;
      }

      case "createProfile": {
        const name = String(msg.name ?? "").trim();
        const created = await this.profiles.createProfile(name);
        this.syncState();
        void this.panel.webview.postMessage({
          type: "toast",
          ok: true,
          message: `已新建并切换到服务器档案「${created.name}」，可安全填写新 VPS 信息，不影响原主力机。`,
        });
        break;
      }

      case "selectProfile": {
        const pid = String(msg.profileId ?? "");
        const reconnect = Boolean(msg.reconnect);
        const switched = await this.profiles.switchProfile(pid);
        if (!switched) {
          return;
        }
        this.syncState();
        if (reconnect && switched.sshHost && switched.sshKeyPath) {
          const ok = await this.bridge.connect(true);
          void this.panel.webview.postMessage({
            type: "toast",
            ok,
            message: ok
              ? `已切换到「${switched.name}」并连接成功。`
              : `已切换到「${switched.name}」，但连接失败：${this.bridge.getState().detail}`,
          });
        } else {
          void this.panel.webview.postMessage({
            type: "toast",
            ok: true,
            message: `已切换到服务器档案「${switched.name}」。`,
          });
        }
        break;
      }

      case "disconnect": {
        this.bridge.disconnect();
        this.syncState();
        void this.panel.webview.postMessage({
          type: "toast",
          ok: true,
          message: "已手动断开连接，并已暂停自动重连。",
        });
        break;
      }

      case "deleteProfile": {
        const pid = String(msg.profileId ?? "");
        const wasActive = this.profiles.getActiveProfile().id === pid;
        const wasManualDisconnected = this.bridge.isManualDisconnected();
        const res = await this.profiles.deleteProfile(pid);
        if (this.wizardTargetProfileId === pid) {
          this.wizardTargetProfileId = this.profiles.getActiveProfile().id;
        }
        if (res.ok && wasActive) {
          const nextActive = res.active;
          if (!wasManualDisconnected && nextActive.sshHost && nextActive.sshKeyPath) {
            await this.bridge.connect(true);
          } else {
            this.bridge.disconnect();
          }
        }
        this.syncState();
        void this.panel.webview.postMessage({
          type: "toast",
          ok: res.ok,
          message: res.message,
        });
        break;
      }

      case "exportProfile": {
        const source = String(msg.source ?? "server");
        const profileId = typeof msg.profileId === "string" ? msg.profileId : undefined;
        const form = (msg.config as (Partial<BridgeConfig> & { profileName?: string }) | undefined) ?? undefined;
        await this.handleExportProfile(source, form, profileId);
        break;
      }

      case "importProfile": {
        const source = String(msg.source ?? "server");
        await this.handleImportProfile(source);
        break;
      }

      case "pickKeyFile": {
        const picked = await vscode.window.showOpenDialog({
          canSelectMany: false,
          openLabel: "选择 SSH 私钥文件",
          defaultUri: vscode.Uri.file(os.homedir()),
          filters: {
            "SSH 私钥": ["pem", "key", "pub"],
            "所有文件": ["*"],
          },
        });
        if (picked && picked[0]) {
          void this.panel.webview.postMessage({
            type: "pickedKeyFile",
            path: picked[0].fsPath,
          });
        }
        break;
      }

      case "pickRuleFile": {
        const picked = await vscode.window.showOpenDialog({
          canSelectMany: false,
          openLabel: "添加本地规则文件 (Markdown)",
          defaultUri: vscode.Uri.file(path.join(os.homedir(), ".claude")),
          filters: {
            "Markdown 规则": ["md", "markdown", "txt"],
            "所有文件": ["*"],
          },
        });
        if (picked && picked[0]) {
          void this.panel.webview.postMessage({
            type: "pickedRuleFile",
            path: picked[0].fsPath,
          });
        }
        break;
      }

      case "testConnection": {
        const form = (msg.config as Partial<BridgeConfig> | undefined) ?? {};
        await this.runConnectionTest(form);
        break;
      }

      case "openLocalRules":
        await this.memory.openLocalClaudeMd(getBridgeConfig());
        break;

      case "syncRules": {
        const res = await this.rulesSync.sync(getBridgeConfig(), { force: true });
        void this.panel.webview.postMessage({
          type: "toast",
          ok: res.ok,
          message: res.message,
        });
        break;
      }

      case "pullMemories":
        await this.handlePullMemories();
        break;

      case "openMemoryFile": {
        const localPath = String(msg.localBackupPath ?? "");
        if (localPath && fs.existsSync(localPath)) {
          const doc = await vscode.workspace.openTextDocument(
            vscode.Uri.file(localPath)
          );
          await vscode.window.showTextDocument(doc, { preview: false });
        }
        break;
      }

      case "mergeMemory": {
        const memId = String(msg.id ?? "");
        const found = this.cachedMemories.find((m) => m.id === memId);
        if (!found) {
          return;
        }
        const info = await this.memory.mergeMemoryIntoLocalClaudeMd(
          getBridgeConfig(),
          found
        );
        void this.panel.webview.postMessage({
          type: "toast",
          ok: true,
          message: info,
        });
        break;
      }

      case "openLogFile":
        await this.logger.openLogFile();
        break;

      case "openRawSettings":
        await vscode.commands.executeCommand(
          "workbench.action.openSettings",
          "claudeBridge"
        );
        break;

      case "setChatTheme": {
        const raw = String(msg.theme ?? "claude");
        const valid: ChatTheme[] = ["claude", "codex", "wechat", "feishu", "vscode"];
        const theme: ChatTheme = valid.includes(raw as ChatTheme)
          ? (raw as ChatTheme)
          : "claude";
        await updateChatTheme(theme);
        this.syncState();
        break;
      }

      case "refreshSkills":
        this.syncState();
        break;

      case "createSkill": {
        const name = String(msg.name ?? "");
        const desc = String(msg.description ?? "");
        const res = await this.skills.createSkillTemplate(name, desc);
        this.syncState();
        void this.panel.webview.postMessage({
          type: "toast",
          ok: res.ok,
          message: res.message,
        });
        break;
      }

      case "openSkill": {
        const skillPath = String(msg.path ?? "");
        await this.skills.openSkillFile(skillPath);
        break;
      }

      case "deleteSkill": {
        const dirName = String(msg.dirName ?? "");
        const res = this.skills.deleteLocalSkill(dirName);
        this.syncState();
        void this.panel.webview.postMessage({
          type: "toast",
          ok: res.ok,
          message: res.message,
        });
        break;
      }

      case "syncSkillsNow": {
        void this.panel.webview.postMessage({ type: "skillsBusy", busy: true });
        const res = await this.skills.syncToRemote(getBridgeConfig(), { force: true });
        void this.panel.webview.postMessage({ type: "skillsBusy", busy: false });
        this.syncState();
        void this.panel.webview.postMessage({
          type: "toast",
          ok: res.ok,
          message: res.message,
        });
        break;
      }

      case "extractHabits": {
        void this.panel.webview.postMessage({ type: "habitsLoading", loading: true });
        const res = await this.skills.extractHabitsFromSessions(
          getBridgeConfig(),
          this.sessions.listSessions()
        );
        if (res.ok) {
          this.cachedHabits = res.items;
        }
        void this.panel.webview.postMessage({ type: "habitsLoading", loading: false });
        this.syncState();
        void this.panel.webview.postMessage({
          type: "toast",
          ok: res.ok,
          message: res.message,
        });
        break;
      }

      case "applyHabits": {
        const rules = Array.isArray(msg.rules)
          ? msg.rules.map((r) => String(r))
          : [];
        const cfg = getBridgeConfig();
        const writeRes = this.skills.appendRulesToLocalClaudeMd(cfg, rules);
        let finalMsg = writeRes.message;
        if (writeRes.ok && writeRes.added > 0 && this.bridge.getState().status === "connected") {
          const syncRes = await this.rulesSync.sync(cfg, { force: true });
          if (syncRes.ok) {
            finalMsg += " 并已自动同步到远程 VPS。";
          }
        }
        if (writeRes.ok) {
          this.cachedHabits = this.cachedHabits.filter(
            (h) => !rules.includes(h.rule)
          );
        }
        this.syncState();
        void this.panel.webview.postMessage({
          type: "toast",
          ok: writeRes.ok,
          message: finalMsg,
        });
        break;
      }

      case "importLocalMcp": {
        const rawText = String(msg.rawText ?? "");
        const parsed = parseLocalMcpImportText(rawText);
        if (!parsed.ok) {
          void this.panel.webview.postMessage({
            type: "toast",
            ok: false,
            message: parsed.error || "解析失败，请检查命令格式。",
          });
          return;
        }
        try {
          for (const srv of parsed.servers) {
            this.localMcps.upsertServer(srv);
          }
          const names = parsed.servers.map((s) => s.name).join("、");
          const cfg = getBridgeConfig();
          await this.localMcps.ensureGatewayListening();
          let suffix = "（已保存至本机配置）";
          if (cfg.sshHost && cfg.sshKeyPath) {
            // 若旧隧道未映射网关端口，自动升级为双端口隧道
            const gwStatus = this.localMcps.getGatewayStatus(cfg);
            const gwUp = await this.bridge.probeRemoteGatewayHealth(
              cfg,
              gwStatus.remoteGatewayPort,
              8_000
            );
            if (!gwUp) {
              await this.bridge.connect(true);
            }
            const syncRes = await this.localMcps.syncToRemote(cfg);
            suffix = syncRes.ok ? `，${syncRes.message}` : `（本地已保存，但${syncRes.message}）`;
          }
          this.syncState();
          void this.panel.webview.postMessage({
            type: "localMcpImported",
            ok: true,
            message: `已导入本地 MCP：${names}${suffix}`,
          });
        } catch (err) {
          void this.panel.webview.postMessage({
            type: "toast",
            ok: false,
            message: `保存失败：${err instanceof Error ? err.message : String(err)}`,
          });
        }
        break;
      }

      case "saveLocalMcp": {
        const raw = (msg.server ?? {}) as Record<string, unknown>;
        try {
          const envObj: Record<string, string> = {};
          if (raw.env && typeof raw.env === "object") {
            for (const [k, v] of Object.entries(raw.env as Record<string, unknown>)) {
              if (k.trim()) {
                envObj[k.trim()] = String(v ?? "");
              }
            }
          }
          const saved = this.localMcps.upsertServer({
            name: String(raw.name ?? ""),
            enabled: raw.enabled !== false,
            command: String(raw.command ?? ""),
            args: Array.isArray(raw.args) ? raw.args.map((a) => String(a)) : [],
            env: envObj,
            cwd: typeof raw.cwd === "string" ? raw.cwd : undefined,
          });
          const cfg = getBridgeConfig();
          await this.localMcps.ensureGatewayListening();
          let tip = `已保存本地 MCP：${saved.name}`;
          if (cfg.sshHost && cfg.sshKeyPath) {
            const syncRes = await this.localMcps.syncToRemote(cfg);
            tip = syncRes.ok ? `${tip}，${syncRes.message}` : `${tip}（${syncRes.message}）`;
          }
          this.syncState();
          void this.panel.webview.postMessage({
            type: "toast",
            ok: true,
            message: tip,
          });
        } catch (err) {
          void this.panel.webview.postMessage({
            type: "toast",
            ok: false,
            message: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      }

      case "toggleLocalMcp": {
        const name = String(msg.name ?? "");
        const enabled = Boolean(msg.enabled);
        const updated = this.localMcps.setServerEnabled(name, enabled);
        if (!updated) {
          return;
        }
        const cfg = getBridgeConfig();
        if (enabled) {
          await this.localMcps.ensureGatewayListening();
          const gwStatus = this.localMcps.getGatewayStatus(cfg);
          const gwUp = await this.bridge.probeRemoteGatewayHealth(
            cfg,
            gwStatus.remoteGatewayPort,
            8_000
          );
          if (!gwUp && cfg.sshHost && cfg.sshKeyPath) {
            await this.bridge.connect(true);
          }
        }
        const syncRes = await this.localMcps.syncToRemote(cfg);
        this.syncState();
        void this.panel.webview.postMessage({
          type: "toast",
          ok: syncRes.ok,
          message: syncRes.message,
        });
        break;
      }

      case "deleteLocalMcp": {
        const name = String(msg.name ?? "");
        const ok = this.localMcps.deleteServer(name);
        if (!ok) {
          return;
        }
        const cfg = getBridgeConfig();
        let finalMsg = `已删除本地 MCP：${name}`;
        if (cfg.sshHost && cfg.sshKeyPath) {
          const syncRes = await this.localMcps.syncToRemote(cfg, [name]);
          if (syncRes.ok) {
            finalMsg += "，并已从远程摘除。";
          }
        }
        this.syncState();
        void this.panel.webview.postMessage({
          type: "toast",
          ok: true,
          message: finalMsg,
        });
        break;
      }

      case "testLocalMcp": {
        const name = String(msg.name ?? "");
        void this.panel.webview.postMessage({
          type: "localMcpTestBusy",
          name,
          busy: true,
        });
        const res = await this.localMcps.testServerLocally(name);
        void this.panel.webview.postMessage({
          type: "localMcpTestResult",
          result: res,
        });
        break;
      }

      case "syncLocalMcpsNow": {
        void this.panel.webview.postMessage({ type: "localMcpSyncBusy", busy: true });
        const cfg = getBridgeConfig();
        try {
          await this.localMcps.ensureGatewayListening();
          if (this.localMcps.hasEnabledServers() && cfg.sshHost && cfg.sshKeyPath) {
            const gwStatus = this.localMcps.getGatewayStatus(cfg);
            const gwUp = await this.bridge.probeRemoteGatewayHealth(
              cfg,
              gwStatus.remoteGatewayPort,
              8_000
            );
            if (!gwUp) {
              await this.bridge.connect(true);
            }
          }
          const res = await this.localMcps.syncToRemote(cfg, [], { force: true });
          this.syncState();
          void this.panel.webview.postMessage({
            type: "toast",
            ok: res.ok,
            message: res.message,
          });
        } catch (err) {
          void this.panel.webview.postMessage({
            type: "toast",
            ok: false,
            message: `同步失败：${err instanceof Error ? err.message : String(err)}`,
          });
        } finally {
          void this.panel.webview.postMessage({ type: "localMcpSyncBusy", busy: false });
        }
        break;
      }
    }
  }

  private async saveConfig(
    raw: Partial<BridgeConfig> & { profileName?: string },
    reconnect: boolean
  ): Promise<void> {
    const current = getBridgeConfig();
    const hasServerFields = raw.sshHost !== undefined;
    const patch: Partial<BridgeConfig> = {
      localPort: Number(raw.localPort) || current.localPort || 7676,
      devspacePath:
        raw.devspacePath !== undefined
          ? String(raw.devspacePath).trim()
          : current.devspacePath,
      permissionMode: (raw.permissionMode ?? current.permissionMode ?? "bypassPermissions") as PermissionMode,
      model:
        raw.model !== undefined ? String(raw.model).trim() : current.model,
      effort: (raw.effort ?? current.effort ?? "") as EffortLevel,
      autoConnect:
        raw.autoConnect !== undefined ? Boolean(raw.autoConnect) : current.autoConnect,
      autoReconnect:
        raw.autoReconnect !== undefined ? Boolean(raw.autoReconnect) : current.autoReconnect,
      autoAttachWorkspaceContext:
        raw.autoAttachWorkspaceContext !== undefined
          ? Boolean(raw.autoAttachWorkspaceContext)
          : current.autoAttachWorkspaceContext,
      syncLocalRules:
        raw.syncLocalRules !== undefined ? Boolean(raw.syncLocalRules) : current.syncLocalRules,
      syncLocalSkills:
        raw.syncLocalSkills !== undefined ? Boolean(raw.syncLocalSkills) : current.syncLocalSkills,
      localClaudeMdPaths: Array.isArray(raw.localClaudeMdPaths)
        ? raw.localClaudeMdPaths.map((s) => String(s).trim()).filter(Boolean)
        : current.localClaudeMdPaths,
    };

    if (hasServerFields) {
      const engine = normalizeEngineType(raw.engine ?? current.engine);
      const cliPath = resolveRemoteCliPath({
        engine,
        remoteClaudePath: String(raw.remoteClaudePath ?? "").trim(),
      });
      patch.engine = engine;
      patch.sshHost = String(raw.sshHost ?? "").trim();
      patch.sshUser = String(raw.sshUser ?? "ubuntu").trim() || "ubuntu";
      patch.sshPort = Number(raw.sshPort) || 22;
      patch.sshKeyPath = String(raw.sshKeyPath ?? "").trim();
      patch.sshProxy = String(raw.sshProxy ?? "auto").trim() || "auto";
      patch.remotePort = Number(raw.remotePort) || 7676;
      patch.remoteClaudePath = cliPath;
    }

    await updateBridgeConfigValues(patch);
    if (patch.permissionMode !== undefined) {
      await updateWindowPermissionMode(patch.permissionMode);
    }
    if (patch.effort !== undefined) {
      await updateWindowEffort(patch.effort);
    }
    if (hasServerFields) {
      await this.profiles.saveProfile({
        name: raw.profileName,
        engine: patch.engine,
        sshHost: patch.sshHost,
        sshUser: patch.sshUser,
        sshPort: patch.sshPort,
        sshKeyPath: patch.sshKeyPath,
        sshProxy: patch.sshProxy,
        remotePort: patch.remotePort,
        remoteClaudePath: patch.remoteClaudePath,
        model: patch.model,
      });
    } else if (raw.model !== undefined) {
      await this.profiles.saveProfile({ model: patch.model });
    }
    if (patch.model !== undefined) {
      await updateWindowModel(patch.model, this.profiles.getActiveProfile().id);
    }
    this.syncState();

    if (reconnect) {
      const ok = await this.bridge.connect(true);
      void this.panel.webview.postMessage({
        type: "toast",
        ok,
        message: ok
          ? "设置已保存并成功重新连接远程服务器。"
          : `设置已保存，但重连失败：${this.bridge.getState().detail}`,
      });
    } else {
      void this.panel.webview.postMessage({
        type: "toast",
        ok: true,
        message: "设置已保存。",
      });
    }
  }

  private async runConnectionTest(
    form: Partial<BridgeConfig>
  ): Promise<{ ok: boolean; summary: string }> {
    const base = getBridgeConfig();
    const engine = normalizeEngineType(form.engine ?? base.engine);
    const cliPath = resolveRemoteCliPath({
      engine,
      remoteClaudePath: String(form.remoteClaudePath ?? base.remoteClaudePath),
    });
    const cfg: BridgeConfig = {
      ...base,
      engine,
      sshHost: String(form.sshHost ?? base.sshHost).trim(),
      sshUser: String(form.sshUser ?? base.sshUser).trim() || "ubuntu",
      sshPort: Number(form.sshPort) || base.sshPort,
      sshKeyPath: expandHomePath(String(form.sshKeyPath ?? base.sshKeyPath)),
      sshProxy: String(form.sshProxy ?? base.sshProxy).trim() || "auto",
      remotePort: Number(form.remotePort) || base.remotePort,
      remoteClaudePath: cliPath,
    };

    if (!cfg.sshHost || !cfg.sshKeyPath) {
      const summary = "请先填写服务器地址和本地 SSH 私钥路径。";
      void this.panel.webview.postMessage({
        type: "testResult",
        ok: false,
        summary,
      });
      return { ok: false, summary };
    }

    if (!fs.existsSync(cfg.sshKeyPath)) {
      const summary = `找不到本地私钥文件：${cfg.sshKeyPath}`;
      void this.panel.webview.postMessage({
        type: "testResult",
        ok: false,
        summary,
      });
      return { ok: false, summary };
    }

    const proxy = resolveSshProxy(cfg);
    const startAt = Date.now();
    const args = [
      ...buildBaseSshArgs(cfg, { batchMode: true, proxy: proxy ?? null }),
      `${cfg.sshUser}@${cfg.sshHost}`,
      `export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:$PATH"; echo "HOST=$(hostname)"; echo "CLI=$(${cliPath} --version 2>/dev/null | head -n 1 || echo NOT_FOUND)"; echo "MCP=$(curl -sS -m 3 -o /dev/null -w '%{http_code}' http://127.0.0.1:${cfg.remotePort}/mcp || echo 000)"`,
    ];

    const res = await new Promise<{ ok: boolean; stdout: string; stderr: string }>(
      (resolve) => {
        execFile("ssh", args, { timeout: 18_000 }, (err, stdout, stderr) => {
          if (err) {
            resolve({
              ok: false,
              stdout: stdout ?? "",
              stderr: (stderr ?? "").trim() || err.message,
            });
            return;
          }
          resolve({ ok: true, stdout: stdout ?? "", stderr: stderr ?? "" });
        });
      }
    );

    const elapsed = Date.now() - startAt;
    if (!res.ok) {
      const summary = `SSH 连接失败（${elapsed}ms${proxy ? `，经由代理 ${proxy.display}` : "，直连"}）：${res.stderr}`;
      void this.panel.webview.postMessage({
        type: "testResult",
        ok: false,
        summary,
      });
      return { ok: false, summary };
    }

    const map: Record<string, string> = {};
    for (const line of res.stdout.split(/\r?\n/)) {
      const idx = line.indexOf("=");
      if (idx > 0) {
        map[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
      }
    }
    const mcpOk = map.MCP && map.MCP !== "000";
    const summary = `连接成功（${elapsed}ms · ${proxy ? `代理 ${proxy.host}:${proxy.port}` : "直连"}） | 主机: ${map.HOST || cfg.sshHost} | ${getEngineDisplayName(engine)}: ${map.CLI || "未知"} | 隧道端口 ${cfg.remotePort}: ${mcpOk ? "已连通" : "尚未建立"}`;
    void this.panel.webview.postMessage({
      type: "testResult",
      ok: true,
      summary,
    });
    return { ok: true, summary };
  }

  /** 将指定服务器档案连同 SSH 私钥加密导出为单个 .ddn 分享包 */
  private async handleExportProfile(
    source: string,
    form?: Partial<BridgeConfig> & { profileName?: string },
    profileId?: string
  ): Promise<void> {
    const baseProfile =
      (profileId ? this.profiles.getProfileById(profileId) : undefined) ??
      (source === "wizard"
        ? this.getWizardTargetProfile()
        : this.profiles.getActiveProfile());

    const engine = normalizeEngineType(form?.engine ?? baseProfile.engine);
    const target: ServerProfile = {
      ...baseProfile,
      name: String(form?.profileName ?? baseProfile.name).trim() || baseProfile.name,
      engine,
      sshHost: String(form?.sshHost ?? baseProfile.sshHost).trim(),
      sshUser: String(form?.sshUser ?? baseProfile.sshUser).trim() || "ubuntu",
      sshPort: Number(form?.sshPort) || baseProfile.sshPort || 22,
      sshKeyPath: String(form?.sshKeyPath ?? baseProfile.sshKeyPath).trim(),
      sshProxy: String(form?.sshProxy ?? baseProfile.sshProxy).trim() || "auto",
      remotePort: Number(form?.remotePort) || baseProfile.remotePort || 7676,
      remoteClaudePath: resolveRemoteCliPath({
        engine,
        remoteClaudePath: String(
          form?.remoteClaudePath ?? baseProfile.remoteClaudePath ?? ""
        ),
      }),
      model: baseProfile.model ?? "",
    };

    if (!target.sshHost) {
      void this.panel.webview.postMessage({
        type: "toast",
        ok: false,
        message: "请先填写服务器地址后再导出分享配置。",
      });
      return;
    }

    const confirm = await vscode.window.showWarningMessage(
      ".ddn 包含当前 Linux 用户的 SSH 私钥。多人同时使用同一用户可能互相断开隧道。请先为同事创建独立用户，并分配独立远程端口，再导出该用户的档案。",
      { modal: true },
      "继续导出"
    );
    if (confirm !== "继续导出") return;

    const pass1 = await vscode.window.showInputBox({
      title: `导出「${target.name}」加密分享配置`,
      prompt: "设置分享加密口令（至少 4 位，用来加密 SSH 私钥与服务器参数；发文件给同事时一并告知口令）",
      password: true,
      ignoreFocusOut: true,
      validateInput: (val) =>
        val.trim().length < 4 ? "口令至少需要 4 个字符" : undefined,
    });
    if (!pass1) {
      return;
    }

    const pass2 = await vscode.window.showInputBox({
      title: "确认加密口令",
      prompt: "请再次输入刚才设置的分享口令",
      password: true,
      ignoreFocusOut: true,
      validateInput: (val) =>
        val.trim() !== pass1.trim() ? "两次输入的口令不一致" : undefined,
    });
    if (!pass2) {
      return;
    }

    let encrypted: { content: string; includesKey: boolean };
    try {
      encrypted = encryptProfileBundle(target, pass1);
    } catch (err) {
      void this.panel.webview.postMessage({
        type: "toast",
        ok: false,
        message: `导出失败：${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }

    const defaultFile = path.join(
      os.homedir(),
      buildDefaultExportFileName(target)
    );
    const saveUri = await vscode.window.showSaveDialog({
      title: "保存渡渡鸟加密分享配置",
      saveLabel: "导出分享包",
      defaultUri: vscode.Uri.file(defaultFile),
      filters: {
        "渡渡鸟加密配置": ["ddn"],
        "所有文件": ["*"],
      },
    });
    if (!saveUri) {
      return;
    }

    try {
      fs.writeFileSync(saveUri.fsPath, encrypted.content, "utf8");
    } catch (err) {
      void this.panel.webview.postMessage({
        type: "toast",
        ok: false,
        message: `保存文件失败：${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }

    this.logger.info("Share", `已加密导出服务器档案「${target.name}」到 ${saveUri.fsPath}`);
    void this.panel.webview.postMessage({
      type: "toast",
      ok: true,
      message: `已加密导出「${target.name}」${encrypted.includesKey ? "（含 SSH 私钥）" : ""}：${path.basename(saveUri.fsPath)}，把文件和口令发给同事即可一键导入！`,
    });
  }

  /** 导入同事收到的 .ddn 加密分享包：解密 -> 私钥自动落盘设权 -> 建档激活 -> 自动验证连通并尝试连接 */
  private async handleImportProfile(source: string): Promise<void> {
    const picked = await vscode.window.showOpenDialog({
      title: "导入渡渡鸟加密服务器配置 (.ddn)",
      openLabel: "导入配置",
      canSelectMany: false,
      defaultUri: vscode.Uri.file(os.homedir()),
      filters: {
        "渡渡鸟加密配置": ["ddn"],
        "所有文件": ["*"],
      },
    });
    if (!picked || !picked[0]) {
      return;
    }

    let bundle;
    try {
      const rawText = fs.readFileSync(picked[0].fsPath, "utf8");
      bundle = parseEncryptedProfileBundle(rawText);
    } catch (err) {
      void this.panel.webview.postMessage({
        type: "toast",
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const hintLabel = `${bundle.hint.name || "服务器配置"} (${getEngineDisplayName(bundle.hint.engine)})`;
    const passphrase = await vscode.window.showInputBox({
      title: `解密导入「${hintLabel}」`,
      prompt: "请输入同事提供的分享加密口令",
      password: true,
      ignoreFocusOut: true,
    });
    if (!passphrase) {
      return;
    }

    let payload;
    try {
      payload = decryptProfileBundle(bundle, passphrase);
    } catch (err) {
      void this.panel.webview.postMessage({
        type: "toast",
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    let keyPath = "";
    if (payload.sshKey) {
      try {
        keyPath = await installImportedSshKey(
          payload.profile.sshHost,
          payload.profile.sshUser,
          payload.sshKey
        );
      } catch (err) {
        void this.panel.webview.postMessage({
          type: "toast",
          ok: false,
          message: `保存 SSH 私钥到 ~/.ssh 失败：${err instanceof Error ? err.message : String(err)}`,
        });
        return;
      }
    }

    const { profile: saved, action } = await this.profiles.upsertImportedProfile(
      {
        ...payload.profile,
        sshKeyPath: keyPath,
      },
      true
    );
    this.wizardTargetProfileId = saved.id;
    this.syncState();

    void this.panel.webview.postMessage({
      type: "importBusy",
      busy: true,
      message: `正在验证「${saved.name}」的 SSH 与远程环境...`,
    });

    const testRes = await this.runConnectionTest(saved);
    const localStatus = await this.wizard.inspectLocalStatus(getBridgeConfig());
    this.cachedLocalStatus = localStatus;

    let offerCopyOwnerPassword = false;
    let finalOk = testRes.ok;
    let finalMsg = "";

    if (testRes.ok) {
      if (localStatus.devspaceInstalled && localStatus.configExists) {
        const connected = await this.bridge.connect(true);
        finalOk = connected;
        offerCopyOwnerPassword = connected && Boolean(localStatus.ownerToken);
        finalMsg = connected
          ? `已${action === "created" ? "导入" : "更新"}「${saved.name}」并验证通过，隧道已连通。首次使用请在远程 /mcp 授权 devspace，输入本机的 Owner Password（向导第 1 步可复制）。`
          : `已${action === "created" ? "导入" : "更新"}「${saved.name}」且 SSH 已通，但隧道连接失败：${this.bridge.getState().detail}`;
      } else {
        finalOk = true;
        finalMsg = `已${action === "created" ? "导入" : "更新"}「${saved.name}」且 SSH 验证通过！本机尚未初始化 DevSpace，请切到「新机配置向导 → 第 1 步」点一键安装即可使用。`;
      }
    } else {
      finalOk = false;
      finalMsg = `已${action === "created" ? "导入" : "更新"}「${saved.name}」（私钥已保存到 ~/.ssh），但自动验证未通过，请检查本机代理或网络后重试。`;
    }

    if (source === "wizard") {
      const verifyRes = await this.wizard.verifyRemoteReady(
        profileToBridgeConfig(getBridgeConfig(), saved),
        { forwardDevspace: false }
      );
      void this.panel.webview.postMessage({
        type: "wizardVerifyResult",
        profileId: saved.id,
        result: verifyRes,
      });
    }

    this.syncState();
    void this.panel.webview.postMessage({ type: "importBusy", busy: false });
    void this.panel.webview.postMessage({
      type: "toast",
      ok: finalOk,
      offerCopyOwnerPassword,
      message: finalMsg,
    });
  }

  private async handlePullMemories(): Promise<void> {
    void this.panel.webview.postMessage({ type: "memoriesLoading", loading: true });
    const res = await this.memory.pullRemoteMemories(getBridgeConfig());
    this.cachedMemories = res.items;
    void this.panel.webview.postMessage({ type: "memoriesLoading", loading: false });
    this.syncState();
    void this.panel.webview.postMessage({
      type: "toast",
      ok: res.ok,
      message: res.message,
    });
  }

  private renderHtml(webview: vscode.Webview): string {
    const nonce = crypto.randomBytes(16).toString("hex");
    const cssUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "media", "settings.css")
    );
    const jsUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "dist", "settings.js")
    );

    return /* html */ `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}' ${webview.cspSource};" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>DuDuNiao · 渡渡鸟 设置中心</title>
  <link rel="stylesheet" href="${cssUri}" />
</head>
<body>
  <div class="page">
    <header class="page-head">
      <div class="head-brand">
        <div class="brand-logo">
          <svg width="22" height="17" viewBox="0 0 18 14" fill="currentColor" shape-rendering="crispEdges">
            <path fill-rule="evenodd" clip-rule="evenodd" d="M2 1H16V4H18V7H16V9H15V13H13V9H12V13H10V9H8V13H6V9H5V13H3V9H2V7H0V4H2V1ZM5 4V6H7V4H5ZM11 4V6H13V4H11Z"/>
          </svg>
        </div>
        <div>
          <h1>DuDuNiao · 渡渡鸟</h1>
          <p class="subtitle">可视化配置中心 · 代码留在本地，AI 推理留在远程</p>
        </div>
      </div>
      <div class="head-actions">
        <span id="bridgeBadge" class="status-badge"><span class="dot"></span><span>检测中</span></span>
        <button id="disconnectBtn" class="btn secondary" type="button" style="display:none;" title="断开当前 SSH 隧道并停止自动重连">断开连接</button>
        <button id="saveBtn" class="btn secondary">仅保存</button>
        <button id="saveReconnectBtn" class="btn primary">保存并重连</button>
      </div>
    </header>

    <div id="toastBar" class="toast-bar"></div>

    <nav class="tab-bar">
      <button type="button" class="tab-btn active" data-tab="server">服务器与连接</button>
      <button type="button" class="tab-btn" data-tab="knowledge">规则、Skill 与 MCP</button>
      <button type="button" class="tab-btn" data-tab="preferences">外观与对话习惯</button>
    </nav>

    <!-- Tab 1：服务器与连接（主视图：本机环境 + 服务器列表；子页：新增/编辑服务器与一键装机授权） -->
    <div id="tab-server" class="tab-pane active">
      <!-- 1A. 主视图 -->
      <div id="serverOverviewView" class="subview-stack">
        <!-- 本机 DevSpace 环境卡片（未就绪自动展开，就绪后自动折叠为一行绿灯状态条） -->
        <details id="localEnvCard" class="card local-env-card" open>
          <summary class="local-env-summary">
            <div class="local-env-summary-left">
              <span id="localEnvDot" class="dot"></span>
              <div>
                <div class="local-env-title" id="localEnvSummaryTitle">本机环境（DevSpace）</div>
                <div class="local-env-desc" id="localEnvSummaryDesc">正在检测本机 Node 与 DevSpace 状态...</div>
              </div>
            </div>
            <div class="local-env-summary-right">
              <span class="summary-hint" id="localEnvToggleHint">展开 / 收起</span>
            </div>
          </summary>
          <div class="local-env-body">
            <p class="card-desc" style="margin-top:0;">所有远程服务器共用本机 DevSpace（仅需初始化一次）：自动检查 Node、安装 DevSpace、授权代码目录并设置 365 天免重输密码。</p>
            <div id="wizLocalChecklist" class="checklist"></div>
            <div class="field">
              <label for="wizProjectRoot">授权给 DevSpace 的本地项目根目录</label>
              <div class="input-with-btn">
                <input id="wizProjectRoot" type="text" placeholder="例如 /home/you/project 或 D:\projects" />
                <button id="wizPickRootBtn" class="btn secondary small" type="button">选择文件夹</button>
                <button id="wizSetupLocalBtn" class="btn primary small" type="button">一键安装并初始化</button>
              </div>
            </div>
            <div id="wizPasswordRow" class="password-box" style="display:none;">
              <span class="pw-label">DevSpace Owner Password：</span>
              <code id="wizOwnerPw" class="pw-val">••••••••</code>
              <button id="wizTogglePwBtn" class="btn secondary small" type="button">显示</button>
              <button id="wizCopyPwBtn" class="btn secondary small" type="button">复制密码</button>
            </div>
            <pre id="wizLocalLog" class="wizard-log"></pre>
          </div>
        </details>

        <!-- 远程服务器卡片列表 -->
        <section class="card" id="section-server">
          <div class="card-head with-actions">
            <div>
              <h2>远程服务器列表</h2>
              <p class="card-desc">管理你的 VPS 档案：点击「编辑与装机」进入子页配置参数、装机或登录授权；支持一键导出 <code>.ddn</code> 分享给同事。</p>
            </div>
            <div class="card-head-actions">
              <button id="importProfileBtn" class="btn secondary small" type="button" title="导入同事分享的 .ddn 加密配置并自动验证连接">导入新配置 (.ddn)</button>
              <button id="addServerBtn" class="btn primary small" type="button" title="新增一台远程 VPS 服务器并进入配置子页">+ 添加新服务器</button>
            </div>
          </div>

          <!-- 尚未配置任何服务器时的双路线新手引导 -->
          <div id="serverEmptyGuide" class="onboarding-grid" style="display:none;">
            <div class="onboarding-card">
              <div class="onboarding-title">同事分享给我的配置</div>
              <div class="onboarding-desc">收到同事发来的 <code>.ddn</code> 加密文件和口令？点下方一键导入，自动写入私钥并验证连通。</div>
              <button type="button" class="btn primary small" id="guideImportBtn">导入新配置 (.ddn)</button>
            </div>
            <div class="onboarding-card">
              <div class="onboarding-title">我自己买的新 VPS</div>
              <div class="onboarding-desc">从零配置一台新服务器：支持密码一键生成免密私钥、自动装机和网页登录授权。</div>
              <button type="button" class="btn secondary small" id="guideAddBtn">+ 添加新服务器</button>
            </div>
          </div>

          <div id="serverCardsList" class="server-cards-list"></div>
        </section>

        <!-- 本机高级设置与诊断 -->
        <details class="card advanced-card">
          <summary class="advanced-summary">
            <span>本机高级路径、端口与诊断日志</span>
            <span class="summary-hint">通常保持默认即可</span>
          </summary>
          <div class="advanced-body">
            <div class="grid-2">
              <div class="field">
                <label for="localPort">本地 DevSpace 端口</label>
                <input id="localPort" type="number" min="1" max="65535" />
              </div>
              <div class="field">
                <label for="devspacePath">本地 devspace 路径（留空自动查找）</label>
                <input id="devspacePath" type="text" placeholder="留空自动搜索 PATH、nvm 与 npm prefix" />
              </div>
            </div>
            <div class="inline-actions" style="margin-top: 8px;">
              <button id="openLogBtn" class="btn secondary small" type="button">打开诊断日志 (bridge.log)</button>
              <button id="openRawSettingsBtn" class="btn secondary small" type="button">打开原始 VS Code 设置</button>
            </div>
          </div>
        </details>
      </div>

      <!-- 1B. 服务器新增 / 编辑与装机子页（全插件唯一一份服务器配置表单） -->
      <div id="serverDetailView" class="subview-stack" style="display:none;">
        <div class="subpage-bar">
          <div class="subpage-bar-left">
            <button id="backToServersBtn" class="btn secondary small" type="button">← 返回服务器列表</button>
            <h2 id="detailPageTitle" class="subpage-title">配置服务器</h2>
            <span id="detailActiveTag" class="target-inline-tag"></span>
          </div>
          <div class="card-head-actions">
            <button id="detailExportBtn" class="btn secondary small" type="button" title="将此服务器参数与 SSH 私钥加密导出为 .ddn 文件">导出分享包</button>
            <button id="deleteProfileBtn" class="btn secondary small" type="button">删除此档案</button>
          </div>
        </div>

        <div id="wizTargetBanner" class="target-banner"></div>

        <!-- 子页卡片 1：基础连接参数与免密私钥 -->
        <section class="card">
          <div class="step-head">
            <span class="step-num">1</span>
            <div>
              <h2>基础连接参数与 SSH 私钥</h2>
              <p class="card-desc">填写服务器地址、引擎与私钥；如果 VPS 只给了密码，展开下方一键生成免密私钥。</p>
            </div>
          </div>

          <div class="grid-3">
            <div class="field">
              <label for="wizTargetName">服务器档案名称</label>
              <input id="wizTargetName" type="text" placeholder="例如 AWS 主力 / 同事 Antigravity" />
            </div>
            <div class="field">
              <label for="wizTargetEngine">远程 AI 后端引擎</label>
              <select id="wizTargetEngine">
                <option value="claude">Claude Code (claude)</option>
                <option value="antigravity">Google Antigravity (agy)</option>
              </select>
            </div>
            <div class="field">
              <label for="wizTargetRemotePort">远程隧道端口（同机多人请错开）</label>
              <div class="input-with-btn">
                <input id="wizTargetRemotePort" type="number" min="1024" max="65535" placeholder="7676" />
                <button id="wizSuggestPortBtn" class="btn secondary small" type="button" title="按当前 IP 自动建议不冲突端口">自动</button>
              </div>
            </div>
          </div>

          <div class="grid-3">
            <div class="field span-2">
              <label for="wizTargetHost">服务器地址 (IP 或域名)</label>
              <input id="wizTargetHost" type="text" placeholder="例如 1.2.3.4 或 my-vps.example.com" />
            </div>
            <div class="field">
              <label for="wizTargetPort">SSH 端口</label>
              <input id="wizTargetPort" type="number" min="1" max="65535" placeholder="22" />
            </div>
          </div>

          <div class="grid-3">
            <div class="field">
              <label for="wizTargetUser">SSH 用户名</label>
              <input id="wizTargetUser" type="text" placeholder="ubuntu / claude / alice" />
            </div>
            <div class="field span-2">
              <label for="wizTargetKeyPath">本地 SSH 私钥 (.pem)</label>
              <div class="input-with-btn">
                <input id="wizTargetKeyPath" type="text" placeholder="例如 ~/.ssh/claude-bridge_x.x.x.x" />
                <button id="wizPickKeyBtn" class="btn secondary small" type="button">选择私钥</button>
              </div>
            </div>
          </div>

          <div class="field">
            <label>SSH 代理策略（不写死端口，随时切换）</label>
            <div class="seg-group" id="proxyModeGroup">
              <button type="button" class="seg-btn" data-proxy-mode="auto">自动跟随环境代理 (推荐)</button>
              <button type="button" class="seg-btn" data-proxy-mode="off">强制直连</button>
              <button type="button" class="seg-btn" data-proxy-mode="custom">自定义代理地址</button>
            </div>
            <div id="proxyAutoHint" class="field-hint"></div>
            <div id="proxyCustomWrap" class="custom-proxy-wrap">
              <input id="sshProxyCustom" type="text" placeholder="例如 http://127.0.0.1:8080 或 socks5://127.0.0.1:1080" />
            </div>
          </div>

          <details class="sub-expander">
            <summary>高级选项：自定义远程 CLI 命令路径（默认留空自动匹配）</summary>
            <div class="sub-expander-body">
              <div class="field">
                <label for="remoteClaudePath">远程 CLI 命令或绝对路径（Claude 默认 claude，Antigravity 默认 agy）</label>
                <input id="remoteClaudePath" type="text" placeholder="claude 或 agy" />
              </div>
            </div>
          </details>

          <details class="sub-expander" id="passwordlessBox">
            <summary>没有 .pem 私钥？用密码一键生成免密私钥（支持 root 自动创建普通用户）</summary>
            <div class="sub-expander-body">
              <div class="grid-3">
                <div class="field span-2">
                  <label for="pwHost">VPS 地址 (IP / 域名)</label>
                  <input id="pwHost" type="text" placeholder="留空则沿用上方服务器地址" />
                </div>
                <div class="field">
                  <label for="pwPort">SSH 端口</label>
                  <input id="pwPort" type="number" min="1" max="65535" placeholder="22" />
                </div>
              </div>
              <div class="grid-3">
                <div class="field">
                  <label for="pwUser">初始用户名</label>
                  <input id="pwUser" type="text" value="root" placeholder="root 或 ubuntu" />
                </div>
                <div class="field span-2">
                  <label for="pwPassword">一次性登录密码（仅用于此次上传公钥，绝不保存）</label>
                  <input id="pwPassword" type="password" autocomplete="off" placeholder="输入 VPS 登录密码" />
                </div>
              </div>
              <div class="grid-2" id="pwNonRootRow">
                <div class="field" style="justify-content:center;">
                  <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
                    <input id="pwCreateNonRoot" type="checkbox" checked />
                    <span>自动创建独立普通用户（同机 2~4 位同事请为每人建不同用户名）</span>
                  </label>
                </div>
                <div class="field">
                  <label for="pwNewUserName">新建普通用户名（如 claude / alice / bob）</label>
                  <input id="pwNewUserName" type="text" value="claude" placeholder="claude 或同事英文名" />
                </div>
              </div>
              <div class="inline-actions">
                <button id="wizPasswordlessBtn" class="btn primary small" type="button">用密码一键配置免密登录</button>
              </div>
              <pre id="wizPasswordlessLog" class="wizard-log"></pre>
            </div>
          </details>

          <div class="card-footer">
            <div class="inline-actions">
              <button id="wizSaveTargetBtn" class="btn secondary" type="button">保存参数</button>
              <button id="testConnBtn" class="btn secondary" type="button">测试连接</button>
              <button id="detailSaveUseBtn" class="btn primary" type="button">保存并切换使用</button>
            </div>
            <div id="testResultBox" class="test-result"></div>
          </div>
        </section>

        <!-- 子页卡片 2：一键装机 -->
        <section class="card">
          <div class="step-head">
            <span class="step-num">2</span>
            <div>
              <h2>一键初始化远程 VPS（新机只需跑一次）</h2>
              <p class="card-desc">自动安装对应 AI CLI、注册 DevSpace MCP 与极简网页登录桌面；如果这台机子同事已经帮你初始化好，可直接跳到第 3 步。</p>
            </div>
          </div>
          <div class="grid-3">
            <div class="field">
              <label for="wizTimezone">VPS 地区时区</label>
              <select id="wizTimezone">
                <option value="America/New_York">美东 (America/New_York)</option>
                <option value="America/Los_Angeles">美西 (America/Los_Angeles)</option>
                <option value="Europe/London">欧洲 (Europe/London)</option>
                <option value="Asia/Tokyo">日本 (Asia/Tokyo)</option>
                <option value="Asia/Singapore">新加坡 (Asia/Singapore)</option>
              </select>
            </div>
            <div class="field">
              <label for="wizGeometry">临时桌面最大分辨率</label>
              <select id="wizGeometry">
                <option value="1366x768">1366 × 768（推荐上限）</option>
                <option value="1280x720">1280 × 720（更省带宽）</option>
              </select>
            </div>
            <div class="field" style="justify-content: flex-end;">
              <label style="display:flex;align-items:center;gap:6px;cursor:pointer;margin-bottom:6px;">
                <input id="wizWithDesktop" type="checkbox" checked />
                <span>安装极简 noVNC 登录桌面</span>
              </label>
            </div>
          </div>
          <div class="inline-actions">
            <button id="wizSetupVpsBtn" class="btn primary" type="button">一键初始化远程 VPS</button>
            <span id="wizStep2Target" class="target-inline-tag"></span>
          </div>
          <pre id="wizVpsLog" class="wizard-log"></pre>
        </section>

        <!-- 子页卡片 3：远程网页登录与一次性授权 -->
        <section class="card">
          <div class="step-head">
            <span class="step-num">3</span>
            <div>
              <h2>免客户端打开远程登录画面（一次性授权）</h2>
              <p class="card-desc" id="wizStep3Desc">无需安装 RustDesk！在远程终端输入 <code>claude</code> 登录账号，再输入 <code>/mcp</code> 授权 DevSpace。需要粘贴时点下方「同步本机剪贴板到远程」，浏览器按 <code>Ctrl+V</code>、终端按 <code>Ctrl+Shift+V</code> 即可。</p>
            </div>
          </div>
          <div id="wizDesktopStatus" class="field-hint">当前状态：未启动（平时 0 内存占用）</div>
          <div class="inline-actions">
            <button id="wizStartDesktopBtn" class="btn primary" type="button">打开远程登录画面（网页直连）</button>
            <button id="wizReopenDesktopBtn" class="btn secondary small" type="button" style="display:none;">重新打开浏览器</button>
            <button id="wizStopDesktopBtn" class="btn secondary small" type="button" style="display:none;">关闭临时桌面释放内存</button>
          </div>
          <div class="clipboard-bar">
            <span class="clip-hint">远程粘贴助手（按需点一次同步，不在后台监听）：</span>
            <button id="wizSyncClipboardBtn" class="btn secondary small" type="button">同步本机剪贴板到远程</button>
            <button id="wizSendPwToRemoteBtn" class="btn secondary small" type="button">一键发 DevSpace 密码到远程</button>
            <button id="wizCopyPwBtn2" class="btn secondary small" type="button">复制 DevSpace 密码</button>
          </div>
        </section>

        <!-- 子页卡片 4：验收与切换 -->
        <section class="card">
          <div class="step-head">
            <span class="step-num">4</span>
            <div>
              <h2>一键验收并切换到此服务器</h2>
              <p class="card-desc" id="wizStep4Desc">检查当前目标 VPS 的 CLI 登录与 DevSpace MCP 是否全部绿灯；验收通过后再关闭临时桌面并切换到此服务器对话。</p>
            </div>
          </div>
          <div id="wizVerifyChecklist" class="checklist"></div>
          <div id="wizVerifySummary" class="field-hint"></div>
          <div class="inline-actions">
            <button id="wizVerifyBtn" class="btn secondary" type="button">一键检测授权状态</button>
            <button id="wizFinishBtn" class="btn primary" type="button">关闭临时桌面并开始对话</button>
          </div>
        </section>
      </div>
    </div>

    <!-- Tab 2：规则、记忆与 Skill 知识库 -->
    <div id="tab-knowledge" class="tab-pane">
    <section class="card" id="section-memory">
      <div class="card-head">
        <div>
          <h2>个人规则 (CLAUDE.md)</h2>
          <p class="card-desc">管理本地 CLAUDE.md 编码与沟通习惯，连接 VPS 时仅在内容变化时无损合并到远程。</p>
        </div>
      </div>

      <div class="sub-block">
        <div class="toggle-row">
          <div>
            <div class="toggle-title">连接或切换服务器时自动同步本地 CLAUDE.md</div>
            <div class="toggle-desc">仅在本地文件内容变化时无损同步，绝不覆盖远程路由规则，也不在聊天中途触发</div>
          </div>
          <label class="switch-wrap">
            <input id="syncLocalRules" type="checkbox" />
            <span class="slider"></span>
          </label>
        </div>

        <div class="field" style="margin-top: 10px;">
          <label>本地规则文件列表</label>
          <div id="rulePathsList" class="path-list"></div>
          <div class="inline-actions">
            <button id="addRulePathBtn" class="btn secondary small" type="button">+ 添加规则文件</button>
            <button id="openLocalRuleBtn" class="btn secondary small" type="button">打开本地 CLAUDE.md</button>
            <button id="syncRulesNowBtn" class="btn primary small" type="button">立即同步规则到远程</button>
          </div>
        </div>
      </div>
    </section>

    <section class="card" id="section-skills">
      <div class="card-head">
        <div>
          <h2>我的 Skill 库（本机维护，自动同步多台 VPS）</h2>
          <p class="card-desc">以本机 <code>~/.claude/skills/</code> 为唯一主库；在聊天输入框敲 <code>/</code> 即可快捷调用，换新 VPS 自动带走不丢失。</p>
        </div>
      </div>

      <div class="toggle-row">
        <div>
          <div class="toggle-title">连接或切换 VPS 时自动增量同步本机 Skill</div>
          <div class="toggle-desc">按内容指纹比对，仅同步有变动的 Skill，绝不误删远程已有的其他 Skill</div>
        </div>
        <label class="switch-wrap">
          <input id="syncLocalSkills" type="checkbox" />
          <span class="slider"></span>
        </label>
      </div>

      <div class="inline-actions">
        <button id="syncSkillsNowBtn" class="btn primary small" type="button">立即同步 Skill 到当前 VPS</button>
        <button id="refreshSkillsBtn" class="btn secondary small" type="button">刷新列表</button>
      </div>

      <div id="skillsList" class="memories-list"></div>

      <details class="sub-expander" id="newSkillBox">
        <summary>+ 新建本地 Skill 模板</summary>
        <div class="sub-expander-body">
          <div class="grid-2">
            <div class="field">
              <label for="newSkillName">Skill 英文标识（小写字母/数字/连字符）</label>
              <input id="newSkillName" type="text" placeholder="例如 embedded-c-review" />
            </div>
            <div class="field">
              <label for="newSkillDesc">一句话用途与触发场景</label>
              <input id="newSkillDesc" type="text" placeholder="例如：评审嵌入式 C 模块接口与实现" />
            </div>
          </div>
          <div class="inline-actions">
            <button id="createSkillBtn" class="btn primary small" type="button">创建并打开编辑</button>
          </div>
        </div>
      </details>
    </section>

    <section class="card" id="section-local-mcp">
      <div class="card-head">
        <div>
          <h2>本地 MCP 桥接（内网 / 本机工具直连远程 AI）</h2>
          <p class="card-desc">让远程 Claude / Antigravity 安全调用你电脑上的本地 stdio MCP（如公司内网需求系统、串口或本地浏览器）。账号密码仅存本机 <code>~/.claude-bridge/local-mcps.json</code>，绝不上传远程服务器。</p>
        </div>
      </div>

      <div class="mcp-gateway-bar">
        <span id="localMcpGatewayBadge" class="check-pill ok">本地网关检测中...</span>
        <button id="syncLocalMcpsBtn" class="btn primary small" type="button">同步启用项到当前 VPS</button>
      </div>

      <div class="field" style="margin-top: 8px;">
        <label for="localMcpImportInput">快速导入（直接粘贴 <code>claude mcp add ...</code> 命令或 <code>mcpServers</code> JSON）</label>
        <textarea id="localMcpImportInput" class="mcp-import-textarea" rows="3" placeholder="例如：claude mcp add maixu --scope user -e MAIXU_URL=http://192.168.9.84:9090 -e MAIXU_USERNAME=ai-bot -e MAIXU_PASSWORD=xxx -- /path/to/python /path/to/maixu_mcp.py"></textarea>
        <div class="inline-actions" style="margin-top: 6px;">
          <button id="importLocalMcpBtn" class="btn primary small" type="button">解析导入并同步到远程</button>
        </div>
      </div>

      <div id="localMcpsList" class="memories-list" style="margin-top: 10px;"></div>

      <details class="sub-expander" id="editLocalMcpBox" style="margin-top: 10px;">
        <summary>+ 手动添加 / 修改本地 MCP 配置</summary>
        <div class="sub-expander-body">
          <div class="grid-2">
            <div class="field">
              <label for="mcpFormName">MCP 英文名（路由标识）</label>
              <input id="mcpFormName" type="text" placeholder="例如 maixu" />
            </div>
            <div class="field">
              <label for="mcpFormCommand">本机启动命令（绝对路径或命令名）</label>
              <input id="mcpFormCommand" type="text" placeholder="例如 /home/.../.venv/bin/python" />
            </div>
          </div>
          <div class="field">
            <label for="mcpFormArgs">启动参数（每行一个参数）</label>
            <textarea id="mcpFormArgs" class="mcp-import-textarea" rows="2" placeholder="/home/.../maixu_mcp.py"></textarea>
          </div>
          <div class="field">
            <label for="mcpFormEnv">本机环境变量（每行 KEY=VALUE，仅留本机不上传远程）</label>
            <textarea id="mcpFormEnv" class="mcp-import-textarea" rows="3" placeholder="MAIXU_URL=http://192.168.9.84:9090&#10;MAIXU_USERNAME=ai-bot&#10;MAIXU_PASSWORD=你的密码"></textarea>
          </div>
          <div class="inline-actions">
            <button id="saveLocalMcpBtn" class="btn primary small" type="button">保存并同步到远程</button>
            <button id="clearLocalMcpFormBtn" class="btn secondary small" type="button">清空表单</button>
          </div>
        </div>
      </details>
    </section>

    <section class="card" id="section-habits">
      <div class="card-head">
        <div>
          <h2>习惯提炼与远程记忆</h2>
          <p class="card-desc">从你近期纠正 AI 的历史发言里提炼尚未沉淀的个人偏好，勾选确认后再写入本地 CLAUDE.md。</p>
        </div>
      </div>

      <div class="sub-block">
        <div class="memory-head">
          <div>
            <div class="toggle-title">从近期对话提炼我的新习惯</div>
            <div class="toggle-desc">只读取你发过的要求与纠正（不含代码日志），对照现有 CLAUDE.md 筛出新建议供你把关</div>
          </div>
          <button id="extractHabitsBtn" class="btn primary small" type="button">开始提炼新习惯</button>
        </div>
        <div id="habitsList" class="memories-list"></div>
        <div id="habitsApplyRow" class="inline-actions" style="display:none;">
          <button id="applyHabitsBtn" class="btn primary small" type="button">采纳勾选的习惯写入 CLAUDE.md</button>
        </div>
      </div>

      <div class="divider"></div>

      <div class="sub-block">
        <div class="memory-head">
          <div>
            <div class="toggle-title">远程 Claude 自动记忆 (memory/)</div>
            <div class="toggle-desc" id="memoryBackupHint">将远程 Claude 记住的习惯拉取并备份到本地，防止更换服务器时丢失</div>
          </div>
          <button id="pullMemoriesBtn" class="btn secondary small" type="button">拉取并备份远程记忆</button>
        </div>
        <div id="memoriesList" class="memories-list"></div>
      </div>
    </section>
    </div>

    <!-- Tab 3：外观与对话习惯 -->
    <div id="tab-preferences" class="tab-pane">
    <section class="card">
      <div class="card-head">
        <div>
          <h2>界面主题（含聊天页、Markdown 与设置中心）</h2>
          <p class="card-desc">点选立刻生效并同步保存，浅色 VS Code 下也会自动适配柔和浅色版本。</p>
        </div>
      </div>

      <div class="theme-cards-grid" id="settingsThemeGrid">
        <button type="button" class="theme-card-btn" data-settings-theme="claude">
          <span class="theme-card-dot" style="background:#d97757"></span>
          <div>
            <div class="theme-card-name">Claude 风格</div>
            <div class="theme-card-desc">暖炭黑画布 · 陶土暖橙气泡</div>
          </div>
        </button>
        <button type="button" class="theme-card-btn" data-settings-theme="codex">
          <span class="theme-card-dot" style="background:#171717;border:1px solid rgba(255,255,255,0.45)"></span>
          <div>
            <div class="theme-card-name">Codex 风格</div>
            <div class="theme-card-desc">对标 Codex 插件 · 极简黑白灰与圆形发送键</div>
          </div>
        </button>
        <button type="button" class="theme-card-btn" data-settings-theme="wechat">
          <span class="theme-card-dot" style="background:#07c160"></span>
          <div>
            <div class="theme-card-name">微信风格</div>
            <div class="theme-card-desc">经典左灰右绿聊天双气泡</div>
          </div>
        </button>
        <button type="button" class="theme-card-btn" data-settings-theme="feishu">
          <span class="theme-card-dot" style="background:#3370ff"></span>
          <div>
            <div class="theme-card-name">飞书风格</div>
            <div class="theme-card-desc">飞书品牌蓝 · 云文档高亮块排版</div>
          </div>
        </button>
        <button type="button" class="theme-card-btn" data-settings-theme="vscode">
          <span class="theme-card-dot" style="background:#8e8e93"></span>
          <div>
            <div class="theme-card-name">跟随 VS Code</div>
            <div class="theme-card-desc">完全贴合当前编辑器原生配色</div>
          </div>
        </button>
      </div>
    </section>

    <section class="card">
      <div class="card-head">
        <div>
          <h2>对话与连接习惯</h2>
          <p class="card-desc">设置默认权限、模型、思考强度与自动重连行为。</p>
        </div>
      </div>

      <div class="grid-3">
        <div class="field">
          <label for="permissionMode">默认权限模式</label>
          <select id="permissionMode">
            <option value="bypassPermissions">完全访问 (Bypass)</option>
            <option value="acceptEdits">自动编辑 (Accept Edits)</option>
            <option value="plan">只读规划 (Plan)</option>
            <option value="dontAsk">严格受限 (DontAsk)</option>
          </select>
        </div>
        <div class="field">
          <label for="model">默认模型（留空跟随远程）</label>
          <input id="model" type="text" list="modelPresets" placeholder="Default（留空）" />
          <datalist id="modelPresets">
            <option value="claude-opus-5-5"></option>
            <option value="claude-fable-5-2[1m]"></option>
            <option value="claude-sonnet-5-5"></option>
            <option value="claude-haiku-5-5"></option>
            <option value="gemini-4-neon"></option>
            <option value="gemini-4-carbon"></option>
            <option value="gemini-4-hydrogen"></option>
            <option value="gemini-pro-orchestrator-neon"></option>
            <option value="gemini-pro-orchestrator"></option>
            <option value="gemini-pro-orchestrator-argon"></option>
          </datalist>
        </div>
        <div class="field">
          <label for="effort">默认思考强度 (--effort)</label>
          <select id="effort">
            <option value="">Default（跟随远程）</option>
            <option value="low">low（快速）</option>
            <option value="medium">medium（均衡）</option>
            <option value="high">high（深入）</option>
            <option value="xhigh">xhigh（超高）</option>
            <option value="max">max（极限）</option>
          </select>
        </div>
      </div>

      <div class="toggles-stack">
        <div class="toggle-row">
          <div>
            <div class="toggle-title">打开 VS Code 时自动连接</div>
            <div class="toggle-desc">重启电脑或新开窗口时自动拉起本地 DevSpace 并建立 SSH 反向隧道</div>
          </div>
          <label class="switch-wrap"><input id="autoConnect" type="checkbox" /><span class="slider"></span></label>
        </div>
        <div class="toggle-row">
          <div>
            <div class="toggle-title">断线自动重连</div>
            <div class="toggle-desc">切换 VPN、网络闪断或休眠唤醒后自动恢复本窗口的隧道</div>
          </div>
          <label class="switch-wrap"><input id="autoReconnect" type="checkbox" /><span class="slider"></span></label>
        </div>
        <div class="toggle-row">
          <div>
            <div class="toggle-title">自动附带轻量工作区与 Git 现场</div>
            <div class="toggle-desc">发送消息时自动告知当前项目目录、打开文件与 Git 分支（同一会话无变化自动去重）</div>
          </div>
          <label class="switch-wrap"><input id="autoAttachWorkspaceContext" type="checkbox" /><span class="slider"></span></label>
        </div>
      </div>
    </section>
    </div>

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
