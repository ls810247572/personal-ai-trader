/**
 * A 股真实行情多源适配器（免注册免费源 + 容灾降级 + 本地缓存）
 * 数据源优先级：
 *   1. 东方财富 Push2（单请求批量拉取 9 只持仓 + 指数，支持 1min/5min/日线未复权原始价）
 *   2. 腾讯行情 qt.gtimg.cn（快照容灾备用）
 *   3. 本地磁盘缓存（data/market_cache/，离线或限流时自动回退）
 *
 * 严格口径：历史回测统一拉取 fqt=0（不复权原始价），确保金额、佣金与印花税核算精确。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { round2, round4 } from './fees.js';

const MARKET_MODULE_DIR = import.meta.url ? path.dirname(fileURLToPath(import.meta.url)) : process.cwd();
const IS_SERVERLESS = Boolean(process.env.VERCEL || process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME);
export const CACHE_DIR = IS_SERVERLESS
  ? '/tmp/personal-ai-trader-cache'
  : path.resolve(MARKET_MODULE_DIR, '../../data/market_cache');

// 内存高速缓存（盘中 4 秒 TTL，收盘/休市后 5 分钟 TTL，避免切股票重复等网络）
const memoryCache = new Map();
// 在途请求去重表（预热/扫盘与点击切换同一只股共享同一个 Promise，绝不发重复请求）
const inFlightRequests = new Map();
// 熔断时间戳：一旦超时/限流，短时间跳过直接走稳定高速通道
let eastmoneyBlockedUntil = 0;
let tqMinuteBlockedUntil = 0;

function getMemCache(key) {
  const hit = memoryCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    memoryCache.delete(key);
    return null;
  }
  return hit.value;
}

function setMemCache(key, value, ttlMs) {
  const session = getAShareMarketSession();
  // 盘中 2 秒短缓存，完美配合 3 秒实时刷新（与 A 股 Level-1 3秒一帧同步）；休市后 5 分钟缓存
  const effectiveTtl = ttlMs ?? (session.isTrading ? 2000 : 300000);
  memoryCache.set(key, { value, expiresAt: Date.now() + effectiveTtl });
}

function isEastmoneyHealthy() {
  return Date.now() >= eastmoneyBlockedUntil;
}

function markEastmoneyUnhealthy() {
  eastmoneyBlockedUntil = Date.now() + 5 * 60 * 1000;
}

function withInFlight(key, fn) {
  if (inFlightRequests.has(key)) return inFlightRequests.get(key);
  const p = Promise.resolve()
    .then(fn)
    .finally(() => inFlightRequests.delete(key));
  inFlightRequests.set(key, p);
  return p;
}

/**
 * 休市/收盘后快速命中今日新鲜磁盘缓存（0.5ms 秒出，免冷启动重复等外网）
 * 盘中交易时段绝不使用磁盘旧缓存，保证实时性。
 */
function readFreshClosedDiskCache(cacheKey) {
  const session = getAShareMarketSession();
  if (session.isTrading) return null;
  const cached = readCache(cacheKey);
  if (!cached || !Array.isArray(cached.bars) || !cached.bars.length || !cached.fetchedAt) return null;
  const ageMs = Date.now() - Date.parse(cached.fetchedAt);
  if (!Number.isFinite(ageMs) || ageMs < 0) return null;
  // 午间休市：15 分钟内有效；收盘/周末：今日 15:00 后抓取且 12 小时内有效
  if (session.phase === 'lunch_break' && ageMs <= 15 * 60 * 1000) return cached;
  if ((session.phase === 'after_close' || session.phase === 'weekend') && ageMs <= 12 * 3600 * 1000) {
    const fDate = new Date(Date.parse(cached.fetchedAt) + 8 * 3600000);
    const fHHMM = fDate.getUTCHours() * 100 + fDate.getUTCMinutes();
    if (session.phase === 'weekend' || fHHMM >= 1500) return cached;
  }
  return null;
}

/**
 * 6 位 A 股代码转东财 secid（沪市 1.xxxxxx，深市/北交所 0.xxxxxx）
 */
export function toEastmoneySecId(code) {
  const c = String(code).trim();
  if (c.includes('.')) return c;
  if (c.startsWith('6') || c.startsWith('5') || c.startsWith('9')) return `1.${c}`;
  return `0.${c}`;
}

/**
 * 6 位 A 股代码转腾讯代码（sh/sz）
 */
export function toTencentSymbol(code) {
  const c = String(code).trim();
  if (c.startsWith('sh') || c.startsWith('sz')) return c;
  if (c.startsWith('6') || c.startsWith('5') || c.startsWith('9')) return `sh${c}`;
  return `sz${c}`;
}

