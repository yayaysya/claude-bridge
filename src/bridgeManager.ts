import * as crypto from "crypto";
import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { ChildProcess, execFile, spawn } from "child_process";
import * as vscode from "vscode";
import {
  BridgeConfig,
  buildBaseSshArgs,
  getBridgeConfig,
  hasRuntimeDirectFallback,
  ResolvedSshProxy,
  resolveDevspaceBinary,
  resolveSshProxy,
  setRuntimeDirectFallback,
} from "./config";
import { BridgeLogger } from "./logger";
import { LocalMcpManager } from "./localMcpManager";

export type ConnectionStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "error";

/** 连接桥实时状态快照 */
export interface BridgeState {
  status: ConnectionStatus;
  devspaceReady: boolean;
  tunnelReady: boolean;
  detail: string;
  lastConnectedAt?: number;
  managedDevspace: boolean;
  managedTunnel: boolean;
  activeProxy?: string;
}

interface BridgeProbeResult {
  sshOk: boolean;
  /** 远端 curl 的退出码；7 表示未能连接，28 表示请求超时。 */
  curlCode?: number;
  mcpOk: boolean;
  gatewayOk: boolean;
  /** 远端网关 /health 返回的设备身份 ID（用于识别端口是否被另一台在线电脑占用） */
  remoteGatewayId?: string;
  httpCode: string;
  elapsedMs: number;
  errorText: string;
}

interface EnsureTunnelResult {
  ok: boolean;
  reason: string;
  /** 明确检测到远端端口被另一台在线设备占用，无需继续自动重试 */
  portOccupiedByOther?: boolean;
  /** 失败原因与代理无关（如远端端口被占用），不要触发代理切直连重试 */
  skipDirectFallback?: boolean;
}

/**
 * 本地 DevSpace MCP + SSH 反向隧道连接管家
 * 负责一键启动、动态代理检测、防误杀健康检查、断线原因诊断日志与自动重连。
 */
export class BridgeManager implements vscode.Disposable {
  /** 自动重连最大连续次数，避免异常持续时通宵刷屏 */
  private static readonly MAX_AUTO_RECONNECT_ATTEMPTS = 12;

  private devspaceProc: ChildProcess | undefined;
  private tunnelProc: ChildProcess | undefined;
  /** 当前托管 SSH 隧道实际连接的目标标识（user@host:port/remotePort），用于识别档案切换后的幽灵隧道 */
  private tunnelTargetKey: string | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private healthTimer: NodeJS.Timeout | undefined;
  private reconnectAttempts = 0;
  private consecutiveHealthFailures = 0;
  private manualDisconnected = false;
  /** 连接代次号：每次主动断开或发起新一轮连接时自增，确保过期的异步连接流程不会覆盖新状态 */
  private connectionEpoch = 0;
  private connectingPromise: Promise<boolean> | undefined;
  private pendingForceReconnect = false;
  private lastTunnelStderr = "";
  private lastGatewayOkAt = 0;

  /** 同一窗口的一轮连接及其后续心跳共用编号，便于从多窗口日志还原时间线。 */
  private trace(message: string, epoch = this.connectionEpoch): void {
    this.logger.info("连接诊断", `轮次=${epoch} ${message}`);
  }

  /** 断线当刻只测本地端口，不等待检测结果再启动重连。 */
  private async traceLocalPorts(epoch: number): Promise<void> {
    const proxy = this.activeProxy;
    const port = this.localMcps.getGatewayPort();
    const [localOk, proxyOk] = await Promise.all([
      port > 0 && this.isTcpListening("127.0.0.1", port),
      proxy && this.isTcpListening(proxy.host, proxy.port),
    ]);
    const proxyState = proxy ? (proxyOk ? "可连接" : "不可连接") : "直连";
    this.trace(`断线快照 本机网关=${port}/${localOk ? "可连接" : "不可连接"} 代理端口=${proxyState}`, epoch);
  }
  private activeProxy: ResolvedSshProxy | undefined;
  /** 连接或重连前向云端核对最新绑定服务器的钩子 */
  private beforeConnectSync?: (
    forceReconnect: boolean
  ) => Promise<{ status: "ok" | "revoked"; reason?: string }>;

  private state: BridgeState = {
    status: "disconnected",
    devspaceReady: false,
    tunnelReady: false,
    detail: "尚未连接",
    managedDevspace: false,
    managedTunnel: false,
  };

  private readonly stateEmitter = new vscode.EventEmitter<BridgeState>();
  public readonly onDidChangeState = this.stateEmitter.event;

  constructor(
    private readonly logger: BridgeLogger,
    private readonly localMcps: LocalMcpManager
  ) {}

  public getState(): BridgeState {
    return { ...this.state };
  }

  /** 注册连接前云端同步回调（用于在重连时自动感知后台切换的新服务器） */
  public setBeforeConnectSync(
    fn: (forceReconnect: boolean) => Promise<{ status: "ok" | "revoked"; reason?: string }>
  ): void {
    this.beforeConnectSync = fn;
  }

  /** 仅确保本地 DevSpace MCP 已就绪（不改动或重启当前 SSH 反向隧道） */
  public async ensureLocalDevspace(cfg?: BridgeConfig): Promise<boolean> {
    return this.ensureDevspace(cfg ?? getBridgeConfig());
  }

