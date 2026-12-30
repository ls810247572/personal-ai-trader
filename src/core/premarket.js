/**
 * 每日盘前多维推演与挂单参考区间引擎（Pre-Market Multi-Dimensional Brief）
 *
 * 严格遵循零未来函数原则：
 *   - 所有「盘前推演」仅使用【前一完整交易日及以前】的真实公开数据，绝不借用当日盘中/收盘数据回改盘前结论。
 *   - 融合 4 大专业维度：
 *     1) 前一日大盘量能与技术面（上证/深成/创业板成交额、环比放缩量、均线位置与K线强弱）
 *     2) 前一日全市场情绪面（真实涨停家数、跌停家数、炸板率、最高连板高度、热点主线板块）
 *     3) 个股前一日量价与K线情绪形态（放量长上影/缩量长下影/光头阳/破位阴/十字星、收盘位置CLV、量比、ATR）
 *     4) 个股基本面与资金面（联动 F10 五维评级、扣非背离、两融融资净流向、限售解禁供给冲击）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { calculateRoundTripT, DEFAULT_FEE_CONFIG, round2, round4 } from './fees.js';
import { computeATR, computeRSI, sma as computeSMA } from './indicators.js';
import { CACHE_DIR, fetchHistoricalKlines, getAShareMarketSession } from './market_data.js';

const PREMARKET_MODULE_DIR = import.meta.url ? path.dirname(fileURLToPath(import.meta.url)) : process.cwd();
const IS_SERVERLESS = Boolean(process.env.VERCEL || process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME);
const PM_CACHE_DIR = IS_SERVERLESS ? '/tmp/personal-ai-trader-cache' : CACHE_DIR || path.resolve(PREMARKET_MODULE_DIR, '../../data/market_cache');

const macroMemCache = new Map();

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

export function getBeijingDateStr(now = new Date()) {
  const utcMs = now.getTime() + now.getTimezoneOffset() * 60000;
  const bj = new Date(utcMs + 8 * 3600000);
  const y = bj.getUTCFullYear();
  const m = String(bj.getUTCMonth() + 1).padStart(2, '0');
  const d = String(bj.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function readDiskCache(key) {
  try {
    const file = path.join(PM_CACHE_DIR, `${key}.json`);
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {}
  return null;
}

function writeDiskCache(key, data) {
  try {
    if (!fs.existsSync(PM_CACHE_DIR)) fs.mkdirSync(PM_CACHE_DIR, { recursive: true });
    fs.writeFileSync(path.join(PM_CACHE_DIR, `${key}.json`), JSON.stringify(data, null, 2), 'utf8');
  } catch {}
}

async function fetchJsonSafe(url, headers = {}, timeoutMs = 5500) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
      ...headers,
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.json();
}

async function fetchJsonWithRetry(url, headers = {}, timeoutMs = 5500, retries = 2) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fetchJsonSafe(url, headers, timeoutMs);
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 220 * (attempt + 1)));
      }
    }
  }
  throw lastErr;
}

/**
 * 拉取单个指数最近 N 个交易日日线（优先东财含真实成交额，2.5s 快速单次尝试不拖慢，失败 150ms 秒切腾讯日线）
 */
async function fetchIndexDailyBars(secid, tencentSym, limit = 30) {
  try {
    const url =
      `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${encodeURIComponent(secid)}` +
      `&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61&klt=101&fqt=0&end=20500101&lmt=${limit}`;
    const json = await fetchJsonSafe(url, { Referer: 'https://quote.eastmoney.com/' }, 2600);
    const lines = json?.data?.klines || [];
    const bars = lines
      .map((line) => {
        const p = String(line).split(',');
        if (p.length < 7) return null;
        return {
          date: p[0],
          open: Number(p[1]),
          close: Number(p[2]),
          high: Number(p[3]),
          low: Number(p[4]),
          volume: Number(p[5]) || 0,
          amount: Number(p[6]) || 0, // 真实成交额（元）
          ampPct: Number(p[7]) || 0,
          changePct: Number(p[8]) || 0,
        };
      })
      .filter((b) => b && Number.isFinite(b.close) && b.close > 0);
    if (bars.length >= 5) return { bars, source: 'eastmoney' };
  } catch {}

  // 兜底：腾讯日线（无元级成交额，但有真实量与价）
  try {
    const url = `https://ifzq.gtimg.cn/appstock/app/fqkline/get?param=${encodeURIComponent(tencentSym)},day,,,${limit},`;
    const json = await fetchJsonSafe(url, { Referer: 'https://gu.qq.com/' }, 4500);
    const rows = json?.data?.[tencentSym]?.day || [];
    const bars = rows
      .map((r, idx) => {
        const open = Number(r[1]);
        const close = Number(r[2]);
        const high = Number(r[3]);
        const low = Number(r[4]);
        const volume = Number(r[5]) || 0;
        const prev = idx > 0 ? Number(rows[idx - 1][2]) : open;
        return {
          date: String(r[0]),
          open,
          close,
          high,
          low,
          volume,
          amount: 0,
          ampPct: prev > 0 ? round2(((high - low) / prev) * 100) : 0,
          changePct: prev > 0 ? round2(((close - prev) / prev) * 100) : 0,
        };
      })
      .filter((b) => Number.isFinite(b.close) && b.close > 0);
    if (bars.length >= 5) return { bars, source: 'tencent' };
  } catch {}

  return { bars: [], source: 'none' };
}

/**
 * 拉取指定日期的全市场涨停池、跌停池与炸板池情绪数据（东财公开接口：错峰+重试防丢包，绝不把拉取失败伪造成 0）
 */
