import { Marked, Renderer, Tokenizer } from "marked";
import hljs from "highlight.js/lib/core";
import langC from "highlight.js/lib/languages/c";
import langCpp from "highlight.js/lib/languages/cpp";
import langPython from "highlight.js/lib/languages/python";
import langBash from "highlight.js/lib/languages/bash";
import langJs from "highlight.js/lib/languages/javascript";
import langTs from "highlight.js/lib/languages/typescript";
import langJson from "highlight.js/lib/languages/json";
import langYaml from "highlight.js/lib/languages/yaml";
import langXml from "highlight.js/lib/languages/xml";
import langCss from "highlight.js/lib/languages/css";
import langDiff from "highlight.js/lib/languages/diff";
import langCmake from "highlight.js/lib/languages/cmake";
import langMakefile from "highlight.js/lib/languages/makefile";
import langMarkdown from "highlight.js/lib/languages/markdown";
import langSql from "highlight.js/lib/languages/sql";
import langIni from "highlight.js/lib/languages/ini";
import langRust from "highlight.js/lib/languages/rust";
import langGo from "highlight.js/lib/languages/go";

hljs.registerLanguage("c", langC);
hljs.registerLanguage("cpp", langCpp);
hljs.registerLanguage("python", langPython);
hljs.registerLanguage("bash", langBash);
hljs.registerLanguage("javascript", langJs);
hljs.registerLanguage("typescript", langTs);
hljs.registerLanguage("json", langJson);
hljs.registerLanguage("yaml", langYaml);
hljs.registerLanguage("xml", langXml);
hljs.registerLanguage("css", langCss);
hljs.registerLanguage("diff", langDiff);
hljs.registerLanguage("cmake", langCmake);
hljs.registerLanguage("makefile", langMakefile);
hljs.registerLanguage("markdown", langMarkdown);
hljs.registerLanguage("sql", langSql);
hljs.registerLanguage("ini", langIni);
hljs.registerLanguage("rust", langRust);
hljs.registerLanguage("go", langGo);

const HLJS_LANG_ALIASES = {
  c: "c",
  h: "c",
  cpp: "cpp",
  "c++": "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hxx: "cpp",
  py: "python",
  python: "python",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  shell: "bash",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  javascript: "javascript",
  ts: "typescript",
  tsx: "typescript",
  typescript: "typescript",
  json: "json",
  jsonc: "json",
  yml: "yaml",
  yaml: "yaml",
  html: "xml",
  htm: "xml",
  xml: "xml",
  svg: "xml",
  css: "css",
  diff: "diff",
  patch: "diff",
  cmake: "cmake",
  make: "makefile",
  mk: "makefile",
  makefile: "makefile",
  md: "markdown",
  markdown: "markdown",
  sql: "sql",
  ini: "ini",
  toml: "ini",
  conf: "ini",
  cfg: "ini",
  rs: "rust",
  rust: "rust",
  go: "go",
  golang: "go",
};

