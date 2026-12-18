/**
 * 本机多窗口工作区白名单共享模块
 *
 * 模块职责：
 * 1. 每个 VS Code 窗口在 `~/.claude-bridge/active-workspaces/win-<pid>.json` 登记自己当前打开的工作区目录，
 *    避免多窗口复用同一条 SSH 隧道时，远端 MCP 请求落到另一窗口后误报越界；
 * 2. 统一为内置 `ddn-fast` 与 `devspace` MCP 提供允许访问的目录集合及路径越界校验；
 * 3. 读取时自动清理已退出窗口遗留的僵尸登记文件，窗口关闭时立即删除自身登记文件。
 */

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { expandHomePath, getActiveWorkspacePath } from "./config";

const DEFAULT_REGISTRY_DIR = path.join(os.homedir(), ".claude-bridge", "active-workspaces");
const DEFAULT_DEVSPACE_CONFIG = path.join(os.homedir(), ".devspace", "config.jsonc");

/** 单窗口持久化登记结构 */
interface WindowWorkspaceRecord {
  pid: number;
  roots: string[];
  updatedAt: number;
}

/** 读取共享白名单时的可选覆盖参数（主要供单元测试隔离文件系统与进程检测） */
export interface AllowedWorkspaceRootsOptions {
  registryDir?: string;
  devspaceConfigPath?: string;
  isPidAlive?: (pid: number) => boolean;
}

function normalizeRootPath(rawPath: string): string | undefined {
  const expanded = expandHomePath(rawPath.trim());
  if (!expanded) {
    return undefined;
  }
  try {
    return fs.realpathSync(expanded);
  } catch {
    return path.resolve(expanded);
  }
}

function isDefaultPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== "ESRCH";
  }
}

function getWindowRecordPath(pid: number, registryDir: string): string {
  return path.join(registryDir, `win-${pid}.json`);
}

/** 收集当前 VS Code 窗口已打开的所有工作区根目录 */
export function collectCurrentWindowRoots(): string[] {
  const roots = new Set<string>();
  const folders = vscode.workspace.workspaceFolders ?? [];
  for (const folder of folders) {
    const raw = folder.uri?.fsPath;
    if (!raw) continue;
    const normalized = normalizeRootPath(raw);
    if (normalized) {
      roots.add(normalized);
    }
  }

  const activeWs = getActiveWorkspacePath();
  if (activeWs) {
    const normalized = normalizeRootPath(activeWs);
    if (normalized) {
      roots.add(normalized);
    }
  }

  return Array.from(roots);
}

/** 将指定窗口的工作区列表原子写入本机共享目录；目录为空时清理该窗口登记 */
export function registerWindowWorkspaceRoots(
  roots: string[],
  pid: number = process.pid,
  registryDir: string = DEFAULT_REGISTRY_DIR
): void {
  const normalizedRoots = Array.from(
    new Set(
      roots
        .map((item) => normalizeRootPath(String(item || "")))
        .filter((item): item is string => Boolean(item))
    )
  );
  if (normalizedRoots.length === 0) {
    unregisterWindowWorkspaceRoots(pid, registryDir);
    return;
  }

  try {
    fs.mkdirSync(registryDir, { recursive: true });
    const record: WindowWorkspaceRecord = {
      pid,
      roots: normalizedRoots,
      updatedAt: Date.now(),
    };
    const targetPath = getWindowRecordPath(pid, registryDir);
    const tempPath = path.join(registryDir, `win-${pid}.${process.hrtime.bigint()}.tmp`);
    fs.writeFileSync(tempPath, JSON.stringify(record), { mode: 0o600 });
    fs.renameSync(tempPath, targetPath);
  } catch {
    // 忽略瞬时文件系统异常，不影响插件主流程
  }
}

/** 同步当前 VS Code 窗口打开的工作区到本机共享目录 */
export function syncCurrentWindowWorkspaceRoots(
  registryDir: string = DEFAULT_REGISTRY_DIR
): void {
  registerWindowWorkspaceRoots(collectCurrentWindowRoots(), process.pid, registryDir);
}

