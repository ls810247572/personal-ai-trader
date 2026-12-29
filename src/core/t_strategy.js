/**
 * A 股底仓做 T 分钟级回测与多策略对照引擎
 * 参考 ashare-strategy-lab/t_strategy.py 并修复“14:55 强制高价回补”痛点：
 * 在同一组分钟 K 线、相同底仓、相同费率下并行对比 4 种策略：
 *  1) fixed_pct_force_close : 对照组（原版固定百分比 + 14:55 强制回补）
 *  2) fixed_pct_no_chase    : 改良版（固定百分比，不追高强制回补，未回补按实际剩余股数计价）
 *  3) vwap_volume_t         : VWAP 均价偏离 + 量价滞涨反 T（不追高回补）
 *  4) buy_and_hold          : 基准对照组（持股不动）
 */
import { calculateTradeFee, DEFAULT_FEE_CONFIG, round2, round4 } from './fees.js';

function isTradableTime(timeStr, startTime = '09:45') {
  return timeStr >= startTime && timeStr <= '14:55';
}

function runSingleStrategy({
  strategyId,
  name,
  bars,
  baseShares,
  tShares,
  initialCash = 0,
  upTriggerPct = 1.0,
  downTriggerPct = 1.0,
  forceCloseTime = '14:55',
  feeConfig = DEFAULT_FEE_CONFIG,
}) {
  let shares = baseShares;
  let cash = initialCash;
  let soldToday = false;
  let boughtBackToday = false;
  let sellExecPrice = null;
  let totalFees = 0;
  let tradeCount = 0;
  let unclosedCount = 0;
  let peakEquity = -Infinity;
  let maxDrawdownPct = 0;
  const trades = [];
  const equityCurve = [];

  const prevClose = bars.length ? bars[0].open : 1;
  const limitUp = round2(prevClose * 1.1);
  const limitDown = round2(prevClose * 0.9);

  let cumPV = 0;
  let cumVol = 0;

  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    const typical = (bar.high + bar.low + bar.close) / 3;
    cumPV += typical * bar.volume;
    cumVol += bar.volume;
    const vwap = cumVol > 0 ? cumPV / cumVol : bar.close;

    const isLimitUp = bar.close >= limitUp - 0.001;
    const isLimitDown = bar.close <= limitDown + 0.001;

    if (strategyId !== 'buy_and_hold' && isTradableTime(bar.time)) {
      // 1) 反 T 卖出条件（利用原有可卖底仓，满足 T+1）
      if (!soldToday && shares >= tShares && !isLimitDown) {
        let shouldSell = false;
        let reason = '';
        const upFromOpenPct = ((bar.close - prevClose) / prevClose) * 100;
        const vwapDevPct = ((bar.close - vwap) / vwap) * 100;

        if (strategyId === 'fixed_pct_force_close' || strategyId === 'fixed_pct_no_chase') {
          if (upFromOpenPct >= upTriggerPct) {
            shouldSell = true;
            reason = `涨幅达 ${round2(upFromOpenPct)}% >= ${upTriggerPct}%`;
          }
        } else if (strategyId === 'vwap_volume_t') {
          const prevBar = i > 0 ? bars[i - 1] : bar;
          const losingMomentum = bar.close < bar.high && bar.close <= prevBar.close;
          if (vwapDevPct >= Math.max(0.8, upTriggerPct * 0.8) && losingMomentum) {
            shouldSell = true;
            reason = `偏离VWAP +${round2(vwapDevPct)}% 且冲高回落`;
          }
        }

        if (shouldSell) {
          const fee = calculateTradeFee('sell', bar.close, tShares, feeConfig, { useSlippage: true });
          shares -= tShares;
          cash = round2(cash + fee.turnover - fee.total);
          totalFees = round2(totalFees + fee.total);
          soldToday = true;
          sellExecPrice = fee.price;
          tradeCount++;
          trades.push({
            time: bar.time,
            side: 'sell',
            price: fee.price,
            shares: tShares,
            fee: fee.total,
            reason,
          });
        }
      }

      // 2) 反 T 买回条件
      if (soldToday && !boughtBackToday && !isLimitUp) {
        const dropFromSellPct = ((sellExecPrice - bar.close) / sellExecPrice) * 100;
        const hitTargetDrop = dropFromSellPct >= downTriggerPct;
        const hitForceClose = strategyId === 'fixed_pct_force_close' && bar.time >= forceCloseTime;

        let shouldBuy = false;
        let reason = '';
        if (hitTargetDrop) {
          shouldBuy = true;
          reason = `较卖出价回落 ${round2(dropFromSellPct)}% 达标买回`;
        } else if (hitForceClose) {
          shouldBuy = true;
          reason = `${forceCloseTime} 尾盘强制回补（可能追高）`;
        }

        if (shouldBuy) {
          const fee = calculateTradeFee('buy', bar.close, tShares, feeConfig, { useSlippage: true });
          const needed = round2(fee.turnover + fee.total);
          if (cash >= needed) {
            shares += tShares;
            cash = round2(cash - needed);
            totalFees = round2(totalFees + fee.total);
            boughtBackToday = true;
            tradeCount++;
            trades.push({
              time: bar.time,
              side: 'buy',
              price: fee.price,
              shares: tShares,
              fee: fee.total,
              reason,
            });
          }
        }
      }
    }

    const equity = round2(cash + shares * bar.close);
    if (equity > peakEquity) peakEquity = equity;
    const dd = peakEquity > 0 ? ((peakEquity - equity) / peakEquity) * 100 : 0;
    if (dd > maxDrawdownPct) maxDrawdownPct = dd;

    if (i % 5 === 0 || i === bars.length - 1) {
      equityCurve.push({ time: bar.time, equity, price: bar.close });
    }
  }

  if (soldToday && !boughtBackToday) {
    unclosedCount = 1;
  }

  const finalPrice = bars.length ? bars[bars.length - 1].close : prevClose;
  const startEquity = round2(initialCash + baseShares * prevClose);
  const endEquity = round2(cash + shares * finalPrice);
  const pnl = round2(endEquity - startEquity);

  return {
    strategyId,
    name,
    startEquity,
    endEquity,
    endShares: shares,
    endCash: round2(cash),
    pnl,
    totalFees,
    tradeCount,
    unclosedCount,
    maxDrawdownPct: round2(maxDrawdownPct),
    trades,
    equityCurve,
  };
}

