// 只使用临时设备和模拟账号。DDN_TEST_RELAY=1 时经真实中转服务交换模拟数据。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { buildSync } = require("esbuild");
const { setTimeout: delay } = require("node:timers/promises");
const { randomBytes, randomUUID } = require("node:crypto");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const live = process.env.DDN_TEST_RELAY === "1";
const source = buildSync({
  stdin: {
    contents: 'export * from "./src/phoneLink"; export * from "./src/phoneProtocol"; export * from "./src/phoneDevices";',
    resolveDir: process.cwd(),
  },
  bundle: true, platform: "node", write: false,
  external: ["vscode", "ws", "./cloudProfileClient", "./config"],
}).outputFiles[0].text;
const accountKey = randomBytes(32).toString("hex");
const root = fs.mkdtempSync(path.join(os.tmpdir(),"ddn-test-"));
let approve, promptCount = 0, indicatorVisible = false;
const vscode = {
  StatusBarAlignment: { Right: 2 },
  workspace: { name: "Fixture", isTrusted: true, getConfiguration: () => ({ get: () => "" }) },
  window: {
    createStatusBarItem: () => ({
      show: () => { indicatorVisible = true; },
      dispose: () => { indicatorVisible = false; },
    }),
    showWarningMessage: () => new Promise(resolve => { promptCount++; approve = resolve; }),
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
// 仅从源码读取公开中转地址和公开 API 参数，不接触本地登录文件。
const cloudSource = fs.readFileSync("src/cloudProfileClient.ts","utf8");
const cloud = {
  DEFAULT_CLOUD_ENDPOINT: cloudSource.match(/DEFAULT_CLOUD_ENDPOINT = "([^"]+)"/)[1],
  DEFAULT_CLOUD_PUBLISHABLE_KEY: cloudSource.match(/"([s]b_publishable_[^"]+)"/)[1],
  getCloudSession: () => ({account:"fixture",loggedInAt:1}),
  mobileAccountKey: async () => accountKey,
};
const mock = {
  vscode, ws:Socket, "./cloudProfileClient": cloud,
  "./config": { getActiveWorkspacePath: () => "/fixture", getBridgeConfig: () => ({}) },
};
const output = { exports: {} };
new Function("module","require",source)(output, key => mock[key] || require(key));
const { PhoneLink, PhoneDevices, seal, openEnvelope, fingerprint } = output.exports;

async function until(predicate) {
  for(let n=0;n<300;n++) {
    if(predicate()) return;
    await delay(50);
  }
  assert.fail("等待手机事件超时");
}

const commands = [];
const chat = {
  phoneBusy:false, phoneSessionId:"demo",
  phoneContext() {
    return {supportsHandoff:true, isHandingOff:!!this.compressing,
      sessionCacheInfo:{messageCount:25,lastReplyAt:1234,contextTokens:130000},
      quota:{fiveHour:{utilization:0.25}}};
  },
  async phoneHandoff() {
    commands.push(["handoff"]);
    this.phoneBusy = this.compressing = true;
    await delay(100);
    this.phoneBusy = this.compressing = false;
    return true;
  },
  phoneCommand(op, text, image) {
    this.phoneBusy = op === "send";
    commands.push(image ? [op,text,image] : [op,text]);
    return "";
  },
};
async function launch() {
  const link = new PhoneLink(chat, {getSessionById: () => ({id:"demo",title:"demo",messages:[]})},root);
  link.start();
  await until(()=>link.joined);
  return link;
}

