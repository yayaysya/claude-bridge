/**
 * 插件内置工作区 MCP 服务（替代外部 DevSpace CLI）
 *
 * 模块职责：
 * 1. 通过本地 MCP 网关 `/mcp/devspace` 提供标准 MCP 工具：
 *    open_workspace、read、edit、write、bash、show_changes；
 * 2. 完整保留“远程跑 AI（纯净服务器 IP）+ SSH 反向隧道 + 本地执行 MCP”的隔离架构，
 *    同时彻底消除安装 Node.js、外部 devspace 与手动 /mcp 网页输密码授权的门槛；
 * 3. 所有文件读写与命令执行严格限定在当前 VS Code 打开的工作区（及兼容历史 allowedRoots）内。
 */

import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFile } from "child_process";
import * as vscode from "vscode";
import { expandHomePath, getActiveWorkspacePath } from "./config";

export const BUILTIN_WORKSPACE_MCP_NAME = "devspace";

const MAX_READ_CHARS = 40_000;
const MAX_BASH_OUTPUT_CHARS = 32_000;
const DEFAULT_BASH_TIMEOUT_MS = 60_000;
const MAX_BASH_TIMEOUT_MS = 180_000;

/** 记录 open_workspace 分配的 workspaceId -> 本机真实路径映射 */
const openedWorkspaces = new Map<string, string>();

/** 读取本机允许访问的所有工作区根目录（VS Code 已打开文件夹 + 兼容旧 ~/.devspace/config.jsonc） */
function getAllowedRoots(): string[] {
  const roots = new Set<string>();
  const folders = vscode.workspace.workspaceFolders ?? [];
  for (const folder of folders) {
    const raw = folder.uri.fsPath;
    if (!raw) continue;
    try {
      roots.add(fs.realpathSync(raw));
    } catch {
      roots.add(path.resolve(raw));
    }
  }

  const activeWs = getActiveWorkspacePath();
  if (activeWs) {
    try {
      roots.add(fs.realpathSync(activeWs));
    } catch {
      roots.add(path.resolve(activeWs));
    }
  }

  // 兼容已有 ~/.devspace/config.jsonc 中配置的 allowedRoots
  const devspaceCfg = path.join(os.homedir(), ".devspace", "config.jsonc");
  if (fs.existsSync(devspaceCfg)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(devspaceCfg, "utf8")) as Record<string, unknown>;
      const ws = parsed.workspaces as Record<string, unknown> | undefined;
      if (Array.isArray(ws?.allowedRoots)) {
        for (const item of ws.allowedRoots) {
          const expanded = expandHomePath(String(item || "").trim());
          if (!expanded) continue;
          try {
            roots.add(fs.realpathSync(expanded));
          } catch {
            roots.add(path.resolve(expanded));
          }
        }
      }
    } catch {
      // 忽略无效旧配置
    }
  }

  return Array.from(roots);
}

/** 校验候选路径是否位于允许的工作区根目录下（支持尚不存在的新建文件路径） */
function isInsideAllowedRoots(candidatePath: string, allowedRoots: string[]): boolean {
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

  for (const root of allowedRoots) {
    if (resolvedCandidate === root || resolvedCandidate.startsWith(root + path.sep)) {
      return true;
    }
  }
  return false;
}

/** 解析工作区根目录（优先 workspaceId / path / cwd，缺省取当前 VS Code 主工作区） */
function resolveWorkspaceDir(args: Record<string, unknown>): { ok: true; dir: string; roots: string[] } | { ok: false; error: string } {
  const roots = getAllowedRoots();
  if (roots.length === 0) {
    return { ok: false, error: "当前 VS Code 未打开任何本地工作区文件夹，请先打开项目目录。" };
  }

  const wsId = typeof args.workspaceId === "string" ? args.workspaceId.trim() : "";
  const rawCandidate =
    (wsId && openedWorkspaces.get(wsId)) ||
    (typeof args.cwd === "string" && args.cwd.trim()) ||
    (typeof args.workspace === "string" && args.workspace.trim()) ||
    (typeof args.root === "string" && args.root.trim()) ||
    roots[0];

  const expanded = expandHomePath(rawCandidate);
  const resolved = path.resolve(expanded);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    return { ok: false, error: `工作区目录不存在: ${resolved}` };
  }
  if (!isInsideAllowedRoots(resolved, roots)) {
    return {
      ok: false,
      error: `安全拦截：目录 '${resolved}' 不在当前允许的工作区范围内 (${roots.join(", ")})。`,
    };
  }
  return { ok: true, dir: fs.realpathSync(resolved), roots };
}

