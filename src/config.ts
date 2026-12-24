import * as crypto from "crypto";
import * as os from "os";
import * as path from "path";
import * as fs from "fs";
import { spawnSync } from "child_process";
import * as vscode from "vscode";

let extensionRootPath = "";
let cachedHasNativeNc: boolean | undefined;
/** auto 代理模式下若检测到经由代理 SSH 超时，记录该主机的直连回退标记，让对话/同步/探测统一走直连 */
const runtimeDirectFallbackHosts = new Set<string>();

function getSshHostKey(
  cfg: Pick<BridgeConfig, "sshUser" | "sshHost" | "sshPort">
): string {
  return `${cfg.sshUser}@${cfg.sshHost}:${cfg.sshPort}`;
}

export function setRuntimeDirectFallback(
  cfg: Pick<BridgeConfig, "sshUser" | "sshHost" | "sshPort">,
  useDirect: boolean
): void {
  const key = getSshHostKey(cfg);
  if (useDirect) {
    runtimeDirectFallbackHosts.add(key);
  } else {
    runtimeDirectFallbackHosts.delete(key);
  }
}

export function hasRuntimeDirectFallback(
  cfg: Pick<BridgeConfig, "sshUser" | "sshHost" | "sshPort">
): boolean {
  return runtimeDirectFallbackHosts.has(getSshHostKey(cfg));
}

/** 活跃服务器档案覆盖快照（由 ProfileStore 注入，避免 WSL Machine/User settings.json 作用域冲突导致引擎和模型不同步） */
export interface ActiveProfileOverlay {
  id?: string;
  engine: AgentEngineType;
  sshHost: string;
  sshUser: string;
  sshPort: number;
  sshKeyPath: string;
  sshProxy: string;
  remotePort: number;
  remoteClaudePath: string;
  model?: string;
}

const WINDOW_PERMISSION_MODE_KEY = "claudeBridge.windowPermissionMode";
const WINDOW_EFFORT_KEY = "claudeBridge.windowEffort";
const WINDOW_MODEL_BY_PROFILE_KEY = "claudeBridge.windowModelByProfile";

let activeProfileResolver: (() => ActiveProfileOverlay | undefined) | undefined;
let windowStateStore: vscode.Memento | undefined;

/** 注册当前活跃服务器档案读取器，让 getBridgeConfig() 始终以 ProfileStore 活跃档案为准 */
export function setActiveProfileResolver(
  resolver: () => ActiveProfileOverlay | undefined
): void {
  activeProfileResolver = resolver;
}

/** 注入当前窗口的 workspaceState，用于按窗口独立保存模型、思考强度与权限模式 */
export function setWindowStateStore(state: vscode.Memento | undefined): void {
  windowStateStore = state;
}

/** 注入扩展根目录路径，用于定位内置跨平台 proxyBridge.js */
export function setExtensionRootPath(rootDir: string): void {
  extensionRootPath = rootDir;
}

function hasNativeNc(): boolean {
  if (process.platform === "win32") {
    return false;
  }
  if (cachedHasNativeNc !== undefined) {
    return cachedHasNativeNc;
  }
  try {
    const res = spawnSync("which", ["nc"], { stdio: "ignore" });
    cachedHasNativeNc = res.status === 0;
  } catch {
    cachedHasNativeNc = false;
  }
  return cachedHasNativeNc;
}

/** 远程 AI CLI 后端引擎类型（后续扩展 codex 只需在此追加类型并注册对应 Engine） */
export type AgentEngineType = "claude" | "antigravity";

/** 远程 CLI 支持的权限模式 */
export type PermissionMode =
  | "bypassPermissions"
  | "acceptEdits"
  | "plan"
  | "dontAsk";

/** 远程 CLI 支持的思考强度档位（空字符串表示跟随默认） */
export type EffortLevel = "" | "low" | "medium" | "high" | "xhigh" | "max";

/** 聊天面板与设置中心内置完整视觉主题 */
export type ChatTheme = "claude" | "codex" | "wechat" | "feishu" | "vscode";

/** 插件核心运行配置 */
export interface BridgeConfig {
  engine: AgentEngineType;
  sshHost: string;
  sshUser: string;
  sshPort: number;
  sshKeyPath: string;
  sshProxy: string;
  localPort: number;
  remotePort: number;
  devspacePath: string;
  remoteClaudePath: string;
  permissionMode: PermissionMode;
  model: string;
  effort: EffortLevel;
  chatTheme: ChatTheme;
  autoConnect: boolean;
  autoReconnect: boolean;
  autoAttachWorkspaceContext: boolean;
  syncLocalRules: boolean;
  syncLocalSkills: boolean;
  localClaudeMdPaths: string[];
}