  /** 启动或重连本地 DevSpace 与 SSH 反向隧道 */
  public async connect(forceReconnect = false): Promise<boolean> {
    if (this.connectingPromise) {
      // 用户刚点过断开又立刻重连，或要求强制重连时，待当前旧任务收尾后立即补连
      if (forceReconnect || this.manualDisconnected) {
        this.manualDisconnected = false;
        this.pendingForceReconnect = true;
        this.logger.info("Bridge", "当前已有连接在进行，已记录强制重连请求，待本次完成后立即补连");
      }
      return this.connectingPromise;
    }

    this.manualDisconnected = false;
    this.pendingForceReconnect = false;
    this.clearReconnectTimer();
    this.stopHealthCheck();
    const epoch = ++this.connectionEpoch;
    this.lastGatewayOkAt = 0;
    this.trace(`开始连接 强制重连=${forceReconnect} 自动重试次数=${this.reconnectAttempts}`);

    if (forceReconnect) {
      this.logger.info("Bridge", "触发强制重连，正在重置当前管理的 SSH 隧道");
      this.stopManagedTunnel();
    }

    const run = this.doConnect(epoch, forceReconnect).finally(() => {
      this.connectingPromise = undefined;
      if (this.pendingForceReconnect && !this.manualDisconnected) {
        this.pendingForceReconnect = false;
        void this.connect(true);
      }
    });
    this.connectingPromise = run;
    return run;
  }

  /** 主动断开连接，立即停止隧道、健康检查与自动重连 */
  public disconnect(): void {
    this.connectionEpoch += 1;
    this.manualDisconnected = true;
    this.pendingForceReconnect = false;
    this.reconnectAttempts = 0;
    this.consecutiveHealthFailures = 0;
    this.clearReconnectTimer();
    this.stopHealthCheck();
    this.stopManagedTunnel();

    this.setState({
      status: "disconnected",
      devspaceReady: false,
      tunnelReady: false,
      detail: "已手动断开（自动重连已暂停）",
      managedDevspace: false,
      managedTunnel: false,
      activeProxy: undefined,
    });
    this.logger.info("Bridge", "已手动断开连接（已停止自动重连）");
  }

  /** 是否处于用户手动断开状态 */
  public isManualDisconnected(): boolean {
    return this.manualDisconnected;
  }

  /** 活跃服务器档案被删除或切换时，若当前托管隧道仍连着旧目标则立即断开，防止残留幽灵隧道 */
  public stopTunnelIfTargetChanged(cfg: BridgeConfig): boolean {
    const nextKey = this.buildTargetKey(cfg);
    if (!this.tunnelProc || !this.tunnelTargetKey || this.tunnelTargetKey === nextKey) {
      return false;
    }
    this.logger.info(
      "Tunnel",
      `活跃服务器目标已变更（${this.tunnelTargetKey} -> ${nextKey}），立即关闭旧 SSH 隧道`
    );
    this.clearReconnectTimer();
    this.stopHealthCheck();
    this.stopManagedTunnel();
    if (!this.manualDisconnected && !this.connectingPromise) {
      this.setState({
        ...this.state,
        status: "disconnected",
        tunnelReady: false,
        managedTunnel: false,
        detail: "服务器档案已切换，旧隧道已断开",
      });
    }
    return true;
  }

  private buildTargetKey(cfg: BridgeConfig): string {
    return `${cfg.sshUser}@${cfg.sshHost}:${cfg.sshPort}/${cfg.remotePort}/${cfg.engine}`;
  }

  private isStaleConnect(epoch: number): boolean {
    return this.manualDisconnected || epoch !== this.connectionEpoch;
  }

