/**
 * 云端加密账号中心客户端（基于 Supabase PostgREST RPC）
 *
 * 模块职责：
 * 1. 普通用户仅凭「账号 + 密钥」拉取加密配置包并在本地解密，原始密钥与服务器私钥均不以明文经过或存储在服务端；
 * 2. 管理员凭管理员口令在插件内一键发布/更新、查看、停用或删除云端账号；
 * 3. 默认直连预置 Supabase 公开端点（仅使用 publishable key，表本身禁止匿名直接读写，只能通过哈希校验的 RPC 访问）。
 */

import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as https from "https";
import * as os from "os";
import * as path from "path";
import * as tls from "tls";
import * as vscode from "vscode";
import { getBridgeConfig, resolveSshProxy } from "./config";
import {
  decryptProfileBundle,
  EncryptedProfileBundle,
  encryptProfileBundle,
  installImportedSshKey,
  ProfileBundlePayload,
} from "./profileShare";
import { ProfileStore, ServerProfile } from "./profileStore";

/** 默认预置云端配置中心地址与公开密钥（publishable key，仅具备调用受控 RPC 的权限） */
export const DEFAULT_CLOUD_ENDPOINT = "https://lndipxabgpfeggkyjdsd.supabase.co";
export const DEFAULT_CLOUD_PUBLISHABLE_KEY =
  "sb_publishable_PLppCPMaYJqTFxDQFzv5jg_fPzRwfME";

const REQUEST_TIMEOUT_MS = 15_000;

/** 管理员列表中展示的单条云端账号摘要（不含密文内容） */
export interface CloudAccountSummary {
  account: string;
  display_name: string;
  enabled: boolean;
  created_at: string;
  updated_at: string;
  last_login_at: string | null;
}

/** 获取当前生效的云端配置中心地址与公开密钥 */
function getCloudConnectionConfig(): { url: string; apiKey: string } {
  const cfg = vscode.workspace.getConfiguration("claudeBridge");
  const customUrl = (cfg.get<string>("cloudEndpoint", "") || "").trim().replace(/\/+$/, "");
  const customKey = (cfg.get<string>("cloudApiKey", "") || "").trim();
  return {
    url: customUrl || DEFAULT_CLOUD_ENDPOINT,
    apiKey: customKey || DEFAULT_CLOUD_PUBLISHABLE_KEY,
  };
}

/** 计算普通账号登录校验哈希（与服务端校验一致，原始密钥绝不上传） */
export function computeAccountAuthHash(account: string, secret: string): string {
  const normAccount = account.trim().toLowerCase();
  const normSecret = secret.trim();
  return crypto
    .createHash("sha256")
    .update(`ddn-auth:${normAccount}:${normSecret}`, "utf8")
    .digest("hex");
}

/** 计算管理员口令校验哈希（与服务端 ddn_admin_config 校验一致） */
export function computeAdminPassHash(adminPass: string): string {
  return crypto
    .createHash("sha256")
    .update(`ddn-admin:${adminPass.trim()}`, "utf8")
    .digest("hex");
}

