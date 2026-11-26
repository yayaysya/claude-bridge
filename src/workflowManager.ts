/**
 * 5 步研发工作流状态机与提示词编排模块
 *
 * 模块职责：
 * 1. 管理「①方案对齐 -> ②接口/头文件设计 -> ③独立AI审接口 -> ④分块写代码与编译 -> ⑤独立AI查漏洞」状态流转；
 * 2. 在本地工作区 `.superpowers/workflows/<时间戳-任务名>/spec.md` 中落盘与读取定稿方案；
 * 3. 采集本地 Git 改动文件清单与代码差异，检测第 2 步是否越界修改了实现文件；
 * 4. 生成每一步附加给主程 AI / 独立审查 AI 的阶段约束指令，并解析功能块清单与审查复选框条目。
 *
 * 对外集成边界：
 * - 纯本地文件与只读 Git 操作，不直接发起网络或 SSH 调用；
 * - 会话持久化结构挂在 `ChatSession.workflow` 与 `ChatSession.workflowLink` 上。
 */

import { execFile } from "child_process";
import * as fs from "fs";
import * as path from "path";

/** 工作流主步骤编号：1~5 对应五步研发流 */
export type WorkflowStep = 1 | 2 | 3 | 4 | 5;

/** 第 4 步内部子阶段：先拆块 -> 核对当前块输入输出 -> 填充当前块代码 -> 整体编译确认 */
export type Step4Phase = "plan_blocks" | "confirm_io" | "write_block" | "compile";

/** 第 4 步拆分出的单个功能块 */
export interface WorkflowCodeBlock {
  id: string;
  /** 功能块简短标题，展示在引导卡进度标签上 */
  title: string;
  /** 功能块职责一句话摘要 */
  summary?: string;
  /** 当前完成状态 */
  status: "todo" | "active" | "done";
}

/** 独立审查会话指向主研发会话的反向关联信息 */
export interface WorkflowSessionLink {
  /** 所属主研发会话 ID */
  mainSessionId: string;
  /** 审查类型：interface 对应第 3 步审接口，code 对应第 5 步查代码漏洞 */
  reviewKind: "interface" | "code";
}

/** 挂载在主研发会话上的 5 步工作流持久化状态 */
export interface DevWorkflowState {
  /** 当前工作流是否处于激活引导状态 */
  active: boolean;
  /** 当前所处主步骤（1~5） */
  step: WorkflowStep;
  /** 第 4 步子阶段状态 */
  step4Phase: Step4Phase;
  /** 第 4 步拆分出的功能块列表 */
  blocks: WorkflowCodeBlock[];
  /** 当前正在处理的功能块下标（0-based） */
  currentBlockIndex: number;
  /** 定稿需求与方案文档相对工作区路径（位于 .superpowers/workflows/.../spec.md） */
  specRelPath?: string;
  /** 定稿需求与方案文档绝对路径 */
  specAbsPath?: string;
  /** 进入第 2 步前已存在的脏文件列表，用于区分本轮新增改动的接口/实现文件 */
  baselineFiles?: string[];
  /** 第 2 步识别到的新增/修改头文件与接口文件 */
  interfaceFiles?: string[];
  /** 第 2 步误改到的实现文件预警列表（如 .c/.cpp） */
  step2WarnImplFiles?: string[];
  /** 第 3 步关联的独立审接口会话 ID */
  interfaceReviewSessionId?: string;
  /** 第 5 步关联的独立查漏洞会话 ID */
  codeReviewSessionId?: string;
  createdAt: number;
  updatedAt: number;
}

/** 从审查对话回复中解析出的单条可勾选审查问题 */
export interface ReviewCheckItem {
  id: string;
  text: string;
  messageId: string;
}

/** 下发给前端引导卡渲染的统一视图状态 */
export interface WorkflowViewPayload {
  active: boolean;
  /** 当前打开的标签页本身是主对话还是独立审查对话 */
  viewingRole: "main" | "interface_review" | "code_review";
  mainSessionId: string;
  mainSessionTitle: string;
  interfaceReviewSessionId?: string;
  codeReviewSessionId?: string;
  step: WorkflowStep;
  step4Phase: Step4Phase;
  /** 当前轮次是否由插件自动锁死 Plan 只读权限 */
  enforcedReadOnly: boolean;
  blocks: WorkflowCodeBlock[];
  currentBlockIndex: number;
  specRelPath?: string;
  specAbsPath?: string;
  interfaceFiles: string[];
  step2WarnImplFiles: string[];
  /** 当前审查会话中提取出的可勾选问题条目（仅在第 3、5 步存在） */
  reviewItems: ReviewCheckItem[];
}