/**
 * 同口径运行 4 套策略对比，并返回相对“持股不动”的扣费后超额收益
 */
export function compareTStrategies({
  bars,
  baseShares,
  tShares = 300,
  initialCash = 20000,
  upTriggerPct = 1.0,
  downTriggerPct = 1.0,
  feeConfig = DEFAULT_FEE_CONFIG,
}) {
  const specs = [
    { strategyId: 'buy_and_hold', name: '基准：持股不动' },
    { strategyId: 'fixed_pct_force_close', name: '对照组：原版固定% + 14:55强制回补' },
    { strategyId: 'fixed_pct_no_chase', name: '改良版：固定% · 绝不追高回补' },
    { strategyId: 'vwap_volume_t', name: '量价版：VWAP偏离冲高回落反T' },
  ];

  const results = specs.map((s) =>
    runSingleStrategy({
      ...s,
      bars,
      baseShares,
      tShares,
      initialCash,
      upTriggerPct,
      downTriggerPct,
      feeConfig,
    })
  );

  const hold = results.find((r) => r.strategyId === 'buy_and_hold');
  for (const r of results) {
    r.excessReturn = round2(r.endEquity - hold.endEquity);
    r.costReductionPerShare = baseShares > 0 ? round4(r.excessReturn / baseShares) : 0;
  }

  return {
    baseShares,
    tShares,
    barCount: bars.length,
    feeConfig,
    results,
  };
}

/**
 * 多日真实 5 分钟 K 线底仓做 T 连续回测（严格遵守每日 T+1 可卖底仓重置）
 * 解决单日回测样本过小问题，检验在真实历史行情下做 T 扣费后是否跑赢持股不动
 */
