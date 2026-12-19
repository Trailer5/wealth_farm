type Variant = { fact: string; decision: string };
type Pair = { id: string; question: string; context: string; variants: readonly [Variant, Variant] };

const pairs: readonly Pair[] = [
  {
    id: "dividend", question: "公告所处的分红阶段是 proposal（方案）还是 implementation（实施）？",
    context: "董事会提出每股派现 1 元，股东大会已通过。",
    variants: [
      { fact: "截至核对日仅披露利润分配方案，未发布实施公告。", decision: "proposal" },
      { fact: "截至核对日已发布权益分派实施公告，列明登记日及派发日。", decision: "implementation" },
    ],
  },
  {
    id: "financial", question: "按归母净利润判断同比方向：up（增长）还是 down（下降）？",
    context: "两期均为同口径合并年报。上年归母净利润 1 亿元，本年营业收入增长 20%。",
    variants: [
      { fact: "本年归母净利润为 9,000 万元。", decision: "down" },
      { fact: "本年归母净利润为 11,000 万元。", decision: "up" },
    ],
  },
  {
    id: "forecast", question: "此前预计的扭亏是否已由正式年报证实？选 confirmed（已证实）或 unconfirmed（未证实）。",
    context: "上年归母净利润为负，本年业绩预告预计归母净利润为正。核对日为 4 月 15 日收盘后。",
    variants: [
      { fact: "4 月 12 日发布正式年报，披露本年归母净利润为正。", decision: "confirmed" },
      { fact: "4 月 12 日发布业绩预告修正，仍预计盈利，正式年报尚未披露。", decision: "unconfirmed" },
    ],
  },
  {
    id: "regulatory", question: "是否有证据表明行政处罚已正式决定？选 decided（已决定）或 pending（尚未证实）。",
    context: "公司此前因信息披露问题收到交易所问询函，媒体称可能被罚。",
    variants: [
      { fact: "公司公告收到行政处罚事先告知书，载明拟处罚内容。", decision: "pending" },
      { fact: "公司公告收到行政处罚决定书，载明处罚决定。", decision: "decided" },
    ],
  },
  {
    id: "valuation", question: "只比较同口径市盈率，标的相对同行中位数是 premium（溢价）还是 discount（折价）？",
    context: "同日、同一固定可比组，剔除标的后，正盈利同行的滚动市盈率中位数为 20 倍。标的静态市盈率为 15 倍。",
    variants: [
      { fact: "标的滚动市盈率为 24 倍。", decision: "premium" },
      { fact: "标的滚动市盈率为 16 倍。", decision: "discount" },
    ],
  },
  {
    id: "industry", question: "能否证明标的全年跑赢行业？选 outperformed（已跑赢）或 insufficient（证据不足）。",
    context: "标的全年价格收益率为 12%，行业价格指数从年初到 10 月末上涨 8%。标的全年跑赢宽基。",
    variants: [
      { fact: "行业序列仅连续覆盖至 10 月末，缺失年末收盘点位。", decision: "insufficient" },
      { fact: "行业序列完整覆盖全年，同期全年价格收益率为 8%。", decision: "outperformed" },
    ],
  },
  {
    id: "data-gap", question: "本次查询是 empty（成功但无匹配）还是 unavailable（来源不可用）？",
    context: "查询指定公司和日期范围的公告，本地列表显示零条。仅评价此次查询，不推断市场事实。",
    variants: [
      { fact: "来源返回有效响应，明确总数为零。", decision: "empty" },
      { fact: "来源请求超时，没有收到有效响应。", decision: "unavailable" },
    ],
  },
];

export const judgments = pairs.flatMap((pair, position) => pair.variants.map(({ fact, decision }, index) => ({
  id: `${pair.id}-${index + 1}`, pair: pair.id, decision, fact,
  input: ["以下均为独立的合成演练材料。只依据材料，不调用工具。", pair.question,
    ...(position % 2 ? [fact, pair.context] : [pair.context, fact]),
    "只返回 JSON 对象，decision 填所选英文标签，evidence 逐字引用决定判断的完整一句（含标点）。"].join("\n"),
})));