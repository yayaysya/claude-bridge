/** 按需开启的单窗口手机遥控。配对只在当前登录和工程有效，不保存二维码。 */
import * as vscode from "vscode";
import { randomBytes, randomUUID } from "node:crypto";
import * as QRCode from "qrcode";
import WebSocket = require("ws");
import { getActiveWorkspacePath, getBridgeConfig } from "./config";
import { DEFAULT_CLOUD_ENDPOINT, DEFAULT_CLOUD_PUBLISHABLE_KEY, getCloudSession } from "./cloudProfileClient";
import { fingerprint, openEnvelope, seal } from "./phoneProtocol";
import type { ChatViewProvider } from "./chatViewProvider";
import type { SessionStore } from "./sessionStore";

function identity(): string {
  const cfg = getBridgeConfig();
  const login = getCloudSession();
  return JSON.stringify([getActiveWorkspacePath(), login?.account, login?.loggedInAt, cfg.engine,
    cfg.sshHost, cfg.sshPort, cfg.sshUser, cfg.remotePort, cfg.sshKeyPath]);
}

export class PhoneLink {
  private socket?: WebSocket;
  private panel?: vscode.WebviewPanel;
  private indicator?: vscode.StatusBarItem;
  private timer?: NodeJS.Timeout;
  private key = Buffer.alloc(0);
  private topic = "";
  private target = "";
  private authorized = "";
  private confirming = false;
  private expires = 0;
  private joined = false;
  private lastReply = 0;
  private lastPoll = 0;
  private lastState = "";
  private version = "";
  private sequence = 0;
  private generation = 0;
  private revision = "";
  private ref = 0;

  constructor(private chat: ChatViewProvider, private sessions: SessionStore) {}