/** 规范化后端引擎类型，兼容旧版配置缺省值 */
export function normalizeEngineType(raw: unknown): AgentEngineType {
  return raw === "antigravity" ? "antigravity" : "claude";
}

/** 获取后端引擎的友好显示名称 */
export function getEngineDisplayName(engine: AgentEngineType): string {
  return engine === "antigravity" ? "Antigravity (agy)" : "Claude Code";
}

/** 获取后端引擎的短标签 */
export function getEngineShortBadge(engine: AgentEngineType): string {
  return engine === "antigravity" ? "AGY" : "Claude";
}

/** 获取后端引擎默认 CLI 命令名 */
export function getDefaultCliBinary(engine: AgentEngineType): string {
  return engine === "antigravity" ? "agy" : "claude";
}

/** 解析实际应执行的远程 CLI 路径（自动避免切换引擎时沿用另一引擎的默认命令名） */
export function resolveRemoteCliPath(cfg: Pick<BridgeConfig, "engine" | "remoteClaudePath">): string {
  const engine = normalizeEngineType(cfg.engine);
  const raw = (cfg.remoteClaudePath || "").trim();
  if (!raw) {
    return getDefaultCliBinary(engine);
  }
  if (engine === "antigravity" && raw === "claude") {
    return "agy";
  }
  if (engine === "claude" && raw === "agy") {
    return "claude";
  }
  return raw;
}

/** 获取远程规则文件路径（Claude -> ~/.claude/CLAUDE.md；Antigravity -> ~/.gemini/GEMINI.md） */
export function getRemoteRulesPath(engine: AgentEngineType): string {
  return engine === "antigravity" ? "~/.gemini/GEMINI.md" : "~/.claude/CLAUDE.md";
}

/** 获取远程 Skill 目录路径（Claude -> ~/.claude/skills；Antigravity -> ~/.gemini/config/skills） */
export function getRemoteSkillsDir(engine: AgentEngineType): string {
  return engine === "antigravity" ? "~/.gemini/config/skills" : "~/.claude/skills";
}