async function fetchMarketSentimentForDate(dateYYYYMMDD) {
  const base = 'https://push2ex.eastmoney.com';
  const common = `ut=7eea3edcaed734bea9cbfc24409ed989&dpt=wz.ztzt&Pageindex=0&pagesize=80&date=${dateYYYYMMDD}`;
  const hdrs = { Referer: 'https://quote.eastmoney.com/' };

  let ztData = null;
  let dtData = null;
  let zbData = null;
  try {
    ztData = (await fetchJsonWithRetry(`${base}/getTopicZTPool?${common}&sort=lbc%3Adesc`, hdrs, 5500, 2))?.data || null;
  } catch {}
  await new Promise((r) => setTimeout(r, 120));
  try {
    dtData = (await fetchJsonWithRetry(`${base}/getTopicDTPool?${common}&sort=fund%3Aasc`, hdrs, 5500, 2))?.data || null;
  } catch {}
  await new Promise((r) => setTimeout(r, 120));
  try {
    zbData = (await fetchJsonWithRetry(`${base}/getTopicZBPool?${common}&sort=fbt%3Aasc`, hdrs, 5500, 2))?.data || null;
  } catch {}

  if (!ztData && !dtData && !zbData) return null;

  const limitUpCount = ztData && Number.isFinite(Number(ztData.tc)) ? Number(ztData.tc) : null;
  const limitDownCount = dtData && Number.isFinite(Number(dtData.tc)) ? Number(dtData.tc) : null;
  const blownLimitCount = zbData && Number.isFinite(Number(zbData.tc)) ? Number(zbData.tc) : null;
  const ztPool = Array.isArray(ztData?.pool) ? ztData.pool : [];
  const maxBoardHeight = ztPool.length ? ztPool.reduce((mx, x) => Math.max(mx, Number(x.lbc || 1)), 0) : null;

  // 统计涨停最集中的前 4 大热点行业
  const sectorMap = new Map();
  for (const item of ztPool) {
    const sec = String(item.hybk || '').trim();
    if (!sec) continue;
    sectorMap.set(sec, (sectorMap.get(sec) || 0) + 1);
  }
  const hotSectors = [...sectorMap.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([name, count]) => ({ name, count }));

  const blownRatePct =
    limitUpCount !== null && blownLimitCount !== null
      ? limitUpCount + blownLimitCount > 0
        ? round2((blownLimitCount / (limitUpCount + blownLimitCount)) * 100)
        : 0
      : null;

  return {
    qdate: String(ztData?.qdate || dtData?.qdate || zbData?.qdate || dateYYYYMMDD),
    complete: limitUpCount !== null && limitDownCount !== null && blownLimitCount !== null,
    limitUpCount,
    limitDownCount,
    blownLimitCount,
    blownRatePct,
    maxBoardHeight,
    hotSectors,
  };
}

/**
 * 截取严格位于【当前交易日之前】的完整历史日线（保证盘前推演 100% 零未来函数）
 */
export function getCompletedBarsBeforeToday(bars = [], todayStr = getBeijingDateStr(), isAfterClose = false) {
  if (!Array.isArray(bars) || !bars.length) return [];
  // 若已过 15:00 收盘，今日日线已收盘定型，可用于推演【下一交易日盘前】；盘前/盘中则严格只取 date < todayStr
  const filtered = isAfterClose ? bars : bars.filter((b) => String(b.date || '') < todayStr);
  return filtered.length >= 2 ? filtered : bars.slice(0, Math.max(1, bars.length - 1));
}

/**
 * 拉取前一日完整大盘宏观上下文（指数日线 + 两市成交额 + 涨跌停炸板情绪）
 */
export async function fetchMarketMacroContext({ forceRefresh = false } = {}) {
  const todayStr = getBeijingDateStr();
  const session = getAShareMarketSession();
  const isAfterClose = session.phase === 'after_close' || session.phase === 'weekend';
  const cacheKey = `premarket_macro_${todayStr}_${isAfterClose ? 'nextday' : 'today'}`;

  if (!forceRefresh) {
    const mem = macroMemCache.get(cacheKey);
    if (mem && Date.now() < mem.expiresAt) return mem.value;
    const disk = readDiskCache(cacheKey);
    const diskHealthy =
      disk &&
      disk.indices?.sh?.length >= 5 &&
      disk.indices?.sz?.length >= 5 &&
      disk.sentiment?.complete === true;
    if (diskHealthy && Date.now() - Date.parse(disk.fetchedAt || 0) < 30 * 60 * 1000) {
      macroMemCache.set(cacheKey, { value: disk, expiresAt: Date.now() + 15 * 60 * 1000 });
      return disk;
    }
  }

  // 错峰拉取三大指数，避免东财 push2his 同毫秒并发限流丢包
  const shRes = await fetchIndexDailyBars('1.000001', 'sh000001', 30);
  await new Promise((r) => setTimeout(r, 120));
  const szRes = await fetchIndexDailyBars('0.399001', 'sz399001', 30);
  await new Promise((r) => setTimeout(r, 120));
  const cyRes = await fetchIndexDailyBars('0.399006', 'sz399006', 30);

  const shBars = getCompletedBarsBeforeToday(shRes.bars, todayStr, isAfterClose);
  const szBars = getCompletedBarsBeforeToday(szRes.bars, todayStr, isAfterClose);
  const cyBars = getCompletedBarsBeforeToday(cyRes.bars, todayStr, isAfterClose);

  const refDate = shBars.length ? shBars[shBars.length - 1].date : todayStr;
  const refDateCompact = refDate.replace(/-/g, '');
  const sentiment = await fetchMarketSentimentForDate(refDateCompact).catch(() => null);

  const payload = {
    targetLabel: isAfterClose ? '下一交易日盘前推演' : `${todayStr} 早盘前推演`,
    refTradeDate: refDate,
    todayDate: todayStr,
    isAfterClose,
    source: shRes.source,
    fetchedAt: new Date().toISOString(),
    indices: {
      sh: shBars,
      sz: szBars,
      cy: cyBars,
    },
    sentiment,
  };

  const isHealthy = shBars.length >= 5 && szBars.length >= 5 && sentiment?.complete === true;

  // 仅当两市成交额与涨跌停池全部完整时才做长缓存；若局部超时则仅缓存 20 秒便于自动自愈
  macroMemCache.set(cacheKey, { value: payload, expiresAt: Date.now() + (isHealthy ? 15 * 60 * 1000 : 20 * 1000) });
  if (isHealthy) writeDiskCache(cacheKey, payload);
  return payload;
}

function summarizeIndex(name, code, bars = []) {
  if (!bars.length) return null;
  const last = bars[bars.length - 1];
  const prev = bars.length >= 2 ? bars[bars.length - 2] : last;
  const closes = bars.map((b) => b.close);
  const ma5 = computeSMA(closes, 5);
  const ma10 = computeSMA(closes, 10);
  const ma20 = computeSMA(closes, 20);
  const changePct = prev.close > 0 ? round2(((last.close - prev.close) / prev.close) * 100) : round2(last.changePct || 0);
  const aboveMa5 = ma5 ? last.close >= ma5 : false;
  const aboveMa20 = ma20 ? last.close >= ma20 : false;
  const trendLabel =
    aboveMa5 && aboveMa20 && ma5 >= ma20
      ? '多头趋势'
      : !aboveMa5 && !aboveMa20 && ma5 < ma20
        ? '弱势承压'
        : '均线震荡';
  return {
    name,
    code,
    date: last.date,
    close: round2(last.close),
    changePct,
    ampPct: round2(last.ampPct || (prev.close > 0 ? ((last.high - last.low) / prev.close) * 100 : 0)),
    amountYi: round2((last.amount || 0) / 1e8),
    prevAmountYi: round2((prev.amount || 0) / 1e8),
    volume: last.volume || 0,
    prevVolume: prev.volume || 0,
    ma5: ma5 ? round2(ma5) : null,
    ma10: ma10 ? round2(ma10) : null,
    ma20: ma20 ? round2(ma20) : null,
    trendLabel,
  };
}

