import "server-only";
import { DEV_REVIEW_REPORTS } from "../../../ai_harness/manager/review_contract/fixtures.ts";
import {
  paginateReports, parseReviewRequest, parseReviewResponse, REVIEW_VERSION, reviewFailure,
  type GetReport, type ListReports, type ReviewResponse,
} from "../../../ai_harness/manager/review_contract/protocol.ts";

export type Scenario = "sample" | "empty" | "error";

export interface ReviewProvider {
  listReports(request: ListReports): Promise<ReviewResponse<"listReports">>;
  getReport(request: GetReport): Promise<ReviewResponse<"getReport">>;
}

export function fixtureProvider(scenario: Scenario): ReviewProvider {
  const reports = scenario === "empty" ? [] : DEV_REVIEW_REPORTS;
  const unavailable = () => reviewFailure("unavailable", "合成报告源暂不可用。");
  return {
    async listReports(request) {
      if (scenario === "error") return unavailable();
      const data = paginateReports(reports, request, (report) => [report.body, ...report.decisions.flatMap((decision) =>
        [decision.title, decision.detail, decision.proposal, decision.comment])].join("\n"));
      return { version: REVIEW_VERSION, ok: true, op: request.op, data };
    },
    async getReport(request) {
      if (scenario === "error") return unavailable();
      const data = reports.find(({ id }) => id === request.id);
      return data ? { version: REVIEW_VERSION, ok: true, op: request.op, data } : reviewFailure("not_found", "没有找到该报告。");
    },
  };
}

export function reviewReader(provider: ReviewProvider) {
  return {
    async list(input: unknown): Promise<ReviewResponse<"listReports">> {
      let request;
      try { request = parseReviewRequest(input); }
      catch { return reviewFailure("invalid_request", "筛选条件无效。"); }
      if (request.op !== "listReports") return reviewFailure("invalid_request", "仅支持报告列表读取。");
      try { return parseReviewResponse(await provider.listReports(request), request.op); }
      catch { return reviewFailure("unavailable", "报告列表暂不可用。"); }
    },
    async get(input: unknown): Promise<ReviewResponse<"getReport">> {
      let request;
      try { request = parseReviewRequest(input); }
      catch { return reviewFailure("invalid_request", "报告编号无效。"); }
      if (request.op !== "getReport") return reviewFailure("invalid_request", "仅支持报告详情读取。");
      try { return parseReviewResponse(await provider.getReport(request), request.op); }
      catch { return reviewFailure("unavailable", "报告详情暂不可用。"); }
    },
  };
}