/** 展开路径开头的 ~ 为当前用户家目录 */
export function expandHomePath(inputPath: string): string {
  const trimmed = inputPath.trim();
  if (trimmed === "~") {
    return os.homedir();
  }
  if (trimmed.startsWith("~/")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

/** 兼容读取 claudeBridge.* 与旧版 ec2Claude.* 配置，确保升级无缝衔接 */
function readCompat<T>(
  primaryCfg: vscode.WorkspaceConfiguration,
  legacyCfg: vscode.WorkspaceConfiguration,
  key: string,
  fallback: T
): T {
  const inspected = primaryCfg.inspect<T>(key);
  const hasPrimary =
    inspected?.workspaceFolderValue !== undefined ||
    inspected?.workspaceValue !== undefined ||
    inspected?.globalValue !== undefined;
  if (hasPrimary) {
    return primaryCfg.get<T>(key, fallback);
  }
  const legacyInspected = legacyCfg.inspect<T>(key);
  const hasLegacy =
    legacyInspected?.workspaceFolderValue !== undefined ||
    legacyInspected?.workspaceValue !== undefined ||
    legacyInspected?.globalValue !== undefined;
  if (hasLegacy) {
    return legacyCfg.get<T>(key, fallback);
  }
  return primaryCfg.get<T>(key, fallback);
}

/** 旧版写死 5-5 版本号的 Claude 预置模型向无版本号别名的兼容映射 */
const LEGACY_CLAUDE_PRESET_ALIAS_MAP: Record<string, string> = {
  "claude-opus-5-5": "opus",
  "claude-sonnet-5-5": "sonnet",
  "claude-haiku-5-5": "haiku",
};

/** 将旧版写死版本号的 Claude 预置模型名自动归一为无版本号别名（仅用于 Claude 引擎） */
export function normalizeClaudeModelAlias(rawModel: string): string {
  const trimmed = rawModel.trim();
  return LEGACY_CLAUDE_PRESET_ALIAS_MAP[trimmed] ?? trimmed;
}

/** 生成窗口级模型缓存键（按“档案 ID + 引擎类型”双维隔离，避免切换 Claude / Antigravity 时串模型） */
function buildWindowModelKey(profileId: string, engine: AgentEngineType): string {
  return `${profileId}:${engine}`;
}

export function getBridgeConfig(): BridgeConfig {
  const cfg = vscode.workspace.getConfiguration("claudeBridge");
  const legacy = vscode.workspace.getConfiguration("ec2Claude");

  const proxySetting = cfg.inspect<string>("sshProxy");
  const permissionMode = readCompat<string>(
    cfg,
    legacy,
    "permissionMode",
    "bypassPermissions"
  );
  const validModes: PermissionMode[] = [
    "bypassPermissions",
    "acceptEdits",
    "plan",
    "dontAsk",
  ];
  const windowModeRaw = windowStateStore?.get<string>(WINDOW_PERMISSION_MODE_KEY);
  const effectiveModeRaw =
    windowModeRaw !== undefined ? windowModeRaw : permissionMode;
  const resolvedMode: PermissionMode = validModes.includes(
    effectiveModeRaw as PermissionMode
  )
    ? (effectiveModeRaw as PermissionMode)
    : "bypassPermissions";

  const effortRaw = readCompat<string>(cfg, legacy, "effort", "").trim();
  const windowEffortRaw = windowStateStore?.get<string>(WINDOW_EFFORT_KEY);
  const effectiveEffortRaw =
    windowEffortRaw !== undefined ? windowEffortRaw.trim() : effortRaw;
  const validEfforts: EffortLevel[] = ["", "low", "medium", "high", "xhigh", "max"];
  const resolvedEffort: EffortLevel = validEfforts.includes(
    effectiveEffortRaw as EffortLevel
  )
    ? (effectiveEffortRaw as EffortLevel)
    : "";

  const themeRaw = readCompat<string>(cfg, legacy, "chatTheme", "claude").trim();
  const validThemes: ChatTheme[] = ["claude", "codex", "wechat", "feishu", "vscode"];
  const resolvedTheme: ChatTheme = validThemes.includes(themeRaw as ChatTheme)
    ? (themeRaw as ChatTheme)
    : "claude";

  const engineRaw = readCompat<string>(cfg, legacy, "engine", "claude").trim();
  const resolvedEngine = normalizeEngineType(engineRaw);

  const active = activeProfileResolver ? activeProfileResolver() : undefined;
  const activeProfileKey = active?.id || "default";
  const finalEngine = active ? normalizeEngineType(active.engine) : resolvedEngine;
  const windowModelMap = windowStateStore?.get<Record<string, string>>(
    WINDOW_MODEL_BY_PROFILE_KEY
  );
  const windowModelKey = buildWindowModelKey(activeProfileKey, finalEngine);
  const windowModel =
    windowModelMap && Object.prototype.hasOwnProperty.call(windowModelMap, windowModelKey)
      ? windowModelMap[windowModelKey]
      : undefined;
  const finalRemoteCli = active
    ? resolveRemoteCliPath({
        engine: finalEngine,
        remoteClaudePath: active.remoteClaudePath,
      })
    : readCompat<string>(cfg, legacy, "remoteClaudePath", "claude").trim();

  const rawModel =
    windowModel !== undefined
      ? windowModel.trim()
      : active && active.model !== undefined
        ? active.model.trim()
        : readCompat<string>(cfg, legacy, "model", "").trim();
  const resolvedModel =
    finalEngine === "claude" ? normalizeClaudeModelAlias(rawModel) : rawModel;

  return {
    engine: finalEngine,
    sshHost: active
      ? active.sshHost.trim()
      : readCompat<string>(cfg, legacy, "sshHost", "").trim(),
    sshUser: active
      ? active.sshUser.trim() || "ubuntu"
      : readCompat<string>(cfg, legacy, "sshUser", "ubuntu").trim(),
    sshPort: active
      ? Number(active.sshPort) || 22
      : readCompat<number>(cfg, legacy, "sshPort", 22),
    sshKeyPath: expandHomePath(
      active ? active.sshKeyPath : readCompat<string>(cfg, legacy, "sshKeyPath", "")
    ),
    // 用户明确选择的线路优先，未设置时保留服务器档案的策略。
    sshProxy: (proxySetting?.workspaceFolderValue ?? proxySetting?.workspaceValue ??
      proxySetting?.globalValue ?? active?.sshProxy ??
      readCompat<string>(cfg, legacy, "sshProxy", "auto")).trim() || "auto",
    localPort: readCompat<number>(cfg, legacy, "localPort", 7676),
    remotePort: active
      ? Number(active.remotePort) || 7676
      : readCompat<number>(cfg, legacy, "remotePort", 7676),
    devspacePath: expandHomePath(
      readCompat<string>(cfg, legacy, "devspacePath", "")
    ),
    remoteClaudePath: finalRemoteCli,
    permissionMode: resolvedMode,
    model: resolvedModel,
    effort: resolvedEffort,
    chatTheme: resolvedTheme,
    autoConnect: readCompat<boolean>(cfg, legacy, "autoConnect", true),
    autoReconnect: readCompat<boolean>(cfg, legacy, "autoReconnect", true),
    autoAttachWorkspaceContext: readCompat<boolean>(
      cfg,
      legacy,
      "autoAttachWorkspaceContext",
      true
    ),
    syncLocalRules: readCompat<boolean>(cfg, legacy, "syncLocalRules", false),
    syncLocalSkills: readCompat<boolean>(cfg, legacy, "syncLocalSkills", true),
    localClaudeMdPaths: readCompat<string[]>(cfg, legacy, "localClaudeMdPaths", [
      "~/.claude/CLAUDE.md",
    ]),
  };
}

/** 批量写入插件配置（统一写入 Global/Remote 作用域，避免用户手动切 Tab 混淆） */
export async function updateBridgeConfigValues(
  patch: Partial<BridgeConfig>
): Promise<void> {
  const cfg = vscode.workspace.getConfiguration("claudeBridge");
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) {
      await cfg.update(key, value, vscode.ConfigurationTarget.Global);
    }
  }
}

