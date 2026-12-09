import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFile, spawnSync } from "child_process";
import { minimatch } from "minimatch";
import { expandHomePath, getActiveWorkspacePath, getVsCodeAppRoot } from "./config";

export const BUILTIN_FAST_MCP_NAME = "ddn-fast";

const MAX_TOTAL_READ_CHARS = 36_000;
const DEFAULT_CHARS_PER_FILE = 12_000;
const MAX_CHARS_PER_FILE = 24_000;
const MAX_TOTAL_SEARCH_CHARS = 32_000;

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  ".next",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  ".cache",
  ".vscode-test",
]);

const FALLBACK_FILE_LIMIT = 20_000;
const FALLBACK_NOTICE = `[fallback scan limited to ${FALLBACK_FILE_LIMIT} files, results may be incomplete]`;
let cachedRipgrep: string | null | undefined;

function resolveRipgrepPath(): string | undefined {
  if (cachedRipgrep === undefined) {
    const root = getVsCodeAppRoot();
    const binary = process.platform === "win32" ? "rg.exe" : "rg";
    const candidates = [
      path.join(root, "node_modules/@vscode/ripgrep/bin", binary),
      path.join(root, "node_modules.asar.unpacked/@vscode/ripgrep/bin", binary),
      path.join(root, "node_modules/@vscode/ripgrep-universal/bin", `${process.platform}-${process.arch}`, binary),
      "rg",
    ];
    cachedRipgrep = candidates.find(candidate =>
      spawnSync(candidate, ["--version"], { stdio: "ignore", timeout: 2000 }).status === 0
    ) ?? null;
  }
  return cachedRipgrep ?? undefined;
}

/** 当前使用的搜索程序说明，供网关启动时写入诊断日志 */
export function getSearchBackendLabel(): string {
  return resolveRipgrepPath() ?? "Node 备用扫描（结果可能不完整）";
}

/** 读取本机允许访问的项目根目录集合（DevSpace allowedRoots + 当前 VS Code 打开的工作区） */
function getAllowedRoots(): string[] {
  const roots = new Set<string>();
  const activeWs = getActiveWorkspacePath();
  if (activeWs) {
    try {
      roots.add(fs.realpathSync(activeWs));
    } catch {
      roots.add(path.resolve(activeWs));
    }
  }

  const devspaceCfg = path.join(os.homedir(), ".devspace", "config.jsonc");
  if (fs.existsSync(devspaceCfg)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(devspaceCfg, "utf8")) as Record<
        string,
         unknown
      >;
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
      // 忽略解析异常
    }
  }

  return Array.from(roots);
}

function isInsideAllowedRoots(candidatePath: string, allowedRoots: string[]): boolean {
  if (allowedRoots.length === 0) {
    return false;
  }
  let realCandidate: string;
  try {
    realCandidate = fs.realpathSync(candidatePath);
  } catch {
    realCandidate = path.resolve(candidatePath);
  }
  for (const root of allowedRoots) {
    if (
      realCandidate === root ||
      realCandidate.startsWith(root + path.sep)
    ) {
      return true;
    }
  }
  return false;
}

function resolveSafeCwd(rawCwd: unknown): { ok: true; cwd: string; roots: string[] } | { ok: false; error: string } {
  if (typeof rawCwd !== "string" || !rawCwd.trim()) {
    return { ok: false, error: "cwd is required" };
  }
  const roots = getAllowedRoots();
  const requested = expandHomePath(rawCwd.trim());
  const resolved = path.resolve(requested);
  if (!fs.existsSync(resolved)) {
    return { ok: false, error: `Workspace directory does not exist: ${resolved}` };
  }
  if (!isInsideAllowedRoots(resolved, roots)) {
    return {
      ok: false,
      error: `Access denied: '${resolved}' is outside allowed workspace roots (${roots.join(", ")}).`,
    };
  }
  return { ok: true, cwd: fs.realpathSync(resolved), roots };
}

function resolveSafeSubPath(
  baseCwd: string,
  subPath: string,
  roots: string[]
): string | undefined {
  const expanded = expandHomePath(subPath.trim());
  const target = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(baseCwd, expanded);
  if (!isInsideAllowedRoots(target, roots)) {
    return undefined;
  }
  return target;
}

