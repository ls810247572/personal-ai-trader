/**
 * 每日收盘自动复盘引擎 & 明日盘前计划草案生成器
 * 生成结构化 JSON 与本地 Markdown 复盘报告（reports/YYYY-MM-DD-复盘报告.md）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { calculateRoundTripT, DEFAULT_FEE_CONFIG, round2 } from './fees.js';
import { buildIntradayTPayload } from './signals.js';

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

/**
 * 单只标的近 5~10 日分时做 T 信号真实胜率自动复盘（严格零未来函数）
 * 输入：真实 5 分钟历史 K 线，按交易日分组后逐日独立运行分时引擎，核验每个信号发出后 30 分钟与当日收盘的真实盈亏。
 */
export function scoreSingleStockIntradaySignals({ holding, bars5m = [], feeConfig = DEFAULT_FEE_CONFIG }) {
  const byDate = new Map();
  for (const b of bars5m) {
    if (!b || !b.date || !Number.isFinite(b.close) || b.close <= 0) continue;
    if (!byDate.has(b.date)) byDate.set(b.date, []);
    byDate.get(b.date).push(b);
  }
  const dates = [...byDate.keys()].sort().slice(-10);
  let daysEvaluated = 0;
  let signalCount = 0;
  let sellCount = 0;
  let buyCount = 0;
  let hit30m = 0;
  let hitClose = 0;
  let totalGrossEdgePct = 0;
  let totalEstNetPnl = 0;
  const recentSignals = [];

  for (let dIdx = 0; dIdx < dates.length; dIdx++) {
    const dt = dates[dIdx];
    const dayRaw = byDate.get(dt);
    if (!dayRaw || dayRaw.length < 18) continue;
    daysEvaluated += 1;

    const prevDay = dIdx > 0 ? byDate.get(dates[dIdx - 1]) : null;
    const prevClose = prevDay?.length ? prevDay[prevDay.length - 1].close : dayRaw[0].open || dayRaw[0].close;

    // 逐根累计真实 VWAP（绝不前视）
    let cumPV = 0;
    let cumVol = 0;
    const dayBars = dayRaw.map((b) => {
      const v = Math.max(1, b.volume || 100);
      const tp = b.amount > 0 && b.volume > 0 ? b.amount / (b.volume * 100) : (b.high + b.low + b.close) / 3;
      const effP = Number.isFinite(tp) && tp > 0 && Math.abs(tp - b.close) / b.close < 0.12 ? tp : b.close;
      cumPV += effP * v;
      cumVol += v;
      return { ...b, vwap: Number((cumPV / cumVol).toFixed(4)) };
    });

    const pay = buildIntradayTPayload({
      holding,
      bars: dayBars,
      prevClose,
      feeConfig,
    });

    const closePrice = dayBars[dayBars.length - 1].close;
    const shares = pay.suggestShares || 300;

    for (const m of pay.markers || []) {
      if (m.narrow) continue; // 仅统计实战级非窄幅信号
      const idx = Math.max(0, Math.min(dayBars.length - 1, m.index));
      const idx30 = Math.min(dayBars.length - 1, idx + 6); // 6 根 5 分钟线 = 30 分钟后
      const price30 = dayBars[idx30].close;

      const isSell = m.type === 'S';
      const win30 = isSell ? price30 < m.price : price30 > m.price;
      const winClose = isSell ? closePrice < m.price : closePrice > m.price;
      const edgePct = isSell ? ((m.price - closePrice) / m.price) * 100 : ((closePrice - m.price) / m.price) * 100;

      const trip = calculateRoundTripT({
        sellPrice: isSell ? m.price : closePrice,
        buyPrice: isSell ? closePrice : m.price,
        shares,
        baseShares: holding.shares || 300,
        costPrice: holding.costPrice || m.price,
        feeConfig,
        useSlippage: false,
      });

      signalCount += 1;
      if (isSell) sellCount += 1;
      else buyCount += 1;
      if (win30) hit30m += 1;
      if (winClose) hitClose += 1;
      totalGrossEdgePct += edgePct;
      totalEstNetPnl += trip.netProfit;

      recentSignals.push({
        date: dt,
        time: m.time,
        type: m.type,
        price: m.price,
        price30: round2(price30),
        closePrice: round2(closePrice),
        win30,
        winClose,
        netPnl: trip.netProfit,
      });
    }
  }

  const winRate30mPct = signalCount > 0 ? round2((hit30m / signalCount) * 100) : null;
  const winRateClosePct = signalCount > 0 ? round2((hitClose / signalCount) * 100) : null;
  const avgGrossEdgePct = signalCount > 0 ? round2(totalGrossEdgePct / signalCount) : 0;
  totalEstNetPnl = round2(totalEstNetPnl);

  let verdict = '⚖️ 中性可做 · 精选信号';
  let verdictTone = 'warn';
  if (signalCount === 0) {
    verdict = '⚪ 窄幅无高胜率信号 · 建议观望';
    verdictTone = 'info';
  } else if (winRate30mPct >= 60 && totalEstNetPnl > 0) {
    verdict = '🌟 优质做T标的 · 胜率与净赚双优';
    verdictTone = 'ok';
  } else if ((winRate30mPct !== null && winRate30mPct < 45) || totalEstNetPnl < -15) {
    verdict = '🚫 胜率偏低 / 扣费倒亏 · 建议停T';
    verdictTone = 'danger';
  }

  return {
    code: holding.code,
    name: holding.name,
    daysEvaluated,
    signalCount,
    sellCount,
    buyCount,
    hit30m,
    winRate30mPct,
    hitClose,
    winRateClosePct,
    avgGrossEdgePct,
    totalEstNetPnl,
    verdict,
    verdictTone,
    recentSignals: recentSignals.slice(-6).reverse(),
  };
}

export async function evaluateIntradaySignalScorecard({ holdings = [], fetchKlinesFn, feeConfig = DEFAULT_FEE_CONFIG }) {
  const settled = await Promise.allSettled(
    holdings.map(async (h) => {
      const kRes = await fetchKlinesFn(h.code, '5m', 480);
      return scoreSingleStockIntradaySignals({ holding: h, bars5m: kRes?.bars || [], feeConfig });
    })
  );
  const items = settled.filter((r) => r.status === 'fulfilled' && r.value).map((r) => r.value);
  items.sort((a, b) => (b.totalEstNetPnl || -9999) - (a.totalEstNetPnl || -9999));

  const totalSignals = items.reduce((s, x) => s + x.signalCount, 0);
  const totalHit30m = items.reduce((s, x) => s + x.hit30m, 0);
  const totalHitClose = items.reduce((s, x) => s + x.hitClose, 0);
  const totalNetPnl = round2(items.reduce((s, x) => s + x.totalEstNetPnl, 0));

  return {
    generatedAt: new Date().toISOString(),
    stockCount: items.length,
    totalSignals,
    overallWinRate30mPct: totalSignals > 0 ? round2((totalHit30m / totalSignals) * 100) : null,
    overallWinRateClosePct: totalSignals > 0 ? round2((totalHitClose / totalSignals) * 100) : null,
    totalNetPnl,
    recommendedCodes: items.filter((x) => x.verdictTone === 'ok').map((x) => `${x.name}(${x.code})`),
    stopTCodes: items.filter((x) => x.verdictTone === 'danger').map((x) => `${x.name}(${x.code})`),
    items,
  };
}
