import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import {
  AgentEngineType,
  BridgeConfig,
  expandHomePath,
  deriveMcpGatewayPort,
  getBridgeConfig,
  getDefaultCliBinary,
  normalizeEngineType,
  resolveRemoteCliPath,
  setActiveProfileResolver,
  updateBridgeConfigValues,
} from "./config";

/** 将指定服务器档案覆盖到基础配置上，用于向导独立操作非活跃服务器 */
export function profileToBridgeConfig(
  base: BridgeConfig,
  profile: ServerProfile
): BridgeConfig {
  const engine = normalizeEngineType(profile.engine);
  return {
    ...base,
    engine,
    sshHost: profile.sshHost.trim(),
    sshUser: profile.sshUser.trim() || "ubuntu",
    sshPort: Number(profile.sshPort) || 22,
    sshKeyPath: expandHomePath(profile.sshKeyPath.trim()),
    sshProxy: profile.sshProxy.trim() || "auto",
    remotePort: Number(profile.remotePort) || 7676,
    remoteClaudePath: resolveRemoteCliPath({
      engine,
      remoteClaudePath: profile.remoteClaudePath,
    }),
    model: profile.model !== undefined ? profile.model : base.model,
  };
}

/** 单个远程 VPS 服务器配置档案 */
export interface ServerProfile {
  id: string;
  name: string;
  /** 远程 CLI 后端引擎：claude | antigravity（旧档案缺省视为 claude） */
  engine: AgentEngineType;
  sshHost: string;
  sshUser: string;
  sshPort: number;
  sshKeyPath: string;
  sshProxy: string;
  remotePort: number;
  remoteClaudePath: string;
  /** 该档案偏好的模型名（切换 Claude/Antigravity 服务器时自动隔离，互不串模型） */
  model?: string;
}

interface ProfilesFileData {
  version: number;
  activeProfileId: string;
  profiles: ServerProfile[];
}

const DATA_DIR = path.join(os.homedir(), ".claude-bridge");
const PROFILES_FILE = path.join(DATA_DIR, "profiles.json");

const WINDOW_PROFILE_STATE_KEY = "claudeBridge.windowProfileId";

/**
 * 多 VPS 服务器档案管理器（档案列表持久化在 ~/.claude-bridge/profiles.json）
 * - 每个 VS Code 窗口/工作区独立记住自己当前选中的服务器（workspaceState），
 *   支持窗口 1 连服务器 A、窗口 2 同时连服务器 B，互不抢占覆盖；
 * - 读写前自动按文件 mtime 同步磁盘最新档案列表，多窗口增删改服务器实时互通。
 */
export class ProfileStore {
  private profiles: ServerProfile[] = [];
  /** 全局默认档案 ID（新工作区首次打开尚未单独选服务器时回退使用） */
  private defaultActiveProfileId = "default";
  /** 当前 VS Code 窗口独立选中的档案 ID */
  private windowProfileId: string | undefined;
  private lastLoadedMtimeMs = 0;

  private readonly changeEmitter = new vscode.EventEmitter<ServerProfile>();
  public readonly onDidChangeActiveProfile = this.changeEmitter.event;

  constructor(private readonly workspaceState?: vscode.Memento) {
    this.windowProfileId = this.workspaceState?.get<string>(WINDOW_PROFILE_STATE_KEY);
    this.loadOrBootstrap();
    setActiveProfileResolver(() => this.getActiveProfile());
  }

  private getEffectiveActiveId(): string {
    if (this.windowProfileId && this.profiles.some((p) => p.id === this.windowProfileId)) {
      return this.windowProfileId;
    }
    if (this.profiles.some((p) => p.id === this.defaultActiveProfileId)) {
      return this.defaultActiveProfileId;
    }
    return this.profiles[0]?.id ?? "default";
  }