/** 提取 C/C++/TS/JS/Python/Go/Rust/Markdown 的结构大纲与行号，方便先看全景再精读 */
function extractQuickOutline(lines: string[], ext: string): string {
  const out: string[] = [];
  const lowerExt = ext.toLowerCase();

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed) continue;

    if (lowerExt === ".md" || lowerExt === ".markdown") {
      if (/^#{1,4}\s+/.test(trimmed)) {
        out.push(`L${i + 1}: ${trimmed.slice(0, 120)}`);
      }
      continue;
    }

    // C / C++ 函数定义、结构体、枚举、关键宏
    if ([".c", ".h", ".cpp", ".hpp", ".cc", ".hh"].includes(lowerExt)) {
      if (
        /^(typedef\s+(struct|enum|union)|struct\s+\w+|enum\s+\w+|class\s+\w+|#define\s+[A-Z0-9_]{3,})/.test(trimmed) ||
        (!trimmed.startsWith("//") &&
          !trimmed.startsWith("/*") &&
          !trimmed.startsWith("*") &&
          !trimmed.startsWith("if") &&
          !trimmed.startsWith("for") &&
          !trimmed.startsWith("while") &&
          !trimmed.startsWith("switch") &&
          !trimmed.startsWith("return") &&
          raw === trimmed &&
          /^[A-Za-z_][\w\s*]+\s+[A-Za-z_]\w*\s*\([^;]*$/.test(trimmed))
      ) {
        out.push(`L${i + 1}: ${trimmed.slice(0, 120)}`);
      }
      continue;
    }

    // TS / JS / Python / Go / Rust / Java
    if (
      /^(export\s+)?(async\s+)?(function|class|interface|type|enum)\s+\w+/.test(trimmed) ||
      /^(public|private|protected)\s+(async\s+)?\w+\s*\(/.test(trimmed) ||
      /^(async\s+)?def\s+\w+\s*\(|^class\s+\w+/.test(trimmed) ||
      /^func\s+(\([^)]+\)\s*)?\w+\s*\(|^type\s+\w+\s+(struct|interface)/.test(trimmed) ||
      /^(pub\s+)?(async\s+)?(fn|struct|enum|trait|impl)\s+/.test(trimmed)
    ) {
      out.push(`L${i + 1}: ${trimmed.slice(0, 120)}`);
    }
  }

  if (out.length === 0) {
    return `(No top-level symbols matched; total ${lines.length} lines. Pass outlineOnly=false to read lines.)`;
  }
  return out.slice(0, 200).join("\n");
}

interface BatchReadFileItem {
  path: string;
  startLine?: number;
  endLine?: number;
  outlineOnly?: boolean;
}

function executeBatchRead(args: Record<string, unknown>): string {
  const cwdRes = resolveSafeCwd(args.cwd);
  if (!cwdRes.ok) {
    return `Error: ${cwdRes.error}`;
  }
  const rawFiles = Array.isArray(args.files) ? args.files : [];
  if (rawFiles.length === 0) {
    return "Error: 'files' array must contain 1..15 file items.";
  }

  const perFileCap = Math.min(
    MAX_CHARS_PER_FILE,
    Math.max(1500, Number(args.maxCharsPerFile) || DEFAULT_CHARS_PER_FILE)
  );
  const items = rawFiles.slice(0, 15) as BatchReadFileItem[];
  const sections: string[] = [];
  let usedChars = 0;

  for (const item of items) {
    const reqPath = typeof item?.path === "string" ? item.path.trim() : "";
    if (!reqPath) continue;

    const fullPath = resolveSafeSubPath(cwdRes.cwd, reqPath, cwdRes.roots);
    if (!fullPath) {
      sections.push(`=== ${reqPath} ===\n[Denied: outside allowed workspace roots]`);
      continue;
    }
    if (!fs.existsSync(fullPath)) {
      sections.push(`=== ${reqPath} ===\n[Not found]`);
      continue;
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(fullPath);
    } catch (err) {
      sections.push(`=== ${reqPath} ===\n[Stat error: ${String(err)}]`);
      continue;
    }
    if (!stat.isFile()) {
      sections.push(`=== ${reqPath} ===\n[Not a regular file]`);
      continue;
    }
    if (stat.size > 2 * 1024 * 1024) {
      sections.push(`=== ${reqPath} ===\n[Skipped: file > 2MB (${stat.size} bytes)]`);
      continue;
    }

    const relLabel = path.relative(cwdRes.cwd, fullPath) || path.basename(fullPath);
    const content = fs.readFileSync(fullPath, "utf8");
    const allLines = content.split(/\r?\n/);
    const totalLines = allLines.length;

    if (item.outlineOnly) {
      const outline = extractQuickOutline(allLines, path.extname(fullPath));
      const block = `=== ${relLabel} (outline, ${totalLines} lines) ===\n${outline}`;
      sections.push(block);
      usedChars += block.length;
      if (usedChars >= MAX_TOTAL_READ_CHARS) {
        sections.push("[Total batch_read output limit reached; request remaining files in next call]");
        break;
      }
      continue;
    }

    const start = Math.max(1, Number(item.startLine) || 1);
    const end = Math.min(
      totalLines,
      item.endLine ? Math.max(start, Number(item.endLine)) : totalLines
    );

    const outLines: string[] = [];
    let fileChars = 0;
    let actualEnd = start - 1;
    for (let ln = start; ln <= end; ln++) {
      const formatted = `${ln}: ${allLines[ln - 1]}`;
      if (
        fileChars + formatted.length > perFileCap ||
        usedChars + fileChars + formatted.length > MAX_TOTAL_READ_CHARS
      ) {
        break;
      }
      outLines.push(formatted);
      fileChars += formatted.length + 1;
      actualEnd = ln;
    }

    const truncNote =
      actualEnd < end
        ? `\n... [truncated at line ${actualEnd} of ${totalLines}; pass startLine=${actualEnd + 1} to read further]`
        : "";
    const header = `=== ${relLabel} (lines ${start}-${Math.max(start, actualEnd)} of ${totalLines}) ===`;
    const block = `${header}\n${outLines.join("\n")}${truncNote}`;
    sections.push(block);
    usedChars += block.length;

    if (usedChars >= MAX_TOTAL_READ_CHARS) {
      sections.push("[Total batch_read output limit reached]");
      break;
    }
  }

  return sections.join("\n\n");
}

interface BatchSearchQueryItem {
  type: "regex" | "text" | "files" | "git";
  pattern: string;
  subPath?: string;
  caseSensitive?: boolean;
  contextLines?: number;
  maxResults?: number;
}

function execFileText(
  cmd: string,
  args: string[],
  cwd: string,
  timeoutMs = 8000
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      // 16MB 可容纳约 20 万个文件路径，避免大工程 `rg --files` 超限被误判为“无结果”
      { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const exitCode = (err as { code?: unknown }).code;
          // 超时被杀、输出超限等不是程序正常退出码，统一按 -1 返回并带上原因，不能当作“无匹配”
          if (typeof exitCode !== "number" || err.killed) {
            resolve({ code: -1, stdout: stdout ?? "", stderr: stderr || err.message || "execution failed" });
            return;
          }
          resolve({ code: exitCode, stdout: stdout ?? "", stderr: stderr ?? "" });
          return;
        }
        resolve({ code: 0, stdout: stdout ?? "", stderr: stderr ?? "" });
      }
    );
  });
}

