(function () {
  const vscode = acquireVsCodeApi();
  let currentProxyMode = "auto";
  let currentEngineMode = "claude";
  let rulePaths = ["~/.claude/CLAUDE.md"];
  let envProxyStr = "";
  let cachedOwnerToken = "";
  let ownerPwVisible = false;
  let activeProfileId = "default";
  let wizardTargetProfileId = "default";
  let totalProfiles = 1;
  let lastSyncedWizardTargetKey = "";
  let cachedActiveProfile = null;
  let cachedWizardTargetProfile = null;
  let cachedLocalMcps = [];
  let serverSubView = "overview"; // "overview" | "detail"
  let localEnvAutoToggled = false;
  let pendingOpenDetailOnNextState = false;
  const localMcpTestResults = Object.create(null);
  const wizardStateByProfile = Object.create(null);

  function getWizardStore(pid) {
    const key = pid || "default";
    if (!wizardStateByProfile[key]) {
      wizardStateByProfile[key] = {
        pwHost: "",
        pwPort: "",
        pwUser: "root",
        pwCreateNonRoot: true,
        pwNewUserName: "claude",
        pwExpanded: false,
        passwordlessLog: "",
        vpsLog: "",
        verifyResult: null,
        timezone: "America/New_York",
        geometry: "1366x768",
        withDesktop: true,
      };
    }
    return wizardStateByProfile[key];
  }

  function snapshotWizardDomToStore(pid) {
    if (!pid) return;
    const st = getWizardStore(pid);
    st.pwHost = $("pwHost").value;
    st.pwPort = $("pwPort").value;
    st.pwUser = $("pwUser").value;
    st.pwCreateNonRoot = $("pwCreateNonRoot").checked;
    st.pwNewUserName = $("pwNewUserName").value;
    st.pwExpanded = $("passwordlessBox").open;
    st.timezone = $("wizTimezone").value;
    st.geometry = $("wizGeometry").value;
    st.withDesktop = $("wizWithDesktop").checked;
  }

  function renderWizardVerifyResult(r) {
    const cl = $("wizVerifyChecklist");
    const sm = $("wizVerifySummary");
    if (!r) {
      cl.innerHTML = "";
      sm.textContent = "";
      return;
    }
    const isAgy = r.engine === "antigravity";
    const cliTitle = isAgy ? "Antigravity" : "Claude";
    const acctTitle = isAgy ? "Google 账号" : "Claude 账号";
    const pill = (ok, label) =>
      '<span class="check-pill ' + (ok ? "ok" : "warn") + '">' + (ok ? "✓ " : "✗ ") + escapeHtml(label) + "</span>";
    cl.innerHTML =
      pill(r.sshOk, "SSH 连通") +
      pill(r.claudeInstalled, r.claudeInstalled ? cliTitle + " " + r.claudeVersion : cliTitle + " 未安装") +
      pill(r.claudeLoggedIn, r.claudeLoggedIn ? acctTitle + "已登录" : acctTitle + "未登录") +
      pill(r.devspaceMcpConnected, r.devspaceMcpConnected ? "DevSpace MCP 已连通" : "DevSpace 未就绪");
    sm.textContent = r.summary || "";
  }

  function restoreWizardDomFromStore(profile) {
    if (!profile) return;
    const st = getWizardStore(profile.id);
    $("pwHost").value = st.pwHost || profile.sshHost || "";
    $("pwPort").value = st.pwPort || String(profile.sshPort || 22);
    $("pwUser").value = st.pwUser || "root";
    $("pwPassword").value = "";
    $("pwCreateNonRoot").checked = Boolean(st.pwCreateNonRoot);
    $("pwNewUserName").value = st.pwNewUserName || "claude";
    $("passwordlessBox").open = Boolean(st.pwExpanded);
    $("wizTimezone").value = st.timezone || "America/New_York";
    $("wizGeometry").value = st.geometry || "1366x768";
    $("wizWithDesktop").checked = Boolean(st.withDesktop);

    const pwLogEl = $("wizPasswordlessLog");
    pwLogEl.textContent = st.passwordlessLog || "";
    pwLogEl.classList.toggle("show", Boolean(st.passwordlessLog));

    const vpsLogEl = $("wizVpsLog");
    vpsLogEl.textContent = st.vpsLog || "";
    vpsLogEl.classList.toggle("show", Boolean(st.vpsLog));

    renderWizardVerifyResult(st.verifyResult);
  }

  function updateWizardEngineHints(engine) {
    const isAgy = engine === "antigravity";
    const step3 = $("wizStep3Desc");
    if (step3) {
      step3.innerHTML = isAgy
        ? '无需安装 RustDesk！在远程终端输入 <code>agy</code> 按提示在弹出浏览器登录同事自己的 Google 账号，再输入 <code>/mcp</code> 检查 DevSpace 授权。需要粘贴时点下方「同步本机剪贴板到远程」，浏览器按 <code>Ctrl+V</code>、终端按 <code>Ctrl+Shift+V</code>。'
        : '无需安装 RustDesk！在远程终端输入 <code>claude</code> 登录账号，再输入 <code>/mcp</code> 授权 DevSpace。需要粘贴时点下方「同步本机剪贴板到远程」，浏览器按 <code>Ctrl+V</code>、终端按 <code>Ctrl+Shift+V</code> 即可。';
    }
    const step4 = $("wizStep4Desc");
    if (step4) {
      step4.textContent = isAgy
        ? "检查当前目标 VPS 的 Antigravity (agy) 安装、Google 账号登录与 DevSpace MCP 是否全部绿灯；验收通过后关闭临时桌面即可开始对话。"
        : "检查当前目标 VPS 的 Claude 登录与 DevSpace MCP 是否全部绿灯；验收通过后再关闭临时桌面并切换到此服务器对话。";
    }
  }

  function collectWizardTargetForm() {
    let sshProxy = "auto";
    if (currentProxyMode === "off") {
      sshProxy = "off";
    } else if (currentProxyMode === "custom") {
      sshProxy = (sshProxyCustom?.value || "").trim() || "auto";
    }
    const eng = $("wizTargetEngine") ? $("wizTargetEngine").value : "claude";
    return {
      name: $("wizTargetName").value.trim(),
      engine: eng,
      remotePort: Number($("wizTargetRemotePort")?.value) || 7676,
      sshHost: $("wizTargetHost").value.trim(),
      sshPort: Number($("wizTargetPort").value) || 22,
      sshUser: $("wizTargetUser").value.trim() || "ubuntu",
      sshKeyPath: $("wizTargetKeyPath").value.trim(),
      sshProxy,
      remoteClaudePath:
        ($("remoteClaudePath")?.value || "").trim() ||
        (eng === "antigravity" ? "agy" : "claude"),
    };
  }

  function showServerSubView(view) {
    serverSubView = view === "detail" ? "detail" : "overview";
    const ov = $("serverOverviewView");
    const dt = $("serverDetailView");
    if (ov) ov.style.display = serverSubView === "overview" ? "flex" : "none";
    if (dt) dt.style.display = serverSubView === "detail" ? "flex" : "none";
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function renderWizardTargetContext(targetProfile, activeProfile) {
    if (!targetProfile) return;
    const isSameAsActive = activeProfile && targetProfile.id === activeProfile.id;
    const targetDesc = targetProfile.name + (targetProfile.sshHost ? " (" + targetProfile.sshHost + ")" : "（未填 IP）");
    const activeDesc = activeProfile ? activeProfile.name : "主力服务器";

    if ($("detailPageTitle")) {
      $("detailPageTitle").textContent = targetProfile.sshHost
        ? "编辑服务器：" + targetProfile.name
        : "添加新服务器：" + targetProfile.name;
    }
    if ($("detailActiveTag")) {
      $("detailActiveTag").textContent = isSameAsActive
        ? "● 当前使用中"
        : "未激活 · 独立配置";
    }

    const banner = $("wizTargetBanner");
    if (banner) {
      if (isSameAsActive) {
        banner.className = "target-banner warn";
        banner.innerHTML =
          "<strong>当前状态：聊天侧边栏正在使用这台服务器</strong>" +
          "<span>修改参数并保存后会同步到当前连接；如果要新增另一台服务器，请点左上角「← 返回服务器列表」后再点「+ 添加新服务器」。</span>";
      } else {
        banner.className = "target-banner safe";
        banner.innerHTML =
          "<strong>当前状态：独立配置中（不影响正在使用的「" + escapeHtml(activeDesc) + "」）</strong>" +
          "<span>你可以在这里放心改参数、装机和授权，全部准备好后再点「保存并切换使用」。</span>";
      }
    }

    const step2Tag = $("wizStep2Target");
    if (step2Tag) {
      step2Tag.textContent = "将作用于：" + targetDesc;
    }

    const finishBtn = $("wizFinishBtn");
    if (finishBtn) {
      finishBtn.textContent = isSameAsActive
        ? "关闭临时桌面并进入对话"
        : "关闭临时桌面并切换到「" + targetProfile.name + "」对话";
    }
  }

  const $ = (id) => document.getElementById(id);

  function switchTab(tabName) {
    const normalized = tabName === "wizard" ? "server" : tabName;
    document.querySelectorAll(".tab-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.tab === normalized);
    });
    document.querySelectorAll(".tab-pane").forEach((p) => {
      p.classList.toggle("active", p.id === "tab-" + normalized);
    });
    if (normalized === "server") {
      vscode.postMessage({ type: "wizardRefreshLocal" });
      if (tabName === "wizard") {
        const localCard = $("localEnvCard");
        if (localCard) localCard.open = true;
        showServerSubView("overview");
      }
    }
  }

  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  });

  const toastBar = $("toastBar");
  const bridgeBadge = $("bridgeBadge");
  const testResultBox = $("testResultBox");
  const testConnBtn = $("testConnBtn");
  const pullMemoriesBtn = $("pullMemoriesBtn");
  const memoriesList = $("memoriesList");
  const skillsList = $("skillsList");
  const habitsList = $("habitsList");
  const habitsApplyRow = $("habitsApplyRow");
  const extractHabitsBtn = $("extractHabitsBtn");
  const syncSkillsNowBtn = $("syncSkillsNowBtn");
  const rulePathsList = $("rulePathsList");
  const proxyAutoHint = $("proxyAutoHint");
  const proxyCustomWrap = $("proxyCustomWrap");
  const sshProxyCustom = $("sshProxyCustom");

  let toastTimer = null;
  function showToast(ok, message) {
    toastBar.textContent = message;
    toastBar.className = "toast-bar show " + (ok ? "ok" : "err");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastBar.classList.remove("show");
    }, 5000);
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function setProxyMode(mode, customVal) {
    currentProxyMode = mode;
    document.querySelectorAll("[data-proxy-mode]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.proxyMode === mode);
    });
    proxyCustomWrap.classList.toggle("show", mode === "custom");
    if (mode === "custom" && typeof customVal === "string") {
      sshProxyCustom.value = customVal;
    }
    if (mode === "auto") {
      proxyAutoHint.textContent = envProxyStr
        ? "当前检测到环境代理：" + envProxyStr + "（端口存活时自动走代理，未开启时自动直连）"
        : "当前未检测到环境代理，将自动直连；开启系统代理后会自动跟随。";
    } else if (mode === "off") {
      proxyAutoHint.textContent = "始终直连远程服务器，忽略环境变量中的代理设置。";
    } else {
      proxyAutoHint.textContent = "支持 HTTP CONNECT（http://host:port）和 SOCKS5（socks5://host:port）。";
    }
  }

  document.querySelectorAll("[data-proxy-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      setProxyMode(btn.dataset.proxyMode);
    });
  });

  function renderRulePaths() {
    if (!rulePaths.length) {
      rulePaths = ["~/.claude/CLAUDE.md"];
    }
    rulePathsList.innerHTML = rulePaths
      .map(
        (p, idx) =>
          '<div class="path-item">' +
          '<input type="text" data-rule-idx="' + idx + '" value="' + escapeHtml(p) + '" />' +
          '<button type="button" class="btn secondary small" data-del-rule="' + idx + '">移除</button>' +
          "</div>"
      )
      .join("");

    rulePathsList.querySelectorAll("[data-rule-idx]").forEach((inp) => {
      inp.addEventListener("input", () => {
        const i = Number(inp.dataset.ruleIdx);
        rulePaths[i] = inp.value;
      });
    });

    rulePathsList.querySelectorAll("[data-del-rule]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const i = Number(btn.dataset.delRule);
        rulePaths.splice(i, 1);
        renderRulePaths();
      });
    });
  }

  function renderSkills(skills) {
    if (!skillsList) return;
    if (!skills || skills.length === 0) {
      skillsList.innerHTML =
        '<div class="memory-empty">本机 ~/.claude/skills/ 暂无 Skill。点下方「+ 新建本地 Skill 模板」即可创建一个！</div>';
      return;
    }
    skillsList.innerHTML = skills
      .map(
        (sk) =>
          '<div class="memory-item">' +
          '<div class="memory-info">' +
          '<div class="memory-title">/' + escapeHtml(sk.name) + ' <span class="skill-count-tag">' + sk.fileCount + " 个文件</span></div>" +
          '<div class="memory-preview">' + escapeHtml(sk.description || "自定义本地 Skill") + "</div>" +
          "</div>" +
          '<div class="memory-btns">' +
          '<button type="button" class="btn secondary small" data-open-skill="' + escapeHtml(sk.skillFilePath) + '">编辑</button>' +
          '<button type="button" class="btn secondary small" data-del-skill="' + escapeHtml(sk.dirName) + '">删除</button>' +
          "</div></div>"
      )
      .join("");

    skillsList.querySelectorAll("[data-open-skill]").forEach((btn) => {
      btn.addEventListener("click", () => {
        vscode.postMessage({ type: "openSkill", path: btn.dataset.openSkill });
      });
    });
    skillsList.querySelectorAll("[data-del-skill]").forEach((btn) => {
      btn.addEventListener("click", () => {
        vscode.postMessage({ type: "deleteSkill", dirName: btn.dataset.delSkill });
      });
    });
  }

  function renderLocalMcps(servers, gateway) {
    cachedLocalMcps = Array.isArray(servers) ? servers : [];
    const listEl = $("localMcpsList");
    const badgeEl = $("localMcpGatewayBadge");
    if (badgeEl && gateway) {
      const gwPort = gateway.localGatewayPort;
      const remotePort = gateway.remoteGatewayPort || 17676;
      const runningCount = Array.isArray(gateway.runningWorkers)
        ? gateway.runningWorkers.length
        : 0;
      badgeEl.className = "check-pill " + (gateway.listening ? "ok" : "warn");
      badgeEl.textContent = gateway.listening
        ? "✓ 本地网关 :" + gwPort + " 已就绪（远程映射 :" + remotePort + (runningCount > 0 ? " · 活跃 " + runningCount + " 个" : "") + "）"
        : "本地网关待命（导入或重连后自动分配端口 ➔ 远程 :" + remotePort + "）";
    }
    if (!listEl) return;
    if (cachedLocalMcps.length === 0) {
      listEl.innerHTML =
        '<div class="memory-empty">暂未添加本地 MCP。把 <code>claude mcp add ...</code> 命令直接粘贴到上方输入框即可一键导入！</div>';
      return;
    }

    listEl.innerHTML = cachedLocalMcps
      .map((srv) => {
        const envKeys = Object.keys(srv.env || {});
        const envText =
          envKeys.length > 0
            ? envKeys
                .map((k) => {
                  const isSecret = /pass|secret|token|key/i.test(k);
                  return k + "=" + (isSecret ? "••••••" : srv.env[k]);
                })
                .join("  ·  ")
            : "无额外环境变量";
        const cmdPreview = [srv.command, ...(srv.args || [])].join(" ");
        const testRes = localMcpTestResults[srv.name];
        const testHtml = testRes
          ? '<div class="mcp-test-result ' +
            (testRes.ok ? "ok" : "err") +
            '">' +
            (testRes.ok ? "✅ " : "❌ ") +
            escapeHtml(testRes.detail || "") +
            "</div>"
          : "";
        return (
          '<div class="memory-item mcp-item">' +
          '<div class="memory-info">' +
          '<div class="memory-title">' +
          escapeHtml(srv.name) +
          ' <span class="skill-count-tag">' +
          (srv.enabled ? "已启用" : "已暂停") +
          "</span></div>" +
          '<div class="memory-preview mcp-cmd-line" title="' +
          escapeHtml(cmdPreview) +
          '">' +
          escapeHtml(cmdPreview) +
          "</div>" +
          '<div class="memory-meta">' +
          escapeHtml(envText) +
          "</div>" +
          testHtml +
          "</div>" +
          '<div class="memory-btns">' +
          '<label class="switch-wrap" title="开关启用状态（关掉时自动从远程摘除，零额度占用）">' +
          '<input type="checkbox" data-toggle-mcp="' +
          escapeHtml(srv.name) +
          '"' +
          (srv.enabled ? " checked" : "") +
          ' /><span class="slider"></span></label>' +
          '<button type="button" class="btn secondary small" data-test-mcp="' +
          escapeHtml(srv.name) +
          '">本地测试</button>' +
          '<button type="button" class="btn secondary small" data-edit-mcp="' +
          escapeHtml(srv.name) +
          '">编辑</button>' +
          '<button type="button" class="btn secondary small" data-del-mcp="' +
          escapeHtml(srv.name) +
          '">删除</button>' +
          "</div></div>"
        );
      })
      .join("");

    listEl.querySelectorAll("[data-toggle-mcp]").forEach((chk) => {
      chk.addEventListener("change", () => {
        vscode.postMessage({
          type: "toggleLocalMcp",
          name: chk.dataset.toggleMcp,
          enabled: chk.checked,
        });
      });
    });

    listEl.querySelectorAll("[data-test-mcp]").forEach((btn) => {
      btn.addEventListener("click", () => {
        vscode.postMessage({
          type: "testLocalMcp",
          name: btn.dataset.testMcp,
        });
      });
    });

    listEl.querySelectorAll("[data-edit-mcp]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const target = cachedLocalMcps.find((s) => s.name === btn.dataset.editMcp);
        if (!target) return;
        $("mcpFormName").value = target.name || "";
        $("mcpFormCommand").value = target.command || "";
        $("mcpFormArgs").value = (target.args || []).join("\n");
        $("mcpFormEnv").value = Object.entries(target.env || {})
          .map(([k, v]) => k + "=" + v)
          .join("\n");
        const box = $("editLocalMcpBox");
        if (box) {
          box.open = true;
          box.scrollIntoView({ behavior: "smooth", block: "nearest" });
        }
      });
    });

    listEl.querySelectorAll("[data-del-mcp]").forEach((btn) => {
      btn.addEventListener("click", () => {
        vscode.postMessage({
          type: "deleteLocalMcp",
          name: btn.dataset.delMcp,
        });
      });
    });
  }

  function renderHabits(habits) {
    if (!habitsList) return;
    if (!habits || habits.length === 0) {
      habitsList.innerHTML =
        '<div class="memory-empty">点击右上角「开始提炼新习惯」，从你最近纠正 AI 的历史发言里筛出尚未写入 CLAUDE.md 的个人偏好。</div>';
      if (habitsApplyRow) habitsApplyRow.style.display = "none";
      return;
    }
    habitsList.innerHTML = habits
      .map(
        (h, idx) =>
          '<label class="habit-item">' +
          '<input type="checkbox" class="habit-chk" data-habit-rule="' + encodeURIComponent(h.rule) + '" checked />' +
          '<div class="memory-info">' +
          '<div class="memory-title">' + escapeHtml(h.title) +
          ' <span class="skill-count-tag">' + (h.kind === "skill" ? "可拆 Skill" : "建议规则") + "</span></div>" +
          '<div class="habit-rule-text">' + escapeHtml(h.rule) + "</div>" +
          (h.reason ? '<div class="memory-meta">依据：' + escapeHtml(h.reason) + "</div>" : "") +
          "</div></label>"
      )
      .join("");
    if (habitsApplyRow) habitsApplyRow.style.display = "flex";
  }

  function renderMemories(memories) {
    if (!memories || memories.length === 0) {
      memoriesList.innerHTML =
        '<div class="memory-empty">暂未拉取远程记忆。点击右上角「拉取并备份远程记忆」即可查看远程 Claude 记住的所有习惯。</div>';
      return;
    }

    memoriesList.innerHTML = memories
      .map((m) => {
        const dateStr = m.modifiedAt
          ? new Date(m.modifiedAt).toLocaleString()
          : "";
        const mergeBtn =
          m.fileName !== "MEMORY.md"
            ? '<button type="button" class="btn secondary small" data-merge-mem="' + escapeHtml(m.id) + '" title="把这条习惯追加进你的本地 CLAUDE.md">合并到本地</button>'
            : "";
        return (
          '<div class="memory-item">' +
          '<div class="memory-info">' +
          '<div class="memory-title">' + escapeHtml(m.title) + "</div>" +
          '<div class="memory-preview">' + escapeHtml(m.preview || m.fileName) + "</div>" +
          '<div class="memory-meta">' + escapeHtml(m.fileName + (dateStr ? " · " + dateStr : "")) + "</div>" +
          "</div>" +
          '<div class="memory-btns">' +
          '<button type="button" class="btn secondary small" data-open-mem="' + escapeHtml(m.localBackupPath) + '">查看</button>' +
          mergeBtn +
          "</div></div>"
        );
      })
      .join("");

    memoriesList.querySelectorAll("[data-open-mem]").forEach((btn) => {
      btn.addEventListener("click", () => {
        vscode.postMessage({
          type: "openMemoryFile",
          localBackupPath: btn.dataset.openMem,
        });
      });
    });

    memoriesList.querySelectorAll("[data-merge-mem]").forEach((btn) => {
      btn.addEventListener("click", () => {
        vscode.postMessage({
          type: "mergeMemory",
          id: btn.dataset.mergeMem,
        });
      });
    });
  }

  function setEngineMode(mode) {
    currentEngineMode = mode === "antigravity" ? "antigravity" : "claude";
    document.querySelectorAll("#engineModeGroup .seg-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.engineMode === currentEngineMode);
    });
    const cliInput = $("remoteClaudePath");
    if (cliInput) {
      const cur = cliInput.value.trim();
      if (currentEngineMode === "antigravity" && (!cur || cur === "claude")) {
        cliInput.value = "agy";
      } else if (currentEngineMode === "claude" && (!cur || cur === "agy")) {
        cliInput.value = "claude";
      }
    }
  }

  document.querySelectorAll("#engineModeGroup .seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      setEngineMode(btn.dataset.engineMode || "claude");
    });
  });

  if ($("wizTargetEngine")) {
    $("wizTargetEngine").addEventListener("change", () => {
      const eng = $("wizTargetEngine").value || "claude";
      currentEngineMode = eng;
      updateWizardEngineHints(eng);
      const cliInput = $("remoteClaudePath");
      if (cliInput) {
        const cur = cliInput.value.trim();
        if (eng === "antigravity" && (!cur || cur === "claude")) {
          cliInput.value = "agy";
        } else if (eng === "claude" && (!cur || cur === "agy")) {
          cliInput.value = "claude";
        }
      }
    });
  }

  if ($("wizSuggestPortBtn")) {
    $("wizSuggestPortBtn").addEventListener("click", () => {
      vscode.postMessage({
        type: "suggestRemotePort",
        sshHost: $("wizTargetHost").value.trim(),
      });
    });
  }

  function collectGlobalConfig() {
    return {
      localPort: Number($("localPort")?.value) || 7676,
      devspacePath: ($("devspacePath")?.value || "").trim(),
      permissionMode: $("permissionMode").value,
      model: $("model").value.trim(),
      effort: $("effort").value,
      autoConnect: $("autoConnect").checked,
      autoReconnect: $("autoReconnect").checked,
      autoAttachWorkspaceContext: $("autoAttachWorkspaceContext").checked,
      syncLocalRules: $("syncLocalRules").checked,
      syncLocalSkills: $("syncLocalSkills") ? $("syncLocalSkills").checked : true,
      localClaudeMdPaths: rulePaths.map((p) => p.trim()).filter(Boolean),
    };
  }

  if ($("disconnectBtn")) {
    $("disconnectBtn").addEventListener("click", () => {
      vscode.postMessage({ type: "disconnect" });
    });
  }

  $("saveBtn").addEventListener("click", () => {
    if (serverSubView === "detail") {
      vscode.postMessage({
        type: "saveWizardTarget",
        target: collectWizardTargetForm(),
        makeActive: false,
        reconnect: false,
      });
    }
    vscode.postMessage({ type: "save", config: collectGlobalConfig(), reconnect: false });
  });

  $("saveReconnectBtn").addEventListener("click", () => {
    if (serverSubView === "detail") {
      vscode.postMessage({
        type: "saveWizardTarget",
        target: collectWizardTargetForm(),
        makeActive: true,
        reconnect: true,
      });
      return;
    }
    vscode.postMessage({ type: "save", config: collectGlobalConfig(), reconnect: true });
  });

  if ($("backToServersBtn")) {
    $("backToServersBtn").addEventListener("click", () => {
      snapshotWizardDomToStore(wizardTargetProfileId);
      showServerSubView("overview");
    });
  }

  if ($("detailSaveUseBtn")) {
    $("detailSaveUseBtn").addEventListener("click", () => {
      vscode.postMessage({
        type: "saveWizardTarget",
        target: collectWizardTargetForm(),
        makeActive: true,
        reconnect: true,
      });
    });
  }

  if ($("deleteProfileBtn")) {
    $("deleteProfileBtn").addEventListener("click", () => {
      if (totalProfiles <= 1) {
        showToast(false, "至少需要保留 1 个服务器档案。");
        return;
      }
      vscode.postMessage({ type: "deleteProfile", profileId: wizardTargetProfileId });
      showServerSubView("overview");
    });
  }

  if ($("detailExportBtn")) {
    $("detailExportBtn").addEventListener("click", () => {
      const f = collectWizardTargetForm();
      vscode.postMessage({
        type: "exportProfile",
        source: "wizard",
        profileId: wizardTargetProfileId,
        config: {
          profileName: f.name,
          engine: f.engine,
          sshHost: f.sshHost,
          sshUser: f.sshUser,
          sshPort: f.sshPort,
          sshKeyPath: f.sshKeyPath,
          sshProxy: f.sshProxy,
          remotePort: f.remotePort,
          remoteClaudePath: f.remoteClaudePath,
        },
      });
    });
  }

  function triggerAddNewServer() {
    snapshotWizardDomToStore(wizardTargetProfileId);
    pendingOpenDetailOnNextState = true;
    vscode.postMessage({ type: "createWizardProfile" });
  }

  function triggerImportProfile() {
    vscode.postMessage({ type: "importProfile", source: "server" });
  }

  if ($("importProfileBtn")) {
    $("importProfileBtn").addEventListener("click", triggerImportProfile);
  }
  if ($("guideImportBtn")) {
    $("guideImportBtn").addEventListener("click", triggerImportProfile);
  }
  if ($("addServerBtn")) {
    $("addServerBtn").addEventListener("click", triggerAddNewServer);
  }
  if ($("guideAddBtn")) {
    $("guideAddBtn").addEventListener("click", triggerAddNewServer);
  }

  function formatProxyShort(raw) {
    const v = String(raw || "auto").trim().toLowerCase();
    if (!v || v === "auto") return "代理: 自动";
    if (v === "off" || v === "none" || v === "direct") return "直连";
    return "代理: " + raw;
  }

  function renderServerCardsList(profiles, activeId) {
    totalProfiles = (profiles || []).length;
    activeProfileId = activeId || "default";
    if ($("deleteProfileBtn")) {
      $("deleteProfileBtn").disabled = totalProfiles <= 1;
    }

    const listEl = $("serverCardsList");
    const guideEl = $("serverEmptyGuide");
    const hasConfigured = (profiles || []).some((p) => Boolean((p.sshHost || "").trim()));
    if (guideEl) {
      guideEl.style.display = hasConfigured ? "none" : "grid";
    }
    if (!listEl) return;

    listEl.innerHTML = (profiles || [])
      .map((p) => {
        const isAct = p.id === activeProfileId;
        const isAgy = p.engine === "antigravity";
        const engLabel = isAgy ? "Antigravity (agy)" : "Claude Code";
        const hasHost = Boolean((p.sshHost || "").trim());
        const metaLine = hasHost
          ? escapeHtml(
              (p.sshUser || "ubuntu") +
                "@" +
                p.sshHost +
                ":" +
                (p.sshPort || 22) +
                " · 隧道 :" +
                (p.remotePort || 7676) +
                " · " +
                formatProxyShort(p.sshProxy)
            )
          : "尚未填写服务器地址 — 点击右侧「编辑与装机」完成配置";

        const useBtnHtml =
          !isAct && hasHost
            ? '<button type="button" class="btn primary small" data-use-profile="' + escapeHtml(p.id) + '">切换使用</button>'
            : "";
        const exportBtnHtml = hasHost
          ? '<button type="button" class="btn secondary small" data-export-profile="' + escapeHtml(p.id) + '" title="加密导出为 .ddn 分享包发给同事">导出分享包</button>'
          : "";
        const delDisabled = totalProfiles <= 1 ? " disabled" : "";

        return (
          '<div class="server-card ' + (isAct ? "active" : "") + '">' +
          '<div class="server-card-main">' +
          '<div class="server-card-title-row">' +
          '<span class="server-card-name">' + escapeHtml(p.name || "未命名服务器") + "</span>" +
          (isAct ? '<span class="server-active-pill">● 当前使用中</span>' : "") +
          '<span class="server-engine-pill ' + (isAgy ? "agy" : "claude") + '">' + escapeHtml(engLabel) + "</span>" +
          "</div>" +
          '<div class="server-card-meta">' + metaLine + "</div>" +
          "</div>" +
          '<div class="server-card-actions">' +
          useBtnHtml +
          '<button type="button" class="btn secondary small" data-edit-profile="' + escapeHtml(p.id) + '">编辑与装机</button>' +
          exportBtnHtml +
          '<button type="button" class="btn secondary small" data-delete-profile="' + escapeHtml(p.id) + '"' + delDisabled + ">删除</button>" +
          "</div>" +
          "</div>"
        );
      })
      .join("");

    listEl.querySelectorAll("[data-use-profile]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pid = btn.dataset.useProfile;
        if (pid) {
          vscode.postMessage({ type: "selectProfile", profileId: pid, reconnect: true });
        }
      });
    });

    listEl.querySelectorAll("[data-edit-profile]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pid = btn.dataset.editProfile;
        if (!pid) return;
        snapshotWizardDomToStore(wizardTargetProfileId);
        if (testResultBox) {
          testResultBox.className = "test-result";
          testResultBox.textContent = "";
        }
        vscode.postMessage({ type: "selectWizardTarget", profileId: pid });
        showServerSubView("detail");
      });
    });

    listEl.querySelectorAll("[data-export-profile]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pid = btn.dataset.exportProfile;
        if (pid) {
          vscode.postMessage({ type: "exportProfile", source: "server", profileId: pid });
        }
      });
    });

    listEl.querySelectorAll("[data-delete-profile]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pid = btn.dataset.deleteProfile;
        if (!pid || totalProfiles <= 1) return;
        vscode.postMessage({ type: "deleteProfile", profileId: pid });
      });
    });
  }

  $("addRulePathBtn").addEventListener("click", () => {
    vscode.postMessage({ type: "pickRuleFile" });
  });

  $("openLocalRuleBtn").addEventListener("click", () => {
    vscode.postMessage({ type: "openLocalRules" });
  });

  $("syncRulesNowBtn").addEventListener("click", () => {
    vscode.postMessage({ type: "syncRules" });
  });

  $("pullMemoriesBtn").addEventListener("click", () => {
    vscode.postMessage({ type: "pullMemories" });
  });

  if (syncSkillsNowBtn) {
    syncSkillsNowBtn.addEventListener("click", () => {
      vscode.postMessage({ type: "syncSkillsNow" });
    });
  }
  const refreshSkillsBtn = $("refreshSkillsBtn");
  if (refreshSkillsBtn) {
    refreshSkillsBtn.addEventListener("click", () => {
      vscode.postMessage({ type: "refreshSkills" });
    });
  }
  const createSkillBtn = $("createSkillBtn");
  if (createSkillBtn) {
    createSkillBtn.addEventListener("click", () => {
      const name = $("newSkillName").value.trim();
      const description = $("newSkillDesc").value.trim();
      if (!name) {
        showToast(false, "请填写 Skill 英文标识（例如 embedded-c-review）。");
        return;
      }
      vscode.postMessage({ type: "createSkill", name, description });
      $("newSkillName").value = "";
      $("newSkillDesc").value = "";
    });
  }

  const importLocalMcpBtn = $("importLocalMcpBtn");
  if (importLocalMcpBtn) {
    importLocalMcpBtn.addEventListener("click", () => {
      const rawText = ($("localMcpImportInput")?.value || "").trim();
      if (!rawText) {
        showToast(false, "请先粘贴 claude mcp add 命令或 mcpServers JSON。");
        return;
      }
      importLocalMcpBtn.disabled = true;
      importLocalMcpBtn.textContent = "正在导入并同步...";
      vscode.postMessage({ type: "importLocalMcp", rawText });
    });
  }

  const syncLocalMcpsBtn = $("syncLocalMcpsBtn");
  if (syncLocalMcpsBtn) {
    syncLocalMcpsBtn.addEventListener("click", () => {
      vscode.postMessage({ type: "syncLocalMcpsNow" });
    });
  }

  const saveLocalMcpBtn = $("saveLocalMcpBtn");
  if (saveLocalMcpBtn) {
    saveLocalMcpBtn.addEventListener("click", () => {
      const name = ($("mcpFormName")?.value || "").trim();
      const command = ($("mcpFormCommand")?.value || "").trim();
      const args = ($("mcpFormArgs")?.value || "")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const env = {};
      ($("mcpFormEnv")?.value || "")
        .split(/\r?\n/)
        .forEach((line) => {
          const trimmed = line.trim();
          const eq = trimmed.indexOf("=");
          if (eq > 0) {
            env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1);
          }
        });
      if (!name || !command) {
        showToast(false, "请填写 MCP 名称和本机启动命令。");
        return;
      }
      vscode.postMessage({
        type: "saveLocalMcp",
        server: { name, enabled: true, command, args, env },
      });
    });
  }

  const clearLocalMcpFormBtn = $("clearLocalMcpFormBtn");
  if (clearLocalMcpFormBtn) {
    clearLocalMcpFormBtn.addEventListener("click", () => {
      if ($("mcpFormName")) $("mcpFormName").value = "";
      if ($("mcpFormCommand")) $("mcpFormCommand").value = "";
      if ($("mcpFormArgs")) $("mcpFormArgs").value = "";
      if ($("mcpFormEnv")) $("mcpFormEnv").value = "";
    });
  }

  if (extractHabitsBtn) {
    extractHabitsBtn.addEventListener("click", () => {
      vscode.postMessage({ type: "extractHabits" });
    });
  }
  const applyHabitsBtn = $("applyHabitsBtn");
  if (applyHabitsBtn) {
    applyHabitsBtn.addEventListener("click", () => {
      const checked = Array.from(document.querySelectorAll(".habit-chk:checked"))
        .map((el) => decodeURIComponent(el.dataset.habitRule || ""))
        .filter(Boolean);
      if (checked.length === 0) {
        showToast(false, "请至少勾选 1 条习惯后再采纳。");
        return;
      }
      vscode.postMessage({ type: "applyHabits", rules: checked });
    });
  }
  document.querySelectorAll("[data-settings-theme]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const theme = btn.dataset.settingsTheme || "claude";
      document.body.dataset.theme = theme;
      document.querySelectorAll("[data-settings-theme]").forEach((b) => {
        b.classList.toggle("active", b.dataset.settingsTheme === theme);
      });
      vscode.postMessage({ type: "setChatTheme", theme });
    });
  });

  $("testConnBtn").addEventListener("click", () => {
    testConnBtn.disabled = true;
    testResultBox.className = "test-result";
    testResultBox.textContent = "正在测试 SSH 连通性与远程 CLI 状态...";
    const targetForm = collectWizardTargetForm();
    vscode.postMessage({ type: "testConnection", config: targetForm });
  });

  $("openLogBtn").addEventListener("click", () => {
    vscode.postMessage({ type: "openLogFile" });
  });

  $("openRawSettingsBtn").addEventListener("click", () => {
    vscode.postMessage({ type: "openRawSettings" });
  });

  // ===== 新机配置向导事件绑定 =====
  $("wizPickRootBtn").addEventListener("click", () => {
    vscode.postMessage({ type: "wizardPickProjectRoot" });
  });

  $("wizSetupLocalBtn").addEventListener("click", () => {
    const root = $("wizProjectRoot").value.trim();
    const logEl = $("wizLocalLog");
    logEl.textContent = "";
    logEl.classList.add("show");
    vscode.postMessage({ type: "wizardSetupLocal", projectRoot: root });
  });

  $("wizTogglePwBtn").addEventListener("click", () => {
    ownerPwVisible = !ownerPwVisible;
    $("wizOwnerPw").textContent = ownerPwVisible ? cachedOwnerToken : "••••••••••••";
    $("wizTogglePwBtn").textContent = ownerPwVisible ? "隐藏" : "显示";
  });

  function copyOwnerPassword() {
    if (!cachedOwnerToken) {
      showToast(false, "尚未检测到本地 DevSpace Owner Password，请先完成第 1 步。");
      return;
    }
    vscode.postMessage({ type: "copyText", text: cachedOwnerToken });
  }
  $("wizCopyPwBtn").addEventListener("click", copyOwnerPassword);
  $("wizCopyPwBtn2").addEventListener("click", copyOwnerPassword);

  $("wizPickKeyBtn").addEventListener("click", () => {
    vscode.postMessage({ type: "pickWizardKeyFile" });
  });

  $("wizSaveTargetBtn").addEventListener("click", () => {
    vscode.postMessage({
      type: "saveWizardTarget",
      target: collectWizardTargetForm(),
    });
  });

  $("wizPasswordlessBtn").addEventListener("click", () => {
    const targetForm = collectWizardTargetForm();
    const host = $("pwHost").value.trim() || targetForm.sshHost;
    const port = Number($("pwPort").value) || targetForm.sshPort || 22;
    const loginUser = $("pwUser").value.trim() || "root";
    const password = $("pwPassword").value;
    if (!host || !password) {
      showToast(false, "请填写 VPS 地址和一次性登录密码。");
      return;
    }
    const st = getWizardStore(wizardTargetProfileId);
    st.passwordlessLog = "";
    const logEl = $("wizPasswordlessLog");
    logEl.textContent = "";
    logEl.classList.add("show");
    snapshotWizardDomToStore(wizardTargetProfileId);
    vscode.postMessage({
      type: "wizardSetupPasswordless",
      target: targetForm,
      host,
      port,
      loginUser,
      password,
      createNonRootUser: $("pwCreateNonRoot").checked,
      newUserName: $("pwNewUserName").value.trim() || "claude",
    });
  });

  $("wizSetupVpsBtn").addEventListener("click", () => {
    const st = getWizardStore(wizardTargetProfileId);
    st.vpsLog = "";
    const logEl = $("wizVpsLog");
    logEl.textContent = "";
    logEl.classList.add("show");
    snapshotWizardDomToStore(wizardTargetProfileId);
    vscode.postMessage({
      type: "wizardSetupVps",
      target: collectWizardTargetForm(),
      timezone: $("wizTimezone").value,
      withDesktop: $("wizWithDesktop").checked,
      geometry: $("wizGeometry").value,
    });
  });

  $("wizStartDesktopBtn").addEventListener("click", () => {
    snapshotWizardDomToStore(wizardTargetProfileId);
    vscode.postMessage({
      type: "wizardStartDesktop",
      target: collectWizardTargetForm(),
      geometry: $("wizGeometry").value,
    });
  });

  $("wizReopenDesktopBtn").addEventListener("click", () => {
    vscode.postMessage({ type: "wizardOpenDesktopUrl" });
  });

  $("wizStopDesktopBtn").addEventListener("click", () => {
    vscode.postMessage({ type: "wizardStopDesktop" });
  });

  $("wizSyncClipboardBtn").addEventListener("click", () => {
    vscode.postMessage({ type: "wizardSyncClipboard" });
  });

  $("wizSendPwToRemoteBtn").addEventListener("click", () => {
    vscode.postMessage({ type: "wizardPushDevspacePassword" });
  });

  $("wizVerifyBtn").addEventListener("click", () => {
    vscode.postMessage({ type: "wizardVerify" });
  });

  $("wizFinishBtn").addEventListener("click", () => {
    vscode.postMessage({ type: "wizardFinish" });
  });

  function renderLocalChecklist(st) {
    const el = $("wizLocalChecklist");
    if (!st) {
      el.innerHTML = '<span class="check-pill">正在检测本机环境...</span>';
      return;
    }
    const pill = (ok, label) =>
      '<span class="check-pill ' + (ok ? "ok" : "warn") + '">' + (ok ? "✓ " : "○ ") + escapeHtml(label) + "</span>";
    el.innerHTML =
      pill(st.nodeOk, "Node " + st.nodeVersion) +
      pill(st.devspaceInstalled, st.devspaceInstalled ? "DevSpace v" + st.devspaceVersion : "DevSpace 未安装") +
      pill(st.configExists && st.allowedRoots.length > 0, st.allowedRoots.length > 0 ? "已授权 " + st.allowedRoots.length + " 个目录" : "尚未初始化") +
      pill(st.subagentsDisabled, st.subagentsDisabled ? "本地 subagents 已关闭" : "建议关闭本地 subagents") +
      pill(st.oauthDays >= 180, "OAuth 有效期 " + st.oauthDays + " 天");

    if (!$("wizProjectRoot").value.trim() && st.allowedRoots.length > 0) {
      $("wizProjectRoot").value = st.allowedRoots[0];
    }

    cachedOwnerToken = st.ownerToken || "";
    const pwRow = $("wizPasswordRow");
    if (cachedOwnerToken) {
      pwRow.style.display = "flex";
      $("wizOwnerPw").textContent = ownerPwVisible ? cachedOwnerToken : "••••••••••••";
    } else {
      pwRow.style.display = "none";
    }

    // 更新顶部「本机环境（DevSpace）」摘要条：已就绪自动折叠为一行绿灯，未就绪自动展开引导
    const localReady = Boolean(st.nodeOk && st.devspaceInstalled && st.configExists);
    const dotEl = $("localEnvDot");
    const descEl = $("localEnvSummaryDesc");
    const cardEl = $("localEnvCard");
    if (dotEl) {
      dotEl.className = "dot " + (localReady ? "connected" : "connecting");
    }
    if (descEl) {
      descEl.textContent = localReady
        ? "已就绪 · DevSpace v" +
          (st.devspaceVersion || "?") +
          " · 授权 " +
          st.allowedRoots.length +
          " 个目录 · OAuth " +
          st.oauthDays +
          " 天"
        : !st.nodeOk
          ? "需要 Node.js 22~26（当前：" + st.nodeVersion + "），请先安装 Node.js 24 LTS"
          : "尚未安装或初始化 DevSpace，首次使用请先点下方「一键安装并初始化」";
    }
    if (cardEl && !localEnvAutoToggled) {
      localEnvAutoToggled = true;
      cardEl.open = !localReady;
    }
  }

  function renderDesktopState(ds) {
    if (!ds) return;
    let statusText = "当前状态：" + (ds.detail || "未启动");
    if (ds.running && ds.profileId && ds.profileId !== wizardTargetProfileId) {
      statusText += "（属于「" + (ds.profileName || ds.profileId) + "」）";
    }
    $("wizDesktopStatus").textContent = statusText;
    $("wizReopenDesktopBtn").style.display = ds.running ? "inline-block" : "none";
    $("wizStopDesktopBtn").style.display = ds.running ? "inline-block" : "none";
  }

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (!msg) return;

    if (msg.type === "state") {
      const p = msg.payload;
      const cfg = p.config;
      if (cfg && cfg.chatTheme) {
        document.body.dataset.theme = cfg.chatTheme;
      }
      envProxyStr = p.envProxy || "";

      // 状态徽标
      const st = p.bridge?.status || "disconnected";
      const label =
        st === "connected"
          ? "已连接"
          : st === "connecting"
            ? "连接中..."
            : st === "error"
              ? "连接异常"
              : "已断开";
      bridgeBadge.innerHTML = '<span class="dot ' + escapeHtml(st) + '"></span><span>' + label + "</span>";
      bridgeBadge.title = p.bridge?.detail || "";
      if ($("disconnectBtn")) {
        $("disconnectBtn").style.display = st === "disconnected" ? "none" : "inline-flex";
      }

      // 填充服务器档案与表单（常规页显示聊天活跃机，向导页独立显示向导目标机）
      const actProf = p.activeProfile || null;
      const wizProf = p.wizardTargetProfile || actProf;
      cachedActiveProfile = actProf;
      cachedWizardTargetProfile = wizProf;

      const prevWizId = wizardTargetProfileId;
      const nextWizId = (wizProf && wizProf.id) || (actProf && actProf.id) || "default";
      const switchedWizTarget = prevWizId !== nextWizId;
      if (switchedWizTarget && prevWizId) {
        snapshotWizardDomToStore(prevWizId);
      }
      wizardTargetProfileId = nextWizId;

      renderServerCardsList(p.profiles || [], actProf && actProf.id);
      renderWizardTargetContext(wizProf, actProf);

      if (pendingOpenDetailOnNextState && wizProf) {
        pendingOpenDetailOnNextState = false;
        showServerSubView("detail");
      }

      // 仅当目标切换或后端数据更新时同步子页表单字段，避免打断用户输入
      if (wizProf) {
        const targetKey = JSON.stringify([
          wizProf.id,
          wizProf.name,
          wizProf.engine || "claude",
          wizProf.remotePort || 7676,
          wizProf.sshHost,
          wizProf.sshPort,
          wizProf.sshUser,
          wizProf.sshKeyPath,
          wizProf.sshProxy || "auto",
          wizProf.remoteClaudePath || "",
        ]);
        if (switchedWizTarget || targetKey !== lastSyncedWizardTargetKey) {
          lastSyncedWizardTargetKey = targetKey;
          $("wizTargetName").value = wizProf.name || "";
          if ($("wizTargetEngine")) {
            $("wizTargetEngine").value = wizProf.engine || "claude";
          }
          currentEngineMode = wizProf.engine || "claude";
          if ($("wizTargetRemotePort")) {
            $("wizTargetRemotePort").value = wizProf.remotePort || 7676;
          }
          $("wizTargetHost").value = wizProf.sshHost || "";
          $("wizTargetPort").value = wizProf.sshPort || 22;
          $("wizTargetUser").value = wizProf.sshUser || "ubuntu";
          $("wizTargetKeyPath").value = wizProf.sshKeyPath || "";
          if ($("remoteClaudePath")) {
            $("remoteClaudePath").value =
              wizProf.remoteClaudePath || (currentEngineMode === "antigravity" ? "agy" : "claude");
          }
          const proxyRaw = (wizProf.sshProxy || "auto").trim();
          const lower = proxyRaw.toLowerCase();
          if (lower === "auto" || !proxyRaw) {
            setProxyMode("auto");
          } else if (lower === "off" || lower === "none" || lower === "direct") {
            setProxyMode("off");
          } else {
            setProxyMode("custom", proxyRaw);
          }

          updateWizardEngineHints(currentEngineMode);
          const st = getWizardStore(wizProf.id);
          if (wizProf.sshHost && !st.pwHost) {
            st.pwHost = wizProf.sshHost;
          }
          if (wizProf.sshPort && !st.pwPort) {
            st.pwPort = String(wizProf.sshPort);
          }
          restoreWizardDomFromStore(wizProf);
        }
      }

      if ($("localPort")) $("localPort").value = cfg.localPort || 7676;
      if ($("devspacePath")) $("devspacePath").value = cfg.devspacePath || "";
      $("permissionMode").value = cfg.permissionMode || "bypassPermissions";
      $("model").value = cfg.model || "";
      $("effort").value = cfg.effort || "";
      $("autoConnect").checked = Boolean(cfg.autoConnect);
      $("autoReconnect").checked = Boolean(cfg.autoReconnect);
      $("autoAttachWorkspaceContext").checked = Boolean(cfg.autoAttachWorkspaceContext);
      $("syncLocalRules").checked = Boolean(cfg.syncLocalRules);
      if ($("syncLocalSkills")) {
        $("syncLocalSkills").checked = cfg.syncLocalSkills !== false;
      }
      const activeTheme = cfg.chatTheme || "claude";
      document.querySelectorAll("[data-settings-theme]").forEach((b) => {
        b.classList.toggle("active", b.dataset.settingsTheme === activeTheme);
      });

      rulePaths = Array.isArray(cfg.localClaudeMdPaths) && cfg.localClaudeMdPaths.length > 0
        ? [...cfg.localClaudeMdPaths]
        : ["~/.claude/CLAUDE.md"];
      renderRulePaths();
      renderSkills(p.skills || []);
      renderLocalMcps(p.localMcps || [], p.localMcpGateway || null);
      renderHabits(p.habits || []);
      renderMemories(p.memories || []);
      renderLocalChecklist(p.localStatus);
      renderDesktopState(p.desktopState);

      if (
        p.activeTab === "server" ||
        p.activeTab === "knowledge" ||
        p.activeTab === "preferences" ||
        p.activeTab === "wizard"
      ) {
        switchTab(p.activeTab);
      }

      if (p.focusSection) {
        const targetEl = document.getElementById("section-" + p.focusSection);
        if (targetEl) {
          targetEl.scrollIntoView({ behavior: "smooth", block: "start" });
        }
      }
      return;
    }

    if (msg.type === "wizardPickedRoot" && msg.path) {
      $("wizProjectRoot").value = msg.path;
      return;
    }

    if (msg.type === "wizardLog") {
      if (msg.target === "local") {
        const logEl = $("wizLocalLog");
        if (logEl) {
          logEl.classList.add("show");
          logEl.textContent += (logEl.textContent ? "\n" : "") + (msg.line || "");
          logEl.scrollTop = logEl.scrollHeight;
        }
        return;
      }

      const pid = msg.profileId || wizardTargetProfileId;
      const st = getWizardStore(pid);
      if (msg.target === "passwordless") {
        st.passwordlessLog += (st.passwordlessLog ? "\n" : "") + (msg.line || "");
      } else {
        st.vpsLog += (st.vpsLog ? "\n" : "") + (msg.line || "");
      }

      // 仅当日志属于当前正在查看的向导目标服务器时，才刷新到界面黑框
      if (pid === wizardTargetProfileId) {
        const logEl = msg.target === "passwordless" ? $("wizPasswordlessLog") : $("wizVpsLog");
        if (logEl) {
          logEl.classList.add("show");
          logEl.textContent = msg.target === "passwordless" ? st.passwordlessLog : st.vpsLog;
          logEl.scrollTop = logEl.scrollHeight;
        }
      }
      return;
    }

    if (msg.type === "passwordlessDone") {
      // 无论成败，完成后立刻清空前端密码输入框，绝不残留明文
      $("pwPassword").value = "";
      return;
    }

    if (msg.type === "wizardBusy") {
      const busy = Boolean(msg.busy);
      if (msg.step === "local") {
        $("wizSetupLocalBtn").disabled = busy;
        $("wizSetupLocalBtn").textContent = busy ? "正在安装初始化..." : "一键安装并初始化";
      } else if (msg.step === "passwordless") {
        $("wizPasswordlessBtn").disabled = busy;
        $("wizPasswordlessBtn").textContent = busy
          ? "正在生成并部署免密密钥..."
          : "用密码一键配置免密登录";
      } else if (msg.step === "vps") {
        $("wizSetupVpsBtn").disabled = busy;
        $("wizSetupVpsBtn").textContent = busy ? "正在初始化 VPS（约 1~3 分钟）..." : "一键初始化远程 VPS";
      } else if (msg.step === "desktop") {
        $("wizStartDesktopBtn").disabled = busy;
        $("wizStartDesktopBtn").textContent = busy ? "正在启动远程画面..." : "打开远程登录画面（网页直连）";
      } else if (msg.step === "clipboard") {
        $("wizSyncClipboardBtn").disabled = busy;
        $("wizSendPwToRemoteBtn").disabled = busy;
        $("wizSyncClipboardBtn").textContent = busy ? "正在同步..." : "同步本机剪贴板到远程";
      } else if (msg.step === "verify") {
        $("wizVerifyBtn").disabled = busy;
        $("wizVerifyBtn").textContent = busy ? "正在检测..." : "一键检测授权状态";
      }
      return;
    }

    if (msg.type === "wizardVerifyResult" && msg.result) {
      const pid = msg.profileId || wizardTargetProfileId;
      const st = getWizardStore(pid);
      st.verifyResult = msg.result;
      if (pid === wizardTargetProfileId) {
        renderWizardVerifyResult(msg.result);
      }
      return;
    }

    if (msg.type === "pickedWizardKeyFile") {
      $("wizTargetKeyPath").value = msg.path || "";
      return;
    }

    if (msg.type === "suggestedRemotePort") {
      if ($("wizTargetRemotePort") && msg.port) {
        $("wizTargetRemotePort").value = String(msg.port);
        showToast(true, "已自动分配不冲突的远程隧道端口：" + msg.port);
      }
      return;
    }

    if (msg.type === "pickedKeyFile") {
      if ($("wizTargetKeyPath")) {
        $("wizTargetKeyPath").value = msg.path || "";
      }
      return;
    }

    if (msg.type === "pickedRuleFile" && msg.path) {
      if (!rulePaths.includes(msg.path)) {
        rulePaths.push(msg.path);
        renderRulePaths();
      }
      return;
    }

    if (msg.type === "testResult") {
      testConnBtn.disabled = false;
      testResultBox.className = "test-result " + (msg.ok ? "ok" : "err");
      testResultBox.textContent = msg.summary || "";
      return;
    }

    if (msg.type === "importBusy") {
      const busy = Boolean(msg.busy);
      if ($("importProfileBtn")) {
        $("importProfileBtn").disabled = busy;
        $("importProfileBtn").textContent = busy ? "导入验证中..." : "导入新配置 (.ddn)";
      }
      if ($("guideImportBtn")) {
        $("guideImportBtn").disabled = busy;
        $("guideImportBtn").textContent = busy ? "导入验证中..." : "导入新配置 (.ddn)";
      }
      if (busy && msg.message && testResultBox) {
        testResultBox.className = "test-result";
        testResultBox.textContent = msg.message;
      }
      return;
    }

    if (msg.type === "memoriesLoading") {
      pullMemoriesBtn.disabled = Boolean(msg.loading);
      pullMemoriesBtn.textContent = msg.loading ? "正在拉取..." : "拉取并备份远程记忆";
      return;
    }

    if (msg.type === "skillsBusy" && syncSkillsNowBtn) {
      syncSkillsNowBtn.disabled = Boolean(msg.busy);
      syncSkillsNowBtn.textContent = msg.busy ? "正在同步 Skill..." : "立即同步 Skill 到当前 VPS";
      return;
    }

    if (msg.type === "habitsLoading" && extractHabitsBtn) {
      extractHabitsBtn.disabled = Boolean(msg.loading);
      extractHabitsBtn.textContent = msg.loading ? "正在分析对话记录..." : "开始提炼新习惯";
      return;
    }

    if (msg.type === "localMcpImported") {
      if (importLocalMcpBtn) {
        importLocalMcpBtn.disabled = false;
        importLocalMcpBtn.textContent = "解析导入并同步到远程";
      }
      if (msg.ok && $("localMcpImportInput")) {
        $("localMcpImportInput").value = "";
      }
      showToast(Boolean(msg.ok), msg.message || "");
      return;
    }

    if (msg.type === "localMcpSyncBusy" && syncLocalMcpsBtn) {
      syncLocalMcpsBtn.disabled = Boolean(msg.busy);
      syncLocalMcpsBtn.textContent = msg.busy ? "正在同步..." : "同步启用项到当前 VPS";
      return;
    }

    if (msg.type === "localMcpTestBusy") {
      const btn = document.querySelector('[data-test-mcp="' + msg.name + '"]');
      if (btn) {
        btn.disabled = Boolean(msg.busy);
        btn.textContent = msg.busy ? "测试中..." : "本地测试";
      }
      return;
    }

    if (msg.type === "localMcpTestResult" && msg.result) {
      const r = msg.result;
      localMcpTestResults[r.serverName] = r;
      renderLocalMcps(cachedLocalMcps, null);
      showToast(Boolean(r.ok), r.serverName + "：" + (r.detail || ""));
      return;
    }

    if (msg.type === "toast") {
      if (importLocalMcpBtn && importLocalMcpBtn.disabled) {
        importLocalMcpBtn.disabled = false;
        importLocalMcpBtn.textContent = "解析导入并同步到远程";
      }
      showToast(Boolean(msg.ok), msg.message || "");
      if (msg.offerCopyOwnerPassword) {
        clearTimeout(toastTimer);
        const button = document.createElement("button");
        button.textContent = "复制本机 Owner Password";
        button.addEventListener("click", copyOwnerPassword);
        toastBar.appendChild(button);
      }
    }
  });

  vscode.postMessage({ type: "ready" });
})();
