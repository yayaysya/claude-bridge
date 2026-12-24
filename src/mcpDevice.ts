/** 本机 MCP 身份和远端路由。同一系统用户的窗口共享口令，不向云端上传硬件信息。 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { BridgeConfig } from "./config";

let cachedToken = "";

/** 同时打开多个窗口时，仅发布一份已完整写入的口令。 */
export function loadOrCreateGatewayToken(): string {
  if (cachedToken) return cachedToken;
  const dataDir = path.join(os.homedir(), ".claude-bridge");
  const file = path.join(dataDir, "gateway-token");
  if (!fs.existsSync(file)) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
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
  cachedToken = token;
  return token;
}

/** 识别运行插件的环境。WSL 的 VS Code 扩展宿主可能没有发行版环境变量。 */
export function runtimeKind(
  platform = process.platform,
  release = os.release(),
  distro = process.env.WSL_DISTRO_NAME
): string {
  if (platform === "win32") return "windows";
  if (platform === "linux" && (distro || /microsoft|wsl/i.test(release))) return "wsl";
  return platform;
}

export function deviceId(token: string, kind = runtimeKind()): string {
  return crypto.createHmac("sha256", token).update("ddn-machine-id:" + kind).digest("hex").slice(0, 16);
}

/** 隧道按设备和档案稳定分配，避开默认 Linux 临时端口区。实际使用前还要核对网关 ID。 */
export function claudeGatewayPort(id: string, basePort: number): number {
  const hash = crypto.createHash("sha256").update(id + ":" + basePort).digest();
  return 20000 + hash.readUInt32BE(0) % 12000;
}

export function deviceMcpFile(id: string, basePort: number): string {
  return `~/.claude-bridge/mcp/${id}-${basePort}.json`;
}

/** 设备文件由连接阶段创建。所有 Claude 进程均拒绝回退到其他设备的全局 MCP。 */
export function claudeMcpArgs(cfg: Pick<BridgeConfig, "remotePort">): string[] {
  const id = deviceId(loadOrCreateGatewayToken());
  return ["--strict-mcp-config", "--mcp-config", deviceMcpFile(id, cfg.remotePort)];
}