  /** 若其他窗口更新了 profiles.json，自动无感热加载最新档案列表 */
  private reloadFromDiskIfNeeded(): void {
    try {
      if (!fs.existsSync(PROFILES_FILE)) {
        return;
      }
      const stat = fs.statSync(PROFILES_FILE);
      if (stat.mtimeMs <= this.lastLoadedMtimeMs) {
        return;
      }
      const raw = fs.readFileSync(PROFILES_FILE, "utf8");
      const parsed = JSON.parse(raw) as ProfilesFileData;
      if (parsed && Array.isArray(parsed.profiles) && parsed.profiles.length > 0) {
        this.profiles = parsed.profiles.map((p) => {
          const eng = normalizeEngineType(p.engine);
          return {
            ...p,
            engine: eng,
            remoteClaudePath: resolveRemoteCliPath({
              engine: eng,
              remoteClaudePath: p.remoteClaudePath,
            }),
          };
        });
        this.defaultActiveProfileId = parsed.activeProfileId || this.profiles[0].id;
        this.lastLoadedMtimeMs = stat.mtimeMs;
      }
    } catch {
      // 忽略瞬时读写竞争
    }
  }

  public listProfiles(): ServerProfile[] {
    this.reloadFromDiskIfNeeded();
    return this.profiles.map((p) => ({ ...p }));
  }

  public getActiveProfile(): ServerProfile {
    this.reloadFromDiskIfNeeded();
    const activeId = this.getEffectiveActiveId();
    const found = this.profiles.find((p) => p.id === activeId);
    if (found) {
      return { ...found };
    }
    return { ...this.profiles[0] };
  }

  public getProfileById(id: string): ServerProfile | undefined {
    this.reloadFromDiskIfNeeded();
    const found = this.profiles.find((p) => p.id === id);
    return found ? { ...found } : undefined;
  }

  /** 为同机多用户自动建议不冲突的远程隧道端口（7676, 7677, 7678...） */
  public suggestNextRemotePort(sshHost: string, excludeProfileId?: string): number {
    const cleanHost = sshHost.trim().toLowerCase();
    const usedPorts = new Set<number>();
    for (const p of this.profiles) {
      if (excludeProfileId && p.id === excludeProfileId) {
        continue;
      }
      if (!cleanHost || p.sshHost.trim().toLowerCase() === cleanHost) {
        const basePort = Number(p.remotePort) || 7676;
        usedPorts.add(basePort);
        usedPorts.add(deriveMcpGatewayPort(basePort));
      }
    }
    let port = 7676;
    while (usedPorts.has(port) || usedPorts.has(deriveMcpGatewayPort(port))) {
      port += 1;
    }
    return port;
  }

