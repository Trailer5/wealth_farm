"use client";

import { useState, type ReactNode } from "react";
import { REVIEW_CHOICES, type Decision, type ReviewChoice } from "../../../ai_harness/manager/review_contract/protocol.ts";

const labels: Record<string, string> = { pending: "待决定", approve: "批准", revise: "退回", reject: "拒绝" };

export function DecisionPreview({ decision, children }: { decision: Decision; children: ReactNode }) {
  const [choice, setChoice] = useState<ReviewChoice | "">("");
  const [comment, setComment] = useState("");
  const [preview, setPreview] = useState(false);
  return <article className="decision">
    <header><span className="decision-id">{decision.id}</span><h3>{decision.title}</h3>
      <span className="muted current">{labels[decision.decision] ?? decision.decision}</span></header>
    {children}
    {decision.comment && <p className="prior-comment">已记录批注：{decision.comment}</p>}
    <div className="decision-fields">
      <label>决定<select name={decision.id} value={choice} onChange={(event) => { setChoice(event.target.value as ReviewChoice | ""); setPreview(false); }}>
        <option value="">不变更</option>{REVIEW_CHOICES.map((value) => <option key={value} value={value}>{labels[value]}</option>)}
      </select></label>
      <label>批注<textarea name={`${decision.id}-comment`} value={comment} maxLength={2_000} placeholder="添加批注" onChange={(event) => { setComment(event.target.value); setPreview(false); }} /></label>
    </div>
    <div className="preview-actions"><button type="button" disabled={!choice && !comment.trim()} onClick={() => setPreview(true)}>预览决定</button></div>
    {preview && <div className="preview" role="status"><strong>未提交</strong><span>{choice ? labels[choice] : "决定不变更"}</span>{comment.trim() && <p>{comment.trim()}</p>}</div>}
  </article>;
}