/**
 * 大盘环境定调引擎：结合前一日「两市成交额 + 指数技术面 + 涨跌停炸板情绪面」推导次日剧本
 */
export function analyzeMarketEnvironment(macro) {
  const shBars = macro?.indices?.sh || [];
  const szBars = macro?.indices?.sz || [];
  const cyBars = macro?.indices?.cy || [];
  const sentiment = macro?.sentiment || null;

  const sh = summarizeIndex('上证指数', '000001', shBars);
  const sz = summarizeIndex('深证成指', '399001', szBars);
  const cy = summarizeIndex('创业板指', '399006', cyBars);

  // 两市总成交额（亿元）与前 1 日、前 5 日均值对比
  const hasRealAmount = (sh?.amountYi || 0) > 0 && (sz?.amountYi || 0) > 0;
  let totalTurnoverYi = 0;
  let prevTurnoverYi = 0;
  let avg5TurnoverYi = 0;
  let turnoverDeltaYi = 0;
  let turnoverChangePct = 0;
  let turnoverVsMa5Ratio = 1;

  if (hasRealAmount) {
    const n = Math.min(shBars.length, szBars.length);
    const dailyTotals = [];
    for (let i = 0; i < n; i++) {
      const a = ((shBars[shBars.length - n + i]?.amount || 0) + (szBars[szBars.length - n + i]?.amount || 0)) / 1e8;
      if (a > 0) dailyTotals.push(a);
    }
    totalTurnoverYi = round2(dailyTotals[dailyTotals.length - 1] || 0);
    prevTurnoverYi = round2(dailyTotals[dailyTotals.length - 2] || totalTurnoverYi);
    const prev5 = dailyTotals.slice(Math.max(0, dailyTotals.length - 6), Math.max(1, dailyTotals.length - 1));
    avg5TurnoverYi = prev5.length ? round2(prev5.reduce((s, x) => s + x, 0) / prev5.length) : prevTurnoverYi;
    turnoverDeltaYi = round2(totalTurnoverYi - prevTurnoverYi);
    turnoverChangePct = prevTurnoverYi > 0 ? round2((turnoverDeltaYi / prevTurnoverYi) * 100) : 0;
    turnoverVsMa5Ratio = avg5TurnoverYi > 0 ? round2(totalTurnoverYi / avg5TurnoverYi) : 1;
  } else if (sh && sz && sh.prevVolume > 0 && sz.prevVolume > 0) {
    const curV = sh.volume + sz.volume;
    const prevV = sh.prevVolume + sz.prevVolume;
    turnoverChangePct = prevV > 0 ? round2(((curV - prevV) / prevV) * 100) : 0;
    turnoverVsMa5Ratio = round2(1 + turnoverChangePct / 100);
  }

  // ---- 3 大维度打分（基础 50 分，汇总 0~100） ----
  let score = 50;
  const drivers = [];

  // 1) 量能面（-18 ~ +20）
  let volumeTone = 'info';
  let volumeLabel = '存量温和';
  if (hasRealAmount) {
    if (totalTurnoverYi >= 15000 && turnoverChangePct >= 5) {
      score += 18;
      volumeTone = 'ok';
      volumeLabel = '放量活跃（充裕）';
      drivers.push(`前日两市成交 ${totalTurnoverYi.toFixed(0)} 亿（较前日放量 +${turnoverChangePct}%），资金承接强、日内弹性大`);
    } else if (turnoverChangePct >= 8 || turnoverVsMa5Ratio >= 1.12) {
      score += 12;
      volumeTone = 'ok';
      volumeLabel = '温和放量';
      drivers.push(`前日两市成交 ${totalTurnoverYi.toFixed(0)} 亿（环比 +${turnoverChangePct}%，为5日均量 ${turnoverVsMa5Ratio} 倍），做 T 波动空间较充裕`);
    } else if (turnoverChangePct <= -10 || (totalTurnoverYi > 0 && totalTurnoverYi < 9500) || turnoverVsMa5Ratio <= 0.86) {
      score -= 14;
      volumeTone = 'warn';
      volumeLabel = '明显缩量';
      drivers.push(`前日两市成交 ${totalTurnoverYi.toFixed(0)} 亿（环比 ${turnoverChangePct}%，仅5日均量 ${turnoverVsMa5Ratio} 倍），存量缩量下早盘冲高易回落`);
    } else {
      drivers.push(`前日两市成交 ${totalTurnoverYi.toFixed(0)} 亿（环比 ${turnoverChangePct >= 0 ? '+' : ''}${turnoverChangePct}%），属存量震荡格局`);
    }
  } else {
    drivers.push(`两市总成交量环比 ${turnoverChangePct >= 0 ? '+' : ''}${turnoverChangePct}%`);
  }

  // 2) 指数技术面（-16 ~ +16）
  const idxChanges = [sh?.changePct, sz?.changePct, cy?.changePct].filter((x) => Number.isFinite(x));
  const avgIdxChg = idxChanges.length ? round2(idxChanges.reduce((s, x) => s + x, 0) / idxChanges.length) : 0;
  const bullIdxCount = [sh, sz, cy].filter((x) => x?.trendLabel === '多头趋势').length;
  const weakIdxCount = [sh, sz, cy].filter((x) => x?.trendLabel === '弱势承压').length;

  const avgIdxStr = avgIdxChg >= 0 ? `均涨 +${avgIdxChg}%` : `均跌 ${avgIdxChg}%`;
  if (bullIdxCount >= 2 && avgIdxChg >= 0.4) {
    score += 14;
    drivers.push(`三大指数整体偏多（上证 ${sh?.trendLabel || '--'} / 创业板 ${cy?.trendLabel || '--'}，${avgIdxStr}）`);
  } else if (weakIdxCount >= 2 || avgIdxChg <= -1.0) {
    score -= 14;
    drivers.push(`三大指数技术承压（前日${avgIdxStr}，但 ${weakIdxCount} 个核心指数仍在均线下方），次日防冲高回落与惯性下探`);
  } else {
    drivers.push(`指数均线震荡拉锯（上证 ${sh?.close || '--'}，前日 ${sh?.changePct >= 0 ? '+' : ''}${sh?.changePct ?? 0}%），结构性分化为主`);
  }

  // 3) 市场情绪面（-20 ~ +18；仅在涨停/跌停完整拉取成功时参与打分，绝不拿 0 伪造冰点！）
  let sentimentLabel = '情绪中性';
  let sentimentTone = 'info';
  const hasCompleteSentiment =
    sentiment &&
    sentiment.limitUpCount !== null &&
    sentiment.limitDownCount !== null &&
    sentiment.blownRatePct !== null;
  if (hasCompleteSentiment) {
    const { limitUpCount, limitDownCount, blownRatePct, maxBoardHeight } = sentiment;
    if (limitUpCount >= 65 && limitDownCount <= 12 && blownRatePct <= 25) {
      score += 16;
      sentimentLabel = '赚钱效应偏强';
      sentimentTone = 'ok';
      drivers.push(`情绪活跃：涨停 ${limitUpCount} 家 / 跌停 ${limitDownCount} 家 / 炸板率 ${blownRatePct}% / 连板高度 ${maxBoardHeight} 板`);
    } else if (limitDownCount >= 35 || (limitUpCount < 35 && blownRatePct >= 38)) {
      score -= 18;
      sentimentLabel = '情绪退潮/冰点';
      sentimentTone = 'danger';
      drivers.push(`情绪退潮警戒：涨停 ${limitUpCount} 家 / 跌停 ${limitDownCount} 家 / 炸板率 ${blownRatePct}%，次日严防补跌与核按钮`);
    } else if (blownRatePct >= 30 || limitDownCount >= 18) {
      score -= 8;
      sentimentLabel = '高位分歧兑现';
      sentimentTone = 'warn';
      drivers.push(`盘面分歧加大：涨停 ${limitUpCount} 家 / 跌停 ${limitDownCount} 家 / 炸板率 ${blownRatePct}%，早盘脉冲易遇兑现盘`);
    } else {
      drivers.push(`情绪平稳：涨停 ${limitUpCount} 家 / 跌停 ${limitDownCount} 家 / 炸板率 ${blownRatePct}% / 连板最高 ${maxBoardHeight ?? '--'} 板`);
    }
  } else if (sentiment) {
    sentimentLabel = '情绪接口暂缺(点刷新重试)';
    sentimentTone = 'info';
    drivers.push('全市场涨跌停池接口临时波动未完整返回，本次不计入情绪扣分（可点右上角刷新重试）');
  }

  score = clamp(Math.round(score), 10, 95);

  // ---- 大盘 4 大次日剧本定调 ----
  let regime = 'RANGE_ROTATION';
  let regimeLabel = '⚖️ 存量震荡轮动市（最适合高抛低吸做 T）';
  let regimeTone = 'info';
  let tStrategyBias = 'BOTH'; // BOTH | REVERSE_PREFERRED | CAUTIOUS_REVERSE | ATTACK_HOLD
  let tGuidance = '早盘脉冲冲高优先反 T 降本，急跌缩量且出现止跌结构后再考虑正 T；严禁在区间中游频繁无序折腾。';
  let nextDayExpectation = '大概率延续结构性箱体震荡与板块轮动，个股冲高易有抛压、回踩有承接。';
  let suggestedMaxTShareFactor = 1.0;

  if (sentiment && sentiment.limitDownCount >= 40 && avgIdxChg <= -1.2) {
    regime = 'ICE_REPAIR';
    regimeLabel = '❄️ 情绪冰点博弈修复市（先防惯性杀·等企稳）';
    regimeTone = 'warn';
    tStrategyBias = 'CAUTIOUS_REVERSE';
    tGuidance = '开盘前 15 分钟先防恐慌惯性下杀，严禁一字砸盘接飞刀；等分时放量反抽或二次不破前低再做修复 T。';
    nextDayExpectation = '情绪极度悲观后，次日往往先低开释放惯性抛压，随后盘中存在反抽修复窗口。';
    suggestedMaxTShareFactor = 0.7;
  } else if (score >= 68) {
    regime = 'VOLUME_ATTACK';
    regimeLabel = '🔥 放量进攻市（顺势多头·防早早卖飞）';
    regimeTone = 'ok';
    tStrategyBias = 'ATTACK_HOLD';
    tGuidance = '量价情绪共振偏强：强势股拉升时放宽卖 T 阈值防卖飞，急回踩均价线企稳可积极正 T。';
    nextDayExpectation = '增量资金承接良好，次日早盘顺势冲高概率大，优质强势股回踩易获承接。';
    suggestedMaxTShareFactor = 1.0;
  } else if (score <= 42 || volumeTone === 'warn' || sentimentTone === 'danger') {
    regime = 'SHRINK_FADE';
    regimeLabel = '⚠️ 缩量退潮/分歧市（反 T 优先·禁盲目正 T）';
    regimeTone = 'danger';
    tStrategyBias = 'REVERSE_PREFERRED';
    tGuidance = '缩量或分歧环境下，早盘冲高极易回落！操作以【冲高反 T 先卖】为主，未见明确缩量止跌底绝不盲目正 T 抄底。';
    nextDayExpectation = '资金追高意愿不足，次日极易出现“早盘冲高回落”或“无量阴跌”，接飞刀风险显著偏高。';
    suggestedMaxTShareFactor = 0.75;
  }

  return {
    targetLabel: macro?.targetLabel || '早盘前推演',
    refTradeDate: macro?.refTradeDate || '',
    todayDate: macro?.todayDate || getBeijingDateStr(),
    fetchedAt: macro?.fetchedAt || new Date().toISOString(),
    score,
    regime,
    regimeLabel,
    regimeTone,
    tStrategyBias,
    tGuidance,
    nextDayExpectation,
    suggestedMaxTShareFactor,
    turnover: {
      hasRealAmount,
      totalYi: totalTurnoverYi,
      prevYi: prevTurnoverYi,
      avg5Yi: avg5TurnoverYi,
      deltaYi: turnoverDeltaYi,
      changePct: turnoverChangePct,
      vsMa5Ratio: turnoverVsMa5Ratio,
      label: volumeLabel,
      tone: volumeTone,
    },
    indices: { sh, sz, cy },
    sentiment: sentiment
      ? { ...sentiment, label: sentimentLabel, tone: sentimentTone }
      : {
          qdate: macro?.refTradeDate || '',
          limitUpCount: null,
          limitDownCount: null,
          blownLimitCount: null,
          blownRatePct: null,
          maxBoardHeight: null,
          hotSectors: [],
          label: '情绪数据暂不可用',
          tone: 'info',
        },
    drivers,
  };
}