export function compareMultiDayTStrategies({
  bars,
  baseShares,
  tShares = 300,
  initialCash = 20000,
  upTriggerPct = 1.0,
  downTriggerPct = 1.0,
  feeConfig = DEFAULT_FEE_CONFIG,
}) {
  // 按交易日分组
  const byDay = new Map();
  for (const b of bars) {
    const dayKey = b.date || 'day1';
    if (!byDay.has(dayKey)) byDay.set(dayKey, []);
    byDay.get(dayKey).push(b);
  }
  const days = Array.from(byDay.entries()).sort((a, b) => a[0].localeCompare(b[0]));

  const specs = [
    { strategyId: 'buy_and_hold', name: '基准：持股不动' },
    { strategyId: 'fixed_pct_force_close', name: '对照组：原版固定% + 14:55强制回补' },
    { strategyId: 'fixed_pct_no_chase', name: '改良版：固定% · 绝不追高回补' },
    { strategyId: 'vwap_volume_t', name: '量价版：VWAP偏离冲高回落反T' },
  ];

  const firstPrice = bars.length ? bars[0].open : 1;
  const startEquity = round2(initialCash + baseShares * firstPrice);

  const results = specs.map((spec) => {
    let shares = baseShares;
    let cash = initialCash;
    let totalFees = 0;
    let tradeCount = 0;
    let unclosedCount = 0;
    let activeDays = 0;
    let peakEquity = startEquity;
    let maxDrawdownPct = 0;
    const equityCurve = [];
    const recentTrades = [];
    let prevDayClose = firstPrice;

    for (const [dayKey, dayBars] of days) {
      if (!dayBars.length) continue;
      // 每日开盘时，昨日结转持股均为今日可卖底仓（T+1）
      const availableToday = shares;
      let soldToday = false;
      let boughtBackToday = false;
      let sellExecPrice = null;
      let cumPV = 0;
      let cumVol = 0;
      const limitUp = round2(prevDayClose * 1.1);
      const limitDown = round2(prevDayClose * 0.9);

      for (let i = 0; i < dayBars.length; i++) {
        const bar = dayBars[i];
        const typical = (bar.high + bar.low + bar.close) / 3;
        cumPV += typical * (bar.volume || 1);
        cumVol += bar.volume || 1;
        const vwap = cumVol > 0 ? cumPV / cumVol : bar.close;

        const isLimitUp = bar.close >= limitUp - 0.001;
        const isLimitDown = bar.close <= limitDown + 0.001;

        if (spec.strategyId !== 'buy_and_hold' && isTradableTime(bar.time)) {
          // 1) 若前一日卖飞未回补（shares < baseShares），允许在次日回踩低于基准价时补回（不追高）
          if (!soldToday && !boughtBackToday && shares < baseShares && !isLimitUp) {
            const dropFromPrevPct = ((prevDayClose - bar.close) / prevDayClose) * 100;
            if (dropFromPrevPct >= downTriggerPct) {
              const needShares = Math.min(tShares, baseShares - shares);
              const fee = calculateTradeFee('buy', bar.close, needShares, feeConfig, { useSlippage: true });
              if (cash >= fee.turnover + fee.total) {
                shares += needShares;
                cash = round2(cash - fee.turnover - fee.total);
                totalFees = round2(totalFees + fee.total);
                tradeCount++;
                boughtBackToday = true;
                recentTrades.push({ date: dayKey, time: bar.time, side: 'buy', price: fee.price, shares: needShares, fee: fee.total, reason: '跨日回踩补回底仓' });
              }
            }
          }

          // 2) 当日反 T 先卖
          if (!soldToday && availableToday >= tShares && shares >= tShares && !isLimitDown) {
            let shouldSell = false;
            let reason = '';
            const upFromPrevPct = ((bar.close - prevDayClose) / prevDayClose) * 100;
            const vwapDevPct = ((bar.close - vwap) / vwap) * 100;

            if (spec.strategyId === 'fixed_pct_force_close' || spec.strategyId === 'fixed_pct_no_chase') {
              if (upFromPrevPct >= upTriggerPct) {
                shouldSell = true;
                reason = `涨幅 +${round2(upFromPrevPct)}%`;
              }
            } else if (spec.strategyId === 'vwap_volume_t') {
              const prevBar = i > 0 ? dayBars[i - 1] : bar;
              if (vwapDevPct >= Math.max(0.8, upTriggerPct * 0.8) && bar.close < bar.high && bar.close <= prevBar.close) {
                shouldSell = true;
                reason = `偏离VWAP +${round2(vwapDevPct)}%滞涨`;
              }
            }

            if (shouldSell) {
              const fee = calculateTradeFee('sell', bar.close, tShares, feeConfig, { useSlippage: true });
              shares -= tShares;
              cash = round2(cash + fee.turnover - fee.total);
              totalFees = round2(totalFees + fee.total);
              soldToday = true;
              sellExecPrice = fee.price;
              tradeCount++;
              activeDays++;
              recentTrades.push({ date: dayKey, time: bar.time, side: 'sell', price: fee.price, shares: tShares, fee: fee.total, reason });
            }
          }

          // 3) 当日反 T 买回
          if (soldToday && !boughtBackToday && !isLimitUp) {
            const dropFromSellPct = ((sellExecPrice - bar.close) / sellExecPrice) * 100;
            const hitTarget = dropFromSellPct >= downTriggerPct;
            const hitForce = spec.strategyId === 'fixed_pct_force_close' && bar.time >= '14:55';
            if (hitTarget || hitForce) {
              const fee = calculateTradeFee('buy', bar.close, tShares, feeConfig, { useSlippage: true });
              if (cash >= fee.turnover + fee.total) {
                shares += tShares;
                cash = round2(cash - fee.turnover - fee.total);
                totalFees = round2(totalFees + fee.total);
                boughtBackToday = true;
                tradeCount++;
                recentTrades.push({
                  date: dayKey,
                  time: bar.time,
                  side: 'buy',
                  price: fee.price,
                  shares: tShares,
                  fee: fee.total,
                  reason: hitTarget ? `回落 ${round2(dropFromSellPct)}% 买回` : '14:55强制回补',
                });
              }
            }
          }
        }
      }

      if (soldToday && !boughtBackToday) unclosedCount += 1;
      const dayClose = dayBars[dayBars.length - 1].close;
      prevDayClose = dayClose;
      const eq = round2(cash + shares * dayClose);
      if (eq > peakEquity) peakEquity = eq;
      const dd = peakEquity > 0 ? ((peakEquity - eq) / peakEquity) * 100 : 0;
      if (dd > maxDrawdownPct) maxDrawdownPct = dd;
      equityCurve.push({ time: dayKey, equity: eq, price: dayClose });
    }

    const endEquity = equityCurve.length ? equityCurve[equityCurve.length - 1].equity : startEquity;
    return {
      strategyId: spec.strategyId,
      name: spec.name,
      startEquity,
      endEquity,
      endShares: shares,
      endCash: round2(cash),
      pnl: round2(endEquity - startEquity),
      totalFees,
      tradeCount,
      activeDays,
      unclosedCount,
      maxDrawdownPct: round2(maxDrawdownPct),
      trades: recentTrades.slice(-20),
      equityCurve,
    };
  });

  const hold = results.find((r) => r.strategyId === 'buy_and_hold');
  for (const r of results) {
    r.excessReturn = round2(r.endEquity - hold.endEquity);
    r.costReductionPerShare = baseShares > 0 ? round4(r.excessReturn / baseShares) : 0;
  }

  return {
    mode: 'real_5m_multiday',
    tradingDays: days.length,
    dateRange: days.length ? `${days[0][0]} ~ ${days[days.length - 1][0]}` : '',
    baseShares,
    tShares,
    barCount: bars.length,
    feeConfig,
    results,
  };
}