test("手机首次授权、重启恢复、防止串工程和重复执行、跨窗口撤销", async t => {
  let link = await launch();
  t.after(()=>{link.dispose();fs.rmSync(root,{recursive:true});});
  const device = new PhoneDevices("test-android", root);
  const phone = device.desktop;
  const nonce = randomUUID();
  const desktop = link.devices.desktop;
  const wrongKey = randomBytes(32);
  // 模拟手机必须和真实协议一样，使用手机在前、电脑在后的派生顺序。
  const shared = require("node:crypto").diffieHellman({privateKey:device.key,
    publicKey:require("node:crypto").createPublicKey(link.devices.key)}).toString("hex");
  const channel = Buffer.from(fingerprint(["ddn-link",accountKey,shared,phone,desktop].join(":")),"hex");
  const outer = Buffer.from(accountKey,"hex");
  const socket = new Socket(cloud.DEFAULT_CLOUD_ENDPOINT.replace("https:","wss:")+
    "/realtime/v1/websocket?vsn=1.0.0&apikey="+cloud.DEFAULT_CLOUD_PUBLISHABLE_KEY);
  t.after(()=>socket.close());
  const states = [];
  let joined = false;
  let ref = 0;
  const topic = link.topic;
  const push = (event,payload) => socket.send(JSON.stringify({topic,event,payload,ref:String(++ref)}));
  socket.on("open",()=>push("phx_join",{config:{broadcast:{self:false,ack:false},presence:{key:""},postgres_changes:[]}}));
  socket.on("message",raw=>{
    const pkt = JSON.parse(raw);
    if(pkt.event==="phx_reply") joined=pkt.payload.status==="ok";
    if(pkt.payload?.event==="desktop") {
      const envelope = openEnvelope(outer,pkt.payload.payload.box);
      states.push(openEnvelope(channel,envelope.inner));
    }
  });
  const send = (op, body={}, cipher=channel) => {
    const at = body.at ?? Date.now();
    const projectId = link.projectId;
    const inner = seal(cipher,{nonce,at,projectId,boot:link.boot,op,...body});
    const box = seal(outer,{phone,nonce,projectId,at,inner,discover:op==="discover"});
    push("broadcast",{type:"broadcast",event:"phone",payload:{box}});
  };
  await until(()=>joined);
  send("discover");
  await until(()=>states.length);
  assert.equal(states[0].allowed,false);
  assert.equal(states[0].messages,undefined);
  send("poll");
  send("request",{request:randomUUID()});
  await until(()=>approve);
  assert.equal(states.length,1);
  approve("授权此手机");
  await until(()=>states.at(-1).type==="state");
  const first = states.at(-1).version;
  const otherWorkspace = new PhoneDevices("fixture",root);
  assert.equal(otherWorkspace.allowed(phone), true);
  assert.equal(new PhoneDevices("other-account",root).allowed(phone), false);
  const boot = link.boot;
  link.dispose();
  link = await launch();
  assert.equal(link.devices.desktop,desktop);
  assert.equal(indicatorVisible,true);
  send("poll");
  await until(()=>states.at(-1).boot===link.boot);
  assert.equal(promptCount,1);
  const version = states.at(-1).version;
  assert.notEqual(first,version);
  send("send",{version,text:"stale",boot});
  send("send",{version,text:"other",projectId:"other"});
  send("send",{version,text:"bad key"},wrongKey);
  send("send",{version,text:"expired",at:1});
  send("send",{version,text:"fixture"});
  send("send",{version,text:"duplicate"});
  await until(()=>states.at(-1).error);
  send("stop",{version:states.at(-1).version});
  await until(()=>commands.length===2 && !states.at(-1).busy);
  assert.equal(states.at(-1).supportsImage, true);
  const bytes = Buffer.concat([Buffer.from([255,216]),randomBytes(383996),Buffer.from([255,217])]);
  const data = bytes.toString("base64");
  const hash = fingerprint(data);
  const chunks = data.match(/.{1,32000}/g);
  const incomplete = states.at(-1).version;
  send("image",{version:incomplete,hash,index:0,chunk:chunks[0]});
  send("send",{version:incomplete,hash,text:"不能只发文字"});
  await until(()=>states.at(-1).receipt===incomplete);
  assert.match(states.at(-1).error,/图片未传完整/);
  assert.equal(commands.length,2);
  const photo = states.at(-1).version;
  chunks.forEach((chunk,index)=>{
    send("image",{version:photo,hash,index,chunk});
    if(index===0) send("poll");
  });
  send("send",{version:photo,hash,text:"截图"});
  await until(()=>states.at(-1).receipt===photo);
  assert.equal(states.at(-1).error,"");
  assert.deepEqual(commands.pop(),["send","截图",bytes]);
  send("stop",{version:states.at(-1).version});
  await until(()=>!states.at(-1).busy);
  assert.deepEqual(commands.pop(),["stop",""]);
  assert.equal(states.at(-1).sessionCacheInfo.messageCount,25);
  assert.equal(states.at(-1).quota.fiveHour.utilization,0.25);
  const before = states.at(-1).version;
  send("handoff",{version:before});
  send("handoff",{version:before});
  await until(()=>states.some(s=>s.receipt===before && s.isHandingOff));
  await until(()=>states.at(-1).receipt===before && !states.at(-1).busy);
  assert.deepEqual(commands.pop(),["handoff"]);
  const latest = states.at(-1).version;
  new PhoneDevices("fixture",root).revoke(fingerprint(phone));
  send("send",{version:latest,text:"revoked"});
  await until(()=>states.at(-1).type==="revoked");
  assert.equal(indicatorVisible,false);
  assert.deepEqual(commands,[["send","fixture"],["stop",""]]);
  vscode.workspace.isTrusted=false;
  link.tick();
  assert.equal(link.socket,undefined);
  vscode.workspace.isTrusted=true;
  let checks=0;
  cloud.mobileAccountKey=async()=>{checks++;return undefined;};
  link.tick();
  await until(()=>!link.validating);
  link.tick();
  assert.equal(checks,1);
  assert.equal(link.devices,undefined);
  assert.equal(link.socket,undefined);
});
