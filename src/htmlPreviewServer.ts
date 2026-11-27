/**
 * 按需拉起的本机静态 HTML 预览服务（仅绑定 127.0.0.1）
 *
 * 模块职责：
 * 1. 解决 WSL / 远程工作区下直接用 `file://` 打开 Linux 路径在宿主机浏览器报错的问题；
 * 2. 通过 `http://127.0.0.1:<随机端口>/p/<目录令牌>/<相对路径>` 提供静态预览，由 VS Code 自动转发端口并拉起本地默认浏览器；
 * 3. 严格绑定回环地址 `127.0.0.1` 并做目录越界校验，空闲 45 分钟自动关闭释放端口。
 */

import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";

const IDLE_CLOSE_MS = 45 * 60 * 1000;

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
};

export class HtmlPreviewServer {
  private server: http.Server | undefined;
  private port = 0;
  private idleTimer: NodeJS.Timeout | undefined;
  /** 目录根路径 -> 随机短令牌 */
  private readonly rootToToken = new Map<string, string>();
  /** 随机短令牌 -> 目录根路径 */
  private readonly tokenToRoot = new Map<string, string>();

  /**
   * 为本地 HTML 文件生成可通过宿主机浏览器直接打开的 `http://127.0.0.1` URL
   * @brief 自动复用或启动本机回环 HTTP 服务，支持同工程相对资源加载
   * @param htmlFilePath 目标 HTML 文件绝对路径
   * @param workspacePath 当前工作区根目录（若文件在工作区内则以工作区为静态根，保证相对引用有效）
   * @return 本机回环预览 URL
   */
  public async getPreviewUrlForFile(
    htmlFilePath: string,
    workspacePath?: string
  ): Promise<string> {
    await this.ensureServer();
    this.touchIdleTimer();

    const resolvedHtml = path.resolve(htmlFilePath);
    let rootDir = path.dirname(resolvedHtml);
    if (workspacePath) {
      const resolvedWs = path.resolve(workspacePath);
      if (
        resolvedHtml === resolvedWs ||
        resolvedHtml.startsWith(resolvedWs + path.sep)
      ) {
        rootDir = resolvedWs;
      }
    }

    const token = this.registerRoot(rootDir);
    const relPath = path
      .relative(rootDir, resolvedHtml)
      .split(path.sep)
      .map((seg) => encodeURIComponent(seg))
      .join("/");

    return `http://127.0.0.1:${this.port}/p/${token}/${relPath}?t=${Date.now()}`;
  }

  /**
   * 将聊天消息中的内联 HTML 代码片段落盘到 `.superpowers/previews/` 并返回预览 URL
   * @brief 兜底处理 AI 直接输出 HTML 代码块而未写入本地文件的场景
   * @param htmlSource 完整或片段 HTML 源码
   * @param workspacePath 当前本地工作区路径（无工作区时回退到 ~/.claude-bridge/previews）
   * @return 保存后的本地绝对路径与预览 URL
   */
  public async saveSnippetAndGetUrl(
    htmlSource: string,
    workspacePath?: string
  ): Promise<{ filePath: string; url: string }> {
    const baseDir = workspacePath
      ? path.join(workspacePath, ".superpowers", "previews")
      : path.join(os.homedir(), ".claude-bridge", "previews");
    fs.mkdirSync(baseDir, { recursive: true });

    const trimmed = htmlSource.trim();
    const fullHtml = /^<!doctype html|^<html\b/i.test(trimmed)
      ? trimmed
      : [
          "<!DOCTYPE html>",
          '<html lang="zh-CN">',
          "<head>",
          '  <meta charset="UTF-8" />',
          '  <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
          "  <title>DuDuNiao Preview</title>",
          "</head>",
          "<body>",
          trimmed,
          "</body>",
          "</html>",
        ].join("\n");

    const fileName = `preview_${Date.now()}.html`;
    const filePath = path.join(baseDir, fileName);
    fs.writeFileSync(filePath, fullHtml, "utf8");

    const url = await this.getPreviewUrlForFile(filePath, workspacePath);
    return { filePath, url };
  }

  public dispose(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    if (this.server) {
      try {
        this.server.close();
      } catch {
        // 忽略关闭异常
      }
      this.server = undefined;
      this.port = 0;
    }
  }

  private registerRoot(rootDir: string): string {
    const existing = this.rootToToken.get(rootDir);
    if (existing) {
      return existing;
    }
    const token = crypto.randomBytes(8).toString("hex");
    this.rootToToken.set(rootDir, token);
    this.tokenToRoot.set(token, rootDir);
    return token;
  }

  private touchIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
    }
    this.idleTimer = setTimeout(() => {
      this.dispose();
    }, IDLE_CLOSE_MS);
    this.idleTimer.unref?.();
  }

  private ensureServer(): Promise<void> {
    if (this.server && this.port > 0) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        this.touchIdleTimer();
        this.handleRequest(req, res);
      });

      srv.once("error", (err) => {
        reject(err);
      });

      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        if (addr && typeof addr === "object") {
          this.port = addr.port;
          this.server = srv;
          resolve();
        } else {
          srv.close();
          reject(new Error("无法分配本地预览端口"));
        }
      });
    });
  }

  private handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    try {
      const parsed = new URL(req.url || "/", "http://127.0.0.1");
      const match = parsed.pathname.match(/^\/p\/([a-f0-9]+)\/(.+)$/);
      if (!match) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not Found");
        return;
      }

      const token = match[1];
      const rootDir = this.tokenToRoot.get(token);
      if (!rootDir) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Preview session expired, please click open again in VS Code.");
        return;
      }

      const decodedRel = match[2]
        .split("/")
        .map((seg) => decodeURIComponent(seg))
        .join(path.sep);
      const targetAbs = path.resolve(rootDir, decodedRel);

      // 安全校验：严禁通过 .. 越界访问注册根目录之外的文件
      if (
        targetAbs !== rootDir &&
        !targetAbs.startsWith(rootDir + path.sep)
      ) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Forbidden");
        return;
      }

      if (!fs.existsSync(targetAbs) || !fs.statSync(targetAbs).isFile()) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("File Not Found");
        return;
      }

      const ext = path.extname(targetAbs).toLowerCase();
      const contentType = MIME_TYPES[ext] || "application/octet-stream";
      res.writeHead(200, {
        "Content-Type": contentType,
        "Cache-Control": "no-store",
      });
      fs.createReadStream(targetAbs).pipe(res);
    } catch {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Internal Preview Error");
    }
  }
}
