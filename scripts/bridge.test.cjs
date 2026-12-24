const { test } = require("node:test");
const assert = require("node:assert/strict");
const { buildSync } = require("esbuild");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const source = buildSync({
  stdin: {
    contents: 'export * from "./src/bridgeManager"; export * from "./src/config"; export * from "./src/localMcpManager"; export * from "./src/mcpDevice";',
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
const commands = {
  spawn: () => assert.fail("不应创建 SSH 进程"),
  execFile: () => assert.fail("不应执行真实 SSH 命令"),
};
const load = new Function("module", "require", source);
load(fixture, name => name === "vscode" ? vscode :
  name === "child_process" ? commands : require(name));
const api = fixture.exports;
const cfg = api.getBridgeConfig();
const failed = { sshOk: true, curlCode: 7, mcpOk: false, gatewayOk: false, errorText: "curl: (7)" };

function makeWindow() {
  return Object.assign(Object.create(api.BridgeManager.prototype), {
    state: { status: "connected" }, connectionEpoch: 1, consecutiveHealthFailures: 0, reconnectAttempts: 0,
    logger: { info() {}, warn() {}, error() {} },
    localMcps: { getGatewayPort: () => 1234, remoteGatewayPort: () => 17676 },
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

const timeout = { ...failed, curlCode: 28, errorText: "SSH 已连通，网关超时" };

test("根据远端退出码区分端口未监听、网关超时和 SSH 故障", async t => {
  const peer = makeWindow();
  delete peer.probeRemoteBridge;
  let code = 7;
  t.mock.method(commands, "execFile", (_, args, options, callback) => {
    assert.match(args.at(-1), /^curl .*17676\/health$/);
    callback({ code }, "", "error");
  });
  const closed = await peer.probeRemoteBridge(cfg, 17676);
  assert.equal(closed.curlCode, 7);
  code = 28;
  const slow = await peer.probeRemoteBridge(cfg, 17676);
  assert.equal(slow.sshOk, true);
  assert.match(slow.errorText, /SSH 已连通/);
  code = 255;
  const offline = await peer.probeRemoteBridge(cfg, 17676);
  assert.equal(offline.sshOk, false);
  assert.equal(offline.curlCode, undefined);
});

test("网关超时不抢占端口，也不触发代理回退", async () => {
  const peer = makeWindow();
  peer.getTunnelLockPath = () => assert.fail("超时不应尝试拿锁");
  peer.probeRemoteBridge = async () => timeout;
  const result = await peer.ensureTunnel({ ...cfg, autoReconnect: false }, 1234, 1);
  assert.equal(result.ok, false);
  assert.equal(result.skipDirectFallback, true);
  assert.equal(result.reason, timeout.errorText);
});

test("SSH 已通时等待网关恢复，直接复用原隧道", async () => {
  const peer = makeWindow();
  peer.reconnectAttempts = 1;
  peer.setState = state => { peer.state = state; };
  peer.delay = async () => {};
  peer.getTunnelLockPath = () => assert.fail("网关恢复后无需拿锁");
  const results = [timeout, timeout, { sshOk: true, gatewayOk: true, mcpOk: true }];
  peer.probeRemoteBridge = async () => results.shift();
  const result = await peer.ensureTunnel({ ...cfg, autoReconnect: true }, 1234, 1);
  assert.equal(result.ok, true);
  assert.equal(results.length, 0);
});

test("等待网关时手动断开会终止探测", async () => {
  const peer = makeWindow();
  peer.reconnectAttempts = 1;
  peer.setState = state => { peer.state = state; };
  peer.delay = async () => { peer.manualDisconnected = true; };
  let count = 0;
  peer.probeRemoteBridge = async () => { count++; return timeout; };
  const result = await peer.ensureTunnel({ ...cfg, autoReconnect: true }, 1234, 1);
  assert.equal(result.ok, false);
  assert.equal(count, 1);
});

test("SSH 握手失败仍允许自动模式切换线路", async () => {
  const peer = makeWindow();
  peer.probeRemoteBridge = async () => ({ sshOk: false, errorText: "connection timed out" });
  const result = await peer.ensureTunnel(cfg, 1234, 1);
  assert.equal(result.skipDirectFallback, false);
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

test("探测日志记录耗时和身份匹配结果，不记录网关正文", async t => {
  const peer = makeWindow();
  delete peer.probeRemoteBridge;
  const logs = [];
  peer.logger.info = (_, message) => logs.push(message);
  peer.localMcps.machineId = "private-id";
  t.mock.method(commands, "execFile", (_, args, options, callback) => {
    assert.match(args.at(-1), /%\{time_starttransfer\}/);
    callback(null, '{"id":"private-id"}', "DDN_TIME=200,0.001,0.501,0.502");
  });
  const result = await peer.probeRemoteBridge(cfg, 17676);
  assert.equal(result.gatewayOk, true);
  assert.match(logs[0], /HTTP=200.*0.001\/0.501\/0.502.*本机/);
  assert.doesNotMatch(logs[0], /private-id/);
});

test("断线快照区分本机网关和代理端口", async () => {
  const peer = makeWindow();
  peer.activeProxy = { host: "127.0.0.1", port: 7890 };
  peer.isTcpListening = async (_, port) => port === 1234;
  const logs = [];
  peer.logger.info = (_, message) => logs.push(message);
  await peer.traceLocalPorts(3);
  assert.match(logs[0], /轮次=3.*1234\/可连接.*代理端口=不可连接/);
});

test("重连等待 MCP 验证，鉴权失败时不报告已连接", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ddn-connect-"));
  t.after(() => {
    api.setActiveProfileResolver(undefined);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const sshKeyPath = path.join(dir, "test-key");
  fs.writeFileSync(sshKeyPath, "", { mode: 0o600 });
  api.setActiveProfileResolver(() => ({ ...cfg, sshKeyPath, sshHost: "test", sshUser: "test", sshProxy: "off" }));
  const peer = makeWindow();
  peer.stateEmitter = { fire() {} };
  peer.ensureTunnel = async () => ({ ok: true });
  peer.localMcps.ensureGatewayListening = async () => 1234;
  peer.startHealthCheck = () => {};
  let retries = 0;
  peer.scheduleReconnectIfNeeded = () => retries++;
  let checks = 0;
  peer.localMcps.syncToRemote = async () => {
    assert.equal(peer.state.status, "connecting");
    checks++;
    return { ok: checks === 2, message: "MCP 401" };
  };
  assert.equal(await peer.doConnect(1), false);
  assert.equal(peer.state.status, "error");
  assert.match(peer.state.detail, /401/);
  assert.equal(retries, 1);
  assert.equal(await peer.doConnect(1), true);
  assert.equal(peer.state.status, "connected");
  assert.equal(checks, 2);
});

test("远程配置被覆盖后重连修正口令，实际验证两个内置 MCP", async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ddn-mcp-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  // 只替换 SSH 传输，保留真实注册脚本和 HTTP 网关。
  t.mock.method(commands, "execFile", (command, args, options, callback) => {
    assert.equal(command, "ssh");
    return require("node:child_process").execFile("sh", ["-c", args.at(-1)], {
      ...options, env: { ...process.env, HOME: home },
    }, callback);
  });
  const target = { ...cfg, sshKeyPath: "test", sshHost: "test", remotePort: 7676 };
  async function startGateway(token) {
    const gateway = Object.assign(Object.create(api.LocalMcpManager.prototype), {
      servers: [], token, logger: { info() {}, warn() {} },
    });
    const requests = [];
    const server = require("node:http").createServer((req, res) => {
      if (req.method === "POST") {
        requests.push(req.url);
        if (gateway.reject) delete req.headers.authorization;
      }
      void gateway.handleHttpRequest(req, res);
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    t.after(() => server.close());
    gateway.listenPort = server.address().port;
    // 本地回环端口代替 SSH 转发后的远程端口。
    gateway.remoteGatewayPort = () => gateway.listenPort;
    const file = path.join(home, api.deviceMcpFile(gateway.machineId, target.remotePort).slice(2));
    return { gateway, requests, file, read: () => JSON.parse(fs.readFileSync(file, "utf8")) };
  }
  const globalFile = path.join(home, ".claude.json");
  fs.writeFileSync(globalFile, '{"existing":true}');
  const { gateway, requests, file, read } = await startGateway("test-only");
  const peer = await startGateway("other-device");
  const results = await Promise.all([gateway.syncToRemote(target), peer.gateway.syncToRemote(target)]);
  for (const result of results) assert.ok(result.ok, result.message);
  assert.deepEqual(requests, ["/mcp/devspace", "/mcp/ddn-fast"]);
  assert.deepEqual(peer.requests, requests);
  assert.notEqual(peer.file, file);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const changed = read();
  changed.mcpServers.devspace.headers.Authorization = "Bearer obsolete";
  changed.mcpServers.stale = {};
  fs.writeFileSync(file, JSON.stringify(changed));
  assert.ok((await gateway.syncToRemote(target)).ok);
  assert.equal(read().mcpServers.devspace.headers.Authorization, "Bearer test-only");
  assert.equal(read().mcpServers.stale, undefined);
  assert.equal(peer.read().mcpServers.devspace.headers.Authorization, "Bearer other-device");
  assert.equal(fs.readFileSync(globalFile, "utf8"), '{"existing":true}');
  const inode = fs.statSync(file).ino;
  gateway.reject = true;
  const failed = await gateway.syncToRemote(target);
  assert.equal(failed.ok, false);
  assert.match(failed.message, /devspace.*401/);
  assert.doesNotMatch(failed.message, /test-only/);
  assert.equal(fs.statSync(file).ino, inode);
  gateway.remoteGatewayPort = () => peer.gateway.listenPort;
  const conflict = await gateway.syncToRemote(target);
  assert.equal(conflict.ok, false);
  assert.match(conflict.message, /没有连回本机/);
  assert.equal(peer.requests.length, 2);

  const agyTarget = { ...target, engine: "antigravity" };
  assert.ok((await peer.gateway.syncToRemote(agyTarget)).ok);
  const agyFile = path.join(home, ".gemini/config/mcp_config.json");
  const agy = JSON.parse(fs.readFileSync(agyFile, "utf8"));
  assert.match(agy.mcpServers.devspace.serverUrl, /devspace\?k=other-device$/);
  assert.equal(peer.read().mcpServers.devspace.serverUrl, undefined);
});

test("区分 Windows、WSL、普通 Linux 和另一台 Windows，同环境多窗口复用", () => {
  assert.equal(api.runtimeKind("win32", "10", ""), "windows");
  assert.equal(api.runtimeKind("linux", "6.6-microsoft-standard-WSL2", ""), "wsl");
  assert.equal(api.runtimeKind("linux", "6.6", "Ubuntu"), "wsl");
  assert.equal(api.runtimeKind("linux", "6.6", ""), "linux");
  const win = api.deviceId("first", "windows");
  const wsl = api.deviceId("first", "wsl");
  const peer = api.deviceId("second", "windows");
  assert.equal(win, api.deviceId("first", "windows"));
  const ids = [win, wsl, peer];
  assert.equal(new Set(ids).size, 3);
  assert.equal(new Set(ids.map(id => api.claudeGatewayPort(id, 7676))).size, 3);
  assert.equal(new Set(ids.map(id => api.deviceMcpFile(id, 7676))).size, 3);
});