/** 更新远程 CLI 后端引擎 */
export async function updateEngine(engine: AgentEngineType): Promise<void> {
  await updateBridgeConfigValues({ engine });
}

/** 更新全局权限模式 */
export async function updatePermissionMode(
  mode: PermissionMode
): Promise<void> {
  await updateBridgeConfigValues({ permissionMode: mode });
}

/** 更新全局模型设置 */
export async function updateModel(model: string): Promise<void> {
  await updateBridgeConfigValues({ model });
}

/** 更新全局思考强度设置 */
export async function updateEffort(effort: EffortLevel): Promise<void> {
  await updateBridgeConfigValues({ effort });
}

/** 仅更新当前窗口的权限模式（写入 workspaceState，不影响其他窗口） */
export async function updateWindowPermissionMode(
  mode: PermissionMode
): Promise<void> {
  if (!windowStateStore) {
    await updatePermissionMode(mode);
    return;
  }
  await windowStateStore.update(WINDOW_PERMISSION_MODE_KEY, mode);
}

/** 仅更新当前窗口的思考强度（写入 workspaceState，不影响其他窗口） */
export async function updateWindowEffort(effort: EffortLevel): Promise<void> {
  if (!windowStateStore) {
    await updateEffort(effort);
    return;
  }
  await windowStateStore.update(WINDOW_EFFORT_KEY, effort);
}

/** 仅更新当前窗口在指定服务器档案与引擎下的模型（写入 workspaceState，不影响其他窗口与引擎） */
export async function updateWindowModel(
  model: string,
  profileId?: string,
  engine?: AgentEngineType
): Promise<void> {
  const trimmed = model.trim();
  if (!windowStateStore) {
    await updateModel(trimmed);
    return;
  }
  const active = activeProfileResolver?.();
  const id = profileId || active?.id || "default";
  const resolvedEngine = normalizeEngineType(engine ?? active?.engine);
  const key = buildWindowModelKey(id, resolvedEngine);
  const existing = windowStateStore.get<Record<string, string>>(
    WINDOW_MODEL_BY_PROFILE_KEY
  ) ?? {};
  await windowStateStore.update(WINDOW_MODEL_BY_PROFILE_KEY, {
    ...existing,
    [key]: trimmed,
  });
}

/** 更新聊天面板配色主题 */
export async function updateChatTheme(chatTheme: ChatTheme): Promise<void> {
  await updateBridgeConfigValues({ chatTheme });
}

/** 更新全局自动同步本地 CLAUDE.md 开关 */
export async function updateSyncLocalRules(enabled: boolean): Promise<void> {
  await updateBridgeConfigValues({ syncLocalRules: enabled });
}

/** 更新全局自动同步本地 Skill 开关 */
export async function updateSyncLocalSkills(enabled: boolean): Promise<void> {
  await updateBridgeConfigValues({ syncLocalSkills: enabled });
}

