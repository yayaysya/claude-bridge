import type { BridgeConfig } from "./config";

/** 同一窗口内按远程账号暂停自动调用，手动请求成功后恢复。 */
const pausedAccounts = new Set<string>();

function accountKey(cfg: BridgeConfig): string {
  return `${cfg.sshUser}@${cfg.sshHost}:${cfg.sshPort}`;
}

export function isAccessError(reason: string): boolean {
  return /\b(?:401|403)\b|authentication|unauthori[sz]ed|forbidden|permission[ _-](?:denied|error)|access denied|invalid (?:api[ _-]?key|credentials|token|session)|not authorized|insufficient permissions|expired token|unauthenticated|not logged in|please (?:log in|run \/login)|account (?:disabled|suspended)|do not have access|认证失败|未登录|权限不足|无权访问/i.test(reason);
}

export function recordAccessError(cfg: BridgeConfig, reason: string): void {
  if (isAccessError(reason)) {
    pausedAccounts.add(accountKey(cfg));
  }
}

export function resumeBackground(cfg: BridgeConfig): void {
  pausedAccounts.delete(accountKey(cfg));
}

export function backgroundPaused(cfg: BridgeConfig): boolean {
  return cfg.engine !== "antigravity" && pausedAccounts.has(accountKey(cfg));
}

/** 仅当远端明确不识别模型时，允许去掉模型参数重试一次。 */
export function canRetryModel(reason: string): boolean {
  if (isAccessError(reason) || /limit|quota|额度|\b429\b/i.test(reason)) {
    return false;
  }
  return /\b(?:unknown|invalid|unrecognized|unsupported) model\b(?! (?:response|output|parameter|request))|\bmodel(?:[ :]+["'`\w.-]+)? (?:is )?(?:not found|does not exist|not recognized|unsupported)\b|模型不存在|未知模型/i.test(reason);
}

/**
 * 单独的进程组只管理本轮 CLI。首行是 JSON 编码的输入，之后 SSH 输入流关闭即取消。
 * 远端等待进程退出再回执，避免按进程名误杀其他窗口的任务。
 */
export const REMOTE_RUNNER = String.raw`
import json, os, select, signal, subprocess, sys

cancelled = False

def cancel(signum, frame):
    global cancelled
    cancelled = True

signal.signal(signal.SIGHUP, cancel)
signal.signal(signal.SIGTERM, cancel)
channel = sys.stdin.buffer
payload = memoryview(json.loads(channel.readline()).encode("utf-8"))
child = subprocess.Popen(sys.argv[1:], stdin=subprocess.PIPE, start_new_session=True)
try:
    # 分段传输附件，CLI 未读取输入时仍能立即响应取消。
    while child.poll() is None and not cancelled:
        writers = [] if child.stdin.closed else [child.stdin]
        readable, writable, _ = select.select([channel], writers, [], 0.2)
        if readable:
            cancelled = True
        elif writable:
            try:
                sent = os.write(child.stdin.fileno(), payload[:4096])
                payload = payload[sent:]
                if not payload:
                    child.stdin.close()
            except BrokenPipeError:
                child.stdin.close()
finally:
    if child.poll() is None:
        os.killpg(child.pid, signal.SIGTERM)
        try:
            child.wait(timeout=3)
        except subprocess.TimeoutExpired:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait()
    if cancelled:
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
print("DDN_CLAUDE_EXIT", file=sys.stderr, flush=True)
sys.exit(child.returncode)
`;