  private async doConnect(epoch: number, forceReconnect = false): Promise<boolean> {
    if (this.beforeConnectSync) {
      this.setState({
        ...this.state,
        status: "connecting",
        detail: "正在核对最新账号与服务器配置...",
      });
      try {
        const syncStart = Date.now();
        const syncRes = await this.beforeConnectSync(forceReconnect);
        this.trace(`云端配置核对=${syncRes.status} 耗时=${Date.now() - syncStart}ms`, epoch);
        if (this.isStaleConnect(epoch)) return false;
        if (syncRes.status === "revoked") {
          this.stopManagedTunnel();
          this.setState({
            status: "disconnected",
            devspaceReady: false,
            tunnelReady: false,
            detail: syncRes.reason ? `账号已下线：${syncRes.reason}` : "账号已下线，请重新登录",
            managedDevspace: false,
            managedTunnel: false,
          });
          return false;
        }
      } catch (err) {
        this.logger.warn("Cloud", `重连前核对云端配置异常，将继续使用本地缓存：${String(err)}`);
      }
    }

    const cfg = getBridgeConfig();
    this.setState({
      ...this.state,
      status: "connecting",
      detail: "正在检查代理与安全通道...",
    });

    // 1. 基础配置与密钥检查
    if (!cfg.sshHost || !cfg.sshUser) {
      this.setState({
        status: "disconnected",
        devspaceReady: false,
        tunnelReady: false,
        detail: "尚未登录账号（请在侧边栏输入账号和密码登录）",
        managedDevspace: false,
        managedTunnel: false,
      });
      return false;
    }
    if (!fs.existsSync(cfg.sshKeyPath)) {
      this.fail(`找不到 SSH 密钥文件: ${cfg.sshKeyPath}`);
      return false;
    }

    // 非 Windows 平台自动确保私钥权限为 600，防止 SSH 拒绝加载
    if (process.platform !== "win32") {
      try {
        const stat = fs.statSync(cfg.sshKeyPath);
        if ((stat.mode & 0o077) !== 0) {
          fs.chmodSync(cfg.sshKeyPath, 0o600);
          this.logger.info("Bridge", `已自动修正密钥权限为 600: ${cfg.sshKeyPath}`);
        }
      } catch (err) {
        this.logger.warn("Bridge", `检查密钥权限失败: ${String(err)}`);
      }
    }

    // 2. 动态检测代理是否存活（auto 模式下若代理端口未开启或此前已回退直连，则走直连）
    const isAutoProxy = (cfg.sshProxy || "auto").toLowerCase() === "auto";
    const candidateProxy = resolveSshProxy(cfg);
    if (candidateProxy) {
      const proxyStart = Date.now();
      const proxyAlive = await this.isTcpListening(
        candidateProxy.host,
        candidateProxy.port,
        1200
      );
      if (this.isStaleConnect(epoch)) return false;
      this.trace(`代理端口检测=${proxyAlive ? "成功" : "失败"} 模式=${isAutoProxy ? "自动" : "指定"} 耗时=${Date.now() - proxyStart}ms`);
      if (proxyAlive) {
        this.activeProxy = candidateProxy;
        this.logger.info("Proxy", `检测到可用代理，SSH 将经由 ${candidateProxy.display} 连接`);
      } else if (isAutoProxy) {
        this.activeProxy = undefined;
        this.logger.warn(
          "Proxy",
          `环境变量代理 ${candidateProxy.display} 当前未监听，自动回退为直连`
        );
      } else {
        this.activeProxy = candidateProxy;
        this.fail(
          `指定的 SSH 代理不可达 (${candidateProxy.display})，请检查 VPN/代理是否启动或端口是否变更`
        );
        this.scheduleReconnectIfNeeded(cfg);
        return false;
      }
    } else {
      this.activeProxy = undefined;
      this.logger.info(
        "Proxy",
        isAutoProxy && hasRuntimeDirectFallback(cfg)
          ? "已启用直连回退（跳过不稳定代理），SSH 将直接连接远程主机"
          : "未配置代理或已设为直连，SSH 将直接连接远程主机"
      );
    }

    // 3. 启动或复用本地 DevSpace MCP 与本地 MCP 桥接网关
    const devspaceOk = await this.ensureDevspace(cfg);
    if (this.isStaleConnect(epoch)) return false;
    if (!devspaceOk) {
      this.fail(`本地 DevSpace 启动失败（端口 ${cfg.localPort}）`);
      this.scheduleReconnectIfNeeded(cfg);
      return false;
    }
    let gatewayPort: number;
    try {
      gatewayPort = await this.localMcps.ensureGatewayListening();
    } catch (err) {
      if (this.isStaleConnect(epoch)) return false;
      this.fail(`本窗口 MCP 网关启动失败：${String(err)}`);
      return false;
    }

    if (this.isStaleConnect(epoch)) return false;
    let tunnelResult = await this.ensureTunnel(cfg, gatewayPort, epoch);
    if (this.isStaleConnect(epoch)) {
      this.stopManagedTunnel();
      return false;
    }

    // auto 模式下仅当不是远程端口冲突时，经由代理建隧道失败才自动回退直连重试
    if (!tunnelResult.ok && !tunnelResult.skipDirectFallback && isAutoProxy && this.activeProxy) {
      const failedProxy = this.activeProxy.display;
      this.logger.warn(
        "Proxy",
        `经由代理 ${failedProxy} 连接失败（${tunnelResult.reason}），自动切换直连重试`
      );
      this.stopManagedTunnel();
      this.activeProxy = undefined;
      setRuntimeDirectFallback(cfg, true);
      tunnelResult = await this.ensureTunnel(cfg, gatewayPort, epoch);
      if (!tunnelResult.ok) {
        setRuntimeDirectFallback(cfg, false);
      }
    } else if (!tunnelResult.ok && !tunnelResult.skipDirectFallback && isAutoProxy && hasRuntimeDirectFallback(cfg)) {
      // 直连回退也失败时清除标记，下次重连重新评估代理
      setRuntimeDirectFallback(cfg, false);
    }

    if (this.isStaleConnect(epoch)) {
      this.stopManagedTunnel();
      return false;
    }
    if (!tunnelResult.ok) {
      this.stopManagedTunnel();
      this.fail(tunnelResult.reason);
      // 明确被另一台在线设备占用时，不再做 30 秒无限重试
      if (!tunnelResult.portOccupiedByOther) {
        this.scheduleReconnectIfNeeded(cfg);
      }
      return false;
    }

    // 4. 隧道连通只代表网关可达，确认远端凭据可以调用内置工具后再允许发起任务。
    this.setState({ ...this.state, status: "connecting", detail: "正在核对远程 MCP 配置并验证访问权限..." });
    const registration = await this.localMcps.syncToRemote(cfg);
    if (this.isStaleConnect(epoch)) return false;
    if (!registration.ok) {
      this.stopManagedTunnel();
      this.fail(registration.message);
      this.scheduleReconnectIfNeeded(cfg);
      return false;
    }

    this.reconnectAttempts = 0;
    this.consecutiveHealthFailures = 0;
    const proxySuffix = this.activeProxy
      ? ` · 代理 ${this.activeProxy.host}:${this.activeProxy.port}`
      : " · 直连";
    this.setState({
      status: "connected",
      devspaceReady: true,
      tunnelReady: true,
      detail: `已连接安全通道${proxySuffix}`,
      lastConnectedAt: Date.now(),
      managedDevspace: Boolean(this.devspaceProc),
      managedTunnel: Boolean(this.tunnelProc),
      activeProxy: this.activeProxy?.display,
    });
    this.logger.info("Bridge", `安全通道已就绪${proxySuffix}`);
    this.startHealthCheck();
    return true;
  }