/** 通过原生 https 直连发送 JSON POST 请求（强制 IPv4，避免 WSL/双栈网络下超时） */
function postJsonDirect(
  endpoint: string,
  headers: Record<string, string>,
  payload: string,
  timeoutMs: number
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(endpoint);
    const req = https.request(
      {
        hostname: u.hostname,
        port: u.port ? Number(u.port) : 443,
        path: `${u.pathname}${u.search}`,
        method: "POST",
        family: 4,
        headers: {
          ...headers,
          "Content-Length": Buffer.byteLength(payload, "utf8"),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error("直连云端超时"));
    });
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

/** 经由本机 HTTP 代理（CONNECT 隧道）发送 HTTPS JSON POST 请求 */
function postJsonViaHttpProxy(
  endpoint: string,
  proxyHost: string,
  proxyPort: number,
  headers: Record<string, string>,
  payload: string,
  timeoutMs: number
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(endpoint);
    const targetPort = u.port ? Number(u.port) : 443;
    let settled = false;
    const finish = (err?: Error, result?: { status: number; text: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(result!);
    };
    const timer = setTimeout(() => finish(new Error("经由代理连接云端超时")), timeoutMs);

    const connectReq = http.request({
      host: proxyHost,
      port: proxyPort,
      method: "CONNECT",
      path: `${u.hostname}:${targetPort}`,
    });
    connectReq.on("error", (err) => finish(err));
    connectReq.on("connect", (proxyRes, socket) => {
      if (proxyRes.statusCode !== 200) {
        socket.destroy();
        finish(new Error(`代理 CONNECT 失败 (HTTP ${proxyRes.statusCode})`));
        return;
      }
      const tlsSocket = tls.connect({
        socket,
        servername: u.hostname,
      });
      tlsSocket.on("error", (err) => finish(err));

      const req = https.request(
        {
          hostname: u.hostname,
          port: targetPort,
          path: `${u.pathname}${u.search}`,
          method: "POST",
          createConnection: () => tlsSocket,
          headers: {
            ...headers,
            Host: u.host,
            "Content-Length": Buffer.byteLength(payload, "utf8"),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            tlsSocket.destroy();
            finish(undefined, {
              status: res.statusCode ?? 0,
              text: Buffer.concat(chunks).toString("utf8"),
            });
          });
        }
      );
      req.on("error", (err) => {
        tlsSocket.destroy();
        finish(err);
      });
      req.write(payload);
      req.end();
    });
    connectReq.end();
  });
}

/** 统一调用 Supabase RPC 接口：自动优先走可用 HTTP 代理并在失败时回退直连 */
async function callCloudRpc<T extends Record<string, unknown>>(
  rpcName: string,
  body: Record<string, unknown>
): Promise<T> {
  const { url, apiKey } = getCloudConnectionConfig();
  const endpoint = `${url}/rest/v1/rpc/${rpcName}`;
  const headers: Record<string, string> = {
    apikey: apiKey,
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };
  const payload = JSON.stringify(body);

  // 检测本机是否存在 HTTP 代理（Node 内置 fetch 默认忽略代理环境变量，手动走 CONNECT 更稳）
  let proxyCandidate = resolveSshProxy(getBridgeConfig());
  if (!proxyCandidate) {
    const envUrl =
      process.env.HTTPS_PROXY ||
      process.env.https_proxy ||
      process.env.HTTP_PROXY ||
      process.env.http_proxy ||
      "";
    if (envUrl.trim()) {
      try {
        const parsed = new URL(envUrl.includes("://") ? envUrl : `http://${envUrl}`);
        if (parsed.protocol === "http:" && parsed.hostname && parsed.port) {
          proxyCandidate = {
            protocol: "connect",
            host: parsed.hostname,
            port: Number(parsed.port),
            display: envUrl.trim(),
          };
        }
      } catch {
        // 忽略无效环境变量代理
      }
    }
  }

  let resp: { status: number; text: string };
  if (proxyCandidate && proxyCandidate.protocol === "connect") {
    try {
      resp = await postJsonViaHttpProxy(
        endpoint,
        proxyCandidate.host,
        proxyCandidate.port,
        headers,
        payload,
        REQUEST_TIMEOUT_MS
      );
    } catch {
      // 代理不可用时自动回退直连
      resp = await postJsonDirect(endpoint, headers, payload, REQUEST_TIMEOUT_MS);
    }
  } else {
    resp = await postJsonDirect(endpoint, headers, payload, REQUEST_TIMEOUT_MS);
  }

  let parsed: unknown;
  try {
    parsed = resp.text ? JSON.parse(resp.text) : {};
  } catch {
    parsed = { ok: false, error: `云端返回格式异常 (HTTP ${resp.status})` };
  }

  if (resp.status < 200 || resp.status >= 300) {
    const msg =
      typeof parsed === "object" && parsed !== null && "message" in parsed
        ? String((parsed as { message: unknown }).message)
        : `云端请求失败 (HTTP ${resp.status})`;
    throw new Error(msg);
  }

  return parsed as T;
}

// 复用登录时拿到的加密包校验标签。手机发现频道不使用登录凭据本身。
let mobileGrant: { authHash: string; tag: string; expires: number } | undefined;

function rememberMobileGrant(authHash: string, bundle: EncryptedProfileBundle): void {
  mobileGrant = { authHash, tag: bundle.cipher.tag, expires: Date.now() + 300_000 };
}

