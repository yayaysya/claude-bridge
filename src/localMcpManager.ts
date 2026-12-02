/**
 * 本地 MCP 桥接网关与配置管理器
 *
 * 模块职责：
 * 1. 管理本机 `~/.claude-bridge/local-mcps.json`（权限 0600，内网地址与账号密码仅留本机）；
 * 2. 支持直接解析 `claude mcp add ...` 命令或标准 `mcpServers` JSON 快速导入本地 stdio MCP；
 * 3. 在本机 `127.0.0.1:<localPort + 10000>` 启动轻量 Streamable HTTP 网关，将远程通过 SSH 反向隧道发来的
 *    `/mcp/<name>` JSON-RPC 请求实时翻译给本机 stdio 子进程（支持懒加载、进程保活复用、二次 initialize 透明响应与空闲回收）；
 * 4. 负责在远程 VPS 上自动执行 `claude mcp add/remove --transport http`（及 `agy mcp`）同步启用状态，并提供本机一键连通测试。
 */

import { ChildProcess, execFile, spawn } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import {
  BridgeConfig,
  buildBaseSshArgs,
  normalizeEngineType,
  resolveRemoteCliPath,
  shellQuote,
} from "./config";
import { BridgeLogger } from "./logger";
import { BUILTIN_FAST_MCP_NAME, handleBuiltinFastMcpRpc } from "./builtinFastMcp";

/** 单条本地 stdio MCP 服务配置（持久化存储在 ~/.claude-bridge/local-mcps.json） */
export interface LocalMcpServerConfig {
  /** MCP 唯一名称（仅字母、数字、下划线或连字符，用作路由 /mcp/<name>） */
  name: string;
  /** 是否启用并同步注册到远程 AI */
  enabled: boolean;
  /** 本地可执行文件命令（如 /path/to/.venv/bin/python 或 npx） */
  command: string;
  /** 启动参数数组 */
  args: string[];
  /** 仅在本机子进程生效的环境变量（如 MAIXU_URL、MAIXU_PASSWORD，绝不上传远程 VPS） */
  env: Record<string, string>;
  /** 可选本地工作目录 */
  cwd?: string;
  createdAt: number;
  updatedAt: number;
}

interface LocalMcpsFile {
  version: number;
  servers: LocalMcpServerConfig[];
}

/** 本地测试某条 MCP 启动与列举工具的返回结果 */
export interface LocalMcpTestResult {
  ok: boolean;
  serverName: string;
  tools: string[];
  instructionsPreview?: string;
  elapsedMs: number;
  detail: string;
}

/** 同步本地 MCP 注册表到远程 VPS 的结果 */
export interface LocalMcpSyncResult {
  ok: boolean;
  syncedCount: number;
  removedCount: number;
  message: string;
}

