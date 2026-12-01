import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFile } from "child_process";
import {
  AgentEngineType,
  expandHomePath,
  normalizeEngineType,
  resolveRemoteCliPath,
} from "./config";
import { ServerProfile } from "./profileStore";

/** 加密分享包外层格式（.ddn 文件） */
export interface EncryptedProfileBundle {
  format: "duduniao-profile";
  version: 1;
  /** 仅用于解密前提示用户确认文件，不含敏感密钥或 IP */
  hint: {
    name: string;
    engine: AgentEngineType;
    exportedAt: string;
  };
  kdf: {
    alg: "scrypt";
    salt: string;
    N: number;
    r: number;
    p: number;
  };
  cipher: {
    alg: "aes-256-gcm";
    iv: string;
    tag: string;
    data: string;
  };
}

/** 解密后的服务器配置与内嵌 SSH 私钥载荷 */
export interface ProfileBundlePayload {
  profile: {
    name: string;
    engine: AgentEngineType;
    sshHost: string;
    sshUser: string;
    sshPort: number;
    sshProxy: string;
    remotePort: number;
    remoteClaudePath: string;
    model?: string;
  };
  sshKey?: {
    fileName: string;
    content: string;
  };
}

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const MAX_SSH_KEY_BYTES = 256 * 1024;

/** 将文件名片段清理为跨平台安全字符 */
export function sanitizeFileSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  return cleaned || fallback;
}

/** 构造默认的导出文件名（不含路径） */
export function buildDefaultExportFileName(profile: Pick<ServerProfile, "name" | "sshHost">): string {
  const base = sanitizeFileSegment(profile.name || profile.sshHost || "server", "server");
  return `${base}.ddn`;
}

/**
 * 将单个服务器档案连同其 SSH 私钥加密打包为 .ddn JSON 字符串。
 * 使用 Node 原生 scrypt + AES-256-GCM，无第三方依赖且自带完整性校验。
 */
export function encryptProfileBundle(
  profile: ServerProfile,
  passphrase: string
): { content: string; includesKey: boolean } {
  const cleanPass = passphrase.trim();
  if (cleanPass.length < 4) {
    throw new Error("加密口令至少需要 4 个字符。");
  }

  const sshHost = profile.sshHost.trim();
  if (!sshHost) {
    throw new Error("当前服务器档案尚未填写服务器地址 (IP / 域名)，无法导出。");
  }

  const engine = normalizeEngineType(profile.engine);
  const rawKeyPath = profile.sshKeyPath.trim();
  let sshKey: ProfileBundlePayload["sshKey"];

  if (rawKeyPath) {
    const resolvedKeyPath = expandHomePath(rawKeyPath);
    if (!fs.existsSync(resolvedKeyPath)) {
      throw new Error(`找不到本地 SSH 私钥文件：${resolvedKeyPath}`);
    }
    const stat = fs.statSync(resolvedKeyPath);
    if (!stat.isFile()) {
      throw new Error(`SSH 私钥路径不是有效文件：${resolvedKeyPath}`);
    }
    if (stat.size <= 0 || stat.size > MAX_SSH_KEY_BYTES) {
      throw new Error(`SSH 私钥文件大小异常（${stat.size} 字节），请检查是否选错文件。`);
    }
    const keyText = fs.readFileSync(resolvedKeyPath, "utf8");
    if (!keyText.trim()) {
      throw new Error(`SSH 私钥文件内容为空：${resolvedKeyPath}`);
    }
    sshKey = {
      fileName: path.basename(resolvedKeyPath),
      content: keyText.endsWith("\n") ? keyText : `${keyText}\n`,
    };
  }

  const payload: ProfileBundlePayload = {
    profile: {
      name: profile.name.trim() || sshHost,
      engine,
      sshHost,
      sshUser: profile.sshUser.trim() || "ubuntu",
      sshPort: Number(profile.sshPort) || 22,
      sshProxy: profile.sshProxy.trim() || "auto",
      remotePort: Number(profile.remotePort) || 7676,
      remoteClaudePath: resolveRemoteCliPath({
        engine,
        remoteClaudePath: profile.remoteClaudePath,
      }),
      model: (profile.model ?? "").trim(),
    },
    ...(sshKey ? { sshKey } : {}),
  };

  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const derivedKey = crypto.scryptSync(cleanPass, salt, 32, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });

  const cipher = crypto.createCipheriv("aes-256-gcm", derivedKey, iv);
  const plainBuf = Buffer.from(JSON.stringify(payload), "utf8");
  const encryptedBuf = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
  const authTag = cipher.getAuthTag();

  const bundle: EncryptedProfileBundle = {
    format: "duduniao-profile",
    version: 1,
    hint: {
      name: payload.profile.name,
      engine,
      exportedAt: new Date().toISOString(),
    },
    kdf: {
      alg: "scrypt",
      salt: salt.toString("base64"),
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
    },
    cipher: {
      alg: "aes-256-gcm",
      iv: iv.toString("base64"),
      tag: authTag.toString("base64"),
      data: encryptedBuf.toString("base64"),
    },
  };

  return {
    content: `${JSON.stringify(bundle, null, 2)}\n`,
    includesKey: Boolean(sshKey),
  };
}

