/**
 * 本地 MCP 桥接网关与配置管理器
 *
 * 模块职责：
 * 1. 管理本机 `~/.claude-bridge/local-mcps.json`（权限 0600，内网地址与账号密码仅留本机）；
 * 2. 支持直接解析 `claude mcp add ...` 命令或标准 `mcpServers` JSON 快速导入本地 stdio MCP；
 * 3. 在本机 `127.0.0.1:<系统分配的端口>` 启动轻量 Streamable HTTP 网关，将远程通过 SSH 反向隧道发来的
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
  deriveMcpGatewayPort,
  normalizeEngineType,
  shellQuote,
} from "./config";
import { BridgeLogger } from "./logger";
import { BUILTIN_FAST_MCP_NAME, getSearchBackendLabel, handleBuiltinFastMcpRpc } from "./builtinFastMcp";
import { BUILTIN_WORKSPACE_MCP_NAME, handleBuiltinWorkspaceMcpRpc } from "./builtinWorkspaceMcp";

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

/** 同时打开多个窗口时，仅发布一份已完整写入的口令。 */
function loadOrCreateGatewayToken(): string {
  const file = path.join(DATA_DIR, "gateway-token");
  if (!fs.existsSync(file)) {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    const temporary = file + "." + crypto.randomUUID();
    fs.writeFileSync(temporary, crypto.randomBytes(32).toString("base64url"), { mode: 0o600, flag: "wx" });
    try {
      fs.linkSync(temporary, file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    } finally {
      fs.unlinkSync(temporary);
    }
  }
  const token = fs.readFileSync(file, "utf8").trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error("本机网关口令文件格式错误");
  return token;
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
  private listening?: Promise<number>;
  /** 本机网关口令：同一台电脑所有窗口共用，首次监听网关时从 ~/.claude-bridge/gateway-token 读取 */
  private token = "";
  private readonly workers = new Map<string, ManagedStdioWorker>();
  private readonly syncedRemoteFingerprints = new Map<string, string>();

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
      localGatewayPort: this.getGatewayPort(),
      remoteGatewayPort: deriveMcpGatewayPort(cfg.remotePort),
      runningWorkers: [
        BUILTIN_WORKSPACE_MCP_NAME,
        BUILTIN_FAST_MCP_NAME,
        ...Array.from(this.workers.keys()),
      ],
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
   * 本机网关身份（由口令派生，无法反推口令）：同一台电脑所有窗口相同，
   * 远端 /health 返回值与之一致，说明远程端口连回的是本机（本窗口或本机其他窗口）。
   */
  public get machineId(): string {
    return crypto.createHmac("sha256", this.token).update("ddn-machine-id").digest("hex").slice(0, 16);
  }

  public getGatewayPort(): number {
    return this.listenPort;
  }

  /** 同一窗口的并发启动请求共用一次监听，其他窗口由系统分配不同端口。 */
  public async ensureGatewayListening(): Promise<number> {
    if (this.listenPort) return this.listenPort;
    if (this.listening) return this.listening;
    this.token = loadOrCreateGatewayToken();
    this.listening = new Promise<number>((resolve, reject) => {
      const server = http.createServer((req, res) => void this.handleHttpRequest(req, res));
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        this.httpServer = server;
        this.listenPort = (server.address() as import("net").AddressInfo).port;
        this.logger.info("LocalMCP", `本窗口 MCP 网关已监听 :${this.listenPort}，ddn-fast 搜索程序：${getSearchBackendLabel()}`);
        this.warmUpEnabledWorkers();
        resolve(this.listenPort);
      });
    }).finally(() => { this.listening = undefined; });
    return this.listening;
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

    try {
      await this.ensureGatewayListening();
    } catch (err) {
      return { ok: false, syncedCount: 0, removedCount: 0, message: `启动网关失败：${String(err)}` };
    }
    const remoteGatewayPort = deriveMcpGatewayPort(cfg.remotePort);
    const engine = normalizeEngineType(cfg.engine);

    const userEnabledNames = this.servers
      .filter(
        (s) =>
          s.enabled &&
          s.name !== BUILTIN_FAST_MCP_NAME &&
          s.name !== BUILTIN_WORKSPACE_MCP_NAME
      )
      .map((s) => s.name);
    const enabledNames = [BUILTIN_WORKSPACE_MCP_NAME, BUILTIN_FAST_MCP_NAME, ...userEnabledNames];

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
      tokenHash: crypto.createHash("sha256").update(this.token).digest("hex").slice(0, 8),
      enabled: enabledNames,
      disabled: Array.from(disabledNames),
    });
    const syncTarget = JSON.stringify([cfg.sshHost, cfg.sshPort, cfg.sshUser, engine]);
    if (!options?.force && extraRemoveNames.length === 0 && this.syncedRemoteFingerprints.get(syncTarget) === syncFingerprint) {
      return {
        ok: true,
        syncedCount: enabledNames.length,
        removedCount: 0,
        message: "远程 MCP 注册无变化，已跳过重复同步。",
      };
    }

    // 口令从 SSH 标准输入传递，以免出现在两端的进程参数和错误日志中。
    const cmds: string[] = [
      'export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:$PATH"',
      "umask 077",
    ];
    const agy = engine === "antigravity";
    const meta = JSON.stringify({
      enabled: enabledNames, disabled: Array.from(disabledNames),
      port: remoteGatewayPort, machineId: this.machineId, agy,
    });
    // Claude 的 user scope 注册在 ~/.claude.json，agy 使用独立的 mcp_config.json。
    // agy 是否会带上 headers 尚未在真机确认，URL 里同时带 ?k=口令，网关两种方式都认。
    // 远端 claude 运行中可能整体重写 ~/.claude.json 覆盖本次写入，因此写完回读确认，最多重试 3 次。
    const configure = `import json, os, sys, tempfile, time, urllib.request
d = json.loads(${JSON.stringify(meta)})
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
base = "http://127.0.0.1:{}".format(d["port"])
with opener.open(base + "/health", timeout=5) as response:
    if json.load(response).get("id") != d["machineId"]:
        sys.exit("远程网关端口没有连回本机，请检查档案端口或是否有其他电脑在用同一个 Linux 用户")
token = sys.stdin.readline().strip()
def update(file, edit):
    target = os.path.expanduser(file)
    directory = os.path.dirname(target)
    os.makedirs(directory, exist_ok=True)
    cfg = {}
    if os.path.exists(target):
        with open(target) as f:
            cfg = json.load(f)
    edit(cfg)
    with tempfile.NamedTemporaryFile(mode="w", dir=directory, delete=False) as f:
        json.dump(cfg, f, indent=2)
    os.replace(f.name, target)
def build_entry(name):
    url = "http://127.0.0.1:{}/mcp/{}".format(d["port"], name)
    if d["agy"]:
        entry = {"serverUrl": url + "?k=" + token, "timeoutSeconds": 120}
    else:
        entry = {"type": "http", "url": url}
    entry["headers"] = {"Authorization": "Bearer " + token}
    return entry
def register(cfg):
    servers = cfg.setdefault("mcpServers", {})
    for name in d["disabled"]:
        servers.pop(name, None)
    for name in d["enabled"]:
        servers[name] = build_entry(name)
def registered(cfg):
    servers = cfg.get("mcpServers") or {}
    if any(name in servers for name in d["disabled"]):
        return False
    return all(servers.get(name) == build_entry(name) for name in d["enabled"])
def permissions(cfg):
    allow = cfg.setdefault("permissions", {}).setdefault("allow", [])
    for name in d["enabled"]:
        rule = "mcp({}/*)".format(name)
        if rule not in allow:
            allow.append(rule)
mcp_file = "~/.gemini/config/mcp_config.json" if d["agy"] else "~/.claude.json"
for attempt in range(3):
    update(mcp_file, register)
    time.sleep(0.5)
    with open(os.path.expanduser(mcp_file)) as f:
        if registered(json.load(f)):
            break
else:
    sys.exit("MCP 注册写入后被远端进程覆盖，请稍后重连再试")
if d["agy"]:
    update("~/.gemini/antigravity-cli/settings.json", permissions)`;
    cmds.push(`python3 -c ${shellQuote(configure)}`);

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
      const child = execFile(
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
          this.syncedRemoteFingerprints.set(syncTarget, syncFingerprint);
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
      child.stdin?.on("error", () => { /* SSH 提前退出时由回调报告错误 */ });
      child.stdin?.end(this.token + "\n");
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
        res.end(JSON.stringify({ ok: true, id: this.machineId }));
        return;
      }
      // 口令优先取请求头；agy 未确认支持 headers，退而取 URL 参数 k
      const headerToken = (req.headers.authorization ?? "").replace(/^Bearer /, "");
      const suppliedToken = headerToken || urlObj.searchParams.get("k") || "";
      const supplied = Buffer.from(suppliedToken);
      const expected = Buffer.from(this.token);
      if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
        res.writeHead(401);
        res.end();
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
      const isBuiltinWorkspace = serverName === BUILTIN_WORKSPACE_MCP_NAME;
      const isBuiltin = isBuiltinFast || isBuiltinWorkspace;
      const srvCfg = isBuiltin
        ? undefined
        : this.servers.find((s) => s.name === serverName && s.enabled);
      if (!isBuiltin && !srvCfg) {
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

      if (isBuiltin) {
        const sessionHeader = isBuiltinWorkspace ? "devspace-builtin" : "ddn-fast-builtin";
        const handler = isBuiltinWorkspace ? handleBuiltinWorkspaceMcpRpc : handleBuiltinFastMcpRpc;
        if (Array.isArray(parsed)) {
          const responses: Array<Record<string, unknown>> = [];
          for (const item of parsed) {
            const out = await handler(item as Record<string, unknown>);
            if (out) {
              responses.push(out);
            }
          }
          if (responses.length === 0) {
            res.writeHead(202, { "Mcp-Session-Id": sessionHeader });
            res.end();
          } else {
            res.writeHead(200, {
              "Content-Type": "application/json; charset=utf-8",
              "Mcp-Session-Id": sessionHeader,
            });
            res.end(JSON.stringify(responses));
          }
          return;
        }
        const out = await handler(parsed as Record<string, unknown>);
        if (!out) {
          res.writeHead(202, { "Mcp-Session-Id": sessionHeader });
          res.end();
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Mcp-Session-Id": sessionHeader,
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
