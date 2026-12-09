import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { spawn } from "child_process";
import * as vscode from "vscode";
import {
  BridgeConfig,
  buildBaseSshArgs,
  expandHomePath,
  getRemoteRulesPath,
  normalizeEngineType,
} from "./config";

import { buildRoutingBlock, ROUTING_MARKER_START, ROUTING_MARKER_END } from "./routingRules";

const MARKER_START = "<!-- EC2-CLAUDE-BRIDGE:LOCAL-RULES:START -->";
const MARKER_END = "<!-- EC2-CLAUDE-BRIDGE:LOCAL-RULES:END -->";

export interface RulesSyncResult {
  ok: boolean;
  skippedUnchanged?: boolean;
  files: string[];
  bytes: number;
  message: string;
}

const RULES_HASH_STORAGE_KEY = "claudeBridge.lastSyncedRulesHash.v1";

/**
 * 本地 CLAUDE.md 规则同步器
 * 使用起止标记区块无损合并到远程 ~/.claude/CLAUDE.md，
 * 并通过 globalState 持久化内容指纹，重启 VS Code 后内容无变化也不重复传输。
 */
export class RulesSyncManager {
  constructor(
    private readonly output: { appendLine(value: string): void },
    private readonly state: vscode.Memento
  ) {}

  /** 读取本地配置的所有规则文件并同步至远程 ~/.claude/CLAUDE.md */
  public async sync(
    cfg: BridgeConfig,
    options?: { force?: boolean; includeLocal?: boolean }
  ): Promise<RulesSyncResult> {
    if (!cfg.sshHost || !cfg.sshUser || !cfg.sshKeyPath) {
      return {
        ok: false,
        files: [],
        bytes: 0,
        message: "SSH 连接信息尚未配置完成，无法同步规则。",
      };
    }

    const configuredPaths =
      cfg.localClaudeMdPaths.length > 0
        ? cfg.localClaudeMdPaths
        : ["~/.claude/CLAUDE.md"];

    const existingFiles: Array<{ filePath: string; content: string }> = [];
    for (const rawPath of options?.includeLocal === false ? [] : configuredPaths) {
      const resolved = expandHomePath(rawPath);
      if (!resolved || !fs.existsSync(resolved)) {
        continue;
      }
      try {
        const stat = fs.statSync(resolved);
        if (!stat.isFile()) {
          continue;
        }
        const text = fs.readFileSync(resolved, "utf8").trim();
        if (text) {
          existingFiles.push({ filePath: resolved, content: text });
        }
      } catch (err) {
        this.output.appendLine(`[RulesSync] 读取失败 ${resolved}: ${String(err)}`);
      }
    }

    const mergedBody = existingFiles
      .map((item) => {
        if (existingFiles.length === 1) {
          return item.content;
        }
        return `<!-- source: ${path.basename(item.filePath)} -->\n${item.content}`;
      })
      .join("\n\n---\n\n");

    const engine = normalizeEngineType(cfg.engine);
    const remoteRulePath = getRemoteRulesPath(engine);
    const routingBlock = buildRoutingBlock();
    const hash = crypto
      .createHash("sha256")
      .update(`${engine}:${cfg.sshHost}:${cfg.sshPort}:${cfg.sshUser}:${remoteRulePath}\n${routingBlock}\n${mergedBody}`)
      .digest("hex");

    // 指纹按远端目标分开保存，多个窗口连不同服务器时互不覆盖
    const hashStorageKey = `${RULES_HASH_STORAGE_KEY}:${engine}:${cfg.sshHost}:${cfg.sshPort}:${cfg.sshUser}`;
    const savedHash = this.state.get<string>(hashStorageKey);
    if (!options?.force && savedHash === hash) {
      return {
        ok: true,
        skippedUnchanged: true,
        files: existingFiles.map((f) => f.filePath),
        bytes: Buffer.byteLength(routingBlock + mergedBody, "utf8"),
        message: "本地规则文件无变化，已跳过重复同步。",
      };
    }

    const payload = JSON.stringify({
      targetPath: remoteRulePath,
      markerStart: MARKER_START,
      markerEnd: MARKER_END,
      routingBlock,
      routingStart: ROUTING_MARKER_START,
      routingEnd: ROUTING_MARKER_END,
      localRules: mergedBody,
    });

    // 在远程使用 python3 安全做标记区块合并，避免 shell 转义问题
    const remoteScript = `python3 -c '
import json, os, sys
data = json.load(sys.stdin)
target = os.path.expanduser(data["targetPath"])
os.makedirs(os.path.dirname(target), exist_ok=True)
existing = ""
if os.path.exists(target):
    with open(target, encoding="utf-8", newline="") as f:
        existing = f.read()

def merge(text, start, end, block, prepend):
    left = text.find(start)
    right = text.find(end)
    if left >= 0 or right >= 0:
        if left < 0 or right < left:
            sys.exit("Incomplete rule markers: " + start)
        return text[:left] + block + text[right + len(end):]
    if prepend:
        return block + "\\n\\n" + text
    return text + "\\n\\n" + block + "\\n"

updated = merge(existing, data["routingStart"], data["routingEnd"], data["routingBlock"], True)
if data["localRules"]:
    start, end = data["markerStart"], data["markerEnd"]
    block = "\\n".join([start, data["localRules"], end])
    updated = merge(updated, start, end, block, False)
if updated != existing:
    with open(target, "w", encoding="utf-8", newline="") as f:
        f.write(updated)
'`;

    const sshArgs = [
      ...buildBaseSshArgs(cfg, { batchMode: true }),
      `${cfg.sshUser}@${cfg.sshHost}`,
      remoteScript,
    ];

    this.output.appendLine(
      `[RulesSync] 正在同步 ${existingFiles.length} 个本地规则文件到远程 ${remoteRulePath}`
    );

    const execResult = await new Promise<{
      code: number | null;
      stdout: string;
      stderr: string;
    }>((resolve) => {
      const child = spawn("ssh", sshArgs, { stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (buf: Buffer) => {
        stdout += buf.toString("utf8");
      });
      child.stderr?.on("data", (buf: Buffer) => {
        stderr += buf.toString("utf8");
      });
      child.on("error", (err) => {
        resolve({ code: -1, stdout, stderr: err.message });
      });
      child.on("close", (code) => {
        resolve({ code, stdout, stderr });
      });
      child.stdin?.write(payload, "utf8");
      child.stdin?.end();
    });

    if (execResult.code !== 0) {
      const errMsg = execResult.stderr.trim() || `SSH 退出码 ${execResult.code}`;
      this.output.appendLine(`[RulesSync] 同步失败: ${errMsg}`);
      return {
        ok: false,
        files: existingFiles.map((f) => f.filePath),
        bytes: 0,
        message: `同步本地规则失败：${errMsg}`,
      };
    }

    await this.state.update(hashStorageKey, hash);
    const totalBytes = Buffer.byteLength(routingBlock + mergedBody, "utf8");
    const fileNames = existingFiles.map((f) => path.basename(f.filePath)).join(", ");
    this.output.appendLine(
      `[RulesSync] 同步成功: ${fileNames} (${totalBytes} bytes)`
    );
    return {
      ok: true,
      files: existingFiles.map((f) => f.filePath),
      bytes: totalBytes,
      message: `已同步路由规则${fileNames ? "及 " + fileNames : ""}（${totalBytes} 字节）到远程 ${remoteRulePath}`,
    };
  }
}
