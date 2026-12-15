import * as vscode from "vscode";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import WebSocket = require("ws");
import { getActiveWorkspacePath, getBridgeConfig } from "./config";
import { DEFAULT_CLOUD_ENDPOINT, DEFAULT_CLOUD_PUBLISHABLE_KEY, getCloudSession, mobileAccountKey } from "./cloudProfileClient";
import { fingerprint, openEnvelope, seal } from "./phoneProtocol";
import { PhoneDevices } from "./phoneDevices";
import type { ChatViewProvider } from "./chatViewProvider";
import type { SessionStore } from "./sessionStore";

interface Peer {
  phone: string;
  nonce: string;
  key: Buffer;
  lastPoll: number;
  lastState?: string;
  image?: { version: string; hash: string; chunks: string[] };
}

function identity(): string {
  const login = getCloudSession();
  const workspace = getActiveWorkspacePath();
  const custom = vscode.workspace.getConfiguration("claudeBridge").get<string>("cloudEndpoint", "");
  if (!workspace || !vscode.workspace.isTrusted || !login ||
      (custom && custom.replace(/\/+$/, "") !== DEFAULT_CLOUD_ENDPOINT)) return "";
  const cfg = getBridgeConfig();
  return JSON.stringify([workspace,login.account,login.loggedInAt,cfg.engine,cfg.sshHost,
    cfg.sshPort,cfg.sshUser,cfg.remotePort,cfg.sshKeyPath]);
}

/** 每个受信任窗口只公布当前工程。账号用于发现电脑，持久授权绑定手机公钥。 */
export class PhoneLink {
  private socket?: WebSocket;
  private indicator?: vscode.StatusBarItem;
  private timer?: NodeJS.Timeout;
  private devices?: PhoneDevices;
  private peers = new Map<string, Peer>();
  private key = Buffer.alloc(0);
  private topic = "";
  private target = "";
  private projectId = "";
  private boot = "";
  private confirming = false;
  private requested = new Set<string>();
  private joined = false;
  private lastReply = 0;
  private nextConnect = 0;
  private nextValidation = 0;
  private validating = false;
  private version = "";
  private sequence = 0;
  private revision = "";
  private ref = 0;

  constructor(private chat: ChatViewProvider, private sessions: SessionStore, private root?: string) {}

  start(): void {
    this.timer = setInterval(() => this.tick(), 1000);
    this.tick();
  }

  async manage(): Promise<void> {
    const devices = this.devices;
    if (!devices || this.target !== identity()) {
      void vscode.window.showInformationMessage("请在受信任的工程中登录渡渡鸟默认云端，等待账号验证完成。");
      return;
    }
    const choices = devices.list().map(({ id, name }) => ({ id, label: name, description: id.slice(0, 10) }));
    if (!choices.length) {
      void vscode.window.showInformationMessage("暂无已授权手机。在手机登录同一账号，打开「设备」选择本工程。");
      return;
    }
    const item = await vscode.window.showQuickPick(choices, { placeHolder: "选择要解除授权的手机" });
    if (!item) return;
    const yes = await vscode.window.showWarningMessage(
      "解除 " + item.label + " 在这台电脑所有工程中的授权？运行中的任务会继续。", { modal: true }, "解除授权");
    if (yes) {
      devices.revoke(item.id);
      this.tick();
    }
  }

  /** 登录状态变化立即清空旧连接。云端验证失败时停止同步。 */
  private async validate(target: string): Promise<void> {
    const session = getCloudSession();
    if (!session) return;
    this.validating = true;
    try {
      const key = await mobileAccountKey(session);
      if (!this.timer || identity() !== target || target !== this.target) return;
      if (!key) {
        this.disconnect();
        // 账号已停用或凭据失效，等待重新登录。
        this.nextValidation = Infinity;
        return;
      }
      if (this.key.toString("hex") !== key) {
        this.disconnect();
        this.devices = new PhoneDevices(session.account.toLowerCase(), this.root);
        this.projectId = fingerprint(this.devices.desktop + ":" + getActiveWorkspacePath());
        this.key = Buffer.from(key, "hex");
        this.topic = "realtime:ddn-" + fingerprint("ddn-channel:" + key);
        this.boot = randomUUID();
        this.nextConnect = 0;
      }
      this.nextValidation = Date.now() + 300_000;
    } catch {
      if (target === this.target) {
        this.disconnect();
        this.nextValidation = Date.now() + 60_000;
      }
    } finally {
      this.validating = false;
    }
  }