  async manage(): Promise<void> {
    if (this.timer) {
      const choice = await vscode.window.showWarningMessage(
        "要关闭当前工程的手机连接吗？已发出的任务会继续执行。", { modal: true }, "解除授权"
      );
      if (choice === "解除授权") this.dispose();
      return;
    }
    if (!vscode.workspace.isTrusted || !getActiveWorkspacePath() || !getCloudSession()) {
      void vscode.window.showWarningMessage("请先登录渡渡鸟，并打开受信任的工程。");
      return;
    }
    const custom = vscode.workspace.getConfiguration("claudeBridge").get<string>("cloudEndpoint", "");
    if (custom && custom.replace(/\/+$/, "") !== DEFAULT_CLOUD_ENDPOINT) {
      void vscode.window.showWarningMessage("当前预览版仅支持默认云端的手机配对。");
      return;
    }
    this.generation++;
    this.target = identity();
    this.key = randomBytes(32);
    this.topic = "realtime:ddn-" + fingerprint(this.key.toString("hex"));
    this.expires = Date.now() + 120_000;
    this.timer = setInterval(() => this.tick(), 800);
    const qr = JSON.stringify({ v: 1, secret: this.key.toString("hex"),
      ref: new URL(DEFAULT_CLOUD_ENDPOINT).hostname.split(".")[0], api: DEFAULT_CLOUD_PUBLISHABLE_KEY });
    const panel = this.panel = vscode.window.createWebviewPanel(
      "ddn.phone", "渡渡鸟 · 手机配对", vscode.ViewColumn.Beside, { enableScripts: false }
    );
    panel.onDidDispose(() => { if (this.panel === panel && !this.authorized) this.dispose(); });
    panel.webview.html = "<p>正在连接配对服务…</p>";
    const data = await QRCode.toDataURL(qr, { width: 420 });
    if (this.panel !== panel) return;
    this.qrHtml = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
      <main style="text-align:center;padding:22px"><h2>用渡渡鸟扫码</h2>
      <p>手机 → 设备 → 扫码配对</p><img style="max-width:100%" src="${data}">
      <p>二维码两分钟内有效，请勿转发。关闭此页可取消。</p></main>`;
    this.connect();
  }

  private qrHtml = "";

  private connect(): void {
    const url = DEFAULT_CLOUD_ENDPOINT.replace("https:", "wss:") +
      "/realtime/v1/websocket?vsn=1.0.0&apikey=" + encodeURIComponent(DEFAULT_CLOUD_PUBLISHABLE_KEY);
    const ws = this.socket = new WebSocket(url, { handshakeTimeout: 10000, maxPayload: 64000 });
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
          if (this.panel) this.panel.webview.html = this.qrHtml;
        }
      }
      if (packet?.event === "phx_error" || packet?.event === "phx_close") ws.close();
      if (packet?.topic === this.topic && packet.event === "broadcast" && packet.payload?.event === "phone") {
        const msg = openEnvelope(this.key, packet.payload.payload?.box);
        if (msg) void this.receive(msg);
      }
    });
    ws.on("error", () => {
      if (ws === this.socket && this.panel) this.panel.webview.html = "<p>配对服务连接失败，正在重连。请检查网络。</p>";
    });
    ws.on("close", () => {
      if (this.socket !== ws) return;
      this.joined = false;
      const epoch = this.generation;
      setTimeout(() => { if (epoch === this.generation && this.timer) this.connect(); }, 4000);
    });
  }

  private push(event: string, payload: object): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    const topic = event === "heartbeat" ? "phoenix" : this.topic;
    this.socket.send(JSON.stringify({ topic, event, payload, ref: String(++this.ref) }));
  }

  private tick(): void {
    const now = Date.now();
    if ((!this.authorized && now > this.expires) || !vscode.workspace.isTrusted || identity() !== this.target) {
      this.dispose();
      void vscode.window.showInformationMessage("手机配对已到期，或当前账号、工程、服务器已变更。请重新配对。");
      return;
    }
    if (now - this.lastReply > 35_000) this.socket?.terminate();
    else if (this.joined && now - this.lastReply > 18000) this.push("heartbeat", {});
    if (this.authorized && this.joined && now - this.lastPoll < 25000) this.sync();
  }

  private async receive(msg: Record<string, unknown>): Promise<void> {
    const client = String(msg.client || "");
    if (!/^[a-f0-9]{32}$/.test(client) || typeof msg.at !== "number" || Math.abs(Date.now() - msg.at) > 45000) return;
    if (this.target !== identity() || !vscode.workspace.isTrusted) return;
    if (!this.authorized) {
      if (this.confirming || msg.op !== "poll" || Date.now() > this.expires) return;
      this.confirming = true;
      const epoch = this.generation;
      const pin = fingerprint(client).slice(0, 6).toUpperCase();
      const yes = await vscode.window.showWarningMessage(
        `确认手机上显示的校验码为 ${pin}？授权后手机可查看本窗口当前对话、发消息、停止任务。手机指令将沿用电脑的工具权限，可能修改文件或运行命令。`,
        { modal: true }, "授权此手机"
      );
      if (epoch !== this.generation) return;
      this.confirming = false;
      if (!yes || Date.now() > this.expires || this.target !== identity() || !vscode.workspace.isTrusted) return this.dispose();
      this.authorized = client;
      this.qrHtml = "";
      this.panel?.dispose();
      this.panel = undefined;
      this.indicator = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 50);
      this.indicator.text = "$(device-mobile) 手机已授权";
      this.indicator.tooltip = "渡渡鸟 · 手机可以查看当前会话并控制任务，点击解除授权";
      this.indicator.command = "claudeBridge.phone";
      this.indicator.show();
    }
    if (client !== this.authorized) return;
    this.lastPoll = Date.now();
    if (msg.op === "unbind") return this.dispose();
    if (msg.op === "poll") return this.sync(true);
    if (msg.op !== "send" && msg.op !== "stop") return;
    this.sync();
    // 每次状态变化或命令受理后换票，旧任务的请求无法再次执行。
    if (msg.version !== this.version) return this.sync(true, "任务已变化，请核对电脑状态");
    this.version = randomUUID();
    const error = this.chat.phoneCommand(msg.op, typeof msg.text === "string" ? msg.text.trim() : "");
    this.sync(true, error);
  }

  private sync(force = false, error = ""): void {
    const session = this.sessions.getSessionById(this.chat.phoneSessionId);
    if (!session) return;
    const last = session.messages.at(-1);
    const revision = JSON.stringify([session.id, last?.id, this.chat.phoneBusy]);
    if (this.revision !== revision) {
      this.version = randomUUID();
      this.revision = revision;
    }
    const state = {
      account: getCloudSession()?.account, project: vscode.workspace.name, title: session.title,
      busy: this.chat.phoneBusy, version: this.version, error,
      messages: session.messages.slice(-6).map(m => ({ role: m.role, text: m.text.slice(-1800), failed: !!m.meta?.isError })),
      tools: last?.tools?.slice(-3).map(tool => ({ title: tool.displayName, state: tool.status })) || []
    };
    const serialized = JSON.stringify(state);
    if (!force && serialized === this.lastState) return;
    this.lastState = serialized;
    const box = seal(this.key, { ...state, client: this.authorized, seq: ++this.sequence, at: Date.now() });
    this.push("broadcast", { type: "broadcast", event: "desktop", payload: { box } });
  }

  dispose(): void {
    this.generation++;
    clearInterval(this.timer);
    this.timer = undefined;
    const panel = this.panel;
    this.panel = undefined;
    panel?.dispose();
    this.indicator?.dispose();
    this.indicator = undefined;
    this.socket?.close();
    this.socket = undefined;
    this.key = Buffer.alloc(0);
    this.qrHtml = this.authorized = this.lastState = this.revision = "";
    this.lastPoll = 0;
    this.confirming = false;
  }
}
