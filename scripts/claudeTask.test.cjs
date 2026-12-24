// 离线回归测试：模拟 SSH 和 CLI，真实启动本机 Python 进程，不连接服务器。
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { buildSync } = require("esbuild");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ddn-test-"));
const originalPath = process.env.PATH;
const originalHome = process.env.HOME;
process.env.HOME = dir;
after(() => {
  process.env.PATH = originalPath;
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  fs.rmSync(dir, { recursive: true, force: true });
});
function fixture(name, content) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content, { mode: 0o700 });
  return file;
}
const vscode = fixture("vscode.js", "exports.workspace = {getConfiguration:()=>({get:(_,fallback)=>fallback,inspect:()=>undefined})};");
const bundle = path.join(dir, "test.cjs");
buildSync({
  stdin: {
    contents: 'export * from "./src/claudeClient"; export * from "./src/claudeTask"; export * from "./src/chatViewProvider";',
    resolveDir: process.cwd(),
  },
  outfile: bundle, platform: "node", bundle: true, alias: { vscode },
});
const { ClaudeClient, ChatViewProvider, backgroundPaused, canRetryModel } = require(bundle);
fixture("ssh", '#!/bin/bash\nexec /bin/bash -c "${!#}"\n');
process.env.PATH = dir + ":" + originalPath;
const cfg = {
  sshUser: "demo", sshHost: "offline", sshPort: 22, sshProxy: "off",
  sshKeyPath: "unused", remotePort: 7676, engine: "claude", permissionMode: "plan",
};
const client = new ClaudeClient({ appendLine() {} });
function run(script, prompt = "测试\n第二行") {
  cfg.remoteClaudePath = fixture("fake-cli", "#!/bin/bash\n" + script);
  const assistantMsg = { text: "" };
  const callbacks = { onSessionId() {}, onUpdate() {} };
  const handle = client.runTurn({ cfg, assistantMsg, callbacks, prompt });
  return { handle, assistantMsg };
}

test("准备期间阻止发送、重试、工作流和压缩并发，完成后释放", async () => {
  const view = Object.create(ChatViewProvider.prototype);
  let count = 0;
  let release;
  view.taskState = "idle";
  view.syncState = () => {};
  view.dispatchMessage = () => {
    count++;
    return new Promise(resolve => { release = resolve; });
  };
  const first = view.handleWebviewMessage({ type: "send" });
  for (const type of ["send", "retryMessage", "workflowAction", "handoffSession"]) {
    await view.handleWebviewMessage({ type });
  }
  assert.equal(count, 1);
  release();
  await first;
  assert.equal(view.taskState, "idle");
});

test("认证失败暂停，正常对话恢复，中文和换行不丢失", async () => {
  const denied = run("echo 'Invalid API key' >&2; exit 1");
  await denied.handle.promise;
  assert.equal(denied.assistantMsg.meta.isError, true);
  assert.equal(backgroundPaused(cfg), true);
  assert.equal(backgroundPaused({ ...cfg, sshUser: "other" }), false);
  const normal = run(`[[ "$(cat)" == $'测试\\n第二行' ]] || exit 1
echo '{"type":"result","result":"正常"}'`);
  await normal.handle.promise;
  assert.equal(normal.assistantMsg.text, "正常");
  assert.equal(backgroundPaused(cfg), false);
});

test("忽略 TERM 的任务也要在确认退出后才能释放", { timeout: 8000 }, async () => {
  const pidFile = path.join(dir, "pid");
  const { handle, assistantMsg } = run(`trap '' TERM
echo $$ > "${pidFile}"
exec sleep 12`);
  for (let i = 0; i < 100 && !fs.existsSync(pidFile); i++) await delay(20);
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  handle.abort();
  assert.equal(client.isRunning(), true);
  await handle.promise;
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  assert.match(assistantMsg.text, /已手动停止/);
  assert.equal(client.isRunning(), false);
});

test("仅明确的模型错误允许回退", () => {
  for (const reason of ["Invalid authentication credentials", "Invalid session", "Invalid API key",
    "permission denied", "403 model not found", "unknown model: rate limit", "file not found",
    "invalid model response", "model request failed"]) {
    assert.equal(canRetryModel(reason), false, reason);
  }
  for (const reason of ["model not found", "unknown model: sonnet", "Invalid model: sonnet"]) {
    assert.equal(canRetryModel(reason), true, reason);
  }
});

test("记忆压缩认证失败只调一次，模型不存在只回退一次", async () => {
  const count = path.join(dir, "calls");
  for (const [reason, expected] of [["Invalid API key", 1], ["Model not found", 2]]) {
    fs.writeFileSync(count, "");
    cfg.remoteClaudePath = fixture("summary", `cat >/dev/null
echo x >> "${count}"
echo '{"type":"result","is_error":true,"result":"${reason}"}'
exit 1`);
    const result = await client.generateHandoffSummary(cfg, { mode: "cold-stateless", transcript: "测试" });
    assert.equal(result.ok, false);
    assert.equal(fs.readFileSync(count, "utf8").trim().split("\n").length, expected);
  }
});

test("未收到远程回执时不显示已停止", async (t) => {
  const original = fs.readFileSync(path.join(dir, "ssh"));
  t.after(() => fixture("ssh", original));
  fixture("ssh", "#!/bin/bash\ncat >/dev/null\nexit 255\n");
  const { handle, assistantMsg } = run("exit 0");
  client.abort();
  await handle.promise;
  assert.match(assistantMsg.text, /未确认远程任务/);
  assert.equal(assistantMsg.meta.isError, true);
});