/**
 * 个股前一日量价与 K 线情绪形态分析（严格只用已收盘的历史日线，100% 零未来函数）
 */
export function analyzePrevDayStockPattern(dailyBars = [], todayStr = getBeijingDateStr(), isAfterClose = false) {
  const bars = getCompletedBarsBeforeToday(dailyBars, todayStr, isAfterClose);
  if (bars.length < 3) {
    return {
      ok: false,
      refDate: bars[bars.length - 1]?.date || '',
      refClose: bars[bars.length - 1]?.close || 0,
      patternCode: 'INSUFFICIENT',
      patternLabel: '历史日线不足',
      patternTone: 'info',
      nextDayBias: 'NEUTRAL',
      scoreDelta: 0,
      summary: '暂无足够历史日线，仅按常规波动区间参考。',
    };
  }

  const last = bars[bars.length - 1];
  const prev = bars[bars.length - 2];
  const closes = bars.map((b) => b.close);
  const ma5 = computeSMA(closes, 5) || last.close;
  const ma10 = computeSMA(closes, 10) || last.close;
  const ma20 = computeSMA(closes, 20) || ma10;
  const atr10 = computeATR(bars, Math.min(10, bars.length - 1)) || last.close * 0.025;
  const atrPct = last.close > 0 ? round2((atr10 / last.close) * 100) : 2.5;
  const rsi14 = computeRSI(closes, Math.min(14, closes.length - 1));

  // 昨日成交量 vs 前 5 日均量
  const vol5Slice = bars.slice(Math.max(0, bars.length - 6), bars.length - 1);
  const avgVol5 = vol5Slice.length ? vol5Slice.reduce((s, b) => s + (b.volume || 0), 0) / vol5Slice.length : last.volume || 1;
  const volRatio5 = avgVol5 > 0 ? round2((last.volume || 0) / avgVol5) : 1.0;

  const prevClose = prev.close || last.open || last.close;
  const changePct = prevClose > 0 ? round2(((last.close - prevClose) / prevClose) * 100) : 0;
  const ampPct = prevClose > 0 ? round2(((last.high - last.low) / prevClose) * 100) : 0;
  const range = Math.max(0.001, last.high - last.low);
  const bodyTop = Math.max(last.open, last.close);
  const bodyBot = Math.min(last.open, last.close);
  const upperShadowPct = round2(((last.high - bodyTop) / range) * 100);
  const lowerShadowPct = round2(((bodyBot - last.low) / range) * 100);
  const bodyPct = round2(((bodyTop - bodyBot) / range) * 100);
  const clvPct = round2(((last.close - last.low) / range) * 100); // 0=收最低, 100=收最高

  // 近 20 日高低点
  const recent20 = bars.slice(-20);
  const hi20 = Math.max(...recent20.map((b) => b.high));
  const lo20 = Math.min(...recent20.map((b) => b.low));

  // 均线技术体制
  let techRegime = 'RANGE';
  let techRegimeLabel = '箱体震荡';
  if (last.close >= ma5 && ma5 >= ma10 && ma10 >= ma20) {
    techRegime = 'BULL';
    techRegimeLabel = '多头排列';
  } else if (last.close < ma5 && last.close < ma10 && last.close < ma20) {
    techRegime = 'BEAR';
    techRegimeLabel = '均线空头压制';
  } else if (last.close < ma20) {
    techRegime = 'WEAK';
    techRegimeLabel = '弱势整理';
  }

  // ---- 昨日 K 线量价情绪形态分类 ----
  let patternCode = 'NEUTRAL_RANGE';
  let patternLabel = '温和震荡K线';
  let patternTone = 'info';
  let nextDayBias = 'BOTH'; // REVERSE_ONLY | REVERSE_FIRST | FORWARD_FIRST | BOTH
  let scoreDelta = 0;
  let summary = `前日收 ${last.close.toFixed(2)}（${changePct >= 0 ? '+' : ''}${changePct}%，振幅 ${ampPct}%，量比 ${volRatio5}），筹码相对均衡。`;

  if (upperShadowPct >= 42 && volRatio5 >= 1.25 && clvPct <= 52) {
    patternCode = 'HEAVY_UPPER_SHADOW';
    patternLabel = '放量长上影（上方抛压重）';
    patternTone = 'danger';
    nextDayBias = 'REVERSE_ONLY';
    scoreDelta = -16;
    summary = `前日放量（量比 ${volRatio5}）冲高至 ${last.high.toFixed(2)} 回落留长上影（占 ${upperShadowPct}%），短线获利盘/套牢盘抛压明显，次日冲高优先反 T，严防惯性回落接飞刀！`;
  } else if (changePct <= -2.2 && clvPct <= 28 && volRatio5 >= 1.15) {
    patternCode = 'BREAKDOWN_BEAR';
    patternLabel = '放量光脚阴线（空头主导）';
    patternTone = 'danger';
    nextDayBias = 'REVERSE_ONLY';
    scoreDelta = -18;
    summary = `前日放量下跌 ${changePct}% 且几乎收在全天最低（CLV ${clvPct}%），空头惯性仍在，次日早盘防继续下杀，绝不盲目正 T 抄底！`;
  } else if (lowerShadowPct >= 42 && clvPct >= 55 && techRegime !== 'BEAR') {
    patternCode = 'HAMMER_STABILIZE';
    patternLabel = '长下影探底回升（下方承接强）';
    patternTone = 'ok';
    nextDayBias = 'FORWARD_FIRST';
    scoreDelta = 12;
    summary = `前日下探 ${last.low.toFixed(2)} 后拉起留长下影（占 ${lowerShadowPct}%，收在日内 ${clvPct}% 高位），下方买盘承接较强，次日若小幅回踩前低不破可观察正 T。`;
  } else if (changePct >= 2.0 && clvPct >= 75 && volRatio5 >= 1.15) {
    patternCode = 'STRONG_BULL_CLOSE';
    patternLabel = '放量强势光头阳（多头延续）';
    patternTone = 'ok';
    nextDayBias = 'REVERSE_FIRST';
    scoreDelta = 10;
    summary = `前日放量涨 +${changePct}% 且收在日内高位（CLV ${clvPct}%，量比 ${volRatio5}），次日早盘惯性冲高概率高，拉升远离均价线时先反 T 防冲高回落，但不宜卖得过早。`;
  } else if (ampPct <= 1.8 && volRatio5 <= 0.85) {
    patternCode = 'SHRINK_DOJI';
    patternLabel = '缩量窄幅十字星（蓄势待变）';
    patternTone = 'warn';
    nextDayBias = 'BOTH';
    scoreDelta = -4;
    summary = `前日缩量（量比 ${volRatio5}）窄幅波动（仅 ${ampPct}%），次日若早盘继续无量则空间过薄、直接观望省手续费；若放量选方向再顺势做 T。`;
  } else if (techRegime === 'BEAR' && changePct < 0) {
    patternCode = 'WEAK_DRIFT';
    patternLabel = '空头弱势阴跌';
    patternTone = 'warn';
    nextDayBias = 'REVERSE_ONLY';
    scoreDelta = -12;
    summary = `处于均线空头压制（收盘低于 MA5/10/20），前日收跌 ${changePct}%，次日以反抽反 T 降仓降本为主，严禁逆势接飞刀。`;
  }

  return {
    ok: true,
    refDate: last.date,
    refClose: round2(last.close),
    refHigh: round2(last.high),
    refLow: round2(last.low),
    changePct,
    ampPct,
    volRatio5,
    atr10: round4(atr10),
    atrPct,
    rsi14,
    ma5: round2(ma5),
    ma10: round2(ma10),
    ma20: round2(ma20),
    hi20: round2(hi20),
    lo20: round2(lo20),
    upperShadowPct,
    lowerShadowPct,
    bodyPct,
    clvPct,
    techRegime,
    techRegimeLabel,
    patternCode,
    patternLabel,
    patternTone,
    nextDayBias,
    scoreDelta,
    summary,
  };
}