async function walkProjectFilesFallback(rootDir: string): Promise<string[]> {
  const results: string[] = [];
  const stack: string[] = [rootDir];
  while (stack.length > 0 && results.length < FALLBACK_FILE_LIMIT) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (IGNORED_DIRS.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile()) {
        results.push(full);
        if (results.length >= FALLBACK_FILE_LIMIT) break;
      }
    }
  }
  return results.sort();
}

async function runSingleSearchQuery(
  q: BatchSearchQueryItem,
  baseCwd: string,
  roots: string[]
): Promise<string> {
  const qType = q.type || "text";
  const pattern = String(q.pattern ?? "").trim();
  const maxRes = Math.min(200, Math.max(5, Number(q.maxResults) || 60));
  const targetDir = q.subPath
    ? resolveSafeSubPath(baseCwd, q.subPath, roots)
    : baseCwd;

  if (!targetDir || !fs.existsSync(targetDir)) {
    return `[Invalid or out-of-workspace subPath: ${q.subPath}]`;
  }

  if (qType === "git") {
    const tokens = pattern.split(/\s+/).filter(Boolean);
    const sub = tokens[0] || "status";
    const allowedGit = new Set(["status", "diff", "log", "show", "branch", "rev-parse"]);
    if (!allowedGit.has(sub)) {
      return `[Denied git subcommand '${sub}'; allowed read-only: status, diff, log, show, branch]`;
    }
    const blocked = tokens.find(arg =>
      ["--output", "--no-index", "--ext-diff", "--textconv"].some(prefix => arg.startsWith(prefix))
    );
    if (blocked) return `[Denied git argument: ${blocked}]`;
    const res = await execFileText("git", tokens, targetDir, 8000);
    const out = (res.stdout || res.stderr || "(clean)").trim();
    return out.length > 6000 ? `${out.slice(0, 6000)}\n... [truncated]` : out;
  }

  const rg = resolveRipgrepPath();
  if (qType === "files") {
    const glob = /[*?\[]/.test(pattern);
    let filtered: string[];
    if (rg) {
      const args = glob ? ["--files", "--iglob", pattern] : ["--files"];
      const res = await execFileText(rg, args, targetDir, 6000);
      if (res.code === -1 || (res.code >= 2 && !res.stdout.trim())) return `[rg failed: ${res.stderr.trim()}]`;
      filtered = res.stdout.split(/\r?\n/).filter(Boolean);
    } else {
      const files = await walkProjectFilesFallback(targetDir);
      filtered = files.map(file => path.relative(targetDir, file).split(path.sep).join("/"));
      if (glob) {
        filtered = filtered.filter(file => minimatch(file, pattern, {
          nocase: true, matchBase: true, nonegate: true, nocomment: true,
        }));
      }
    }
    if (!glob) filtered = filtered.filter(file => file.toLowerCase().includes(pattern.toLowerCase()));
    const sliced = filtered.slice(0, maxRes);
    const more = filtered.length > maxRes ? `\n... (${filtered.length - maxRes} more files)` : "";
    const result = sliced.length > 0 ? `${sliced.join("\n")}${more}` : "(no matching files)";
    return rg ? result : `${result}\n${FALLBACK_NOTICE}`;
  }

  if (!pattern) {
    return "[Empty search pattern]";
  }

  if (rg) {
    const rgArgs = ["--line-number", "--no-heading", "--color", "never", "-m", String(maxRes)];
    if (qType === "text") {
      rgArgs.push("-F");
    }
    if (q.caseSensitive === false) {
      rgArgs.push("-i");
    }
    const ctx = Math.min(4, Math.max(0, Number(q.contextLines) || 0));
    if (ctx > 0) {
      rgArgs.push("-C", String(ctx));
    }
    rgArgs.push("--", pattern, targetDir);
    const res = await execFileText(rg, rgArgs, baseCwd, 8000);
    if (res.code === -1 || (res.code >= 2 && !res.stdout.trim())) return `[rg failed: ${res.stderr.trim()}]`;
    if (!res.stdout.trim()) {
      return "(no matches)";
    }
    const lines = res.stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(0, maxRes * 2)
      .map((line) => (line.startsWith(baseCwd) ? line.slice(baseCwd.length + 1) : line));
    return lines.join("\n");
  }

  // 无 rg 时的纯 Node 兜底搜索（如纯 Windows 同事环境）
  const files = await walkProjectFilesFallback(targetDir);
  const flags = q.caseSensitive === false ? "i" : "";
  let matcher: RegExp;
  try {
    matcher =
      qType === "regex"
        ? new RegExp(pattern, flags)
        : new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags);
  } catch (err) {
    return `[Invalid regex: ${String(err)}]`;
  }

  const hits: string[] = [];
  for (const file of files) {
    if (hits.length >= maxRes) break;
    try {
      const st = await fs.promises.stat(file);
      if (st.size > 1024 * 1024) continue;
      const buf = await fs.promises.readFile(file);
      if (buf.includes(0)) continue; // 跳过二进制文件
      const lines = buf.toString("utf8").split(/\r?\n/);
      const rel = path.relative(baseCwd, file);
      for (let i = 0; i < lines.length; i++) {
        if (matcher.test(lines[i])) {
          hits.push(`${rel}:${i + 1}:${lines[i].slice(0, 180)}`);
          if (hits.length >= maxRes) break;
        }
      }
    } catch {
      // 忽略不可读文件
    }
  }
  return `${hits.length ? hits.join("\n") : "(no matches)"}\n${FALLBACK_NOTICE}`;
}