test("手机文字和图片独立发送，不使用或清空电脑草稿，保留并发保护", async () => {
  const view = Object.create(ChatViewProvider.prototype);
  const draft = [{type:"file",filePath:"desktop.txt"}];
  const session = {draftText:"电脑草稿",draftAttachments:draft,messages:[]};
  view.taskState = "idle";
  view.sessions = {getActiveSession:()=>session,save(){}};
  view.bridge = {getState:()=>({status:"connected"})};
  view.claude = {isRunning:()=>false};
  view.syncState = () => {};
  view.isColdLongSession = () => false;
  view.executeAssistantTurn = async () => {};
  ChatViewProvider.IMAGE_CACHE_DIR = dir;
  assert.equal(view.phoneCommand("send","手机文字"),"");
  assert.equal(view.phoneCommand("send","重复"),"当前任务还未结束");
  await delay(0);
  assert.equal(session.messages[0].attachments,undefined);
  const bytes = Buffer.from([255,216,255,217]);
  assert.equal(view.phoneCommand("send","",bytes),"");
  await delay(0);
  const photo = session.messages[2];
  assert.equal(photo.attachments.length,1);
  assert.equal(photo.attachments[0].mimeType,"image/jpeg");
  assert.deepEqual(fs.readFileSync(photo.attachments[0].filePath),bytes);
  assert.equal(session.draftText,"电脑草稿");
  assert.equal(session.draftAttachments,draft);
  await view.handleWebviewMessage({type:"send",text:session.draftText});
  assert.deepEqual(session.messages[4].attachments,draft);
  assert.equal(session.draftText,"");
  assert.deepEqual(session.draftAttachments,[]);
});

test("大图和文字经模拟 SSH 完整到达命令行输入", async () => {
  const input = path.join(dir, "image-input.json");
  cfg.remoteClaudePath = fixture("photo-cli", `#!/bin/bash
cat > "${input}"
echo '{"type":"result","result":"已收到图片"}'`);
  const assistantMsg = { text: "" };
  const base64 = Buffer.alloc(384000, 123).toString("base64");
  const handle = client.runTurn({
    cfg, prompt:"查看截图", assistantMsg, callbacks:{ onSessionId() {}, onUpdate() {} },
    images:[{label:"手机图片.jpg",mimeType:"image/jpeg",base64}],
  });
  await handle.promise;
  assert.equal(assistantMsg.text, "已收到图片");
  const { content } = JSON.parse(fs.readFileSync(input, "utf8")).message;
  assert.equal(content[0].source.media_type,"image/jpeg");
  assert.equal(content[0].source.data,base64);
  assert.deepEqual(content[1],{type:"text",text:"查看截图"});
});

test("手机压缩使用完整会话统计，不泄露摘要，避免重复压缩", async () => {
  const view = Object.create(ChatViewProvider.prototype);
  const session = {id:"a",title:"原对话",profileId:"p",messages:Array.from({length:24},
    ()=>({role:"assistant",text:"已回复",timestamp:1234}))};
  const sessions = [session];
  view.taskState = "idle";
  view.profiles = {getActiveProfile:()=>({id:"p"})};
  view.sessions = {
    getActiveSession:()=>sessions[0],listSessions:()=>sessions,
    getQuota:()=>({fiveHour:{utilization:0.4,resetsAt:4000000000},lastContextTokens:130000}),
    createSession:()=>{sessions.unshift({id:"b",messages:[]});return sessions[0];},save(){}
  };
  view.bridge = {getState:()=>({status:"connected"})};
  view.claude = {isRunning:()=>false,generateHandoffSummary:async()=>({ok:true,summary:"内部摘要"})};
  view.syncState = view.maybeAutoRefreshQuotaAfterTurn = ()=>{};
  const info = view.phoneContext(session);
  assert.equal(info.sessionCacheInfo.messageCount,24);
  assert.equal(info.sessionCacheInfo.lastReplyAt,1234);
  assert.equal(info.sessionCacheInfo.contextTokens,130000);
  assert.equal(info.quota.fiveHour.utilization,0.4);
  const request = view.phoneHandoff();
  assert.equal(view.phoneBusy,true);
  assert.equal(await view.phoneHandoff(),false);
  assert.equal(await request,true);
  assert.equal(sessions[0].handoff.sourceSessionId,"a");
  assert.equal(view.phoneContext(session).supportsHandoff,false);
  assert.equal(JSON.stringify(view.phoneContext(session)).includes("内部摘要"),false);
});

test("Claude 进程仅使用本设备配置，命令行不携带网关口令", async () => {
  const { handle, assistantMsg } = run(`cat >/dev/null
[[ "$1" == "--strict-mcp-config" && "$2" == "--mcp-config" ]] || exit 1
[[ "$3" == "$HOME"/.claude-bridge/mcp/*-7676.json ]] || exit 2
[[ "$*" != *"$(cat "$HOME/.claude-bridge/gateway-token")"* ]] || exit 3
echo '{"type":"result","result":"独立配置"}'`);
  await handle.promise;
  assert.equal(assistantMsg.text, "独立配置");
});
