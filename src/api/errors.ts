export type ErrorContext = "auth" | "page" | "generic";

export class FlowUsApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId?: string;

  constructor(status: number, code: string, message: string, requestId?: string) {
    super(message);
    this.name = "FlowUsApiError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

export function redactSecret(text: string, secret: string): string {
  if (!secret || secret.length < 6 || !text.includes(secret)) return text;
  return text.split(secret).join("***");
}

export function explainFlowUsError(status: number, code: string, message: string, context: ErrorContext): string {
  if (status === 0 || code === "network") {
    return "网络请求失败，无法连接 api.flowus.cn。请检查网络后重试。";
  }
  if (status === 401 || code === "unauthorized") {
    return "授权码无效、已过期或缺失。请到 FlowUs 开发者中心重新复制「机器人授权码」，并粘贴到插件设置中。";
  }
  if (status === 429 || code === "rate_limited") {
    return "请求过于频繁（429 rate_limited）。已按 Retry-After 退避后仍然被限流，同步已停止。请稍后再试。";
  }
  if (status === 503 || code === "service_unavailable") {
    return "FlowUs 服务暂时不可用（503）。请稍后再同步。";
  }
  if (status === 403 || code === "forbidden") {
    if (isScopeMessage(message)) {
      return "机器人权限不足。请在开发者中心只勾选「读取内容」（需要 pages.read 与 blocks.read；多维表还需要 databases.read）。";
    }
    if (context === "auth" || isFreePlanMessage(message)) {
      return "当前空间是个人免费版或团队免费版，FlowUs 开放接口只对付费空间开放。请升级空间计划后再同步。";
    }
    if (context === "page" || isPagePermissionMessage(message)) {
      return "机器人没有访问指定页面的权限。授权按页面生效，只把页面移入空间并不会自动授权，请在应用插件里勾选要同步的页面。";
    }
    return "请求被拒绝（403）。若空间仍是免费版，请先升级；否则请确认机器人已被授权访问这些页面。";
  }
  if (status === 404 || code === "not_found") {
    return "FlowUs 里找不到对应页面或数据库（404）。它可能已删除，或机器人未被授权。";
  }
  return `FlowUs 请求失败（HTTP ${status || "未知"}${code ? ` ${code}` : ""}）。请稍后重试。`;
}

export const EXPORT_DISABLED_MESSAGE =
  "空间已禁止导出（export_disabled）。请在 FlowUs 空间设置中允许导出后，再同步 Markdown。";

export const MISSING_READ_SCOPE_MESSAGE =
  "当前授权不能读取内容。请编辑应用插件，只勾选「读取内容」，保存后重新复制机器人授权码。";

export const MISSING_TOKEN_MESSAGE = "请先在插件设置中填写 FlowUs「机器人授权码」。";

function isFreePlanMessage(message: string): boolean {
  return /免费|free\s*plan|personal_free|team_free|plan[_\s-]*free|not\s+a\s+paid/i.test(message);
}

function isPagePermissionMessage(message: string): boolean {
  return /没有访问|无权|permission|not\s+authorized|no\s+access|access\s+denied/i.test(message);
}

function isScopeMessage(message: string): boolean {
  return /scope|pages\.read|blocks\.read|databases\.read|missing\s+capability/i.test(message);
}