/**
 * 判断当前北京时间所处的 A 股交易时段
 */
export function getAShareMarketSession(now = new Date()) {
  // 转换为 UTC+8（北京时间）
  const utcMs = now.getTime() + now.getTimezoneOffset() * 60000;
  const bj = new Date(utcMs + 8 * 3600000);
  const day = bj.getDay(); // 0=Sun, 6=Sat
  const hhmm = bj.getHours() * 100 + bj.getMinutes();

  if (day === 0 || day === 6) {
    return { isTrading: false, phase: 'weekend', label: '周末休市' };
  }
  if (hhmm < 915) return { isTrading: false, phase: 'pre_market', label: '盘前未开市' };
  if (hhmm >= 915 && hhmm < 930) return { isTrading: true, phase: 'call_auction', label: '集合竞价' };
  if (hhmm >= 930 && hhmm <= 1130) return { isTrading: true, phase: 'morning', label: '上午盘中实时' };
  if (hhmm > 1130 && hhmm < 1300) return { isTrading: false, phase: 'lunch_break', label: '午间休市' };
  if (hhmm >= 1300 && hhmm <= 1500) return { isTrading: true, phase: 'afternoon', label: '下午盘中实时' };
  return { isTrading: false, phase: 'after_close', label: '已收盘' };
}

function readCache(cacheKey) {
  try {
    const file = path.join(CACHE_DIR, `${cacheKey}.json`);
    if (fs.existsSync(file)) {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    }
  } catch {}
  return null;
}

function writeCache(cacheKey, payload) {
  try {
    if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
    const file = path.join(CACHE_DIR, `${cacheKey}.json`);
    fs.writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8');
  } catch {}
}

/**
 * 解析东方财富 ulist.np 批量快照响应
 */
export function parseEastmoneySnapshots(json) {
  const diff = json?.data?.diff;
  if (!Array.isArray(diff)) return {};
  const out = {};
  for (const item of diff) {
    const code = String(item.f12 || '').trim();
    if (!code) continue;
    const price = Number(item.f2);
    const prevClose = Number(item.f18);
    if (!Number.isFinite(price) || price <= 0) continue;
    const volHands = Number(item.f5) || 0;
    const amountYuan = Number(item.f6) || 0;
    const vwap = volHands > 0 && amountYuan > 0 ? round4(amountYuan / (volHands * 100)) : round4(price);
    out[code] = {
      code,
      name: String(item.f14 || code),
      price: round4(price),
      prevClose: Number.isFinite(prevClose) && prevClose > 0 ? round4(prevClose) : round4(price),
      open: Number.isFinite(Number(item.f17)) ? round4(Number(item.f17)) : round4(price),
      high: Number.isFinite(Number(item.f15)) ? round4(Number(item.f15)) : round4(price),
      low: Number.isFinite(Number(item.f16)) ? round4(Number(item.f16)) : round4(price),
      vwap,
      changePct: Number.isFinite(Number(item.f3)) ? round2(Number(item.f3)) : 0,
      volume: volHands,       // 手
      amount: amountYuan,     // 元
      volumeRatio: Number.isFinite(Number(item.f10)) ? round2(Number(item.f10)) : 1,
      turnoverPct: Number.isFinite(Number(item.f8)) ? round2(Number(item.f8)) : 0,
      source: 'eastmoney',
      fetchedAt: new Date().toISOString(),
    };
  }
  return out;
}

/**
 * 解析腾讯 qt.gtimg.cn 批量快照响应
 */
