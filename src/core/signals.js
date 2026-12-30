/**
 * 深度优化版买卖点分析引擎（v2：4 大行情体制 + 5 因子多维度共振 + 区间硬校验）
 *
 * 彻底解决 v1 的三大痛点：
 *  1) 消除“单一条件误报 / 下跌日乱报卖点”：采用 5 因子独立计分（卖分 0-100 / 买分 0-100），
 *     必须多因子共振达到 >= 65 分才发明确买卖点，52-64 分为提前观察，其余严格观望。
 *  2) 分体制施策：区分「强势多头 / 放量突破 / 箱体震荡 / 弱势空头」4 种走势，
 *     强势突破防卖飞，弱势空头严禁左侧抄底补仓，箱体震荡只做上下沿。
 *  3) 价格区间与动作结论 100% 一致 + 费用门槛校验：
 *     强制满足 stopLoss < buyLow <= buyHigh < sellLow <= sellHigh，且买卖价差覆盖万 2.5（含最低 5 元）与印花税。
 */
import { calculateRoundTripT, calculateTradeFee, DEFAULT_FEE_CONFIG, round2, round4 } from './fees.js';
import { computeATR, computeBOLL, computeMACD, computeRSI, emaSeries, sma } from './indicators.js';

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

/**
 * 计算经典 KDJ(9, 3, 3)
 */
export function computeKDJ(bars, period = 9) {
  if (!bars.length) return { k: 50, d: 50, j: 50 };
  let k = 50;
  let d = 50;
  for (let i = 0; i < bars.length; i++) {
    const start = Math.max(0, i - period + 1);
    let highest = -Infinity;
    let lowest = Infinity;
    for (let m = start; m <= i; m++) {
      if (bars[m].high > highest) highest = bars[m].high;
      if (bars[m].low < lowest) lowest = bars[m].low;
    }
    const rsv = highest > lowest ? ((bars[i].close - lowest) / (highest - lowest)) * 100 : 50;
    k = (2 / 3) * k + (1 / 3) * rsv;
    d = (2 / 3) * d + (1 / 3) * k;
  }
  const j = 3 * k - 2 * d;
  return { k: round2(k), d: round2(d), j: round2(j) };
}

/**
 * 计算 MACD 柱状图变化趋势（判断是否缩短/钝化）
 */
function computeMACDDetail(closes) {
  if (closes.length < 28) return { ...computeMACD(closes), prevHist: 0, shrinkingRed: false, shrinkingGreen: false };
  const ema12 = emaSeries(closes, 12);
  const ema26 = emaSeries(closes, 26);
  const dif = ema12.map((v, i) => v - ema26[i]);
  const dea = emaSeries(dif, 9);
  const n = closes.length - 1;
  const hist = round4((dif[n] - dea[n]) * 2);
  const prevHist = round4((dif[n - 1] - dea[n - 1]) * 2);
  return {
    dif: round4(dif[n]),
    dea: round4(dea[n]),
    hist,
    prevHist,
    shrinkingRed: hist > 0 && hist < prevHist,
    shrinkingGreen: hist < 0 && hist > prevHist,
    signal: dif[n] > dea[n] && hist > 0 ? '多头动量' : dif[n] < dea[n] && hist < 0 ? '空头动量' : '中性震荡',
  };
}

/**
 * 合并最新实时盘面到日线序列末尾（不修改原数组）
 */
function buildEffectiveBars(dailyBars, snapshot, fallbackPrice) {
  const price = round2(snapshot?.price || fallbackPrice);
  const high = round2(Math.max(snapshot?.high || price, price));
  const low = round2(Math.min(snapshot?.low || price, price));
  const open = round2(snapshot?.open || price);
  const todayStr = new Date().toISOString().slice(0, 10);

  if (!dailyBars || dailyBars.length === 0) {
    return [{ date: todayStr, open, high, low, close: price, volume: snapshot?.volume || 10000 }];
  }
  const cloned = dailyBars.map((b) => ({ ...b }));
  const last = cloned[cloned.length - 1];
  if (last.date === todayStr) {
    last.close = price;
    last.high = Math.max(last.high, high);
    last.low = Math.min(last.low, low);
    if (snapshot?.volume > 0) last.volume = snapshot.volume;
  } else if (snapshot?.price > 0) {
    cloned.push({ date: todayStr, open, high, low, close: price, volume: snapshot.volume || last.volume });
  }
  return cloned;
}