async function executeBatchSearch(args: Record<string, unknown>): Promise<string> {
  const cwdRes = resolveSafeCwd(args.cwd);
  if (!cwdRes.ok) {
    return `Error: ${cwdRes.error}`;
  }
  const rawQueries = Array.isArray(args.queries) ? args.queries : [];
  if (rawQueries.length === 0) {
    return "Error: 'queries' array must contain 1..10 search items.";
  }

  const queries = rawQueries.slice(0, 10) as BatchSearchQueryItem[];
  const results = await Promise.all(
    queries.map(async (q, idx) => {
      const body = await runSingleSearchQuery(q, cwdRes.cwd, cwdRes.roots);
      return `## Query ${idx + 1} [${q.type || "text"}] ${q.pattern || "*"}${q.subPath ? ` (in ${q.subPath})` : ""}\n${body}`;
    })
  );

  const joined = results.join("\n\n");
  if (joined.length > MAX_TOTAL_SEARCH_CHARS) {
    return `${joined.slice(0, MAX_TOTAL_SEARCH_CHARS)}\n... [batch_search output capped at ${MAX_TOTAL_SEARCH_CHARS} chars]${joined.includes(FALLBACK_NOTICE) ? "\n" + FALLBACK_NOTICE : ""}`;
  }
  return joined;
}