  private connect(): void {
    const url = DEFAULT_CLOUD_ENDPOINT.replace("https:", "wss:") +
      "/realtime/v1/websocket?vsn=1.0.0&apikey=" + encodeURIComponent(DEFAULT_CLOUD_PUBLISHABLE_KEY);
    const ws = this.socket = new WebSocket(url, { handshakeTimeout: 10000, maxPayload: 180000 });
    this.joined = false;
    this.lastReply = Date.now();
    ws.on("open", () => {
      if (this.socket !== ws) return;
      this.push("phx_join", { config: { broadcast: { self: false, ack: false }, presence: { key: "" }, postgres_changes: [] } });
    });
    ws.on("message", raw => {
      if (ws !== this.socket) return;
      let packet;
      try { packet = JSON.parse(raw.toString()); } catch { return; }
      if (packet?.event === "phx_reply" && packet.payload?.status === "ok") {
        this.lastReply = Date.now();
        if (packet.topic === this.topic) {
          this.joined = true;
        }
      }
      if (packet?.event === "phx_error" || packet?.event === "phx_close") ws.close();
      if (packet?.topic === this.topic && packet.event === "broadcast" && packet.payload?.event === "phone") {
        const msg = openEnvelope(this.key, packet.payload.payload?.box);
        if (msg) void this.receive(msg);
      }
    });
    ws.on("error", () => ws.close());
    ws.on("close", () => {
      if (this.socket !== ws) return;
      this.socket = undefined;
      this.joined = false;
      this.nextConnect = Date.now() + 4000;
    });
  }