/** 解析并校验目标文件路径 */
function resolveSafeFilePath(
  args: Record<string, unknown>
): { ok: true; filePath: string; workspaceDir: string } | { ok: false; error: string } {
  const wsRes = resolveWorkspaceDir(args);
  if (!wsRes.ok) {
    return wsRes;
  }

  const rawPath = String(args.path ?? args.file_path ?? args.filePath ?? "").trim();
  if (!rawPath) {
    return { ok: false, error: "缺少必要参数: path" };
  }

  const expanded = expandHomePath(rawPath);
  const target = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(wsRes.dir, expanded);

  if (!isInsideAllowedRoots(target, wsRes.roots)) {
    return {
      ok: false,
      error: `安全拦截：文件 '${target}' 超出允许的工作区范围 (${wsRes.roots.join(", ")})。`,
    };
  }
  return { ok: true, filePath: target, workspaceDir: wsRes.dir };
}

/** 执行 open_workspace 工具 */
function executeOpenWorkspace(args: Record<string, unknown>): string {
  const rawPath = String(args.path ?? args.workspace ?? args.cwd ?? "").trim();
  const wsRes = resolveWorkspaceDir(rawPath ? { cwd: rawPath } : args);
  if (!wsRes.ok) {
    throw new Error(wsRes.error);
  }
  const wsId = `ws_${crypto.createHash("sha256").update(wsRes.dir).digest("hex").slice(0, 10)}`;
  openedWorkspaces.set(wsId, wsRes.dir);
  return JSON.stringify(
    {
      workspaceId: wsId,
      path: wsRes.dir,
      allowedRoots: wsRes.roots,
      status: "ready",
    },
    null,
    2
  );
}

/** 执行 read 工具（带行号与体积上限保护） */
function executeRead(args: Record<string, unknown>): string {
  const target = resolveSafeFilePath(args);
  if (!target.ok) {
    throw new Error(target.error);
  }
  if (!fs.existsSync(target.filePath)) {
    throw new Error(`文件不存在: ${target.filePath}`);
  }
  const stat = fs.statSync(target.filePath);
  if (stat.isDirectory()) {
    const entries = fs.readdirSync(target.filePath, { withFileTypes: true }).slice(0, 200);
    return entries.map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).join("\n") || "(空目录)";
  }

  const raw = fs.readFileSync(target.filePath, "utf8");
  const lines = raw.split(/\r?\n/);
  const totalLines = lines.length;

  const rawOffset = Number(args.offset ?? args.start_line ?? args.startLine ?? 1);
  const startLine = Number.isFinite(rawOffset) && rawOffset >= 1 ? Math.floor(rawOffset) : 1;

  const rawLimit = Number(args.limit ?? args.max_lines ?? 0);
  const rawEnd = Number(args.end_line ?? args.endLine ?? 0);
  let endLine = totalLines;
  if (Number.isFinite(rawEnd) && rawEnd >= startLine) {
    endLine = Math.min(totalLines, Math.floor(rawEnd));
  } else if (Number.isFinite(rawLimit) && rawLimit > 0) {
    endLine = Math.min(totalLines, startLine + Math.floor(rawLimit) - 1);
  } else {
    endLine = Math.min(totalLines, startLine + 400 - 1);
  }

  const out: string[] = [];
  let charCount = 0;
  let truncated = false;
  for (let i = startLine; i <= endLine; i++) {
    const lineText = `${i}: ${lines[i - 1] ?? ""}`;
    if (charCount + lineText.length + 1 > MAX_READ_CHARS) {
      truncated = true;
      break;
    }
    out.push(lineText);
    charCount += lineText.length + 1;
  }

  const header = `File: ${target.filePath} (lines ${startLine}-${startLine + out.length - 1} of ${totalLines})`;
  const suffix =
    truncated || endLine < totalLines
      ? `\n... [truncated; use offset=${startLine + out.length} to read more]`
      : "";
  return `${header}\n${out.join("\n")}${suffix}`;
}

