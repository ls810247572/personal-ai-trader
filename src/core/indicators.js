/**
 * 本地技术指标计算与 6 维度综合评分引擎（Layer 1 规则层）
 * 数学计算完全本地确定性执行，并显式输出“判断依据”与“失效条件”
 */
import { round2, round4 } from './fees.js';

export function sma(values, period) {
  if (!values.length || values.length < period) return null;
  let sum = 0;
  for (let i = values.length - period; i < values.length; i++) sum += values[i];
  return round4(sum / period);
}

export function emaSeries(values, period) {
  if (!values.length) return [];
  const k = 2 / (period + 1);
  const out = [values[0]];
  for (let i = 1; i < values.length; i++) {
    out.push(values[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

export function computeMACD(closes) {
  if (closes.length < 26) return { dif: 0, dea: 0, hist: 0, signal: '数据不足' };
  const ema12 = emaSeries(closes, 12);
  const ema26 = emaSeries(closes, 26);
  const difSeries = ema12.map((v, i) => v - ema26[i]);
  const deaSeries = emaSeries(difSeries, 9);
  const dif = round4(difSeries[difSeries.length - 1]);
  const dea = round4(deaSeries[deaSeries.length - 1]);
  const hist = round4((dif - dea) * 2);
  let signal = '中性震荡';
  if (dif > dea && hist > 0) signal = '多头动量';
  else if (dif < dea && hist < 0) signal = '空头动量';
  return { dif, dea, hist, signal };
}

export function computeRSI(closes, period = 14) {
  if (closes.length <= period) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gains += diff;
    else losses -= diff;
  }
  if (losses === 0) return 100;
  const rs = gains / losses;
  return round2(100 - 100 / (1 + rs));
}

export function computeBOLL(closes, period = 20, mult = 2) {
  if (closes.length < period) return null;
  const slice = closes.slice(-period);
  const mid = slice.reduce((a, b) => a + b, 0) / period;
  const variance = slice.reduce((acc, v) => acc + (v - mid) ** 2, 0) / period;
  const std = Math.sqrt(variance);
  return {
    upper: round4(mid + mult * std),
    mid: round4(mid),
    lower: round4(mid - mult * std),
  };
}

export function computeATR(bars, period = 14) {
  if (bars.length < 2) return 0;
  const trs = [];
  for (let i = 1; i < bars.length; i++) {
    const cur = bars[i];
    const prevClose = bars[i - 1].close;
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prevClose),
      Math.abs(cur.low - prevClose)
    );
    trs.push(tr);
  }
  const slice = trs.slice(-Math.min(period, trs.length));
  return round4(slice.reduce((a, b) => a + b, 0) / slice.length);
}

export function computeVWAP(bars) {
  let pv = 0;
  let vol = 0;
  for (const b of bars) {
    const typical = (b.high + b.low + b.close) / 3;
    pv += typical * b.volume;
    vol += b.volume;
  }
  return vol > 0 ? round4(pv / vol) : (bars.length ? bars[bars.length - 1].close : 0);
}

/**
 * 分析单只股票的盘中量价、技术指标与 6 维度参考评分
 * 注：评分仅作观察参考，独立风控模块优先级高于评分
 */
export function analyzeStockSnapshot({
  holding,
  bars,
  marketContext,
  sectorChangePct = 0,
}) {
  if (!bars || bars.length === 0) {
    return null;
  }
  const latest = bars[bars.length - 1];
  const prevClose = holding.prevClose || bars[0].open;
  const changePct = round2(((latest.close - prevClose) / prevClose) * 100);
  const closes = bars.map((b) => b.close);
  const vwap = computeVWAP(bars);
  const vwapDevPct = vwap > 0 ? round2(((latest.close - vwap) / vwap) * 100) : 0;
  const ma5 = sma(closes, Math.min(5, closes.length));
  const ma10 = sma(closes, Math.min(10, closes.length));
  const ma20 = sma(closes, Math.min(20, closes.length));
  const macd = computeMACD(closes);
  const rsi = computeRSI(closes, Math.min(14, Math.max(2, closes.length - 1)));
  const boll = computeBOLL(closes, Math.min(20, closes.length));
  const atr = computeATR(bars, 14);

  const recentVols = bars.slice(-20).map((b) => b.volume);
  const avgVol = recentVols.reduce((a, b) => a + b, 0) / Math.max(1, recentVols.length);
  const volumeRatio = avgVol > 0 ? round2(latest.volume / avgVol) : 1;

  // 识别近 5 根 K 线是否出现冲高回落 / 放量滞涨 / 缩量企稳
  const last5 = bars.slice(-5);
  const high5 = Math.max(...last5.map((b) => b.high));
  const low5 = Math.min(...last5.map((b) => b.low));
  const pullbackFromHighPct = high5 > 0 ? round2(((high5 - latest.close) / high5) * 100) : 0;
  const reboundFromLowPct = low5 > 0 ? round2(((latest.close - low5) / low5) * 100) : 0;

  let volumePriceTag = '量价平稳';
  if (vwapDevPct >= 1.2 && volumeRatio >= 1.5 && pullbackFromHighPct >= 0.4) {
    volumePriceTag = '放量滞涨/冲高回落';
  } else if (changePct >= 1.5 && volumeRatio >= 1.4) {
    volumePriceTag = '放量上攻';
  } else if (changePct <= -1.5 && volumeRatio >= 1.4) {
    volumePriceTag = '放量下挫';
  } else if (vwapDevPct <= -1.0 && volumeRatio <= 0.85 && reboundFromLowPct >= 0.3) {
    volumePriceTag = '缩量回踩企稳';
  } else if (changePct <= -0.8 && volumeRatio <= 0.8) {
    volumePriceTag = '缩量阴跌';
  }

  // 6 维度参考评分（总分 100，附带独立基本面标签）
  const marketScore = marketContext.indexChangePct >= 0.5 ? 8 : marketContext.indexChangePct >= -0.3 ? 6 : 3;
  const sectorScore = sectorChangePct >= 0.8 ? 8 : sectorChangePct >= -0.3 ? 6 : 3;
  const trendScore = latest.close >= (ma10 || latest.close) && (ma5 || 0) >= (ma20 || 0) ? 16 : latest.close >= vwap ? 12 : 7;
  const vpScore = volumePriceTag === '放量上攻' || volumePriceTag === '缩量回踩企稳' ? 16 : volumePriceTag === '放量滞涨/冲高回落' ? 13 : 8;
  const techScore = rsi >= 40 && rsi <= 68 ? 12 : rsi > 72 || rsi < 28 ? 9 : 10;
  const srScore = boll && latest.close <= boll.lower * 1.01 ? 13 : boll && latest.close >= boll.upper * 0.99 ? 11 : 9;
  const fundScore = holding.fundamentalRisk === 'high' ? 3 : holding.fundamentalRisk === 'medium' ? 6 : 8;
  const totalScore = marketScore + sectorScore + trendScore + vpScore + techScore + srScore + fundScore;

  // 信号与失效条件
  let signalType = 'WATCH';
  let signalLabel = '观望等待';
  let rationale = '暂无明显价差与量价触发条件，继续遵守纪律等待。';
  let invalidation = '放量突破关键区间或跌破当日均价线时重新评估。';
  let severity = 'low'; // low -> Layer1, medium -> Layer2, high -> Layer3

  if (holding.fundamentalRisk === 'high' && volumePriceTag === '缩量阴跌') {
    signalType = 'RISK_WARNING';
    signalLabel = '弱势阴跌·禁止盲目补仓';
    rationale = `${holding.name}业绩承压且当前呈缩量阴跌（偏离VWAP ${vwapDevPct}%），禁止情绪化补仓摊薄。`;
    invalidation = '若放量站稳 VWAP 且板块同步转强，解除弱势预警。';
    severity = 'high';
  } else if (vwapDevPct >= 1.2 && (volumePriceTag === '放量滞涨/冲高回落' || rsi >= 70)) {
    signalType = 'REVERSE_T_SELL_WATCH';
    signalLabel = '反T观察·冲高动能减弱';
    rationale = `股价高于均价线 ${vwapDevPct}%，量比 ${volumeRatio}，近 5 分钟冲高回落 ${pullbackFromHighPct}%，存在潜在反 T 卖点观察机会。`;
    invalidation = `若放量突破日内高点 ${round4(high5)} 元并维持强势，取消反 T 观察信号，严禁追高回补。`;
    severity = holding.focusT ? 'high' : 'medium';
  } else if (vwapDevPct <= -1.0 && volumePriceTag === '缩量回踩企稳') {
    signalType = 'REVERSE_T_BUYBACK_WATCH';
    signalLabel = '回落企稳·反T买回观察';
    rationale = `股价低于均价线 ${Math.abs(vwapDevPct)}%，量能萎缩（量比 ${volumeRatio}）并出现小幅企稳反弹 ${reboundFromLowPct}%。仅限已完成先卖底仓的回补观察。`;
    invalidation = `若再次放量跌破低点 ${round4(low5)} 元，立即停止买回计划，防止做成被动补仓。`;
    severity = holding.focusT ? 'high' : 'medium';
  } else if (Math.abs(changePct) >= 2.2 || volumeRatio >= 1.8) {
    signalType = 'VOLATILITY_ALERT';
    signalLabel = '盘中异动·触发AI复核';
    rationale = `涨跌幅 ${changePct}%，量比 ${volumeRatio}，波动超出常态区间，建议复核板块联动。`;
    invalidation = '若 15 分钟内量能回落至常态且回到均价线附近，解除异动。';
    severity = 'medium';
  }

  return {
    code: holding.code,
    name: holding.name,
    timestamp: latest.time,
    price: latest.close,
    prevClose,
    changePct,
    vwap,
    vwapDevPct,
    ma5,
    ma10,
    ma20,
    macd,
    rsi,
    boll,
    atr,
    volumeRatio,
    volumePriceTag,
    scores: {
      market: marketScore,
      sector: sectorScore,
      trend: trendScore,
      volumePrice: vpScore,
      technical: techScore,
      supportResistance: srScore,
      fundamental: fundScore,
      total: totalScore,
    },
    signalType,
    signalLabel,
    rationale,
    invalidation,
    severity,
  };
}