/**
 * 构建单只个股的「每日盘前多维推演与 3 情景挂单预案」
 */
export function buildPreMarketPlan({
  holding,
  dailyBars = [],
  macroEnv,
  f10Analysis = null,
  feeConfig = DEFAULT_FEE_CONFIG,
  todayStr = getBeijingDateStr(),
  isAfterClose = false,
}) {
  const pat = analyzePrevDayStockPattern(dailyBars, todayStr, isAfterClose);
  const refClose = pat.refClose || holding.prevClose || holding.costPrice || 10;
  const atrPct = clamp(pat.atrPct || 2.4, 1.1, 6.5);

  // ---- 4 维度融合风控评估（区分「大盘弱势但个股强势多头可轻仓正T」vs「个股弱势/雷区严禁正T」） ----
  let allowForwardT = true;
  let forwardTMode = 'FULL'; // FULL(正常正T) | CAUTIOUS(强势多头轻仓正T) | BLOCKED(禁盲目正T)
  const riskFlags = [];
  const positiveFlags = [];

  // 维度 1：大盘量能与情绪环境（不再一刀切封杀强势多头股的正T机会）
  const macroCautious = macroEnv?.tStrategyBias === 'REVERSE_PREFERRED' || macroEnv?.tStrategyBias === 'CAUTIOUS_REVERSE';
  const macroIce = macroEnv?.regime === 'ICE_REPAIR';
  if (macroIce) {
    allowForwardT = false;
    forwardTMode = 'BLOCKED';
    riskFlags.push(`大盘处于「${macroEnv.regimeLabel.replace(/^[^\u4e00-\u9fa5]+/, '')}」，全市场严防恐慌砸盘`);
  } else if (macroCautious) {
    if (pat.techRegime === 'BULL' && pat.nextDayBias !== 'REVERSE_ONLY' && holding.fundamentalRisk !== 'high') {
      // 个股自身是多头排列且无明显抛压形态：大盘分化下允许「回踩企稳轻仓正T」
      allowForwardT = true;
      forwardTMode = 'CAUTIOUS';
      positiveFlags.push('大盘偏弱但本股呈日线多头排列，回踩均价/支撑企稳可做轻仓正T');
    } else {
      allowForwardT = false;
      forwardTMode = 'BLOCKED';
      riskFlags.push(`大盘「${macroEnv.regimeLabel.replace(/^[^\u4e00-\u9fa5]+/, '')}」+ 本股非强势多头，限制正T抄底`);
    }
  } else if (macroEnv?.regime === 'VOLUME_ATTACK') {
    positiveFlags.push('大盘放量偏强，回踩均价企稳可积极正T，拉升放宽卖T防卖飞');
  }

  // 维度 2：个股前一日量价K线形态
  if (pat.nextDayBias === 'REVERSE_ONLY') {
    allowForwardT = false;
    forwardTMode = 'BLOCKED';
    riskFlags.push(`昨日形态「${pat.patternLabel}」提示上方抛压/空头惯性`);
  } else if (pat.nextDayBias === 'FORWARD_FIRST') {
    positiveFlags.push(`昨日「${pat.patternLabel}」显示下方买盘承接`);
  }

  // 维度 3：个股趋势技术面
  if (pat.techRegime === 'BEAR' || holding.fundamentalRisk === 'high') {
    allowForwardT = false;
    forwardTMode = 'BLOCKED';
    riskFlags.push(pat.techRegime === 'BEAR' ? '日线均线空头排列，禁止逆势正T' : '标的风险等级偏高，禁盲目低吸');
  } else if (pat.techRegime === 'BULL') {
    positiveFlags.push('日线均线多头排列，趋势支撑有效');
  }

  // 维度 4：F10 基本面 / 两融 / 解禁联动
  let f10Summary = 'F10 未拉取（按技术面独立评估）';
  let f10Grade = '--';
  let f10Score = null;
  let f10Tone = 'info';
  let marginNote = '';
  let unlockRisk = false;

  if (f10Analysis && f10Analysis.scores) {
    f10Grade = f10Analysis.scores.grade || '--';
    f10Score = f10Analysis.scores.total ?? null;
    f10Tone = f10Analysis.scores.gradeTone || 'info';
    const allDrivers = (f10Analysis.scores.dimensions || []).flatMap((d) => d.drivers || []);
    unlockRisk = allDrivers.some((d) => d.includes('供给冲击预警') || d.includes('解禁'));
    const deductWarn = allDrivers.some((d) => d.includes('业绩结构预警') || d.includes('扣非'));
    const latestMargin = f10Analysis.marginTrading?.[0];
    if (latestMargin && Number.isFinite(latestMargin.netBuy)) {
      const nbWan = round2(latestMargin.netBuy / 1e4);
      marginNote = nbWan >= 0 ? `最新融资净买 +${nbWan}万` : `最新融资净偿还 ${nbWan}万`;
    }

    const parts = [`F10 ${f10Grade}级(${f10Score}分)`];
    if (f10Analysis.valuation?.pricingRegime) parts.push(f10Analysis.valuation.pricingRegime);
    if (marginNote) parts.push(marginNote);
    if (unlockRisk) parts.push('⚠️近期解禁');
    f10Summary = parts.join(' · ');

    if (f10Grade === 'D' || unlockRisk) {
      allowForwardT = false;
      forwardTMode = 'BLOCKED';
      riskFlags.push(unlockRisk ? 'F10 检测到近期解禁供给冲击，严禁正T接飞刀' : `F10 综合评级偏弱(${f10Grade}级/${f10Score}分)，严控加仓风险`);
    } else if (deductWarn) {
      riskFlags.push('F10 扣非利润承压，低吸须严设止损');
    } else if (f10Grade === 'A') {
      positiveFlags.push(`F10 基本面优质(${f10Grade}级/${f10Score}分)，底仓安全垫较厚`);
    }
  }

  // ---- 计算盘前静态挂单参考区间（基于昨收 refClose + ATR10 + 市场/形态/F10 非对称偏移） ----
  // 市场放量进攻时卖区上移防卖飞；缩量退潮/长上影时卖区略贴近昨收以便早盘冲高兑现，买区更深防接飞刀
  const sellScale =
    macroEnv?.regime === 'VOLUME_ATTACK'
      ? 0.72
      : macroEnv?.regime === 'SHRINK_FADE' || pat.patternCode === 'HEAVY_UPPER_SHADOW'
        ? 0.48
        : 0.58;
  const buyScale = !allowForwardT ? 0.78 : pat.nextDayBias === 'FORWARD_FIRST' ? 0.5 : 0.62;

  const sellOffsetLowPct = clamp(round2(atrPct * sellScale * 0.72), 0.75, 2.8);
  const sellOffsetHighPct = clamp(round2(atrPct * sellScale * 1.18), sellOffsetLowPct + 0.45, 4.5);
  const buyOffsetHighPct = clamp(round2(atrPct * buyScale * 0.72), 0.75, 2.9);
  const buyOffsetLowPct = clamp(round2(atrPct * buyScale * 1.18), buyOffsetHighPct + 0.45, 4.8);

  const sellZoneLow = round2(Math.max(refClose + 0.01, refClose * (1 + sellOffsetLowPct / 100)));
  const sellZoneHigh = round2(Math.max(sellZoneLow + 0.01, Math.min(refClose * 1.095, refClose * (1 + sellOffsetHighPct / 100))));
  const buyZoneHigh = round2(Math.max(0.01, Math.min(refClose - 0.01, refClose * (1 - buyOffsetHighPct / 100))));
  const buyZoneLow = round2(Math.max(0.01, Math.min(buyZoneHigh - 0.01, refClose * (1 - buyOffsetLowPct / 100))));
  const defenseStop = round2(Math.max(0.01, Math.min(buyZoneLow - 0.02, Math.min(pat.lo20 || buyZoneLow, refClose * (1 - Math.max(3.5, atrPct * 1.35) / 100)))));

  // 建议股数 & 按真实万 2.5（最低 5 元佣金）测算预估净收益
  const availShares = Math.max(100, holding.shares || 300);
  const rawSuggest = Math.max(100, Math.min(500, Math.floor((availShares * 0.25) / 100) * 100));
  const minCostEff = refClose > 0 ? Math.ceil(1800 / refClose / 100) * 100 : 100;
  const maxHalf = Math.max(100, Math.min(500, Math.floor((availShares * 0.5) / 100) * 100));
  const scaleFactor = macroEnv?.suggestedMaxTShareFactor ?? 1.0;
  const suggestShares = Math.max(
    100,
    Math.floor((Math.min(maxHalf, Math.max(rawSuggest, Math.min(maxHalf, minCostEff))) * scaleFactor) / 100) * 100
  );

  const feeTrip = calculateRoundTripT({
    sellPrice: sellZoneLow,
    buyPrice: buyZoneHigh,
    shares: suggestShares,
    baseShares: holding.shares || 300,
    costPrice: holding.costPrice || refClose,
    feeConfig,
    useSlippage: false,
  });

  const expectedAmpPct = round2(atrPct);
  const canCoverFee = feeTrip.netProfit > 0 && expectedAmpPct >= 1.45;

  // 综合盘前行动方向（同时兼顾强势多头可做正T + 弱势/雷区反T优先）
  let biasCode = 'BOTH';
  let biasLabel = '正反T均可 · 先触区先做';
  let biasTone = 'info';
  if (!canCoverFee) {
    biasCode = 'SKIP';
    biasLabel = '预期振幅偏窄 · 建议观望省手续费';
    biasTone = 'wait';
  } else if (!allowForwardT) {
    biasCode = 'REVERSE_ONLY';
    biasLabel = '反T优先 · 禁盲目正T接飞刀';
    biasTone = 'sell';
  } else if (pat.nextDayBias === 'FORWARD_FIRST') {
    biasCode = 'FORWARD_FIRST';
    biasLabel = '正T优先（急跌企稳先买·冲高卖）';
    biasTone = 'buy';
  } else if (forwardTMode === 'CAUTIOUS') {
    biasCode = 'BOTH';
    biasLabel = '多头正反T均可（正T轻仓等企稳）';
    biasTone = 'buy';
  } else if (pat.nextDayBias === 'REVERSE_FIRST') {
    biasCode = 'REVERSE_FIRST';
    biasLabel = '冲高反T / 回踩正T均可';
    biasTone = 'warn';
  }

  const forwardShares = forwardTMode === 'CAUTIOUS' ? Math.max(100, Math.floor((suggestShares * 0.7) / 100) * 100) : suggestShares;

  // ---- 3 套盘前情景应对剧本（明确同时给出「反T策略」和「正T策略」） ----
  const scenarios = [
    {
      id: 'surge',
      title: '🔴 情景 A（反T方案）：高开 / 早盘冲高先卖后买',
      tone: 'sell',
      zone: `先卖 ${sellZoneLow.toFixed(2)}~${sellZoneHigh.toFixed(2)} → 接回 ${buyZoneHigh.toFixed(2)}`,
      action: !canCoverFee
        ? '若早盘无量微涨则不动；仅放量冲过卖区上沿再考虑逢高减仓。'
        : `冲入 ${sellZoneLow.toFixed(2)}~${sellZoneHigh.toFixed(2)} 且分时出现拐头/量能滞涨时，反 T 先卖 ${suggestShares} 股；回落至 ${buyZoneHigh.toFixed(2)} 附近企稳接回（扣费预估净赚 +${feeTrip.netProfit.toFixed(2)} 元）。`,
    },
    {
      id: 'dip',
      title: allowForwardT ? '🟢 情景 B（正T方案）：低开 / 回踩企稳先买后卖' : '⚠️ 情景 B（风控拦截）：低开下杀禁盲目正T',
      tone: allowForwardT ? 'buy' : 'danger',
      zone: allowForwardT
        ? `先买 ${buyZoneLow.toFixed(2)}~${buyZoneHigh.toFixed(2)} → 高卖 ${sellZoneLow.toFixed(2)}`
        : `仅回补区 ${buyZoneLow.toFixed(2)}~${buyZoneHigh.toFixed(2)}`,
      action: allowForwardT
        ? `回踩 ${buyZoneLow.toFixed(2)}~${buyZoneHigh.toFixed(2)} 且连续 ≥6 分钟不再创新低、分时站上短均线拐头时，${forwardTMode === 'CAUTIOUS' ? '轻仓' : ''}正 T 先买 ${forwardShares} 股，拉升至 ${sellZoneLow.toFixed(2)} 附近卖出底仓锁定差价（需预留现金约 ¥${(buyZoneHigh * forwardShares).toFixed(0)}）；跌破防守位 ${defenseStop.toFixed(2)} 放弃加仓。`
        : `⚠️ 盘前已触发风控锁（${riskFlags[0] || '弱势/缩量环境'}）：早盘下杀严禁盲目正 T 接飞刀！${buyZoneLow.toFixed(2)}~${buyZoneHigh.toFixed(2)} 仅作「已先卖后的反 T 回补观察区」，须等缩量止跌且不再创新低再接回。`,
    },
    {
      id: 'flat',
      title: '〰️ 情景 C（观望方案）：缩量窄幅横盘不动',
      tone: 'wait',
      zone: `${buyZoneHigh.toFixed(2)} ~ ${sellZoneLow.toFixed(2)}`,
      action: `若早盘 15 分钟振幅 < 1.2% 且量能萎缩，股价在区间中游横盘时坚决管住手不做 T（按 ${suggestShares} 股往返费用 ¥${feeTrip.totalFees.toFixed(2)}，窄幅硬做只会给券商打工）。`,
    },
  ];

  // 排序优先级（适合今日做 T + 有明确风控关注的排前面）
  const priorityScore =
    (holding.focusT ? 20 : 0) +
    (canCoverFee ? 30 : 0) +
    Math.min(25, Math.round(expectedAmpPct * 5)) +
    (feeTrip.netProfit > 15 ? 15 : feeTrip.netProfit > 0 ? 8 : 0) +
    (biasCode === 'REVERSE_ONLY' ? 6 : 0);

  return {
    code: holding.code,
    name: holding.name,
    focusT: Boolean(holding.focusT),
    shares: holding.shares || 0,
    costPrice: holding.costPrice || refClose,
    refDate: pat.refDate,
    refClose,
    expectedAmpPct,
    allowForwardT,
    biasCode,
    biasLabel,
    biasTone,
    zones: {
      sellZoneLow,
      sellZoneHigh,
      buyZoneLow,
      buyZoneHigh,
      defenseStop,
      sellOffsetLowPct,
      buyOffsetHighPct,
    },
    suggestShares,
    estNetProfit: feeTrip.netProfit,
    estTotalFees: feeTrip.totalFees,
    canCoverFee,
    priorityScore,
    prevDayPattern: pat,
    f10: {
      grade: f10Grade,
      score: f10Score,
      tone: f10Tone,
      summary: f10Summary,
      unlockRisk,
      marginNote,
    },
    riskFlags,
    positiveFlags,
    dimensions: [
      { name: '① 大盘量能情绪', text: `${macroEnv?.regimeLabel || '--'}（得分 ${macroEnv?.score ?? '--'}/100）`, tone: macroEnv?.regimeTone || 'info' },
      { name: '② 昨日量价形态', text: `${pat.patternLabel}（量比 ${pat.volRatio5 ?? '--'} · 振幅 ${pat.ampPct ?? '--'}%）`, tone: pat.patternTone || 'info' },
      { name: '③ 趋势与波幅', text: `${pat.techRegimeLabel || '--'} · 10日ATR ${expectedAmpPct}% · RSI ${pat.rsi14 ?? '--'}`, tone: pat.techRegime === 'BULL' ? 'ok' : pat.techRegime === 'BEAR' ? 'danger' : 'info' },
      { name: '④ 基本面与资金', text: f10Summary, tone: unlockRisk || f10Grade === 'D' ? 'danger' : f10Tone },
    ],
    scenarios,
  };
}