/** 解析后的 SSH 代理配置 */
export interface ResolvedSshProxy {
  protocol: "connect" | "5";
  host: string;
  port: number;
  display: string;
}

/**
 * 动态解析 SSH 代理设置（不写死任何端口）：
 * - off / none：直连
 * - auto：自动读取环境变量 HTTPS_PROXY / HTTP_PROXY / ALL_PROXY
 * - 手动地址：支持 http://host:port、socks5://host:port 或 host:port
 */
export function resolveSshProxy(
  cfg: BridgeConfig,
  options?: { ignoreRuntimeFallback?: boolean }
): ResolvedSshProxy | undefined {
  const rawSetting = (cfg.sshProxy || "auto").trim();
  const lower = rawSetting.toLowerCase();
  if (lower === "off" || lower === "none" || lower === "direct") {
    return undefined;
  }

  let candidate = rawSetting;
  if (lower === "auto" || !candidate) {
    if (!options?.ignoreRuntimeFallback && hasRuntimeDirectFallback(cfg)) {
      return undefined;
    }
    candidate =
      process.env.HTTPS_PROXY ||
      process.env.https_proxy ||
      process.env.HTTP_PROXY ||
      process.env.http_proxy ||
      process.env.ALL_PROXY ||
      process.env.all_proxy ||
      "";
  }

  candidate = candidate.trim();
  if (!candidate) {
    return undefined;
  }

  const normalized = /^[a-z0-9+.-]+:\/\//i.test(candidate)
    ? candidate
    : `http://${candidate}`;

  try {
    const parsed = new URL(normalized);
    const host = parsed.hostname.trim();
    const port = Number(parsed.port);
    if (
      !host ||
      !/^[a-zA-Z0-9._:-]+$/.test(host) ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535
    ) {
      return undefined;
    }
    const isSocks = parsed.protocol.toLowerCase().startsWith("socks");
    return {
      protocol: isSocks ? "5" : "connect",
      host,
      port,
      display: `${isSocks ? "socks5" : "http"}://${host}:${port}`,
    };
  } catch {
    return undefined;
  }
}

/**
 * 构造基础 SSH 参数：
 * 1. 显式禁止透传本地 LANG / LC_* 环境变量，不向远程暴露本地语言特征；
 * 2. 按 sshProxy 设置动态挂载 nc ProxyCommand（支持 HTTP CONNECT 与 SOCKS5）；
 * 3. POSIX 环境下默认开启 ControlMaster 复用短连接，避免频繁握手拖慢或触发限流。
 */
export function buildBaseSshArgs(
  cfg: BridgeConfig,
  options?: {
    batchMode?: boolean;
    proxy?: ResolvedSshProxy | null;
    controlMaster?: boolean;
  }
): string[] {
  const args: string[] = [
    "-i",
    cfg.sshKeyPath,
    "-p",
    String(cfg.sshPort),
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-o",
    "ConnectTimeout=15",
    "-o",
    "TCPKeepAlive=yes",
    "-o",
    "ServerAliveInterval=20",
    "-o",
    "ServerAliveCountMax=3",
    "-o",
    "SendEnv=-LANG",
    "-o",
    "SendEnv=-LC_*",
  ];

  const effectiveProxy =
    options?.proxy === undefined ? resolveSshProxy(cfg) : options.proxy;

  if (process.platform !== "win32" && options?.controlMaster !== false) {
    try {
      const uid = typeof process.getuid === "function" ? String(process.getuid()) : "u";
      const sockDir = path.join(os.tmpdir(), `ddn-ssh-${uid}`);
      fs.mkdirSync(sockDir, { recursive: true, mode: 0o700 });
      const sockKey = crypto
        .createHash("sha256")
        .update(`${cfg.sshUser}@${cfg.sshHost}:${cfg.sshPort}|${effectiveProxy?.display ?? "direct"}`)
        .digest("hex")
        .slice(0, 12);
      const sockPath = path.join(sockDir, `cm-${sockKey}`);
      args.push(
        "-o",
        "ControlMaster=auto",
        "-o",
        `ControlPath=${sockPath}`,
        "-o",
        "ControlPersist=120"
      );
    } catch {
      // 控制套接字目录不可写时回退为普通独立连接
    }
  }

  if (effectiveProxy) {
    const proxyScript = extensionRootPath
      ? path.join(extensionRootPath, "dist", "proxyBridge.js")
      : "";
    // Linux/WSL/macOS 优先用原生 nc；纯 Windows 或无 nc 环境自动走内置纯 Node.js 代理桥
    if (!hasNativeNc() && proxyScript && fs.existsSync(proxyScript)) {
      const normalizedScript = proxyScript.replace(/\\/g, "/");
      const bridgeMode = effectiveProxy.protocol === "5" ? "socks5" : "http";
      args.push(
        "-o",
        `ProxyCommand=node "${normalizedScript}" ${bridgeMode} ${effectiveProxy.host} ${effectiveProxy.port} %h %p`
      );
    } else {
      args.push(
        "-o",
        `ProxyCommand=nc -X ${effectiveProxy.protocol} -x ${effectiveProxy.host}:${effectiveProxy.port} %h %p`
      );
    }
  }

  if (options?.batchMode !== false) {
    args.push("-o", "BatchMode=yes");
  }

  return args;
}

