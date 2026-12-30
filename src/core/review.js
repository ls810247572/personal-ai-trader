/**
 * 每日收盘自动复盘引擎 & 明日盘前计划草案生成器
 * 生成结构化 JSON 与本地 Markdown 复盘报告（reports/YYYY-MM-DD-复盘报告.md）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { round2 } from './fees.js';

const REVIEW_MODULE_DIR = import.meta.url ? path.dirname(fileURLToPath(import.meta.url)) : process.cwd();
const IS_SERVERLESS = Boolean(process.env.VERCEL || process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME);
export const REPORTS_DIR = IS_SERVERLESS
  ? '/tmp/personal-ai-trader-reports'
  : path.resolve(REVIEW_MODULE_DIR, '../../reports');

export function generateDailyReview(dashboardView) {
  const dateStr = new Date().toISOString().slice(0, 10);
  const { summary, holdings, analyses, attribution, journal, challenge10Days, routingStats, simulation } = dashboardView;

  const todayTrades = journal.filter((j) => j.date === dateStr);
  const todayFees = round2(todayTrades.reduce((acc, t) => acc + (Number(t.fee) || 0), 0));
  const todayActivePnl = round2(todayTrades.reduce((acc, t) => acc + (Number(t.pnl) || 0), 0));
  const todayUnplanned = todayTrades.filter((t) => t.planTag === 'unplanned');

  const focusHoldings = holdings.filter((h) => h.focusT);
  const completedChallengeDays = challenge10Days.filter((d) => d.completed);
  const zeroViolationDays = completedChallengeDays.filter((d) => d.unplannedOrderCount === 0).length;

  // 自动生成明日盘前计划草案（保守风控导向）
  const tomorrowDrafts = focusHoldings.map((h) => {
    const snap = analyses.find((a) => a.code === h.code);
    const isJst = h.code === '601318';
    return {
      code: h.code,
      name: h.name,
      currentPrice: h.currentPrice,
      costPrice: h.costPrice,
      suggestedMode: isJst ? '跨日波段（反弹+3.5%减仓 / 回落-3%企稳买回）' : '低频反T（不追高回补，严控手续费占比）',
      maxShares: 300,
      triggerDraft: isJst
        ? `现价 ${h.currentPrice} 元，10天纪律期内严禁临时补仓；仅反弹超 +3.5% 且板块配合时观察减仓 300 股。`
        : `现价 ${h.currentPrice} 元，仅当盘中脉冲偏离 VWAP +1.2% 以上且放量滞涨时观察反 T 卖出 300 股。`,
      invalidationDraft: snap?.invalidation || '放量突破关键压力位时取消反T，绝不追高回补。',
    };
  });

  const activeVerdict =
    todayTrades.length === 0
      ? '今日空操作（符合“无足够价差不硬做”纪律，0 手续费损耗）。'
      : todayActivePnl > 0
        ? `今日主动交易 ${todayTrades.length} 笔，扣费后净增厚 +${todayActivePnl} 元（总费用 ¥${todayFees}）。`
        : `今日主动交易 ${todayTrades.length} 笔，扣费后净贡献 ${todayActivePnl} 元（总费用 ¥${todayFees}），低于“全天持股不动”。`;

  const disciplineVerdict =
    todayUnplanned.length === 0
      ? '今日计划外委托 0 笔，交易纪律执行达标！'
      : `今日出现 ${todayUnplanned.length} 笔计划外操作，请按 10 天纪律卡记录触发冲动的原因与明日改进动作。`;

  const markdown = [
    `# 个人 AI 交易助手 · 每日复盘报告（${dateStr}）`,
    ``,
    `> 行情模式：${simulation.dataMode === 'live' ? `真实行情（${simulation.liveSource || '多源'}）` : `模拟情景（${simulation.scenarioId}）`} · 生成时间：${new Date().toLocaleString('zh-CN')}`,
    ``,
    `## 一、账户整体快照`,
    `- **总资产**：¥${summary.totalAssets.toFixed(2)}（股票 ${summary.stockPct}% / 可用现金 ¥${summary.cash.toFixed(2)}，占 ${summary.cashPct}%）`,
    `- **持仓浮亏/浮盈**：${summary.totalHoldingPnl >= 0 ? '+' : ''}${summary.totalHoldingPnl.toFixed(2)} 元（${summary.totalHoldingPnlPct}%）`,
    `- **含此前落袋 1 万累计净盈亏**：${summary.netAccountPnl >= 0 ? '+' : ''}${summary.netAccountPnl.toFixed(2)} 元`,
    ``,
    `## 二、今日主动交易 vs 持股不动`,
    `- ${activeVerdict}`,
    `- C 方案三层分流统计：Layer 1 本地零成本拦截 ${routingStats.layer1Count} 次 / Layer 2 轻量模型 ${routingStats.layer2Count} 次 / Layer 3 强模型 ${routingStats.layer3Count} 次（预估总成本 ¥${routingStats.estTotalCostYuan.toFixed(2)}）`,
    ``,
    `## 三、交易纪律审计（未标注单列口径）`,
    `- **结论**：${disciplineVerdict}`,
    `- **历史纪律执行率**：${attribution.complianceRatePct}%（标签覆盖率 ${attribution.tagCoveragePct}%）`,
    `- **计划内净盈亏**：${attribution.groups.planned.pnl} 元 ｜ **计划外违规成本**：${attribution.costOfIndiscipline} 元 ｜ **未标注单列**：${attribution.groups.untagged.pnl} 元`,
    `- **10 天纪律卡进度**：已记录 ${completedChallengeDays.length}/10 天，其中零违规达标 ${zeroViolationDays} 天`,
    ``,
    `## 四、重点持仓与明日盘前计划草案`,
    ...tomorrowDrafts.map(
      (d) =>
        `### ${d.name}（${d.code}）｜现价 ${d.currentPrice} / 成本 ${d.costPrice}\n- **建议策略**：${d.suggestedMode}（上限 ${d.maxShares} 股）\n- **触发草案**：${d.triggerDraft}\n- **失效条件**：${d.invalidationDraft}`
    ),
    ``,
    `---`,
    `*本报告仅供本地复盘与纪律监督，所有实盘委托需由本人在东方财富端确认。*`,
  ].join('\n');

  return {
    date: dateStr,
    generatedAt: new Date().toISOString(),
    todayTradeCount: todayTrades.length,
    todayFees,
    todayActivePnl,
    todayUnplannedCount: todayUnplanned.length,
    activeVerdict,
    disciplineVerdict,
    tomorrowDrafts,
    markdown,
  };
}

export function saveReviewReport(review) {
  if (!fs.existsSync(REPORTS_DIR)) {
    fs.mkdirSync(REPORTS_DIR, { recursive: true });
  }
  const filePath = path.join(REPORTS_DIR, `${review.date}-复盘报告.md`);
  fs.writeFileSync(filePath, review.markdown, 'utf8');
  return filePath;
}
