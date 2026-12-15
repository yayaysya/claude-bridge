(() => {
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);

  let currentPrefs = {};
  const proxyMode = $("proxyMode");
  const proxyAddress = $("proxyAddress");
  function showProxyAddress() {
    proxyAddress.hidden = proxyMode.value !== "custom";
  }
  proxyMode.addEventListener("change", showProxyAddress);
  $("saveProxy").addEventListener("click", () => {
    const value = proxyMode.value === "custom" ? proxyAddress.value.trim() : proxyMode.value;
    vscode.postMessage({ type: "saveSshProxy", value });
  });
  let toastTimer = null;

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function showToast(msg) {
    const el = $("toastPill");
    if (!el || !msg) return;
    el.textContent = msg;
    el.style.display = "inline-flex";
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.style.display = "none";
    }, 3600);
  }

  function trySplitPaste(rawText) {
    const text = String(rawText || "").trim();
    const labeled = text.match(/账号\s*[:：]\s*([A-Za-z0-9._-]+)[\s,/|]+(?:密码|密钥)\s*[:：]\s*(\S+)/);
    if (labeled) return { account: labeled[1], secret: labeled[2] };
    const pair = text.match(/^([A-Za-z0-9._-]{2,64})\s*[:/|\s]\s*(\S{4,128})$/);
    if (pair && !text.includes("@")) return { account: pair[1], secret: pair[2] };
    return null;
  }

  $("loginAccInput")?.addEventListener("paste", (e) => {
    const clip = (e.clipboardData && e.clipboardData.getData("text")) || "";
    const parsed = trySplitPaste(clip);
    if (parsed) {
      e.preventDefault();
      $("loginAccInput").value = parsed.account;
      $("loginSecInput").value = parsed.secret;
    }
  });

  function submitLogin() {
    let account = ($("loginAccInput")?.value || "").trim();
    let secret = ($("loginSecInput")?.value || "").trim();
    if (account && !secret) {
      const sp = trySplitPaste(account);
      if (sp) {
        account = sp.account;
        secret = sp.secret;
        $("loginAccInput").value = account;
        $("loginSecInput").value = secret;
      }
    }
    const msgBox = $("loginMsgBox");
    if (!account || !secret) {
      msgBox.className = "login-msg";
      msgBox.textContent = "请输入账号和密码。";
      return;
    }
    msgBox.textContent = "";
    $("loginSubmitBtn").disabled = true;
    $("loginSubmitBtn").textContent = "正在登录...";
    vscode.postMessage({ type: "cloudLogin", account, secret });
  }

  $("loginSubmitBtn")?.addEventListener("click", submitLogin);
  $("loginSecInput")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      submitLogin();
    }
  });

  $("reconnectBtn")?.addEventListener("click", () => {
    vscode.postMessage({ type: "reconnect" });
  });
  $("disconnectBtn")?.addEventListener("click", () => {
    vscode.postMessage({ type: "disconnect" });
  });
  $("logoutBtn")?.addEventListener("click", () => {
    vscode.postMessage({ type: "cloudLogout" });
  });

  document.querySelectorAll("[data-theme]").forEach((btn) => {
    btn.addEventListener("click", () => {
      vscode.postMessage({ type: "setTheme", theme: btn.dataset.theme });
    });
  });

  document.querySelectorAll("[data-pref]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.pref;
      const next = !Boolean(currentPrefs[key]);
      vscode.postMessage({ type: "togglePref", key, value: next });
    });
  });

  $("openRulesBtn")?.addEventListener("click", () => {
    vscode.postMessage({ type: "openLocalRules" });
  });
  $("syncNowBtn")?.addEventListener("click", () => {
    vscode.postMessage({ type: "syncRulesAndSkills" });
  });
  $("openLogBtn")?.addEventListener("click", () => {
    vscode.postMessage({ type: "openLogFile" });
  });
  $("mcpAddBtn")?.addEventListener("click", () => {
    const raw = ($("mcpRawInput")?.value || "").trim();
    if (!raw) return;
    vscode.postMessage({ type: "importLocalMcp", raw });
    $("mcpRawInput").value = "";
  });

  function renderLocalMcps(items) {
    const box = $("mcpItemsList");
    if (!box) return;
    if (!items || items.length === 0) {
      box.innerHTML = "";
      return;
    }
    box.innerHTML = items
      .map(
        (m) =>
          `<div class="mcp-item-row">` +
          `<span><strong>${esc(m.name)}</strong> · <code>${esc(m.command)}</code></span>` +
          `<div style="display:flex;gap:8px;align-items:center;">` +
          `<button type="button" class="ios-switch ${m.enabled ? "on" : ""}" data-mcp-toggle="${esc(m.name)}" data-next="${m.enabled ? "0" : "1"}"><span class="knob"></span></button>` +
          `<button type="button" class="btn-subtle" data-mcp-del="${esc(m.name)}" style="height:26px;padding:0 8px;">移除</button>` +
          `</div>` +
          `</div>`
      )
      .join("");

    box.querySelectorAll("[data-mcp-toggle]").forEach((b) => {
      b.onclick = () => {
        vscode.postMessage({
          type: "toggleLocalMcp",
          name: b.dataset.mcpToggle,
          enabled: b.dataset.next === "1",
        });
      };
    });
    box.querySelectorAll("[data-mcp-del]").forEach((b) => {
      b.onclick = () => {
        vscode.postMessage({ type: "removeLocalMcp", name: b.dataset.mcpDel });
      };
    });
  }

  window.addEventListener("message", (ev) => {
    const msg = ev.data;
    if (!msg) return;

    if (msg.type === "loginResult") {
      if ($("loginSubmitBtn")) {
        $("loginSubmitBtn").disabled = false;
        $("loginSubmitBtn").textContent = "登录并连接";
      }
      const box = $("loginMsgBox");
      if (box) {
        box.className = "login-msg " + (msg.ok ? "ok" : "");
        box.textContent = msg.message || "";
      }
      if (msg.ok && $("loginSecInput")) {
        $("loginSecInput").value = "";
      }
      showToast(msg.message);
      return;
    }

    if (msg.type === "toast") {
      showToast(msg.message);
      return;
    }

    if (msg.type === "state") {
      const p = msg.payload;
      const previousProxy = currentPrefs.sshProxy;
      currentPrefs = p.preferences || {};
      const proxy = currentPrefs.sshProxy;
      if (proxy !== previousProxy) {
        const mode = proxy.toLowerCase();
        proxyMode.value = ["off", "none", "direct"].includes(mode) ? "off" :
          mode === "auto" ? "auto" : "custom";
        proxyAddress.value = proxyMode.value === "custom" ? proxy : "http://127.0.0.1:7890";
        showProxyAddress();
      }
      if (currentPrefs.chatTheme) {
        document.body.dataset.theme = currentPrefs.chatTheme;
      }

      const isLogged = Boolean(p.isLoggedIn);
      $("accountLoggedInView").style.display = isLogged ? "block" : "none";
      $("accountLoginView").style.display = isLogged ? "none" : "block";

      if (isLogged && p.account) {
        const title = p.account.displayName
          ? `${p.account.name} · ${p.account.displayName}`
          : p.account.name;
        $("accTitleText").textContent = title;
        const st = (p.bridge && p.bridge.status) || "disconnected";
        $("accConnDot").className = "status-dot " + st;
        $("accConnText").className = "conn-label " + st;
        $("accConnText").textContent =
          st === "connected"
            ? "已连接"
            : st === "connecting"
              ? "正在建立安全通道..."
              : st === "error"
                ? "连接异常"
                : "已断开";
        $("accMetaText").textContent = `${p.engineLabel || "Claude Code"} · ${p.bridge?.detail || "本地工作区隔离保护"}`;
        if ($("disconnectBtn")) {
          $("disconnectBtn").style.display = st === "disconnected" ? "none" : "inline-flex";
        }
      }

      document.querySelectorAll("[data-theme]").forEach((btn) => {
        btn.classList.toggle("active", btn.dataset.theme === (currentPrefs.chatTheme || "claude"));
      });

      document.querySelectorAll("[data-pref]").forEach((btn) => {
        const k = btn.dataset.pref;
        btn.classList.toggle("on", Boolean(currentPrefs[k]));
      });

      renderLocalMcps(p.localMcps || []);
    }
  });

  vscode.postMessage({ type: "ready" });
})();