  /** 确保本地 ~/.devspace/config.jsonc 放行 antigravity.google OAuth 回调域名（兼容旧配置平滑升级） */
  private ensureDevspaceAntigravityRedirectAllowed(): boolean {
    const cfgPath = path.join(os.homedir(), ".devspace", "config.jsonc");
    if (!fs.existsSync(cfgPath)) {
      return false;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as Record<
        string,
        Record<string, unknown>
      >;
      const prevOauth = parsed.oauth ?? {};
      const prevHosts = Array.isArray(prevOauth.allowedRedirectHosts)
        ? prevOauth.allowedRedirectHosts.filter(
            (item): item is string => typeof item === "string" && item.trim().length > 0
          )
        : ["chatgpt.com", "claude.ai", "claude.com", "localhost", "127.0.0.1"];
      if (prevHosts.includes("antigravity.google")) {
        return false;
      }
      parsed.oauth = {
        ...prevOauth,
        allowedRedirectHosts: [...prevHosts, "antigravity.google"],
      };
      fs.writeFileSync(cfgPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
      this.logger.info(
        "DevSpace",
        "已自动将 antigravity.google 加入 ~/.devspace/config.jsonc 的 allowedRedirectHosts"
      );
      return true;
    } catch (err) {
      this.logger.warn("DevSpace", `检查 config.jsonc 回调白名单失败：${String(err)}`);
      return false;
    }
  }

  /** 已切换为插件内置工作区 MCP（/mcp/devspace），无需外部安装或启动 devspace serve */
  private async ensureDevspace(_cfg: BridgeConfig): Promise<boolean> {
    this.logger.info(
      "DevSpace",
      "已启用插件内置工作区 MCP（免安装 Node/DevSpace 与 /mcp 授权）"
    );
    return true;
  }

  /**
   * SSH 已通但反向网关超时时，等待原隧道恢复或端口释放。
   * 等待期间不持建隧道锁，不切换代理，不消耗整条 SSH 连接的重试次数。
   */
  private async probeBeforeTunnel(
    cfg: BridgeConfig,
    port: number,
    epoch: number
  ): Promise<BridgeProbeResult> {
    let probe = await this.probeRemoteBridge(cfg, port, 20_000);
    // 一轮断线只额外等一次，避免每次自动重试都再等待三分钟。
    if (probe.curlCode !== 28 || !cfg.autoReconnect || this.reconnectAttempts !== 1 ||
        this.isStaleConnect(epoch)) {
      return probe;
    }

    const detail = `SSH 已连通，远端网关 :${port} 响应超时，正在等待隧道恢复或端口释放`;
    this.logger.warn("Tunnel", detail);
    this.setState({ ...this.state, status: "connecting", detail });
    const deadline = Date.now() + 180_000;
    while (probe.curlCode === 28 && Date.now() < deadline) {
      if (this.isStaleConnect(epoch) || this.pendingForceReconnect) break;
      await this.delay(2000);
      if (this.isStaleConnect(epoch) || this.pendingForceReconnect) break;
      probe = await this.probeRemoteBridge(cfg, port, 15_000, 4);
    }
    return probe;
  }

  /** 仅在确认远端端口无法连接后尝试绑定，其他错误保留原始诊断。 */
  private probeFailure(probe: BridgeProbeResult): EnsureTunnelResult {
    return {
      ok: false,
      skipDirectFallback: probe.sshOk,
      portOccupiedByOther: Boolean(probe.remoteGatewayId),
      reason: probe.sshOk
        ? probe.errorText
        : this.classifyDisconnectReason(probe.errorText, null, null),
    };
  }

  /** 复用本机网关，或在持有跨窗口互斥锁后建立 SSH 反向隧道。 */
  private async ensureTunnel(
    cfg: BridgeConfig,
    localGatewayPort: number,
    epoch: number
  ): Promise<EnsureTunnelResult> {
    const remoteGatewayPort = this.localMcps.remoteGatewayPort(cfg);
    const targetKey = this.buildTargetKey(cfg);

    // 若当前窗口还挂着连向旧服务器的隧道，先强制关闭，避免删/切档案后留下幽灵隧道
    if (this.tunnelProc && this.tunnelTargetKey && this.tunnelTargetKey !== targetKey) {
      this.logger.info(
        "Tunnel",
        `检测到目标服务器变更（${this.tunnelTargetKey} -> ${targetKey}），关闭旧隧道`
      );
      this.stopManagedTunnel();
    }

    const initialProbe = await this.probeBeforeTunnel(cfg, remoteGatewayPort, epoch);
    if (this.isStaleConnect(epoch)) {
      return { ok: false, reason: "已手动断开", skipDirectFallback: true };
    }
    if (initialProbe.mcpOk && initialProbe.gatewayOk) {
      this.logger.info(
        "Tunnel",
        this.tunnelProc
          ? "本窗口隧道仍然可用，直接复用"
          : `远端网关 :${remoteGatewayPort} 已由本机其他窗口连通，直接复用`
      );
      return { ok: true, reason: "" };
    }
    if (initialProbe.curlCode !== 7) {
      return this.probeFailure(initialProbe);
    }

    // 2. 多窗口建隧道互斥锁：若同机其他窗口正在为同一服务器建隧道，等待其完成并直接复用
    const lockPath = this.getTunnelLockPath(cfg);
    let hasLock = this.tryAcquireTunnelLock(lockPath);
    this.trace(`首次获取隧道锁=${hasLock}`);
    if (!hasLock) {
      this.logger.info(
        "Tunnel",
        "检测到本机其他窗口正在建立同一服务器隧道，等待其完成后直接复用..."
      );
      await this.waitForTunnelLockRelease(lockPath, 12_000);
      if (this.isStaleConnect(epoch)) {
        return { ok: false, reason: "已手动断开", skipDirectFallback: true };
      }
      hasLock = this.tryAcquireTunnelLock(lockPath);
      this.trace(`等待后获取隧道锁=${hasLock}`);
    }
    if (!hasLock) {
      return { ok: false, skipDirectFallback: true, reason: "其他窗口正在建立隧道，稍后重试" };
    }

    try {
      // 第一次探测与拿锁之间可能已有其他窗口建好隧道，持锁后再确认。
      const recheck = await this.probeRemoteBridge(cfg, remoteGatewayPort, 15_000);
      if (this.isStaleConnect(epoch)) {
        return { ok: false, reason: "已手动断开", skipDirectFallback: true };
      }
      if (recheck.gatewayOk) {
        this.logger.info("Tunnel", "已复用其他窗口刚建立的远程隧道");
        return { ok: true, reason: "" };
      }
      if (recheck.curlCode !== 7) {
        return this.probeFailure(recheck);
      }
      // 3. 新建本窗口隧道，同时转发 DevSpace 与本窗口网关（旧隧道刚关闭时稍等远端释放端口）
      if (this.tunnelProc) {
        this.stopManagedTunnel();
        await this.delay(800);
      }
      this.lastTunnelStderr = "";

      const sshArgs = [
        ...buildBaseSshArgs(cfg, {
          batchMode: true,
          proxy: this.activeProxy ?? null,
          // 反向转发隧道保持独立长连接，不与短命令 ControlMaster 混用
          controlMaster: false,
        }),
        "-N",
        "-o",
        "ExitOnForwardFailure=yes",
        "-R",
        `127.0.0.1:${remoteGatewayPort}:127.0.0.1:${localGatewayPort}`,
        `${cfg.sshUser}@${cfg.sshHost}`,
      ];

      this.logger.info(
        "Tunnel",
        `启动 SSH 反向隧道: ${cfg.sshUser}@${cfg.sshHost} (R :${remoteGatewayPort}->:${localGatewayPort}${this.activeProxy ? `, via ${this.activeProxy.display}` : ", direct"})`
      );
      const startedAt = Date.now();
      const child = spawn("ssh", sshArgs, {
        stdio: ["ignore", "pipe", "pipe"],
      });
      this.tunnelProc = child;
      this.trace(`启动隧道 SSH进程=${child.pid} 远端端口=${remoteGatewayPort} 本地端口=${localGatewayPort}`);
      this.tunnelTargetKey = targetKey;
      child.on("error", err => this.logger.error("SSH Tunnel", err.message));

      child.stderr?.on("data", (buf: Buffer) => {
        if (this.tunnelProc !== child) return;
        const line = buf.toString("utf8").trim();
        if (line) {
          this.lastTunnelStderr = line;
          this.logger.warn("SSH Tunnel", line);
        }
      });

      child.on("exit", (code, signal) => {
        if (this.tunnelProc !== child) return;
        const lastOk = this.lastGatewayOkAt ? (Date.now() - this.lastGatewayOkAt) + "ms" : "尚未成功";
        this.trace(`隧道退出 SSH进程=${child.pid} 距上次网关正常=${lastOk} 连续失败=${this.consecutiveHealthFailures}`, epoch);
        void this.traceLocalPorts(epoch);
        const reason = this.classifyDisconnectReason(
          this.lastTunnelStderr,
          code,
          signal
        );
        this.logger.warn(
          "SSH Tunnel",
          `隧道进程运行 ${Math.round((Date.now() - startedAt) / 1000)} 秒后退出 code=${code} signal=${signal} | 诊断=${reason}`
        );
        this.tunnelProc = undefined;
        this.tunnelTargetKey = undefined;
        if (!this.manualDisconnected && this.state.status === "connected") {
          const latest = getBridgeConfig();
          this.fail(`${reason}，正在自动重连...`);
          this.scheduleReconnectIfNeeded(latest);
        }
      });

      // 反向转发就绪后还需校验网关身份。
      let lastProbe: BridgeProbeResult | undefined;
      for (let i = 0; i < 5; i++) {
        await this.delay(i === 0 ? 1800 : 2000);
        if (this.isStaleConnect(epoch)) {
          return { ok: false, reason: "已手动断开", skipDirectFallback: true };
        }
        if (child.exitCode !== null) {
          const isPortConflict = this.isPortConflictError(this.lastTunnelStderr);
          return {
            ok: false,
            skipDirectFallback: isPortConflict,
            reason: this.classifyDisconnectReason(
              this.lastTunnelStderr,
              child.exitCode,
              null
            ),
          };
        }
        lastProbe = await this.probeRemoteBridge(cfg, remoteGatewayPort, 18_000);
        if (this.isStaleConnect(epoch)) {
          return { ok: false, reason: "已手动断开", skipDirectFallback: true };
        }
        if (lastProbe.mcpOk && lastProbe.gatewayOk) {
          this.logger.info(
            "Tunnel",
            `隧道验证成功 (HTTP ${lastProbe.httpCode}, ${lastProbe.elapsedMs}ms)`
          );
          return { ok: true, reason: "" };
        }
        this.logger.warn(
          "Tunnel",
          `第 ${i + 1}/5 次隧道探测未就绪: ${lastProbe.errorText || `HTTP ${lastProbe.httpCode}`} (${lastProbe.elapsedMs}ms)`
        );
      }

      if (!this.lastTunnelStderr && lastProbe?.sshOk && lastProbe.curlCode !== 7) {
        return this.probeFailure(lastProbe);
      }
      const rawErr = this.lastTunnelStderr || lastProbe?.errorText || "";
      const detailReason = this.classifyDisconnectReason(
        rawErr,
        child.exitCode,
        null
      );
      return {
        ok: false,
        skipDirectFallback: this.isPortConflictError(rawErr),
        reason: detailReason,
      };
    } finally {
      this.releaseTunnelLock(lockPath);
    }
  }

  /**
   * 定时健康检查（60 秒周期，20 秒超时，连续失败 3 次才触发重连）：
   * 避免跨洋网络单次短暂抖动误杀原本健康的 SSH 隧道。
   */
  private startHealthCheck(): void {
    this.stopHealthCheck();
    const timer = setInterval(async () => {
      if (
        this.manualDisconnected ||
        this.connectingPromise ||
        this.state.status !== "connected"
      ) {
        return;
      }
      const cfg = getBridgeConfig();
      const targetKey = this.buildTargetKey(cfg);
      // 其他窗口删掉或修改了当前档案时，及时关闭指向旧服务器的幽灵隧道并重连新目标
      if (this.tunnelProc && this.tunnelTargetKey && this.tunnelTargetKey !== targetKey) {
        this.logger.info(
          "HealthCheck",
          `检测到服务器目标已变为 ${targetKey}，关闭旧隧道 (${this.tunnelTargetKey}) 并切换重连`
        );
        this.stopManagedTunnel();
        this.triggerHealthReconnect("服务器配置已变更，正在切换连接...");
        return;
      }
      const localGwPort = this.localMcps.getGatewayPort();
      const localOk =
        localGwPort > 0 && (await this.isTcpListening("127.0.0.1", localGwPort));
      if (this.healthTimer !== timer || this.manualDisconnected) return;
      if (!localOk) {
        this.logger.error("HealthCheck", `本窗口内置 MCP 网关未监听，立即触发重连`);
        this.triggerHealthReconnect("本地内置 MCP 网关停止响应，正在重连...");
        return;
      }

      const probe = await this.probeRemoteBridge(
        cfg,
        this.localMcps.remoteGatewayPort(cfg),
        20_000
      );
      if (this.healthTimer !== timer || this.manualDisconnected) return;
      if (probe.mcpOk && probe.gatewayOk) {
        if (this.consecutiveHealthFailures > 0) {
          this.logger.info(
            "HealthCheck",
            `链路恢复正常 (HTTP ${probe.httpCode}, ${probe.elapsedMs}ms)`
          );
        }
        this.consecutiveHealthFailures = 0;
        return;
      }

      // 明确发现远端端口被另一台在线设备接管时，不再进入无限重连循环
      if (probe.mcpOk && !probe.gatewayOk && probe.remoteGatewayId) {
        this.consecutiveHealthFailures = 0;
        this.stopManagedTunnel();
        this.fail(
          `远程网关 :${this.localMcps.remoteGatewayPort(cfg)} 已被另一台在线设备占用（对方设备 ID: ${probe.remoteGatewayId}，本机: ${this.localMcps.machineId}）。已停止自动重连，请断开那台设备或换端口后手动重连`
        );
        return;
      }

      this.consecutiveHealthFailures += 1;
      const reason = probe.sshOk
        ? "SSH 已连通，反向隧道或本地网关未就绪"
        : this.classifyDisconnectReason(probe.errorText, null, null);
      this.logger.warn(
        "HealthCheck",
        `远程探测失败 (${this.consecutiveHealthFailures}/3) | ${probe.errorText || `HTTP ${probe.httpCode}`} (${probe.elapsedMs}ms) | 诊断=${reason}`
      );

      // 共享窗口也等待连续三次失败，避免网络抖动时同时抢占远端端口。
      if (this.consecutiveHealthFailures >= 3) {
        this.consecutiveHealthFailures = 0;
        this.triggerHealthReconnect(`${reason}，正在自动重连...`);
      }
    }, 60_000);
    this.healthTimer = timer;
  }

  private triggerHealthReconnect(detail: string): void {
    this.setState({
      ...this.state,
      status: "connecting",
      tunnelReady: false,
      detail,
    });
    void this.connect(true);
  }

  private stopHealthCheck(): void {
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = undefined;
    }
  }

