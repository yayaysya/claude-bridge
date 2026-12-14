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
after(() => {
  process.env.PATH = originalPath;
  fs.rmSync(dir, { recursive: true, force: true });
});
function fixture(name, content) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content, { mode: 0o700 });
  return file;
}
const vscode = fixture("vscode.js", "exports.workspace = {};");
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
  sshKeyPath: "unused", engine: "claude", permissionMode: "plan",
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

test("未收到远程回执时不显示已停止", async () => {
  fixture("ssh", "#!/bin/bash\ncat >/dev/null\nexit 255\n");
  const { handle, assistantMsg } = run("exit 0");
  client.abort();
  await handle.promise;
  assert.match(assistantMsg.text, /未确认远程任务/);
  assert.equal(assistantMsg.meta.isError, true);
});