/**
 * 批量拉取并生成全账户每日盘前推演报告（自动并发拉取日线与 F10 缓存）
 */
export async function generatePreMarketReport({ holdings = [], watchlist = [], feeConfig = DEFAULT_FEE_CONFIG, fetchF10Fn = null, analyzeF10Fn = null, forceRefresh = false } = {}) {
  const macro = await fetchMarketMacroContext({ forceRefresh });
  const macroEnv = analyzeMarketEnvironment(macro);

  const targets = holdings.length ? holdings : watchlist.map((w) => ({ code: w.code, name: w.name, shares: 300, costPrice: 0 }));

  const plans = await Promise.all(
    targets.map(async (h) => {
      const [kRes, f10Res] = await Promise.allSettled([
        fetchHistoricalKlines(h.code, '1d', 60),
        fetchF10Fn && analyzeF10Fn
          ? fetchF10Fn(h.code, { forceRefresh: false }).then((raw) => analyzeF10Fn(raw))
          : Promise.resolve(null),
      ]);
      const dailyBars = kRes.status === 'fulfilled' ? kRes.value?.bars || [] : [];
      const f10Analysis = f10Res.status === 'fulfilled' ? f10Res.value : null;
      return buildPreMarketPlan({
        holding: h,
        dailyBars,
        macroEnv,
        f10Analysis,
        feeConfig,
        todayStr: macro.todayDate,
        isAfterClose: macro.isAfterClose,
      });
    })
  );

  plans.sort((a, b) => b.priorityScore - a.priorityScore);

  return {
    generatedAt: new Date().toISOString(),
    targetLabel: macro.targetLabel,
    refTradeDate: macro.refTradeDate,
    macroEnv,
    plans,
  };
}