export function parseTencentSnapshots(text) {
  const out = {};
  const lines = String(text || '').split(';').map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    const m = line.match(/v_(?:sh|sz)(\d{6})="([^"]+)"/);
    if (!m) continue;
    const code = m[1];
    const parts = m[2].split('~');
    if (parts.length < 38) continue;
    const price = parseFloat(parts[3]);
    const prevClose = parseFloat(parts[4]);
    if (!Number.isFinite(price) || price <= 0) continue;
    const volHands = parseFloat(parts[36]) || 0;
    const amountYuan = (parseFloat(parts[37]) || 0) * 10000;
    const vwap = volHands > 0 && amountYuan > 0 ? round4(amountYuan / (volHands * 100)) : round4(price);
    const optNum = (idx) => {
      const v = parseFloat(parts[idx]);
      return Number.isFinite(v) && parts[idx] !== '' ? v : null;
    };

    // 解析实时五档盘口（买一~买五: 9~18，卖一~卖五: 19~28）与内外盘（外盘=主动买: 7，内盘=主动卖: 8）
    const outerVol = Math.max(0, parseFloat(parts[7]) || 0);
    const innerVol = Math.max(0, parseFloat(parts[8]) || 0);
    const bids = [];
    const asks = [];
    for (let lv = 0; lv < 5; lv++) {
      const bp = parseFloat(parts[9 + lv * 2]);
      const bv = Math.max(0, parseFloat(parts[10 + lv * 2]) || 0);
      if (Number.isFinite(bp) && bp > 0) bids.push({ level: lv + 1, price: round2(bp), vol: bv });
      const ap = parseFloat(parts[19 + lv * 2]);
      const av = Math.max(0, parseFloat(parts[20 + lv * 2]) || 0);
      if (Number.isFinite(ap) && ap > 0) asks.push({ level: lv + 1, price: round2(ap), vol: av });
    }
    const bidVolTotal = bids.reduce((s, x) => s + x.vol, 0);
    const askVolTotal = asks.reduce((s, x) => s + x.vol, 0);
    const weibiPct = bidVolTotal + askVolTotal > 0 ? round2(((bidVolTotal - askVolTotal) / (bidVolTotal + askVolTotal)) * 100) : 0;
    const activeTotal = outerVol + innerVol;
    const activeNetVol = Math.round(outerVol - innerVol);
    const activeRatioPct = activeTotal > 0 ? round2(((outerVol - innerVol) / activeTotal) * 100) : 0;

    let pressureLabel = '盘口均衡';
    let pressureTone = 'info';
    if (weibiPct >= 30 && activeRatioPct >= 10) {
      pressureLabel = '买盘托单+外盘主动吃货';
      pressureTone = 'ok';
    } else if (weibiPct <= -30 && activeRatioPct <= -10) {
      pressureLabel = '卖盘压单+内盘主动砸盘';
      pressureTone = 'danger';
    } else if (activeRatioPct <= -18) {
      pressureLabel = '内盘主动卖出占优';
      pressureTone = 'danger';
    } else if (activeRatioPct >= 18) {
      pressureLabel = '外盘主动买入占优';
      pressureTone = 'ok';
    } else if (weibiPct >= 35) {
      pressureLabel = '下方五档托单较厚';
      pressureTone = 'ok';
    } else if (weibiPct <= -35) {
      pressureLabel = '上方五档压单较重';
      pressureTone = 'warn';
    }

    const orderBook =
      bids.length || asks.length || activeTotal > 0
        ? {
            bids,
            asks,
            bidVolTotal: Math.round(bidVolTotal),
            askVolTotal: Math.round(askVolTotal),
            weibiPct,
            outerVol: Math.round(outerVol),
            innerVol: Math.round(innerVol),
            activeNetVol,
            activeRatioPct,
            pressureLabel,
            pressureTone,
          }
        : null;

    out[code] = {
      code,
      name: parts[1] || code,
      price: round4(price),
      prevClose: Number.isFinite(prevClose) && prevClose > 0 ? round4(prevClose) : round4(price),
      open: parseFloat(parts[5]) || price,
      high: parseFloat(parts[33]) || price,
      low: parseFloat(parts[34]) || price,
      vwap,
      changePct: parseFloat(parts[32]) || 0,
      volume: volHands,
      amount: amountYuan,
      volumeRatio: parseFloat(parts[49]) || 1,
      turnoverPct: parseFloat(parts[38]) || 0,
      peTtm: optNum(39),
      circMvYi: optNum(44),
      totalMvYi: optNum(45),
      pb: optNum(46),
      orderBook,
      source: 'tencent',
      fetchedAt: new Date().toISOString(),
    };
  }
  return out;
}

/**
 * 解析东方财富 K 线数据（日线/5分钟/15分钟）
 * 格式: "2026-12-28 09:35,5.25,5.29,5.31,5.24,3210,1690000.00,1.33,0.76,0.04,0.22"
 */
export function parseEastmoneyKlines(json) {
  const klines = json?.data?.klines;
  if (!Array.isArray(klines)) return [];
  const bars = [];
  for (const row of klines) {
    const cols = String(row).split(',');
    if (cols.length < 6) continue;
    const rawTime = cols[0].trim();
    const [datePart, timePart] = rawTime.split(' ');
    const open = parseFloat(cols[1]);
    const close = parseFloat(cols[2]);
    const high = parseFloat(cols[3]);
    const low = parseFloat(cols[4]);
    const volume = parseFloat(cols[5]) || 0;
    const amount = parseFloat(cols[6]) || 0;
    if (!Number.isFinite(close) || close <= 0) continue;
    bars.push({
      datetime: rawTime,
      date: datePart,
      time: timePart || '15:00',
      open: round4(open),
      close: round4(close),
      high: round4(high),
      low: round4(low),
      volume,
      amount,
    });
  }
  return bars;
}

