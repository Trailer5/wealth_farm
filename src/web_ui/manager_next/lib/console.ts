import { parseReviewResponse, REVIEW_VERSION, type ReviewRequest, type ResultData } from "../../../ai_harness/manager/review_contract/protocol.ts";

export async function send<Op extends ReviewRequest["op"]>(op: Op, fields: Omit<Extract<ReviewRequest, { op: Op }>, "version" | "op">): Promise<ResultData[Op]> {
  const response = await fetch("/api/review", { method: "POST", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ version: REVIEW_VERSION, op, ...fields }) });
  if (response.status === 403) throw new Error("请求来源被拒绝。");
  const result = parseReviewResponse(await response.json(), op);
  if (!result.ok) throw new Error(result.error.code === "conflict" ? "报告已更新。请保留你的意见，刷新后重新核对。" : result.error.message);
  return result.data;
}