  /** 新增一个空白服务器档案（默认在本窗口激活；编辑子页新建时传 makeActive: false 避免影响当前连接） */
  public async createProfile(
    name?: string,
    options?: { makeActive?: boolean; engine?: AgentEngineType; sshHost?: string }
  ): Promise<ServerProfile> {
    this.reloadFromDiskIfNeeded();
    const makeActive = options?.makeActive ?? true;
    const engine = normalizeEngineType(options?.engine);
    const idx = this.profiles.length + 1;
    const suggestedPort = options?.sshHost
      ? this.suggestNextRemotePort(options.sshHost)
      : 7676;
    const profile: ServerProfile = {
      id: `vps_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      name: (name || "").trim() || `VPS 服务器 ${idx}`,
      engine,
      sshHost: (options?.sshHost || "").trim(),
      sshUser: "ubuntu",
      sshPort: 22,
      sshKeyPath: "",
      sshProxy: "auto",
      remotePort: suggestedPort,
      remoteClaudePath: getDefaultCliBinary(engine),
      model: "",
    };
    this.profiles.push(profile);
    if (makeActive) {
      this.windowProfileId = profile.id;
      this.defaultActiveProfileId = profile.id;
      await this.workspaceState?.update(WINDOW_PROFILE_STATE_KEY, profile.id);
    }
    this.persist();
    if (makeActive) {
      this.changeEmitter.fire(this.getActiveProfile());
    }
    return { ...profile };
  }

  /** 保存/更新指定档案（按当前窗口独立维护选中态，不污染其他 VS Code 窗口） */
  public async saveProfile(
    patch: Partial<ServerProfile> & { id?: string },
    makeActive = false
  ): Promise<ServerProfile> {
    this.reloadFromDiskIfNeeded();
    const currentEffectiveId = this.getEffectiveActiveId();
    const targetId = patch.id || currentEffectiveId;
    let existing = this.profiles.find((p) => p.id === targetId);
    if (!existing) {
      existing = this.profiles[0];
    }

    const nextEngine =
      patch.engine !== undefined
        ? normalizeEngineType(patch.engine)
        : normalizeEngineType(existing.engine);
    const engineChanged = nextEngine !== normalizeEngineType(existing.engine);
    const rawCliPath =
      patch.remoteClaudePath !== undefined
        ? patch.remoteClaudePath.trim()
        : existing.remoteClaudePath;
    const nextCliPath = resolveRemoteCliPath({
      engine: nextEngine,
      remoteClaudePath: rawCliPath,
    });

    const updated: ServerProfile = {
      id: existing.id,
      name:
        patch.name !== undefined
          ? patch.name.trim() || existing.name
          : existing.name,
      engine: nextEngine,
      sshHost:
        patch.sshHost !== undefined ? patch.sshHost.trim() : existing.sshHost,
      sshUser:
        patch.sshUser !== undefined
          ? patch.sshUser.trim() || "ubuntu"
          : existing.sshUser,
      sshPort:
        patch.sshPort !== undefined
          ? Number(patch.sshPort) || 22
          : existing.sshPort,
      sshKeyPath:
        patch.sshKeyPath !== undefined
          ? patch.sshKeyPath.trim()
          : existing.sshKeyPath,
      sshProxy:
        patch.sshProxy !== undefined
          ? patch.sshProxy.trim() || "auto"
          : existing.sshProxy,
      remotePort:
        patch.remotePort !== undefined
          ? Number(patch.remotePort) || 7676
          : existing.remotePort,
      remoteClaudePath: nextCliPath,
      model:
        patch.model !== undefined
          ? patch.model.trim()
          : engineChanged
            ? ""
            : existing.model,
    };

    const idx = this.profiles.findIndex((p) => p.id === existing!.id);
    this.profiles[idx] = updated;

    const switched = makeActive && currentEffectiveId !== updated.id;
    if (makeActive) {
      this.windowProfileId = updated.id;
      this.defaultActiveProfileId = updated.id;
      await this.workspaceState?.update(WINDOW_PROFILE_STATE_KEY, updated.id);
    }
    this.persist();

    if (switched) {
      this.changeEmitter.fire(this.getActiveProfile());
    }
    return { ...updated };
  }

  /**
   * 导入或更新来自加密分享包的服务器档案：
   * - 若当前仅有 1 个未填写的空白默认档案，则直接覆盖填充；
   * - 若已存在同 IP + 同用户 + 同端口档案，则原地更新；
   * - 否则新建档案并在当前窗口激活。
   */
  public async upsertImportedProfile(
    data: Omit<ServerProfile, "id">,
    makeActive = true
  ): Promise<{ profile: ServerProfile; action: "created" | "updated" }> {
    this.reloadFromDiskIfNeeded();
    const cleanHost = data.sshHost.trim().toLowerCase();
    const cleanUser = (data.sshUser.trim() || "ubuntu").toLowerCase();
    const cleanPort = Number(data.sshPort) || 22;
    const cleanRemotePort = Number(data.remotePort) || 7676;

    const singleEmpty =
      this.profiles.length === 1 &&
      !this.profiles[0].sshHost.trim() &&
      !this.profiles[0].sshKeyPath.trim()
        ? this.profiles[0]
        : undefined;

    const sameTarget =
      singleEmpty ??
      this.profiles.find(
        (p) =>
          p.sshHost.trim().toLowerCase() === cleanHost &&
          (p.sshUser.trim() || "ubuntu").toLowerCase() === cleanUser &&
          (Number(p.sshPort) || 22) === cleanPort &&
          (Number(p.remotePort) || 7676) === cleanRemotePort
      );

    if (sameTarget) {
      const updated = await this.saveProfile(
        {
          id: sameTarget.id,
          ...data,
        },
        makeActive
      );
      return { profile: updated, action: singleEmpty ? "created" : "updated" };
    }

    const created = await this.createProfile(data.name, {
      makeActive: false,
      engine: data.engine,
      sshHost: data.sshHost,
    });
    const updated = await this.saveProfile(
      {
        id: created.id,
        ...data,
      },
      makeActive
    );
    return { profile: updated, action: "created" };
  }

  /** 切换当前窗口使用的 VPS 档案（仅作用于本窗口，不影响其他已打开的 VS Code 窗口） */
  public async switchProfile(profileId: string): Promise<ServerProfile | undefined> {
    this.reloadFromDiskIfNeeded();
    const target = this.profiles.find((p) => p.id === profileId);
    if (!target) {
      return undefined;
    }
    const prevId = this.getEffectiveActiveId();
    const changed = prevId !== target.id;
    this.windowProfileId = target.id;
    this.defaultActiveProfileId = target.id;
    await this.workspaceState?.update(WINDOW_PROFILE_STATE_KEY, target.id);
    this.persist();
    if (changed) {
      this.changeEmitter.fire(this.getActiveProfile());
    }
    return { ...target };
  }

  /** 用云端下发的唯一账号配置替换本地档案，若同主机已存在则保留原 ID 以无缝继承历史会话 */
  public async replaceWithSingleCloudProfile(
    data: Omit<ServerProfile, "id">
  ): Promise<ServerProfile> {
    this.reloadFromDiskIfNeeded();
    const cleanHost = data.sshHost.trim();
    const matchedExisting = this.profiles.find(
      (p) => p.sshHost.trim().toLowerCase() === cleanHost.toLowerCase()
    );
    const keepId = matchedExisting?.id || this.profiles[0]?.id || "cloud_active";
    const eng = normalizeEngineType(data.engine);
    const single: ServerProfile = {
      id: keepId,
      name: data.name.trim() || "云端账号",
      engine: eng,
      sshHost: data.sshHost.trim(),
      sshUser: data.sshUser.trim() || "ubuntu",
      sshPort: Number(data.sshPort) || 22,
      sshKeyPath: data.sshKeyPath.trim(),
      sshProxy: data.sshProxy.trim() || "auto",
      remotePort: Number(data.remotePort) || 7676,
      remoteClaudePath: resolveRemoteCliPath({
        engine: eng,
        remoteClaudePath: data.remoteClaudePath,
      }),
      model: (data.model || "").trim(),
    };
    this.profiles = [single];
    this.defaultActiveProfileId = single.id;
    this.windowProfileId = single.id;
    await this.workspaceState?.update(WINDOW_PROFILE_STATE_KEY, single.id);
    this.persist();
    this.changeEmitter.fire({ ...single });
    return { ...single };
  }

  /** 退出登录并清空本地所有服务器连接参数 */
  public async resetToLoggedOut(): Promise<void> {
    const blank: ServerProfile = {
      id: "default",
      name: "未登录",
      engine: "claude",
      sshHost: "",
      sshUser: "ubuntu",
      sshPort: 22,
      sshKeyPath: "",
      sshProxy: "auto",
      remotePort: 7676,
      remoteClaudePath: "claude",
      model: "",
    };
    this.profiles = [blank];
    this.defaultActiveProfileId = blank.id;
    this.windowProfileId = blank.id;
    await this.workspaceState?.update(WINDOW_PROFILE_STATE_KEY, blank.id);
    this.persist();
    this.changeEmitter.fire({ ...blank });
  }

  /** 删除指定档案（至少保留 1 个） */
  public async deleteProfile(
    profileId: string
  ): Promise<{ ok: boolean; active: ServerProfile; message: string }> {
    this.reloadFromDiskIfNeeded();
    if (this.profiles.length <= 1) {
      return {
        ok: false,
        active: this.getActiveProfile(),
        message: "至少需要保留 1 个服务器档案。",
      };
    }
    const removed = this.profiles.find((p) => p.id === profileId);
    if (!removed) {
      return {
        ok: false,
        active: this.getActiveProfile(),
        message: "未找到要删除的服务器档案。",
      };
    }

    const wasWindowActive = this.getEffectiveActiveId() === profileId;
    this.profiles = this.profiles.filter((p) => p.id !== profileId);
    if (this.defaultActiveProfileId === profileId) {
      this.defaultActiveProfileId = this.profiles[0].id;
    }
    if (wasWindowActive) {
      this.windowProfileId = this.profiles[0].id;
      await this.workspaceState?.update(WINDOW_PROFILE_STATE_KEY, this.windowProfileId);
    }
    this.persist();

    const active = this.getActiveProfile();
    if (wasWindowActive) {
      this.changeEmitter.fire(active);
    }
    return {
      ok: true,
      active,
      message: `已删除服务器档案「${removed.name}」。`,
    };
  }

  private loadOrBootstrap(): void {
    try {
      if (fs.existsSync(PROFILES_FILE)) {
        const stat = fs.statSync(PROFILES_FILE);
        const raw = fs.readFileSync(PROFILES_FILE, "utf8");
        const parsed = JSON.parse(raw) as ProfilesFileData;
        if (parsed && Array.isArray(parsed.profiles) && parsed.profiles.length > 0) {
          this.profiles = parsed.profiles.map((p) => {
            const eng = normalizeEngineType(p.engine);
            return {
              ...p,
              engine: eng,
              remoteClaudePath: resolveRemoteCliPath({
                engine: eng,
                remoteClaudePath: p.remoteClaudePath,
              }),
            };
          });
          this.defaultActiveProfileId = parsed.activeProfileId || this.profiles[0].id;
          if (!this.profiles.some((p) => p.id === this.defaultActiveProfileId)) {
            this.defaultActiveProfileId = this.profiles[0].id;
          }
          this.lastLoadedMtimeMs = stat.mtimeMs;
          return;
        }
      }
    } catch {
      // 文件损坏时回退从当前 VS Code 设置引导
    }

    const cfg: BridgeConfig = getBridgeConfig();
    const initialEngine = normalizeEngineType(cfg.engine);
    const initial: ServerProfile = {
      id: "default",
      name: cfg.sshHost ? "主力服务器" : "默认服务器",
      engine: initialEngine,
      sshHost: cfg.sshHost,
      sshUser: cfg.sshUser || "ubuntu",
      sshPort: cfg.sshPort || 22,
      sshKeyPath: cfg.sshKeyPath,
      sshProxy: cfg.sshProxy || "auto",
      remotePort: cfg.remotePort || 7676,
      remoteClaudePath: resolveRemoteCliPath(cfg),
      model: cfg.model || "",
    };
    this.profiles = [initial];
    this.defaultActiveProfileId = initial.id;
    this.persist();
  }

  private persist(): void {
    const payload: ProfilesFileData = {
      version: 1,
      activeProfileId: this.defaultActiveProfileId,
      profiles: this.profiles,
    };
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = `${PROFILES_FILE}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf8");
      fs.renameSync(tmp, PROFILES_FILE);
      this.lastLoadedMtimeMs = fs.statSync(PROFILES_FILE).mtimeMs;
    } catch {
      // 忽略写入异常
    }
  }

  public dispose(): void {
    setActiveProfileResolver(() => undefined);
    this.changeEmitter.dispose();
  }
}