/** 窗口关闭或清空工作区时删除自身登记文件 */
export function unregisterWindowWorkspaceRoots(
  pid: number = process.pid,
  registryDir: string = DEFAULT_REGISTRY_DIR
): void {
  try {
    fs.unlinkSync(getWindowRecordPath(pid, registryDir));
  } catch {
    // 文件不存在或已清理时忽略
  }
}

/**
 * 读取本机所有允许访问的项目根目录：
 * 当前窗口工作区 + 本机其他存活 VS Code 窗口登记的工作区 + 兼容旧 ~/.devspace/config.jsonc
 */
export function getAllowedWorkspaceRoots(
  options?: AllowedWorkspaceRootsOptions
): string[] {
  const registryDir = options?.registryDir ?? DEFAULT_REGISTRY_DIR;
  const devspaceCfg = options?.devspaceConfigPath ?? DEFAULT_DEVSPACE_CONFIG;
  const checkPidAlive = options?.isPidAlive ?? isDefaultPidAlive;

  const roots = new Set<string>(collectCurrentWindowRoots());

  // 合并本机其他存活窗口登记的工作区，并顺手清理已退出进程的僵尸记录
  if (fs.existsSync(registryDir)) {
    try {
      const entries = fs.readdirSync(registryDir);
      for (const name of entries) {
        if (!/^win-\d+\.json$/.test(name)) {
          continue;
        }
        const filePath = path.join(registryDir, name);
        try {
          const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<WindowWorkspaceRecord>;
          const pid = Number(parsed.pid);
          if (!checkPidAlive(pid)) {
            try {
              fs.unlinkSync(filePath);
            } catch {
              // 忽略并发清理竞争
            }
            continue;
          }
          if (Array.isArray(parsed.roots)) {
            for (const item of parsed.roots) {
              const normalized = normalizeRootPath(String(item || ""));
              if (normalized) {
                roots.add(normalized);
              }
            }
          }
        } catch {
          // 忽略格式异常或写入中的文件
        }
      }
    } catch {
      // 忽略目录读取异常
    }
  }

  // 兼容旧版 ~/.devspace/config.jsonc 中配置的 allowedRoots
  if (fs.existsSync(devspaceCfg)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(devspaceCfg, "utf8")) as Record<string, unknown>;
      const ws = parsed.workspaces as Record<string, unknown> | undefined;
      if (Array.isArray(ws?.allowedRoots)) {
        for (const item of ws.allowedRoots) {
          const normalized = normalizeRootPath(String(item || ""));
          if (normalized) {
            roots.add(normalized);
          }
        }
      }
    } catch {
      // 忽略无效旧配置
    }
  }

  return Array.from(roots);
}

/** 校验候选路径是否位于允许的工作区根目录下（支持尚未创建的新建文件路径） */
export function isPathInsideAllowedRoots(
  candidatePath: string,
  allowedRoots: string[],
  platform: NodeJS.Platform = process.platform
): boolean {
  if (allowedRoots.length === 0) {
    return false;
  }

  let resolvedCandidate: string;
  if (fs.existsSync(candidatePath)) {
    try {
      resolvedCandidate = fs.realpathSync(candidatePath);
    } catch {
      resolvedCandidate = path.resolve(candidatePath);
    }
  } else {
    // 文件尚未创建时，向上找到最近存在的父目录解析真实路径，防符号链接越界
    let probe = path.resolve(candidatePath);
    const tail: string[] = [];
    while (!fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      tail.unshift(path.basename(probe));
      probe = parent;
    }
    try {
      resolvedCandidate = path.join(fs.realpathSync(probe), ...tail);
    } catch {
      resolvedCandidate = path.resolve(candidatePath);
    }
  }

  const caseInsensitive = platform === "win32";
  const candidateForCmp = caseInsensitive ? resolvedCandidate.toLowerCase() : resolvedCandidate;

  for (const root of allowedRoots) {
    const rootForCmp = caseInsensitive ? root.toLowerCase() : root;
    const prefix = rootForCmp.endsWith(path.sep) ? rootForCmp : rootForCmp + path.sep;
    if (candidateForCmp === rootForCmp || candidateForCmp.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}
