const { test } = require("node:test");
const assert = require("node:assert/strict");
const { buildSync } = require("esbuild");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const source = buildSync({
  stdin: {
    contents: 'export * from "./src/workspaceRoots";',
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: "node",
  write: false,
  external: ["vscode"],
}).outputFiles[0].text;

let currentFolders = [];
const vscode = {
  workspace: {
    get workspaceFolders() {
      return currentFolders;
    },
    getConfiguration: () => ({
      inspect: () => undefined,
      get: (_, fallback) => fallback,
    }),
  },
  window: {
    activeTextEditor: undefined,
  },
};

const fixture = {};
const load = new Function("module", "require", source);
load(fixture, (name) => (name === "vscode" ? vscode : require(name)));
const api = fixture.exports;

test("多窗口各自登记工作区后，共享白名单同时包含存活窗口并在关闭后收回", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ddn-roots-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const registryDir = path.join(tmpDir, "active-workspaces");
  const wsA = path.join(tmpDir, "BT_SPK");
  const wsB = path.join(tmpDir, "T11");
  const wsDead = path.join(tmpDir, "StaleProj");
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });
  fs.mkdirSync(wsDead, { recursive: true });

  // 模拟当前窗口打开 BT_SPK，另一存活窗口（pid 2001）打开 T11，已退出窗口（pid 9999）遗留 StaleProj
  currentFolders = [{ uri: { fsPath: wsA } }];
  api.registerWindowWorkspaceRoots([wsB], 2001, registryDir);
  api.registerWindowWorkspaceRoots([wsDead], 9999, registryDir);

  const alivePids = new Set([2001]);
  const roots = api.getAllowedWorkspaceRoots({
    registryDir,
    devspaceConfigPath: path.join(tmpDir, "no-devspace.jsonc"),
    isPidAlive: (pid) => alivePids.has(pid),
  });

  const realA = fs.realpathSync(wsA);
  const realB = fs.realpathSync(wsB);
  const realDead = fs.realpathSync(wsDead);

  assert.ok(roots.includes(realA), "应包含当前窗口工作区");
  assert.ok(roots.includes(realB), "应包含另一存活窗口工作区");
  assert.ok(!roots.includes(realDead), "不应包含已退出窗口工作区");
  assert.equal(
    fs.existsSync(path.join(registryDir, "win-9999.json")),
    false,
    "读取时应自动清理已退出窗口的僵尸登记文件"
  );

  // 模拟窗口 B 关闭，注销登记后权限应立即收回
  api.unregisterWindowWorkspaceRoots(2001, registryDir);
  const afterClose = api.getAllowedWorkspaceRoots({
    registryDir,
    devspaceConfigPath: path.join(tmpDir, "no-devspace.jsonc"),
    isPidAlive: (pid) => alivePids.has(pid),
  });
  assert.deepEqual(afterClose, [realA]);
});

test("路径归属校验支持新建文件、阻断越界并兼容 Windows 大小写", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ddn-path-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const wsDir = path.join(tmpDir, "T11");
  const otherDir = path.join(tmpDir, "T11_extra");
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(otherDir, { recursive: true });

  const realWs = fs.realpathSync(wsDir);
  assert.equal(api.isPathInsideAllowedRoots(realWs, [realWs]), true);
  assert.equal(
    api.isPathInsideAllowedRoots(path.join(realWs, "src", "new_file.c"), [realWs]),
    true,
    "允许工作区内尚未创建的新文件路径"
  );
  assert.equal(
    api.isPathInsideAllowedRoots(otherDir, [realWs]),
    false,
    "前缀相同但非子目录的路径必须拦截"
  );
  assert.equal(
    api.isPathInsideAllowedRoots(realWs.toLowerCase(), [realWs.toUpperCase()], "win32"),
    true,
    "Windows 平台忽略盘符与路径大小写差异"
  );
});