  private push(event: string, payload: object): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    const topic = event === "heartbeat" ? "phoenix" : this.topic;
    this.socket.send(JSON.stringify({ topic, event, payload, ref: String(++this.ref) }));
  }

  private tick(): void {
    const now = Date.now();
    const target = identity();
    if (this.target !== target) {
      this.disconnect();
      this.target = target;
      this.nextValidation = 0;
    }
    if (!target) return;
    if (now >= this.nextValidation && !this.validating) void this.validate(target);
    if (!this.devices || this.validating) return;
    if (!this.socket && now >= this.nextConnect) this.connect();
    if (now - this.lastReply > 35_000) this.socket?.terminate();
    else if (this.joined && now - this.lastReply > 18000) this.push("heartbeat", {});
    if (this.devices.hasPhones()) {
      if (!this.indicator) {
        this.indicator = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 50);
        this.indicator.text = "$(device-mobile) 手机已授权";
        this.indicator.tooltip = "渡渡鸟 · 点击管理这台电脑上的手机授权";
        this.indicator.command = "claudeBridge.phone";
        this.indicator.show();
      }
    } else {
      this.indicator?.dispose();
      this.indicator = undefined;
    }
    for (const peer of this.peers.values()) {
      if (!this.devices.allowed(peer.phone)) {
        this.reply(peer, "revoked");
        this.peers.delete(peer.phone);
      } else if (now - peer.lastPoll > 20000) this.peers.delete(peer.phone);
      else if (this.joined) this.sync(peer);
    }
  }

  private reply(peer: Peer, type: string, data: object = {}): void {
    if (!this.devices || (type === "state" && !this.devices.allowed(peer.phone))) return;
    const inner = seal(peer.key, {
      ...data, type, nonce: peer.nonce, projectId: this.projectId, project: vscode.workspace.name,
      computer: hostname(), allowed: this.devices.allowed(peer.phone), boot: this.boot,
      client: fingerprint(peer.phone), seq: ++this.sequence, at: Date.now()
    });
    const box = seal(this.key, { desktop: this.devices.desktop, phone: peer.phone, inner });
    this.push("broadcast", { type: "broadcast", event: "desktop", payload: { box } });
  }

  private async receive(msg: Record<string, unknown>): Promise<void> {
    const devices = this.devices;
    if (!devices || this.validating || Date.now() >= this.nextValidation || this.target !== identity()) return;
    const { phone, nonce, projectId, inner } = msg;
    if (typeof phone !== "string" || phone.length !== 124 || typeof nonce !== "string" || nonce.length !== 36 ||
        typeof msg.at !== "number" || Math.abs(Date.now() - msg.at) > 45_000) return;
    if (!msg.discover && projectId !== this.projectId) return;
    let key: Buffer;
    try { key = devices.sessionKey(phone, this.key.toString("hex")); } catch { return; }
    const peer: Peer = { phone, nonce, key, lastPoll: Date.now() };
    if (msg.discover) this.reply(peer, "device");
    if (projectId !== this.projectId || typeof inner !== "string") return;
    const command = openEnvelope(key, inner);
    if (!command || command.nonce !== nonce || command.projectId !== this.projectId ||
        command.boot !== this.boot || command.at !== msg.at) return;
    const { op, request } = command;

    if (op === "request" && !devices.allowed(phone)) {
      if (this.confirming || typeof request !== "string" || this.requested.has(request)) return;
      this.requested.add(request);
      this.confirming = true;
      const pin = fingerprint(phone + ":" + devices.desktop).slice(0, 6).toUpperCase();
      const name = String(command.name || "Android").replace(/[^\p{L}\p{N} ._-]/gu, "").slice(0, 48);
      const yes = await vscode.window.showWarningMessage(
        "确认 " + name + " 手机显示的校验码为 " + pin + "？授权后，这部手机可查看并操作本机同一账号下所有受信任的 VS Code 工程，可能修改文件或运行命令。",
        { modal: true }, "授权此手机"
      );
      if (devices !== this.devices || this.target !== identity()) return;
      this.confirming = false;
      if (!yes || this.validating || Date.now() >= this.nextValidation || Date.now() - peer.lastPoll > 90_000) return this.reply(peer, "denied");
      try { devices.approve(phone, name); }
      catch { return this.reply(peer, "denied"); }
    }
    if (!devices.allowed(phone)) return;
    if (op === "unbind") {
      devices.revoke(fingerprint(phone));
      this.peers.delete(phone);
      return this.reply(peer, "revoked");
    }
    if (op === "poll" || op === "request") {
      const previous = this.peers.get(phone);
      if (previous?.nonce === nonce) peer.image = previous.image;
      this.peers.set(phone, peer);
      return this.sync(peer, true);
    }
    if (op !== "send" && op !== "stop" && op !== "image" && op !== "handoff") return;
    const active = this.peers.get(phone);
    if (!active || active.nonce !== nonce || !this.refreshVersion()) return;
    if (command.version !== this.version) {
      if (op !== "image" && typeof command.version === "string" && command.version.length === 36) {
        this.sync(peer, true, "任务已变化，请核对电脑状态", command.version);
      }
      return;
    }

    // 每台已授权手机只暂存当前任务的一张图片，只有最终发送指令可以创建任务。
    const { hash, index, chunk } = command;
    if (op === "image") {
      if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash) ||
          typeof chunk !== "string" || chunk.length > 32000 ||
          typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= 16) return;
      if (index === 0) active.image = { version: this.version, hash, chunks: [] };
      const image = active.image;
      if (image?.version === this.version && image.hash === hash) image.chunks[index] = chunk;
      return;
    }
    const receipt = this.version;
    this.version = randomUUID();
    const upload = active.image;
    active.image = undefined;
    if (op === "handoff") {
      if (this.chat.phoneBusy) return this.sync(peer, true, "当前任务还未结束", receipt);
      const result = this.chat.phoneHandoff().catch(() => false);
      // 压缩可能超过手机回执超时。先确认受理，完成后同步新会话。
      if (this.chat.phoneBusy) this.sync(peer, true, "", receipt);
      const ok = await result;
      const current = this.peers.get(phone);
      if (current?.nonce === nonce && this.devices === devices && this.target === identity() &&
          !this.validating && Date.now() < this.nextValidation && devices.allowed(phone)) {
        this.sync(current, true, ok ? "" : "压缩未完成，请检查电脑端连接、额度及当前对话。", receipt);
      }
      return;
    }
    let image: Buffer | undefined;
    if (op === "send" && hash !== undefined) {
      const data = upload?.chunks.join("") ?? "";
      if (!upload || upload.version !== receipt || hash !== upload.hash || fingerprint(data) !== hash) {
        return this.sync(peer, true, "图片未传完整，请重新发送", receipt);
      }
      image = Buffer.from(data, "base64");
      if (image.length < 4 || image.readUInt16BE(0) !== 0xffd8 || image.at(-2) !== 255 || image.at(-1) !== 217) {
        return this.sync(peer, true, "图片格式错误，请重新选图", receipt);
      }
    }
    const error = this.chat.phoneCommand(op, typeof command.text === "string" ? command.text.trim() : "", image);
    this.sync(peer, true, error, receipt);
  }

  private refreshVersion() {
    const session = this.sessions.getSessionById(this.chat.phoneSessionId);
    if (!session) return;
    const revision = JSON.stringify([session.id, session.messages.at(-1)?.id, this.chat.phoneBusy]);
    if (this.revision !== revision) {
      this.version = randomUUID();
      this.revision = revision;
    }
    return session;
  }

  private sync(peer: Peer, force = false, error = "", receipt = ""): void {
    const session = this.refreshVersion();
    if (!session) return;
    const last = session.messages.at(-1);
    const state = {
      ...this.chat.phoneContext(session),
      account: getCloudSession()?.account, title: session.title,
      busy: this.chat.phoneBusy, version: this.version, error, receipt, supportsImage: true,
      messages: session.messages.slice(-6).map(m => ({
        role: m.role,
        text: (m.attachments?.some(a => a.type === "image") ? "「图片」\n\n" : "") + m.text.slice(-1800),
        failed: !!m.meta?.isError
      })),
      tools: last?.tools?.slice(-3).map(tool => ({ title: tool.displayName, state: tool.status })) || []
    };
    const serialized = JSON.stringify(state);
    if (!force && serialized === peer.lastState) return;
    peer.lastState = serialized;
    this.reply(peer, "state", state);
  }

  private disconnect(): void {
    this.socket?.close();
    this.socket = undefined;
    this.joined = false;
    this.devices = undefined;
    this.key = Buffer.alloc(0);
    this.peers.clear();
    this.requested.clear();
    this.confirming = false;
    this.version = this.revision = "";
    this.indicator?.dispose();
    this.indicator = undefined;
  }

  dispose(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.disconnect();
  }
}