/** 解析并校验 .ddn 加密包外层结构（解密前调用，用于展示档案名称提示） */
export function parseEncryptedProfileBundle(rawText: string): EncryptedProfileBundle {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error("不是有效的渡渡鸟配置文件（JSON 解析失败）。");
  }

  const obj = parsed as Partial<EncryptedProfileBundle> | null;
  if (
    !obj ||
    obj.format !== "duduniao-profile" ||
    obj.version !== 1 ||
    !obj.kdf ||
    obj.kdf.alg !== "scrypt" ||
    !obj.cipher ||
    obj.cipher.alg !== "aes-256-gcm" ||
    typeof obj.kdf.salt !== "string" ||
    typeof obj.cipher.iv !== "string" ||
    typeof obj.cipher.tag !== "string" ||
    typeof obj.cipher.data !== "string"
  ) {
    throw new Error("配置文件格式不受支持或版本不匹配，请确认选择的是 .ddn 分享包。");
  }

  return obj as EncryptedProfileBundle;
}

/** 使用口令解密 .ddn 分享包并校验内部字段 */
export function decryptProfileBundle(
  bundle: EncryptedProfileBundle,
  passphrase: string
): ProfileBundlePayload {
  const cleanPass = passphrase.trim();
  if (!cleanPass) {
    throw new Error("请输入分享口令。");
  }

  const n = Number(bundle.kdf.N);
  const r = Number(bundle.kdf.r);
  const p = Number(bundle.kdf.p);
  if (
    !Number.isInteger(n) ||
    n < 1024 ||
    n > 65536 ||
    !Number.isInteger(r) ||
    r < 1 ||
    r > 16 ||
    !Number.isInteger(p) ||
    p < 1 ||
    p > 4
  ) {
    throw new Error("配置文件加密参数异常，已拒绝解密。");
  }

  let plainText: string;
  try {
    const salt = Buffer.from(bundle.kdf.salt, "base64");
    const iv = Buffer.from(bundle.cipher.iv, "base64");
    const tag = Buffer.from(bundle.cipher.tag, "base64");
    const data = Buffer.from(bundle.cipher.data, "base64");

    const derivedKey = crypto.scryptSync(cleanPass, salt, 32, { N: n, r, p });
    const decipher = crypto.createDecipheriv("aes-256-gcm", derivedKey, iv);
    decipher.setAuthTag(tag);
    const plainBuf = Buffer.concat([decipher.update(data), decipher.final()]);
    plainText = plainBuf.toString("utf8");
  } catch {
    throw new Error("解密失败：口令不正确，或配置文件内容已被损坏。");
  }

  let payload: ProfileBundlePayload;
  try {
    payload = JSON.parse(plainText) as ProfileBundlePayload;
  } catch {
    throw new Error("解密后的数据结构无效。");
  }

  if (!payload || !payload.profile || typeof payload.profile.sshHost !== "string" || !payload.profile.sshHost.trim()) {
    throw new Error("配置文件缺少有效的服务器地址。");
  }

  const engine = normalizeEngineType(payload.profile.engine);
  return {
    profile: {
      name: String(payload.profile.name || payload.profile.sshHost).trim(),
      engine,
      sshHost: payload.profile.sshHost.trim(),
      sshUser: String(payload.profile.sshUser || "ubuntu").trim() || "ubuntu",
      sshPort: Number(payload.profile.sshPort) || 22,
      sshProxy: String(payload.profile.sshProxy || "auto").trim() || "auto",
      remotePort: Number(payload.profile.remotePort) || 7676,
      remoteClaudePath: resolveRemoteCliPath({
        engine,
        remoteClaudePath: String(payload.profile.remoteClaudePath || ""),
      }),
      model: typeof payload.profile.model === "string" ? payload.profile.model.trim() : "",
    },
    sshKey:
      payload.sshKey && typeof payload.sshKey.content === "string" && payload.sshKey.content.trim()
        ? {
            fileName: String(payload.sshKey.fileName || "id_ed25519.pem"),
            content: payload.sshKey.content,
          }
        : undefined,
  };
}

/**
 * 将导入的 SSH 私钥落盘到本机 ~/.ssh/ 目录并收紧为 0600 权限。
 * 使用私钥内容指纹去重，重复导入同一配置不会产生冗余文件。
 */
export async function installImportedSshKey(
  sshHost: string,
  sshUser: string,
  sshKey: NonNullable<ProfileBundlePayload["sshKey"]>
): Promise<string> {
  const sshDir = path.join(os.homedir(), ".ssh");
  fs.mkdirSync(sshDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(sshDir, 0o700);
    } catch {
      // 忽略权限设置异常
    }
  }

  const content = sshKey.content.endsWith("\n") ? sshKey.content : `${sshKey.content}\n`;
  const hash6 = crypto.createHash("sha256").update(content, "utf8").digest("hex").slice(0, 6);
  const safeHost = sanitizeFileSegment(sshHost, "vps").replace(/[^a-zA-Z0-9.-]+/g, "_");
  const safeUser = sanitizeFileSegment(sshUser, "user").replace(/[^a-zA-Z0-9_-]+/g, "_");
  const rawExt = path.extname(sshKey.fileName || "").toLowerCase();
  const ext = rawExt === ".pem" || rawExt === ".key" ? rawExt : ".pem";
  const keyPath = path.join(sshDir, `duduniao_${safeHost}_${safeUser}_${hash6}${ext}`);

  fs.writeFileSync(keyPath, content, { encoding: "utf8", mode: 0o600 });

  if (process.platform !== "win32") {
    try {
      fs.chmodSync(keyPath, 0o600);
    } catch {
      // 忽略权限设置异常
    }
  } else {
    // Windows 下收紧私钥 NTFS 权限，避免 OpenSSH 报 "UNPROTECTED PRIVATE KEY FILE"
    const winUser = process.env.USERNAME || os.userInfo().username;
    if (winUser) {
      await new Promise<void>((resolve) => {
        execFile(
          "icacls",
          [keyPath, "/inheritance:r", "/grant:r", `${winUser}:R`],
          { timeout: 5000 },
          () => resolve()
        );
      });
    }
  }

  return keyPath;
}
