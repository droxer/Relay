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
const review = /审查|審查|复核|複核|评审|評審|\breview\b/i;
const keepReview = /(?:不要|不能|不得|不可|不允许|不允許)\s*(?:跳过|跳過|省略)|\b(?:do not|don['’]t|never|must not) skip\b/i;
const skipReviewZh = /(?:不需要|不必|不要|不用|无需|無需|跳过|跳過|免去|不做)\s*(?:(?:进行|進行|独立|獨立|代码|程式碼|人工|再次|再)\s*)*(?:复核|複核|审查|審查|评审|評審|review)/i;
const skipReviewEn = /\b(?:(?:no(?: need (?:for|to))?|without|skip|do not|don['’]t)\s+(?:(?:a|the|independent|code|peer)\s+)*review|review (?:is )?not (?:needed|required))\b/i;
const onlyReview = /(?:只|仅|僅)(?:需要|需|做|进行|進行)?\s*(?:代码|程式碼|独立|獨立)?\s*(?:复核|複核|审查|審查|评审|評審|review)|\b(?:(?:only|just) (?:do )?(?:a )?(?:code )?review|review only)\b/i;
const implementation = /开发|開發|实现|實作|修复|修復|修改|重构|重構|更新|添加|新增|删除|刪除|调整|調整|优化|優化|迁移|遷移|编写|撰写|\b(implement|fix|build|update|refactor|change|add|remove|delete|write|create|migrate)\b/i;
const reviewRoles: Role[] = ["reviewer", "security", "tester"];
const documentation = /(?:写|撰寫|更新|补充|修改|完善)\s*(?:技术|技術|API)?\s*(?:文档|文檔|文件|README)|\b(?:write|update|edit) (?:the )?(?:docs?|documentation|readme)\b/i;

export function reviewIntent(text: string) {
  if ((skipReviewZh.test(text) || skipReviewEn.test(text)) && !keepReview.test(text)) return "skip";
  const index = text.search(review);
  if (index < 0) return "none";
  // A change mentioned after "review" is usually the subject of the review.
  if (onlyReview.test(text)) return "only";
  const before = text.slice(0, index);
  if (/(?:不要|不用|无需|無需|禁止)\s*(?:修改|修复|修復|改动|改動)|\b(?:do not|don['’]t|no) (?:modify|change|fix|changes)\b/i.test(before)) return "only";
  const followUpWork = /(?:然后|然後|接着|接著|并|並|\bthen\b)\s*(?:再)?(?:修复|修復|修改|fix|implement|update)/i.test(text.slice(index));
  return implementation.test(before) || followUpWork ? "required" : "only";
}

function taskRoles(text: string): Role[] {
  if (documentation.test(text)) return ["writer"];
  const roles = specialties.flatMap(([match, matches]) => match.test(text) ? matches : []);
  if (/后端|後端|\bbackend\b/i.test(text)) return ["backend_engineer", ...roles];
  return roles;
}

export function recommendTask(text: string, agents: UserAgent[], intent = reviewIntent(text)) {
  const available = agents.filter(isUserAgentRoutable)
    .sort((a, b) => Number(a.availability !== "ready") - Number(b.availability !== "ready"));
  const unassigned = { agents: [] as UserAgent[], missingReviewer: false };
  if (!text.trim() || !available.length) return unassigned;
  const find = (order: Role[], exclude?: UserAgent) => order
    .map(role => available.find(agent => agent.id !== exclude?.id && agent.defaultRole === role))
    .find(Boolean);
  const primary = find(intent === "only" ? reviewRoles : [...taskRoles(text), "fullstack_engineer", "implementer"]);
  if (!primary) return unassigned;
  const needsReview = intent === "required" || (intent === "none" && !documentation.test(text) && sensitive.test(text));
  const reviewer = needsReview ? find(reviewRoles, primary) : undefined;
  return { agents: reviewer ? [primary, reviewer] : [primary], missingReviewer: needsReview && !reviewer };
}

export function taskStep(agent: UserAgent, instructions: string, index: number): WorkflowStep {
  return { id: `step-${index + 1}`, name: agent.displayName.slice(0, 200), agentId: agent.id,
    instructions, acceptanceCriteria: [], requiresApproval: false };
}
