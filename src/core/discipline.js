/**
 * 独立风控与交易纪律监督模块（独立于 AI 评分，拥有最高否决权）
 * 参考 Vibe AStock/risk.ts 并修复：
 *  1) 未标注交易单独归类，严禁混入 costOfIndiscipline 归因计算
 *  2) 显式展示标签覆盖率（tagCoveragePct）
 *  3) 结合 10 天交易纪律卡，对计划外加仓、超额做T、情绪冲动进行硬核拦截提示
 */
import { round2 } from './fees.js';

export const DEFAULT_DISCIPLINE_RULES = Object.freeze({
  forbidUnplannedAdd: true,         // 禁止计划外补仓
  maxDailyTPerStock: 1,             // 单股每日最多尝试 1 轮做 T
  maxTPositionRatio: 0.25,          // 单次做 T 不超过底仓 25%（默认建议 ~20%）
  cooldownMinutes: 10,              // 冲动交易强制冷静 10 分钟
  stopAfterViolationToday: true,    // 当天出现 1 次违规后停止当日临时交易
  trainingMode10Days: true,         // 10 天纪律训练模式（重点观察标的只模拟做T）
});

/**
 * 下单前独立纪律审查（任何高分 AI 信号都不能绕过此规则检查）
 */
export function evaluateOrderDiscipline({
  order,            // { code, name, side: 'buy'|'sell', shares, price, isTBuyback?: boolean }
  holding,          // { code, name, shares, availableShares, costPrice, fundamentalRisk }
  plans = [],       // 当日盘前计划列表
  todayOrders = [], // 当日已发委托/成交（含撤单和未成交）
  rules = DEFAULT_DISCIPLINE_RULES,
}) {
  const violations = [];
  const warnings = [];
  const nowIso = new Date().toISOString();

  const matchingPlan = plans.find(
    (p) => p.code === order.code && p.status === 'active' && p.allowedSides.includes(order.side)
  );

  // 1. 盘前计划检查
  const isPlanned = Boolean(matchingPlan);
  if (!isPlanned) {
    violations.push({
      code: 'UNPLANNED_ORDER',
      message: `未在盘前计划中找到 ${order.name}(${order.code}) 的「${order.side === 'buy' ? '买入' : '卖出'}」安排，属于计划外交易。`,
    });
  }

  // 2. 禁止计划外加仓（尤其针对重点观察标的等浮亏持仓）
  const isIncreasingPosition = order.side === 'buy' && !order.isTBuyback;
  if (isIncreasingPosition && rules.forbidUnplannedAdd && !isPlanned) {
    violations.push({
      code: 'FORBID_UNPLANNED_ADD',
      message: `禁止计划外补仓！拟买入 ${order.shares} 股将使持仓从 ${holding?.shares || 0} 股增至 ${(holding?.shares || 0) + order.shares} 股，可能把做 T 变成被动补仓。`,
    });
  }

  // 3. 当日是否已有违规记录
  const todayViolations = todayOrders.filter((o) => o.planTag === 'unplanned');
  if (rules.stopAfterViolationToday && todayViolations.length > 0 && !isPlanned) {
    violations.push({
      code: 'DAILY_VIOLATION_LOCK',
      message: `今日已存在 ${todayViolations.length} 笔计划外委托，触发「停止当日临时交易」规则，严禁通过下一笔把亏损赚回来。`,
    });
  }

  // 4. 单次做 T 数量上限检查
  if (holding && holding.shares > 0) {
    const maxAllowedShares = Math.max(100, Math.floor((holding.shares * rules.maxTPositionRatio) / 100) * 100);
    if (order.shares > maxAllowedShares && (!matchingPlan || order.shares > matchingPlan.maxShares)) {
      violations.push({
        code: 'EXCEED_MAX_T_SHARES',
        message: `拟操作 ${order.shares} 股超过单次风控上限（底仓 ${holding.shares} 股的 ${Math.round(rules.maxTPositionRatio * 100)}% ≈ ${maxAllowedShares} 股）。`,
      });
    }
    if (order.side === 'sell' && order.shares > (holding.availableShares ?? holding.shares)) {
      violations.push({
        code: 'EXCEED_AVAILABLE_SHARES',
        message: `拟卖出 ${order.shares} 股超过今日可卖股数（${holding.availableShares ?? holding.shares} 股，A股 T+1 限制）。`,
      });
    }
  }

  // 5. 单股每日操作次数限制
  const stockTodayCount = todayOrders.filter((o) => o.code === order.code && o.side === order.side).length;
  if (stockTodayCount >= rules.maxDailyTPerStock) {
    violations.push({
      code: 'EXCEED_DAILY_COUNT',
      message: `${order.name} 今日已执行同向操作 ${stockTodayCount} 次，达到单日上限（${rules.maxDailyTPerStock} 次），禁止频繁做 T。`,
    });
  }

  // 6. 10 天纪律训练期提醒
  if (rules.trainingMode10Days && (order.code === '601318' || order.code === '000001')) {
    warnings.push('当前处于「10 天交易纪律训练期」：重点观察标的建议仅做模拟记录，不发实盘临时委托。');
  }

  const passed = violations.length === 0;
  return {
    checkedAt: nowIso,
    passed,
    isPlanned,
    isIncreasingPosition,
    statusLabel: passed ? '符合交易纪律（可按计划执行）' : '不符合交易纪律（建议立即暂停并冷静 10 分钟）',
    cooldownMinutes: passed ? 0 : rules.cooldownMinutes,
    violations,
    warnings,
    matchedPlanId: matchingPlan?.id || null,
  };
}