/**
 * 解析腾讯分钟级 K 线（m1 / m5 / m15 / m30 / m60）
 * 格式: data[sym][mKey] => [["202612291435","5.28","5.30","5.31","5.27","12000"], ...]
 */
export function parseTencentMinuteKlines(json, tqSym, mKey) {
  const arr = json?.data?.[tqSym]?.[mKey];
  if (!Array.isArray(arr)) return [];
  const bars = [];
  for (const row of arr) {
    if (!Array.isArray(row) || row.length < 6) continue;
    const raw = String(row[0]).trim();
    let datePart = raw;
    let timePart = '15:00';
    if (raw.length === 12) {
      datePart = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
      timePart = `${raw.slice(8, 10)}:${raw.slice(10, 12)}`;
    } else if (raw.includes(' ')) {
      [datePart, timePart] = raw.split(' ');
    }
    const open = parseFloat(row[1]);
    const close = parseFloat(row[2]);
    const high = parseFloat(row[3]);
    const low = parseFloat(row[4]);
    const volume = parseFloat(row[5]) || 0;
    if (!Number.isFinite(close) || close <= 0) continue;
    bars.push({
      datetime: `${datePart} ${timePart}`,
      date: datePart,
      time: timePart,
      open: round4(open),
      close: round4(close),
      high: round4(high),
      low: round4(low),
      volume,
      amount: 0,
    });
  }
  return bars;
}

/**
 * 将 1 分钟分时序列聚合为 N 分钟 K 线（作为分钟 K 线第三层兜底）
 */
export function aggregateTrendsToBars(trends = [], intervalMin = 5) {
  if (!trends.length) return [];
  if (intervalMin <= 1) return trends.map((b) => ({ ...b }));
  const out = [];
  for (let i = 0; i < trends.length; i += intervalMin) {
    const chunk = trends.slice(i, i + intervalMin);
    if (!chunk.length) continue;
    const last = chunk[chunk.length - 1];
    out.push({
      datetime: last.datetime || `${last.date} ${last.time}`,
      date: last.date,
      time: last.time,
      open: chunk[0].open,
      close: last.close,
      high: Math.max(...chunk.map((x) => x.high || x.close)),
      low: Math.min(...chunk.map((x) => x.low || x.close)),
      volume: chunk.reduce((acc, x) => acc + (x.volume || 0), 0),
      amount: 0,
    });
  }
  return out;
}

/**
 * 解析腾讯日线 K 线数据（不复权原始价）
 * 格式: data[sym].day => [["2026-12-28","5.20","5.28","5.35","5.18","320000"], ...]
 */
export function parseTencentDailyKlines(json, tqSym) {
  const arr = json?.data?.[tqSym]?.day || json?.data?.[tqSym]?.qfqday;
  if (!Array.isArray(arr)) return [];
  const bars = [];
  for (const row of arr) {
    if (!Array.isArray(row) || row.length < 6) continue;
    const datePart = String(row[0]).trim();
    const open = parseFloat(row[1]);
    const close = parseFloat(row[2]);
    const high = parseFloat(row[3]);
    const low = parseFloat(row[4]);
    const volume = parseFloat(row[5]) || 0;
    if (!Number.isFinite(close) || close <= 0) continue;
    bars.push({
      datetime: `${datePart} 15:00`,
      date: datePart,
      time: '15:00',
      open: round4(open),
      close: round4(close),
      high: round4(high),
      low: round4(low),
      volume,
      amount: 0,
    });
  }
  return bars;
}

/**
 * 解析腾讯当日 1 分钟分时线（用于东财 trends2 限流时的自动容灾）
 * 格式: json.data[sym].data.data => ["0930 5.25 1200 630000.00", ...]
 */
export function parseTencentMinuteTrends(json, tqSym) {
  const rawList = json?.data?.[tqSym]?.data?.data;
  const dateStr = json?.data?.[tqSym]?.data?.date || new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const fmtDate = dateStr.length === 8 ? `${dateStr.slice(0, 4)}-${dateStr.slice(4, 6)}-${dateStr.slice(6, 8)}` : new Date().toISOString().slice(0, 10);
  if (!Array.isArray(rawList)) return [];

  const bars = [];
  let prevCumVol = 0;
  let prevCumAmt = 0;
  for (const row of rawList) {
    const parts = String(row).trim().split(/\s+/);
    if (parts.length < 3) continue;
    const hhmm = parts[0];
    // 严格保留 A 股连续竞价时段 09:30 ~ 15:00（过滤盘前集合竞价与 15:00 后盘后固定价格交易杂波）
    if (hhmm.length === 4 && (hhmm < '0930' || hhmm > '1500')) continue;
    const time = hhmm.length === 4 ? `${hhmm.slice(0, 2)}:${hhmm.slice(2, 4)}` : hhmm;
    const price = parseFloat(parts[1]);
    const cumVol = parseFloat(parts[2]) || 0; // 累计手数
    const cumAmt = parseFloat(parts[3]) || 0; // 累计成交额(元)
    if (!Number.isFinite(price) || price <= 0) continue;

    const deltaVol = Math.max(0, cumVol >= prevCumVol ? cumVol - prevCumVol : cumVol);
    const vwap = cumVol > 0 && cumAmt > 0 ? round4(cumAmt / (cumVol * 100)) : round4(price);
    prevCumVol = cumVol;
    prevCumAmt = cumAmt;

    bars.push({
      datetime: `${fmtDate} ${time}`,
      date: fmtDate,
      time,
      open: round4(price),
      close: round4(price),
      high: round4(price),
      low: round4(price),
      vwap,
      volume: deltaVol,
      cumVolume: cumVol,
      cumAmount: cumAmt,
    });
  }
  return bars;
}