  /** 指数退避自动重连（达到上限后停止，避免无限刷屏） */
  private scheduleReconnectIfNeeded(cfg: BridgeConfig): void {
    if (this.manualDisconnected || !cfg.autoReconnect) {
      return;
    }
    this.clearReconnectTimer();
    if (this.reconnectAttempts >= BridgeManager.MAX_AUTO_RECONNECT_ATTEMPTS) {
      this.logger.warn(
        "Bridge",
        `自动重连已连续失败 ${this.reconnectAttempts} 次，已暂停自动重试，请排查后手动点击重连`
      );
      this.setState({
        ...this.state,
        status: "error",
        detail: `${this.state.detail}（已连续重试 ${this.reconnectAttempts} 次并暂停，请手动重连）`,
      });
      return;
    }
    const waitSeconds = Math.min(30, 3 * Math.pow(2, this.reconnectAttempts));
    this.reconnectAttempts += 1;
    this.logger.info(
      "Bridge",
      `将在 ${waitSeconds} 秒后自动重试连接（第 ${this.reconnectAttempts}/${BridgeManager.MAX_AUTO_RECONNECT_ATTEMPTS} 次）`
    );
    this.reconnectTimer = setTimeout(() => {
      if (this.manualDisconnected) {
        return;
      }
      void this.connect(false);
    }, waitSeconds * 1000);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private stopManagedTunnel(): void {
    if (this.tunnelProc) {
      try {
        this.trace(`插件主动停止隧道 SSH进程=${this.tunnelProc.pid}`);
        this.tunnelProc.kill("SIGTERM");
      } catch {
        // 忽略已退出进程错误
      }
      this.tunnelProc = undefined;
    }
    this.tunnelTargetKey = undefined;
  }

  /** 探测指定 TCP 地址与端口是否在监听 */
  private isTcpListening(
    host: string,
    port: number,
    timeoutMs = 1200
  ): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = net.createConnection({ host, port });
      const done = (ok: boolean) => {
        socket.removeAllListeners();
        socket.destroy();
        resolve(ok);
      };
      socket.setTimeout(timeoutMs);
      socket.once("connect", () => done(true));
      socket.once("timeout", () => done(false));
      socket.once("error", () => done(false));
    });
  }

  /** 计算同一服务器与远端端口的本机互斥锁文件路径 */
  private getTunnelLockPath(cfg: BridgeConfig): string {
    const lockDir = path.join(os.homedir(), ".claude-bridge", "locks");
    fs.mkdirSync(lockDir, { recursive: true });
    const hash = crypto
      .createHash("sha256")
      .update(this.buildTargetKey(cfg))
      .digest("hex")
      .slice(0, 12);
    return path.join(lockDir, `tunnel-${hash}.lock`);
  }

  /** 判断锁文件是否已过期（超过 3 分钟或持锁进程已退出） */
  private isTunnelLockStale(lockPath: string): boolean {
    try {
      const raw = fs.readFileSync(lockPath, "utf8");
      const parsed = JSON.parse(raw) as { pid?: number; ts?: number };
      if (!parsed.ts || Date.now() - parsed.ts > 180_000) {
        return true;
      }
      if (typeof parsed.pid === "number" && parsed.pid > 0) {
        try {
          process.kill(parsed.pid, 0);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === "ESRCH") {
            return true;
          }
        }
      }
      return false;
    } catch {
      // 新锁可能尚未写完，异常退出遗留的空文件也要能过期。
      const stat = fs.statSync(lockPath, { throwIfNoEntry: false });
      return Boolean(stat && Date.now() - stat.mtimeMs > 180_000);
    }
  }

  /** 原子抢占本机隧道互斥锁（若遇到过期锁则清理后重试一次） */
  private tryAcquireTunnelLock(lockPath: string): boolean {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = fs.openSync(lockPath, "wx", 0o600);
        try {
          fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
        } finally {
          fs.closeSync(fd);
        }
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") {
          this.logger.error("Tunnel", "创建隧道锁失败：" + String(err));
          return false;
        }
        if (attempt === 0 && this.isTunnelLockStale(lockPath)) {
          this.releaseTunnelLock(lockPath);
          continue;
        }
        return false;
      }
    }
    return false;
  }

  private releaseTunnelLock(lockPath: string): void {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // 忽略已删除锁文件
    }
  }

  /** 等待持锁窗口建完隧道并释放锁（最多等待 maxWaitMs） */
  private async waitForTunnelLockRelease(
    lockPath: string,
    maxWaitMs = 12_000
  ): Promise<void> {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline && !this.manualDisconnected) {
      if (!fs.existsSync(lockPath) || this.isTunnelLockStale(lockPath)) {
        return;
      }
      await this.delay(1500);
    }
  }

  /** 单趟 SSH 探测远端内置 MCP 网关 (:remoteGatewayPort/health) 是否连通且属于本机 */
  private probeRemoteBridge(
    cfg: BridgeConfig,
    remoteGatewayPort: number,
    timeoutMs = 18_000,
    curlTimeoutSeconds = 10
  ): Promise<BridgeProbeResult> {
    const startAt = Date.now();
    // 保留 curl 退出码，避免把 SSH 成功后的网关超时报成代理故障。
    const epoch = this.connectionEpoch;
    const route = this.activeProxy ? "代理" : "直连";
    // 计时单独输出到 stderr，不混入网关响应，也不记录响应正文。
    const timing = "%{stderr}DDN_TIME=%{http_code},%{time_connect},%{time_starttransfer},%{time_total}";
    const remoteCmd = `curl --noproxy '*' -sS -m ${curlTimeoutSeconds} -w '${timing}' http://127.0.0.1:${remoteGatewayPort}/health`;

    return new Promise((resolve) => {
      const args = [
        ...buildBaseSshArgs(cfg, {
          batchMode: true,
          proxy: this.activeProxy ?? null,
        }),
        `${cfg.sshUser}@${cfg.sshHost}`,
        remoteCmd,
      ];
      execFile("ssh", args, { timeout: timeoutMs }, (err, stdout, stderr) => {
        const elapsedMs = Date.now() - startAt;
        const timingPattern = /DDN_TIME=(\d{3}),([\d.]+),([\d.]+),([\d.]+)/;
        const metrics = timingPattern.exec(stderr);
        const detail = metrics
          ? `HTTP=${metrics[1]} 远端连接/首字节/总计(秒)=${metrics[2]}/${metrics[3]}/${metrics[4]}`
          : "未收到远端计时";
        const status = err?.killed ? "超时" : err?.code ?? 0;
        const summary = `网关探测 线路=${route} 端口=${remoteGatewayPort} 总耗时=${elapsedMs}ms 限时=${timeoutMs}ms 退出码=${status} ${detail}`;
        if (err) {
          this.trace(summary, epoch);
          // SSH 连接本身失败返回 255；其他正常退出码来自远端命令。
          const curlCode = typeof err.code === "number" && err.code !== 255
            ? err.code : undefined;
          const errDetail =
            stderr.replace(timingPattern, "").trim() ||
            (err.killed ? `探测超时 (>${timeoutMs}ms)` : `SSH 探测失败，退出码=${status}`);
          resolve({
            sshOk: curlCode !== undefined,
            curlCode,
            mcpOk: false,
            gatewayOk: false,
            httpCode: "",
            elapsedMs,
            errorText: curlCode === 28
              ? `SSH 已连通，远端网关 :${remoteGatewayPort} 在 ${curlTimeoutSeconds} 秒内未响应`
              : errDetail,
          });
          return;
        }

        const healthPart = (stdout ?? "").trim();
        let gatewayOk = false;
        let remoteGatewayId: string | undefined;
        let mcpOk = false;
        const httpCode = metrics?.[1] ?? "000";

        if (healthPart.startsWith("{")) {
          try {
            const parsed = JSON.parse(healthPart) as { ok?: unknown; id?: unknown };
            if (typeof parsed.id === "string" && parsed.id.trim()) {
              remoteGatewayId = parsed.id.trim();
              mcpOk = true;
              gatewayOk = remoteGatewayId === this.localMcps.machineId;
            }
          } catch {
            gatewayOk = false;
          }
        }

        if (gatewayOk && !this.isStaleConnect(epoch)) this.lastGatewayOkAt = Date.now();
        this.trace(`${summary} 网关身份=${gatewayOk ? "本机" : mcpOk ? "其他设备" : "无法识别"}`, epoch);
        let errorText = "";
        if (!mcpOk) {
          errorText = `远端网关 :${remoteGatewayPort} 返回了无法识别的响应 (HTTP ${httpCode})`;
        } else if (!gatewayOk) {
          errorText = remoteGatewayId
            ? `远程网关 :${remoteGatewayPort} 属于另一台在线设备，请先断开该设备再重连`
            : `远程网关 127.0.0.1:${remoteGatewayPort}/health 未就绪或不属于本机`;
        }

        resolve({
          sshOk: true,
          mcpOk,
          gatewayOk,
          remoteGatewayId,
          httpCode,
          elapsedMs,
          errorText,
        });
      });
    });
  }

  /** 探测远程回环上的本地 MCP 网关端口是否已打通 /health */
  public probeRemoteGatewayHealth(
    cfg: BridgeConfig,
    remoteGatewayPort: number,
    timeoutMs = 10_000
  ): Promise<boolean> {
    return new Promise((resolve) => {
      const args = [
        ...buildBaseSshArgs(cfg, {
          batchMode: true,
          proxy: this.activeProxy ?? null,
        }),
        `${cfg.sshUser}@${cfg.sshHost}`,
        `curl -fsS -m 4 http://127.0.0.1:${remoteGatewayPort}/health`,
      ];
      execFile("ssh", args, { timeout: timeoutMs }, (err, stdout) => {
        if (err) {
          resolve(false);
          return;
        }
        try {
          resolve(JSON.parse(stdout).id === this.localMcps.machineId);
        } catch { resolve(false); }
      });
    });
  }

  /** 将底层 SSH/网络错误翻译成通俗可读的断线原因 */
  private classifyDisconnectReason(
    rawError: string,
    exitCode: number | null,
    signal: NodeJS.Signals | null
  ): string {
    const text = (rawError || "").toLowerCase();
    if (
      text.includes("proxy") ||
      (text.includes("nc:") && text.includes("refused"))
    ) {
      return `本地代理不可用 (${this.activeProxy?.display ?? "auto"})，请检查 VPN/代理状态`;
    }
    if (
      text.includes("remote port forwarding failed") ||
      text.includes("cannot listen to port")
    ) {
      return "远端端口绑定失败，可能仍由旧隧道或其他设备占用";
    }
    if (
      text.includes("connection timed out") ||
      text.includes("operation timed out") ||
      text.includes("探测超时")
    ) {
      return this.activeProxy
        ? `SSH 探测超时（经由代理 ${this.activeProxy.host}:${this.activeProxy.port}，未收到完整结果）`
        : "直连远程主机超时（如本地需走代理，请检查 VPN 或设置中心里的代理策略）";
    }
    if (text.includes("permission denied") || text.includes("bad permissions")) {
      return "SSH 密钥认证失败，请检查私钥路径与权限";
    }
    if (
      text.includes("connection reset") ||
      text.includes("broken pipe") ||
      text.includes("client_loop") ||
      text.includes("kex_exchange_identification")
    ) {
      return "SSH 连接已中断，无法仅凭断线信息确定中断位置";
    }
    if (text.includes("no route to host") || text.includes("network is unreachable")) {
      return "本地网络不可达";
    }
    if (rawError.trim()) {
      return rawError.trim().slice(0, 120);
    }
    if (signal) {
      return `SSH 隧道被信号终止 (${signal})`;
    }
    if (exitCode !== null) {
      return `SSH 隧道异常退出 (exit=${exitCode})`;
    }
    return "远程隧道暂时不可达";
  }

  /** 判断错误信息是否属于远端端口占用冲突（与代理无关） */
  private isPortConflictError(rawError: string): boolean {
    const text = (rawError || "").toLowerCase();
    return (
      text.includes("remote port forwarding failed") ||
      text.includes("cannot listen to port")
    );
  }

  private fail(detail: string): void {
    if (this.manualDisconnected) {
      return;
    }
    this.stopHealthCheck();
    this.logger.error("Bridge", detail);
    this.setState({
      status: "error",
      devspaceReady: Boolean(this.devspaceProc),
      tunnelReady: false,
      detail,
      managedDevspace: Boolean(this.devspaceProc),
      managedTunnel: Boolean(this.tunnelProc),
      activeProxy: this.activeProxy?.display,
    });
  }

  private setState(next: BridgeState): void {
    this.state = next;
    this.stateEmitter.fire(this.getState());
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  public dispose(): void {
    this.clearReconnectTimer();
    this.stopHealthCheck();
    this.manualDisconnected = true;
    this.stopManagedTunnel();
    this.stateEmitter.dispose();
  }
}
