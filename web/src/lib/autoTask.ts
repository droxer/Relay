import type { UserAgent, WorkflowStep } from "../types.js";
import { isUserAgentRoutable } from "./agentDisplayNames.ts";

type Role = NonNullable<UserAgent["defaultRole"]>;
const specialties: [RegExp, Role[]][] = [
  [/前端|页面|頁面|按钮|按鈕|文案|样式|樣式|\b(frontend|css|ui|button|layout|copy)\b/i, ["frontend_engineer", "designer"]],
  [/后端|後端|权限|權限|登录|登入|数据库|資料庫|执行|執行|运行|運行|接口|\b(backend|api|permissions?|login|database|server|scheduler|execution)\b/i, ["backend_engineer"]],
  [/文档|文件撰写|文件撰寫|文檔|\b(docs?|readme|documentation)\b/i, ["writer"]],
  [/调研|調研|研究|\bresearch\b/i, ["researcher"]],
  [/测试|測試|\btests?\b/i, ["tester"]],
  [/修复|修復|\b(fix|bug)\b/i, ["fixer"]],
];
const sensitive = /删除|刪除|权限|權限|认证|認證|迁移|遷移|支付|并发|並行|安全|\b(delet\w*|permissions?|auth|authentication|authorization|migration|payments?|security|concurrency)\b/i;
const review = /审查|審查|复核|複核|\breview\b/i;

const skipReviewZh = /(?:不需要|不必|不要|不用|无需|無需|跳过|跳過|免去|不做)(?:独立|獨立|代码|程式碼|人工|再次|再|\s)*(?:复核|複核|审查|審查|review)/i;
const skipReviewEn = /\b(?:(?:no(?: need (?:for|to))?|without|skip|do not|don['’]t)\s+(?:(?:a|the|independent|code|peer)\s+)*review|review (?:is )?not (?:needed|required))\b/i;
const onlyReview = /(?:只|仅|僅)(?:需要|需|做)?\s*(?:复核|複核|审查|審查|review)|\b(?:only review|review only|just review)\b/i;
const reviewRoles: Role[] = ["reviewer", "security", "tester"];

export function recommendTask(text: string, agents: UserAgent[]) {
  const available = agents.filter(isUserAgentRoutable)
    .sort((a, b) => Number(a.availability !== "ready") - Number(b.availability !== "ready"));
  const unassigned = { agents: [] as UserAgent[], missingReviewer: false };
  if (!text.trim() || !available.length) return unassigned;
  const roles = specialties.flatMap(([match, matches]) => match.test(text) ? matches : []);
  const find = (order: Role[], exclude?: UserAgent) => order
    .map(role => available.find(agent => agent.id !== exclude?.id && agent.defaultRole === role))
    .find(Boolean);
  const optedOut = skipReviewZh.test(text) || skipReviewEn.test(text);
  const wantsReview = !optedOut && review.test(text);
  const reviewOnly = wantsReview && (onlyReview.test(text)
    || !/开发|開發|实现|實作|修复|修復|修改|检查后|\b(implement|fix|build|then)\b/i.test(text));
  const primary = find(reviewOnly ? reviewRoles : [...roles, "fullstack_engineer", "implementer"]);
  if (!primary) return unassigned;
  const needsReview = !optedOut && !reviewOnly && (sensitive.test(text) || wantsReview);
  const reviewer = needsReview ? find(reviewRoles, primary) : undefined;
  return { agents: reviewer ? [primary, reviewer] : [primary], missingReviewer: needsReview && !reviewer };
}

export function taskStep(agent: UserAgent, instructions: string, index: number): WorkflowStep {
  return { id: `step-${index + 1}`, name: agent.displayName.slice(0, 200), agentId: agent.id,
    instructions, acceptanceCriteria: [], requiresApproval: false };
}