/**
 * 解析东方财富当日分时（1 分钟 trends2）
 * 格式: "2026-12-29 09:30,5.28,5.29,5.30,5.27,1200,634000.00,5.285"
 */
export function parseEastmoneyTrends(json) {
  const trends = json?.data?.trends;
  if (!Array.isArray(trends)) return [];
  const bars = [];
  let cumPV = 0;
  let cumVol = 0;
  for (const row of trends) {
    const cols = String(row).split(',');
    if (cols.length < 6) continue;
    const rawTime = cols[0].trim();
    const [datePart, timePart] = rawTime.split(' ');
    // 过滤 09:15~09:29 集合竞价零量点位，严格保留 09:30~15:00 盘中连续竞价分时
    if (timePart && (timePart < '09:30' || timePart > '15:00')) continue;
    const open = parseFloat(cols[1]);
    const close = parseFloat(cols[2]);
    const high = parseFloat(cols[3]);
    const low = parseFloat(cols[4]);
    const volume = parseFloat(cols[5]) || 0;
    const avgFromFeed = cols.length >= 8 ? parseFloat(cols[7]) : NaN;
    if (!Number.isFinite(close) || close <= 0) continue;
    cumPV += close * volume;
    cumVol += volume;
    const vwap = Number.isFinite(avgFromFeed) && avgFromFeed > 0 ? round4(avgFromFeed) : cumVol > 0 ? round4(cumPV / cumVol) : round4(close);
    bars.push({
      datetime: rawTime,
      date: datePart,
      time: timePart || '09:30',
      open: round4(open),
      close: round4(close),
      high: round4(high),
      low: round4(low),
      vwap,
      volume,
    });
  }
  return bars;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 7000) {
  const isTencent = String(url).includes('gtimg.cn');
  const resp = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      Referer: isTencent ? 'https://gu.qq.com/' : 'https://quote.eastmoney.com/',
      ...(options.headers || {}),
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp;
}

/**
 * 批量拉取实时快照（9 只持仓 + 上证指数），腾讯主源高速直连 + 东财容灾 + 内存/磁盘缓存
 */
export async function fetchLiveSnapshots(codes = []) {
  const cacheKey = `snap_${[...codes].sort().join(',')}`;
  const mem = getMemCache(cacheKey);
  if (mem) return mem;

  const errors = [];
  // 1) 腾讯行情主源（实测延迟 ~120ms，无并发限流）
  try {
    const tqSyms = ['sh000001', ...codes.map(toTencentSymbol)];
    const tqUrl = `https://qt.gtimg.cn/q=${tqSyms.join(',')}`;
    const resp = await fetchWithTimeout(tqUrl, {}, 2500);
    const buf = await resp.arrayBuffer();
    let text = '';
    try {
      text = new TextDecoder('gbk').decode(buf);
    } catch {
      text = new TextDecoder('utf-8').decode(buf);
    }
    const snaps = parseTencentSnapshots(text);
    if (Object.keys(snaps).length > 0) {
      const payload = { source: 'tencent', fetchedAt: new Date().toISOString(), snapshots: snaps };
      setMemCache(cacheKey, payload, 2000);
      writeCache('live_snapshots', payload);
      return payload;
    }
    errors.push('tencent: empty response');
  } catch (err) {
    errors.push(`tencent: ${err.message}`);
  }

  // 2) 东方财富容灾备用（受熔断保护，超时仅 2.5s 不卡顿）
  if (isEastmoneyHealthy()) {
    try {
      const allSecIds = ['1.000001', ...codes.map(toEastmoneySecId)];
      const emUrl = `https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&invt=2&fields=f2,f3,f5,f6,f8,f10,f12,f14,f15,f16,f17,f18&secids=${allSecIds.join(',')}`;
      const resp = await fetchWithTimeout(emUrl, {}, 2500);
      const json = await resp.json();
      const snaps = parseEastmoneySnapshots(json);
      if (Object.keys(snaps).length > 0) {
        const payload = { source: 'eastmoney', fetchedAt: new Date().toISOString(), snapshots: snaps };
        setMemCache(cacheKey, payload, 2000);
        writeCache('live_snapshots', payload);
        return payload;
      }
      errors.push('eastmoney: empty diff');
    } catch (err) {
      markEastmoneyUnhealthy();
      errors.push(`eastmoney: ${err.message}`);
    }
  }

  // 3) 离线磁盘缓存兜底
  const cached = readCache('live_snapshots');
  if (cached) {
    return { ...cached, source: `${cached.source} (离线缓存)`, warning: errors.join('; ') };
  }

  throw new Error(`全部行情源不可用 (${errors.join('; ')})`);
}