/**
 * 交易纪律归因统计（修正 Vibe AStock 把未标注交易混入 cost_of_indiscipline 的问题）
 * 每条记录需包含: { pnl: number, planTag: 'planned' | 'unplanned' | 'untagged', status?: 'filled'|'cancelled'|'unfilled' }
 */
export function computeDisciplineAttribution(records = []) {
  const groups = {
    planned: { count: 0, wins: 0, pnl: 0 },
    unplanned: { count: 0, wins: 0, pnl: 0 },
    untagged: { count: 0, wins: 0, pnl: 0 },
  };

  let cancelledOrUnfilledUnplanned = 0;

  for (const r of records) {
    const tag = r.planTag === 'planned' || r.planTag === 'unplanned' ? r.planTag : 'untagged';
    groups[tag].count += 1;
    const pnl = Number(r.pnl) || 0;
    groups[tag].pnl = round2(groups[tag].pnl + pnl);
    if (pnl > 0) groups[tag].wins += 1;
    if (tag === 'unplanned' && (r.status === 'cancelled' || r.status === 'unfilled')) {
      cancelledOrUnfilledUnplanned += 1;
    }
  }

  const totalCount = records.length;
  const taggedCount = groups.planned.count + groups.unplanned.count;
  const tagCoveragePct = totalCount > 0 ? round2((taggedCount / totalCount) * 100) : 100;
  const complianceRatePct = taggedCount > 0 ? round2((groups.planned.count / taggedCount) * 100) : 100;

  // 关键修正：只计算已明确标注为计划外（unplanned）的净盈亏影响，绝不把 untagged 混进来！
  const costOfIndiscipline = round2(groups.unplanned.pnl);
  const totalTaggedPnl = round2(groups.planned.pnl + groups.unplanned.pnl);
  const totalAllPnl = round2(totalTaggedPnl + groups.untagged.pnl);

  return {
    totalCount,
    taggedCount,
    tagCoveragePct,
    complianceRatePct,
    groups,
    costOfIndiscipline,
    totalTaggedPnl,
    totalAllPnl,
    cancelledOrUnfilledUnplanned,
    note: '已将未标注交易单列统计，纪律违规成本仅核算明确标注为「计划外」的交易。',
  };
}