/** 执行 edit 工具（精准字符串替换） */
function executeEdit(args: Record<string, unknown>): string {
  const target = resolveSafeFilePath(args);
  if (!target.ok) {
    throw new Error(target.error);
  }
  if (!fs.existsSync(target.filePath)) {
    throw new Error(`文件不存在: ${target.filePath}`);
  }

  const oldText = String(args.old_string ?? args.oldString ?? args.old_text ?? args.target ?? "");
  const newText = String(args.new_string ?? args.newString ?? args.new_text ?? args.replacement ?? "");
  const replaceAll = Boolean(args.replace_all ?? args.replaceAll ?? false);

  if (!oldText) {
    throw new Error("缺少必要参数: old_string（要替换的原始文本）");
  }

  const content = fs.readFileSync(target.filePath, "utf8");
  const count = content.split(oldText).length - 1;
  if (count === 0) {
    throw new Error(`未在文件中找到匹配文本，请先读取最新内容确认缩进和上下文: ${target.filePath}`);
  }
  if (count > 1 && !replaceAll) {
    throw new Error(
      `匹配到 ${count} 处相同文本，请补充更多上下文确保唯一匹配，或设置 replace_all=true。`
    );
  }

  const updated = replaceAll
    ? content.split(oldText).join(newText)
    : content.replace(oldText, () => newText);

  fs.writeFileSync(target.filePath, updated, "utf8");
  return `Edited ${target.filePath} (${replaceAll ? count : 1} replacement${count > 1 && replaceAll ? "s" : ""}).`;
}

/** 执行 write 工具（创建或覆写本地文件） */
function executeWrite(args: Record<string, unknown>): string {
  const target = resolveSafeFilePath(args);
  if (!target.ok) {
    throw new Error(target.error);
  }
  if (typeof args.content !== "string") {
    throw new Error("缺少必要参数: content（字符串）");
  }

  fs.mkdirSync(path.dirname(target.filePath), { recursive: true });
  fs.writeFileSync(target.filePath, args.content, "utf8");
  const bytes = Buffer.byteLength(args.content, "utf8");
  return `Wrote ${bytes} bytes to ${target.filePath}.`;
}

/** 截断过长的命令输出，保护模型上下文 */
function capOutput(text: string, limit: number): string {
  if (text.length <= limit) {
    return text;
  }
  const head = text.slice(0, Math.floor(limit * 0.7));
  const tail = text.slice(-Math.floor(limit * 0.25));
  return `${head}\n... [truncated ${text.length - head.length - tail.length} chars] ...\n${tail}`;
}

/** 执行 bash 工具（在允许的本地工作区目录运行命令） */
function executeBash(args: Record<string, unknown>): Promise<string> {
  const wsRes = resolveWorkspaceDir(args);
  if (!wsRes.ok) {
    return Promise.reject(new Error(wsRes.error));
  }

  const command = String(args.command ?? args.cmd ?? "").trim();
  if (!command) {
    return Promise.reject(new Error("缺少必要参数: command"));
  }

  const rawTimeout = Number(args.timeout_ms ?? args.timeoutMs ?? args.timeout ?? DEFAULT_BASH_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
    ? Math.min(MAX_BASH_TIMEOUT_MS, Math.max(1000, Math.floor(rawTimeout)))
    : DEFAULT_BASH_TIMEOUT_MS;

  const isWin = process.platform === "win32";
  const bin = isWin ? "cmd.exe" : "bash";
  const binArgs = isWin ? ["/d", "/s", "/c", command] : ["-lc", command];

  return new Promise((resolve) => {
    execFile(
      bin,
      binArgs,
      {
        cwd: wsRes.dir,
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        env: process.env,
      },
      (err, stdout, stderr) => {
        const outPart = (stdout ?? "").trimEnd();
        const errPart = (stderr ?? "").trimEnd();
        const combined = [
          outPart,
          errPart ? `[stderr]\n${errPart}` : "",
        ]
          .filter(Boolean)
          .join("\n");

        const exitCode =
          err && typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === "number"
            ? (err as unknown as { code: number }).code
            : err
              ? 1
              : 0;
        const statusLine = err?.killed
          ? `[exit=timeout (${timeoutMs}ms)]`
          : `[exit=${exitCode}]`;
        resolve(`${statusLine}\n${capOutput(combined || "(无输出)", MAX_BASH_OUTPUT_CHARS)}`);
      }
    );
  });
}

/** 执行 show_changes 工具（查看当前工作区 Git 改动摘要） */
function executeShowChanges(args: Record<string, unknown>): Promise<string> {
  const wsRes = resolveWorkspaceDir(args);
  if (!wsRes.ok) {
    return Promise.reject(new Error(wsRes.error));
  }
  const includeDiff = Boolean(args.include_diff ?? args.diff ?? false);
  const cmd = includeDiff
    ? "git status --short && echo '---' && git diff --stat && echo '---' && git diff"
    : "git status --short && echo '---' && git diff --stat";
  return executeBash({ cwd: wsRes.dir, command: cmd, timeout_ms: 15_000 });
}

const WORKSPACE_TOOLS_SCHEMA = [
  {
    name: "open_workspace",
    description: "Open or inspect a local workspace directory and return its workspaceId and path.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Optional local workspace directory path (defaults to active VS Code workspace)." },
      },
    },
  },
  {
    name: "read",
    description: "Read a local file with line numbers (or list a directory). Always scoped to allowed local workspace roots.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute or workspace-relative file path." },
        offset: { type: "number", description: "1-based starting line number (default 1)." },
        limit: { type: "number", description: "Maximum number of lines to read (default 400)." },
        workspaceId: { type: "string", description: "Optional workspaceId returned by open_workspace." },
        cwd: { type: "string", description: "Optional workspace directory." },
      },
      required: ["path"],
    },
  },
  {
    name: "edit",
    description: "Replace exact text in a local file. Fails if old_string is missing or ambiguous unless replace_all is true.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute or workspace-relative file path." },
        old_string: { type: "string", description: "Exact existing text to replace." },
        new_string: { type: "string", description: "Replacement text." },
        replace_all: { type: "boolean", description: "Replace all occurrences (default false)." },
        workspaceId: { type: "string", description: "Optional workspaceId." },
        cwd: { type: "string", description: "Optional workspace directory." },
      },
      required: ["path", "old_string", "new_string"],
    },
  },
  {
    name: "write",
    description: "Create or overwrite a local file with the given UTF-8 content.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute or workspace-relative file path." },
        content: { type: "string", description: "Full file content to write." },
        workspaceId: { type: "string", description: "Optional workspaceId." },
        cwd: { type: "string", description: "Optional workspace directory." },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "bash",
    description: "Run a shell command in the local workspace directory (build, test, git, etc.).",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to execute." },
        cwd: { type: "string", description: "Optional working directory inside allowed workspace roots." },
        workspaceId: { type: "string", description: "Optional workspaceId." },
        timeout_ms: { type: "number", description: "Timeout in milliseconds (default 60000, max 180000)." },
      },
      required: ["command"],
    },
  },
  {
    name: "show_changes",
    description: "Show git status and diff summary for the local workspace.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Optional workspace directory." },
        workspaceId: { type: "string", description: "Optional workspaceId." },
        include_diff: { type: "boolean", description: "Include full unified diff output (default false)." },
      },
    },
  },
];

