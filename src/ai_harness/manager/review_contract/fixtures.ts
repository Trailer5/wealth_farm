import type { ReportDetail } from "./protocol.ts";

export const DEV_REVIEW_REPORTS: readonly ReportDetail[] = [
  {
    id: "R-20990112-003", title: "审阅索引与状态回读", status: "awaiting-review", updated: "2099-01-12T09:30:00.000Z", pendingDecisions: 2,
    revision: 1, tag: "0000000000000001",
    body: "## 摘要\n\n本次交付将审阅索引改为按报告状态读取。原有 Markdown 内容和只读回退路径保持不变。\n\n## 验证\n\n- 验证状态筛选与报告回读。\n- 模拟交接期间报告更新，不覆盖旧草稿。\n\n## 风险\n\n旧归档不在此次迁移范围内。",
    decisions: [
      { id: "D1", title: "采用只读索引", detail: "新索引只在报告列表读取时使用。详情与审计仍以原记录为准。", proposal: "批准读取路径，保留旧入口回退。", decision: "pending", comment: "" },
      { id: "D2", title: "暂缓归档迁移", detail: "历史归档尚未验证完整性。", proposal: "退回迁移提议，补齐校验后重新评估。", decision: "pending", comment: "" },
    ],
    tasks: [{ id: "T-0091", title: "检查筛选、回读与回退", status: "accepted", note: "已核对锁定提交上的离线用例。" }],
    evidence: [
      { decisionId: "D1", reference: "agent/dev-review-index", commit: "a1b2c3d4e5f60718293a4b5c6d7e8f9001020304", reviewTask: "T-0091", reviewRun: "dev-review-run", reason: null, files: ["fixtures/review-index.ts"] },
      { decisionId: "D2", reference: "归档迁移提议", commit: null, reviewTask: null, reviewRun: null, reason: "not_locked", files: [] },
    ],
  },
  {
    id: "R-20990111-002", title: "运行记录整理", status: "awaiting-review", updated: "2099-01-11T13:45:00.000Z", pendingDecisions: 1,
    revision: 1, tag: "0000000000000002", body: "## 摘要\n\n本轮仅涉及合成运行记录的保留策略。",
    decisions: [{ id: "D1", title: "保留最近的失败样本", detail: "旧样本只在归档副本中出现。", proposal: "先保留失败样本，用于后续复核。", decision: "pending", comment: "" }],
    tasks: [], evidence: [{ decisionId: "D1", reference: "保留策略", commit: null, reviewTask: null, reviewRun: null, reason: "no_deliverable", files: [] }],
  },
  {
    id: "R-20990110-001", title: "交接检查记录", status: "reviewed", updated: "2099-01-10T10:10:00.000Z", pendingDecisions: 0,
    revision: 2, tag: "0000000000000003", body: "## 摘要\n\n交接记录已在合成环境完成。",
    decisions: [{ id: "D1", title: "确认条目齐全", detail: "核对待审报告与验证记录。", proposal: "保留快照供回查。", decision: "approve", comment: "仅合成验收。" }],
    tasks: [], evidence: [{ decisionId: "D1", reference: "交接快照", commit: null, reviewTask: null, reviewRun: null, reason: "no_audit", files: [] }],
  },
];