/**
 * 真实日线跨日波段回测（专为振幅偏小的日内波动偏小的标的验证跨日波段）
 */
export function compareSwingBandStrategies({
  dailyBars,
  baseShares,
  swingShares = 300,
  initialCash = 20000,
  reboundSellPct = 3.5,
  pullbackBuyPct = 3.0,
  feeConfig = DEFAULT_FEE_CONFIG,
}) {
  const specs = [
    { strategyId: 'buy_and_hold', name: '基准：持股不动' },
    { strategyId: 'swing_pct_band', name: `跨日波段：反弹+${reboundSellPct}%卖 / 回落-${pullbackBuyPct}%买回` },
    { strategyId: 'ma10_swing', name: '均线波段：偏离MA10上方减仓 / 回踩企稳买回' },
  ];

  const firstPrice = dailyBars.length ? dailyBars[0].close : 1;
  const startEquity = round2(initialCash + baseShares * firstPrice);

  const results = specs.map((spec) => {
    let shares = baseShares;
    let cash = initialCash;
    let soldPending = false;
    let refSellPrice = null;
    let recentLow = firstPrice;
    let totalFees = 0;
    let tradeCount = 0;
    let peakEquity = startEquity;
    let maxDrawdownPct = 0;
    const equityCurve = [];
    const trades = [];

    for (let i = 0; i < dailyBars.length; i++) {
      const b = dailyBars[i];
      if (b.low < recentLow) recentLow = b.low;

      // 计算 10 日均线
      let ma10 = b.close;
      if (i >= 9) {
        let sum = 0;
        for (let k = i - 9; k <= i; k++) sum += dailyBars[k].close;
        ma10 = sum / 10;
      }

      if (spec.strategyId !== 'buy_and_hold' && i >= 5) {
        if (!soldPending && shares >= swingShares) {
          let shouldSell = false;
          let reason = '';
          if (spec.strategyId === 'swing_pct_band') {
            const upFromLowPct = ((b.close - recentLow) / recentLow) * 100;
            if (upFromLowPct >= reboundSellPct) {
              shouldSell = true;
              reason = `较近期低点反弹 +${round2(upFromLowPct)}%`;
            }
          } else if (spec.strategyId === 'ma10_swing' && i >= 10) {
            const devMa10 = ((b.close - ma10) / ma10) * 100;
            if (devMa10 >= 2.5) {
              shouldSell = true;
              reason = `高于MA10 +${round2(devMa10)}%`;
            }
          }

          if (shouldSell) {
            const fee = calculateTradeFee('sell', b.close, swingShares, feeConfig, { useSlippage: true });
            shares -= swingShares;
            cash = round2(cash + fee.turnover - fee.total);
            totalFees = round2(totalFees + fee.total);
            soldPending = true;
            refSellPrice = fee.price;
            tradeCount++;
            trades.push({ date: b.date, side: 'sell', price: fee.price, shares: swingShares, fee: fee.total, reason });
          }
        } else if (soldPending) {
          const dropPct = ((refSellPrice - b.close) / refSellPrice) * 100;
          const prevClose = dailyBars[i - 1].close;
          const stabilized = b.close >= prevClose * 0.995; // 避免大阴线接飞刀
          let shouldBuy = false;
          let reason = '';

          if (spec.strategyId === 'swing_pct_band' && dropPct >= pullbackBuyPct && stabilized) {
            shouldBuy = true;
            reason = `较卖价回落 -${round2(dropPct)}% 且企稳`;
          } else if (spec.strategyId === 'ma10_swing' && b.close <= ma10 * 0.985 && dropPct >= 2.0 && stabilized) {
            shouldBuy = true;
            reason = `回踩MA10下方且回落 -${round2(dropPct)}%`;
          }

          if (shouldBuy) {
            const fee = calculateTradeFee('buy', b.close, swingShares, feeConfig, { useSlippage: true });
            if (cash >= fee.turnover + fee.total) {
              shares += swingShares;
              cash = round2(cash - fee.turnover - fee.total);
              totalFees = round2(totalFees + fee.total);
              soldPending = false;
              recentLow = b.low;
              tradeCount++;
              trades.push({ date: b.date, side: 'buy', price: fee.price, shares: swingShares, fee: fee.total, reason });
            }
          }
        }
      }

      const eq = round2(cash + shares * b.close);
      if (eq > peakEquity) peakEquity = eq;
      const dd = peakEquity > 0 ? ((peakEquity - eq) / peakEquity) * 100 : 0;
      if (dd > maxDrawdownPct) maxDrawdownPct = dd;
      equityCurve.push({ time: b.date, equity: eq, price: b.close });
    }

    const endEquity = equityCurve.length ? equityCurve[equityCurve.length - 1].equity : startEquity;
    return {
      strategyId: spec.strategyId,
      name: spec.name,
      startEquity,
      endEquity,
      endShares: shares,
      endCash: round2(cash),
      pnl: round2(endEquity - startEquity),
      totalFees,
      tradeCount,
      unclosedCount: soldPending ? 1 : 0,
      maxDrawdownPct: round2(maxDrawdownPct),
      trades: trades.slice(-20),
      equityCurve,
    };
  });

  const hold = results.find((r) => r.strategyId === 'buy_and_hold');
  for (const r of results) {
    r.excessReturn = round2(r.endEquity - hold.endEquity);
    r.costReductionPerShare = baseShares > 0 ? round4(r.excessReturn / baseShares) : 0;
  }

  return {
    mode: 'real_1d_swing',
    tradingDays: dailyBars.length,
    dateRange: dailyBars.length ? `${dailyBars[0].date} ~ ${dailyBars[dailyBars.length - 1].date}` : '',
    baseShares,
    tShares: swingShares,
    barCount: dailyBars.length,
    feeConfig,
    results,
  };
}