/**
 * 拉取单只股票当日 1 分钟分时线（内存缓存 -> 休市新鲜盘缓 -> 腾讯主源 -> 1m K线备源 -> 东财容灾）
 */
export async function fetchIntradayTrends(code) {
  const cacheKey = `trends_${code}`;
  const mem = getMemCache(cacheKey);
  if (mem) return mem;

  const closedHit = readFreshClosedDiskCache(cacheKey);
  if (closedHit) {
    setMemCache(cacheKey, closedHit, 300000);
    return closedHit;
  }

  return withInFlight(cacheKey, async () => {
    const tqSym = toTencentSymbol(code);

    // 1) 腾讯当日 1 分钟分时主源（1.4s 快超时 + 2 分钟熔断，偶发波动不拖累切股）
    if (Date.now() >= tqMinuteBlockedUntil) {
      try {
        const tqUrl = `https://ifzq.gtimg.cn/appstock/app/minute/query?code=${tqSym}`;
        const resp = await fetchWithTimeout(tqUrl, {}, 1400);
        const json = await resp.json();
        const bars = parseTencentMinuteTrends(json, tqSym);
        const prevClose = parseFloat(json?.data?.[tqSym]?.qt?.[tqSym]?.[4]) || bars[0]?.open || 0;
        if (bars.length > 0) {
          const payload = {
            code,
            prevClose: round4(prevClose),
            source: 'tencent',
            fetchedAt: new Date().toISOString(),
            bars,
          };
          setMemCache(cacheKey, payload);
          writeCache(cacheKey, payload);
          return payload;
        }
      } catch {
        tqMinuteBlockedUntil = Date.now() + 2 * 60 * 1000;
      }
    }

    // 2) 腾讯 1 分钟 K 线直出备用（稳定 ~120ms，从当日 m1 计算真实累计 VWAP）
    try {
      const m1Url = `https://ifzq.gtimg.cn/appstock/app/kline/mkline?param=${tqSym},m1,,245`;
      const resp = await fetchWithTimeout(m1Url, {}, 1800);
      const json = await resp.json();
      const allM1 = parseTencentMinuteKlines(json, tqSym, 'm1');
      if (allM1.length > 0) {
        const latestDate = allM1[allM1.length - 1].date;
        const dayBars = allM1.filter((b) => b.date === latestDate && b.time >= '09:30' && b.time <= '15:00');
        let cumPV = 0;
        let cumVol = 0;
        const bars = dayBars.map((b) => {
          const tp = (b.high + b.low + b.close) / 3;
          const v = Math.max(0, b.volume || 0);
          cumPV += tp * v;
          cumVol += v;
          return {
            ...b,
            vwap: cumVol > 0 ? round4(cumPV / cumVol) : round4(b.close),
          };
        });
        const prevClose = parseFloat(json?.data?.[tqSym]?.qt?.[tqSym]?.[4]) || bars[0]?.open || 0;
        if (bars.length > 0) {
          const payload = {
            code,
            prevClose: round4(prevClose),
            source: 'tencent(1m)',
            fetchedAt: new Date().toISOString(),
            bars,
          };
          setMemCache(cacheKey, payload);
          writeCache(cacheKey, payload);
          return payload;
        }
      }
    } catch {}

    // 3) 东方财富 trends2 容灾（带熔断与 2s 短超时）
    if (isEastmoneyHealthy()) {
      try {
        const secid = toEastmoneySecId(code);
        const url = `https://push2his.eastmoney.com/api/qt/stock/trends2/get?fields1=f1,f2,f3,f4,f5,f6,f7,f8,f9,f10,f11,f12,f13&fields2=f51,f52,f53,f54,f55,f56,f57,f58&ndays=1&secid=${secid}`;
        const resp = await fetchWithTimeout(url, {}, 2000);
        const json = await resp.json();
        const bars = parseEastmoneyTrends(json);
        if (bars.length > 0) {
          const payload = {
            code,
            prevClose: Number(json?.data?.preClose) || bars[0].open,
            source: 'eastmoney',
            fetchedAt: new Date().toISOString(),
            bars,
          };
          setMemCache(cacheKey, payload);
          writeCache(cacheKey, payload);
          return payload;
        }
      } catch {
        markEastmoneyUnhealthy();
      }
    }

    const cached = readCache(cacheKey);
    if (cached && Array.isArray(cached.bars) && cached.bars.length > 0) {
      return { ...cached, source: `${cached.source} (缓存)` };
    }
    return { code, prevClose: 0, source: 'none', fetchedAt: null, bars: [] };
  });
}