(function () {
  const vscode = acquireVsCodeApi();
  let currentState = null;
  let openPopover = null; // "history" | "quota" | "settings" | "perm" | "model" | null
  let lastLoadedSessionId = null;
  let draftSaveTimer = null;
  let historySearchQuery = "";
  let historySearchHits = [];
  let historySearchTimer = null;
  let pendingJumpMessageId = null;
  let dismissedAlertKey = "";
  let slashActiveIdx = 0;
  let slashCandidates = [];
  let isLoadingOlder = false;
  let scrollAnchor = null;
  let suppressAutoLoadUntil = 0;
  let lastRenderedListKey = "";
  let lastRenderedSessionId = "";
  let lastRenderedStartIndex = 0;
  let lastRenderedCount = 0;
  let editingTabId = null;
  let editingHistoryId = null;
  const renderedMsgCache = new Map();
  // 记录用户手动展开过的折叠工具组与思考块，流式刷新时保持展开不回弹
  const expandedToolGroups = new Set();
  const expandedThinkingBlocks = new Set();

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // 识别常见代码/配置文件路径及行号引用（如 FML_FileStore.c:1818、main/foo.c:10-25、foo.h#L42）
  const KNOWN_EXTS = new Set([
    "c", "h", "cc", "hh", "cpp", "hpp", "cxx", "hxx", "ino",
    "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "go", "rs",
    "java", "kt", "kts", "cs", "swift", "m", "mm", "rb", "php",
    "md", "markdown", "json", "jsonc", "yaml", "yml", "toml",
    "xml", "html", "htm", "css", "scss", "less", "vue", "svelte",
    "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd",
    "cmake", "mk", "mak", "ld", "lds", "s", "asm", "proto",
    "sql", "txt", "ini", "cfg", "conf", "env", "csv", "log",
  ]);
  const SPECIAL_FILENAMES = new Set([
    "Makefile", "CMakeLists.txt", "Dockerfile", "Kconfig", "sdkconfig", "Kconfig.projbuild",
  ]);

  function parseFileReference(raw) {
    if (!raw) return null;
    const text = String(raw).trim();
    if (!text || text.length > 260 || /\s/.test(text)) return null;
    if (/^(https?:|mailto:|ftp:|data:)/i.test(text)) return null;

    let candidate = text;
    if (candidate.startsWith("file://")) {
      candidate = candidate.replace(/^file:\/\//, "");
    }

    let filePath = candidate;
    let startLine;
    let endLine;

    // 匹配 #L123 或 #L123-L145
    const hashMatch = candidate.match(/^(.+?)#L(\d+)(?:-L?(\d+))?$/i);
    if (hashMatch) {
      filePath = hashMatch[1];
      startLine = Number(hashMatch[2]);
      if (hashMatch[3]) endLine = Number(hashMatch[3]);
    } else {
      // 匹配 :123、:123-145、:123:45
      const colonMatch = candidate.match(/^(.+?):(\d+)(?:-(\d+)|:(\d+))?$/);
      if (colonMatch) {
        filePath = colonMatch[1];
        startLine = Number(colonMatch[2]);
        if (colonMatch[3]) endLine = Number(colonMatch[3]);
      }
    }

    // 去掉可能残留的首尾引号或括号
    filePath = filePath.replace(/^["'`(<]+|[>"'`)]+$/g, "");
    if (!filePath || filePath.startsWith("-") || filePath.endsWith("/")) {
      return null;
    }

    const baseName = filePath.split("/").pop() || "";
    if (!baseName || baseName.startsWith(".")) {
      return null;
    }

    const isSpecial = SPECIAL_FILENAMES.has(baseName);
    const dotIdx = baseName.lastIndexOf(".");
    const ext = dotIdx > 0 ? baseName.slice(dotIdx + 1).toLowerCase() : "";
    if (!isSpecial && !KNOWN_EXTS.has(ext)) {
      return null;
    }

    return {
      filePath,
      startLine: Number.isFinite(startLine) && startLine > 0 ? startLine : undefined,
      endLine: Number.isFinite(endLine) && endLine > 0 ? endLine : undefined,
    };
  }

  // 配置支持 GFM 表格、有序列表、任务列表且禁用原始 HTML 注入的安全 Markdown 渲染器
  const mdRenderer = new Renderer();

  mdRenderer.html = function (token) {
    return escapeHtml(token.text ?? token.raw ?? "");
  };

  mdRenderer.codespan = function (token) {
    const rawText = token.text ?? "";
    const ref = parseFileReference(rawText);
    if (ref) {
      const lineHint = ref.startLine
        ? ref.endLine
          ? " 第 " + ref.startLine + "-" + ref.endLine + " 行"
          : " 第 " + ref.startLine + " 行"
        : "";
      const tip = "点击在 VS Code 中跳转：" + ref.filePath + lineHint;
      return (
        '<code class="code-ref" data-open-file="' +
        escapeHtml(ref.filePath) +
        '" data-open-line="' +
        (ref.startLine || "") +
        '" data-open-end-line="' +
        (ref.endLine || "") +
        '" title="' +
        escapeHtml(tip) +
        '">' +
        escapeHtml(rawText) +
        "</code>"
      );
    }
    return "<code>" + escapeHtml(rawText) + "</code>";
  };

  function highlightCode(code, lang) {
    const rawLang = String(lang || "").trim().toLowerCase().split(/\s+/)[0];
    const mapped = HLJS_LANG_ALIASES[rawLang];
    if (!mapped) {
      return escapeHtml(code);
    }
    try {
      return hljs.highlight(code, { language: mapped, ignoreIllegals: true }).value;
    } catch {
      return escapeHtml(code);
    }
  }

  mdRenderer.code = function (token) {
    const lang = (token.lang || "text").trim();
    const code = token.text ?? "";
    const encoded = encodeURIComponent(code);
    const highlighted = highlightCode(code, lang);
    const isHtmlCode =
      /^html?$/i.test(lang) ||
      (lang === "text" && /^\s*(?:<!doctype\s+html|<html\b)/i.test(code));
    const previewBtn = isHtmlCode
      ? '<button type="button" class="copy-btn html-code-preview-btn" data-preview-html-code="' +
        encoded +
        '" title="在本地浏览器中直接打开此 HTML 页面">🌐 浏览器打开</button>'
      : "";
    return (
      '<div class="code-block">' +
      '<div class="code-head"><span class="code-lang">' +
      escapeHtml(lang) +
      '</span><div class="code-head-actions">' +
      previewBtn +
      '<button class="copy-btn" data-copy="' +
      encoded +
      '">Copy</button></div></div>' +
      '<pre><code class="hljs">' +
      highlighted +
      "</code></pre></div>"
    );
  };

  mdRenderer.table = function (token) {
    return (
      '<div class="table-wrap">' +
      Renderer.prototype.table.call(this, token) +
      "</div>"
    );
  };

  mdRenderer.link = function (token) {
    const href = String(token.href ?? "");
    const label = this.parser.parseInline(token.tokens);
    // 拦截本地文件链接（file:// 或相对文件路径），支持点击直接跳转到对应行
    const fileRef = parseFileReference(href);
    if (fileRef) {
      return (
        '<a href="#" data-open-file="' +
        escapeHtml(fileRef.filePath) +
        '" data-open-line="' +
        (fileRef.startLine || "") +
        '" data-open-end-line="' +
        (fileRef.endLine || "") +
        '">' +
        label +
        "</a>"
      );
    }
    const safe = /^(https?:|mailto:)/i.test(href);
    if (!safe) {
      return label;
    }
    const titleAttr = token.title ? ' title="' + escapeHtml(token.title) + '"' : "";
    return '<a href="' + escapeHtml(href) + '"' + titleAttr + ">" + label + "</a>";
  };

  const markedInstance = new Marked({
    gfm: true,
    breaks: true,
    renderer: mdRenderer,
  });

  const CJK_CONTEXT_RE = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef\u3000-\u303f“”‘’—…]/;

  // 1. 仅允许双波浪号 ~~删除线~~，避免中文数值区间（如 31~44ms、2~3 遍）被单波浪号误判为删除线；
  // 2. 修复 CommonMark 在中文里“标点紧贴汉字无空格”（如 **结论：...。**做法、把**"停止"**改成）导致 **加粗** 失效或串位的问题。
  markedInstance.use({
    tokenizer: {
      del(src) {
        const cap = /^~~(?=\S)([\s\S]*?\S)~~(?!~)/.exec(src);
        if (cap) {
          return {
            type: "del",
            raw: cap[0],
            text: cap[1],
            tokens: this.lexer.inlineTokens(cap[1]),
          };
        }
        return undefined;
      },
      emStrong(src, maskedSrc, prevChar = "") {
        if (
          src.startsWith("**") &&
          !src.startsWith("***") &&
          prevChar !== "*" &&
          prevChar !== "\\"
        ) {
          const afterOpen = src[2] || "";
          if (afterOpen && !/\s/.test(afterOpen)) {
            const searchRegion = maskedSrc.slice(-1 * src.length);
            let closePos = -1;
            for (let i = 2; i < searchRegion.length - 1; i++) {
              if (searchRegion[i] === "\n") break;
              if (
                searchRegion[i] === "*" &&
                searchRegion[i + 1] === "*" &&
                searchRegion[i - 1] !== "\\" &&
                searchRegion[i - 1] !== "*" &&
                searchRegion[i + 2] !== "*"
              ) {
                if (/\s/.test(searchRegion[i - 1])) {
                  // 遇到空白后新起的 **，说明前一个 ** 未闭合，放弃匹配防吞段
                  if (searchRegion[i + 2] && !/\s/.test(searchRegion[i + 2])) {
                    break;
                  }
                  continue;
                }
                closePos = i;
                break;
              }
            }
            if (closePos >= 2) {
              const raw = src.slice(0, closePos + 2);
              const inner = raw.slice(2, -2);
              const beforeClose = raw[raw.length - 3] || "";
              const afterClose = src[closePos + 2] || "";
              const hasCjkContext =
                CJK_CONTEXT_RE.test(prevChar) ||
                CJK_CONTEXT_RE.test(afterOpen) ||
                CJK_CONTEXT_RE.test(beforeClose) ||
                CJK_CONTEXT_RE.test(afterClose);
              if (hasCjkContext) {
                return {
                  type: "strong",
                  raw,
                  text: inner,
                  tokens: this.lexer.inlineTokens(inner),
                };
              }
            }
          }
        }
        return Tokenizer.prototype.emStrong.call(this, src, maskedSrc, prevChar);
      },
    },
  });

  const sessionTrigger = document.getElementById("sessionTrigger");
  const headerBrandMark = document.getElementById("headerBrandMark");
  const sessionPinBadge = document.getElementById("sessionPinBadge");
  const sessionTitleText = document.getElementById("sessionTitleText");
  const quotaBtn = document.getElementById("quotaBtn");
  const quotaText = document.getElementById("quotaText");
  const statusBtn = document.getElementById("statusBtn");
  const statusDot = document.getElementById("statusDot");
  const statusText = document.getElementById("statusText");
  const historyPopover = document.getElementById("historyPopover");
  const historySearchInput = document.getElementById("historySearchInput");
  const historySearchClear = document.getElementById("historySearchClear");
  const historyListBody = document.getElementById("historyListBody");
  const searchHistoryBtn = document.getElementById("searchHistoryBtn");
  const tabStrip = document.getElementById("tabStrip");
  const tabContextMenu = document.getElementById("tabContextMenu");
  const renamePopover = document.getElementById("renamePopover");
  const slashPopover = document.getElementById("slashPopover");
  const cacheAlertBar = document.getElementById("cacheAlertBar");
  const workflowBar = document.getElementById("workflowBar");
  const contextRingBtn = document.getElementById("contextRingBtn");
  const contextRingFill = document.getElementById("contextRingFill");
  const contextPopover = document.getElementById("contextPopover");
  const toolsBtn = document.getElementById("toolsBtn");
  const toolsActiveDot = document.getElementById("toolsActiveDot");
  const toolsPopover = document.getElementById("toolsPopover");
  const quotaPopover = document.getElementById("quotaPopover");
  const serverPopover = document.getElementById("serverPopover");
  const settingsPopover = document.getElementById("settingsPopover");
  const permPopover = document.getElementById("permPopover");
  const modelPopover = document.getElementById("modelPopover");
  const permBtn = document.getElementById("permBtn");
  const permBtnLabel = document.getElementById("permBtnLabel");
  const modelBtn = document.getElementById("modelBtn");
  const modelBtnLabel = document.getElementById("modelBtnLabel");
  const messagesEl = document.getElementById("messages");
  const composerContext = document.getElementById("composerContext");
  const promptInput = document.getElementById("promptInput");
  const sendBtn = document.getElementById("sendBtn");

  /** 5 步流审查问题已勾选 ID 集合与上次渲染签名缓存 */
  const wfCheckedIds = new Set();
  let lastWorkflowSig = "";

  const PERM_OPTIONS = [
    {
      value: "bypassPermissions",
      short: "完全访问",
      title: "完全访问",
      desc: "自动读写本地文件并执行命令，配合 Git 随时可撤回",
      cls: "mode-bypass",
    },
    {
      value: "acceptEdits",
      short: "自动编辑",
      title: "自动编辑 (Accept Edits)",
      desc: "自动放行文件编辑，限制其他危险操作",
      cls: "mode-accept",
    },
    {
      value: "plan",
      short: "只读规划",
      title: "只读规划 (Plan)",
      desc: "只读代码与制定方案，不改动任何文件",
      cls: "mode-plan",
    },
    {
      value: "dontAsk",
      short: "严格受限",
      title: "严格受限 (DontAsk)",
      desc: "未预先白名单的工具自动拒绝",
      cls: "mode-dontAsk",
    },
  ];

  const MODEL_OPTIONS = [
    { value: "", short: "Default", title: "Default", desc: "跟随远程默认配置" },
    { value: "claude-opus-5-5", short: "Opus", title: "Opus", desc: "最强推理与复杂架构分析" },
    { value: "claude-fable-5-2[1m]", short: "Fable", title: "Fable (1M)", desc: "Fable 5.2 · 1M 超长上下文" },
    { value: "claude-sonnet-5-5", short: "Sonnet", title: "Sonnet", desc: "日常开发速度与质量均衡" },
    { value: "claude-haiku-5-5", short: "Haiku", title: "Haiku", desc: "极速轻量问答" },
  ];

  const EFFORT_OPTIONS = [
    { value: "", label: "默认", desc: "默认" },
    { value: "low", label: "轻度", desc: "低 · 最快" },
    { value: "medium", label: "均衡", desc: "中 · 均衡" },
    { value: "high", label: "深入", desc: "高 · 深入" },
    { value: "xhigh", label: "超高", desc: "超高 · 复杂" },
    { value: "max", label: "极限", desc: "极限 · 最深" },
  ];

  let modelPopoverMode = "slider";

  /** 按模型实际支持的思考强度对齐展示值（固定档位返回空；超出上限向下对齐） */
  function resolveEffectiveEffort(modelOpt, rawEffort) {
    const eff = String(rawEffort || "").trim().toLowerCase();
    if (!eff) return "";
    const supported = modelOpt && Array.isArray(modelOpt.supportedEfforts)
      ? modelOpt.supportedEfforts
      : null;
    if (!supported) return eff;
    if (supported.length === 0) return "";
    if (supported.includes(eff)) return eff;
    const order = ["low", "medium", "high", "xhigh", "max"];
    const idx = order.indexOf(eff);
    if (idx >= 0) {
      for (let i = idx - 1; i >= 0; i--) {
        if (supported.includes(order[i])) return order[i];
      }
      for (let i = idx + 1; i < order.length; i++) {
        if (supported.includes(order[i])) return order[i];
      }
    }
    return "";
  }

  const ICON_SEND =
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="M5 12l7-7 7 7"/></svg>';
  const ICON_STOP =
    '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><rect x="4" y="4" width="16" height="16" rx="2.5"/></svg>';
  const ICON_STAR =
    '<svg width="24" height="19" viewBox="0 0 18 14" fill="currentColor" shape-rendering="crispEdges"><path fill-rule="evenodd" clip-rule="evenodd" d="M2 1H16V4H18V7H16V9H15V13H13V9H12V13H10V9H8V13H6V9H5V13H3V9H2V7H0V4H2V1ZM5 4V6H7V4H5ZM11 4V6H13V4H11Z"/></svg>';
  const ICON_STAR_SM =
    '<svg width="16" height="13" viewBox="0 0 18 14" fill="currentColor" shape-rendering="crispEdges"><path fill-rule="evenodd" clip-rule="evenodd" d="M2 1H16V4H18V7H16V9H15V13H13V9H12V13H10V9H8V13H6V9H5V13H3V9H2V7H0V4H2V1ZM5 4V6H7V4H5ZM11 4V6H13V4H11Z"/></svg>';
  // Gemini 蓝紫渐变四芒星图标（引用页面常驻的 #ddn-gemini-grad 避免重复 ID 失效）
  const ICON_GEMINI =
    '<svg width="24" height="24" viewBox="0 0 28 28" fill="none"><path d="M14 2C14 8.627 19.373 14 26 14C19.373 14 14 19.373 14 26C14 19.373 8.627 14 2 14C8.627 14 14 8.627 14 2Z" fill="url(#ddn-gemini-grad)"/></svg>';
  const ICON_GEMINI_SM =
    '<svg width="16" height="16" viewBox="0 0 28 28" fill="none"><path d="M14 2C14 8.627 19.373 14 26 14C19.373 14 14 19.373 14 26C14 19.373 8.627 14 2 14C8.627 14 14 8.627 14 2Z" fill="url(#ddn-gemini-grad)"/></svg>';

  /** 根据当前后端引擎与所选模型返回对应的品牌名称与图标（支持 Claude 与 Gemini 动态区分） */
  function resolveBrand(state) {
    const engine = state && state.engine === "antigravity" ? "antigravity" : "claude";
    const model = String((state && state.model) || "").toLowerCase();
    if (model.includes("claude")) {
      return { kind: "claude", name: "Claude", icon: ICON_STAR, iconSm: ICON_STAR_SM };
    }
    if (model.includes("gemini") || (engine === "antigravity" && !model)) {
      return { kind: "gemini", name: "Gemini", icon: ICON_GEMINI, iconSm: ICON_GEMINI_SM };
    }
    if (engine === "antigravity") {
      return { kind: "gemini", name: "Antigravity", icon: ICON_GEMINI, iconSm: ICON_GEMINI_SM };
    }
    return { kind: "claude", name: "Claude", icon: ICON_STAR, iconSm: ICON_STAR_SM };
  }
  const ICON_BRANCH =
    '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>';
  const ICON_COPY =
    '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
  const ICON_CHECK =
    '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
  const ICON_REFRESH =
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>';
  const ICON_PIN =
    '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>';
  const ICON_PIN_FILLED =
    '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5" fill="none" stroke-width="2.2"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>';
  const ICON_EDIT =
    '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';
  const ICON_CLOSE_SM =
    '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>';

  function closeTabContextMenu() {
    if (tabContextMenu) {
      tabContextMenu.classList.remove("open");
    }
  }

  function closeRenamePopover() {
    if (renamePopover) {
      renamePopover.classList.remove("open");
    }
  }

  function togglePopover(name) {
    closeTabContextMenu();
    closeRenamePopover();
    openPopover = openPopover === name ? null : name;
    historyPopover.classList.toggle("open", openPopover === "history");
    quotaPopover.classList.toggle("open", openPopover === "quota");
    serverPopover.classList.toggle("open", openPopover === "server");
    settingsPopover.classList.toggle("open", openPopover === "settings");
    permPopover.classList.toggle("open", openPopover === "perm");
    modelPopover.classList.toggle("open", openPopover === "model");
    if (contextPopover) {
      contextPopover.classList.toggle("open", openPopover === "context");
    }
    if (toolsPopover) {
      toolsPopover.classList.toggle("open", openPopover === "tools");
    }
  }

  function closePopovers() {
    closeTabContextMenu();
    closeRenamePopover();
    if (!openPopover) return;
    openPopover = null;
    historyPopover.classList.remove("open");
    quotaPopover.classList.remove("open");
    serverPopover.classList.remove("open");
    settingsPopover.classList.remove("open");
    permPopover.classList.remove("open");
    modelPopover.classList.remove("open");
    if (contextPopover) {
      contextPopover.classList.remove("open");
    }
    if (toolsPopover) {
      toolsPopover.classList.remove("open");
    }
  }

  function openRenamePopover(sessionId, currentTitle) {
    if (!renamePopover || !sessionId) return;
    closeTabContextMenu();
    renamePopover.innerHTML =
      '<div class="rename-popover-title">修改对话标题</div>' +
      '<div class="rename-popover-row">' +
      '<input id="renamePopoverInput" class="rename-popover-input" type="text" maxlength="60" value="' + escapeHtml(currentTitle || "") + '" placeholder="输入新标题..." />' +
      '<button type="button" id="renamePopoverSave" class="rename-popover-save">保存</button>' +
      "</div>";
    renamePopover.classList.add("open");
    const input = document.getElementById("renamePopoverInput");
    const saveBtn = document.getElementById("renamePopoverSave");
    const commit = () => {
      const next = (input ? input.value : "").trim();
      closeRenamePopover();
      if (next && next !== (currentTitle || "").trim()) {
        vscode.postMessage({ type: "renameSession", sessionId, title: next });
      }
    };
    if (saveBtn) {
      saveBtn.addEventListener("click", commit);
    }
    if (input) {
      input.focus();
      input.select();
      input.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          commit();
        } else if (ev.key === "Escape") {
          ev.preventDefault();
          closeRenamePopover();
        }
      });
    }
  }

  function openTabContextMenu(event, info) {
    if (!tabContextMenu || !info || !info.id) return;
    event.preventDefault();
    event.stopPropagation();
    closePopovers();

    const pinLabel = info.pinned ? "取消置顶" : "置顶对话";
    const pinIcon = info.pinned ? ICON_PIN_FILLED : ICON_PIN;
    tabContextMenu.innerHTML =
      '<button type="button" class="ctx-menu-item" data-ctx-action="rename">' +
      '<span class="ctx-menu-icon">' + ICON_EDIT + "</span>" +
      "<span>重命名对话</span>" +
      "</button>" +
      '<button type="button" class="ctx-menu-item ' + (info.pinned ? "is-pinned" : "") + '" data-ctx-action="pin">' +
      '<span class="ctx-menu-icon">' + pinIcon + "</span>" +
      "<span>" + pinLabel + "</span>" +
      "</button>" +
      (info.fromTab
        ? '<div class="popover-divider"></div>' +
          '<button type="button" class="ctx-menu-item danger" data-ctx-action="close">' +
          '<span class="ctx-menu-icon">' + ICON_CLOSE_SM + "</span>" +
          "<span>关闭标签</span>" +
          "</button>"
        : "");

    tabContextMenu.classList.add("open");
    const menuW = tabContextMenu.offsetWidth || 148;
    const menuH = tabContextMenu.offsetHeight || 110;
    const maxX = Math.max(8, window.innerWidth - menuW - 8);
    const maxY = Math.max(8, window.innerHeight - menuH - 8);
    tabContextMenu.style.left = Math.min(Math.max(8, event.clientX), maxX) + "px";
    tabContextMenu.style.top = Math.min(Math.max(8, event.clientY), maxY) + "px";

    tabContextMenu.querySelectorAll("[data-ctx-action]").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const action = btn.dataset.ctxAction;
        closeTabContextMenu();
        if (action === "rename") {
          if (info.fromTab) {
            startTabInlineRename(info.id, info.title);
          } else {
            openRenamePopover(info.id, info.title);
          }
        } else if (action === "pin") {
          vscode.postMessage({ type: "togglePinSession", sessionId: info.id });
        } else if (action === "close") {
          flushDraftNow();
          vscode.postMessage({ type: "closeTab", sessionId: info.id });
        }
      });
    });
  }

  document.addEventListener("click", (e) => {
    const target = e.target;
    if (
      target.closest(".popover") ||
      target.closest("#sessionTrigger") ||
      target.closest("#searchHistoryBtn") ||
      target.closest("#quotaBtn") ||
      target.closest("#statusBtn") ||
      target.closest("#settingsBtn") ||
      target.closest("#permBtn") ||
      target.closest("#modelBtn") ||
      target.closest("#toolsBtn") ||
      target.closest("#contextRingBtn")
    ) {
      return;
    }
    closePopovers();
    if (!target.closest("#promptInput")) {
      hideSlashPopover();
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closePopovers();
      closeTabContextMenu();
      closeRenamePopover();
    }
  });

  sessionTrigger.addEventListener("click", () => {
    togglePopover("history");
    if (openPopover === "history" && historySearchInput && historySearchQuery) {
      historySearchInput.focus();
    }
  });

  sessionTrigger.addEventListener("contextmenu", (e) => {
    if (!currentState || !currentState.activeSession) return;
    const act = currentState.activeSession;
    openTabContextMenu(e, {
      id: act.id,
      title: act.title || "新对话",
      pinned: Boolean(act.pinned),
      fromTab: false,
    });
  });

  if (searchHistoryBtn) {
    searchHistoryBtn.addEventListener("click", () => {
      if (openPopover !== "history") {
        togglePopover("history");
      }
      if (historySearchInput) {
        historySearchInput.focus();
        historySearchInput.select();
      }
    });
  }

  if (historySearchInput) {
    historySearchInput.addEventListener("input", () => {
      historySearchQuery = historySearchInput.value.trim();
      if (historySearchClear) {
        historySearchClear.style.display = historySearchQuery ? "inline-flex" : "none";
      }
      if (historySearchTimer) clearTimeout(historySearchTimer);
      if (!historySearchQuery) {
        historySearchHits = [];
        if (currentState) renderHistoryBody(currentState);
        return;
      }
      historySearchTimer = setTimeout(() => {
        vscode.postMessage({ type: "searchHistory", query: historySearchQuery });
      }, 130);
    });

    historySearchInput.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if (historySearchQuery) {
          historySearchInput.value = "";
          historySearchQuery = "";
          historySearchHits = [];
          if (historySearchClear) historySearchClear.style.display = "none";
          if (currentState) renderHistoryBody(currentState);
        } else {
          closePopovers();
        }
      }
    });
  }

  if (historySearchClear) {
    historySearchClear.addEventListener("click", () => {
      if (historySearchInput) {
        historySearchInput.value = "";
        historySearchInput.focus();
      }
      historySearchQuery = "";
      historySearchHits = [];
      historySearchClear.style.display = "none";
      if (currentState) renderHistoryBody(currentState);
    });
  }

  // 微信式上滑自动加载更早聊天记录（滑近顶部自动静默加载并锚定阅读位置，不跳屏）
  messagesEl.addEventListener("scroll", () => {
    if (!currentState || !currentState.hasMoreOlder || isLoadingOlder) return;
    if (Date.now() < suppressAutoLoadUntil) return;
    if (messagesEl.scrollHeight <= messagesEl.clientHeight + 80) return;
    if (messagesEl.scrollTop < 120) {
      isLoadingOlder = true;
      scrollAnchor = {
        prevHeight: messagesEl.scrollHeight,
        prevTop: messagesEl.scrollTop,
      };
      const sentinel = messagesEl.querySelector(".older-sentinel");
      if (sentinel) {
        sentinel.textContent = "正在加载更早记录...";
      }
      vscode.postMessage({ type: "loadMoreMessages", step: 20 });
    }
  });
  quotaBtn.addEventListener("click", () => {
    togglePopover("quota");
    if (openPopover === "quota" && (!currentState || !currentState.quota)) {
      vscode.postMessage({ type: "refreshQuota" });
    }
  });
  permBtn.addEventListener("click", () => togglePopover("perm"));
  modelBtn.addEventListener("click", () => {
    modelPopoverMode = "slider";
    togglePopover("model");
    if (openPopover === "model" && currentState) {
      renderPopovers(currentState);
    }
  });
  if (toolsBtn) {
    toolsBtn.addEventListener("click", () => togglePopover("tools"));
  }
  if (contextRingBtn) {
    contextRingBtn.addEventListener("click", () => togglePopover("context"));
  }

  statusBtn.addEventListener("click", () => {
    togglePopover("server");
  });

  document.getElementById("newChatBtn").addEventListener("click", () => {
    flushDraftNow();
    closePopovers();
    vscode.postMessage({ type: "newSession" });
  });

  document.getElementById("settingsBtn").addEventListener("click", () => {
    togglePopover("settings");
  });

  /** 将剪贴板或拖拽进来的图片自动按 Claude 推荐尺寸（长边<=1568px）瘦身后发给后端缓存 */
  function ingestImageFile(file) {
    if (!file || !file.type || !file.type.startsWith("image/")) return;
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || "");
      if (!dataUrl.startsWith("data:")) return;

      const sendRaw = (mime, b64) => {
        const nowStr = new Date().toTimeString().slice(0, 8).replace(/:/g, "");
        const ext = mime.includes("jpeg")
          ? ".jpg"
          : mime.includes("webp")
            ? ".webp"
            : mime.includes("gif")
              ? ".gif"
              : ".png";
        const name =
          file.name && file.name !== "image.png"
            ? file.name
            : "截图_" + nowStr + ext;
        vscode.postMessage({
          type: "addImageAttachment",
          name,
          mimeType: mime,
          base64: b64,
        });
      };

      // GIF 保留原图不走 Canvas，避免丢失帧信息
      if (file.type === "image/gif") {
        const b64 = dataUrl.split(",")[1] || "";
        if (b64) sendRaw("image/gif", b64);
        return;
      }

      const img = new Image();
      img.onload = () => {
        const MAX_SIDE = 1568;
        let w = img.naturalWidth || img.width;
        let h = img.naturalHeight || img.height;
        const needResize = w > MAX_SIDE || h > MAX_SIDE;
        if (!needResize && file.size <= 700 * 1024) {
          const b64 = dataUrl.split(",")[1] || "";
          if (b64) sendRaw(file.type || "image/png", b64);
          return;
        }
        if (needResize) {
          const ratio = MAX_SIDE / Math.max(w, h);
          w = Math.max(1, Math.round(w * ratio));
          h = Math.max(1, Math.round(h * ratio));
        }
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          const b64 = dataUrl.split(",")[1] || "";
          if (b64) sendRaw(file.type || "image/png", b64);
          return;
        }
        ctx.drawImage(img, 0, 0, w, h);
        // 优先保留清晰 PNG；若体积仍超 ~650KB 则铺白底转高质量 JPEG 省 5h 额度
        let outUrl = canvas.toDataURL("image/png");
        let outMime = "image/png";
        if (outUrl.length > 900 * 1024) {
          ctx.globalCompositeOperation = "destination-over";
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, w, h);
          outUrl = canvas.toDataURL("image/jpeg", 0.86);
          outMime = "image/jpeg";
        }
        const b64 = outUrl.split(",")[1] || "";
        if (b64) sendRaw(outMime, b64);
      };
      img.onerror = () => {
        const b64 = dataUrl.split(",")[1] || "";
        if (b64) sendRaw(file.type || "image/png", b64);
      };
      img.src = dataUrl;
    };
    reader.readAsDataURL(file);
  }

  // 支持直接 Ctrl+V 粘贴截图/图片到输入框（侧边栏内任意非搜索输入框位置均可触发）
  document.addEventListener("paste", (e) => {
    const activeEl = document.activeElement;
    if (
      activeEl &&
      activeEl.tagName === "INPUT" &&
      activeEl !== promptInput
    ) {
      return;
    }
    const dt = e.clipboardData;
    if (!dt || !dt.items) return;
    const imageFiles = [];
    for (let i = 0; i < dt.items.length; i++) {
      const item = dt.items[i];
      if (item.kind === "file" && item.type && item.type.startsWith("image/")) {
        const f = item.getAsFile();
        if (f) imageFiles.push(f);
      }
    }
    if (imageFiles.length > 0) {
      e.preventDefault();
      imageFiles.forEach((f) => ingestImageFile(f));
      promptInput.focus();
    }
  });

  // 支持拖拽图片或文件到聊天区/输入框（VS Code 文件树按住 Shift 拖入，或从系统文件夹直接拖入）
  const composerCardEl = document.querySelector(".composer-card");
  let dragDepth = 0;
  document.addEventListener("dragenter", (e) => {
    if (!e.dataTransfer) return;
    e.preventDefault();
    dragDepth += 1;
    if (composerCardEl) composerCardEl.classList.add("drag-over");
  });
  document.addEventListener("dragover", (e) => {
    if (!e.dataTransfer) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  });
  document.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0 && composerCardEl) {
      composerCardEl.classList.remove("drag-over");
    }
  });
  document.addEventListener("drop", (e) => {
    e.preventDefault();
    dragDepth = 0;
    if (composerCardEl) composerCardEl.classList.remove("drag-over");
    const dt = e.dataTransfer;
    if (!dt) return;

    let handledImage = false;
    if (dt.files && dt.files.length > 0) {
      for (let i = 0; i < dt.files.length; i++) {
        const f = dt.files[i];
        if (f && f.type && f.type.startsWith("image/")) {
          ingestImageFile(f);
          handledImage = true;
        }
      }
    }

    const uriRaw =
      dt.getData("application/vnd.code.uri-list") ||
      dt.getData("text/uri-list") ||
      "";
    const uris = uriRaw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"));
    if (uris.length > 0 && !handledImage) {
      vscode.postMessage({ type: "addDroppedPaths", uris });
    } else if (uris.length > 0 && handledImage) {
      // 若同时拖入了图片和普通代码文件，仅把非图片路径交给后端
      const nonImgUris = uris.filter(
        (u) => !/\.(png|jpe?g|webp|gif)(\?.*)?$/i.test(u)
      );
      if (nonImgUris.length > 0) {
        vscode.postMessage({ type: "addDroppedPaths", uris: nonImgUris });
      }
    }
  });

  function updateSendVisual() {
    const running = Boolean(currentState && currentState.isRunning);
    if (running) {
      sendBtn.innerHTML = ICON_STOP;
      sendBtn.className = "send-circle stop";
      sendBtn.title = "停止生成";
      return;
    }
    const hasInput =
      promptInput.value.trim().length > 0 ||
      getPendingReviews().length > 0 ||
      Boolean(currentState && currentState.attachments && currentState.attachments.length > 0);
    sendBtn.innerHTML = ICON_SEND;
    sendBtn.className = hasInput ? "send-circle" : "send-circle muted";
    sendBtn.title = "发送 (Enter)";
  }

  function flushDraftNow() {
    if (draftSaveTimer) {
      clearTimeout(draftSaveTimer);
      draftSaveTimer = null;
    }
    const sid = currentState && currentState.activeSession && currentState.activeSession.id;
    if (!sid) return;
    vscode.postMessage({
      type: "saveDraft",
      sessionId: sid,
      text: promptInput.value,
    });
  }

  function scheduleDraftSave() {
    if (draftSaveTimer) clearTimeout(draftSaveTimer);
    draftSaveTimer = setTimeout(() => {
      flushDraftNow();
    }, 300);
  }

  function triggerSend() {
    if (currentState && currentState.isRunning) {
      vscode.postMessage({ type: "stop" });
      return;
    }
    const extraText = promptInput.value.trim();
    const reviews = getPendingReviews();
    const hasAtt = currentState && currentState.attachments && currentState.attachments.length > 0;
    if (!extraText && !hasAtt && reviews.length === 0) {
      return;
    }
    const text = composePromptWithReviews(reviews, extraText);
    if (draftSaveTimer) {
      clearTimeout(draftSaveTimer);
      draftSaveTimer = null;
    }
    if (reviews.length > 0) {
      clearPendingReviews();
    }
    promptInput.value = "";
    autoResize();
    updateSendVisual();
    vscode.postMessage({ type: "send", text });
  }

  function hideSlashPopover() {
    if (slashPopover) {
      slashPopover.classList.remove("open");
    }
    slashCandidates = [];
    slashActiveIdx = 0;
  }

  function applySlashSelection(cmd) {
    if (!cmd) return;
    promptInput.value = "/" + cmd.name + " ";
    hideSlashPopover();
    autoResize();
    updateSendVisual();
    scheduleDraftSave();
    promptInput.focus();
  }

  function updateSlashPopover() {
    if (!slashPopover) return;
    const raw = promptInput.value || "";
    const match = raw.match(/^\/([a-zA-Z0-9_-]*)$/);
    if (!match) {
      hideSlashPopover();
      return;
    }
    const kw = match[1].toLowerCase();
    const skillItems = ((currentState && currentState.skills) || []).map((sk) => ({
      name: sk.name,
      desc: sk.description || "本地 Skill",
      tag: "Skill",
    }));
    const builtins = [
      { name: "flow", desc: "开启 5 步研发流（方案 ➔ 接口 ➔ 独立审接口 ➔ 分块写代码 ➔ 查漏洞）", tag: "工作流" },
      { name: "compact", desc: "在当前会话原地压缩上下文（官方内置）", tag: "内置" },
    ];
    const all = [...skillItems, ...builtins];
    slashCandidates = all.filter(
      (item) =>
        !kw ||
        item.name.toLowerCase().includes(kw) ||
        item.desc.toLowerCase().includes(kw)
    );
    if (slashCandidates.length === 0) {
      hideSlashPopover();
      return;
    }
    if (slashActiveIdx >= slashCandidates.length) {
      slashActiveIdx = 0;
    }
    slashPopover.innerHTML =
      '<div class="popover-header"><span>快捷选择 Skill / 命令（↑↓ 选择，Enter 填入）</span><span>' + slashCandidates.length + "</span></div>" +
      slashCandidates
        .map(
          (item, idx) =>
            '<div class="slash-item ' + (idx === slashActiveIdx ? "active" : "") + '" data-slash-idx="' + idx + '">' +
            '<div class="slash-item-top">' +
            '<span class="slash-item-name">/' + escapeHtml(item.name) + "</span>" +
            '<span class="slash-item-tag">' + escapeHtml(item.tag) + "</span>" +
            "</div>" +
            '<div class="slash-item-desc">' + escapeHtml(item.desc) + "</div>" +
            "</div>"
        )
        .join("");
    slashPopover.classList.add("open");

    slashPopover.querySelectorAll("[data-slash-idx]").forEach((el) => {
      el.addEventListener("mousedown", (e) => {
        e.preventDefault();
        const idx = Number(el.dataset.slashIdx);
        applySlashSelection(slashCandidates[idx]);
      });
    });
  }

  sendBtn.addEventListener("click", triggerSend);
  promptInput.addEventListener("keydown", (e) => {
    if (slashPopover && slashPopover.classList.contains("open") && slashCandidates.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        slashActiveIdx = (slashActiveIdx + 1) % slashCandidates.length;
        updateSlashPopover();
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        slashActiveIdx = (slashActiveIdx - 1 + slashCandidates.length) % slashCandidates.length;
        updateSlashPopover();
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !e.isComposing)) {
        e.preventDefault();
        applySlashSelection(slashCandidates[slashActiveIdx]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        hideSlashPopover();
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      triggerSend();
    }
  });
  promptInput.addEventListener("input", () => {
    autoResize();
    updateSendVisual();
    scheduleDraftSave();
    updateSlashPopover();
  });
  promptInput.addEventListener("blur", () => {
    flushDraftNow();
  });
  window.addEventListener("pagehide", () => {
    flushDraftNow();
  });

  function autoResize() {
    promptInput.style.height = "44px";
    promptInput.style.height = Math.min(180, promptInput.scrollHeight) + "px";
  }

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (!msg) return;
    if (msg.type === "state") {
      currentState = msg.payload;
      render(currentState);
    } else if (msg.type === "restoreDraft") {
      promptInput.value = msg.text || "";
      autoResize();
      updateSendVisual();
      promptInput.focus();
    } else if (msg.type === "addCodeReview" && msg.review) {
      const r = msg.review;
      const list = getPendingReviews();
      list.push({
        id: "rev_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6),
        quote: String(r.quote || ""),
        comment: String(r.comment || ""),
        filePath: r.filePath ? String(r.filePath) : "",
        relPath: r.relPath ? String(r.relPath) : "",
        startLine: r.startLine ? Number(r.startLine) : undefined,
        endLine: r.endLine ? Number(r.endLine) : undefined,
        languageId: r.languageId ? String(r.languageId) : "",
      });
      renderReviewQueue();
      updateSendVisual();
    } else if (msg.type === "searchResults") {
      if ((msg.query || "").trim() === historySearchQuery) {
        historySearchHits = Array.isArray(msg.hits) ? msg.hits : [];
        if (currentState) {
          renderHistoryBody(currentState);
        }
      }
    }
  });

  // 每 30 秒刷新一次缓存冷热预警条，午休回来不动键盘也会自动亮起防踩坑提示
  setInterval(() => {
    if (currentState) {
      renderCacheAlert(currentState);
    }
  }, 30000);

  function shortPath(fullPath, workspacePath) {
    if (!fullPath) return "";
    if (workspacePath && fullPath.startsWith(workspacePath + "/")) {
      return fullPath.slice(workspacePath.length + 1);
    }
    const parts = fullPath.split("/");
    return parts.length > 3 ? ".../" + parts.slice(-2).join("/") : fullPath;
  }

  function formatToolVerb(toolName) {
    const map = {
      "mcp__ddn-fast__batch_read": "BatchRead",
      "mcp__ddn-fast__batch_search": "BatchSearch",
      "ddn-fast__batch_read": "BatchRead",
      "ddn-fast__batch_search": "BatchSearch",
      batch_read: "BatchRead",
      batch_search: "BatchSearch",
      mcp__devspace__open_workspace: "Workspace",
      mcp__devspace__read: "Read",
      mcp__devspace__edit: "Edit",
      mcp__devspace__write: "Write",
      mcp__devspace__bash: "Bash",
      mcp__devspace__show_changes: "Diff",
    };
    return map[toolName] || toolName.replace(/^mcp__devspace__/, "");
  }

  function renderMarkdown(raw) {
    if (!raw) return "";
    try {
      return String(markedInstance.parse(raw));
    } catch {
      return "<p>" + escapeHtml(raw).replace(/\r?\n/g, "<br/>") + "</p>";
    }
  }

  function formatTokens(n) {
    if (!n || n <= 0) return "0";
    if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + "M";
    if (n >= 1_000) return Math.round(n / 1_000) + "K";
    return String(n);
  }

  function formatResetHint(resetsAtSec) {
    if (!resetsAtSec) return "";
    const diffMs = resetsAtSec * 1000 - Date.now();
    if (diffMs <= 0) {
      return "已过重置时间，待下次对话刷新";
    }
    const totalMin = Math.ceil(diffMs / 60000);
    const days = Math.floor(totalMin / (60 * 24));
    const hours = Math.floor((totalMin % (60 * 24)) / 60);
    const mins = totalMin % 60;
    const d = new Date(resetsAtSec * 1000);
    const pad = (v) => String(v).padStart(2, "0");
    const clock = pad(d.getMonth() + 1) + "/" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
    if (days > 0) {
      return days + "天" + hours + "小时后重置 (" + clock + ")";
    }
    if (hours > 0) {
      return hours + "小时" + mins + "分后重置 (" + pad(d.getHours()) + ":" + pad(d.getMinutes()) + ")";
    }
    return mins + "分钟后重置";
  }

  function renderQuotaPopover(state) {
    const q = state.quota;
    // 更新顶栏小胶囊
    quotaBtn.className = "quota-pill";
    if (!q || (!q.fiveHour && !q.sevenDay)) {
      quotaText.textContent = "额度";
    } else if (q.fiveHour) {
      const expired = q.fiveHour.resetsAt && q.fiveHour.resetsAt * 1000 <= Date.now();
      const pct = Math.min(100, Math.max(0, Math.round(q.fiveHour.utilization * 100)));
      if (expired) {
        quotaText.textContent = "5h 已重置";
      } else {
        quotaText.textContent = "5h " + pct + "%";
        if (pct >= 95) quotaBtn.classList.add("danger");
        else if (pct >= 80) quotaBtn.classList.add("warn");
      }
    } else if (q.sevenDay) {
      const pct = Math.min(100, Math.max(0, Math.round(q.sevenDay.utilization * 100)));
      quotaText.textContent = "7d " + pct + "%";
    }

    const updatedLabel = state.isRefreshingQuota
      ? "正在查询..."
      : q && q.updatedAt
        ? "更新于 " + new Date(q.updatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
        : "未获取";

    let bodyHtml = "";
    if (!q || (!q.fiveHour && !q.sevenDay && !q.lastContextTokens)) {
      bodyHtml =
        '<div class="quota-empty">' +
        (state.isRefreshingQuota
          ? "正在后台静默获取远程 " + (state.engine === "antigravity" ? "Antigravity" : "Claude") + " 额度..."
          : "点击右上角刷新图标即可在后台静默获取实时 5 小时 / 7 天额度（0 Token，不弹终端）。") +
        "</div>";
    } else {
      const renderBar = (label, win) => {
        if (!win) return "";
        const expired = win.resetsAt && win.resetsAt * 1000 <= Date.now();
        const pct = expired ? 0 : Math.min(100, Math.max(0, Math.round(win.utilization * 100)));
        const cls = pct >= 95 ? "danger" : pct >= 80 ? "warn" : "";
        return (
          '<div class="quota-row">' +
          '<div class="quota-row-top"><span class="quota-row-label">' + label + '</span><span class="quota-row-val">已用 ' + pct + "%</span></div>" +
          '<div class="quota-bar-track"><div class="quota-bar-fill ' + cls + '" style="width:' + pct + '%"></div></div>' +
          (win.resetsAt ? '<div class="quota-reset">' + escapeHtml(formatResetHint(win.resetsAt)) + "</div>" : "") +
          "</div>"
        );
      };

      if (
        state.engine === "antigravity" &&
        Array.isArray(q.secondaryPools) &&
        q.secondaryPools.length > 0
      ) {
        for (const pool of q.secondaryPools) {
          bodyHtml += renderBar(pool.label + " · 5 小时额度", pool.fiveHour);
          bodyHtml += renderBar(pool.label + " · 7 天额度", pool.sevenDay);
        }
      } else {
        bodyHtml += renderBar("5 小时滚动额度", q.fiveHour);
        bodyHtml += renderBar("7 天周期额度", q.sevenDay);
      }
    }

    const quotaHeadTitle =
      state.engine === "antigravity" ? "Antigravity 实时额度" : "Claude 实时额度";
    quotaPopover.innerHTML =
      '<div class="quota-head">' +
      '<span class="quota-head-title">' + quotaHeadTitle + "</span>" +
      '<span class="quota-head-right">' +
      '<span class="quota-head-time">' + escapeHtml(updatedLabel) + "</span>" +
      '<button class="quota-refresh-btn ' + (state.isRefreshingQuota ? "spinning" : "") + '" id="quotaRefreshBtn" title="后台静默刷新额度 (0 Token)">' + ICON_REFRESH + "</button>" +
      "</span></div>" +
      bodyHtml;

    const refreshBtn = document.getElementById("quotaRefreshBtn");
    if (refreshBtn) {
      refreshBtn.addEventListener("click", () => {
        vscode.postMessage({ type: "refreshQuota" });
      });
    }
  }

  const THEME_OPTIONS = [
    { value: "claude", label: "Claude", color: "#d97757" },
    { value: "codex", label: "Codex", color: "#171717", ring: true },
    { value: "wechat", label: "微信", color: "#07c160" },
    { value: "feishu", label: "飞书", color: "#3370ff" },
    { value: "vscode", label: "跟随 VS Code", color: "#8e8e93" },
  ];

  function applyChatTheme(theme) {
    const valid = THEME_OPTIONS.some((t) => t.value === theme) ? theme : "claude";
    document.body.dataset.theme = valid;
  }

  function renderSettingsPopover(state) {
    const syncOn = Boolean(state.syncLocalRules);
    const activeTheme = state.chatTheme || "claude";
    const themeChipsHtml = THEME_OPTIONS.map((t) => {
      const sel = t.value === activeTheme;
      return (
        '<button type="button" class="theme-chip ' + (sel ? "active" : "") + '" data-chat-theme="' + t.value + '">' +
        '<span class="theme-dot' + (t.ring ? " theme-dot-ring" : "") + '" style="background:' + t.color + '"></span>' +
        "<span>" + t.label + "</span>" +
        "</button>"
      );
    }).join("");

    settingsPopover.innerHTML =
      '<div class="setting-row" id="openFullSettingsRow">' +
      '<div class="setting-row-text">' +
      '<span class="setting-row-title">打开个人偏好设置...</span>' +
      '<span class="setting-row-desc">账号状态、外观主题、规则与本地扩展</span>' +
      "</div>" +
      "</div>" +
      '<div class="setting-row" id="openTerminalRow">' +
      '<div class="setting-row-text">' +
      '<span class="setting-row-title">打开原生远程 CLI 终端</span>' +
      '<span class="setting-row-desc">手动执行远程 CLI 交互命令时使用</span>' +
      "</div>" +
      "</div>";

    const openFullRow = document.getElementById("openFullSettingsRow");
    if (openFullRow) {
      openFullRow.addEventListener("click", () => {
        closePopovers();
        vscode.postMessage({ type: "openSettings" });
      });
    }
    const openTerminalRow = document.getElementById("openTerminalRow");
    if (openTerminalRow) {
      openTerminalRow.addEventListener("click", () => {
        closePopovers();
        vscode.postMessage({ type: "openTerminal" });
      });
    }
  }

  function renderServerPopover(state) {
    const bridgeStatus = (state.bridge && state.bridge.status) || "disconnected";
    const accLabel = (state.accountInfo && state.accountInfo.account) || "未登录";
    const reconnectLabel =
      bridgeStatus === "disconnected" ? "重新连接安全通道" : "刷新重连安全通道";
    const disconnectRowHtml =
      state.isLoggedIn && bridgeStatus !== "disconnected"
        ? '<div class="setting-row" id="srvDisconnectRow"><div class="setting-row-text"><span class="setting-row-title">断开当前连接</span><span class="setting-row-desc">暂停安全通道与自动重连</span></div></div>'
        : "";
    const logoutRowHtml = state.isLoggedIn
      ? '<div class="setting-row" id="srvLogoutRow"><div class="setting-row-text"><span class="setting-row-title">退出当前账号</span><span class="setting-row-desc">清除本机会话与临时凭证</span></div></div>'
      : "";

    serverPopover.innerHTML =
      '<div class="popover-header"><span>当前账号</span><span>' + escapeHtml(accLabel) + "</span></div>" +
      (state.isLoggedIn
        ? '<div class="setting-row" id="srvReconnectRow"><div class="setting-row-text"><span class="setting-row-title">' + reconnectLabel + "</span></div></div>"
        : "") +
      disconnectRowHtml +
      '<div class="setting-row" id="srvManageRow"><div class="setting-row-text"><span class="setting-row-title">个人偏好设置...</span></div></div>' +
      logoutRowHtml;

    const reconRow = document.getElementById("srvReconnectRow");
    if (reconRow) {
      reconRow.addEventListener("click", () => {
        closePopovers();
        vscode.postMessage({ type: "connect", force: true });
      });
    }
    const discRow = document.getElementById("srvDisconnectRow");
    if (discRow) {
      discRow.addEventListener("click", () => {
        closePopovers();
        vscode.postMessage({ type: "disconnect" });
      });
    }
    const manageRow = document.getElementById("srvManageRow");
    if (manageRow) {
      manageRow.addEventListener("click", () => {
        closePopovers();
        vscode.postMessage({ type: "openSettings" });
      });
    }
    const logoutRow = document.getElementById("srvLogoutRow");
    if (logoutRow) {
      logoutRow.addEventListener("click", () => {
        closePopovers();
        vscode.postMessage({ type: "cloudLogout" });
      });
    }
  }

  function formatShortTime(ts) {
    if (!ts) return "";
    const d = new Date(ts);
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    const hh = String(d.getHours()).padStart(2, "0");
    const mi = String(d.getMinutes()).padStart(2, "0");
    return mm + "-" + dd + " " + hh + ":" + mi;
  }

  function highlightSearchSnippet(snippet, query) {
    const escaped = escapeHtml(snippet || "");
    const terms = (query || "")
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .sort((a, b) => b.length - a.length);
    if (!terms.length) return escaped;
    const pattern = terms
      .map((t) => escapeHtml(t).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("|");
    try {
      return escaped.replace(
        new RegExp("(" + pattern + ")", "gi"),
        '<mark class="search-mark">$1</mark>'
      );
    } catch {
      return escaped;
    }
  }

  function jumpToMessageById(msgId) {
    if (!msgId) return false;
    const all = messagesEl.querySelectorAll("[data-msg-id]");
    let targetEl = null;
    for (const el of all) {
      if (el.dataset.msgId === msgId) {
        targetEl = el;
        break;
      }
    }
    if (!targetEl) return false;
    targetEl.scrollIntoView({ behavior: "smooth", block: "center" });
    targetEl.classList.remove("msg-jump-highlight");
    void targetEl.offsetWidth;
    targetEl.classList.add("msg-jump-highlight");
    setTimeout(() => {
      targetEl.classList.remove("msg-jump-highlight");
    }, 2600);
    return true;
  }

  function renderHistoryBody(state) {
    if (!historyListBody) return;
    const showProfileTag = (state.profiles || []).length > 1;

    if (historySearchQuery) {
      if (!historySearchHits.length) {
        historyListBody.innerHTML =
          '<div class="popover-header"><span>搜索结果</span><span>0 条</span></div>' +
          '<div class="history-empty">没有找到包含「' + escapeHtml(historySearchQuery) + "」的历史记录，换个关键词试试。</div>";
        return;
      }
      const hitsHtml = historySearchHits
        .map((h) => {
          const roleLabel = h.role === "user" ? "我" : "AI";
          const roleCls = h.role === "user" ? "user" : "assistant";
          const metaParts = [h.sessionTitle];
          if (showProfileTag && h.profileName) metaParts.push(h.profileName);
          if (h.timestamp) metaParts.push(formatShortTime(h.timestamp));
          return (
            '<div class="search-hit-item" data-hit-sid="' + escapeHtml(h.sessionId) + '" data-hit-mid="' + escapeHtml(h.messageId) + '">' +
            '<div class="search-hit-meta">' +
            '<span class="search-hit-role ' + roleCls + '">' + roleLabel + "</span>" +
            '<span class="search-hit-session">' + escapeHtml(metaParts.join(" · ")) + "</span>" +
            "</div>" +
            '<div class="search-hit-snippet">' + highlightSearchSnippet(h.snippet, historySearchQuery) + "</div>" +
            "</div>"
          );
        })
        .join("");

      historyListBody.innerHTML =
        '<div class="popover-header"><span>跨会话搜索结果（点一条直达原文）</span><span>' + historySearchHits.length + " 条</span></div>" +
        hitsHtml;

      historyListBody.querySelectorAll("[data-hit-sid]").forEach((el) => {
        el.addEventListener("click", () => {
          const sid = el.dataset.hitSid;
          const mid = el.dataset.hitMid;
          closePopovers();
          if (sid && state.activeSession && sid === state.activeSession.id && jumpToMessageById(mid)) {
            return;
          }
          if (sid) {
            pendingJumpMessageId = mid || null;
            flushDraftNow();
            vscode.postMessage({ type: "jumpToMessage", sessionId: sid, messageId: mid });
          }
        });
      });
      return;
    }

    if (editingHistoryId) {
      return;
    }

    const listHtml = (state.sessions || [])
      .map((s) => {
        const isActive = s.id === state.activeSession.id;
        const isPinned = Boolean(s.pinned);
        const subParts = [];
        if (showProfileTag && s.profileName) subParts.push(s.profileName);
        subParts.push(s.messageCount + " 条消息");
        if (s.updatedAt) subParts.push(formatShortTime(s.updatedAt));
        const pinBadgeHtml = isPinned
          ? '<span class="history-pin-badge" title="已置顶">' + ICON_PIN_FILLED + "</span>"
          : "";
        return (
          '<div class="history-item ' + (isActive ? "active" : "") + (isPinned ? " pinned" : "") + '" data-sid="' + escapeHtml(s.id) + '">' +
          '<div class="history-main">' +
          '<div class="history-title-row">' +
          pinBadgeHtml +
          '<span class="history-title">' + escapeHtml(s.title) + "</span>" +
          "</div>" +
          '<span class="history-sub">' + escapeHtml(subParts.join(" · ")) + "</span>" +
          "</div>" +
          '<div class="history-actions">' +
          '<button type="button" class="history-action-btn ' + (isPinned ? "pinned" : "") + '" data-pin-sid="' + escapeHtml(s.id) + '" title="' + (isPinned ? "取消置顶" : "置顶对话") + '">' + (isPinned ? ICON_PIN_FILLED : ICON_PIN) + "</button>" +
          '<button type="button" class="history-action-btn" data-rename-sid="' + escapeHtml(s.id) + '" title="重命名对话">' + ICON_EDIT + "</button>" +
          '<button type="button" class="history-del" data-del="' + escapeHtml(s.id) + '" title="删除会话">×</button>' +
          "</div>" +
          "</div>"
        );
      })
      .join("");
    historyListBody.innerHTML =
      '<div class="popover-header"><span>最近会话（上方可搜全部聊天内容）</span><span>' + (state.sessions || []).length + "</span></div>" +
      listHtml;

    historyListBody.querySelectorAll("[data-sid]").forEach((el) => {
      el.addEventListener("click", (e) => {
        if (e.target && e.target.closest(".history-actions, .history-rename-input")) return;
        flushDraftNow();
        vscode.postMessage({ type: "selectSession", sessionId: el.dataset.sid });
        closePopovers();
      });
    });
    historyListBody.querySelectorAll("[data-pin-sid]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const sid = btn.dataset.pinSid;
        if (sid) {
          vscode.postMessage({ type: "togglePinSession", sessionId: sid });
        }
      });
    });
    historyListBody.querySelectorAll("[data-rename-sid]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const sid = btn.dataset.renameSid;
        const target = (state.sessions || []).find((item) => item.id === sid);
        if (sid && target) {
          startHistoryInlineRename(sid, target.title || "");
        }
      });
    });
    historyListBody.querySelectorAll("[data-del]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        vscode.postMessage({ type: "deleteSession", sessionId: btn.dataset.del });
      });
    });
  }

  function startHistoryInlineRename(sessionId, currentTitle) {
    if (!historyListBody || !sessionId) return;
    const itemEl = Array.from(historyListBody.querySelectorAll("[data-sid]")).find(
      (el) => el.dataset.sid === sessionId
    );
    if (!itemEl) return;
    const titleEl = itemEl.querySelector(".history-title");
    if (!titleEl) return;

    editingHistoryId = sessionId;
    const input = document.createElement("input");
    input.type = "text";
    input.className = "history-rename-input";
    input.maxLength = 60;
    input.value = currentTitle || "";
    titleEl.replaceWith(input);

    let finished = false;
    const finish = (commit) => {
      if (finished) return;
      finished = true;
      const next = input.value.trim();
      editingHistoryId = null;
      if (commit && next && next !== (currentTitle || "").trim()) {
        vscode.postMessage({ type: "renameSession", sessionId, title: next });
      } else if (currentState) {
        renderHistoryBody(currentState);
      }
    };

    input.addEventListener("click", (ev) => ev.stopPropagation());
    input.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      if (ev.key === "Enter") {
        ev.preventDefault();
        finish(true);
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        finish(false);
      }
    });
    input.addEventListener("blur", () => finish(true));
    input.focus();
    input.select();
  }

  function formatIdleDuration(minutes) {
    if (minutes < 60) return minutes + " 分钟";
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return m > 0 ? h + " 小时 " + m + " 分钟" : h + " 小时";
  }

  function formatContextScale(tokens, msgCount) {
    if (tokens >= 10000) {
      return "约 " + Math.round(tokens / 10000) + " 万 tokens · " + msgCount + " 条消息";
    }
    return msgCount + " 条消息";
  }

  function renderCacheAlert(state) {
    if (!cacheAlertBar) return;

    if (state.isHandingOff) {
      const brand = resolveBrand(state);
      cacheAlertBar.className = "cache-alert-bar info";
      cacheAlertBar.style.display = "flex";
      cacheAlertBar.innerHTML =
        '<div class="cache-alert-text">' +
        '<div class="cache-alert-title"><span class="streaming-star ' + brand.kind + '">' + brand.iconSm + "</span><span>" + brand.name + " 正在压缩记忆并创建新对话...</span></div>" +
        '<div class="cache-alert-desc">原对话会安全保存在历史记录中，顶部 🔍 随时可搜索回看。</div>' +
        "</div>";
      return;
    }

    // 若当前查看的是已经压缩记忆过的原对话，直接提供一键「回到新对话 →」，不再催促重复压缩
    if (state.continuedToSession && state.continuedToSession.id) {
      const target = state.continuedToSession;
      cacheAlertBar.className = "cache-alert-bar info";
      cacheAlertBar.style.display = "flex";
      cacheAlertBar.innerHTML =
        '<div class="cache-alert-text">' +
        '<div class="cache-alert-title">已压缩记忆并接续到「' + escapeHtml(target.title) + "」</div>" +
        '<div class="cache-alert-desc">你可以放心在此翻看原对话记录，随时点右侧一键回到新对话继续聊。</div>' +
        "</div>" +
        '<div class="cache-alert-actions">' +
        '<button class="cache-handoff-btn danger" id="backToContinuedBtn">回到新对话 →</button>' +
        "</div>";
      const backBtn = document.getElementById("backToContinuedBtn");
      if (backBtn) {
        backBtn.addEventListener("click", () => {
          flushDraftNow();
          vscode.postMessage({ type: "selectSession", sessionId: target.id });
        });
      }
      return;
    }

    const info = state.sessionCacheInfo || {};
    const sid = (state.activeSession && state.activeSession.id) || "";
    const msgCount = info.messageCount || 0;
    const tokens = info.contextTokens || 0;
    const lastReplyAt = info.lastReplyAt || 0;

    if (state.isRunning || msgCount < 6 || !lastReplyAt) {
      cacheAlertBar.style.display = "none";
      return;
    }

    const idleMin = Math.max(0, Math.floor((Date.now() - lastReplyAt) / 60000));
    const sizeDesc = formatContextScale(tokens, msgCount);

    let level = "";
    let title = "";
    let desc = "";
    let actionsHtml = "";

    if (idleMin >= 58 && (tokens >= 100000 || msgCount >= 20)) {
      level = "danger";
      title = "对话停了超过 1 小时，建议先压缩记忆再继续";
      desc = "本对话较长（" + msgCount + " 条记录），直接续聊会多扣不少 5 小时额度。点右侧一键压缩记忆开新对话，不丢进度又省额度。";
      actionsHtml =
        '<button class="cache-handoff-btn danger" id="cacheHandoffBtn">压缩记忆并开新对话</button>' +
        '<button class="cache-handoff-btn ghost" id="cacheNewChatBtn">开空白新对话</button>';
    } else if (idleMin >= 45 && idleMin < 58 && (tokens >= 120000 || msgCount >= 24)) {
      level = "warn";
      title = "对话较长，建议现在压缩记忆更省额度";
      desc = "本对话已有 " + msgCount + " 条记录，点右侧一键总结进度并开新对话，原记录随时可搜。";
      actionsHtml =
        '<button class="cache-handoff-btn warn" id="cacheHandoffBtn">压缩记忆并开新对话</button>';
    } else if (idleMin < 45 && (tokens >= 250000 || msgCount >= 50)) {
      level = "info";
      title = "本次对话已较长（" + msgCount + " 条记录）";
      desc = "对话越长越费额度，做完手头小目标后可一键压缩记忆开新对话，原记录随时可搜。";
      actionsHtml =
        '<button class="cache-handoff-btn info" id="cacheHandoffBtn">压缩记忆并开新对话</button>';
    }

    if (!level) {
      cacheAlertBar.style.display = "none";
      return;
    }

    const alertKey = sid + ":" + level + ":" + lastReplyAt;
    if (dismissedAlertKey === alertKey) {
      cacheAlertBar.style.display = "none";
      return;
    }

    cacheAlertBar.className = "cache-alert-bar " + level;
    cacheAlertBar.style.display = "flex";
    cacheAlertBar.innerHTML =
      '<div class="cache-alert-text">' +
      '<div class="cache-alert-title">' + escapeHtml(title) + "</div>" +
      '<div class="cache-alert-desc">' + escapeHtml(desc) + "</div>" +
      "</div>" +
      '<div class="cache-alert-actions">' +
      actionsHtml +
      '<button class="cache-dismiss-btn" id="cacheDismissBtn" title="暂时收起提示">×</button>' +
      "</div>";

    const newChatQuick = document.getElementById("cacheNewChatBtn");
    if (newChatQuick) {
      newChatQuick.addEventListener("click", () => {
        flushDraftNow();
        vscode.postMessage({ type: "newSession" });
      });
    }
    const btn = document.getElementById("cacheHandoffBtn");
    if (btn) {
      btn.addEventListener("click", () => {
        flushDraftNow();
        vscode.postMessage({ type: "handoffSession" });
      });
    }
    const dismiss = document.getElementById("cacheDismissBtn");
    if (dismiss) {
      dismiss.addEventListener("click", () => {
        dismissedAlertKey = alertKey;
        cacheAlertBar.style.display = "none";
      });
    }
  }

  /** 渲染贴在输入框正上方的 5 步研发工作流引导卡 */
  function renderWorkflowBar(state) {
    if (!workflowBar) return;
    const wf = state.workflow;
    const isWfActive = Boolean(wf && wf.active);
    if (toolsBtn) {
      toolsBtn.classList.toggle("active", isWfActive);
    }
    if (toolsActiveDot) {
      toolsActiveDot.style.display = isWfActive ? "block" : "none";
    }

    if (!wf || !wf.active) {
      if (workflowBar.style.display !== "none") {
        workflowBar.style.display = "none";
        workflowBar.innerHTML = "";
      }
      lastWorkflowSig = "";
      return;
    }

    const reviewIdsKey = (wf.reviewItems || []).map((it) => it.id).join(",");
    const checkedKey = Array.from(wfCheckedIds).sort().join(",");
    const sig = JSON.stringify({
      step: wf.step,
      phase: wf.step4Phase,
      role: wf.viewingRole,
      ro: wf.enforcedReadOnly,
      idx: wf.currentBlockIndex,
      blocks: wf.blocks,
      spec: wf.specRelPath,
      warn: wf.step2WarnImplFiles,
      revKey: reviewIdsKey,
      chk: checkedKey,
      running: Boolean(state.isRunning),
    });

    if (sig === lastWorkflowSig && workflowBar.style.display === "block") {
      return;
    }
    lastWorkflowSig = sig;
    workflowBar.style.display = "block";

    const stepNames = ["①方案", "②接口", "③审接口", "④写代码", "⑤查漏洞"];
    const stepDotsHtml = [1, 2, 3, 4, 5]
      .map((n) => {
        const cls =
          n === wf.step ? "active" : n < wf.step ? "done" : "todo";
        return (
          '<button type="button" class="wf-step-chip ' +
          cls +
          '" data-wf-jump="' +
          n +
          '" title="点击跳转到第 ' +
          n +
          ' 步"' +
          (state.isRunning ? " disabled" : "") +
          ">" +
          stepNames[n - 1] +
          "</button>"
        );
      })
      .join('<span class="wf-step-arrow">➔</span>');

    let stageTitle = "";
    const isReviewOrDiscuss =
      wf.step === 1 ||
      wf.step === 3 ||
      wf.step === 5 ||
      (wf.step === 4 &&
        (wf.step4Phase === "plan_blocks" || wf.step4Phase === "confirm_io"));
    let lockTag =
      wf.step === 3 || wf.step === 5
        ? '<span class="wf-lock-tag readonly">🕵️ 独立审查</span>'
        : isReviewOrDiscuss
          ? '<span class="wf-lock-tag readonly">💬 讨论查码</span>'
          : '<span class="wf-lock-tag editable">✏️ 编写阶段</span>';
    let hintText = "";
    const actions = [];

    if (wf.step === 1) {
      stageTitle = "第 1/5 步 · 需求澄清与方案设计";
      hintText =
        "在下方描述需求并回答 AI 追问（可全工程搜索查代码，提示词约束不改文件）；方案满意后点右侧定稿保存 spec.md：";
      actions.push({
        act: "confirmSpec",
        label: "✓ 定稿保存 spec.md，去写头文件 →",
        primary: true,
      });
    } else if (wf.step === 2) {
      stageTitle = "第 2/5 步 · 头文件 / 公共接口设计";
      hintText =
        "本步只写头文件或接口定义（不写函数实现）。满意后一键拉起干净的独立 AI 挑刺：";
      if (wf.specRelPath) {
        actions.push({
          act: "openSpec",
          label: "📄 打开 spec.md",
          primary: false,
        });
      }
      actions.push({
        act: "startInterfaceReview",
        label: "🔍 提交给独立 AI 挑刺接口 →",
        primary: true,
      });
    } else if (wf.step === 3) {
      stageTitle = "第 3/5 步 · 独立 AI 挑刺头文件";
      hintText =
        "独立审查员正在挑刺过度设计与冗余字段。勾选你认可的问题带回主对话改，或直接通过进入写代码：";
      if (wf.viewingRole !== "main") {
        actions.push({
          act: "switchMain",
          label: "⇄ 看主对话",
          primary: false,
        });
      }
      if (!wf.interfaceReviewSessionId) {
        actions.push({
          act: "startInterfaceReview",
          label: "🔍 启动独立 AI 挑刺接口 →",
          primary: true,
        });
      } else {
        const selCount = (wf.reviewItems || []).filter((it) =>
          wfCheckedIds.has(it.id)
        ).length;
        actions.push({
          act: "applyReviewItems",
          label:
            "↩ 勾选意见带回修改" + (selCount > 0 ? " (" + selCount + ")" : ""),
          primary: false,
        });
        actions.push({
          act: "approveInterface",
          label: "✓ 接口过关，去分块写代码 →",
          primary: true,
        });
      }
    } else if (wf.step === 4) {
      const totalBlk = (wf.blocks || []).length;
      const curBlk = (wf.blocks || [])[wf.currentBlockIndex];
      const blkNo = wf.currentBlockIndex + 1;
      if (wf.step4Phase === "plan_blocks") {
        stageTitle = "第 4/5 步 · 拆分实现功能块";
        hintText = state.isRunning
          ? "正在拆分功能块并汇报第 1 块的【输入 / 输出 / 要做的事】…"
          : "点击右侧按钮让 AI 先拆分功能块并汇报第 1 块输入输出（或直接跳到编译）：";
        actions.push({
          act: "skipToCompile",
          label: "跳到编译阶段",
          primary: false,
        });
        actions.push({
          act: "approveInterface",
          label: "🧩 拆分功能块并报第 1 块输入输出 →",
          primary: true,
        });
      } else if (wf.step4Phase === "confirm_io") {
        stageTitle =
          "第 4/5 步 · 核对块 " +
          blkNo +
          "/" +
          Math.max(1, totalBlk) +
          " 输入输出";
        hintText =
          "请看上方 AI 汇报的【输入 / 输出 / 要做的事】：想调整直接打字说，没问题点确认才放行填代码：";
        if (wf.currentBlockIndex > 0) {
          actions.push({
            act: "tweakPrevBlock",
            label: "✎ 微调上一块",
            primary: false,
          });
        }
        actions.push({
          act: "skipToCompile",
          label: "跳到编译",
          primary: false,
        });
        actions.push({
          act: "confirmBlockIo",
          label:
            "✓ 确认无误，填充「" +
            (curBlk ? curBlk.title : "本块") +
            "」代码 →",
          primary: true,
        });
      } else if (wf.step4Phase === "write_block") {
        stageTitle =
          "第 4/5 步 · 正在填充块 " +
          blkNo +
          "/" +
          Math.max(1, totalBlk);
        hintText = "正在填充当前功能块代码，写完后会自动汇报下一块的输入输出并暂停…";
        actions.push({
          act: "skipToCompile",
          label: "直接进入编译",
          primary: false,
        });
      } else {
        stageTitle = "第 4/5 步 · 代码已填完，编译验证";
        hintText = "所有功能块已完成！你可以自己编译，或点按钮让 AI 编译修错：";
        if (wf.specRelPath) {
          actions.push({
            act: "openSpec",
            label: "📄 spec.md",
            primary: false,
          });
        }
        actions.push({
          act: "aiCompile",
          label: "🛠 让 AI 编译并修错",
          primary: false,
        });
        actions.push({
          act: "startCodeReview",
          label: "✓ 编译已通过，去独立查漏洞 →",
          primary: true,
        });
      }
    } else if (wf.step === 5) {
      stageTitle = "第 5/5 步 · 独立 AI 审查代码漏洞";
      hintText =
        "独立审查员专门排查空指针、越界、漏释放与逻辑漏洞。有真漏洞可勾选带回修复，没问题即可收工：";
      if (wf.viewingRole !== "main") {
        actions.push({
          act: "switchMain",
          label: "⇄ 看主对话",
          primary: false,
        });
      }
      if (!wf.codeReviewSessionId) {
        actions.push({
          act: "startCodeReview",
          label: "🛡 启动独立 AI 查代码漏洞 →",
          primary: true,
        });
      } else {
        const selCount = (wf.reviewItems || []).filter((it) =>
          wfCheckedIds.has(it.id)
        ).length;
        actions.push({
          act: "applyReviewItems",
          label:
            "↩ 勾选漏洞带回修复" + (selCount > 0 ? " (" + selCount + ")" : ""),
          primary: false,
        });
        actions.push({
          act: "finish",
          label: "🎉 全部搞定，结束 5 步流",
          primary: true,
        });
      }
    }

    let warnHtml = "";
    if (wf.step === 2 && wf.step2WarnImplFiles && wf.step2WarnImplFiles.length > 0) {
      warnHtml =
        '<div class="wf-warn-banner">⚠️ 检测到本步修改了实现文件：<code>' +
        escapeHtml(wf.step2WarnImplFiles.join(", ")) +
        "</code>（第 2 步建议只改头文件/接口）</div>";
    }

    let blocksHtml = "";
    if (wf.step === 4 && wf.blocks && wf.blocks.length > 0) {
      blocksHtml =
        '<div class="wf-blocks-row">' +
        wf.blocks
          .map((b, i) => {
            const mark =
              b.status === "done" ? "✓ " : b.status === "active" ? "● " : (i + 1) + ". ";
            return (
              '<span class="wf-block-pill ' +
              escapeHtml(b.status) +
              '" title="' +
              escapeHtml(b.summary || b.title) +
              '">' +
              mark +
              escapeHtml(b.title) +
              "</span>"
            );
          })
          .join("") +
        "</div>";
    }

    let checklistHtml = "";
    const revItems = wf.reviewItems || [];
    if ((wf.step === 3 || wf.step === 5) && revItems.length > 0 && !state.isRunning) {
      const allSelected = revItems.every((it) => wfCheckedIds.has(it.id));
      checklistHtml =
        '<div class="wf-checklist">' +
        '<div class="wf-checklist-head">' +
        "<span>挑刺问题清单（勾选你认可的项，可配下方输入框补充说明）</span>" +
        '<button type="button" class="wf-check-toggle-all" id="wfToggleAllBtn">' +
        (allSelected ? "清空选择" : "全选") +
        "</button>" +
        "</div>" +
        '<div class="wf-checklist-body">' +
        revItems
          .map((it) => {
            const checked = wfCheckedIds.has(it.id) ? " checked" : "";
            return (
              '<label class="wf-check-row">' +
              '<input type="checkbox" data-wf-chk="' +
              escapeHtml(it.id) +
              '"' +
              checked +
              " />" +
              "<span>" +
              escapeHtml(it.text) +
              "</span>" +
              "</label>"
            );
          })
          .join("") +
        "</div>" +
        "</div>";
    }

    const btnsHtml = actions
      .map(
        (a) =>
          '<button type="button" class="wf-action-btn ' +
          (a.primary ? "primary" : "secondary") +
          '" data-wf-act="' +
          escapeHtml(a.act) +
          '"' +
          (state.isRunning && a.act !== "openSpec" && a.act !== "switchMain"
            ? " disabled"
            : "") +
          ">" +
          escapeHtml(a.label) +
          "</button>"
      )
      .join("");

    workflowBar.innerHTML =
      '<div class="wf-head">' +
      '<div class="wf-head-left">' +
      '<span class="wf-title">' +
      escapeHtml(stageTitle) +
      "</span>" +
      lockTag +
      "</div>" +
      '<div class="wf-head-right">' +
      '<div class="wf-steps-track">' +
      stepDotsHtml +
      "</div>" +
      '<button type="button" class="wf-close-btn" id="wfExitBtn" title="退出 5 步研发流（恢复普通聊天）">×</button>' +
      "</div>" +
      "</div>" +
      warnHtml +
      blocksHtml +
      '<div class="wf-hint">' +
      (state.isRunning ? "⏳ AI 正在处理当前步骤，请稍候…" : escapeHtml(hintText)) +
      "</div>" +
      checklistHtml +
      '<div class="wf-actions">' +
      btnsHtml +
      "</div>";

    const exitBtn = document.getElementById("wfExitBtn");
    if (exitBtn) {
      exitBtn.addEventListener("click", () => {
        vscode.postMessage({ type: "workflowAction", action: "exit" });
      });
    }

    workflowBar.querySelectorAll("[data-wf-jump]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const targetStep = Number(btn.getAttribute("data-wf-jump"));
        vscode.postMessage({
          type: "workflowAction",
          action: "jumpStep",
          step: targetStep,
        });
      });
    });

    const toggleAllBtn = document.getElementById("wfToggleAllBtn");
    if (toggleAllBtn) {
      toggleAllBtn.addEventListener("click", () => {
        const allSelected = revItems.every((it) => wfCheckedIds.has(it.id));
        if (allSelected) {
          revItems.forEach((it) => wfCheckedIds.delete(it.id));
        } else {
          revItems.forEach((it) => wfCheckedIds.add(it.id));
        }
        lastWorkflowSig = "";
        renderWorkflowBar(state);
      });
    }

    workflowBar.querySelectorAll("[data-wf-chk]").forEach((chk) => {
      chk.addEventListener("change", () => {
        const id = chk.getAttribute("data-wf-chk");
        if (!id) return;
        if (chk.checked) {
          wfCheckedIds.add(id);
        } else {
          wfCheckedIds.delete(id);
        }
        lastWorkflowSig = "";
        renderWorkflowBar(state);
      });
    });

    workflowBar.querySelectorAll("[data-wf-act]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const act = btn.getAttribute("data-wf-act");
        if (!act) return;
        if (act === "applyReviewItems") {
          const picked = revItems
            .filter((it) => wfCheckedIds.has(it.id))
            .map((it) => it.text);
          const note = (promptInput.value || "").trim();
          if (picked.length > 0 || note) {
            promptInput.value = "";
            autoResize();
            updateSendVisual();
          }
          vscode.postMessage({
            type: "workflowAction",
            action: "applyReviewItems",
            items: picked,
            note,
          });
          return;
        }
        if (act === "confirmBlockIo") {
          const note = (promptInput.value || "").trim();
          if (note) {
            promptInput.value = "";
            autoResize();
            updateSendVisual();
          }
          vscode.postMessage({
            type: "workflowAction",
            action: "confirmBlockIo",
            note,
          });
          return;
        }
        vscode.postMessage({ type: "workflowAction", action: act });
      });
    });
  }

  function renderPopovers(state) {
    renderQuotaPopover(state);
    renderServerPopover(state);
    renderSettingsPopover(state);
    // 1. 历史会话与跨会话全文搜索
    renderHistoryBody(state);

    // 2. 权限弹出菜单
    permPopover.innerHTML = PERM_OPTIONS.map((opt) => {
      const selected = opt.value === state.permissionMode;
      return (
        '<div class="menu-option ' + (selected ? "selected" : "") + '" data-perm="' + opt.value + '">' +
        '<div class="menu-opt-text">' +
        '<span class="menu-opt-title">' + escapeHtml(opt.title) + "</span>" +
        '<span class="menu-opt-desc">' + escapeHtml(opt.desc) + "</span>" +
        "</div>" +
        '<span class="menu-check">' + (selected ? "✓" : "") + "</span>" +
        "</div>"
      );
    }).join("");

    permPopover.querySelectorAll("[data-perm]").forEach((el) => {
      el.addEventListener("click", () => {
        vscode.postMessage({ type: "setPermissionMode", mode: el.dataset.perm });
        closePopovers();
      });
    });

    // 3. 模型 + 思考强度弹出菜单（仿 Codex 滑块卡片 + 点击模型名切列表）
    const activeModelList =
      Array.isArray(state.modelOptions) && state.modelOptions.length > 0
        ? state.modelOptions
        : MODEL_OPTIONS;
    const currentModel = state.model || "";
    const currentEffort = state.effort || "";
    const hasPresetModel = activeModelList.some((o) => o.value === currentModel);
    const displayModelOptions = hasPresetModel
      ? activeModelList
      : [
          ...activeModelList,
          {
            value: currentModel,
            short: currentModel,
            title: currentModel,
            desc: "自定义模型（来自设置）",
          },
        ];

    const activeModelObj =
      displayModelOptions.find((o) => o.value === currentModel) || displayModelOptions[0];
    const supportedEfforts = Array.isArray(activeModelObj && activeModelObj.supportedEfforts)
      ? activeModelObj.supportedEfforts
      : null;

    if (modelPopoverMode === "list") {
      modelPopover.classList.remove("codex-slider-mode");
      const modelsHtml = displayModelOptions
        .map((opt) => {
          const selected = opt.value === currentModel;
          return (
            '<div class="menu-option ' + (selected ? "selected" : "") + '" data-model="' + escapeHtml(opt.value) + '">' +
            '<div class="menu-opt-text">' +
            '<span class="menu-opt-title">' + escapeHtml(opt.title) + "</span>" +
            '<span class="menu-opt-desc">' + escapeHtml(opt.desc) + "</span>" +
            "</div>" +
            '<span class="menu-check">' + (selected ? "✓" : "") + "</span>" +
            "</div>"
          );
        })
        .join("");

      modelPopover.innerHTML =
        '<div class="model-list-head">' +
        '<button type="button" class="model-list-back" id="modelListBackBtn">‹ 返回</button>' +
        '<span class="model-list-title">选择模型</span>' +
        "</div>" +
        '<div class="popover-divider"></div>' +
        modelsHtml;

      const backBtn = document.getElementById("modelListBackBtn");
      if (backBtn) {
        backBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          modelPopoverMode = "slider";
          renderPopovers(currentState || state);
        });
      }
      modelPopover.querySelectorAll("[data-model]").forEach((el) => {
        el.addEventListener("click", (ev) => {
          ev.stopPropagation();
          modelPopoverMode = "slider";
          vscode.postMessage({ type: "setModel", model: el.dataset.model });
        });
      });
    } else {
      modelPopover.classList.add("codex-slider-mode");
      const isFixedTier = Boolean(supportedEfforts && supportedEfforts.length === 0);
      const visibleEfforts = isFixedTier
        ? []
        : EFFORT_OPTIONS.filter(
            (opt) => !opt.value || !supportedEfforts || supportedEfforts.includes(opt.value)
          );
      const effectiveEffort = resolveEffectiveEffort(activeModelObj, currentEffort);
      const activeIdx = Math.max(
        0,
        visibleEfforts.findIndex((e) => e.value === effectiveEffort)
      );
      const activeEffortObj = visibleEfforts[activeIdx] || { label: "默认", desc: "默认" };
      const titleLabel = isFixedTier ? "固定档位" : activeEffortObj.label;

      let trackHtml = "";
      if (isFixedTier) {
        trackHtml = '<div class="codex-effort-fixed-note">当前模型为自动编排固定档位</div>';
      } else {
        const stopsHtml = visibleEfforts
          .map((opt, idx) => {
            const isSel = idx === activeIdx;
            return (
              '<button type="button" class="codex-effort-stop ' + (isSel ? "active" : "") + '" data-effort="' + escapeHtml(opt.value) + '" title="' + escapeHtml(opt.label + " · " + opt.desc) + '">' +
              '<span class="codex-effort-dot"></span>' +
              "</button>"
            );
          })
          .join("");
        trackHtml = '<div class="codex-effort-track">' + stopsHtml + "</div>";
      }

      modelPopover.innerHTML =
        '<div class="codex-effort-card">' +
        '<div class="codex-effort-title">' + escapeHtml(titleLabel) + "</div>" +
        '<button type="button" class="codex-model-switch" id="codexModelSwitchBtn" title="点击切换模型">' +
        "<span>" + escapeHtml(activeModelObj.short || "Default") + "</span>" +
        '<span class="codex-model-chevron">›</span>' +
        "</button>" +
        trackHtml +
        "</div>";

      const switchBtn = document.getElementById("codexModelSwitchBtn");
      if (switchBtn) {
        switchBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          modelPopoverMode = "list";
          renderPopovers(currentState || state);
        });
      }
      modelPopover.querySelectorAll("[data-effort]").forEach((btn) => {
        btn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          vscode.postMessage({ type: "setEffort", effort: btn.dataset.effort });
        });
      });
    }

    // 4. 底部小工具弹出菜单（汇聚 5 步研发流、压缩记忆开新对话、附加本地文件）
    if (toolsPopover) {
      const wf = state.workflow;
      const wfActive = Boolean(wf && wf.active);
      const msgs = (state.activeSession && state.activeSession.messages) || [];
      const totalCount =
        typeof state.totalMessageCount === "number" ? state.totalMessageCount : msgs.length;
      const canHandoff = totalCount >= 4 && !state.isRunning && !state.isHandingOff;
      const handoffDesc = state.isHandingOff
        ? "正在生成记忆摘要..."
        : state.isRunning
          ? "等待当前回复完成后可用"
          : totalCount < 4
            ? "对话满 4 条消息后可压缩省额度"
            : "由当前 AI 总结进度并无缝开启新对话";

      toolsPopover.innerHTML =
        '<div class="menu-option ' + (wfActive ? "selected" : "") + '" data-tool-action="workflow">' +
        '<div class="menu-opt-text">' +
        '<span class="menu-opt-title">⚡ 5 步研发流' + (wfActive ? "（进行中 " + wf.step + "/5）" : "") + "</span>" +
        '<span class="menu-opt-desc">' +
        (wfActive ? "点击收起/关闭当前 5 步流面板" : "方案 ➔ 接口 ➔ 审接口 ➔ 分块写代码 ➔ 查漏洞") +
        "</span>" +
        "</div>" +
        '<span class="menu-check">' + (wfActive ? "✓" : "") + "</span>" +
        "</div>" +
        '<div class="menu-option ' + (canHandoff ? "" : "disabled") + '" data-tool-action="handoff">' +
        '<div class="menu-opt-text">' +
        '<span class="menu-opt-title">压缩记忆开启新对话</span>' +
        '<span class="menu-opt-desc">' + escapeHtml(handoffDesc) + "</span>" +
        "</div>" +
        "</div>" +
        '<div class="popover-divider"></div>' +
        '<div class="menu-option" data-tool-action="pickFile">' +
        '<div class="menu-opt-text">' +
        '<span class="menu-opt-title">选择本地图片 / 文件</span>' +
        '<span class="menu-opt-desc">也可直接 Ctrl+V 粘贴截图或拖拽进输入框</span>' +
        "</div>" +
        "</div>";

      toolsPopover.querySelectorAll("[data-tool-action]").forEach((el) => {
        el.addEventListener("click", () => {
          if (el.classList.contains("disabled")) return;
          const act = el.dataset.toolAction;
          closePopovers();
          if (act === "workflow") {
            flushDraftNow();
            vscode.postMessage({ type: "workflowAction", action: "toggle" });
          } else if (act === "handoff") {
            if (!currentState || currentState.isRunning || currentState.isHandingOff) return;
            flushDraftNow();
            vscode.postMessage({ type: "handoffSession" });
          } else if (act === "pickFile") {
            vscode.postMessage({ type: "pickFilesOrImages" });
          }
        });
      });
    }
  }

  function startTabInlineRename(sessionId, currentTitle) {
    if (!tabStrip || !sessionId) return;
    const tabEl = Array.from(tabStrip.querySelectorAll("[data-tab-sid]")).find(
      (el) => el.dataset.tabSid === sessionId
    );
    if (!tabEl) {
      openRenamePopover(sessionId, currentTitle);
      return;
    }
    const titleEl = tabEl.querySelector(".chat-tab-title");
    if (!titleEl) return;

    editingTabId = sessionId;
    tabEl.classList.add("editing");
    const input = document.createElement("input");
    input.type = "text";
    input.className = "chat-tab-rename-input";
    input.maxLength = 60;
    input.value = currentTitle || "";
    titleEl.replaceWith(input);

    let finished = false;
    const finish = (commit) => {
      if (finished) return;
      finished = true;
      const next = input.value.trim();
      editingTabId = null;
      if (commit && next && next !== (currentTitle || "").trim()) {
        vscode.postMessage({ type: "renameSession", sessionId, title: next });
      } else if (currentState) {
        renderTabStrip(currentState);
      }
    };

    input.addEventListener("click", (ev) => ev.stopPropagation());
    input.addEventListener("dblclick", (ev) => ev.stopPropagation());
    input.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      if (ev.key === "Enter") {
        ev.preventDefault();
        finish(true);
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        finish(false);
      }
    });
    input.addEventListener("blur", () => finish(true));
    input.focus();
    input.select();
  }

  function renderTabStrip(state) {
    if (!tabStrip) return;
    if (editingTabId) return;
    const tabs = state.openTabs || [];
    if (tabs.length < 2) {
      tabStrip.style.display = "none";
      return;
    }
    const activeId = (state.activeSession && state.activeSession.id) || "";
    tabStrip.style.display = "flex";
    tabStrip.innerHTML =
      tabs
        .map((t) => {
          const isAct = t.id === activeId;
          const isPinned = Boolean(t.pinned);
          const pinHtml = isPinned
            ? '<span class="chat-tab-pin" title="已置顶">' + ICON_PIN_FILLED + "</span>"
            : "";
          const dotHtml = t.isRunning ? '<span class="tab-run-dot" title="后台回复中"></span>' : "";
          const tip = (isPinned ? "📌 " : "") + t.title + "（右键可重命名或置顶，双击改名）";
          return (
            '<div class="chat-tab ' + (isAct ? "active" : "") + (isPinned ? " pinned" : "") + '" data-tab-sid="' + escapeHtml(t.id) + '" title="' + escapeHtml(tip) + '">' +
            pinHtml +
            dotHtml +
            '<span class="chat-tab-title">' + escapeHtml(t.title) + "</span>" +
            '<button type="button" class="chat-tab-close" data-close-tab="' + escapeHtml(t.id) + '" title="关闭此标签（仅收起，不删历史记录）">×</button>' +
            "</div>"
          );
        })
        .join("") +
      '<button type="button" class="chat-tab-add" id="tabAddBtn" title="新开一个对话标签">+</button>';

    tabStrip.querySelectorAll("[data-tab-sid]").forEach((el) => {
      el.addEventListener("click", (e) => {
        if (e.target && e.target.closest("[data-close-tab], .chat-tab-rename-input")) return;
        const sid = el.dataset.tabSid;
        if (sid && sid !== activeId) {
          flushDraftNow();
          vscode.postMessage({ type: "selectSession", sessionId: sid });
        }
      });
      el.addEventListener("dblclick", (e) => {
        if (e.target && e.target.closest("[data-close-tab], .chat-tab-rename-input")) return;
        const sid = el.dataset.tabSid;
        const tabInfo = tabs.find((item) => item.id === sid);
        if (sid && tabInfo) {
          startTabInlineRename(sid, tabInfo.title || "");
        }
      });
      el.addEventListener("contextmenu", (e) => {
        const sid = el.dataset.tabSid;
        const tabInfo = tabs.find((item) => item.id === sid);
        if (sid && tabInfo) {
          openTabContextMenu(e, {
            id: sid,
            title: tabInfo.title || "新对话",
            pinned: Boolean(tabInfo.pinned),
            fromTab: true,
          });
        }
      });
    });
    tabStrip.querySelectorAll("[data-close-tab]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const sid = btn.dataset.closeTab;
        if (sid) {
          flushDraftNow();
          vscode.postMessage({ type: "closeTab", sessionId: sid });
        }
      });
    });
    const addBtn = document.getElementById("tabAddBtn");
    if (addBtn) {
      addBtn.addEventListener("click", () => {
        flushDraftNow();
        vscode.postMessage({ type: "newSession" });
      });
    }
  }

  /** 更新底部输入框右下角的当前对话上下文微型圆环进度（仿 Codex 插件） */
  function updateContextRing(state) {
    if (!contextRingBtn || !contextRingFill) return;
    const info = (state && state.sessionCacheInfo) || {};
    const tokens = Number(info.contextTokens) || 0;
    const win = Number(info.contextWindow) || 200000;
    const pct = tokens > 0 ? Math.min(100, Math.round((tokens / win) * 1000) / 10) : 0;
    const circumference = 2 * Math.PI * 6.5;
    const visiblePct = tokens > 0 ? Math.max(pct, 3) : 0;
    const offset = circumference * (1 - visiblePct / 100);
    contextRingFill.setAttribute("stroke-dasharray", circumference.toFixed(2));
    contextRingFill.setAttribute("stroke-dashoffset", offset.toFixed(2));
    contextRingBtn.classList.toggle("warn", pct >= 65 && pct < 85);
    contextRingBtn.classList.toggle("danger", pct >= 85);
    contextRingBtn.title =
      tokens > 0
        ? "当前对话上下文：" + formatTokens(tokens) + " / " + formatTokens(win) + " (" + pct + "%)"
        : "当前对话上下文：0%（新对话）";

    if (contextPopover) {
      const remainPct = Math.max(0, Math.round((100 - pct) * 10) / 10);
      const msgCount = Number(info.messageCount) || 0;
      const barCls = pct >= 85 ? "danger" : pct >= 65 ? "warn" : "";
      const valText =
        tokens > 0
          ? formatTokens(tokens) + " / " + formatTokens(win) + " (" + pct + "%)"
          : "0 / " + formatTokens(win) + " (0%)";
      const subText =
        tokens > 0
          ? "当前对话已累计 " + msgCount + " 条消息 · 剩余空间 " + remainPct + "%"
          : "新对话，发送消息后自动统计当前会话上下文";
      contextPopover.innerHTML =
        '<div class="context-pop-head">' +
        '<span class="context-pop-title">当前对话上下文</span>' +
        '<span class="context-pop-pct">' + pct + "%</span>" +
        "</div>" +
        '<div class="context-pop-val">' + escapeHtml(valText) + "</div>" +
        '<div class="quota-bar-track"><div class="quota-bar-fill ' + barCls + '" style="width:' + Math.min(100, pct) + '%"></div></div>' +
        '<div class="context-pop-sub">' + escapeHtml(subText) + "</div>";
    }
  }

  function render(state) {
    applyChatTheme(state.chatTheme || "claude");
    renderTabStrip(state);

    // 首次加载或切换会话时，还原该会话持久化保存的草稿文本（防重载窗口丢失）
    const activeSid = state.activeSession && state.activeSession.id;
    if (activeSid && activeSid !== lastLoadedSessionId) {
      lastLoadedSessionId = activeSid;
      promptInput.value = (state.activeSession && state.activeSession.draftText) || "";
      autoResize();
      hideSelectionActionBar();
      closeInlineCommentPopover();
      renderReviewQueue();
    }

    // 顶栏品牌图标、会话名 & 置顶图钉 & 状态
    const activeBrand = resolveBrand(state);
    if (headerBrandMark) {
      headerBrandMark.className = "brand-mark " + activeBrand.kind;
      headerBrandMark.innerHTML = activeBrand.iconSm;
    }
    const activePinned = Boolean(state.activeSession && state.activeSession.pinned);
    if (sessionPinBadge) {
      sessionPinBadge.style.display = activePinned ? "inline-flex" : "none";
      sessionPinBadge.innerHTML = activePinned ? ICON_PIN_FILLED : "";
    }
    sessionTitleText.textContent = (state.activeSession && state.activeSession.title) || "新对话";

    // 未登录时展示侧边栏居中登录卡片，隐藏聊天流与底部输入框
    const loginStage = document.getElementById("sidebarLoginStage");
    const composerOuter = document.querySelector(".composer-outer");
    const isLoggedIn = Boolean(state.isLoggedIn);
    if (loginStage && composerOuter && messagesEl) {
      loginStage.style.display = isLoggedIn ? "none" : "flex";
      messagesEl.style.display = isLoggedIn ? "" : "none";
      composerOuter.style.display = isLoggedIn ? "" : "none";
      if (tabStrip && !isLoggedIn) {
        tabStrip.style.display = "none";
      }
    }

    const st = state.bridge.status;
    const accName = (state.accountInfo && state.accountInfo.account) || "";
    statusDot.className = "dot " + (isLoggedIn ? st : "disconnected");
    if (!isLoggedIn) {
      statusText.textContent = "未登录";
    } else if (st === "connected") {
      statusText.textContent = accName || "已连接";
    } else if (st === "connecting") {
      statusText.textContent = "连接中...";
    } else if (st === "error") {
      statusText.textContent = "连接异常";
    } else {
      statusText.textContent = "已断开";
    }
    statusBtn.title =
      (accName ? accName + " · " : "") + (state.bridge.detail || "") + "（点击管理连接或偏好设置）";

    // 底部权限/模型胶囊（始终保持用户自选权限，不强行覆盖，确保全工程搜索畅通且命中缓存）
    const activePerm = PERM_OPTIONS.find((p) => p.value === state.permissionMode) || PERM_OPTIONS[0];
    permBtn.className = "pill-btn " + activePerm.cls;
    permBtnLabel.textContent = activePerm.short;
    permBtn.title = "切换权限模式";

    const activeModelList =
      Array.isArray(state.modelOptions) && state.modelOptions.length > 0
        ? state.modelOptions
        : MODEL_OPTIONS;
    const activeModel =
      activeModelList.find((m) => m.value === (state.model || "")) ||
      (state.model ? { short: state.model } : activeModelList[0]);
    const effectiveEffort = resolveEffectiveEffort(activeModel, state.effort || "");
    const effortObj = effectiveEffort
      ? EFFORT_OPTIONS.find((e) => e.value === effectiveEffort)
      : null;
    const effortSuffix = effortObj ? " " + effortObj.label : "";
    modelBtnLabel.textContent = activeModel.short + effortSuffix;

    if (promptInput) {
      if (state.workflow && state.workflow.active) {
        const wf = state.workflow;
        if (wf.step === 1) {
          promptInput.placeholder = "第1步(方案讨论)：输入需求细节或回答 AI 追问；满意后点上方「定稿保存 spec.md」...";
        } else if (wf.step === 2) {
          promptInput.placeholder = "第2步(仅改头文件)：打字调整接口或结构体；满意后点上方「提交给独立 AI 挑刺」...";
        } else if (wf.step === 3) {
          promptInput.placeholder = "第3步(独立审接口)：勾选上方意见后可在此写补充修改要求，或直接追问审查员...";
        } else if (wf.step === 4 && wf.step4Phase === "confirm_io") {
          promptInput.placeholder = "第4步(待确认)：想改本块输入/输出直接打字；没问题直接点上方「确认填充代码」...";
        } else if (wf.step === 4 && wf.step4Phase === "compile") {
          promptInput.placeholder = "第4步(编译)：可粘贴编译报错让 AI 修，编过了点上方「去独立查漏洞」...";
        } else if (wf.step === 5) {
          promptInput.placeholder = "第5步(独立查漏洞)：可勾选真漏洞并补充修复说明，没问题点「结束 5 步流」...";
        } else {
          promptInput.placeholder = "补充当前步骤要求... (Enter 发送，Shift+Enter 换行)";
        }
      } else {
        promptInput.placeholder =
          "Ask " + activeBrand.name + " anything... (Enter 发送，输入 /flow 开启 5 步研发流)";
      }
    }

    updateSendVisual();
    updateContextRing(state);
    renderPopovers(state);
    renderCacheAlert(state);
    renderWorkflowBar(state);

    // 输入框顶部：当前项目与 Git 分支徽标 + 附件芯片 + 当前活动文件一键引用
    let ctxHtml = "";
    const gb = state.gitBadge;
    if (gb && gb.workspaceName) {
      const branchPart = gb.isGitRepo && gb.branch
        ? '<span class="repo-branch-icon">' + ICON_BRANCH + "</span>" +
          '<span class="repo-pill-text">' + escapeHtml(gb.workspaceName) + " · " + escapeHtml(gb.branch) + "</span>"
        : '<span class="repo-pill-text">' + escapeHtml(gb.workspaceName) + "</span>";
      const dirtyPart = gb.isGitRepo && gb.changedCount > 0
        ? '<span class="repo-dirty-count">' + gb.changedCount + " 改动</span>"
        : "";
      const tip =
        gb.workspacePath +
        (gb.isGitRepo && gb.branch ? " (" + gb.branch + ")" : "") +
        " — 点击刷新 Git 状态";
      ctxHtml +=
        '<button class="repo-pill" id="repoPillBtn" title="' + escapeHtml(tip) + '">' +
        branchPart +
        dirtyPart +
        "</button>";
    }

    const atts = state.attachments || [];
    atts.forEach((att) => {
      if (att.type === "image") {
        const thumb = att.previewUri
          ? '<img class="img-chip-thumb" src="' + escapeHtml(att.previewUri) + '" alt="' + escapeHtml(att.label) + '" />'
          : '<span class="img-chip-icon">🖼</span>';
        ctxHtml +=
          '<span class="file-chip image-chip">' +
          '<span class="file-chip-label img-chip-main" data-open-file="' + escapeHtml(att.filePath) + '" title="点击查看原图：' + escapeHtml(att.label) + '">' +
          thumb +
          '<span class="img-chip-name">' + escapeHtml(att.label) + "</span>" +
          "</span>" +
          '<button class="file-chip-x" data-rm-att="' + escapeHtml(att.id) + '" title="移除">×</button>' +
          "</span>";
        return;
      }
      ctxHtml +=
        '<span class="file-chip">' +
        '<span class="file-chip-label" data-open-file="' + escapeHtml(att.filePath) + '" data-open-line="' + (att.startLine || "") + '" title="' + escapeHtml(att.filePath) + '">' + escapeHtml(att.label) + "</span>" +
        '<button class="file-chip-x" data-rm-att="' + escapeHtml(att.id) + '" title="移除">×</button>' +
        "</span>";
    });

    const ed = state.activeEditor;
    if (ed && ed.fileName) {
      const alreadyAttached = atts.some((a) => a.filePath === ed.filePath && !ed.hasSelection);
      if (!alreadyAttached) {
        const ghostLabel = ed.hasSelection
          ? "+ 引用选区 " + ed.fileName + ":" + ed.selectionRange
          : "+ " + ed.fileName;
        ctxHtml +=
          '<button class="context-ghost-btn" id="quickAddEditorBtn" title="点击快速附加到本次对话"><span>' +
          escapeHtml(ghostLabel) +
          "</span></button>";
      }
    }

    composerContext.innerHTML = ctxHtml;
    composerContext.style.display = ctxHtml ? "flex" : "none";

    const repoPillBtn = document.getElementById("repoPillBtn");
    if (repoPillBtn) {
      repoPillBtn.addEventListener("click", () => {
        vscode.postMessage({ type: "refreshGit" });
      });
    }
    const quickAddBtn = document.getElementById("quickAddEditorBtn");
    if (quickAddBtn) {
      quickAddBtn.addEventListener("click", () => {
        vscode.postMessage({ type: ed && ed.hasSelection ? "addSelection" : "addCurrentFile" });
      });
    }
    composerContext.querySelectorAll("[data-rm-att]").forEach((btn) => {
      btn.addEventListener("click", () => {
        vscode.postMessage({ type: "removeAttachment", id: btn.dataset.rmAtt });
      });
    });
    composerContext.querySelectorAll("[data-open-file]").forEach((el) => {
      el.addEventListener("click", () => {
        vscode.postMessage({
          type: "openFile",
          filePath: el.dataset.openFile,
          startLine: el.dataset.openLine ? Number(el.dataset.openLine) : undefined,
        });
      });
    });

    // 消息区：单条缓存 + 流式局部更新 + 微信式上滑自动加载定位锚定
    const shouldStickBottom =
      messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 120;

    const brand = resolveBrand(state);
    const handoff = state.activeSession && state.activeSession.handoff;
    const renderHandoffCard = (expanded) => {
      if (!handoff) return "";
      return (
        '<details class="handoff-card"' + (expanded ? " open" : "") + ">" +
        '<summary class="handoff-card-head">' +
        '<span class="handoff-card-title">' + brand.iconSm + " 已压缩记忆，接续「" + escapeHtml(handoff.sourceSessionTitle) + "」</span>" +
        '<span class="handoff-card-right">' +
        '<span class="handoff-mode-tag">记忆摘要</span>' +
        '<button type="button" class="handoff-source-btn" data-jump-session="' + escapeHtml(handoff.sourceSessionId) + '" title="切回上一轮完整原对话">查看原对话 →</button>' +
        "</span>" +
        "</summary>" +
        '<div class="handoff-card-body md">' + renderMarkdown(handoff.summary) + "</div>" +
        '<div class="handoff-card-foot">直接发消息即可，第一句会自动带上这份记忆摘要；原对话已保存，点顶部 🔍 随时可搜。</div>' +
        "</details>"
      );
    };

    const msgs = (state.activeSession && state.activeSession.messages) || [];
    const curSid = (state.activeSession && state.activeSession.id) || "";
    const startIdx = typeof state.loadedStartIndex === "number" ? state.loadedStartIndex : 0;
    const hasMoreOlder = Boolean(state.hasMoreOlder);
    const isSessionSwitchOrInit = curSid !== lastRenderedSessionId;

    if (isSessionSwitchOrInit) {
      isLoadingOlder = false;
      scrollAnchor = null;
      lastRenderedListKey = "";
      suppressAutoLoadUntil = Date.now() + 500;
    }

    if (msgs.length === 0) {
      lastRenderedSessionId = curSid;
      lastRenderedStartIndex = 0;
      lastRenderedCount = 0;
      lastRenderedListKey = "";
      isLoadingOlder = false;
      scrollAnchor = null;

      if (handoff) {
        messagesEl.innerHTML =
          '<div class="handoff-empty-wrap">' +
          renderHandoffCard(true) +
          "</div>";
        bindMessageInteractions(messagesEl);
        return;
      }

      const wsName = state.workspacePath ? state.workspacePath.split("/").pop() : "未打开工作区";
      let wsInner = "<span>" + escapeHtml(wsName) + "</span>";
      if (gb && gb.isGitRepo && gb.branch) {
        wsInner +=
          '<span class="ws-branch-sep">·</span>' +
          '<span class="repo-branch-icon">' + ICON_BRANCH + "</span>" +
          "<span>" + escapeHtml(gb.branch) + "</span>";
        if (gb.changedCount > 0) {
          wsInner += '<span class="repo-dirty-count">(' + gb.changedCount + " 个改动)</span>";
        }
      }
      messagesEl.innerHTML =
        '<div class="welcome">' +
        '<div class="welcome-logo ' + brand.kind + '">' + brand.icon + "</div>" +
        "<h2>DuDu</h2>" +
        '<div class="welcome-sub">代码留在本地，AI 推理通过加密专线运行于远程服务器</div>' +
        '<div class="ws-badge"><span class="dot ' + escapeHtml(st) + '"></span>' + wsInner + "</div>" +
        '<div class="prompts-list">' +
        '<button class="prompt-card" data-quick="先帮我概览当前工作区的目录结构和核心模块职责。"><span class="prompt-card-icon ' + brand.kind + '">' + brand.iconSm + "</span><span>概览当前项目结构与核心模块</span></button>" +
        '<button class="prompt-card" data-quick="帮我梳理当前打开文件的核心流程与潜在风险点。"><span class="prompt-card-icon ' + brand.kind + '">' + brand.iconSm + "</span><span>梳理当前打开文件的核心逻辑</span></button>" +
        '<button class="prompt-card" data-quick="帮我评审下当前 git 的所有未提交改动，重点指出潜在 bug 和风险。"><span class="prompt-card-icon ' + brand.kind + '">' + brand.iconSm + "</span><span>评审当前 Git 改动并做 Code Review</span></button>" +
        "</div></div>";

      messagesEl.querySelectorAll("[data-quick]").forEach((btn) => {
        btn.addEventListener("click", () => {
          promptInput.value = btn.dataset.quick || "";
          triggerSend();
        });
      });
      return;
    }

    const streamingId = state.isRunning
      ? state.streamingMessageId || msgs[msgs.length - 1].id
      : null;

    // 1. 流式输出快速路径：同一会话、同一消息列表，仅局部更新正在生成的那 1 条 DOM，彻底避免重画历史
    const sameWindow =
      curSid === lastRenderedSessionId &&
      startIdx === lastRenderedStartIndex &&
      msgs.length === lastRenderedCount;

    if (sameWindow && streamingId && !pendingJumpMessageId) {
      const streamingMsg = msgs.find((m) => m.id === streamingId);
      const existingNode = messagesEl.querySelector(
        '[data-msg-id="' + streamingId.replace(/"/g, "") + '"]'
      );
      if (streamingMsg && existingNode) {
        const tmp = document.createElement("div");
        tmp.innerHTML = renderMessage(streamingMsg, true, state.workspacePath, true);
        const freshNode = tmp.firstElementChild;
        if (freshNode) {
          existingNode.replaceWith(freshNode);
          bindMessageInteractions(freshNode);
          if (shouldStickBottom) {
            messagesEl.scrollTop = messagesEl.scrollHeight;
          }
          return;
        }
      }
    }

    // 2. 构建列表指纹：后台心跳/Git 刷新导致内容完全无变化时直接跳过整棵 DOM 重建
    const lastMsg = msgs[msgs.length - 1];
    const listKey = [
      curSid,
      startIdx,
      msgs.length,
      state.isRunning ? "1" : "0",
      streamingId || "",
      handoff ? handoff.createdAt : "",
      lastMsg.id,
      (lastMsg.text || "").length,
      (lastMsg.thinking || "").length,
      (lastMsg.tools || []).length,
      lastMsg.meta ? JSON.stringify(lastMsg.meta) : "",
    ].join("|");

    if (listKey === lastRenderedListKey && !pendingJumpMessageId) {
      return;
    }

    const prependedOlder =
      curSid === lastRenderedSessionId && startIdx < lastRenderedStartIndex;
    const prevHeightBeforeRender = scrollAnchor
      ? scrollAnchor.prevHeight
      : messagesEl.scrollHeight;
    const prevTopBeforeRender = scrollAnchor
      ? scrollAnchor.prevTop
      : messagesEl.scrollTop;

    const olderSentinelHtml = hasMoreOlder
      ? '<div class="older-sentinel">向上滑动自动加载更早记录</div>'
      : "";

    messagesEl.innerHTML =
      olderSentinelHtml +
      renderHandoffCard(false) +
      msgs
        .map((m) => {
          const isStreamingThis = Boolean(streamingId && m.id === streamingId);
          return renderMessageCached(m, isStreamingThis, state.workspacePath, state.isRunning);
        })
        .join("");

    bindMessageInteractions(messagesEl);

    lastRenderedSessionId = curSid;
    lastRenderedStartIndex = startIdx;
    lastRenderedCount = msgs.length;
    lastRenderedListKey = listKey;
    isLoadingOlder = false;
    scrollAnchor = null;

    if (pendingJumpMessageId) {
      const targetId = pendingJumpMessageId;
      pendingJumpMessageId = null;
      suppressAutoLoadUntil = Date.now() + 500;
      if (!jumpToMessageById(targetId) && (isSessionSwitchOrInit || shouldStickBottom)) {
        messagesEl.scrollTop = messagesEl.scrollHeight;
      }
    } else if (prependedOlder) {
      // 上滑加载更早消息后，精确锚定原来的阅读位置，不跳屏
      const delta = messagesEl.scrollHeight - prevHeightBeforeRender;
      messagesEl.scrollTop = Math.max(0, prevTopBeforeRender + delta);
    } else if (isSessionSwitchOrInit || shouldStickBottom) {
      // 首次打开或切换会话时，确保等浏览器布局完成后稳定停留在底部最新消息
      suppressAutoLoadUntil = Date.now() + 500;
      messagesEl.scrollTop = messagesEl.scrollHeight;
      requestAnimationFrame(() => {
        messagesEl.scrollTop = messagesEl.scrollHeight;
        requestAnimationFrame(() => {
          messagesEl.scrollTop = messagesEl.scrollHeight;
        });
      });
    }
  }

  function bindMessageInteractions(root) {
    root.querySelectorAll("details[data-fold-tools]").forEach((det) => {
      det.addEventListener("toggle", () => {
        const mid = det.dataset.foldTools;
        if (!mid) return;
        if (det.open) {
          expandedToolGroups.add(mid);
        } else {
          expandedToolGroups.delete(mid);
        }
      });
    });

    root.querySelectorAll("details[data-fold-thinking]").forEach((det) => {
      det.addEventListener("toggle", () => {
        const mid = det.dataset.foldThinking;
        if (!mid) return;
        if (det.open) {
          expandedThinkingBlocks.add(mid);
        } else {
          expandedThinkingBlocks.delete(mid);
        }
      });
    });

    root.querySelectorAll("[data-jump-session]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        flushDraftNow();
        vscode.postMessage({ type: "selectSession", sessionId: btn.dataset.jumpSession });
      });
    });

    root.querySelectorAll("[data-retry-msg]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (currentState && currentState.isRunning) return;
        const msgId = btn.dataset.retryMsg;
        if (msgId) {
          vscode.postMessage({ type: "retryMessage", messageId: msgId });
        }
      });
    });

    root.querySelectorAll("[data-refresh-conn]").forEach((btn) => {
      btn.addEventListener("click", () => {
        btn.disabled = true;
        btn.textContent = "正在刷新连接...";
        vscode.postMessage({ type: "connect", force: true });
      });
    });

    root.querySelectorAll("[data-copy]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const text = decodeURIComponent(btn.dataset.copy || "");
        vscode.postMessage({ type: "copyText", text });
        if (btn.classList.contains("msg-copy-btn")) {
          btn.classList.add("copied");
          btn.innerHTML = ICON_CHECK + "<span>已复制</span>";
          setTimeout(() => {
            btn.classList.remove("copied");
            btn.innerHTML = ICON_COPY + "<span>复制</span>";
          }, 1500);
        } else {
          btn.textContent = "Copied";
          setTimeout(() => {
            btn.textContent = "Copy";
          }, 1200);
        }
      });
    });

    root.querySelectorAll("[data-open-file]").forEach((el) => {
      el.addEventListener("click", (e) => {
        e.preventDefault();
        vscode.postMessage({
          type: "openFile",
          filePath: el.dataset.openFile,
          startLine: el.dataset.openLine ? Number(el.dataset.openLine) : undefined,
          endLine: el.dataset.openEndLine ? Number(el.dataset.openEndLine) : undefined,
        });
      });
    });

    root.querySelectorAll("[data-preview-html-file]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        const fp = btn.dataset.previewHtmlFile;
        if (fp) {
          vscode.postMessage({ type: "previewHtmlFile", filePath: fp });
        }
      });
    });

    root.querySelectorAll("[data-preview-html-code]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        const html = decodeURIComponent(btn.dataset.previewHtmlCode || "");
        if (html) {
          vscode.postMessage({ type: "previewHtmlSnippet", html });
        }
      });
    });
  }

  /** 提取单条助手消息中生成或引用的本地 .html 预览文件（按文件名去重，优先保留完整路径） */
  function collectMessageHtmlFiles(m) {
    const byBase = new Map();
    const addCandidate = (raw) => {
      if (!raw) return;
      const cleaned = String(raw).trim().replace(/^["'`(<]+|[>"'`)]+$/g, "");
      if (!cleaned || /^(https?:|mailto:|data:)/i.test(cleaned)) return;
      const noLine = cleaned.replace(/(?:#L\d+(?:-L?\d+)?|:\d+(?:-\d+)?)$/i, "");
      if (!/\.html?$/i.test(noLine)) return;
      const base = noLine.split("/").pop() || noLine;
      const prev = byBase.get(base);
      if (!prev || noLine.length > prev.length) {
        byBase.set(base, noLine);
      }
    };

    if (Array.isArray(m.tools)) {
      m.tools.forEach((t) => {
        if (t && t.filePath && /\.html?$/i.test(t.filePath)) {
          addCandidate(t.filePath);
        }
      });
    }

    const text = m.text || "";
    const codeSpanRe = /`([^`\r\n]+\.html?)`/gi;
    let match;
    while ((match = codeSpanRe.exec(text)) !== null) {
      addCandidate(match[1]);
    }

    return Array.from(byBase.entries()).map(([name, filePath]) => ({
      name,
      filePath,
    }));
  }

  function renderMessageCached(m, isStreamingThis, workspacePath, anyRunning) {
    if (isStreamingThis) {
      return renderMessage(m, true, workspacePath, anyRunning);
    }
    const isErr = Boolean(
      (m.meta && m.meta.isError) ||
      /^执行失败：|^启动远程 SSH 失败：/.test((m.text || "").trim())
    );
    const sig =
      (m.text || "").length +
      "|" +
      (m.thinking || "").length +
      "|" +
      (m.tools ? m.tools.length : 0) +
      "|" +
      (m.attachments ? m.attachments.length : 0) +
      "|" +
      (m.meta ? JSON.stringify(m.meta) : "") +
      "|" +
      (isErr && anyRunning ? "1" : "0");
    const cached = renderedMsgCache.get(m.id);
    if (cached && cached.sig === sig) {
      return cached.html;
    }
    const html = renderMessage(m, false, workspacePath, anyRunning);
    renderedMsgCache.set(m.id, { sig, html });
    if (renderedMsgCache.size > 400) {
      const oldestKey = renderedMsgCache.keys().next().value;
      if (oldestKey) renderedMsgCache.delete(oldestKey);
    }
    return html;
  }

  function renderMessage(m, isStreamingThis, workspacePath, anyRunning) {
    if (m.role === "user") {
      let attHtml = "";
      if (m.attachments && m.attachments.length > 0) {
        attHtml =
          '<div class="att-row">' +
          m.attachments
            .map((a) => {
              if (a.type === "image") {
                if (a.previewUri) {
                  return (
                    '<span class="msg-img-card" data-open-file="' +
                    escapeHtml(a.filePath) +
                    '" title="点击查看大图：' +
                    escapeHtml(a.label) +
                    '">' +
                    '<img class="msg-img-thumb" src="' +
                    escapeHtml(a.previewUri) +
                    '" alt="' +
                    escapeHtml(a.label) +
                    '" />' +
                    "</span>"
                  );
                }
                return (
                  '<span class="file-chip"><span class="file-chip-label" data-open-file="' +
                  escapeHtml(a.filePath) +
                  '">🖼 ' +
                  escapeHtml(a.label) +
                  "</span></span>"
                );
              }
              return (
                '<span class="file-chip"><span class="file-chip-label" data-open-file="' +
                escapeHtml(a.filePath) +
                '" data-open-line="' +
                (a.startLine || "") +
                '">' +
                escapeHtml(a.label) +
                "</span></span>"
              );
            })
            .join("") +
          "</div>";
      }
      const timeHtml = m.timestamp
        ? '<div class="msg-user-time">' + escapeHtml(formatShortTime(m.timestamp)) + "</div>"
        : "";
      return (
        '<div class="msg-user-card" data-msg-id="' + escapeHtml(m.id) + '">' +
        attHtml +
        '<div class="msg-user-text">' + renderUserMessageText(m.text) + "</div>" +
        timeHtml +
        "</div>"
      );
    }

    let html = '<div class="msg-assistant" data-msg-id="' + escapeHtml(m.id) + '">';

    if (m.thinking && m.thinking.trim()) {
      const isActivelyThinking =
        isStreamingThis &&
        (!m.tools || m.tools.length === 0) &&
        !(m.text && m.text.trim());
      const thinkOpen = expandedThinkingBlocks.has(m.id) ? " open" : "";
      const thinkIcon = isActivelyThinking
        ? '<span class="tool-spinner"></span>'
        : '<span style="color:var(--claude-orange)">✦</span>';
      const thinkLabel = isActivelyThinking ? "正在思考..." : "思考过程（点击展开）";
      html +=
        '<details class="thinking-block" data-fold-thinking="' + escapeHtml(m.id) + '"' + thinkOpen + "><summary>" +
        thinkIcon + "<span>" + thinkLabel + "</span>" +
        "</summary>" +
        '<div class="thinking-body">' + escapeHtml(m.thinking) + "</div></details>";
    }

    if (m.tools && m.tools.length > 0) {
      const renderSingleToolRow = (t, forceSpin) => {
        const verb = formatToolVerb(t.name);
        const target = t.filePath ? shortPath(t.filePath, workspacePath) : t.inputSummary;
        const fileBtn = t.filePath
          ? '<span class="tool-open-link" data-open-file="' + escapeHtml(t.filePath) + '">↗ 在编辑器中打开 ' + escapeHtml(shortPath(t.filePath, workspacePath)) + "</span>\n"
          : "";
        const outSection = t.output ? "\n--- Output ---\n" + escapeHtml(t.output) : "";
        const showSpinner = t.status === "running" || forceSpin;
        const statusIndicator = showSpinner
          ? '<span class="tool-spinner"></span>'
          : '<span class="tool-dot ' + escapeHtml(t.status) + '"></span>';
        return (
          '<details class="tool-row">' +
          "<summary>" +
          statusIndicator +
          '<span class="tool-verb">' + escapeHtml(verb) + "</span>" +
          '<span class="tool-target">' + escapeHtml(target) + "</span>" +
          "</summary>" +
          '<div class="tool-detail">' + fileBtn + escapeHtml(t.inputRaw) + outSection + "</div>" +
          "</details>"
        );
      };

      const totalTools = m.tools.length;
      const isExpanded = expandedToolGroups.has(m.id);
      const hasAnswerText = Boolean(m.text && m.text.trim());

      html += '<div class="tools-stack">';
      if (isStreamingThis) {
        // 运行中：只直接露出最近 2 个操作（最新一步带转圈动画），前面的操作自动收进折叠组
        const tailCount = 2;
        const hiddenTools = totalTools > tailCount ? m.tools.slice(0, totalTools - tailCount) : [];
        const recentTools = totalTools > tailCount ? m.tools.slice(totalTools - tailCount) : m.tools;

        if (hiddenTools.length > 0) {
          html +=
            '<details class="tools-folded-group" data-fold-tools="' + escapeHtml(m.id) + '"' + (isExpanded ? " open" : "") + ">" +
            '<summary class="tools-folded-summary">' +
            '<span class="fold-chevron">▸</span>' +
            "<span>已完成前 " + hiddenTools.length + " 步操作（点击展开）</span>" +
            "</summary>" +
            '<div class="tools-folded-list">' +
            hiddenTools.map((t) => renderSingleToolRow(t, false)).join("") +
            "</div></details>";
        }

        recentTools.forEach((t, idx) => {
          const isLatestActive =
            idx === recentTools.length - 1 && !hasAnswerText && t.status !== "error";
          html += renderSingleToolRow(t, isLatestActive);
        });
      } else {
        // 已完成：整体折叠成干净的一行摘要，避免几十条工具记录刷屏，点击随时展开查看全部
        const lastTool = m.tools[totalTools - 1];
        const lastTarget = lastTool.filePath
          ? shortPath(lastTool.filePath, workspacePath)
          : lastTool.inputSummary;
        const hasErr = m.tools.some((t) => t.status === "error");
        html +=
          '<details class="tools-folded-group done" data-fold-tools="' + escapeHtml(m.id) + '"' + (isExpanded ? " open" : "") + ">" +
          '<summary class="tools-folded-summary">' +
          '<span class="tool-dot ' + (hasErr ? "error" : "done") + '"></span>' +
          '<span class="fold-chevron">▸</span>' +
          "<span>已执行 " + totalTools + " 步操作</span>" +
          (lastTarget ? '<span class="tools-folded-tail">· ' + escapeHtml(lastTarget) + "</span>" : "") +
          "</summary>" +
          '<div class="tools-folded-list">' +
          m.tools.map((t) => renderSingleToolRow(t, false)).join("") +
          "</div></details>";
      }
      html += "</div>";
    }

    if (m.text && m.text.trim()) {
      html += '<div class="md">' + renderMarkdown(m.text) + "</div>";
    }

    if (isStreamingThis) {
      const streamBrand = resolveBrand(currentState);
      html +=
        '<div class="streaming-indicator">' +
        '<span class="streaming-star ' + streamBrand.kind + '">' + streamBrand.iconSm + "</span>" +
        "<span>" + streamBrand.name + " 正在处理...</span></div>";
    } else {
      const parts = [];
      if (m.meta) {
        if (m.meta.model) parts.push(m.meta.model);
        if (typeof m.meta.durationMs === "number") parts.push((m.meta.durationMs / 1000).toFixed(1) + "s");
        if (typeof m.meta.costUsd === "number") parts.push("$" + m.meta.costUsd.toFixed(4));
      }
      const trimmedText = (m.text || "").trim();
      const hasText = Boolean(trimmedText);
      const isFailed = Boolean(
        (m.meta && m.meta.isError) ||
        /^执行失败：|^启动远程 SSH 失败：/.test(trimmedText)
      );
      const failCount = (m.meta && typeof m.meta.failCount === "number") ? m.meta.failCount : (isFailed ? 1 : 0);

      if (isFailed && failCount >= 3) {
        html +=
          '<div class="retry-warn-bar">' +
          '<span class="retry-warn-text">已连续失败 ' + failCount + " 次，可能是代理或网络波动导致连接异常，建议先刷新连接状况再重试。</span>" +
          '<button class="retry-reconnect-btn" data-refresh-conn="1" title="重新建立本地 DevSpace 与 SSH 隧道">' +
          ICON_REFRESH + "<span>刷新连接状况</span></button>" +
          "</div>";
      }

      const htmlFiles = !isFailed ? collectMessageHtmlFiles(m) : [];
      if (htmlFiles.length > 0) {
        html +=
          '<div class="html-preview-strip">' +
          htmlFiles
            .map(
              (hf) =>
                '<div class="html-preview-item">' +
                '<span class="html-preview-name" title="' +
                escapeHtml(hf.filePath) +
                '">📄 ' +
                escapeHtml(hf.name) +
                "</span>" +
                '<div class="html-preview-btns">' +
                '<button type="button" class="html-preview-open-btn" data-preview-html-file="' +
                escapeHtml(hf.filePath) +
                '" title="通过本机预览通道在默认浏览器中打开">🌐 在浏览器中打开 ↗</button>' +
                '<button type="button" class="html-preview-code-btn" data-open-file="' +
                escapeHtml(hf.filePath) +
                '" title="在编辑器中查看 HTML 源码">查看源码</button>' +
                "</div></div>"
            )
            .join("") +
          "</div>";
      }

      if (parts.length > 0 || hasText || isFailed) {
        const retryLabel = failCount >= 2 ? "重试 (已失败 " + failCount + " 次)" : "重试";
        const retryBtnHtml = isFailed
          ? '<button class="msg-retry-btn" data-retry-msg="' + escapeHtml(m.id) + '" title="原地重试本条提问"' +
            (anyRunning ? " disabled" : "") + ">" + ICON_REFRESH + "<span>" + escapeHtml(retryLabel) + "</span></button>"
          : "";
        const copyBtnHtml = hasText
          ? '<button class="msg-copy-btn" data-copy="' + encodeURIComponent(m.text) + '" title="复制整条 Markdown 内容">' + ICON_COPY + "<span>复制</span></button>"
          : "";
        html +=
          '<div class="msg-footer">' +
          '<span class="msg-meta-text">' + escapeHtml(parts.join(" · ")) + "</span>" +
          '<div class="msg-footer-actions">' + retryBtnHtml + copyBtnHtml + "</div>" +
          "</div>";
      }
    }

    html += "</div>";
    return html;
  }

  // =========================================================
  // 划词批注（逐句评审模式）：选中 AI 回复 -> 就地弹出批注框 -> 汇总到发送框上方 -> 一键整齐发送
  // =========================================================
  const pendingReviewsBySession = new Map();
  let pendingSelection = null;
  let editingReviewId = null;

  function getActiveReviewKey() {
    return (currentState && currentState.activeSession && currentState.activeSession.id) || "__default__";
  }

  function getPendingReviews() {
    const key = getActiveReviewKey();
    let list = pendingReviewsBySession.get(key);
    if (!list) {
      list = [];
      pendingReviewsBySession.set(key, list);
    }
    return list;
  }

  function clearPendingReviews() {
    pendingReviewsBySession.set(getActiveReviewKey(), []);
    renderReviewQueue();
  }

  function toBlockquote(raw) {
    return String(raw || "")
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((line) => "> " + line)
      .join("\n");
  }

  function formatReviewLocation(item) {
    if (!item || (!item.relPath && !item.filePath)) {
      return "";
    }
    const labelPath = item.relPath || item.filePath;
    if (item.startLine) {
      const lineStr =
        item.endLine && item.endLine !== item.startLine
          ? "L" + item.startLine + "-L" + item.endLine
          : "L" + item.startLine;
      return labelPath + ":" + lineStr;
    }
    return labelPath;
  }

  function composeSingleReviewBlock(item) {
    const loc = formatReviewLocation(item);
    const quotePart = toBlockquote(item.quote);
    const header = loc ? "代码 `" + loc + "`：\n" + quotePart : quotePart;
    const parts = [header];
    if (item.comment) {
      parts.push(item.comment);
    }
    return parts.join("\n\n");
  }

  function composePromptWithReviews(reviews, extraText) {
    if (!reviews || reviews.length === 0) {
      return extraText;
    }
    if (reviews.length === 1) {
      const parts = [composeSingleReviewBlock(reviews[0])];
      if (extraText) {
        parts.push(extraText);
      }
      return parts.join("\n\n");
    }
    const blocks = ["针对以下内容，我有几处问题："];
    reviews.forEach((item, idx) => {
      blocks.push(String(idx + 1) + ".\n" + composeSingleReviewBlock(item));
    });
    if (extraText) {
      blocks.push("补充说明：\n" + extraText);
    }
    return blocks.join("\n\n");
  }

  // 用户气泡内的引用块美化：把 "> " 开头的连续行渲染成整齐的引用块，普通消息保持原样
  function renderUserMessageText(raw) {
    const text = String(raw || "").replace(/\r\n/g, "\n");
    if (!/^>/m.test(text)) {
      return escapeHtml(text);
    }
    const lines = text.split("\n");
    const chunks = [];
    let quoteLines = [];
    let normalLines = [];

    const flushNormal = () => {
      if (normalLines.length === 0) return;
      const joined = normalLines.join("\n").replace(/^\n+|\n+$/g, "");
      if (joined) {
        chunks.push('<div class="user-text-seg">' + escapeHtml(joined) + "</div>");
      }
      normalLines = [];
    };

    const flushQuote = () => {
      if (quoteLines.length === 0) return;
      chunks.push('<div class="user-quote-block">' + escapeHtml(quoteLines.join("\n")) + "</div>");
      quoteLines = [];
    };

    lines.forEach((line) => {
      if (/^>\s?/.test(line)) {
        flushNormal();
        quoteLines.push(line.replace(/^>\s?/, ""));
      } else {
        flushQuote();
        normalLines.push(line);
      }
    });
    flushQuote();
    flushNormal();
    return chunks.join("");
  }

  // 在输入框上方插入待发送批注列表容器
  const reviewQueueBar = document.createElement("div");
  reviewQueueBar.id = "reviewQueueBar";
  reviewQueueBar.className = "review-queue-bar";
  reviewQueueBar.style.display = "none";
  if (promptInput && promptInput.parentNode) {
    promptInput.parentNode.insertBefore(reviewQueueBar, promptInput);
  }

  // 划词浮动按钮
  const selectionActionBar = document.createElement("div");
  selectionActionBar.id = "selectionActionBar";
  selectionActionBar.className = "selection-action-bar";
  selectionActionBar.innerHTML =
    '<button type="button" class="selection-action-btn" id="selectionAnnotateBtn" title="针对选中的文字添加批注提问">' +
    '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>' +
    "<span>批注提问</span></button>";
  document.body.appendChild(selectionActionBar);

  // 就地批注弹层（方式 B）
  const inlineCommentPopover = document.createElement("div");
  inlineCommentPopover.id = "inlineCommentPopover";
  inlineCommentPopover.className = "inline-comment-popover";
  inlineCommentPopover.innerHTML =
    '<div class="inline-comment-head">' +
    '<span class="inline-comment-title" id="inlineCommentTitle">添加批注</span>' +
    '<button type="button" class="inline-comment-close" id="inlineCommentClose" title="关闭 (Esc)">×</button>' +
    "</div>" +
    '<div class="inline-comment-quote" id="inlineCommentQuote"></div>' +
    '<textarea id="inlineCommentInput" class="inline-comment-input" rows="3" placeholder="写下针对这段话的问题或意见… (Enter 加入批注，Shift+Enter 换行)"></textarea>' +
    '<div class="inline-comment-foot">' +
    '<span class="inline-comment-hint">Enter 加入 · Ctrl+Enter 直接发</span>' +
    '<div class="inline-comment-btns">' +
    '<button type="button" class="inline-comment-btn secondary" id="inlineCommentCancel">取消</button>' +
    '<button type="button" class="inline-comment-btn secondary" id="inlineCommentSendNow" style="display:none;">直接发送</button>' +
    '<button type="button" class="inline-comment-btn primary" id="inlineCommentConfirm">加入批注</button>' +
    "</div></div>";
  document.body.appendChild(inlineCommentPopover);

  const selectionAnnotateBtn = document.getElementById("selectionAnnotateBtn");
  const inlineCommentTitle = document.getElementById("inlineCommentTitle");
  const inlineCommentClose = document.getElementById("inlineCommentClose");
  const inlineCommentQuote = document.getElementById("inlineCommentQuote");
  const inlineCommentInput = document.getElementById("inlineCommentInput");
  const inlineCommentCancel = document.getElementById("inlineCommentCancel");
  const inlineCommentSendNow = document.getElementById("inlineCommentSendNow");
  const inlineCommentConfirm = document.getElementById("inlineCommentConfirm");

  function hideSelectionActionBar() {
    selectionActionBar.classList.remove("open");
  }

  function closeInlineCommentPopover() {
    inlineCommentPopover.classList.remove("open");
    editingReviewId = null;
    pendingSelection = null;
  }

  function positionPopoverNearRect(el, rect, preferAbove) {
    el.style.visibility = "hidden";
    el.classList.add("open");
    const box = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 8;

    let left = rect.left + rect.width / 2 - box.width / 2;
    left = Math.max(margin, Math.min(left, vw - box.width - margin));

    let top;
    if (preferAbove) {
      top = rect.top - box.height - 8;
      if (top < margin) {
        top = rect.bottom + 8;
      }
    } else {
      top = rect.bottom + 8;
      if (top + box.height > vh - margin) {
        top = rect.top - box.height - 8;
      }
    }
    top = Math.max(margin, Math.min(top, vh - box.height - margin));

    el.style.left = Math.round(left) + "px";
    el.style.top = Math.round(top) + "px";
    el.style.visibility = "visible";
  }

  function openInlineCommentPopover(quoteText, anchorRect, editItem) {
    hideSelectionActionBar();
    editingReviewId = editItem ? editItem.id : null;
    pendingSelection = { text: quoteText, rect: anchorRect };

    inlineCommentTitle.textContent = editItem ? "编辑批注" : "添加批注";
    inlineCommentConfirm.textContent = editItem ? "保存修改" : "加入批注";
    inlineCommentQuote.textContent = quoteText;
    inlineCommentQuote.title = quoteText;
    inlineCommentInput.value = editItem ? editItem.comment : "";

    // 仅在新增且当前列表为空时提供“直接发送”，单条追问一步到位
    const canSendNow = !editItem && getPendingReviews().length === 0;
    inlineCommentSendNow.style.display = canSendNow ? "inline-flex" : "none";

    positionPopoverNearRect(inlineCommentPopover, anchorRect, false);
    inlineCommentInput.focus();
    inlineCommentInput.setSelectionRange(inlineCommentInput.value.length, inlineCommentInput.value.length);
  }

  function commitInlineComment(sendImmediately) {
    if (!pendingSelection || !pendingSelection.text) {
      closeInlineCommentPopover();
      return;
    }
    const comment = (inlineCommentInput.value || "").trim();
    const list = getPendingReviews();
    if (editingReviewId) {
      const target = list.find((item) => item.id === editingReviewId);
      if (target) {
        target.comment = comment;
      }
    } else {
      list.push({
        id: "rev_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6),
        quote: pendingSelection.text,
        comment,
      });
    }
    closeInlineCommentPopover();
    try {
      const sel = window.getSelection();
      if (sel) sel.removeAllRanges();
    } catch (_) {}
    renderReviewQueue();
    updateSendVisual();
    if (sendImmediately) {
      triggerSend();
    }
  }

  function renderReviewQueue() {
    const list = getPendingReviews();
    if (!list || list.length === 0) {
      reviewQueueBar.style.display = "none";
      reviewQueueBar.innerHTML = "";
      return;
    }
    const itemsHtml = list
      .map((item, idx) => {
        const quoteOneLine = item.quote.replace(/\s+/g, " ").trim();
        const loc = formatReviewLocation(item);
        const fileBadgeHtml = loc
          ? '<span class="review-item-file" data-review-open-file="' +
            escapeHtml(item.filePath || "") +
            '" data-review-open-line="' +
            (item.startLine || "") +
            '" title="点击跳转到该代码位置：' +
            escapeHtml(loc) +
            '">📄 ' +
            escapeHtml(loc) +
            "</span>"
          : "";
        const commentHtml = item.comment
          ? '<div class="review-item-comment">' + escapeHtml(item.comment) + "</div>"
          : '<div class="review-item-comment empty">点击补充针对这段内容的问题…</div>';
        return (
          '<div class="review-item" data-review-edit="' + escapeHtml(item.id) + '" title="点击编辑这条批注">' +
          '<span class="review-item-idx">' + String(idx + 1) + "</span>" +
          '<div class="review-item-body">' +
          fileBadgeHtml +
          '<div class="review-item-quote" title="' + escapeHtml(item.quote) + '">' + escapeHtml(quoteOneLine) + "</div>" +
          commentHtml +
          "</div>" +
          '<button type="button" class="review-item-del" data-review-del="' + escapeHtml(item.id) + '" title="移除这条批注">×</button>' +
          "</div>"
        );
      })
      .join("");

    reviewQueueBar.innerHTML =
      '<div class="review-queue-head">' +
      '<span class="review-queue-title">💬 待发送批注 (' + String(list.length) + ")</span>" +
      '<button type="button" class="review-queue-clear" id="reviewQueueClearBtn">清空</button>' +
      "</div>" +
      '<div class="review-queue-list">' + itemsHtml + "</div>";
    reviewQueueBar.style.display = "flex";

    const clearBtn = document.getElementById("reviewQueueClearBtn");
    if (clearBtn) {
      clearBtn.addEventListener("click", () => {
        clearPendingReviews();
        updateSendVisual();
      });
    }
    reviewQueueBar.querySelectorAll("[data-review-del]").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const id = btn.dataset.reviewDel;
        const next = getPendingReviews().filter((x) => x.id !== id);
        pendingReviewsBySession.set(getActiveReviewKey(), next);
        renderReviewQueue();
        updateSendVisual();
      });
    });
    reviewQueueBar.querySelectorAll("[data-review-open-file]").forEach((el) => {
      el.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const filePath = el.dataset.reviewOpenFile;
        if (!filePath) return;
        vscode.postMessage({
          type: "openFile",
          filePath,
          startLine: el.dataset.reviewOpenLine ? Number(el.dataset.reviewOpenLine) : undefined,
        });
      });
    });
    reviewQueueBar.querySelectorAll("[data-review-edit]").forEach((row) => {
      row.addEventListener("click", () => {
        const id = row.dataset.reviewEdit;
        const item = getPendingReviews().find((x) => x.id === id);
        if (!item) return;
        const rect = row.getBoundingClientRect();
        openInlineCommentPopover(item.quote, rect, item);
      });
    });
  }

  function isNodeInAssistantContent(node) {
    if (!node) return false;
    const el = node.nodeType === 1 ? node : node.parentElement;
    if (!el || typeof el.closest !== "function") return false;
    if (!el.closest(".msg-assistant")) return false;
    if (el.closest(".msg-footer, button, input, textarea")) return false;
    return true;
  }

  messagesEl.addEventListener("mouseup", (e) => {
    if (selectionActionBar.contains(e.target) || inlineCommentPopover.contains(e.target)) {
      return;
    }
    setTimeout(() => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        hideSelectionActionBar();
        return;
      }
      if (!isNodeInAssistantContent(sel.anchorNode) || !isNodeInAssistantContent(sel.focusNode)) {
        hideSelectionActionBar();
        return;
      }
      const rawText = sel.toString().replace(/\r\n/g, "\n").trim();
      if (rawText.length < 2) {
        hideSelectionActionBar();
        return;
      }
      const rect = sel.getRangeAt(0).getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) {
        hideSelectionActionBar();
        return;
      }
      pendingSelection = { text: rawText, rect };
      positionPopoverNearRect(selectionActionBar, rect, true);
    }, 10);
  });

  messagesEl.addEventListener("scroll", () => {
    if (selectionActionBar.classList.contains("open")) {
      hideSelectionActionBar();
    }
  });

  selectionAnnotateBtn.addEventListener("mousedown", (e) => {
    e.preventDefault();
  });
  selectionAnnotateBtn.addEventListener("click", () => {
    if (!pendingSelection) return;
    openInlineCommentPopover(pendingSelection.text, pendingSelection.rect, null);
  });

  inlineCommentClose.addEventListener("click", closeInlineCommentPopover);
  inlineCommentCancel.addEventListener("click", closeInlineCommentPopover);
  inlineCommentConfirm.addEventListener("click", () => commitInlineComment(false));
  inlineCommentSendNow.addEventListener("click", () => commitInlineComment(true));

  inlineCommentInput.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      closeInlineCommentPopover();
      return;
    }
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.isComposing) {
      e.preventDefault();
      commitInlineComment(true);
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      commitInlineComment(false);
    }
  });

  document.addEventListener("mousedown", (e) => {
    if (
      selectionActionBar.classList.contains("open") &&
      !selectionActionBar.contains(e.target)
    ) {
      hideSelectionActionBar();
    }
    if (
      inlineCommentPopover.classList.contains("open") &&
      !inlineCommentPopover.contains(e.target) &&
      !selectionActionBar.contains(e.target) &&
      !(e.target && e.target.closest && e.target.closest("[data-review-edit]"))
    ) {
      closeInlineCommentPopover();
    }
  });

  // 侧边栏居中登录卡片事件（支持一键粘贴“账号：xxx 密码：yyy”自动拆分）
  const sbAccountInput = document.getElementById("sbAccountInput");
  const sbSecretInput = document.getElementById("sbSecretInput");
  const sbLoginBtn = document.getElementById("sbLoginBtn");
  const sbLoginError = document.getElementById("sbLoginError");

  function trySmartSplitCredentials(rawText) {
    const text = String(rawText || "").trim();
    const labeled = text.match(/账号\s*[:：]\s*([A-Za-z0-9._-]+)[\s,/|]+(?:密码|密钥)\s*[:：]\s*(\S+)/);
    if (labeled) {
      return { account: labeled[1], secret: labeled[2] };
    }
    const pair = text.match(/^([A-Za-z0-9._-]{2,64})\s*[:/|\s]\s*(\S{4,128})$/);
    if (pair && !text.includes("@")) {
      return { account: pair[1], secret: pair[2] };
    }
    return null;
  }

  if (sbAccountInput && sbSecretInput) {
    sbAccountInput.addEventListener("paste", (e) => {
      const clip = (e.clipboardData && e.clipboardData.getData("text")) || "";
      const parsed = trySmartSplitCredentials(clip);
      if (parsed) {
        e.preventDefault();
        sbAccountInput.value = parsed.account;
        sbSecretInput.value = parsed.secret;
      }
    });
  }

  function submitSidebarLogin() {
    if (!sbAccountInput || !sbSecretInput || !sbLoginBtn) return;
    let account = sbAccountInput.value.trim();
    let secret = sbSecretInput.value.trim();
    if (account && !secret) {
      const split = trySmartSplitCredentials(account);
      if (split) {
        account = split.account;
        secret = split.secret;
        sbAccountInput.value = account;
        sbSecretInput.value = secret;
      }
    }
    if (!account || !secret) {
      if (sbLoginError) sbLoginError.textContent = "请输入账号和密码";
      return;
    }
    if (sbLoginError) sbLoginError.textContent = "";
    sbLoginBtn.disabled = true;
    sbLoginBtn.textContent = "正在登录...";
    vscode.postMessage({ type: "cloudLogin", account, secret });
  }

  if (sbLoginBtn) {
    sbLoginBtn.addEventListener("click", submitSidebarLogin);
  }
  if (sbSecretInput) {
    sbSecretInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        submitSidebarLogin();
      }
    });
  }

  window.addEventListener("message", (ev) => {
    const m = ev.data;
    if (m && m.type === "sidebarLoginResult") {
      if (sbLoginBtn) {
        sbLoginBtn.disabled = false;
        sbLoginBtn.textContent = "登录";
      }
      if (!m.ok && sbLoginError) {
        sbLoginError.textContent = m.error || "登录失败，请核对账号和密码";
      } else if (m.ok && sbSecretInput) {
        sbSecretInput.value = "";
      }
    }
  });

  vscode.postMessage({ type: "ready" });
})();