/** 处理发往 /mcp/devspace 的 JSON-RPC 2.0 请求 */
export async function handleBuiltinWorkspaceMcpRpc(
  msg: Record<string, unknown>
): Promise<Record<string, unknown> | undefined> {
  const method = String(msg.method ?? "");
  const hasId = msg.id !== undefined && msg.id !== null;

  if (method.startsWith("notifications/")) {
    return undefined;
  }

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: BUILTIN_WORKSPACE_MCP_NAME, version: "1.0.0" },
      },
    };
  }

  if (method === "ping") {
    return hasId ? { jsonrpc: "2.0", id: msg.id, result: {} } : undefined;
  }

  if (method === "resources/list") {
    return { jsonrpc: "2.0", id: msg.id, result: { resources: [] } };
  }

  if (method === "prompts/list") {
    return { jsonrpc: "2.0", id: msg.id, result: { prompts: [] } };
  }

  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id: msg.id,
      result: { tools: WORKSPACE_TOOLS_SCHEMA },
    };
  }

  if (method === "tools/call") {
    const params = (msg.params as Record<string, unknown> | undefined) ?? {};
    const toolName = String(params.name ?? "");
    const toolArgs = (params.arguments as Record<string, unknown> | undefined) ?? {};

    try {
      let text: string;
      if (toolName === "open_workspace") {
        text = executeOpenWorkspace(toolArgs);
      } else if (toolName === "read") {
        text = executeRead(toolArgs);
      } else if (toolName === "edit") {
        text = executeEdit(toolArgs);
      } else if (toolName === "write") {
        text = executeWrite(toolArgs);
      } else if (toolName === "bash") {
        text = await executeBash(toolArgs);
      } else if (toolName === "show_changes") {
        text = await executeShowChanges(toolArgs);
      } else {
        return {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            isError: true,
            content: [{ type: "text", text: `Unknown tool: ${toolName}` }],
          },
        };
      }

      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text }] },
      };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: `Tool error: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        },
      };
    }
  }

  if (!hasId) {
    return undefined;
  }
  return {
    jsonrpc: "2.0",
    id: msg.id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}