const HEADER_EXT_RE = /\.(h|hh|hpp|hxx|inc|inl|ipp|d\.ts|idl|proto)$/i;
const IMPL_EXT_RE = /\.(c|cc|cpp|cxx|m|mm|rs|go|py|java|kt|swift)$/i;

/**
 * 创建初始第 1 步工作流状态
 * @brief 初始化一套停在第 1 步（方案讨论）的工作流状态对象
 * @return 新建的工作流持久化状态
 */
export function createInitialWorkflowState(): DevWorkflowState {
  const now = Date.now();
  return {
    active: true,
    step: 1,
    step4Phase: "plan_blocks",
    blocks: [],
    currentBlockIndex: 0,
    interfaceFiles: [],
    step2WarnImplFiles: [],
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * 判断当前会话轮次是否必须强制使用 Plan 只读模式
 * @brief 第 1/3/5 步及第 4 步拆块、核对输入输出阶段均强制只读，物理防止 AI 抢跑改代码
 * @param wf 主会话的工作流状态
 * @param viewingRole 当前发消息的会话角色
 * @return true 表示本轮必须临时覆盖为 plan 只读权限
 */
export function shouldEnforceReadOnly(
  wf: DevWorkflowState | undefined,
  viewingRole: "main" | "interface_review" | "code_review"
): boolean {
  if (!wf || !wf.active) {
    return false;
  }
  if (viewingRole !== "main") {
    return true;
  }
  if (wf.step === 1 || wf.step === 3 || wf.step === 5) {
    return true;
  }
  if (wf.step === 4) {
    return wf.step4Phase === "plan_blocks" || wf.step4Phase === "confirm_io";
  }
  return false;
}

/**
 * 将定稿的需求与方案保存至本地工作区 `.superpowers/workflows/<目录>/spec.md`
 * @brief 在本地创建 .superpowers/workflows 子目录并写入定稿方案文档
 * @param workspacePath 当前本地工作区根目录
 * @param sessionTitle 会话标题，用于生成可读目录后缀
 * @param specMarkdown 定稿的需求与方案正文
 * @param existingAbsPath 若之前已生成过 spec.md，则原地更新同一份文件
 * @return 保存后的绝对路径与相对路径
 */
export function saveWorkflowSpecFile(
  workspacePath: string,
  sessionTitle: string,
  specMarkdown: string,
  existingAbsPath?: string
): { absPath: string; relPath: string } {
  let absPath = existingAbsPath;
  if (!absPath) {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(
      now.getHours()
    )}${pad(now.getMinutes())}`;
    const safeSlug = sessionTitle
      .replace(/[^\w\u4e00-\u9fa5-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24) || "task";
    const folderName = `${stamp}-${safeSlug}`;
    const dirPath = path.join(workspacePath, ".superpowers", "workflows", folderName);
    fs.mkdirSync(dirPath, { recursive: true });
    absPath = path.join(dirPath, "spec.md");
  } else {
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
  }

  const content = specMarkdown.trim().endsWith("\n")
    ? specMarkdown.trim()
    : `${specMarkdown.trim()}\n`;
  fs.writeFileSync(absPath, content, "utf8");

  const relPath = path.relative(workspacePath, absPath).replace(/\\/g, "/");
  return { absPath, relPath };
}

/**
 * 安全读取本地 spec.md 内容
 * @brief 读取已保存的定稿方案文本，文件不存在时返回空字符串
 */
export function readWorkflowSpecFile(specAbsPath?: string): string {
  if (!specAbsPath || !fs.existsSync(specAbsPath)) {
    return "";
  }
  try {
    return fs.readFileSync(specAbsPath, "utf8");
  } catch {
    return "";
  }
}

function runGitReadOnly(cwd: string, args: string[], timeoutMs = 3500): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      { cwd, timeout: timeoutMs, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          resolve("");
          return;
        }
        resolve(stdout || "");
      }
    );
  });
}

/**
 * 采集当前本地仓库所有未提交文件路径（排除 .superpowers 临时目录）
 * @brief 通过 git status --porcelain 获取当前改动文件相对路径列表
 */
export async function collectChangedFiles(workspacePath?: string): Promise<string[]> {
  if (!workspacePath) {
    return [];
  }
  const out = await runGitReadOnly(workspacePath, ["status", "--porcelain", "-uall"]);
  if (!out.trim()) {
    return [];
  }
  const files: string[] = [];
  for (const rawLine of out.split(/\r?\n/)) {
    if (rawLine.length < 4) {
      continue;
    }
    let rel = rawLine.slice(3).trim();
    const arrowIdx = rel.indexOf(" -> ");
    if (arrowIdx >= 0) {
      rel = rel.slice(arrowIdx + 4).trim();
    }
    rel = rel.replace(/^"+|"+$/g, "").replace(/\\/g, "/");
    if (!rel || rel.startsWith(".superpowers/")) {
      continue;
    }
    if (!files.includes(rel)) {
      files.push(rel);
    }
  }
  return files;
}

/**
 * 分析第 2 步（接口设计阶段）触碰的头文件与疑似越界的实现文件
 * @brief 对比进入第 2 步前后的改动文件，区分头文件与误改的实现文件
 */
export async function analyzeStep2Changes(
  workspacePath: string | undefined,
  baselineFiles: string[] = []
): Promise<{ interfaceFiles: string[]; warnImplFiles: string[] }> {
  const currentFiles = await collectChangedFiles(workspacePath);
  const baselineSet = new Set(baselineFiles);
  const newlyTouched = currentFiles.filter((f) => !baselineSet.has(f));
  const inspectPool = newlyTouched.length > 0 ? newlyTouched : currentFiles;

  const interfaceFiles: string[] = [];
  const warnImplFiles: string[] = [];

  for (const f of inspectPool) {
    if (HEADER_EXT_RE.test(f)) {
      interfaceFiles.push(f);
    } else if (IMPL_EXT_RE.test(f)) {
      warnImplFiles.push(f);
    }
  }

  return { interfaceFiles, warnImplFiles };
}

/**
 * 采集用于独立审查（第 3 步或第 5 步）的 Git Diff 摘要
 * @brief 获取排除 .superpowers 后的代码差异片段（自动截断防超长）
 */
export async function collectReviewDiffSnippet(
  workspacePath: string | undefined,
  onlyFiles?: string[],
  maxChars = 14000
): Promise<string> {
  if (!workspacePath) {
    return "";
  }
  const args = ["diff", "HEAD", "--"];
  if (onlyFiles && onlyFiles.length > 0) {
    args.push(...onlyFiles);
  } else {
    args.push(".", ":(exclude).superpowers");
  }
  let diff = await runGitReadOnly(workspacePath, args, 4500);
  if (!diff.trim() && onlyFiles && onlyFiles.length > 0) {
    // 兼容全新未跟踪头文件：直接拼接文件内容片段
    const chunks: string[] = [];
    for (const rel of onlyFiles.slice(0, 8)) {
      const abs = path.join(workspacePath, rel);
      if (fs.existsSync(abs)) {
        try {
          const text = fs.readFileSync(abs, "utf8");
          chunks.push(`--- NEW FILE: ${rel} ---\n${text}`);
        } catch {
          // 忽略无法读取的文件
        }
      }
    }
    diff = chunks.join("\n\n");
  }
  if (diff.length > maxChars) {
    return `${diff.slice(0, maxChars)}\n\n... [Diff 已截断，共 ${diff.length} 字符，请使用 devspace 读取工具查看完整文件]`;
  }
  return diff.trim();
}

/**
 * 从主对话在阶段 4 拆块回复中解析 `[BLOCK] 标题 | 摘要` 清单
 * @brief 提取 AI 输出的功能块列表；若未严格带标记则尝试回退匹配编号块标题
 */
export function parseWorkflowBlocksFromText(text: string): WorkflowCodeBlock[] {
  const blocks: WorkflowCodeBlock[] = [];
  const lines = (text || "").split(/\r?\n/);

  for (const line of lines) {
    const m = line.match(/^\s*(?:[-*]\s*|\d+[.)、]\s*)?\[BLOCK\]\s*([^|\n]+?)(?:\|\s*(.+))?$/i);
    if (m) {
      const title = m[1].trim();
      const summary = m[2]?.trim();
      if (title) {
        blocks.push({
          id: `blk_${blocks.length + 1}`,
          title: title.slice(0, 40),
          summary: summary ? summary.slice(0, 100) : undefined,
          status: blocks.length === 0 ? "active" : "todo",
        });
      }
    }
  }

  return blocks.slice(0, 10);
}

/**
 * 从独立审查会话的助手回复中提取 `- [ ] ...` 可勾选问题条目
 * @brief 扫描审查会话最新的助手消息，提取标准 Markdown 任务项供前端勾选回传
 */
export function extractReviewCheckItems(
  messages: Array<{ id: string; role: "user" | "assistant"; text: string }>
): ReviewCheckItem[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "assistant" || !(m.text || "").trim()) {
      continue;
    }
    const items: ReviewCheckItem[] = [];
    const lines = m.text.split(/\r?\n/);
    for (const line of lines) {
      const match = line.match(/^\s*[-*]\s*\[[ xX]\]\s+(.+)$/);
      if (match && match[1].trim()) {
        items.push({
          id: `${m.id}_item_${items.length + 1}`,
          text: match[1].trim(),
          messageId: m.id,
        });
      }
    }
    if (items.length > 0) {
      return items;
    }
  }
  return [];
}

/**
 * 为用户在当前工作流步骤发出的普通消息附加阶段硬约束指令
 * @brief 根据当前所处步骤（1~5）及子阶段，在提示词末尾拼接简短明确的阶段边界规则
 */
export function appendWorkflowStepDirective(
  basePrompt: string,
  wf: DevWorkflowState | undefined,
  viewingRole: "main" | "interface_review" | "code_review"
): string {
  if (!wf || !wf.active) {
    return basePrompt;
  }

  const specHint = wf.specRelPath
    ? `定稿需求与方案文件：\`${wf.specRelPath}\`（如需核对细节请用 devspace 工具读取）。`
    : "";

  if (viewingRole === "interface_review") {
    return [
      basePrompt,
      "",
      "[5步研发流 · 第3步：独立接口挑刺审查（只读模式）]",
      `- ${specHint}`,
      "- 你是独立的架构审查员，严禁修改任何文件。",
      "- 请继续围绕原始需求匹配度、是否过度设计、结构体成员与接口是否有存在必要进行审查；若有问题条目请用 `- [ ] 【分类】问题描述与修改建议` 列出。",
    ].join("\n");
  }

  if (viewingRole === "code_review") {
    return [
      basePrompt,
      "",
      "[5步研发流 · 第5步：独立代码漏洞审查（只读模式）]",
      `- ${specHint}`,
      "- 你是独立的代码缺陷与安全审查员，严禁修改任何文件。",
      "- 请重点排查空指针、未初始化、越界、资源漏释放、错误分支与边界遗漏；若有漏洞请用 `- [ ] 【严重度】文件:行号 — 原因与修复建议` 列出。",
    ].join("\n");
  }

  switch (wf.step) {
    case 1:
      return [
        basePrompt,
        "",
        "[5步研发流 · 第1步：需求澄清与方案设计（只读保护中）]",
        "- 当前严禁修改任何代码文件。",
        "- 请像资深搭档一样先结合现有代码，用大白话向用户追问尚未明确的细节、边界条件或异常场景（每次只问最关键的 2~4 个问题，不要盲目猜测）。",
        "- 当核心细节已经确认清楚时，请输出一份结构完整的《最终需求与设计方案》（包含：1. 需求目标与边界；2. 模块与接口概览；3. 关键数据结构草案；4. 约束与异常处理），供用户点击「定稿保存 spec.md」。",
      ].join("\n");

    case 2:
      return [
        basePrompt,
        "",
        "[5步研发流 · 第2步：头文件 / 公共接口设计]",
        `- ${specHint}`,
        "- **硬性边界**：当前步骤**只允许新增或修改头文件 / 接口声明**（如 `.h`、`.hpp` 或接口定义文件），**严禁编写 `.c`/`.cpp` 函数体或业务逻辑实现**。",
        "- 保持极简与克制：不要添加需求未提及的预留字段或过度抽象；关键结构体成员与公开函数请写清楚中文注释（业务含义、单位/范围、参数方向、返回值）。",
      ].join("\n");

    case 4: {
      const curBlock = wf.blocks[wf.currentBlockIndex];
      const blockLabel = curBlock
        ? `【第 ${wf.currentBlockIndex + 1}/${wf.blocks.length} 块：${curBlock.title}】`
        : "当前功能块";

      if (wf.step4Phase === "plan_blocks") {
        return [
          basePrompt,
          "",
          "[5步研发流 · 第4步：拆分实现功能块（只读保护中）]",
          `- ${specHint}`,
          "- 本轮严禁直接写实现代码。请按实现先后顺序拆分为 2~6 个小功能块，严格按以下单行格式列出每一块：",
          "  `[BLOCK] 功能块名称 | 一句话说明职责`",
          "- 列出全部功能块后，紧接着只针对**第 1 个功能块**汇报：",
          "  1. **输入**：输入参数、前置状态或外部数据；",
          "  2. **输出**：返回值、输出参数或状态变化；",
          "  3. **要做的事**：分点简述内部步骤；",
          "  然后停下来等待用户确认后再填代码。",
        ].join("\n");
      }

      if (wf.step4Phase === "confirm_io") {
        return [
          basePrompt,
          "",
          `[5步研发流 · 第4步：核对 ${blockLabel} 的输入/输出（只读保护中）]`,
          `- ${specHint}`,
          `- 当前严禁修改代码文件！请根据用户反馈调整并清晰给出 ${blockLabel} 的【输入 / 输出 / 要做的事】，停下来等待用户点击「确认填充本块代码」。`,
        ].join("\n");
      }

      if (wf.step4Phase === "write_block") {
        const nextBlock = wf.blocks[wf.currentBlockIndex + 1];
        const nextInstruction = nextBlock
          ? `- 填完 ${blockLabel} 的代码后，**不要写后续块的代码**，而是在回复末尾直接汇报下一块【第 ${
              wf.currentBlockIndex + 2
            }/${wf.blocks.length} 块：${nextBlock.title}】的【输入 / 输出 / 要做的事】，然后停下等待用户确认。`
          : `- 这是最后一个功能块，填完 ${blockLabel} 的代码后请告知用户所有功能块已填充完毕，可以进行编译验证。`;

        return [
          basePrompt,
          "",
          `[5步研发流 · 第4步：编写填充 ${blockLabel} 代码]`,
          `- ${specHint}`,
          `- 现在只允许编写并填充 ${blockLabel} 对应的代码，严禁顺手把后续尚未确认的功能块提前写完。`,
          nextInstruction,
        ].join("\n");
      }

      return [
        basePrompt,
        "",
        "[5步研发流 · 第4步：编译验证与编译报错修复]",
        `- ${specHint}`,
        "- 所有功能块已完成编写，请配合完成编译检查或修复编译报错/告警，不要擅自改动已确认的接口语义。",
      ].join("\n");
    }

    default:
      return basePrompt;
  }
}

/**
 * 构造第 3 步「独立 AI 挑刺审查接口」的首轮完整提示词
 * @brief 只向全新无上下文的审查 AI 提供定稿 spec.md 与改动的头文件及 diff
 */
export function buildStep3InterfaceReviewPrompt(params: {
  specRelPath?: string;
  specContent: string;
  interfaceFiles: string[];
  diffSnippet: string;
}): string {
  const fileList =
    params.interfaceFiles.length > 0
      ? params.interfaceFiles.map((f) => `- \`${f}\``).join("\n")
      : "- （未自动识别到单独的头文件改动，请用 devspace 工具查看当前工作区最近修改的接口定义文件）";

  return [
    "你现在是一名**独立的严苛架构与接口审查员**（全新对话，你没有参与前面的方案和接口编写）。",
    "请严格依据下方的【原始定稿需求与方案】，对刚设计好的【头文件 / 公共接口】进行挑刺审查。当前为只读模式，严禁修改任何文件。",
    "",
    "### 审查三大核心维度",
    "1. **需求匹配度**：接口是否完整覆盖了原始需求？有没有塞进原始需求根本没提的功能？",
    "2. **拒绝过度设计**：有没有为了“将来可能扩展”而引入多余的配置项、冗余回调、复杂包装或不必要的动态内存？",
    "3. **逐项质问必要性**：请挨个审视新增/修改结构体中的**每一个成员字段**以及**每一个公开函数**——质问它是否真的非要不可？能否合并或精简？参数方向、默认值语义和错误返回是否清楚？",
    "",
    "### 输出格式硬性要求（必须遵守，供界面生成勾选框）",
    "- 先用 2~3 句大白话给出整体评价；",
    "- 凡是值得修改、精简或需要作者确认的质疑点，**必须逐条使用标准 Markdown 未勾选复选框格式（每条占一行）**：",
    "  `- [ ] 【过度设计 / 字段冗余 / 接口缺失 / 语义不清】文件与结构体或函数名：具体问题原因与精简修改建议`",
    "- 如果接口极其克制且完全匹配需求、没有任何需要修改的地方，请明确写出：`✅ 接口审查通过，未发现过度设计或冗余字段。`",
    "",
    `### 原始定稿需求与方案（${params.specRelPath || "spec.md"}）`,
    "```markdown",
    params.specContent || "（未读取到 spec.md 正文，请通过 devspace 工具读取工作区内的 spec.md）",
    "```",
    "",
    "### 本次涉及的头文件 / 接口文件",
    fileList,
    ...(params.diffSnippet
      ? ["", "### 头文件改动快照", "```diff", params.diffSnippet, "```"]
      : []),
  ].join("\n");
}

/**
 * 构造第 5 步「独立 AI 审查代码漏洞」的首轮完整提示词
 * @brief 向全新无历史包袱的审查 AI 提供定稿 spec.md、改动文件列表与完整代码 diff
 */
export function buildStep5CodeVulnerabilityPrompt(params: {
  specRelPath?: string;
  specContent: string;
  changedFiles: string[];
  diffSnippet: string;
}): string {
  const fileList =
    params.changedFiles.length > 0
      ? params.changedFiles.map((f) => `- \`${f}\``).join("\n")
      : "- （请通过 devspace 工具检查本地工作区当前修改的源码文件）";

  return [
    "你现在是一名**独立的代码安全与缺陷审查员**（全新对话，未参与代码编写）。",
    "代码已完成编写并通过初步编译，请结合【原始定稿方案】与【代码改动】，专门审查真实漏洞、逻辑缺陷与边界风险（不要挑剔无关痛痒的排版风格）。当前为只读模式，严禁修改任何文件。",
    "",
    "### 重点排查清单",
    "1. **指针与内存安全**：空指针解引用、局部变量/成员未初始化、数组或缓冲区越界、字符串比较/拷贝长度边界错误；",
    "2. **错误处理与资源释放**：失败路径是否漏释放内存/锁/句柄、`goto` 错误清理标签顺序是否与申请顺序严格对应；",
    "3. **状态机与计算边界**：未 init 先调用、重复 start/stop/reset 副作用、除零、整数溢出/截断、重入或并发竞争；",
    "4. **需求与接口一致性**：实现行为是否违背了 `spec.md` 或头文件注释约定的契约（请用 devspace 读取工具查看改动函数上下文）。",
    "",
    "### 输出格式硬性要求（必须遵守，供界面生成勾选框）",
    "- 先用 2 句大白话总结代码整体安全性；",
    "- 每一个真实漏洞、隐患或逻辑错误，**必须逐条使用标准 Markdown 未勾选复选框格式（每条占一行）**：",
    "  `- [ ] 【高危 / 中危 / 低危】文件名:行号 — 触发条件、实际后果与具体修复方法`",
    "- 如果未发现任何实质性漏洞或逻辑缺陷，请明确写出：`✅ 代码漏洞审查通过，未发现实质性安全或逻辑缺陷。`",
    "",
    `### 原始定稿需求与方案（${params.specRelPath || "spec.md"}）`,
    "```markdown",
    params.specContent || "（如需查看定稿方案请通过 devspace 工具读取）",
    "```",
    "",
    "### 本次改动文件清单",
    fileList,
    ...(params.diffSnippet
      ? ["", "### 代码改动 Diff 快照", "```diff", params.diffSnippet, "```"]
      : []),
  ].join("\n");
}