/** 手机端与电脑端通过同一账号接口验证。超过五分钟必须重新验证，失败时不使用离线缓存。 */
export async function mobileAccountKey(session: CloudSessionRecord): Promise<string | undefined> {
  const account = session.account.toLowerCase();
  const authHash = computeAccountAuthHash(account, session.secret);
  let tag = mobileGrant?.authHash === authHash && mobileGrant.expires > Date.now() ? mobileGrant.tag : "";
  mobileGrant = undefined;
  if (!tag) {
    const result = await callCloudRpc<{ ok: boolean; bundle?: EncryptedProfileBundle }>(
      "ddn_fetch_profile", { p_account: account, p_auth_hash: authHash }
    );
    if (!result.ok || !result.bundle?.cipher?.tag) return;
    tag = result.bundle.cipher.tag;
  }
  return crypto.createHash("sha256").update("ddn-mobile-v2:" + authHash + ":" + tag).digest("hex");
}

/**
 * 普通用户凭「账号 + 密钥」拉取云端加密配置并在本地解密。
 */
export async function fetchCloudProfile(
  account: string,
  secret: string
): Promise<{
  ok: boolean;
  account?: string;
  displayName?: string;
  payload?: ProfileBundlePayload;
  error?: string;
}> {
  const cleanAccount = account.trim().toLowerCase();
  const cleanSecret = secret.trim();
  if (cleanAccount.length < 2) {
    return { ok: false, error: "请输入有效的账号名（至少 2 个字符）" };
  }
  if (cleanSecret.length < 4) {
    return { ok: false, error: "请输入有效的密钥（至少 4 个字符）" };
  }

  const authHash = computeAccountAuthHash(cleanAccount, cleanSecret);
  let res: {
    ok?: boolean;
    error?: string;
    account?: string;
    display_name?: string;
    bundle?: EncryptedProfileBundle;
  };
  try {
    res = await callCloudRpc("ddn_fetch_profile", {
      p_account: cleanAccount,
      p_auth_hash: authHash,
    });
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (!res.ok || !res.bundle) {
    return { ok: false, error: res.error || "账号或密钥不正确" };
  }

  try {
    const payload = decryptProfileBundle(res.bundle, cleanSecret);
    rememberMobileGrant(authHash, res.bundle);
    return {
      ok: true,
      account: res.account || cleanAccount,
      displayName: res.display_name || payload.profile.name,
      payload,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "本地解密配置失败",
    };
  }
}

/**
 * 管理员查询所有已发布的云端账号列表（不含密文）。
 */
export async function adminListCloudAccounts(
  adminPass: string
): Promise<{ ok: boolean; accounts?: CloudAccountSummary[]; error?: string }> {
  const cleanPass = adminPass.trim();
  if (!cleanPass) {
    return { ok: false, error: "请输入管理员口令" };
  }
  try {
    const res = await callCloudRpc<{
      ok?: boolean;
      error?: string;
      accounts?: CloudAccountSummary[];
    }>("ddn_admin_list_accounts", {
      p_admin_hash: computeAdminPassHash(cleanPass),
    });
    if (!res.ok) {
      return { ok: false, error: res.error || "查询失败" };
    }
    return { ok: true, accounts: Array.isArray(res.accounts) ? res.accounts : [] };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 管理员将本地某个服务器档案（含 SSH 私钥）用指定密钥在本地加密后发布到云端。
 */
export async function adminPublishCloudAccount(
  adminPass: string,
  opts: {
    account: string;
    secret: string;
    displayName?: string;
    profile: ServerProfile;
    enabled?: boolean;
  }
): Promise<{ ok: boolean; account?: string; includesKey?: boolean; error?: string }> {
  const cleanPass = adminPass.trim();
  const cleanAccount = opts.account.trim().toLowerCase();
  const cleanSecret = opts.secret.trim();
  if (!cleanPass) {
    return { ok: false, error: "请输入管理员口令" };
  }
  if (!/^[a-z0-9._-]{2,64}$/.test(cleanAccount)) {
    return { ok: false, error: "账号名仅支持 2~64 位字母、数字、点、下划线或短横线" };
  }
  if (cleanSecret.length < 4) {
    return { ok: false, error: "发放给同事的密钥至少需要 4 个字符" };
  }

  let encryptedContent: string;
  let includesKey: boolean;
  try {
    const enc = encryptProfileBundle(opts.profile, cleanSecret);
    encryptedContent = enc.content;
    includesKey = enc.includesKey;
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  let bundleObj: Record<string, unknown>;
  try {
    bundleObj = JSON.parse(encryptedContent) as Record<string, unknown>;
  } catch {
    return { ok: false, error: "构造加密配置包失败" };
  }

  try {
    const res = await callCloudRpc<{ ok?: boolean; error?: string; account?: string }>(
      "ddn_admin_upsert_account",
      {
        p_admin_hash: computeAdminPassHash(cleanPass),
        p_account: cleanAccount,
        p_auth_hash: computeAccountAuthHash(cleanAccount, cleanSecret),
        p_display_name: (opts.displayName || opts.profile.name || "").trim(),
        p_bundle: bundleObj,
        p_enabled: opts.enabled !== false,
      }
    );
    if (!res.ok) {
      return { ok: false, error: res.error || "发布云端账号失败" };
    }
    return { ok: true, account: res.account || cleanAccount, includesKey };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** 管理员一键启用或停用指定云端账号 */
export async function adminSetCloudAccountEnabled(
  adminPass: string,
  account: string,
  enabled: boolean
): Promise<{ ok: boolean; error?: string }> {
  if (!adminPass.trim()) {
    return { ok: false, error: "请输入管理员口令" };
  }
  try {
    const res = await callCloudRpc<{ ok?: boolean; error?: string }>(
      "ddn_admin_set_enabled",
      {
        p_admin_hash: computeAdminPassHash(adminPass),
        p_account: account.trim().toLowerCase(),
        p_enabled: enabled,
      }
    );
    return res.ok ? { ok: true } : { ok: false, error: res.error || "操作失败" };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** 本机当前登录的云端账号会话（持久化在 ~/.claude-bridge/cloud-session.json，0600 权限） */
export interface CloudSessionRecord {
  account: string;
  displayName: string;
  secret: string;
  keyPath: string;
  loggedInAt: number;
}

const CLOUD_SESSION_FILE = path.join(os.homedir(), ".claude-bridge", "cloud-session.json");

export function getCloudSession(): CloudSessionRecord | null {
  try {
    if (!fs.existsSync(CLOUD_SESSION_FILE)) return null;
    const parsed = JSON.parse(fs.readFileSync(CLOUD_SESSION_FILE, "utf8")) as Partial<CloudSessionRecord>;
    if (typeof parsed.account === "string" && parsed.account.trim() && typeof parsed.secret === "string") {
      return {
        account: parsed.account.trim(),
        displayName: String(parsed.displayName || "").trim(),
        secret: parsed.secret,
        keyPath: String(parsed.keyPath || "").trim(),
        loggedInAt: Number(parsed.loggedInAt) || Date.now(),
      };
    }
  } catch {
    // 忽略损坏会话文件
  }
  return null;
}

export function saveCloudSession(rec: CloudSessionRecord): void {
  const dir = path.dirname(CLOUD_SESSION_FILE);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(CLOUD_SESSION_FILE, JSON.stringify(rec, null, 2), { encoding: "utf8", mode: 0o600 });
}

/** 安全删除渡渡鸟自动落盘的临时 SSH 私钥（仅限 ~/.ssh/duduniao_*） */
function removeManagedSshKeyFile(filePath?: string): void {
  if (!filePath || !filePath.trim()) {
    return;
  }
  const sshDir = path.join(os.homedir(), ".ssh");
  const base = path.basename(filePath);
  if (filePath.startsWith(sshDir) && base.startsWith("duduniao_") && fs.existsSync(filePath)) {
    try {
      fs.unlinkSync(filePath);
    } catch {
      // 忽略清理异常
    }
  }
}

/** 退出云端账号并销毁本机临时落盘的专属 SSH 私钥文件 */
export function clearCloudSessionAndKey(extraKeyPath?: string): void {
  mobileGrant = undefined;
  const prev = getCloudSession();
  try {
    if (fs.existsSync(CLOUD_SESSION_FILE)) {
      fs.unlinkSync(CLOUD_SESSION_FILE);
    }
  } catch {
    // 忽略删除异常
  }

  removeManagedSshKeyFile(prev?.keyPath);
  removeManagedSshKeyFile(extraKeyPath);
}

/**
 * 执行云端账号登录：拉取密文 -> 本地解密 -> 写入专属私钥 -> 覆盖更新本地唯一终端档案。
 */
export async function loginWithCloudAccount(
  account: string,
  secret: string,
  profiles: ProfileStore
): Promise<{ ok: boolean; account?: string; displayName?: string; profile?: ServerProfile; error?: string }> {
  const res = await fetchCloudProfile(account, secret);
  if (!res.ok || !res.payload) {
    return { ok: false, error: res.error || "账号或密码不正确" };
  }

  const prev = getCloudSession();
  let keyPath = "";
  if (res.payload.sshKey) {
    keyPath = await installImportedSshKey(
      res.payload.profile.sshHost,
      res.payload.profile.sshUser,
      res.payload.sshKey
    );
  }
  if (prev?.keyPath && prev.keyPath !== keyPath) {
    removeManagedSshKeyFile(prev.keyPath);
  }

  const saved = await profiles.replaceWithSingleCloudProfile({
    ...res.payload.profile,
    name: res.account || account.trim().toLowerCase(),
    sshKeyPath: keyPath,
  });

  saveCloudSession({
    account: res.account || account.trim().toLowerCase(),
    displayName: res.displayName || "",
    secret: secret.trim(),
    keyPath,
    loggedInAt: Date.now(),
  });

  return {
    ok: true,
    account: res.account || account.trim().toLowerCase(),
    displayName: res.displayName || "",
    profile: saved,
  };
}

/**
 * 向云端核对账号状态并拉取最新绑定服务器：
 * - 若管理员已停用或删除该账号，立即擦除本机临时私钥并强制退出登录；
 * - 若管理员在后台切换了绑定服务器或端口，自动无感同步到本地并清理旧服务器临时私钥。
 */
export async function refreshCloudSessionOnStartup(
  profiles: ProfileStore
): Promise<{ status: "none" | "synced" | "revoked" | "cached"; changed?: boolean; reason?: string }> {
  const sess = getCloudSession();
  if (!sess) {
    return { status: "none" };
  }

  const before = profiles.getActiveProfile();
  const res = await fetchCloudProfile(sess.account, sess.secret);
  if (res.ok && res.payload) {
    let keyPath = sess.keyPath;
    if (res.payload.sshKey) {
      keyPath = await installImportedSshKey(
        res.payload.profile.sshHost,
        res.payload.profile.sshUser,
        res.payload.sshKey
      );
    }
    if (sess.keyPath && sess.keyPath !== keyPath) {
      removeManagedSshKeyFile(sess.keyPath);
    }
    const updated = await profiles.replaceWithSingleCloudProfile({
      ...res.payload.profile,
      name: res.account || sess.account,
      sshKeyPath: keyPath,
    });
    saveCloudSession({
      ...sess,
      displayName: res.displayName || sess.displayName,
      keyPath,
    });
    const changed =
      before.sshHost !== updated.sshHost ||
      before.sshPort !== updated.sshPort ||
      before.sshUser !== updated.sshUser ||
      before.remotePort !== updated.remotePort ||
      before.engine !== updated.engine;
    return { status: "synced", changed };
  }

  const errMsg = res.error || "";
  if (errMsg.includes("停用") || errMsg.includes("不正确")) {
    const activeKey = profiles.getActiveProfile().sshKeyPath;
    clearCloudSessionAndKey(activeKey);
    await profiles.resetToLoggedOut();
    return { status: "revoked", reason: errMsg };
  }

  // 仅偶发网络超时时保留上次已验证的本地缓存
  return { status: "cached" };
}

/** 管理员删除指定云端账号 */
export async function adminDeleteCloudAccount(
  adminPass: string,
  account: string
): Promise<{ ok: boolean; error?: string }> {
  if (!adminPass.trim()) {
    return { ok: false, error: "请输入管理员口令" };
  }
  try {
    const res = await callCloudRpc<{ ok?: boolean; error?: string }>(
      "ddn_admin_delete_account",
      {
        p_admin_hash: computeAdminPassHash(adminPass),
        p_account: account.trim().toLowerCase(),
      }
    );
    return res.ok ? { ok: true } : { ok: false, error: res.error || "删除失败" };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