/**
 * 拉取真实历史 K 线（未复权原始价 fqt=0）
 * 支持全周期：'1m' | '5m' | '15m' | '30m' | '60m' | '1d'
 * 腾讯主源高速直连（~150ms） -> 东财容灾（带熔断 2.5s 超时） -> 分时聚合 / 本地缓存
 */
export async function fetchHistoricalKlines(code, period = '5m', limit = 120) {
  const kltMap = { '1m': 1, '5m': 5, '15m': 15, '30m': 30, '60m': 60, '1d': 101 };
  const tqMinMap = { '1m': 'm1', '5m': 'm5', '15m': 'm15', '30m': 'm30', '60m': 'm60' };
  const cacheKey = `kline_${code}_${period}_${limit}`;

  const mem = getMemCache(cacheKey);
  if (mem) return mem;

  const closedHit = readFreshClosedDiskCache(cacheKey);
  if (closedHit) {
    setMemCache(cacheKey, closedHit, 300000);
    return closedHit;
  }

  return withInFlight(cacheKey, async () => {
    const tqSym = toTencentSymbol(code);
    const errors = [];

  // 1) 腾讯高速主源（无并发限流，实测 100~200ms 返回；统一用 ifzq.gtimg.cn 避免 web. WAF 拦截）
  if (period === '1d') {
    try {
      const tqUrl = `https://ifzq.gtimg.cn/appstock/app/fqkline/get?param=${tqSym},day,,,${limit},`;
      const resp = await fetchWithTimeout(tqUrl, {}, 2800);
      const json = await resp.json();
      const bars = parseTencentDailyKlines(json, tqSym);
      if (bars.length > 0) {
        const payload = { code, name: code, period, rawPrice: true, source: 'tencent', fetchedAt: new Date().toISOString(), bars };
        setMemCache(cacheKey, payload, 120000);
        writeCache(cacheKey, payload);
        return payload;
      }
    } catch (err) {
      errors.push(`tencent-1d: ${err.message}`);
    }
  } else if (tqMinMap[period]) {
    try {
      const mKey = tqMinMap[period];
      const tqUrl = `https://ifzq.gtimg.cn/appstock/app/kline/mkline?param=${tqSym},${mKey},,${limit}`;
      const resp = await fetchWithTimeout(tqUrl, {}, 2800);
      const json = await resp.json();
      const bars = parseTencentMinuteKlines(json, tqSym, mKey);
      if (bars.length > 0) {
        const payload = { code, name: code, period, rawPrice: true, source: 'tencent', fetchedAt: new Date().toISOString(), bars };
        setMemCache(cacheKey, payload);
        writeCache(cacheKey, payload);
        return payload;
      }
    } catch (err) {
      errors.push(`tencent-${period}: ${err.message}`);
    }
  }

  // 2) 东方财富容灾备用（受熔断保护 + 2.5s 短超时）
  if (isEastmoneyHealthy()) {
    try {
      const klt = kltMap[period] || 5;
      const secid = toEastmoneySecId(code);
      const url = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61&klt=${klt}&fqt=0&lmt=${limit}&end=20500101`;
      const resp = await fetchWithTimeout(url, {}, 2500);
      const json = await resp.json();
      const bars = parseEastmoneyKlines(json);
      if (bars.length > 0) {
        const payload = {
          code,
          name: json?.data?.name || code,
          period,
          rawPrice: true,
          source: 'eastmoney',
          fetchedAt: new Date().toISOString(),
          bars,
        };
        setMemCache(cacheKey, payload);
        writeCache(cacheKey, payload);
        return payload;
      }
    } catch (err) {
      markEastmoneyUnhealthy();
      errors.push(`eastmoney: ${err.message}`);
    }
  }

  // 3) 分钟周期由当日分时聚合兜底
  if (tqMinMap[period]) {
    try {
      const tr = await fetchIntradayTrends(code);
      if (tr.bars && tr.bars.length > 0) {
        const stepMin = parseInt(period, 10) || 5;
        const agg = aggregateTrendsToBars(tr.bars, stepMin);
        if (agg.length > 0) {
          return { code, name: code, period, rawPrice: true, source: `${tr.source}(分时聚合)`, fetchedAt: tr.fetchedAt, bars: agg };
        }
      }
    } catch {}
  }

  // 4) 本地磁盘缓存兜底
  const cached = readCache(cacheKey);
  if (cached && cached.bars?.length > 0) {
    return { ...cached, source: `${cached.source} (本地缓存)`, warning: errors.join('; ') };
  }
  throw new Error(`拉取 ${code} ${period} 历史 K 线失败: ${errors.join('; ')}`);
  });
}

/**
 * 拉取大盘指数当日实时分时（默认上证指数 sh000001），用于个股分时图叠加对照与大盘跳水风控联动
 */
export async function fetchIndexIntradayTrends(sym = 'sh000001') {
  const cacheKey = `index_trends_${sym}`;
  const memHit = getMemCache(cacheKey);
  if (memHit) return memHit;

  const closedDisk = readFreshClosedDiskCache(cacheKey);
  if (closedDisk && closedDisk.bars?.length > 0) {
    setMemCache(cacheKey, closedDisk, 300000);
    return closedDisk;
  }

  return withInFlight(cacheKey, async () => {
    // 1) 腾讯当日 1 分钟分时主源
    try {
      const url = `https://ifzq.gtimg.cn/appstock/app/minute/query?code=${encodeURIComponent(sym)}`;
      const resp = await fetchWithTimeout(url, { Referer: 'https://gu.qq.com/' }, 2200);
      const json = await resp.json();
      const rawBars = parseTencentMinuteTrends(json, sym);
      const qtArr = json?.data?.[sym]?.qt?.[sym];
      const prevClose = parseFloat(qtArr?.[4]) || rawBars[0]?.open || 0;
      if (rawBars.length > 0 && prevClose > 0) {
        const bars = rawBars.map((b) => ({
          time: b.time,
          close: round2(b.close),
          pct: round2(((b.close - prevClose) / prevClose) * 100),
        }));
        const latest = bars[bars.length - 1];
        const bar5mAgo = bars[Math.max(0, bars.length - 6)];
        const payload = {
          sym,
          name: sym === 'sh000001' ? '上证指数' : sym,
          prevClose: round2(prevClose),
          currentPrice: latest.close,
          currentPct: latest.pct,
          change5mPct: round2(latest.pct - (bar5mAgo?.pct ?? latest.pct)),
          bars,
          source: 'tencent',
          fetchedAt: new Date().toISOString(),
        };
        setMemCache(cacheKey, payload);
        writeCache(cacheKey, payload);
        return payload;
      }
    } catch {}

    // 2) 腾讯 m1 1 分钟 K 线直出备用（稳定高速）
    try {
      const m1Url = `https://ifzq.gtimg.cn/appstock/app/kline/mkline?param=${encodeURIComponent(sym)},m1,,245`;
      const resp = await fetchWithTimeout(m1Url, { Referer: 'https://gu.qq.com/' }, 2200);
      const json = await resp.json();
      const allM1 = parseTencentMinuteKlines(json, sym, 'm1');
      if (allM1.length > 0) {
        const latestDate = allM1[allM1.length - 1].date;
        const dayBars = allM1.filter((b) => b.date === latestDate && b.time >= '09:30' && b.time <= '15:00');
        const prevBars = allM1.filter((b) => b.date < latestDate);
        const prevClose = prevBars.length ? prevBars[prevBars.length - 1].close : dayBars[0]?.open || 0;
        if (dayBars.length > 0 && prevClose > 0) {
          const bars = dayBars.map((b) => ({
            time: b.time,
            close: round2(b.close),
            pct: round2(((b.close - prevClose) / prevClose) * 100),
          }));
          const latest = bars[bars.length - 1];
          const bar5mAgo = bars[Math.max(0, bars.length - 6)];
          const payload = {
            sym,
            name: sym === 'sh000001' ? '上证指数' : sym,
            prevClose: round2(prevClose),
            currentPrice: latest.close,
            currentPct: latest.pct,
            change5mPct: round2(latest.pct - (bar5mAgo?.pct ?? latest.pct)),
            bars,
            source: 'tencent(1m)',
            fetchedAt: new Date().toISOString(),
          };
          setMemCache(cacheKey, payload);
          writeCache(cacheKey, payload);
          return payload;
        }
      }
    } catch {}

    const cached = readCache(cacheKey);
    if (cached && cached.bars?.length > 0) return cached;
    return { sym, name: '上证指数', prevClose: 0, currentPrice: 0, currentPct: 0, change5mPct: 0, bars: [], source: 'none' };
  });
}