export function computeBuySellPlan({
  holding,
  currentPrice,
  changePct = 0,
  snapshot = null,
  dailyBars = [],
  marketContext = { indexChangePct: 0 },
  feeConfig = DEFAULT_FEE_CONFIG,
}) {
  const price = round2(snapshot?.price || currentPrice || holding.prevClose || holding.costPrice);
  const prevClose = round4(snapshot?.prevClose || holding.prevClose || price);
  const pct = Number.isFinite(snapshot?.changePct) ? round2(snapshot.changePct) : round2(changePct);
  const dayHigh = round2(Math.max(snapshot?.high || price, price));
  const dayLow = round2(Math.min(snapshot?.low || price, price));
  const vwap = round4(snapshot?.vwap > 0 ? snapshot.vwap : (dayHigh + dayLow + price) / 3);
  const volumeRatio = Number.isFinite(snapshot?.volumeRatio) && snapshot.volumeRatio > 0 ? round2(snapshot.volumeRatio) : 1.0;

  const bars = buildEffectiveBars(dailyBars, snapshot, price);
  const closes = bars.map((b) => b.close);
  const recent10 = bars.slice(-10);
  const recent20 = bars.slice(-20);
  const prev20 = bars.length > 2 ? bars.slice(-21, -1) : recent20;

  const high10 = Math.max(...recent10.map((b) => b.high));
  const low10 = Math.min(...recent10.map((b) => b.low));
  const high20 = Math.max(...recent20.map((b) => b.high));
  const low20 = Math.min(...recent20.map((b) => b.low));
  const high20Prev = Math.max(...prev20.map((b) => b.high));

  const ma5 = sma(closes, Math.min(5, closes.length)) || price;
  const ma10 = sma(closes, Math.min(10, closes.length)) || price;
  const ma20 = sma(closes, Math.min(20, closes.length)) || price;
  const ma20Prev5 = closes.length >= 25 ? sma(closes.slice(0, -5), 20) : ma20;
  const ma20SlopePct = ma20Prev5 > 0 ? round2(((ma20 - ma20Prev5) / ma20Prev5) * 100) : 0;

  const rsi = computeRSI(closes, Math.min(14, Math.max(2, closes.length - 1)));
  const kdj = computeKDJ(bars, 9);
  const macd = computeMACDDetail(closes);
  const boll = computeBOLL(closes, Math.min(20, closes.length));
  const atr = computeATR(bars, Math.min(14, Math.max(2, bars.length - 1))) || round2(price * 0.02);
  const atrPct = price > 0 ? round2((atr / price) * 100) : 2.0;

  // 通道位置分位 (0% = 20日最低, 100% = 20日最高)
  const range20 = Math.max(0.01, high20 - low20);
  const posIn20dPct = clamp(round2(((price - low20) / range20) * 100), 0, 100);

  // 日内分时量价特征
  const vwapDevPct = vwap > 0 ? round2(((price - vwap) / vwap) * 100) : 0;
  const upperShadowPct = dayHigh > 0 ? round2(((dayHigh - price) / dayHigh) * 100) : 0;
  const lowerShadowPct = dayLow > 0 ? round2(((price - dayLow) / dayLow) * 100) : 0;
  const biasMa5Pct = ma5 > 0 ? round2(((price - ma5) / ma5) * 100) : 0;
  const relStrengthPct = round2(pct - (marketContext?.indexChangePct || 0));

  // ==================== 一、4 大行情体制识别 ====================
  let regime = 'RANGE';
  let regimeLabel = '箱体震荡';
  let regimeStrategy = '只做箱体上下沿高抛低吸，中间 60% 区域坚决空手等待';

  const isBreakout = dailyBars.length >= 15 && price >= high20Prev * 0.998 && volumeRatio >= 1.45 && pct >= 2.0 && upperShadowPct < 1.5;
  const isTrendUp = price >= ma20 && ma5 >= ma10 * 0.998 && ma10 >= ma20 * 0.995 && ma20SlopePct >= 0.25;
  const isDowntrendWeak =
    (price < ma20 && ma5 <= ma10 && ma20SlopePct <= -0.15) ||
    (holding.fundamentalRisk === 'high' && price < ma10 && price < ma20);

  if (isBreakout) {
    regime = 'BREAKOUT';
    regimeLabel = '放量突破';
    regimeStrategy = '突破初期忌手贱卖飞，以前高为防守支撑顺势观察';
  } else if (isDowntrendWeak) {
    regime = 'DOWNTREND_WEAK';
    regimeLabel = '弱势空头';
    regimeStrategy = '严禁左侧抄底补仓！仅等反抽均线遇阻高抛减仓/反T';
  } else if (isTrendUp) {
    regime = 'TREND_UP';
    regimeLabel = '强势多头';
    regimeStrategy = '顺势持有不轻易卖飞，严重超买才分批减，回踩MA5/MA10低吸';
  }

  // ==================== 二、5 因子卖出共振评分 (0~100) ====================
  const sellFactors = [];
  // F1: 通道位置 / 弱势反抽压力 (0~30)
  let sPos = 0;
  if (regime === 'DOWNTREND_WEAK') {
    const distMa10 = Math.abs((price - ma10) / ma10) * 100;
    const distMa20 = Math.abs((price - ma20) / ma20) * 100;
    if ((distMa10 <= 1.8 || distMa20 <= 2.0) && pct > 0.3) {
      sPos = 26;
      sellFactors.push({ name: '弱势反抽阻力', score: sPos, max: 30, detail: `反抽贴近均线压制(MA10=${ma10.toFixed(2)})` });
    } else {
      sellFactors.push({ name: '弱势反抽阻力', score: 0, max: 30, detail: `仍处弱势低位，距MA10还有 +${round2(((ma10 - price) / price) * 100)}%` });
    }
  } else {
    if (posIn20dPct >= 90) sPos = 30;
    else if (posIn20dPct >= 80) sPos = 22;
    else if (posIn20dPct >= 70) sPos = 12;
    else sPos = 0;
    sellFactors.push({ name: '20日通道位置', score: sPos, max: 30, detail: `处于20日区间 ${posIn20dPct}% 分位` });
  }

  // F2: 超买与乖离 (0~25)
  let sOverbought = 0;
  if (rsi >= 75) sOverbought += 14;
  else if (rsi >= 68) sOverbought += 9;
  else if (rsi >= 62) sOverbought += 4;
  if (kdj.j >= 100) sOverbought += 8;
  else if (kdj.j >= 85) sOverbought += 5;
  if (biasMa5Pct >= 3.5) sOverbought += 8;
  else if (biasMa5Pct >= 2.2) sOverbought += 4;
  sOverbought = Math.min(25, sOverbought);
  sellFactors.push({ name: '超买与乖离', score: sOverbought, max: 25, detail: `RSI=${rsi}, KDJ.J=${kdj.j}, 乖离MA5 ${biasMa5Pct >= 0 ? '+' : ''}${biasMa5Pct}%` });

  // F3: 日内分时量价滞涨 (0~25)
  let sIntraday = 0;
  let intradaySellDesc = `日内偏离均价 ${vwapDevPct >= 0 ? '+' : ''}${vwapDevPct}%, 上影 ${upperShadowPct}%`;
  if (upperShadowPct >= 1.3 && volumeRatio >= 1.25) {
    sIntraday = 22;
    intradaySellDesc = `冲高回落 ${upperShadowPct}% 且放量(量比 ${volumeRatio})，抛压显现`;
  } else if (vwapDevPct >= 1.2 && pct >= 2.0) {
    sIntraday = 16;
    intradaySellDesc = `急拉高于分时均价 +${vwapDevPct}%（涨幅 +${pct}%）`;
  } else if (pct >= 3.0) {
    sIntraday = 14;
    intradaySellDesc = `单日急涨 +${pct}%，短线获利盘增加`;
  } else if (upperShadowPct >= 1.2) {
    sIntraday = 10;
  }
  sellFactors.push({ name: '日内量价滞涨', score: sIntraday, max: 25, detail: intradaySellDesc });

  // F4: 趋势动能钝化 (0~10)
  const sMomentum = macd.shrinkingRed ? 10 : regime === 'DOWNTREND_WEAK' && pct > 0 ? 8 : 0;
  sellFactors.push({ name: '动能钝化', score: sMomentum, max: 10, detail: macd.shrinkingRed ? 'MACD红柱缩短，上攻减速' : macd.signal });

  // F5: 相对大盘强弱 (0~10)
  const sRel = posIn20dPct >= 70 && relStrengthPct <= -0.8 ? 8 : posIn20dPct >= 80 && pct < 0 ? 6 : 0;
  sellFactors.push({ name: '大盘相对强弱', score: sRel, max: 10, detail: `相对上证 ${relStrengthPct >= 0 ? '+' : ''}${relStrengthPct}%` });

  let sellScore = sPos + sOverbought + sIntraday + sMomentum + sRel;
  // 防杀跌硬规则：如果当日在正常下跌且未出现明显冲高回落，压低卖分避免低位乱卖
  let sellGateNote = '';
  if (pct <= -0.5 && upperShadowPct < 1.3 && rsi < 70) {
    sellScore = Math.round(sellScore * 0.55);
    sellGateNote = '当日回调下跌且未超买，已压制卖出分防杀跌';
  }
  if (regime === 'BREAKOUT') {
    sellScore = Math.min(45, sellScore);
    sellGateNote = '放量突破20日新高初期，已锁定防卖飞保护（卖分≤45）';
  }
  sellScore = clamp(sellScore, 0, 100);

  // ==================== 三、5 因子买入共振评分 (0~100) ====================
  const buyFactors = [];
  // F1: 支撑位置 (0~30)
  let bPos = 0;
  const distToMa10Pct = ma10 > 0 ? ((price - ma10) / ma10) * 100 : 0;
  if (regime === 'TREND_UP') {
    if (distToMa10Pct >= -1.2 && distToMa10Pct <= 1.5) bPos = 26;
    else if (biasMa5Pct >= -1.0 && biasMa5Pct <= 0.8) bPos = 20;
    buyFactors.push({ name: '趋势回踩支撑', score: bPos, max: 30, detail: `多头回踩MA5(${ma5.toFixed(2)})/MA10(${ma10.toFixed(2)})` });
  } else {
    if (posIn20dPct <= 15) bPos = 30;
    else if (posIn20dPct <= 25) bPos = 22;
    else if (posIn20dPct <= 35) bPos = 10;
    buyFactors.push({ name: '20日支撑位置', score: bPos, max: 30, detail: `处于20日区间 ${posIn20dPct}% 低位分位` });
  }

  // F2: 超卖修复 (0~25)
  let bOversold = 0;
  if (rsi <= 30) bOversold += 15;
  else if (rsi <= 38) bOversold += 10;
  else if (rsi <= 45) bOversold += 4;
  if (kdj.j <= 10) bOversold += 10;
  else if (kdj.j <= 25) bOversold += 6;
  if (biasMa5Pct <= -3.0) bOversold += 6;
  bOversold = Math.min(25, bOversold);
  buyFactors.push({ name: '超卖修复空间', score: bOversold, max: 25, detail: `RSI=${rsi}, KDJ.J=${kdj.j}, 乖离MA5 ${biasMa5Pct}%` });

  // F3: 止跌企稳确认（防接飞刀！）(0~25)
  let bStabilize = 0;
  const isFallingKnife = pct <= -2.5 && volumeRatio >= 1.25 && lowerShadowPct < 0.8;
  let stabDesc = `下影回抽 ${lowerShadowPct}%, 量比 ${volumeRatio}`;
  if (isFallingKnife) {
    bStabilize = 0;
    stabDesc = `⚠️ 放量杀跌(${pct}%, 量比${volumeRatio})，触发防接飞刀否决！`;
  } else {
    if (lowerShadowPct >= 1.1) bStabilize += 14;
    else if (lowerShadowPct >= 0.6) bStabilize += 7;
    if (volumeRatio <= 0.85 && pct >= -1.2) bStabilize += 11;
    if (vwapDevPct >= 0.15 && pct > -0.8) bStabilize += 7;
    bStabilize = Math.min(25, bStabilize);
    if (bStabilize >= 14) stabDesc = `缩量止跌/下影企稳(下影 ${lowerShadowPct}%, 量比 ${volumeRatio})`;
  }
  buyFactors.push({ name: '止跌企稳确认', score: bStabilize, max: 25, detail: stabDesc });

  // F4: 动能转暖 (0~10)
  const bMomentum = macd.shrinkingGreen ? 10 : regime === 'TREND_UP' && macd.hist > 0 ? 8 : 0;
  buyFactors.push({ name: '动能转暖', score: bMomentum, max: 10, detail: macd.shrinkingGreen ? 'MACD绿柱缩短，跌势放缓' : macd.signal });

  // F5: 相对强弱抗跌 (0~10)
  const bRel = relStrengthPct >= 0.6 && pct >= -0.5 ? 8 : 0;
  buyFactors.push({ name: '抗跌韧性', score: bRel, max: 10, detail: `相对上证 ${relStrengthPct >= 0 ? '+' : ''}${relStrengthPct}%` });

  let buyScore = bPos + bOversold + bStabilize + bMomentum + bRel;
  let buyGateNote = '';
  if (isFallingKnife) {
    buyScore = Math.min(35, buyScore);
    buyGateNote = '放量暴跌中，防接飞刀门禁生效（买分≤35）';
  }
  if (regime === 'DOWNTREND_WEAK') {
    buyScore = Math.min(40, buyScore);
    buyGateNote = '弱势空头/业绩承压，禁主动抄底补仓（买分≤40）';
  }
  buyScore = clamp(buyScore, 0, 100);

  // ==================== 四、确定核心动作结论（宁缺毋滥） ====================
  let action = 'WAIT';
  let actionLabel = '观望等待';
  let actionTone = 'wait'; // 'sell' | 'buy' | 'warn' | 'wait'

  if (sellScore >= 65 && sellScore >= buyScore) {
    action = 'SELL_NOW';
    actionLabel = regime === 'DOWNTREND_WEAK' ? '🔴 反抽卖点 · 逢高减仓' : '🔴 明确卖点 · 分批高抛 / 反T先卖';
    actionTone = 'sell';
  } else if (buyScore >= 65 && buyScore > sellScore) {
    action = 'BUY_NOW';
    actionLabel = regime === 'TREND_UP' ? '🟢 趋势买点 · 回踩企稳低吸' : '🟢 明确买点 · 支撑企稳低吸';
    actionTone = 'buy';
  } else if (regime === 'DOWNTREND_WEAK') {
    action = 'DEFEND';
    actionLabel = '🟠 弱势防守 · 禁盲目抄底，等反抽卖';
    actionTone = 'warn';
  } else if (sellScore >= 52 && sellScore >= buyScore) {
    action = 'SELL_PREPARE';
    actionLabel = '🟡 临近卖区 · 盯盘防冲高滞涨';
    actionTone = 'warn';
  } else if (buyScore >= 52 && buyScore > sellScore) {
    action = 'BUY_PREPARE';
    actionLabel = '🔵 临近买区 · 等待缩量企稳确认';
    actionTone = 'buy';
  } else if (regime === 'BREAKOUT') {
    action = 'WAIT';
    actionLabel = '⚪ 放量突破 · 持股观察不卖飞';
    actionTone = 'wait';
  }

  // ==================== 五、严格一致且覆盖手续费的价格区间 ====================
  const suggestShares = Math.max(100, Math.min(500, Math.floor((holding.shares * 0.25) / 100) * 100 || 100));
  const estSellFee = calculateTradeFee('sell', price, suggestShares, feeConfig).total;
  const estBuyFee = calculateTradeFee('buy', price, suggestShares, feeConfig).total;
  const feeBreakEvenPct = price * suggestShares > 0 ? ((estSellFee + estBuyFee) / (price * suggestShares)) * 100 : 0.7;
  // 买卖区间最小间距：至少覆盖 2.5 倍往返手续费 + 1.4%，或 2.8%，确保单轮做 T 净赚可观
  const minSpreadPct = Math.max(2.8, round2(feeBreakEvenPct * 2.5 + 1.4), round2(atrPct * 0.95));

  let sellLow, sellHigh, buyLow, buyHigh;
  const resistRef = round2(Math.max(high10, boll?.upper || high10, ma20));
  const supportRef = round2(Math.min(low10, boll?.lower || low10, ma20));

  if (regime === 'TREND_UP') {
    // 多头趋势：买在 MA10~MA5 回踩，卖在前高/布林上轨超买区
    buyHigh = round2(Math.min(price * 0.985, Math.max(ma10, price * 0.96)));
    buyLow = round2(Math.max(low20, Math.min(ma20, buyHigh * 0.975)));
    sellLow = round2(Math.max(high10, boll?.upper || price * 1.03, price * 1.02));
    sellHigh = round2(Math.max(high20, sellLow * 1.025));
  } else if (regime === 'DOWNTREND_WEAK') {
    // 弱势空头：卖在反抽 MA10~MA20，买区仅限先卖后买的低位回补
    sellLow = round2(Math.max(price * 1.02, Math.min(ma10, ma20)));
    sellHigh = round2(Math.max(ma20, high10, sellLow * 1.03));
    buyHigh = round2(Math.min(low10, sellLow / (1 + Math.max(minSpreadPct, 3.2) / 100)));
    buyLow = round2(Math.max(0.01, Math.min(low20 * 0.98, buyHigh * 0.975)));
  } else {
    // 箱体震荡 / 突破：严格锚定 20 日箱体上下沿
    const boxMid = (high20 + low20) / 2;
    sellLow = round2(Math.max(boxMid * (1 + minSpreadPct / 200), high10 * 0.99, boll?.upper || high10));
    sellHigh = round2(Math.max(high20, sellLow * 1.02));
    buyHigh = round2(Math.min(boxMid * (1 - minSpreadPct / 200), low10 * 1.01, boll?.lower || low10));
    buyLow = round2(Math.max(0.01, Math.min(low20, buyHigh * 0.98)));
  }

  // 与动作结论 100% 对齐：若已触发 SELL_NOW，卖区必须包含当前价！若触发 BUY_NOW，买区必须包含当前价！
  if (action === 'SELL_NOW') {
    sellLow = round2(Math.min(sellLow, price));
    sellHigh = round2(Math.max(sellHigh, price * 1.025));
    buyHigh = round2(Math.min(buyHigh, sellLow / (1 + minSpreadPct / 100)));
    buyLow = round2(Math.max(0.01, Math.min(buyLow, buyHigh * 0.97)));
  } else if (action === 'BUY_NOW') {
    buyHigh = round2(Math.max(buyHigh, price));
    buyLow = round2(Math.max(0.01, Math.min(buyLow, price * 0.975)));
    sellLow = round2(Math.max(sellLow, buyHigh * (1 + minSpreadPct / 100)));
    sellHigh = round2(Math.max(sellHigh, sellLow * 1.025));
  }

  // 硬不变量兜底校验：绝对保证 0 < stopLoss < buyLow <= buyHigh < sellLow <= sellHigh 且覆盖最小价差
  if (buyHigh >= sellLow / (1 + minSpreadPct / 100)) {
    const center = (buyHigh + sellLow) / 2;
    const halfGap = (center * (minSpreadPct / 100)) / 2;
    buyHigh = round2(Math.max(0.02, center - halfGap));
    sellLow = round2(center + halfGap);
  }
  buyLow = round2(Math.max(0.01, Math.min(buyLow, buyHigh * 0.98)));
  sellHigh = round2(Math.max(sellHigh, sellLow * 1.02));
  const stopLoss = round2(Math.max(0.01, buyLow * 0.97));
  const breakoutCancel = round2(sellHigh * 1.015);

  const distToSellPct = price > 0 ? round2(((sellLow - price) / price) * 100) : 0;
  const distToBuyPct = price > 0 ? round2(((price - buyHigh) / price) * 100) : 0;

  // 估算按该买卖区间做一轮的扣费净收益
  const estTrip = calculateRoundTripT({
    sellPrice: sellLow,
    buyPrice: buyHigh,
    shares: suggestShares,
    baseShares: holding.shares,
    costPrice: holding.costPrice,
    feeConfig,
    useSlippage: false,
  });

  // ==================== 六、生成人话总结与失效条件 ====================
  let headline = '';
  let invalidation = '';
  if (action === 'SELL_NOW') {
    headline = `卖出共振分 ${sellScore}/100！现价 ${price} 元已进入参考卖区（${sellLow} ~ ${sellHigh} 元），建议分批高抛或反 T 卖出 ${suggestShares} 股。`;
    invalidation = `若放量突破并站稳 ${breakoutCancel} 元上方，说明主升开启，取消做 T 且绝不追高买回。`;
  } else if (action === 'BUY_NOW') {
    headline = `买入共振分 ${buyScore}/100！现价 ${price} 元回踩支撑区（${buyLow} ~ ${buyHigh} 元）且止跌企稳，可观察低吸 ${suggestShares} 股。`;
    invalidation = `若放量有效跌破防守位 ${stopLoss} 元，立刻放弃低吸/止损，防止接飞刀。`;
  } else if (action === 'DEFEND') {
    headline = `当前处于【弱势空头】（卖分 ${sellScore} / 买分受限 ${buyScore}），禁止左侧盲目补仓！耐心等反抽至 ${sellLow} ~ ${sellHigh} 元遇阻再高抛降成本。`;
    invalidation = `只有放量站稳 MA10(${ma10.toFixed(2)}) 与 MA20(${ma20.toFixed(2)}) 上方，才解除弱势防守状态。`;
  } else if (action === 'SELL_PREPARE') {
    headline = `卖出共振分 ${sellScore}/100，距卖区下沿（${sellLow} 元）还差 ${Math.max(0, distToSellPct)}%，重点盯盘观察是否出现放量滞涨。`;
    invalidation = `若带量冲破 ${breakoutCancel} 元不回头，放弃反 T 卖出。`;
  } else if (action === 'BUY_PREPARE') {
    headline = `买入共振分 ${buyScore}/100，接近买区上沿（${buyHigh} 元），等盘中出现缩量止跌或下影企稳再考虑动手。`;
    invalidation = `若放量砸破 ${stopLoss} 元，立刻取消低吸计划。`;
  } else {
    headline = `当前处于【${regimeLabel}】区间中游（卖分 ${sellScore} / 买分 ${buyScore}），距卖区 ${distToSellPct >= 0 ? `+${distToSellPct}%` : '已达'}、距买区 ${distToBuyPct >= 0 ? `-${distToBuyPct}%` : '已达'}，先耐心等机会。`;
    invalidation = `向上放量突破 ${breakoutCancel} 元转强势跟踪；向下跌破 ${stopLoss} 元触发风控预警。`;
  }

  const reasons = [
    `行情体制：【${regimeLabel}】— ${regimeStrategy}。`,
    `核心量价：20日区间 ${posIn20dPct}% 分位，RSI(14)=${rsi}，KDJ.J=${kdj.j}，日内偏离均价 ${vwapDevPct >= 0 ? '+' : ''}${vwapDevPct}%（量比 ${volumeRatio}）。`,
    sellGateNote || buyGateNote || `价格空间：按 ${suggestShares} 股测算，卖在 ${sellLow} / 买在 ${buyHigh} 扣完万 2.5（¥${estTrip.totalFees}）净赚 +${estTrip.netProfit} 元。`,
  ];

  return {
    code: holding.code,
    name: holding.name,
    focusT: Boolean(holding.focusT),
    shares: holding.shares,
    costPrice: holding.costPrice,
    currentPrice: price,
    prevClose,
    changePct: pct,
    regime,
    regimeLabel,
    trendLabel: regimeLabel,
    sellScore,
    buyScore,
    sellFactors,
    buyFactors,
    sellGateNote,
    buyGateNote,
    action,
    actionLabel,
    actionTone,
    headline,
    reasons,
    invalidation,
    levels: {
      sellLow,
      sellHigh,
      buyLow,
      buyHigh,
      stopLoss,
      breakoutCancel,
      support1: supportRef,
      resist1: resistRef,
      vwap: round2(vwap),
      vwapDevPct,
      ma5: round2(ma5),
      ma10: round2(ma10),
      ma20: round2(ma20),
      rsi,
      kdjJ: kdj.j,
      atr: round2(atr),
      posIn20dPct,
      volumeRatio,
      distToResistPct: Math.max(0, distToSellPct),
      distToSupportPct: Math.max(0, distToBuyPct),
      minSpreadPct,
    },
    suggestShares,
    estNetProfit: estTrip.netProfit,
    estFees: estTrip.totalFees,
    hitSellZone: action === 'SELL_NOW',
    hitBuyZone: action === 'BUY_NOW',
    klineCount: dailyBars.length,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * 在历史日线 K 线上回放 v2 买卖点逻辑，标出历史 B(买) / S(卖) 信号点与 MA5/10/20 曲线
 * 用于在前端 K 线图上直观展示“历史买卖点准不准”以及“当前买卖区间在哪里”
 */
export function buildKlineChartPayload({
  holding,
  snapshot = null,
  dailyBars = [],
  marketContext = { indexChangePct: 0 },
  feeConfig = DEFAULT_FEE_CONFIG,
}) {
  const bars = buildEffectiveBars(dailyBars, snapshot, holding.prevClose || holding.costPrice);
  const closes = bars.map((b) => b.close);

  const ma5Series = [];
  const ma10Series = [];
  const ma20Series = [];
  const markers = [];

  // 控制最少间隔 3 个交易日才重复标同类信号，避免连续几天堆叠图标挡住 K 线
  let lastBuyIdx = -10;
  let lastSellIdx = -10;

  for (let i = 0; i < bars.length; i++) {
    const sliceCloses = closes.slice(0, i + 1);
    ma5Series.push(i >= 4 ? sma(sliceCloses, 5) : null);
    ma10Series.push(i >= 9 ? sma(sliceCloses, 10) : null);
    ma20Series.push(i >= 19 ? sma(sliceCloses, 20) : null);

    // 从第 20 根开始逐日滚动评估（不使用未来数据，无前视偏差）
    if (i >= 20) {
      const subBars = bars.slice(0, i + 1);
      const cur = bars[i];
      const prev = bars[i - 1];
      const dayPct = prev.close > 0 ? round2(((cur.close - prev.close) / prev.close) * 100) : 0;
      const avgVol5 =
        bars
          .slice(Math.max(0, i - 5), i)
          .reduce((acc, b) => acc + (b.volume || 0), 0) / Math.max(1, Math.min(5, i));
      const vr = avgVol5 > 0 ? round2((cur.volume || 0) / avgVol5) : 1.0;

      const daySnap =
        i === bars.length - 1 && snapshot
          ? snapshot
          : {
              price: cur.close,
              prevClose: prev.close,
              open: cur.open,
              high: cur.high,
              low: cur.low,
              vwap: round4((cur.high + cur.low + cur.close) / 3),
              changePct: dayPct,
              volumeRatio: vr,
            };

      const plan = computeBuySellPlan({
        holding,
        snapshot: daySnap,
        dailyBars: subBars.slice(0, -1),
        marketContext: i === bars.length - 1 ? marketContext : { indexChangePct: 0 },
        feeConfig,
      });

      if ((plan.action === 'SELL_NOW' || plan.sellScore >= 60) && i - lastSellIdx >= 3) {
        markers.push({
          index: i,
          date: cur.date,
          type: 'S',
          price: cur.high,
          close: cur.close,
          score: plan.sellScore,
          label: plan.action === 'SELL_NOW' ? `卖点(${plan.sellScore}分)` : `偏高观察(${plan.sellScore}分)`,
          strong: plan.action === 'SELL_NOW',
        });
        lastSellIdx = i;
      } else if ((plan.action === 'BUY_NOW' || plan.buyScore >= 60) && i - lastBuyIdx >= 3) {
        markers.push({
          index: i,
          date: cur.date,
          type: 'B',
          price: cur.low,
          close: cur.close,
          score: plan.buyScore,
          label: plan.action === 'BUY_NOW' ? `买点(${plan.buyScore}分)` : `支撑观察(${plan.buyScore}分)`,
          strong: plan.action === 'BUY_NOW',
        });
        lastBuyIdx = i;
      }
    }
  }

  const currentPlan = computeBuySellPlan({
    holding,
    snapshot,
    dailyBars,
    marketContext,
    feeConfig,
  });

  return {
    code: holding.code,
    name: holding.name,
    bars,
    ma5: ma5Series,
    ma10: ma10Series,
    ma20: ma20Series,
    markers,
    plan: currentPlan,
  };
}

/**
 * 当日 1 分钟分时做 T 买卖点引擎（v2：5 因子分时共振 + 自适应波动区间 + 防卖飞/防接飞刀/尾盘门禁）
 * 专为当日实盘做 T 设计（严格零前视偏差，每分钟仅使用截至该分钟的已走出数据）：
 *  - 5 因子：偏离均价(VWAP) / 当日区间高低分位 / 冲高拐头或急跌企稳微结构 / 量价滞涨或缩量承接 / 1分钟脉冲RSI
 *  - 硬门禁：放量创新高逼空防卖飞、放量新低杀跌防接飞刀、14:45后不新开反T卖单
 *  - 自动区分「可覆盖万 2.5 手续费的实战做T信号（卖T/买T）」与「窄幅震荡结构参考点（高/低，附手续费空间提醒）」
 */
export function buildIntradayTPayload({
  holding,
  bars = [],
  prevClose = 0,
  feeConfig = DEFAULT_FEE_CONFIG,
  indexBars = [],
  orderBook = null,
  preMarketContext = null,
}) {
  const refPrev = prevClose > 0 ? prevClose : holding.prevClose || bars[0]?.open || 1;
  const latest = bars.length ? bars[bars.length - 1] : null;
  const currentPrice = latest ? latest.close : holding.currentPrice || refPrev;
  const currentVwap = latest && latest.vwap > 0 ? latest.vwap : currentPrice;
  const vwapDevPct = currentVwap > 0 ? round2(((currentPrice - currentVwap) / currentVwap) * 100) : 0;
  const changePct = refPrev > 0 ? round2(((currentPrice - refPrev) / refPrev) * 100) : 0;

  // 盘前推演风控硬耦合（全部基于前一完整交易日收盘数据，盘中全天固定，100% 零未来函数）
  const pmRestrictBuy = Boolean(preMarketContext && preMarketContext.allowForwardT === false);
  const pmAttackMode = Boolean(preMarketContext && preMarketContext.macroRegime === 'VOLUME_ATTACK');
  const sellThreshold = pmAttackMode ? 68 : pmRestrictBuy ? 58 : 62;
  const buyThreshold = pmRestrictBuy ? 72 : 62;
  const preSellThreshold = Math.max(46, sellThreshold - 12);
  const preBuyThreshold = Math.max(48, buyThreshold - 12);
  const preMarketCoupling = preMarketContext
    ? {
        active: true,
        allowForwardT: preMarketContext.allowForwardT !== false,
        macroRegime: preMarketContext.macroRegime || 'RANGE_ROTATION',
        biasLabel: preMarketContext.biasLabel || '',
        sellThreshold,
        buyThreshold,
        note: pmRestrictBuy
          ? `盘前风控硬联动：买T门槛抬高至 ≥${buyThreshold} 分且须确认止跌结构，卖T放宽至 ≥${sellThreshold} 分`
          : pmAttackMode
            ? `盘前放量进攻联动：卖T门槛抬高至 ≥${sellThreshold} 分防早早卖飞`
            : `盘前震荡联动：买卖T标准门槛 ≥${sellThreshold}/${buyThreshold} 分`,
      }
    : {
        active: false,
        allowForwardT: true,
        macroRegime: 'RANGE_ROTATION',
        biasLabel: '',
        sellThreshold,
        buyThreshold,
        note: '标准盘中阈值（≥62 分触发买卖 T）',
      };

  // 构建上证指数分时时间索引（仅按时间前缀对齐，绝不前视）
  const cleanIdxBars = Array.isArray(indexBars) ? indexBars.filter((x) => x && x.time && Number.isFinite(x.pct)) : [];
  const lookupIndexAtTime = (hhmm) => {
    if (!cleanIdxBars.length) return null;
    let matchIdx = -1;
    for (let j = 0; j < cleanIdxBars.length; j++) {
      if (cleanIdxBars[j].time <= hhmm) matchIdx = j;
      else break;
    }
    if (matchIdx < 0) return null;
    const cur = cleanIdxBars[matchIdx];
    const prev5 = cleanIdxBars[Math.max(0, matchIdx - 5)];
    return {
      pct: cur.pct,
      delta5m: round2(cur.pct - (prev5?.pct ?? cur.pct)),
    };
  };

  const dayHigh = bars.length ? Math.max(...bars.map((b) => b.high || b.close)) : currentPrice;
  const dayLow = bars.length ? Math.min(...bars.map((b) => b.low || b.close)) : currentPrice;
  const amplitudePct = refPrev > 0 ? round2(((dayHigh - dayLow) / refPrev) * 100) : 0;

  const availShares = Math.max(100, holding.shares || 300);
  // 合理做 T 股数基于昨收 refPrev 计算（开盘前即固定，确保盘中逐分钟评估严格零未来函数）
  const baseQuarter = Math.max(100, Math.floor((availShares * 0.25) / 100) * 100);
  const maxHalf = Math.max(100, Math.min(500, Math.floor((availShares * 0.5) / 100) * 100));
  const minCostEffShares = refPrev > 0 ? Math.ceil(1800 / refPrev / 100) * 100 : 100;
  const suggestShares = Math.min(maxHalf, Math.max(baseQuarter, Math.min(maxHalf, minCostEffShares)));
  const openSellFee = calculateTradeFee('sell', refPrev, suggestShares, feeConfig).total;
  const openBuyFee = calculateTradeFee('buy', refPrev, suggestShares, feeConfig).total;
  const openFeeBreakEvenPct =
    refPrev * suggestShares > 0 ? round2(((openSellFee + openBuyFee) / (refPrev * suggestShares)) * 100) : 0.7;
  const minProfitableAmpAtOpen = Math.max(1.45, round2(openFeeBreakEvenPct * 1.75 + 0.35));

  const estSellFee = calculateTradeFee('sell', currentPrice, suggestShares, feeConfig).total;
  const estBuyFee = calculateTradeFee('buy', currentPrice, suggestShares, feeConfig).total;
  const feeBreakEvenPct =
    currentPrice * suggestShares > 0 ? round2(((estSellFee + estBuyFee) / (currentPrice * suggestShares)) * 100) : 0.7;

  // 日内做 T 红带卖区 & 绿带买区：锚定分时均价 VWAP + 当日实际波动，保证贴合真实盘口而不是悬在半空
  const zoneDevPct = clamp(round2(Math.max(amplitudePct * 0.28, Math.min(feeBreakEvenPct * 0.65, 0.95))), 0.35, 1.35);
  const tSellLow = round2(
    Math.max(currentVwap + 0.01, Math.min(currentVwap * (1 + zoneDevPct / 100), Math.max(dayHigh, currentVwap * 1.005)))
  );
  const tSellHigh = round2(Math.max(dayHigh, tSellLow + 0.01, tSellLow * 1.006));
  const tBuyHigh = round2(
    Math.max(
      0.01,
      Math.min(currentVwap - 0.01, Math.max(currentVwap * (1 - zoneDevPct / 100), Math.min(dayLow, currentVwap * 0.995)))
    )
  );
  const tBuyLow = round2(Math.max(0.01, Math.min(dayLow, tBuyHigh - 0.01, tBuyHigh * 0.994)));
  const tSellLine = tSellLow;
  const tBuyLine = tBuyHigh;
  const bandPct = zoneDevPct;

  const estIntradayTrip = calculateRoundTripT({
    sellPrice: tSellLow,
    buyPrice: tBuyHigh,
    shares: suggestShares,
    baseShares: holding.shares || 300,
    costPrice: holding.costPrice || currentPrice,
    feeConfig,
    useSlippage: false,
  });

  // 盈利振幅门槛：实盘要能覆盖往返万 2.5（含最低 5 元）手续费且留出正向净收益
  const minProfitableAmpPct = Math.max(1.45, round2(feeBreakEvenPct * 1.75 + 0.35));
  const canCoverFee = amplitudePct >= minProfitableAmpPct && estIntradayTrip.netProfit > 0;

  // 逐分钟零前视滚动评估分时 5 因子打分
  const closes = bars.map((b) => b.close);
  let soFarHigh = -Infinity;
  let soFarLow = Infinity;
  let lastNewHighIdx = 0;
  let lastNewLowIdx = 0;
  let postOpenHigh = -Infinity;
  let postOpenLow = Infinity;
  let cumVol = 0;

  const evalMinute = (i) => {
    const b = bars[i];
    const p = b.close;
    const vw = b.vwap > 0 ? b.vwap : p;
    const changePctAtI = refPrev > 0 ? ((p - refPrev) / refPrev) * 100 : 0;
    // 09:50 之后采用 09:33 起算的盘中有效高低点，防止 09:30 开盘首分钟跳空尖刺扭曲全天分位
    const refHi = i >= 20 && postOpenHigh > -Infinity ? postOpenHigh : soFarHigh;
    const refLo = i >= 20 && postOpenLow < Infinity ? postOpenLow : soFarLow;
    const span = Math.max(0.01, refHi - refLo);
    const soFarAmp = refPrev > 0 ? ((refHi - refLo) / refPrev) * 100 : 0;
    const dev = vw > 0 ? ((p - vw) / vw) * 100 : 0;

    // 单边趋势与止跌结构识别（严格仅使用 bars[0..i]，100% 零未来函数）
    const vwLookbackIdx = Math.max(0, i - 12);
    const vwOld = bars[vwLookbackIdx].vwap > 0 ? bars[vwLookbackIdx].vwap : bars[vwLookbackIdx].close;
    const vwapSlopePct = vwOld > 0 ? ((vw - vwOld) / vwOld) * 100 : 0;

    const persistWin = Math.min(15, i + 1);
    let belowVwapCnt = 0;
    let aboveVwapCnt = 0;
    for (let k = i - persistWin + 1; k <= i; k++) {
      const kv = bars[k].vwap > 0 ? bars[k].vwap : bars[k].close;
      if (bars[k].close < kv) belowVwapCnt += 1;
      if (bars[k].close > kv) aboveVwapCnt += 1;
    }
    const belowVwapRatio = persistWin > 0 ? belowVwapCnt / persistWin : 0;
    const aboveVwapRatio = persistWin > 0 ? aboveVwapCnt / persistWin : 0;

    const ma8Win = Math.min(8, i + 1);
    let sumMa8 = 0;
    for (let k = i - ma8Win + 1; k <= i; k++) sumMa8 += bars[k].close;
    const ma8 = ma8Win > 0 ? sumMa8 / ma8Win : p;

    const barsSinceLow = i - lastNewLowIdx;
    const barsSinceHigh = i - lastNewHighIdx;

    let min5 = Infinity;
    for (let k = Math.max(0, i - 4); k <= i; k++) {
      if (bars[k].close < min5) min5 = bars[k].close;
    }

    // 融合「盘中有效分位」与「近 60 分钟局部波段分位」
    const w60Start = Math.max(3, i - 60);
    let hi60 = -Infinity;
    let lo60 = Infinity;
    for (let k = Math.min(w60Start, i); k <= i; k++) {
      if (bars[k].close > hi60) hi60 = bars[k].close;
      if (bars[k].close < lo60) lo60 = bars[k].close;
    }
    const span60 = Math.max(0.01, hi60 - lo60);
    const posDay = clamp(((p - refLo) / span) * 100, 0, 100);
    const pos60 = clamp(((p - lo60) / span60) * 100, 0, 100);
    const pos = i >= 25 ? posDay * 0.4 + pos60 * 0.6 : posDay;

    const amp60 = refPrev > 0 ? ((hi60 - lo60) / refPrev) * 100 : soFarAmp;
    const effAmp = i >= 25 ? Math.max(amp60, soFarAmp * 0.55) : soFarAmp;
    const adaptDev = clamp(effAmp * 0.3, 0.22, 1.15);

    const wStart = Math.max(0, i - 8);
    let peak8 = -Infinity;
    let trough8 = Infinity;
    for (let k = wStart; k <= i; k++) {
      if (bars[k].close > peak8) peak8 = bars[k].close;
      if (bars[k].close < trough8) trough8 = bars[k].close;
    }
    const pullback = peak8 > 0 ? ((peak8 - p) / peak8) * 100 : 0;
    const rebound = trough8 > 0 ? ((p - trough8) / trough8) * 100 : 0;
    const turnMin = Math.max(0.11, effAmp * 0.065);
    const prev1 = i > 0 ? bars[i - 1].close : p;
    const prev2 = i > 1 ? bars[i - 2].close : prev1;
    const turningDown = pullback >= turnMin && (p < prev1 || p < prev2);
    const turningUp = rebound >= turnMin && (p > prev1 || p > prev2);

    // 真实止跌结构确认：至少 6 分钟未创新低 + (站上近 8 分钟均线拐头 或 形成抬高底且明显企稳回抽)
    const hasBaseStructure =
      barsSinceLow >= 6 &&
      ((p > ma8 && p > prev1) || (min5 > soFarLow + 0.005 && rebound >= Math.max(0.28, effAmp * 0.09)));

    // 单边下杀/阴跌体制（持续压在黄线下方 + 均价线向下或明显跌幅 + 未形成止跌底）
    const isWaterfallDown =
      i >= 10 &&
      dev <= -0.35 &&
      belowVwapRatio >= 0.72 &&
      (vwapSlopePct <= -0.1 || changePctAtI <= -1.8) &&
      !hasBaseStructure;

    // 单边强势逼空体制（持续压在黄线上方 + 均价线向上 + 刚创新高未拐头）
    const isStrongSqueezeUp =
      i >= 10 &&
      dev >= 0.35 &&
      aboveVwapRatio >= 0.72 &&
      (vwapSlopePct >= 0.1 || changePctAtI >= 2.2) &&
      barsSinceHigh <= 4 &&
      !turningDown;

    const avgVolSoFar = cumVol / Math.max(1, i + 1);
    const v3Count = Math.min(3, i + 1);
    let sumV3 = 0;
    for (let k = i - v3Count + 1; k <= i; k++) sumV3 += bars[k].volume || 0;
    const volRatio3m = avgVolSoFar > 0 ? round2((sumV3 / v3Count) / avgVolSoFar) : 1.0;

    const rsiSlice = closes.slice(Math.max(0, i - 24), i + 1);
    const rsi1m = rsiSlice.length >= 4 ? computeRSI(rsiSlice, Math.min(9, rsiSlice.length - 1)) : 50;

    // ---- 卖出 5 因子 (0~100) ----
    let s1 = 0;
    if (dev >= adaptDev) s1 = 30;
    else if (dev >= adaptDev * 0.65) s1 = 22;
    else if (dev >= adaptDev * 0.35) s1 = 14;
    else if (dev >= 0.08) s1 = 6;

    const s2 = pos >= 86 ? 25 : pos >= 75 ? 18 : pos >= 65 ? 10 : 0;

    let s3 = 0;
    let s3Desc = `近8分钟回落 ${round2(pullback)}%`;
    if (turningDown && peak8 >= lo60 + span60 * 0.75) {
      s3 = 25;
      s3Desc = `冲高至 ${peak8.toFixed(2)} 后拐头回落 ${round2(pullback)}%`;
    } else if (p < prev1 && pos >= 74) {
      s3 = 14;
      s3Desc = `高位滞涨转弱`;
    } else if (dev >= adaptDev * 1.4) {
      s3 = 12;
      s3Desc = `急拉极端偏离均价 +${round2(dev)}%`;
    }

    let s4 = 0;
    let s4Desc = `3分均量比 ${volRatio3m}`;
    if (turningDown && volRatio3m >= 1.25) {
      s4 = 10;
      s4Desc = `高位放量滞涨(量比 ${volRatio3m})`;
    } else if (pos >= 80 && volRatio3m <= 0.75) {
      s4 = 10;
      s4Desc = `高位缩量背离(量比 ${volRatio3m})`;
    } else if (pos >= 75 && volRatio3m >= 1.15) {
      s4 = 5;
    }

    const s5 = rsi1m >= 72 ? 10 : rsi1m >= 62 ? 5 : 0;

    let sellScore = s1 + s2 + s3 + s4 + s5;
    let sellGate = '';
    // 大盘实时分时联动（严格前缀：只读取 <= 当前分钟的上证分时斜率）
    const idxAtI = lookupIndexAtTime(b.time || '15:00');
    const idxPctAtI = idxAtI ? idxAtI.pct : null;
    const idxDelta5m = idxAtI ? idxAtI.delta5m : 0;
    const relativeAlphaAtI = idxPctAtI !== null ? round2(changePctAtI - idxPctAtI) : null;

    if (idxAtI && idxDelta5m <= -0.22 && pos >= 65) {
      sellScore += 6; // 大盘 5 分钟急跳水，高位加快反 T 兑现
    }
    // 防卖飞门禁：正在放量创日内新高逼空中，或单边强势推升未拐头，或大盘 5 分钟急拉护盘
    if (p >= soFarHigh && p > prev1 && volRatio3m >= 1.15 && dev < 2.4) {
      sellScore = Math.min(54, sellScore);
      sellGate = '分时放量创新高逼空中，已压制卖T防卖飞';
    } else if (isStrongSqueezeUp) {
      sellScore = Math.min(46, sellScore);
      sellGate = '单边强势沿均价线逼空推升，已压制卖T防卖飞';
    } else if (idxAtI && idxDelta5m >= 0.22 && dev >= 0 && !turningDown) {
      sellScore = Math.min(54, sellScore);
      sellGate = `上证指数5分钟急拉(+${idxDelta5m}%)护盘，暂缓卖T防卖飞`;
    }
    if ((b.time || '') >= '14:45') {
      sellScore = Math.min(48, sellScore);
      sellGate = '14:45 尾盘时段不新开反T先卖仓位（防来不及接回）';
    }
    sellScore = clamp(sellScore, 0, 100);

    // ---- 买入 5 因子 (0~100) ----
    let b1 = 0;
    let b1Desc = `偏离均价 ${dev >= 0 ? '+' : ''}${round2(dev)}%`;
    const pullbackFromHi60Pct = hi60 > 0 ? ((hi60 - p) / hi60) * 100 : 0;
    if (dev <= -adaptDev) {
      b1 = 30;
      b1Desc = `跌破均价 ${round2(dev)}%（进入低吸偏离区）`;
    } else if (dev <= -adaptDev * 0.65) {
      b1 = 22;
      b1Desc = `低于均价 ${round2(dev)}%`;
    } else if (dev <= -adaptDev * 0.35) {
      b1 = 14;
    } else if (dev <= -0.08) {
      b1 = 6;
    } else if (pos60 <= 18 && pullbackFromHi60Pct >= 0.75 && dev <= Math.max(1.0, adaptDev * 1.1) && soFarAmp >= 1.8) {
      // 强势单边日「回踩分时黄线(VWAP)方向且波段回撤充分」低吸法则
      b1 = 22;
      b1Desc = `强势回调 ${round2(pullbackFromHi60Pct)}% 靠拢均价支撑`;
    }

    const b2 = pos <= 14 ? 25 : pos <= 25 ? 18 : pos <= 35 ? 10 : 0;

    let b3 = 0;
    let b3Desc = `近8分钟回抽 ${round2(rebound)}%`;
    if (turningUp && trough8 <= lo60 + span60 * 0.25) {
      b3 = 25;
      b3Desc = `下探 ${trough8.toFixed(2)} 止跌回抽 +${round2(rebound)}%`;
    } else if (p > prev1 && pos <= 26) {
      b3 = 14;
      b3Desc = `低位止跌反抽`;
    } else if (dev <= -adaptDev * 1.4) {
      b3 = 12;
      b3Desc = `急跌极端负乖离 ${round2(dev)}%`;
    }

    let b4 = 0;
    let b4Desc = `3分均量比 ${volRatio3m}`;
    if (pos <= 28 && volRatio3m <= 0.8) {
      b4 = 10;
      b4Desc = `低位缩量止跌(量比 ${volRatio3m})`;
    } else if (turningUp && volRatio3m >= 1.25) {
      b4 = 10;
      b4Desc = `低位放量承接拉回(量比 ${volRatio3m})`;
    } else if (turningUp) {
      b4 = 5;
    }

    const b5 = rsi1m <= 28 ? 10 : rsi1m <= 38 ? 5 : 0;

    let buyScore = b1 + b2 + b3 + b4 + b5;
    let buyGate = '';
    // 大盘实时分时联动：大盘 5 分钟急跳水时严控接飞刀；大盘急拉企稳时增强底部买 T 信心
    if (idxAtI && idxDelta5m <= -0.22) {
      buyScore = Math.min(48, buyScore);
      buyGate = `上证指数5分钟急跳水(${idxDelta5m}%)，暂缓买T防被大盘拖累`;
    } else if (idxAtI && idxDelta5m >= 0.22 && pos <= 30 && !isWaterfallDown) {
      buyScore += 5;
    }
    // 强防接飞刀门禁 1：单边下杀/阴跌体制（持续压在均价线下方且未形成止跌底），强制屏蔽买T与挂买预警
    if (isWaterfallDown) {
      buyScore = Math.min(42, buyScore);
      buyGate = '单边下杀阴跌中（均价线向下且未形成止跌底），已强制屏蔽买T防接飞刀';
    } else if (p <= soFarLow && p < prev1 && volRatio3m >= 1.15) {
      buyScore = Math.min(44, buyScore);
      buyGate = '分时放量创日内新低杀跌中，触发防接飞刀拦截';
    } else if (dev <= -0.5 && barsSinceLow < 5) {
      // 刚创新低不到 5 分钟的小反抽极易成为下跌中继，必须等二次不破前低确认止跌
      buyScore = Math.min(52, buyScore);
      buyGate = '刚创日内新低不足 5 分钟，防下跌中继小反抽，等二次不破前低再买T';
    }
    if (holding.fundamentalRisk === 'high' && !turningUp && dev < -0.25) {
      buyScore = Math.min(46, buyScore);
      buyGate = buyGate || '弱势股未企稳拐头，仅限先卖后买回补';
    }

    // 第 6 实时因子：五档盘口委比 + 内外盘主力资金（仅校准最新实时帧，绝不篡改历史分钟标记！）
    let obSellAdj = 0;
    let obBuyAdj = 0;
    let obSellDesc = '未接入实时五档';
    let obBuyDesc = '未接入实时五档';
    const isLatestFrame = i === bars.length - 1;
    if (isLatestFrame && orderBook) {
      const wb = Number(orderBook.weibiPct || 0);
      const ar = Number(orderBook.activeRatioPct || 0);
      if (wb <= -30 && ar <= -10) {
        obSellAdj = 8;
        obBuyAdj = -6;
      } else if (ar <= -18 || wb <= -35) {
        obSellAdj = 5;
        obBuyAdj = -4;
      } else if (wb >= 30 && ar >= 10) {
        obBuyAdj = 8;
        obSellAdj = -6;
      } else if (ar >= 18 || wb >= 35) {
        obBuyAdj = 5;
        obSellAdj = -4;
      }
      if (obSellAdj !== 0) sellScore = clamp(sellScore + obSellAdj, 0, 100);
      if (obBuyAdj !== 0 && !buyGate) buyScore = clamp(buyScore + obBuyAdj, 0, 100);
      obSellDesc = `委比 ${wb >= 0 ? '+' : ''}${wb}% · 内外盘净买 ${ar >= 0 ? '+' : ''}${ar}%（${orderBook.pressureLabel}）`;
      obBuyDesc = obSellDesc;
    }
    buyScore = clamp(buyScore, 0, 100);

    const sellFactorsList = [
      { name: '偏离均价(VWAP)', score: s1, max: 30, detail: `现价偏离黄线 ${dev >= 0 ? '+' : ''}${round2(dev)}%（参考阈值 +${round2(adaptDev)}%）` },
      { name: '日内区间高位', score: s2, max: 25, detail: `处于分时波段 ${round2(pos)}% 高位分位` },
      { name: '冲高拐头确认', score: s3, max: 25, detail: s3Desc },
      { name: '分时量价滞涨', score: s4, max: 10, detail: s4Desc },
      { name: '1分钟短线超买', score: s5, max: 10, detail: `1m RSI(9)=${rsi1m}` },
    ];
    const buyFactorsList = [
      { name: '偏离/回踩均价', score: b1, max: 30, detail: b1Desc },
      { name: '日内区间低位', score: b2, max: 25, detail: `处于分时波段 ${round2(pos)}% 低位分位` },
      { name: '止跌企稳拐头', score: b3, max: 25, detail: b3Desc },
      { name: '缩量止跌/承接', score: b4, max: 10, detail: b4Desc },
      { name: '1分钟短线超卖', score: b5, max: 10, detail: `1m RSI(9)=${rsi1m}` },
    ];
    if (isLatestFrame && orderBook) {
      sellFactorsList.push({ name: '五档盘口&内外盘', score: Math.max(0, obSellAdj), max: 8, detail: obSellDesc });
      buyFactorsList.push({ name: '五档盘口&内外盘', score: Math.max(0, obBuyAdj), max: 8, detail: obBuyDesc });
    }
    if (isLatestFrame && idxAtI) {
      const alphaDesc = `上证 ${idxPctAtI >= 0 ? '+' : ''}${idxPctAtI}%（5m ${idxDelta5m >= 0 ? '+' : ''}${idxDelta5m}%）· 相对大盘 ${relativeAlphaAtI >= 0 ? '+' : ''}${relativeAlphaAtI}%`;
      sellFactorsList.push({ name: '大盘分时联动', score: idxDelta5m <= -0.22 ? 6 : 0, max: 6, detail: alphaDesc });
      buyFactorsList.push({ name: '大盘分时联动', score: idxDelta5m >= 0.22 ? 5 : 0, max: 6, detail: alphaDesc });
    }

    return {
      devPct: round2(dev),
      posPct: round2(pos),
      soFarAmp: round2(soFarAmp),
      adaptDev: round2(adaptDev),
      rsi1m,
      volRatio3m,
      turningDown,
      turningUp,
      isWaterfallDown,
      isStrongSqueezeUp,
      hasBaseStructure,
      barsSinceLow,
      idxPctAtI,
      idxDelta5m,
      relativeAlphaAtI,
      sellScore,
      buyScore,
      sellGate,
      buyGate,
      sellFactors: sellFactorsList,
      buyFactors: buyFactorsList,
      sellReason: s3 >= 14 ? `${s3Desc} · 偏离均价 ${dev >= 0 ? '+' : ''}${round2(dev)}%` : `高位偏离均价 +${round2(dev)}% (${round2(pos)}%分位)`,
      buyReason: b3 >= 14 ? `${b3Desc} · 偏离均价 ${dev >= 0 ? '+' : ''}${round2(dev)}%` : `${b1Desc} (${round2(pos)}%分位)`,
    };
  };

  const markers = [];
  let lastSellIdx = -30;
  let lastBuyIdx = -30;
  let lastSide = null;
  let sameSideStreak = 0;
  let lastSellPrice = 0;
  let lastBuyPrice = Infinity;
  let latestEval = null;

  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const barHi = b.high || b.close;
    const barLo = b.low || b.close;
    if (barHi >= soFarHigh) {
      soFarHigh = barHi;
      lastNewHighIdx = i;
    }
    if (barLo <= soFarLow) {
      soFarLow = barLo;
      lastNewLowIdx = i;
    }
    if (i >= 3) {
      if (barHi > postOpenHigh) postOpenHigh = barHi;
      if (barLo < postOpenLow) postOpenLow = barLo;
    }
    cumVol += b.volume || 0;

    if (i < 6) continue; // 前 6 分钟开盘撮合剧烈抖动，先建立均价基线
    const ev = evalMinute(i);
    if (i === bars.length - 1) latestEval = ev;

    // 严格零未来函数：仅使用截至当前第 i 分钟已走出的真实振幅与开盘前已知手续费门槛，绝不借用收盘后数据回改历史标签！
    const fullSoFarAmp = refPrev > 0 ? ((soFarHigh - soFarLow) / refPrev) * 100 : 0;
    const isNarrowAtPoint = Math.max(ev.soFarAmp, fullSoFarAmp) < minProfitableAmpAtOpen;
    const repeatStep = Math.max(0.009, (ev.adaptDev || 0.5) / 100);

    // 严格防刷屏与防接飞刀/卖飞：任何风控门禁激活时绝不发图上买卖点标记（动态承接盘前推演硬阈值）
    const canEmitSell =
      !ev.sellGate &&
      ev.sellScore >= sellThreshold &&
      ev.sellScore >= ev.buyScore + 12 &&
      (ev.turningDown || ev.sellScore >= Math.max(76, sellThreshold + 12)) &&
      (b.time || '') < '14:45' &&
      (lastSide !== 'S'
        ? i - lastBuyIdx >= 10 && i - lastSellIdx >= 16
        : sameSideStreak < 3 && i - lastSellIdx >= 25 && b.close >= lastSellPrice * (1 + repeatStep));

    const canEmitBuy =
      !ev.buyGate &&
      ev.buyScore >= buyThreshold &&
      ev.buyScore >= ev.sellScore + 12 &&
      (!pmRestrictBuy || ev.hasBaseStructure) &&
      (ev.turningUp || ev.buyScore >= Math.max(76, buyThreshold + 10)) &&
      (lastSide !== 'B'
        ? i - lastSellIdx >= 10 && i - lastBuyIdx >= 16
        : sameSideStreak < 2 && i - lastBuyIdx >= 25 && b.close <= lastBuyPrice * (1 - repeatStep));

    if (canEmitSell) {
      markers.push({
        index: i,
        time: b.time,
        type: 'S',
        price: round2(b.close),
        vwap: round4(b.vwap || b.close),
        devPct: ev.devPct,
        score: ev.sellScore,
        strong: ev.sellScore >= 68 && !isNarrowAtPoint,
        narrow: isNarrowAtPoint,
        reason: ev.sellReason,
        label: isNarrowAtPoint
          ? `分时偏高参考 ${b.close.toFixed(2)}（${ev.sellScore}分 · 窄幅扣费薄）`
          : `分时卖T ${b.close.toFixed(2)}（${ev.sellScore}分 · ${ev.sellReason}）`,
      });
      sameSideStreak = lastSide === 'S' ? sameSideStreak + 1 : 1;
      lastSellIdx = i;
      lastSellPrice = b.close;
      lastSide = 'S';
    } else if (canEmitBuy) {
      markers.push({
        index: i,
        time: b.time,
        type: 'B',
        price: round2(b.close),
        vwap: round4(b.vwap || b.close),
        devPct: ev.devPct,
        score: ev.buyScore,
        strong: ev.buyScore >= 68 && !isNarrowAtPoint,
        narrow: isNarrowAtPoint,
        reason: ev.buyReason,
        label: isNarrowAtPoint
          ? `分时偏低参考 ${b.close.toFixed(2)}（${ev.buyScore}分 · 窄幅扣费薄）`
          : `分时买T ${b.close.toFixed(2)}（${ev.buyScore}分 · ${ev.buyReason}）`,
      });
      sameSideStreak = lastSide === 'B' ? sameSideStreak + 1 : 1;
      lastBuyIdx = i;
      lastBuyPrice = b.close;
      lastSide = 'B';
    }
  }

  if (!latestEval && bars.length > 0) {
    latestEval = evalMinute(bars.length - 1);
  }
  const intradaySellScore = latestEval?.sellScore ?? 0;
  const intradayBuyScore = latestEval?.buyScore ?? 0;
  const intradaySellFactors = latestEval?.sellFactors ?? [];
  const intradayBuyFactors = latestEval?.buyFactors ?? [];

  let intradayStatus = 'WAIT';
  let intradayActionLabel = '⚪ 分时观望 · 等偏离均价';
  let intradayActionTone = 'wait';
  let intradayAdvice = `分时贴近均价线(${currentVwap.toFixed(2)})运行，暂无高胜率做 T 信号。等冲入红带卖区(${tSellLow.toFixed(2)}~${tSellHigh.toFixed(2)})拐头卖，或回落绿带买区(${tBuyLow.toFixed(2)}~${tBuyHigh.toFixed(2)})企稳买。`;

  if (intradaySellScore >= 60 && intradaySellScore >= intradayBuyScore) {
    if (canCoverFee) {
      intradayStatus = 'T_SELL';
      intradayActionLabel = `🔴 分时卖T信号 (${intradaySellScore}分)`;
      intradayActionTone = 'sell';
      intradayAdvice = `分时卖出共振 ${intradaySellScore}/100！现价 ${currentPrice.toFixed(2)} 偏离均价 ${vwapDevPct >= 0 ? '+' : ''}${vwapDevPct}%（${latestEval?.sellReason || ''}），可观察反 T 先卖 ${suggestShares} 股，等回落至 ${tBuyHigh.toFixed(2)} 附近接回。`;
    } else {
      intradayStatus = 'T_SELL_NARROW';
      intradayActionLabel = `🟡 分时偏高 · 今日窄幅(${amplitudePct}%)`;
      intradayActionTone = 'warn';
      intradayAdvice = `分时处于当日偏高位置（${intradaySellScore}分），但今日全天振幅仅 ${amplitudePct}%（往返万2.5手续费需约 ${feeBreakEvenPct}%），实盘硬做 T 空间较薄，建议谨慎或只挂高价单。`;
    }
  } else if (intradayBuyScore >= 60 && intradayBuyScore > intradaySellScore) {
    if (canCoverFee) {
      intradayStatus = 'T_BUY';
      intradayActionLabel = `🟢 分时买T信号 (${intradayBuyScore}分)`;
      intradayActionTone = 'buy';
      intradayAdvice =
        holding.fundamentalRisk === 'high'
          ? `分时买入共振 ${intradayBuyScore}/100！现价 ${currentPrice.toFixed(2)}（${latestEval?.buyReason || ''}），若盘中已先反 T 卖出可在此接回 ${suggestShares} 股；弱势股正 T 抄底务必轻仓设好止损。`
          : `分时买入共振 ${intradayBuyScore}/100！现价 ${currentPrice.toFixed(2)}（${latestEval?.buyReason || ''}），可观察正 T 先买 ${suggestShares} 股（或反 T 低位接回），目标冲高至 ${tSellLow.toFixed(2)} 附近卖底仓锁差价。`;
    } else {
      intradayStatus = 'T_BUY_NARROW';
      intradayActionLabel = `🔵 分时偏低 · 今日窄幅(${amplitudePct}%)`;
      intradayActionTone = 'buy';
      intradayAdvice = `分时处于当日偏低支撑（${intradayBuyScore}分），但今日振幅仅 ${amplitudePct}%（扣费门槛 ${minProfitableAmpPct}%），除非已先卖高价否则不建议为微小差价盲目加仓。`;
    }
  } else if (!canCoverFee && bars.length > 30) {
    intradayStatus = 'NARROW';
    intradayActionLabel = `⚪ 窄幅震荡(${amplitudePct}%) · 慎做T`;
    intradayActionTone = 'wait';
    intradayAdvice = `今日振幅 ${amplitudePct}% 偏窄（按 ${suggestShares} 股测算往返手续费 ¥${estIntradayTrip.totalFees.toFixed(2)}，占 ${feeBreakEvenPct}%）。分时图上已用浅色标出日内高低结构参考点，但实盘强做 T 容易白打工，优先盯波动更大的票（如振幅 ≥ 2%）。`;
  } else if (latestEval?.isWaterfallDown) {
    intradayStatus = 'WATERFALL_GUARD';
    intradayActionLabel = `🛡️ 单边阴跌 · 禁接飞刀`;
    intradayActionTone = 'warn';
    intradayAdvice = `分时处于单边下杀（持续压在均价线 ${currentVwap.toFixed(2)} 下方且未形成止跌底），已自动屏蔽买T信号与挂买预警，严禁盲目抄底接飞刀！若早盘已先反 T 卖出，等连续 6 分钟不再创新低且拐头站上短期均线再接回。`;
  } else if (intradaySellScore >= 48 && intradaySellScore >= intradayBuyScore) {
    intradayStatus = 'T_SELL_PREP';
    intradayActionLabel = `🟡 临近分时卖T区 (${intradaySellScore}分)`;
    intradayActionTone = 'warn';
    intradayAdvice = `分时向卖T区（${tSellLow.toFixed(2)}~${tSellHigh.toFixed(2)}）靠拢，密切盯盘：若继续放量逼空不卖飞，一旦出现冲高回落拐头立即反 T 卖出 ${suggestShares} 股。`;
  } else if (intradayBuyScore >= 48 && intradayBuyScore > intradaySellScore && !latestEval?.buyGate) {
    intradayStatus = 'T_BUY_PREP';
    intradayActionLabel = `🔵 临近分时买T区 (${intradayBuyScore}分)`;
    intradayActionTone = 'buy';
    intradayAdvice = `分时向买T区（${tBuyLow.toFixed(2)}~${tBuyHigh.toFixed(2)}）回踩，等待缩量不再创新低且分时拐头向上再低吸/回补 ${suggestShares} 股。`;
  }

  // 开盘强弱画像（09:30~09:45 早盘 15 分钟振幅与跳空方向 -> 自动判断今日偏正T还是偏反T）
  const openPrice = bars.length ? bars[0].open || bars[0].close : currentPrice;
  const openGapPct = refPrev > 0 ? round2(((openPrice - refPrev) / refPrev) * 100) : 0;
  const earlyBars = bars.filter((b, idx) => (b.time ? b.time <= '09:45' : idx <= 15));
  const effEarly = earlyBars.length ? earlyBars : bars.slice(0, 16);
  const earlyHigh = effEarly.length ? Math.max(...effEarly.map((b) => b.high || b.close)) : currentPrice;
  const earlyLow = effEarly.length ? Math.min(...effEarly.map((b) => b.low || b.close)) : currentPrice;
  const earlyAmpPct = refPrev > 0 ? round2(((earlyHigh - earlyLow) / refPrev) * 100) : amplitudePct;
  const earlyLastClose = effEarly.length ? effEarly[effEarly.length - 1].close : currentPrice;
  const earlyTrendPct = openPrice > 0 ? round2(((earlyLastClose - openPrice) / openPrice) * 100) : 0;

  let recommendedTMode = 'BOTH';
  let recommendedTLabel = '正反T均可（双向震荡·先触区先做）';
  let recommendedTTone = 'info';
  if (!canCoverFee) {
    recommendedTMode = 'SKIP';
    recommendedTLabel = `观望慎做（振幅${amplitudePct}%·扣5元佣金薄）`;
    recommendedTTone = 'wait';
  } else if (latestEval?.isWaterfallDown) {
    recommendedTMode = 'REVERSE_T';
    recommendedTLabel = '反T优先（单边阴跌·禁盲目正T接飞刀）';
    recommendedTTone = 'sell';
  } else if (holding.fundamentalRisk === 'high' && changePct <= 0) {
    recommendedTMode = 'REVERSE_T';
    recommendedTLabel = '反T优先（弱势股冲高先卖·正T慎抄底）';
    recommendedTTone = 'sell';
  } else if (openGapPct >= 0.55 || earlyTrendPct >= 0.65 || vwapDevPct >= 0.45) {
    recommendedTMode = 'REVERSE_T';
    recommendedTLabel = '反T优先（开盘冲高先卖底仓·回落接回）';
    recommendedTTone = 'sell';
  } else if (openGapPct <= -0.55 || earlyTrendPct <= -0.65 || vwapDevPct <= -0.45) {
    recommendedTMode = 'FORWARD_T';
    recommendedTLabel = '正T优先（急跌企稳先买·拉高卖底仓）';
    recommendedTTone = 'buy';
  }

  // 两级提前挂单预警（必须先通过防接飞刀/防卖飞风控门禁，绝不在单边砸盘时无脑催促挂买单！）
  const distToTSellPct = currentPrice > 0 ? round2(((tSellLow - currentPrice) / currentPrice) * 100) : 99;
  const distToTBuyPct = currentPrice > 0 ? round2(((currentPrice - tBuyHigh) / currentPrice) * 100) : 99;
  const latestTime = latest?.time || '10:00';
  const buyBlocked = Boolean(latestEval?.buyGate) || Boolean(latestEval?.isWaterfallDown);
  const sellBlocked = Boolean(latestEval?.sellGate) || Boolean(latestEval?.isStrongSqueezeUp);
  let preAlert = null;
  if (canCoverFee) {
    const nearSell = !sellBlocked && latestTime < '14:45' && intradaySellScore >= preSellThreshold && (distToTSellPct <= 0.3 || intradaySellScore >= preSellThreshold + 4);
    const nearBuy = !buyBlocked && intradayBuyScore >= preBuyThreshold && (distToTBuyPct <= 0.3 || intradayBuyScore >= preBuyThreshold + 4);
    if (nearSell && intradaySellScore >= intradayBuyScore) {
      const isTrig = intradaySellScore >= sellThreshold;
      preAlert = {
        side: 'S',
        level: isTrig ? 'TRIGGER' : 'PRE',
        distPct: Math.max(0, distToTSellPct),
        targetPrice: tSellLow,
        shares: suggestShares,
        score: intradaySellScore,
        time: latestTime,
        title: isTrig ? `🔴 卖T触发 · ${holding.name}` : `⏳ 提前挂卖单预警 · ${holding.name}`,
        message: isTrig
          ? `现价 ${currentPrice.toFixed(2)} 已触发卖T(${intradaySellScore}分)，参考卖出 ${suggestShares} 股。`
          : `现价 ${currentPrice.toFixed(2)} 距卖T区(${tSellLow.toFixed(2)})仅 ${Math.max(0, distToTSellPct)}%，可提前切到东方财富准备挂卖 ${suggestShares} 股！`,
      };
    } else if (nearBuy && intradayBuyScore > intradaySellScore) {
      const isTrig = intradayBuyScore >= buyThreshold;
      preAlert = {
        side: 'B',
        level: isTrig ? 'TRIGGER' : 'PRE',
        distPct: Math.max(0, distToTBuyPct),
        targetPrice: tBuyHigh,
        shares: suggestShares,
        score: intradayBuyScore,
        time: latestTime,
        title: isTrig ? `🟢 买T触发 · ${holding.name}` : `⏳ 提前挂买单预警 · ${holding.name}`,
        message: isTrig
          ? `现价 ${currentPrice.toFixed(2)} 已触发买T(${intradayBuyScore}分)，参考正T低吸/反T接回 ${suggestShares} 股。`
          : `现价 ${currentPrice.toFixed(2)} 距买T区(${tBuyHigh.toFixed(2)})仅 ${Math.max(0, distToTBuyPct)}%，可提前去东方财富准备挂买 ${suggestShares} 股！`,
      };
    }
  }

  const latestIdxPct = latestEval?.idxPctAtI ?? (cleanIdxBars.length ? cleanIdxBars[cleanIdxBars.length - 1].pct : null);
  const latestIdxDelta5m = latestEval?.idxDelta5m ?? 0;
  const relativeAlphaPct = latestIdxPct !== null ? round2(changePct - latestIdxPct) : null;

  return {
    code: holding.code,
    name: holding.name,
    prevClose: round4(refPrev),
    openPrice: round2(openPrice),
    openGapPct,
    earlyAmpPct,
    earlyTrendPct,
    currentPrice: round2(currentPrice),
    currentVwap: round4(currentVwap),
    vwapDevPct,
    changePct,
    dayHigh: round2(dayHigh),
    dayLow: round2(dayLow),
    amplitudePct,
    tSellLine,
    tBuyLine,
    tSellLow,
    tSellHigh,
    tBuyLow,
    tBuyHigh,
    distToTSellPct,
    distToTBuyPct,
    bandPct,
    feeBreakEvenPct,
    minProfitableAmpPct,
    canCoverFee,
    suggestShares,
    estNetProfit: estIntradayTrip.netProfit,
    estFees: estIntradayTrip.totalFees,
    sellThreshold,
    buyThreshold,
    preMarketCoupling,
    orderBook,
    indexContext: cleanIdxBars.length
      ? {
          name: '上证指数',
          currentPct: latestIdxPct,
          change5mPct: latestIdxDelta5m,
          relativeAlphaPct,
          bars: cleanIdxBars,
        }
      : null,
    recommendedTMode,
    recommendedTLabel,
    recommendedTTone,
    preAlert,
    intradaySellScore,
    intradayBuyScore,
    intradaySellFactors,
    intradayBuyFactors,
    intradaySellGate: latestEval?.sellGate || '',
    intradayBuyGate: latestEval?.buyGate || '',
    intradayStatus,
    intradayActionLabel,
    intradayActionTone,
    intradayAdvice,
    markers,
    bars,
  };
}

/**
 * 早盘做 T 候选雷达（9:25~9:45 黄金筛选 + 全天实时滚动 Top 3）
 * 严格按「早盘振幅 + 竞价跳空动量 + 实时量比 + 扣最低 5 元佣金后净收益 + 方向清晰度」打分排序
 */
export function buildMorningTRadar({ items = [], session = null, now = new Date() }) {
  const utcMs = now.getTime() + now.getTimezoneOffset() * 60000;
  const bj = new Date(utcMs + 8 * 3600000);
  const hhmm = bj.getHours() * 100 + bj.getMinutes();

  let phaseLabel = '📊 今日做 T 雷达排行（已收盘复盘）';
  let isMorningPrime = false;
  if (session?.isTrading) {
    if (hhmm >= 915 && hhmm <= 950) {
      isMorningPrime = true;
      phaseLabel = '🔥 早盘黄金雷达（9:25~9:45 竞价与早盘振幅筛选）';
    } else {
      phaseLabel = '📡 盘中实时做 T 雷达（按早盘+当前活力滚动排名）';
    }
  } else if (session?.phase === 'lunch_break') {
    phaseLabel = '📡 午间做 T 雷达（下午开盘重点盯前 3）';
  }

  const scored = items.map((it) => {
    const earlyAmp = Number(it.earlyAmpPct || 0);
    const dayAmp = Number(it.amplitudePct || 0);
    const effAmp = isMorningPrime ? Math.max(earlyAmp * 1.3, dayAmp) : Math.max(dayAmp, earlyAmp * 1.15);

    // 1) 振幅活力 (0~35)
    let fAmp = 0;
    if (effAmp >= 3.5) fAmp = 35;
    else if (effAmp >= 2.2) fAmp = 28;
    else if (effAmp >= 1.6) fAmp = 21;
    else if (effAmp >= 1.15) fAmp = 11;

    // 2) 竞价跳空与早盘 15 分钟动量 (0~20)
    const openMove = Math.max(Math.abs(Number(it.openGapPct || 0)), Math.abs(Number(it.earlyTrendPct || 0)));
    let fOpen = 2;
    if (openMove >= 2.0) fOpen = 20;
    else if (openMove >= 1.1) fOpen = 15;
    else if (openMove >= 0.55) fOpen = 9;

    // 3) 量能活跃度 (0~20)
    const vr = Number(it.volumeRatio || 1.0);
    let fVol = 4;
    if (vr >= 1.8) fVol = 20;
    else if (vr >= 1.3) fVol = 15;
    else if (vr >= 1.0) fVol = 9;

    // 4) 扣「最低 5 元佣金」后实盘净收益性价比 (0~15，亏手续费直接扣分)
    const net = Number(it.estNetProfit || 0);
    let fFee = 0;
    if (!it.canCoverFee || net <= 0) fFee = -10;
    else if (net >= 35) fFee = 15;
    else if (net >= 18) fFee = 11;
    else if (net >= 8) fFee = 7;
    else fFee = 3;

    // 5) 实盘信号与安全度 (0~10)
    let fSafe = 0;
    if (it.canCoverFee) fSafe += 5;
    if (it.preAlert || (it.markers || []).some((m) => !m.narrow)) fSafe += 5;
    if (it.fundamentalRisk === 'high' && Number(it.changePct || 0) < -0.5) fSafe -= 3;

    const radarScore = clamp(Math.round(fAmp + fOpen + fVol + fFee + fSafe), 0, 100);
    const qualified = Boolean(it.canCoverFee) && radarScore >= 45;

    const reasonParts = [];
    if (Math.abs(Number(it.openGapPct || 0)) >= 0.5) {
      reasonParts.push(`开盘${Number(it.openGapPct) > 0 ? '高开' : '低开'}${Math.abs(Number(it.openGapPct)).toFixed(2)}%`);
    }
    reasonParts.push(`早盘振幅${earlyAmp.toFixed(2)}%/全天${dayAmp.toFixed(2)}%`);
    if (vr >= 1.2) reasonParts.push(`量比${vr.toFixed(2)}`);
    reasonParts.push(net > 0 ? `扣5元佣金预估+${net.toFixed(1)}元` : `扣5元佣金空间不足`);

    return {
      ...it,
      radarScore,
      qualified,
      radarReason: reasonParts.join(' · '),
    };
  });

  scored.sort((a, b) => {
    if (a.qualified !== b.qualified) return a.qualified ? -1 : 1;
    if (b.radarScore !== a.radarScore) return b.radarScore - a.radarScore;
    return (b.amplitudePct || 0) - (a.amplitudePct || 0);
  });

  const allRanked = scored.map((item, idx) => ({ ...item, rank: idx + 1 }));
  const top3 = allRanked.slice(0, 3);

  return {
    phaseLabel,
    isMorningPrime,
    qualifiedCount: allRanked.filter((x) => x.qualified).length,
    top3,
    allRanked,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * 分钟级 K 线（1m / 5m / 15m / 30m / 60m）专属短线做 T 买卖点与标记引擎
 * 相比日 K 线：通道窗口、RSI/KDJ 敏感度、买卖区带间距均按日内做 T 节奏定制，确保点位当日可执行！
 */
export function buildMinuteKlinePayload({
  holding,
  period = '5m',
  bars = [],
  snapshot = null,
  feeConfig = DEFAULT_FEE_CONFIG,
}) {
  const safeBars = bars.map((b) => ({ ...b }));
  if (safeBars.length && snapshot?.price > 0) {
    const last = safeBars[safeBars.length - 1];
    last.close = round4(snapshot.price);
    last.high = Math.max(last.high, last.close);
    last.low = Math.min(last.low, last.close);
  }
  const closes = safeBars.map((b) => b.close);
  const ma5 = [];
  const ma10 = [];
  const ma20 = [];
  const markers = [];

  const price = safeBars.length ? safeBars[safeBars.length - 1].close : holding.currentPrice || holding.prevClose;
  const prevClose = snapshot?.prevClose || holding.prevClose || price;
  const pct = prevClose > 0 ? round2(((price - prevClose) / prevClose) * 100) : 0;

  // 短线周期越短，允许的价差间距越贴合当日振幅，但仍受万 2.5 手续费下限保护
  const suggestShares = Math.max(100, Math.min(500, Math.floor(((holding.shares || 300) * 0.25) / 100) * 100 || 100));
  const estSellFee = calculateTradeFee('sell', price, suggestShares, feeConfig).total;
  const estBuyFee = calculateTradeFee('buy', price, suggestShares, feeConfig).total;
  const feePct = price * suggestShares > 0 ? ((estSellFee + estBuyFee) / (price * suggestShares)) * 100 : 0.7;
  const periodSpreadFloor = period === '1m' ? 1.4 : period === '5m' ? 1.8 : period === '15m' ? 2.2 : 2.6;
  const minSpreadPct = Math.max(periodSpreadFloor, round2(feePct * 2.0 + 0.8));

  let lastSellIdx = -10;
  let lastBuyIdx = -10;
  const minGap = period === '1m' ? 15 : period === '5m' ? 6 : 4;

  for (let i = 0; i < safeBars.length; i++) {
    const sc = closes.slice(0, i + 1);
    ma5.push(i >= 4 ? sma(sc, 5) : null);
    ma10.push(i >= 9 ? sma(sc, 10) : null);
    ma20.push(i >= 19 ? sma(sc, 20) : null);

    if (i >= 16) {
      const win = safeBars.slice(Math.max(0, i - 24), i + 1);
      const hi = Math.max(...win.map((x) => x.high));
      const lo = Math.min(...win.map((x) => x.low));
      const span = Math.max(0.01, hi - lo);
      const posPct = ((safeBars[i].close - lo) / span) * 100;
      const rsi = computeRSI(sc, Math.min(14, i));
      const kdj = computeKDJ(win, 9);
      const b = safeBars[i];
      const upperPullback = b.high > 0 ? ((b.high - b.close) / b.high) * 100 : 0;
      const lowerRebound = b.low > 0 ? ((b.close - b.low) / b.low) * 100 : 0;

      // 卖出短线共振分（位置 + 超买 + 冲高回落）
      let sScore = (posPct >= 86 ? 35 : posPct >= 75 ? 20 : 0) + (rsi >= 70 ? 25 : rsi >= 62 ? 14 : 0) + (kdj.j >= 90 ? 20 : kdj.j >= 78 ? 10 : 0) + (upperPullback >= 0.3 ? 15 : 0);
      // 买入短线共振分（位置 + 超卖 + 下影止跌）
      let bScore = (posPct <= 14 ? 35 : posPct <= 25 ? 20 : 0) + (rsi <= 32 ? 25 : rsi <= 40 ? 14 : 0) + (kdj.j <= 15 ? 20 : kdj.j <= 28 ? 10 : 0) + (lowerRebound >= 0.3 ? 15 : 0);

      if (sScore >= 60 && i - lastSellIdx >= minGap) {
        markers.push({
          index: i,
          date: b.datetime || `${b.date} ${b.time}`,
          type: 'S',
          price: b.high,
          close: b.close,
          score: Math.min(100, sScore),
          label: `${period}卖T(${Math.min(100, sScore)}分)`,
          strong: sScore >= 72,
        });
        lastSellIdx = i;
      } else if (bScore >= 60 && i - lastBuyIdx >= minGap) {
        markers.push({
          index: i,
          date: b.datetime || `${b.date} ${b.time}`,
          type: 'B',
          price: b.low,
          close: b.close,
          score: Math.min(100, bScore),
          label: `${period}买T(${Math.min(100, bScore)}分)`,
          strong: bScore >= 72,
        });
        lastBuyIdx = i;
      }
    }
  }

  // 计算当前短线支撑/压力与实时打分
  const recentWin = safeBars.slice(-30);
  const hi30 = recentWin.length ? Math.max(...recentWin.map((x) => x.high)) : price * 1.02;
  const lo30 = recentWin.length ? Math.min(...recentWin.map((x) => x.low)) : price * 0.98;
  const mid30 = (hi30 + lo30) / 2;
  const boll = computeBOLL(closes, Math.min(20, closes.length));
  const curMa5 = ma5[ma5.length - 1] || price;
  const curMa10 = ma10[ma10.length - 1] || price;
  const curMa20 = ma20[ma20.length - 1] || price;
  const curRsi = computeRSI(closes, Math.min(14, Math.max(2, closes.length - 1)));
  const curKdj = computeKDJ(recentWin, 9);
  const posPct = hi30 > lo30 ? clamp(round2(((price - lo30) / (hi30 - lo30)) * 100), 0, 100) : 50;

  let sellLow = round2(Math.max(mid30 * (1 + minSpreadPct / 200), boll?.upper || hi30 * 0.995));
  let sellHigh = round2(Math.max(hi30, sellLow * 1.012));
  let buyHigh = round2(Math.min(mid30 * (1 - minSpreadPct / 200), boll?.lower || lo30 * 1.005));
  let buyLow = round2(Math.max(0.01, Math.min(lo30, buyHigh * 0.988)));

  if (buyHigh >= sellLow / (1 + minSpreadPct / 100)) {
    const center = (buyHigh + sellLow) / 2;
    const half = (center * (minSpreadPct / 100)) / 2;
    buyHigh = round2(Math.max(0.02, center - half));
    sellLow = round2(center + half);
    buyLow = round2(Math.max(0.01, buyHigh * 0.988));
    sellHigh = round2(sellLow * 1.012);
  }
  const stopLoss = round2(Math.max(0.01, buyLow * 0.985));
  const breakoutCancel = round2(sellHigh * 1.01);

  const curBar = safeBars[safeBars.length - 1] || { high: price, low: price, close: price };
  const upPull = curBar.high > 0 ? round2(((curBar.high - curBar.close) / curBar.high) * 100) : 0;
  const dnReb = curBar.low > 0 ? round2(((curBar.close - curBar.low) / curBar.low) * 100) : 0;

  const sPos = posPct >= 86 ? 30 : posPct >= 72 ? 18 : 0;
  const sOb = (curRsi >= 70 ? 15 : curRsi >= 62 ? 8 : 0) + (curKdj.j >= 90 ? 10 : curKdj.j >= 78 ? 5 : 0);
  const sInt = (upPull >= 0.25 ? 18 : 0) + (price >= sellLow ? 15 : 0);
  const sellScore = clamp(sPos + sOb + sInt, 0, 100);

  const bPos = posPct <= 14 ? 30 : posPct <= 28 ? 18 : 0;
  const bOs = (curRsi <= 32 ? 15 : curRsi <= 40 ? 8 : 0) + (curKdj.j <= 15 ? 10 : curKdj.j <= 28 ? 5 : 0);
  const bInt = (dnReb >= 0.25 ? 18 : 0) + (price <= buyHigh ? 15 : 0);
  let buyScore = clamp(bPos + bOs + bInt, 0, 100);

  const isWeak = holding.fundamentalRisk === 'high' && price < curMa20 && curMa5 <= curMa10;
  if (isWeak) buyScore = Math.min(40, buyScore);

  const regime = isWeak ? 'DOWNTREND_WEAK' : price >= curMa20 && curMa5 >= curMa10 ? 'TREND_UP' : 'RANGE';
  const regimeLabel = isWeak ? `${period}偏弱` : regime === 'TREND_UP' ? `${period}偏强` : `${period}震荡`;

  let action = 'WAIT';
  let actionLabel = `${period}观望等待`;
  let actionTone = 'wait';
  if (sellScore >= 65 && sellScore >= buyScore) {
    action = 'SELL_NOW';
    actionLabel = `🔴 ${period}做T卖点`;
    actionTone = 'sell';
  } else if (buyScore >= 65 && buyScore > sellScore) {
    action = 'BUY_NOW';
    actionLabel = `🟢 ${period}做T买点`;
    actionTone = 'buy';
  } else if (isWeak) {
    action = 'DEFEND';
    actionLabel = `🟠 ${period}弱势防守`;
    actionTone = 'warn';
  } else if (sellScore >= 50 && sellScore >= buyScore) {
    action = 'SELL_PREPARE';
    actionLabel = `🟡 ${period}临近卖T区`;
    actionTone = 'warn';
  } else if (buyScore >= 50 && buyScore > sellScore) {
    action = 'BUY_PREPARE';
    actionLabel = `🔵 ${period}临近买T区`;
    actionTone = 'buy';
  }

  const estTrip = calculateRoundTripT({
    sellPrice: sellLow,
    buyPrice: buyHigh,
    shares: suggestShares,
    baseShares: holding.shares || 300,
    costPrice: holding.costPrice || price,
    feeConfig,
    useSlippage: false,
  });

  const headline =
    action === 'SELL_NOW'
      ? `${period} 短线卖出共振 ${sellScore}/100！现价 ${price} 已贴近短线卖区（${sellLow}~${sellHigh}），可关注反 T 先卖 ${suggestShares} 股。`
      : action === 'BUY_NOW'
        ? `${period} 短线买入共振 ${buyScore}/100！现价 ${price} 回踩短线支撑区（${buyLow}~${buyHigh}），可关注回补/低吸 ${suggestShares} 股。`
        : `${period} 当前处于短线通道 ${posPct}% 分位（卖分 ${sellScore} / 买分 ${buyScore}），短线卖T区 ${sellLow}~${sellHigh}、买T区 ${buyLow}~${buyHigh}。`;

  const invalidation = `放量冲破 ${breakoutCancel} 元取消反 T 不追高；放量砸破 ${stopLoss} 元停止低吸回补。`;

  return {
    code: holding.code,
    name: holding.name,
    period,
    bars: safeBars,
    ma5,
    ma10,
    ma20,
    markers,
    plan: {
      code: holding.code,
      name: holding.name,
      shares: holding.shares || 300,
      costPrice: holding.costPrice || price,
      currentPrice: round2(price),
      changePct: pct,
      regime,
      regimeLabel,
      sellScore,
      buyScore,
      sellFactors: [
        { name: `${period}通道高位`, score: sPos, max: 30, detail: `近30根${period}处于 ${posPct}% 分位` },
        { name: '短线超买(RSI/KDJ)', score: sOb, max: 25, detail: `RSI=${curRsi}, KDJ.J=${curKdj.j}` },
        { name: '滞涨与触及卖区', score: sInt, max: 33, detail: `上影回落 ${upPull}% · 卖区下沿 ${sellLow}` },
      ],
      buyFactors: [
        { name: `${period}通道低位`, score: bPos, max: 30, detail: `近30根${period}处于 ${posPct}% 分位` },
        { name: '短线超卖(RSI/KDJ)', score: bOs, max: 25, detail: `RSI=${curRsi}, KDJ.J=${curKdj.j}` },
        { name: '下影企稳与触及买区', score: bInt, max: 33, detail: `下影回抽 ${dnReb}% · 买区上沿 ${buyHigh}` },
      ],
      action,
      actionLabel,
      actionTone,
      headline,
      invalidation,
      levels: {
        sellLow,
        sellHigh,
        buyLow,
        buyHigh,
        stopLoss,
        breakoutCancel,
        ma5: round2(curMa5),
        ma10: round2(curMa10),
        ma20: round2(curMa20),
        rsi: curRsi,
        kdjJ: curKdj.j,
        posIn20dPct: posPct,
        distToResistPct: Math.max(0, round2(((sellLow - price) / price) * 100)),
        distToSupportPct: Math.max(0, round2(((price - buyHigh) / price) * 100)),
      },
      suggestShares,
      estNetProfit: estTrip.netProfit,
      estFees: estTrip.totalFees,
    },
  };
}
