const { test } = require("node:test");
const assert = require("node:assert/strict");
const { buildSync } = require("esbuild");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const source = buildSync({
  stdin: {
    contents: 'export * from "./src/bridgeManager"; export * from "./src/config";',
    resolveDir: process.cwd(),
  },
  bundle: true, platform: "node", write: false, external: ["vscode"],
}).outputFiles[0].text;

let proxySetting;
const vscode = { workspace: { getConfiguration: () => ({
  inspect: key => key === "sshProxy" ? { globalValue: proxySetting } : undefined,
  get: (_, fallback) => fallback,
}) } };
const fixture = {};
const load = new Function("module", "require", source);
load(fixture, name => name === "vscode" ? vscode :
  name === "child_process" ? { spawn: () => assert.fail("不应创建 SSH 进程") } : require(name));
const api = fixture.exports;
const cfg = api.getBridgeConfig();
const failed = { sshOk: true, mcpOk: false, gatewayOk: false, errorText: "curl: (7)" };

function makeWindow() {
  return Object.assign(Object.create(api.BridgeManager.prototype), {
    state: { status: "connected" }, connectionEpoch: 1, consecutiveHealthFailures: 0,
    logger: { info() {}, warn() {}, error() {} },
    localMcps: { getGatewayPort: () => 1234 },
    isTcpListening: async () => true,
    probeRemoteBridge: async () => failed,
  });
}

test("手动选择优先于档案，清除后恢复档案", () => {
  api.setActiveProfileResolver(() => ({ ...cfg, sshProxy: "off" }));
  proxySetting = "http://127.0.0.1:7890";
  assert.equal(api.resolveSshProxy(api.getBridgeConfig()).port, 7890);
  proxySetting = undefined;
  assert.equal(api.resolveSshProxy(api.getBridgeConfig()), undefined);
});

test("其他窗口持锁时禁止建隧道，拿锁后复查并复用", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ddn-lock-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lock = path.join(dir, "test.lock");
  const owner = makeWindow();
  const peer = makeWindow();
  peer.getTunnelLockPath = () => lock;
  peer.waitForTunnelLockRelease = async () => {};
  assert.ok(owner.tryAcquireTunnelLock(lock));
  assert.equal((await peer.ensureTunnel(cfg, 1234, 1)).ok, false);
  assert.ok(fs.existsSync(lock));
  owner.releaseTunnelLock(lock);
  let count = 0;
  peer.probeRemoteBridge = async () => ++count === 1 ? failed : { gatewayOk: true, mcpOk: true };
  assert.ok((await peer.ensureTunnel(cfg, 1234, 1)).ok);
  assert.equal(fs.existsSync(lock), false);
});

test("探测超时不抢占端口", async () => {
  const peer = makeWindow();
  peer.getTunnelLockPath = () => assert.fail("超时不应尝试拿锁");
  peer.probeRemoteBridge = async () => ({ ...failed, errorText: "curl: (28) timeout" });
  assert.equal((await peer.ensureTunnel(cfg, 1234, 1)).ok, false);
});

test("共享窗口连续失败三次才重连，中途恢复重新计数", async t => {
  const peer = makeWindow();
  let tick;
  t.mock.method(global, "setInterval", callback => { tick = callback; return 1; });
  let reconnects = 0;
  peer.triggerHealthReconnect = () => reconnects++;
  peer.startHealthCheck();
  await tick();
  peer.probeRemoteBridge = async () => ({ mcpOk: true, gatewayOk: true });
  await tick();
  peer.probeRemoteBridge = async () => failed;
  await tick();
  await tick();
  assert.equal(reconnects, 0);
  await tick();
  assert.equal(reconnects, 1);
});
