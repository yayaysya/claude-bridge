// 模拟 VS Code 窗口，验证扫码确认、指令去重和撤销。默认完全离线。
// DDN_TEST_RELAY=1 时在随机频道发送测试数据，仍不读取本地账号或执行模型。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { buildSync } = require("esbuild");
const { setTimeout: delay } = require("node:timers/promises");
const { randomBytes } = require("node:crypto");
const { EventEmitter } = require("node:events");

const live = process.env.DDN_TEST_RELAY === "1";
const source = buildSync({
  stdin: {
    contents: 'export * from "./src/phoneLink"; export * from "./src/phoneProtocol";',
    resolveDir: process.cwd(),
  },
  bundle: true, platform: "node", write: false,
  external: ["vscode", "ws", "qrcode", "./config"],
}).outputFiles[0].text;
let qr, approve, disposed, indicatorVisible = false;
const vscode = {
  StatusBarAlignment: { Right: 2 },
  ViewColumn: { Beside: 2 },
  workspace: { name: "Fixture", isTrusted: true, getConfiguration: () => ({ get: () => "" }) },
  window: {
    createStatusBarItem: () => ({
      show: () => { indicatorVisible = true; },
      dispose: () => { indicatorVisible = false; },
    }),
    createWebviewPanel: () => ({
      webview: {}, onDidDispose: fn => { disposed = fn; }, dispose: () => disposed(),
    }),
    showWarningMessage: () => new Promise(resolve => { approve = resolve; }),
    showInformationMessage: () => {},
  },
};
class LocalSocket extends EventEmitter {
  static OPEN = 1;
  static clients = new Set();
  constructor() {
    super();
    this.readyState = 1;
    LocalSocket.clients.add(this);
    setImmediate(() => this.emit("open"));
  }
  send(text) {
    const msg = JSON.parse(text);
    if (msg.event === "broadcast") {
      for (const peer of LocalSocket.clients) {
        if (peer !== this) setImmediate(() => peer.emit("message", text));
      }
    } else {
      setImmediate(() => this.emit("message", JSON.stringify({topic:msg.topic, event:"phx_reply", payload:{status:"ok"}})));
    }
  }
  close() { LocalSocket.clients.delete(this); this.emit("close"); }
}
const Socket = live ? require("ws") : LocalSocket;
const mock = {
  vscode, ws:Socket, qrcode: { toDataURL: raw => { qr = JSON.parse(raw); return "demo"; } },
  "./config": { getActiveWorkspacePath: () => "/fixture", getBridgeConfig: () => ({}) },
};
const output = { exports: {} };
// 仅替换账号读取函数，真实用户配置文件不参与测试。
const compiled = source.replace(/function getCloudSession\(\) \{/, 'function getCloudSession() { return {account:"fixture",loggedInAt:1};');
assert.notEqual(source, compiled);
new Function("module","require",compiled)(output, key => mock[key] || require(key));
const { PhoneLink, seal, openEnvelope, fingerprint } = output.exports;

async function until(predicate) {
  for(let n=0;n<240;n++) {
    if(predicate()) return;
    await delay(50);
  }
  assert.fail("等待配对事件超时");
}

test("手机配对后只受理当前任务的有效指令", async t => {
  const commands = [];
  const chat = {
    phoneBusy:false, phoneSessionId:"demo",
    phoneCommand(op, text) {
      this.phoneBusy = op === "send";
      commands.push([op,text]);
      return "";
    },
  };
  const link = new PhoneLink(chat, {getSessionById: () => ({id:"demo",title:"demo",messages:[]})});
  t.after(()=>link.dispose());
  await link.manage();
  await until(()=>link.joined);
  const topic = "realtime:ddn-" + fingerprint(qr.secret);
  const key = Buffer.from(qr.secret,"hex");
  const client = randomBytes(16).toString("hex");
  const phone = new Socket("wss://"+qr.ref+".supabase.co/realtime/v1/websocket?vsn=1.0.0&apikey="+qr.api);
  t.after(()=>phone.close());
  const states = [];
  let joined = false;
  let ref = 0;
  const push = (event,payload) => phone.send(JSON.stringify({topic,event,payload,ref:String(++ref)}));
  phone.on("open",()=>push("phx_join",{config:{broadcast:{self:false,ack:false},presence:{key:""},postgres_changes:[]}}));
  phone.on("message",raw=>{
    const pkt = JSON.parse(raw);
    if(pkt.event==="phx_reply") joined=pkt.payload.status==="ok";
    if(pkt.payload?.event==="desktop") states.push(openEnvelope(key,pkt.payload.payload.box));
  });
  const send = body => push("broadcast",{type:"broadcast",event:"phone",payload:{box:seal(key,{client,at:Date.now(),...body})}});
  await until(()=>joined);
  send({op:"poll"});
  await until(()=>approve);
  assert.equal(states.length,0);
  approve("授权此手机");
  await until(()=>states.length);
  assert.equal(indicatorVisible, true);
  const version = states[0].version;
  send({op:"send",version,text:"fixture"});
  send({op:"send",version,text:"duplicate"});
  await until(()=>states.length>=3);
  const next = states.at(-1).version;
  assert.notEqual(version,next);
  send({op:"stop",version:next,client:"0".repeat(32)});
  send({op:"stop",version:next,at:1});
  send({op:"stop",version:next});
  await until(()=>commands.length===2);
  assert.deepEqual(commands,[["send","fixture"],["stop",""]]);
  send({op:"unbind"});
  await until(()=>!link.timer);
  assert.equal(indicatorVisible, false);
});