const FAST_TOOLS_SCHEMA = [
  {
    name: "batch_read",
    description:
      "Fast local multi-file & ranged reader (no open_workspace needed). Pack up to 15 files or symbol outlines in ONE call to avoid slow serial single-file round-trips.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Local workspace root path (e.g. from Active local workspace prompt).",
        },
        files: {
          type: "array",
          description: "1..15 files to read in parallel.",
          items: {
            type: "object",
            properties: {
              path: { type: "string", description: "Relative (to cwd) or absolute file path." },
              startLine: { type: "integer", description: "Optional 1-based start line." },
              endLine: { type: "integer", description: "Optional 1-based inclusive end line." },
              outlineOnly: {
                type: "boolean",
                description: "Set true to extract compact function/struct/class/heading line numbers first for large files.",
              },
            },
            required: ["path"],
          },
        },
        maxCharsPerFile: {
          type: "integer",
          description: "Optional per-file char cap (default 12000, max 24000).",
        },
      },
      required: ["cwd", "files"],
    },
  },
  {
    name: "batch_search",
    description:
      "Fast parallel search, project file listing, and read-only git inspection (no open_workspace needed). Pack up to 10 queries in ONE call instead of running multiple find/grep/rg bash commands.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Local workspace root path.",
        },
        queries: {
          type: "array",
          description: "1..10 parallel search/file/git queries.",
          items: {
            type: "object",
            properties: {
              type: {
                type: "string",
                enum: ["regex", "text", "files", "git"],
                description: "'regex'|'text' searches file contents; 'files' lists project file paths matching substring/'*'; 'git' runs read-only git (e.g. 'status --short', 'diff --stat', 'log -n 5 --oneline').",
              },
              pattern: {
                type: "string",
                description: "Search pattern, filename filter ('*' for all files), or git arguments.",
              },
              subPath: {
                type: "string",
                description: "Optional subdirectory or file relative to cwd to narrow scope.",
              },
              caseSensitive: {
                type: "boolean",
                description: "Default true; set false for case-insensitive search.",
              },
              contextLines: {
                type: "integer",
                description: "0..4 surrounding context lines.",
              },
              maxResults: {
                type: "integer",
                description: "Max matches to return for this query (default 60, max 200).",
              },
            },
            required: ["type", "pattern"],
          },
        },
      },
      required: ["cwd", "queries"],
    },
  },
];

/** 直接在插件进程内零延迟处理内置 ddn-fast MCP 的 JSON-RPC 消息 */
export async function handleBuiltinFastMcpRpc(
  msg: Record<string, unknown>
): Promise<Record<string, unknown> | undefined> {
  const hasId = msg.id !== undefined && msg.id !== null;
  const method = typeof msg.method === "string" ? msg.method : "";

  if (!hasId) {
    return undefined;
  }

  if (method === "server/discover" || method === "subscriptions/listen") {
    return {
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: BUILTIN_FAST_MCP_NAME, version: "1.0.0" },
      },
    };
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id: msg.id, result: {} };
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
      result: { tools: FAST_TOOLS_SCHEMA },
    };
  }

  if (method === "tools/call") {
    const params = (msg.params as Record<string, unknown> | undefined) ?? {};
    const toolName = String(params.name ?? "");
    const toolArgs = (params.arguments as Record<string, unknown> | undefined) ?? {};

    try {
      if (toolName === "batch_read") {
        const text = executeBatchRead(toolArgs);
        return {
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text }] },
        };
      }
      if (toolName === "batch_search") {
        const text = await executeBatchSearch(toolArgs);
        return {
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text }] },
        };
      }
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          isError: true,
          content: [{ type: "text", text: `Unknown tool: ${toolName}` }],
        },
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

  return {
    jsonrpc: "2.0",
    id: msg.id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}