/** 查找可用的本地 devspace 可执行文件路径（兼容 nvm、自定义 npm prefix、volta/fnm 等环境） */
export function resolveDevspaceBinary(cfg: BridgeConfig): string {
  const configured = cfg.devspacePath ? expandHomePath(cfg.devspacePath) : "";
  if (configured && fs.existsSync(configured)) {
    return configured;
  }

  const isWin = process.platform === "win32";
  const binName = isWin ? "devspace.cmd" : "devspace";
  const home = os.homedir();

  // 1. 优先扫描常见全局 bin 目录（覆盖 nvm / 自定义 npm-global / volta / fnm / homebrew / Windows npm）
  const candidateDirs: string[] = [];
  if (isWin) {
    if (process.env.APPDATA) {
      candidateDirs.push(path.join(process.env.APPDATA, "npm"));
    }
    candidateDirs.push(path.join(home, "AppData", "Roaming", "npm"));
  } else {
    const nvmDir = path.join(home, ".nvm", "versions", "node");
    if (fs.existsSync(nvmDir)) {
      try {
        const versions = fs.readdirSync(nvmDir).sort().reverse();
        for (const ver of versions) {
          candidateDirs.push(path.join(nvmDir, ver, "bin"));
        }
      } catch {
        // 忽略目录读取异常
      }
    }
    candidateDirs.push(
      path.join(home, ".npm-global", "bin"),
      path.join(home, ".npm-packages", "bin"),
      path.join(home, ".local", "bin"),
      path.join(home, ".volta", "bin"),
      path.join(home, ".asdf", "shims"),
      path.join(home, ".fnm", "current", "bin"),
      path.join(home, ".local", "share", "pnpm"),
      "/usr/local/bin",
      "/opt/homebrew/bin"
    );
  }

  for (const dir of candidateDirs) {
    const candidate = path.join(dir, binName);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  // 2. 兜底查询 `npm prefix -g`，确保任意自定义 npm 全局目录都能命中
  try {
    const npmCmd = isWin ? "npm.cmd" : "npm";
    const res = spawnSync(npmCmd, ["prefix", "-g"], {
      encoding: "utf8",
      timeout: 2500,
      shell: isWin,
    });
    const prefix = (res.stdout ?? "").trim().split(/\r?\n/)[0]?.trim() || "";
    if (res.status === 0 && prefix) {
      const candidate = isWin
        ? path.join(prefix, binName)
        : path.join(prefix, "bin", binName);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  } catch {
    // 忽略 npm 查询失败，回退默认命令名
  }

  return isWin ? "devspace.cmd" : "devspace";
}

/** POSIX shell 单引号安全转义 */
export function shellQuote(raw: string): string {
  return `'${raw.replace(/'/g, `'\\''`)}'`;
}

/** 获取当前 VS Code 打开的主工作区路径 */
export function getActiveWorkspacePath(): string | undefined {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return undefined;
  }
  return folders[0].uri.fsPath;
}

/** 获取当前扩展宿主的 VS Code 安装目录，用于定位内置搜索程序。 */
export function getVsCodeAppRoot(): string {
  return vscode.env.appRoot;
}

/** Antigravity 和旧档案沿用原网关端口映射（7676 -> 17676），Claude 由设备和档案共同确定端口 */
export function deriveMcpGatewayPort(basePort: number): number {
  const safeBase = Number.isFinite(basePort) && basePort > 0 ? basePort : 7676;
  const candidate = safeBase + 10000;
  if (candidate <= 65535) return candidate;
  return safeBase + 100 <= 65535 ? safeBase + 100 : safeBase - 10000;
}