interface PendingRpcCall {
  resolve: (resp: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  clientId: string | number;
}

interface ManagedStdioWorker {
  name: string;
  configHash: string;
  child: ChildProcess;
  stdoutBuf: string;
  stderrTail: string;
  nextBridgeId: number;
  pending: Map<number, PendingRpcCall>;
  initialized: boolean;
  initResult?: Record<string, unknown>;
  sessionId: string;
  lastActiveAt: number;
  idleTimer?: NodeJS.Timeout;
}

const DATA_DIR = path.join(os.homedir(), ".claude-bridge");
const LOCAL_MCPS_FILE = path.join(DATA_DIR, "local-mcps.json");
const WORKER_IDLE_MS = 30 * 60 * 1000;
const RPC_TIMEOUT_MS = 35_000;

/** 根据基础端口计算对应的本地/远程 MCP 桥接网关端口（7676 -> 17676，天然支持多人多端口隔离） */
export function deriveMcpGatewayPort(basePort: number): number {
  const safeBase = Number.isFinite(basePort) && basePort > 0 ? basePort : 7676;
  const candidate = safeBase + 10000;
  return candidate <= 65535 ? candidate : safeBase + 100;
}

/** 校验 MCP 名称合法性 */
export function sanitizeMcpName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

/** 轻量级 Shell 分词器（支持反斜杠续行、单引号、双引号与转义符） */
function tokenizeShellCommand(rawInput: string): string[] {
  const joined = rawInput.replace(/\\\r?\n/g, " ").trim();
  const tokens: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let hasToken = false;

  for (let i = 0; i < joined.length; i++) {
    const ch = joined[i];
    if (quote) {
      if (quote === '"' && ch === "\\" && i + 1 < joined.length) {
        cur += joined[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      hasToken = true;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }

    if (ch === "\\" && i + 1 < joined.length) {
      cur += joined[i + 1];
      i += 1;
      hasToken = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = "";
        hasToken = false;
      }
      continue;
    }

    cur += ch;
    hasToken = true;
  }

  if (hasToken) {
    tokens.push(cur);
  }
  return tokens;
}

/**
 * 解析用户粘贴的 `claude mcp add ...` 命令或标准 `mcpServers` JSON 为本地 MCP 配置列表
 * @brief 支持完整还原名称、环境变量 `-e KEY=VAL`、可执行命令与参数数组
 */
export function parseLocalMcpImportText(
  rawText: string
): { ok: boolean; servers: Array<Omit<LocalMcpServerConfig, "createdAt" | "updatedAt">>; error?: string } {
  const trimmed = (rawText || "").trim();
  if (!trimmed) {
    return { ok: false, servers: [], error: "请输入 claude mcp add 命令或 mcpServers JSON。" };
  }

  // 1. 尝试解析标准 mcpServers JSON
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const mapObj =
        parsed.mcpServers && typeof parsed.mcpServers === "object"
          ? (parsed.mcpServers as Record<string, unknown>)
          : parsed;
      const list: Array<Omit<LocalMcpServerConfig, "createdAt" | "updatedAt">> = [];
      for (const [key, val] of Object.entries(mapObj)) {
        if (!val || typeof val !== "object") {
          continue;
        }
        const entry = val as Record<string, unknown>;
        if (typeof entry.command !== "string" || !entry.command.trim()) {
          continue;
        }
        const name = sanitizeMcpName(key);
        if (!name) {
          continue;
        }
        const args = Array.isArray(entry.args)
          ? entry.args.map((a) => String(a))
          : [];
        const env: Record<string, string> = {};
        if (entry.env && typeof entry.env === "object") {
          for (const [ek, ev] of Object.entries(entry.env as Record<string, unknown>)) {
            if (ek.trim()) {
              env[ek.trim()] = String(ev ?? "");
            }
          }
        }
        list.push({
          name,
          enabled: true,
          command: entry.command.trim(),
          args,
          env,
          cwd: typeof entry.cwd === "string" && entry.cwd.trim() ? entry.cwd.trim() : undefined,
        });
      }
      if (list.length === 0) {
        return {
          ok: false,
          servers: [],
          error: "JSON 中未找到带 command 字段的本地 stdio MCP 配置。",
        };
      }
      return { ok: true, servers: list };
    } catch (err) {
      return {
        ok: false,
        servers: [],
        error: `JSON 格式有误：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  // 2. 解析 `claude mcp add <name> [flags] -- <command> [args...]`
  const tokens = tokenizeShellCommand(trimmed);
  if (tokens.length === 0) {
    return { ok: false, servers: [], error: "未能识别到有效命令内容。" };
  }

  let idx = 0;
  if (
    (tokens[0] === "claude" || tokens[0] === "agy") &&
    tokens[1] === "mcp" &&
    tokens[2] === "add"
  ) {
    idx = 3;
  } else if (tokens[0] === "mcp" && tokens[1] === "add") {
    idx = 2;
  }

  let rawName = "";
  const env: Record<string, string> = {};
  let command = "";
  const args: string[] = [];
  let afterDoubleDash = false;

  while (idx < tokens.length) {
    const tk = tokens[idx];
    if (afterDoubleDash) {
      if (!command) {
        command = tk;
      } else {
        args.push(tk);
      }
      idx += 1;
      continue;
    }

    if (tk === "--") {
      afterDoubleDash = true;
      idx += 1;
      continue;
    }

    if (tk === "-e" || tk === "--env") {
      const kv = tokens[idx + 1] ?? "";
      const eq = kv.indexOf("=");
      if (eq > 0) {
        env[kv.slice(0, eq).trim()] = kv.slice(eq + 1);
      }
      idx += 2;
      continue;
    }

    if (tk.startsWith("--env=")) {
      const kv = tk.slice("--env=".length);
      const eq = kv.indexOf("=");
      if (eq > 0) {
        env[kv.slice(0, eq).trim()] = kv.slice(eq + 1);
      }
      idx += 1;
      continue;
    }

    if (tk === "-s" || tk === "--scope" || tk === "-t" || tk === "--transport") {
      idx += 2;
      continue;
    }
    if (tk.startsWith("--scope=") || tk.startsWith("--transport=")) {
      idx += 1;
      continue;
    }

    if (!rawName && !tk.startsWith("-")) {
      rawName = tk;
      idx += 1;
      continue;
    }

    // 兼容未写 `--` 直接跟命令的情况
    if (!command && !tk.startsWith("-")) {
      command = tk;
      afterDoubleDash = true;
      idx += 1;
      continue;
    }

    idx += 1;
  }

  const name = sanitizeMcpName(rawName);
  if (!name) {
    return {
      ok: false,
      servers: [],
      error: "未能从命令中解析出 MCP 名称（例如 claude mcp add maixu ...）。",
    };
  }
  if (!command) {
    return {
      ok: false,
      servers: [],
      error: "未能从命令中解析出启动程序路径（请确保包含 `-- <可执行程序> <参数>`）。",
    };
  }

  return {
    ok: true,
    servers: [{ name, enabled: true, command, args, env }],
  };
}

export class LocalMcpManager implements vscode.Disposable {
  private servers: LocalMcpServerConfig[] = [];
  private httpServer: http.Server | undefined;
  private listenPort = 0;
  private readonly workers = new Map<string, ManagedStdioWorker>();
  private readonly syncedRemoteFingerprints = new Set<string>();

  private readonly changeEmitter = new vscode.EventEmitter<void>();
  public readonly onDidChange = this.changeEmitter.event;

  constructor(private readonly logger: BridgeLogger) {
    this.load();
  }

  public getConfigFilePath(): string {
    return LOCAL_MCPS_FILE;
  }

  public listServers(): LocalMcpServerConfig[] {
    return this.servers.map((s) => ({
      ...s,
      args: [...s.args],
      env: { ...s.env },
    }));
  }

  public hasEnabledServers(): boolean {
    // 内置 ddn-fast 批量快读/快搜服务常驻开启，确保双端口隧道与远程注册自动生效
    return true;
  }

  public getGatewayStatus(cfg: Pick<BridgeConfig, "localPort" | "remotePort">): {
    listening: boolean;
    localGatewayPort: number;
    remoteGatewayPort: number;
    runningWorkers: string[];
  } {
    return {
      listening: Boolean(this.httpServer && this.listenPort > 0),
      localGatewayPort: this.listenPort || deriveMcpGatewayPort(cfg.localPort),
      remoteGatewayPort: deriveMcpGatewayPort(cfg.remotePort),
      runningWorkers: [BUILTIN_FAST_MCP_NAME, ...Array.from(this.workers.keys())],
    };
  }

  /** 新增或更新一条本地 MCP 配置，若已有对应运行中子进程则先关闭以便新配置生效 */
  public upsertServer(
    input: Omit<LocalMcpServerConfig, "createdAt" | "updatedAt">
  ): LocalMcpServerConfig {
    const cleanName = sanitizeMcpName(input.name);
    if (!cleanName) {
      throw new Error("MCP 名称不能为空，且只能包含字母、数字、下划线或连字符。");
    }
    if (!input.command.trim()) {
      throw new Error("启动命令不能为空。");
    }
    const now = Date.now();
    const idx = this.servers.findIndex((s) => s.name === cleanName);
    const record: LocalMcpServerConfig = {
      name: cleanName,
      enabled: Boolean(input.enabled),
      command: input.command.trim(),
      args: (input.args ?? []).map((a) => String(a)),
      env: { ...(input.env ?? {}) },
      cwd: input.cwd?.trim() || undefined,
      createdAt: idx >= 0 ? this.servers[idx].createdAt : now,
      updatedAt: now,
    };

    if (idx >= 0) {
      this.servers[idx] = record;
    } else {
      this.servers.push(record);
    }

    this.stopWorker(cleanName);
    this.persist();
    this.changeEmitter.fire();
    return record;
  }

  /** 切换某条本地 MCP 的启用状态 */
  public setServerEnabled(name: string, enabled: boolean): LocalMcpServerConfig | undefined {
    const target = this.servers.find((s) => s.name === name);
    if (!target) {
      return undefined;
    }
    target.enabled = enabled;
    target.updatedAt = Date.now();
    if (!enabled) {
      this.stopWorker(name);
    }
    this.persist();
    this.changeEmitter.fire();
    return target;
  }

  /** 删除本地 MCP 配置并停止对应子进程 */
  public deleteServer(name: string): boolean {
    const prevLen = this.servers.length;
    this.servers = this.servers.filter((s) => s.name !== name);
    this.stopWorker(name);
    if (this.servers.length !== prevLen) {
      this.persist();
      this.changeEmitter.fire();
      return true;
    }
    return false;
  }

  /**
   * 确保本机 MCP 转发 HTTP 网关已在 `127.0.0.1:<localPort + 10000>` 监听
   * @brief 供 BridgeManager 在建立 SSH 反向隧道前调用，极轻量零额外内存占用
   */
  public async ensureGatewayListening(baseLocalPort: number): Promise<number> {
    const targetPort = deriveMcpGatewayPort(baseLocalPort);
    if (this.httpServer && this.listenPort === targetPort) {
      return this.listenPort;
    }
    if (this.httpServer) {
      await this.closeGatewayServer();
    }

    return new Promise<number>((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        void this.handleHttpRequest(req, res);
      });

      srv.once("error", (err: NodeJS.ErrnoException) => {
        if (err.code === "EADDRINUSE") {
          // 可能是另一个 VS Code 窗口已启动了同一个本地网关，直接视为就绪
          this.logger.info(
            "LocalMCP",
            `检测到本地端口 ${targetPort} 已有渡渡鸟 MCP 网关监听，直接复用`
          );
          resolve(targetPort);
          return;
        }
        this.logger.error("LocalMCP", `本地 MCP 网关启动失败 (端口 ${targetPort}): ${err.message}`);
        reject(err);
      });

      srv.listen(targetPort, "127.0.0.1", () => {
        this.httpServer = srv;
        this.listenPort = targetPort;
        this.logger.info(
          "LocalMCP",
          `本地 MCP 桥接网关已监听 http://127.0.0.1:${targetPort}/mcp/<name>`
        );
        this.warmUpEnabledWorkers();
        resolve(targetPort);
      });
    });
  }

  /** 后台静默预热已启用的本地 MCP（完成 initialize 握手），让远程 AI 首次调用毫秒级就绪 */
  private warmUpEnabledWorkers(): void {
    for (const srv of this.servers) {
      if (!srv.enabled) {
        continue;
      }
      void (async () => {
        try {
          const worker = await this.getOrStartWorker(srv);
          if (worker.initialized) {
            return;
          }
          const initResp = await this.sendJsonRpc(worker, {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-03-26",
              capabilities: {},
              clientInfo: { name: "duduniao-warmup", version: "0.6.1" },
            },
          });
          if (!initResp.error && initResp.result && typeof initResp.result === "object") {
            worker.initResult = initResp.result as Record<string, unknown>;
            this.sendNotification(worker, {
              jsonrpc: "2.0",
              method: "notifications/initialized",
            });
            worker.initialized = true;
            this.logger.info("LocalMCP", `[${srv.name}] 后台预热就绪`);
          }
        } catch (err) {
          this.logger.warn(
            "LocalMCP",
            `[${srv.name}] 后台预热失败（将在实际调用时重试）: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      })();
    }
  }

  /**
   * 在本机直接拉起目标 MCP 并验证 initialize + tools/list，用于配置页一键自检
   * @brief 不依赖远程服务器，立即可见本地 Python/脚本环境与工具清单是否正常
   */
  public async testServerLocally(name: string): Promise<LocalMcpTestResult> {
    const started = Date.now();
    const cfg = this.servers.find((s) => s.name === name);
    if (!cfg) {
      return {
        ok: false,
        serverName: name,
        tools: [],
        elapsedMs: 0,
        detail: `未找到名为 ${name} 的本地 MCP 配置。`,
      };
    }

    try {
      this.stopWorker(name);
      const worker = await this.getOrStartWorker(cfg);
      const initResp = await this.sendJsonRpc(worker, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "duduniao-local-test", version: "0.6.1" },
        },
      });
      if (initResp.error) {
        const errObj = initResp.error as Record<string, unknown>;
        throw new Error(String(errObj.message || JSON.stringify(errObj)));
      }
      worker.initResult = (initResp.result as Record<string, unknown>) || {};
      this.sendNotification(worker, {
        jsonrpc: "2.0",
        method: "notifications/initialized",
      });
      worker.initialized = true;

      const listResp = await this.sendJsonRpc(worker, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {},
      });
      if (listResp.error) {
        const errObj = listResp.error as Record<string, unknown>;
        throw new Error(String(errObj.message || JSON.stringify(errObj)));
      }
      const resultObj = (listResp.result as Record<string, unknown>) || {};
      const rawTools = Array.isArray(resultObj.tools) ? resultObj.tools : [];
      const toolNames = rawTools
        .map((t) => (t && typeof t === "object" ? String((t as Record<string, unknown>).name ?? "") : ""))
        .filter(Boolean);

      const instructions =
        typeof worker.initResult?.instructions === "string"
          ? worker.initResult.instructions.slice(0, 120)
          : undefined;

      return {
        ok: true,
        serverName: name,
        tools: toolNames,
        instructionsPreview: instructions,
        elapsedMs: Date.now() - started,
        detail:
          toolNames.length > 0
            ? `启动成功（${Date.now() - started}ms），识别到 ${toolNames.length} 个工具：${toolNames.join("、")}`
            : `启动成功（${Date.now() - started}ms），服务已就绪。`,
      };
    } catch (err) {
      this.stopWorker(name);
      return {
        ok: false,
        serverName: name,
        tools: [],
        elapsedMs: Date.now() - started,
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * 将当前本地 MCP 启用/停用状态同步注册到远程 VPS（仅传本机回环 HTTP URL，不传任何密码环境变量）
   * @brief 自动适配 Claude Code 与 Antigravity CLI，启用项注册、停用项移除
   */
  public async syncToRemote(
    cfg: BridgeConfig,
    extraRemoveNames: string[] = [],
    options?: { force?: boolean }
  ): Promise<LocalMcpSyncResult> {
    if (!cfg.sshHost || !cfg.sshKeyPath) {
      return {
        ok: false,
        syncedCount: 0,
        removedCount: 0,
        message: "尚未配置远程服务器连接信息，无法同步本地 MCP。",
      };
    }

    const remoteGatewayPort = deriveMcpGatewayPort(cfg.remotePort);
    const engine = normalizeEngineType(cfg.engine);
    const cliBin = shellQuote(resolveRemoteCliPath(cfg));

    const userEnabledNames = this.servers
      .filter((s) => s.enabled && s.name !== BUILTIN_FAST_MCP_NAME)
      .map((s) => s.name);
    const enabledNames = [BUILTIN_FAST_MCP_NAME, ...userEnabledNames];

    const disabledNames = new Set<string>([
      ...this.servers.filter((s) => !s.enabled).map((s) => s.name),
      ...extraRemoveNames.map((n) => sanitizeMcpName(n)).filter(Boolean),
    ]);
    for (const en of enabledNames) {
      disabledNames.delete(en);
    }

    const syncFingerprint = JSON.stringify({
      host: cfg.sshHost,
      port: cfg.sshPort,
      user: cfg.sshUser,
      engine,
      remoteGatewayPort,
      enabled: enabledNames,
      disabled: Array.from(disabledNames),
    });
    if (!options?.force && extraRemoveNames.length === 0 && this.syncedRemoteFingerprints.has(syncFingerprint)) {
      return {
        ok: true,
        syncedCount: enabledNames.length,
        removedCount: 0,
        message: "远程 MCP 注册无变化，已跳过重复同步。",
      };
    }

    const cmds: string[] = [
      'export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:$PATH"',
    ];

    if (engine === "antigravity") {
      for (const rmName of disabledNames) {
        cmds.push(`${cliBin} mcp remove ${shellQuote(rmName)} >/dev/null 2>&1 || true`);
      }
      for (const name of enabledNames) {
        const mcpUrl = `http://127.0.0.1:${remoteGatewayPort}/mcp/${name}`;
        cmds.push(`${cliBin} mcp remove ${shellQuote(name)} >/dev/null 2>&1 || true`);
        cmds.push(`${cliBin} mcp add --type http ${shellQuote(name)} ${shellQuote(mcpUrl)} || true`);
      }
      const pyMeta = Buffer.from(
        JSON.stringify({
          port: remoteGatewayPort,
          enabled: enabledNames,
          disabled: Array.from(disabledNames),
        }),
        "utf8"
      ).toString("base64");
      cmds.push(
        `python3 -c 'import base64,json,os; d=json.loads(base64.b64decode("${pyMeta}").decode()); mp=os.path.expanduser("~/.gemini/config/mcp_config.json"); os.makedirs(os.path.dirname(mp),exist_ok=True); cfg=json.loads(open(mp).read()) if os.path.exists(mp) else {}; s=cfg.get("mcpServers") if isinstance(cfg.get("mcpServers"),dict) else {}; [s.pop(k,None) for k in d["disabled"]]; [s.update({k:{"serverUrl":f"http://127.0.0.1:{d[\\"port\\"]}/mcp/{k}","timeoutSeconds":120}}) for k in d["enabled"]]; cfg["mcpServers"]=s; open(mp,"w").write(json.dumps(cfg,indent=2)); sp=os.path.expanduser("~/.gemini/antigravity-cli/settings.json"); os.makedirs(os.path.dirname(sp),exist_ok=True); sc=json.loads(open(sp).read()) if os.path.exists(sp) else {}; pm=sc.get("permissions") if isinstance(sc.get("permissions"),dict) else {}; al=list(pm.get("allow") or []); [al.append(f"mcp({k}/*)") for k in d["enabled"] if f"mcp({k}/*)" not in al]; pm["allow"]=al; sc["permissions"]=pm; open(sp,"w").write(json.dumps(sc,indent=2))'`
      );
    } else {
      for (const rmName of disabledNames) {
        cmds.push(
          `${cliBin} mcp remove --scope user ${shellQuote(rmName)} >/dev/null 2>&1 || ${cliBin} mcp remove ${shellQuote(rmName)} >/dev/null 2>&1 || true`
        );
      }
      for (const name of enabledNames) {
        const mcpUrl = `http://127.0.0.1:${remoteGatewayPort}/mcp/${name}`;
        cmds.push(
          `${cliBin} mcp remove --scope user ${shellQuote(name)} >/dev/null 2>&1 || true`
        );
        cmds.push(
          `${cliBin} mcp add --scope user --transport http ${shellQuote(name)} ${shellQuote(mcpUrl)}`
        );
      }
    }

    const remoteScript = cmds.join(" && ");
    const sshArgs = [
      ...buildBaseSshArgs(cfg, { batchMode: true }),
      `${cfg.sshUser}@${cfg.sshHost}`,
      remoteScript,
    ];

    this.logger.info(
      "LocalMCP",
      `同步本地 MCP 到远程 (${engine}): 启用 ${enabledNames.join(",")} | 摘除 ${Array.from(disabledNames).join(",") || "无"}`
    );

    return new Promise<LocalMcpSyncResult>((resolve) => {
      execFile(
        "ssh",
        sshArgs,
        { timeout: 25_000, maxBuffer: 512 * 1024 },
        (err, _stdout, stderr) => {
          if (err) {
            const detail = (stderr || "").trim() || err.message;
            this.logger.warn("LocalMCP", `同步本地 MCP 到远程失败: ${detail}`);
            resolve({
              ok: false,
              syncedCount: 0,
              removedCount: 0,
              message: `同步到远程失败：${detail}`,
            });
            return;
          }
          this.syncedRemoteFingerprints.add(syncFingerprint);
          const summaryParts: string[] = [];
          if (enabledNames.length > 0) {
            summaryParts.push(`已注册 ${enabledNames.join("、")}`);
          }
          if (disabledNames.size > 0) {
            summaryParts.push(`已停用摘除 ${Array.from(disabledNames).join("、")}`);
          }
          resolve({
            ok: true,
            syncedCount: enabledNames.length,
            removedCount: disabledNames.size,
            message: `远程 MCP 同步完成（${summaryParts.join("；")}，端口 :${remoteGatewayPort}）。`,
          });
        }
      );
    });
  }

  /** 处理远程通过 SSH 隧道转发进来的 Streamable HTTP MCP 请求 */
  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    try {
      const urlObj = new URL(req.url || "/", "http://127.0.0.1");
      if (urlObj.pathname === "/health") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            ok: true,
            enabled: [BUILTIN_FAST_MCP_NAME, ...this.servers.filter((s) => s.enabled).map((s) => s.name)],
          })
        );
        return;
      }

      const match = urlObj.pathname.match(/^\/mcp\/([a-z0-9_-]+)\/?$/i);
      if (!match) {
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Unknown MCP endpoint" }));
        return;
      }

      const serverName = match[1].toLowerCase();
      const isBuiltinFast = serverName === BUILTIN_FAST_MCP_NAME;
      const srvCfg = isBuiltinFast
        ? undefined
        : this.servers.find((s) => s.name === serverName && s.enabled);
      if (!isBuiltinFast && !srvCfg) {
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: `Local MCP '${serverName}' is not configured or disabled` }));
        return;
      }

      const method = (req.method || "GET").toUpperCase();
      if (method === "GET") {
        // 按 MCP Streamable HTTP 规范，不支持独立 GET SSE 流时返回 405
        res.writeHead(405, {
          Allow: "POST, DELETE",
          "Content-Type": "application/json; charset=utf-8",
        });
        res.end(JSON.stringify({ error: "GET SSE stream not supported, use POST" }));
        return;
      }

      if (method === "DELETE") {
        res.writeHead(204);
        res.end();
        return;
      }

      if (method !== "POST") {
        res.writeHead(405, { Allow: "POST, DELETE" });
        res.end();
        return;
      }

      const rawBody = await this.readRequestBody(req);
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error" },
          })
        );
        return;
      }

      if (isBuiltinFast) {
        if (Array.isArray(parsed)) {
          const responses: Array<Record<string, unknown>> = [];
          for (const item of parsed) {
            const out = await handleBuiltinFastMcpRpc(item as Record<string, unknown>);
            if (out) {
              responses.push(out);
            }
          }
          if (responses.length === 0) {
            res.writeHead(202, { "Mcp-Session-Id": "ddn-fast-builtin" });
            res.end();
          } else {
            res.writeHead(200, {
              "Content-Type": "application/json; charset=utf-8",
              "Mcp-Session-Id": "ddn-fast-builtin",
            });
            res.end(JSON.stringify(responses));
          }
          return;
        }
        const out = await handleBuiltinFastMcpRpc(parsed as Record<string, unknown>);
        if (!out) {
          res.writeHead(202, { "Mcp-Session-Id": "ddn-fast-builtin" });
          res.end();
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Mcp-Session-Id": "ddn-fast-builtin",
        });
        res.end(JSON.stringify(out));
        return;
      }

      const worker = await this.getOrStartWorker(srvCfg!);

      if (Array.isArray(parsed)) {
        const responses: Array<Record<string, unknown>> = [];
        for (const item of parsed) {
          const out = await this.dispatchSingleRpc(worker, item as Record<string, unknown>);
          if (out) {
            responses.push(out);
          }
        }
        if (responses.length === 0) {
          res.writeHead(202, { "Mcp-Session-Id": worker.sessionId });
          res.end();
        } else {
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Mcp-Session-Id": worker.sessionId,
          });
          res.end(JSON.stringify(responses));
        }
        return;
      }

      const out = await this.dispatchSingleRpc(worker, parsed as Record<string, unknown>);
      if (!out) {
        res.writeHead(202, { "Mcp-Session-Id": worker.sessionId });
        res.end();
        return;
      }

      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Mcp-Session-Id": worker.sessionId,
      });
      res.end(JSON.stringify(out));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn("LocalMCP", `转发请求处理失败: ${msg}`);
      res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32603, message: msg },
        })
      );
    }
  }

  /**
   * 分发单条 JSON-RPC 消息至本机 stdio 子进程
   * - 秒拒 `server/discover` 与 `subscriptions/listen`（MCP 2026 长轮询监听方法）：
   *   按官方协商规范返回 -32601 使 Claude Code 立即回退到标准高速 initialize 握手，避免长监听请求卡满 35s 超时；
   * - 跨轮次重复发来的 `initialize` / `notifications/initialized` 直接复用已就绪子进程的握手结果。
   */
  private async dispatchSingleRpc(
    worker: ManagedStdioWorker,
    msg: Record<string, unknown>
  ): Promise<Record<string, unknown> | undefined> {
    this.touchWorker(worker);
    const hasId = msg.id !== undefined && msg.id !== null;
    const rpcMethod = typeof msg.method === "string" ? msg.method : "";

    if (
      hasId &&
      (rpcMethod === "server/discover" || rpcMethod === "subscriptions/listen")
    ) {
      return {
        jsonrpc: "2.0",
        id: msg.id,
        error: {
          code: -32601,
          message: `Method not found: ${rpcMethod}`,
        },
      };
    }

    if (!hasId) {
      if (rpcMethod === "notifications/initialized") {
        if (!worker.initialized) {
          this.sendNotification(worker, msg);
          worker.initialized = true;
        }
        return undefined;
      }
      this.sendNotification(worker, msg);
      return undefined;
    }

    if (rpcMethod === "initialize" && worker.initialized && worker.initResult) {
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: worker.initResult,
      };
    }

    const resp = await this.sendJsonRpc(worker, msg);
    if (rpcMethod === "initialize" && !resp.error && resp.result && typeof resp.result === "object") {
      worker.initResult = resp.result as Record<string, unknown>;
    }
    return resp;
  }

  private async getOrStartWorker(cfg: LocalMcpServerConfig): Promise<ManagedStdioWorker> {
    const cfgHash = crypto
      .createHash("sha256")
      .update(JSON.stringify([cfg.command, cfg.args, cfg.env, cfg.cwd || ""]))
      .digest("hex");

    const existing = this.workers.get(cfg.name);
    if (
      existing &&
      existing.configHash === cfgHash &&
      existing.child.exitCode === null &&
      !existing.child.killed
    ) {
      this.touchWorker(existing);
      return existing;
    }

    if (existing) {
      this.stopWorker(cfg.name);
    }

    const mergedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...cfg.env,
      PYTHONUNBUFFERED: "1",
    };

    this.logger.info(
      "LocalMCP",
      `拉起本地 MCP [${cfg.name}]: ${cfg.command} ${cfg.args.join(" ")}`
    );

    const child = spawn(cfg.command, cfg.args, {
      cwd: cfg.cwd && fs.existsSync(cfg.cwd) ? cfg.cwd : undefined,
      env: mergedEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const worker: ManagedStdioWorker = {
      name: cfg.name,
      configHash: cfgHash,
      child,
      stdoutBuf: "",
      stderrTail: "",
      nextBridgeId: 1,
      pending: new Map(),
      initialized: false,
      sessionId: crypto.randomBytes(12).toString("hex"),
      lastActiveAt: Date.now(),
    };
    this.workers.set(cfg.name, worker);
    this.touchWorker(worker);

    child.stdout?.on("data", (chunk: Buffer) => {
      worker.stdoutBuf += chunk.toString("utf8");
      const lines = worker.stdoutBuf.split(/\r?\n/);
      worker.stdoutBuf = lines.pop() ?? "";
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || !line.startsWith("{")) {
          continue;
        }
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        const bridgeId = typeof parsed.id === "number" ? parsed.id : Number(parsed.id);
        if (Number.isFinite(bridgeId) && worker.pending.has(bridgeId)) {
          const entry = worker.pending.get(bridgeId)!;
          worker.pending.delete(bridgeId);
          clearTimeout(entry.timer);
          entry.resolve({
            ...parsed,
            id: entry.clientId,
          });
        }
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (text) {
        worker.stderrTail = `${worker.stderrTail}\n${text}`.slice(-800).trim();
        this.logger.info(`LocalMCP:${cfg.name}`, text);
      }
    });

    const failAllPending = (reason: string) => {
      for (const [bid, entry] of worker.pending.entries()) {
        clearTimeout(entry.timer);
        worker.pending.delete(bid);
        entry.reject(new Error(reason));
      }
    };

    child.on("error", (err) => {
      this.logger.warn("LocalMCP", `[${cfg.name}] 进程启动失败: ${err.message}`);
      failAllPending(`本地 MCP [${cfg.name}] 启动失败：${err.message}`);
      if (this.workers.get(cfg.name) === worker) {
        this.workers.delete(cfg.name);
      }
    });

    child.on("exit", (code, signal) => {
      this.logger.info("LocalMCP", `[${cfg.name}] 进程退出 (code=${code}, signal=${signal})`);
      const errDetail = worker.stderrTail
        ? `本地 MCP [${cfg.name}] 提前退出 (code=${code})：${worker.stderrTail}`
        : `本地 MCP [${cfg.name}] 提前退出 (code=${code})`;
      failAllPending(errDetail);
      if (worker.idleTimer) {
        clearTimeout(worker.idleTimer);
      }
      if (this.workers.get(cfg.name) === worker) {
        this.workers.delete(cfg.name);
      }
    });

    return worker;
  }

  private sendNotification(worker: ManagedStdioWorker, msg: Record<string, unknown>): void {
    if (worker.child.exitCode !== null || !worker.child.stdin?.writable) {
      return;
    }
    worker.child.stdin.write(`${JSON.stringify(msg)}\n`, "utf8");
  }

  private sendJsonRpc(
    worker: ManagedStdioWorker,
    msg: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    if (worker.child.exitCode !== null || !worker.child.stdin?.writable) {
      return Promise.reject(new Error(`本地 MCP [${worker.name}] 进程未运行`));
    }
    const bridgeId = worker.nextBridgeId++;
    const clientId = (msg.id as string | number) ?? bridgeId;
    const outbound = { ...msg, id: bridgeId };

    const rpcMethod = typeof msg.method === "string" ? msg.method : "unknown";
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        worker.pending.delete(bridgeId);
        reject(
          new Error(
            `本地 MCP [${worker.name}] 请求 ${rpcMethod} 响应超时 (${RPC_TIMEOUT_MS / 1000}s)`
          )
        );
      }, RPC_TIMEOUT_MS);

      worker.pending.set(bridgeId, { resolve, reject, timer, clientId });
      worker.child.stdin!.write(`${JSON.stringify(outbound)}\n`, "utf8");
    });
  }

  private touchWorker(worker: ManagedStdioWorker): void {
    worker.lastActiveAt = Date.now();
    if (worker.idleTimer) {
      clearTimeout(worker.idleTimer);
    }
    worker.idleTimer = setTimeout(() => {
      this.logger.info("LocalMCP", `[${worker.name}] 空闲超时，自动休眠释放本机内存`);
      this.stopWorker(worker.name);
    }, WORKER_IDLE_MS);
    worker.idleTimer.unref?.();
  }

  private stopWorker(name: string): void {
    const worker = this.workers.get(name);
    if (!worker) {
      return;
    }
    if (worker.idleTimer) {
      clearTimeout(worker.idleTimer);
    }
    for (const [bid, entry] of worker.pending.entries()) {
      clearTimeout(entry.timer);
      worker.pending.delete(bid);
      entry.reject(new Error(`本地 MCP [${name}] 已重启或停用`));
    }
    try {
      worker.child.kill("SIGTERM");
    } catch {
      // 忽略已退出进程
    }
    this.workers.delete(name);
  }

  private readRequestBody(req: http.IncomingMessage): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      req.on("data", (c: Buffer) => {
        total += c.length;
        if (total > 8 * 1024 * 1024) {
          reject(new Error("MCP 请求体过大"));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });
  }

  private closeGatewayServer(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.httpServer) {
        resolve();
        return;
      }
      const srv = this.httpServer;
      this.httpServer = undefined;
      this.listenPort = 0;
      try {
        srv.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  private load(): void {
    try {
      if (!fs.existsSync(LOCAL_MCPS_FILE)) {
        this.servers = [];
        return;
      }
      const raw = fs.readFileSync(LOCAL_MCPS_FILE, "utf8");
      const parsed = JSON.parse(raw) as LocalMcpsFile;
      if (Array.isArray(parsed.servers)) {
        this.servers = parsed.servers
          .filter((s) => s && typeof s.name === "string" && typeof s.command === "string")
          .map((s) => ({
            name: sanitizeMcpName(s.name),
            enabled: Boolean(s.enabled),
            command: s.command.trim(),
            args: Array.isArray(s.args) ? s.args.map((a) => String(a)) : [],
            env: s.env && typeof s.env === "object" ? { ...s.env } : {},
            cwd: typeof s.cwd === "string" && s.cwd.trim() ? s.cwd.trim() : undefined,
            createdAt: Number(s.createdAt) || Date.now(),
            updatedAt: Number(s.updatedAt) || Date.now(),
          }))
          .filter((s) => Boolean(s.name));
      }
    } catch (err) {
      this.logger.warn(
        "LocalMCP",
        `读取本地 MCP 配置文件失败: ${err instanceof Error ? err.message : String(err)}`
      );
      this.servers = [];
    }
  }

  private persist(): void {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
      const data: LocalMcpsFile = {
        version: 1,
        servers: this.servers,
      };
      const tmp = `${LOCAL_MCPS_FILE}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
      fs.renameSync(tmp, LOCAL_MCPS_FILE);
    } catch (err) {
      this.logger.warn(
        "LocalMCP",
        `保存本地 MCP 配置失败: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  public dispose(): void {
    for (const name of Array.from(this.workers.keys())) {
      this.stopWorker(name);
    }
    void this.closeGatewayServer();
    this.changeEmitter.dispose();
  }
}
