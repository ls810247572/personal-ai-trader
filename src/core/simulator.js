/**
 * 账户基准数据、高保真模拟行情生成器 & 东方财富交割单 CSV 解析器
 */
import { round2, round4 } from './fees.js';

export const INITIAL_ACCOUNT = Object.freeze({
  cash: 100000.0,
  realizedProfitBefore: 0.0,
  commissionNote: '万分之 2.5（请在设置中按个人券商交割单核对是否含最低 5 元佣金）',
});

/**
 * 用户截图中的 9 只真实持仓基准数据
 */
export const INITIAL_HOLDINGS = [
  { code: '000001', name: '平安银行', shares: 1000, availableShares: 1000, costPrice: 11.50, prevClose: 11.50, sector: '银行', fundamentalRisk: 'low', focusT: true, strategyHint: '示例演示持仓（可在交割单同步页改为你的持仓）' },
  { code: '601318', name: '中国平安', shares: 500, availableShares: 500, costPrice: 52.00, prevClose: 52.00, sector: '保险', fundamentalRisk: 'medium', focusT: true, strategyHint: '示例演示持仓（可在自选股添加任意 A 股）' },
  { code: '600519', name: '贵州茅台', shares: 100, availableShares: 100, costPrice: 1500.00, prevClose: 1500.00, sector: '白酒', fundamentalRisk: 'low', focusT: false, strategyHint: '示例稳健底仓' },
];

export const SCENARIOS = [
  { id: 'surge_and_fade', name: '冲高回落反 T 场景（高波活跃股典型走势）', description: '早盘脉冲拉升 +2.2% 后放量滞涨，午后回落企稳，适合验证反 T 与 Layer 3 分流。' },
  { id: 'sell_fly_rally', name: '卖飞后单边拉升（验证不追高回补）', description: '早盘上涨触发反 T 卖出后持续强势走高，验证原版 14:55 强制回补 vs 不追高改良版差异。' },
  { id: 'weak_downtrend', name: '弱势缩量阴跌（验证禁止盲目补仓）', description: '弱势承压股持续缩量阴跌，触发风控预警，检验纪律模块拦截计划外补仓。' },
  { id: 'normal_oscillation', name: '常规窄幅震荡（验证 Layer 1 零成本拦截）', description: '多数股票窄幅横盘、无足够价差，验证本地规则层直接消化、不浪费大模型调用。' },
  { id: 'stale_data', name: '行情断流/过期（验证自动暂停提醒）', description: '模拟行情时间戳滞后超过 90 秒，验证系统立即停止生成新提醒并红色提示。' },
];

function formatMinuteTime(idx) {
  // 0..119 => 09:30..11:29, 120..239 => 13:00..14:59
  const totalMinutes = idx < 120 ? 9 * 60 + 30 + idx : 13 * 60 + (idx - 120);
  const hh = String(Math.floor(totalMinutes / 60)).padStart(2, '0');
  const mm = String(totalMinutes % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

// 确定性伪随机，确保同情景可复现、方便回测对比
function seededRand(seed) {
  let s = seed % 2147483647;
  if (s <= 0) s += 2147483646;
  return () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
}

/**
 * 为单只股票生成 240 根 1 分钟模拟 K 线（覆盖完整 A 股交易日 09:30-15:00）
 */
export function generateIntradayBars(holding, scenarioId = 'surge_and_fade') {
  const rand = seededRand(parseInt(holding.code, 10) + scenarioId.length * 97);
  const base = holding.prevClose;
  const bars = [];
  let price = base;

  for (let i = 0; i < 240; i++) {
    const time = formatMinuteTime(i);
    let drift = 0;
    let volMult = 1.0;
    const isFocus = holding.code === '000001' || holding.code === '601318';

    if (scenarioId === 'surge_and_fade' && isFocus) {
      if (i >= 15 && i < 48) { drift = 0.00075; volMult = 1.7; }       // 早盘冲高约 +2.4%
      else if (i >= 48 && i < 65) { drift = -0.0004; volMult = 1.9; }  // 放量滞涨回落
      else if (i >= 65 && i < 155) { drift = -0.00028; volMult = 0.85; } // 持续回落至均价下
      else if (i >= 155 && i < 200) { drift = 0.00018; volMult = 0.7; }  // 缩量企稳小反弹
    } else if (scenarioId === 'sell_fly_rally' && isFocus) {
      if (i >= 15 && i < 55) { drift = 0.00055; volMult = 1.5; }       // 上涨触发反T卖出
      else if (i >= 55 && i < 225) { drift = 0.00022; volMult = 1.3; } // 卖飞后一路走强至 +5%+
    } else if (scenarioId === 'weak_downtrend' && isFocus) {
      if (i >= 10 && i < 220) { drift = -0.00016; volMult = 0.65; }    // 缩量阴跌 -3%
    } else {
      drift = (rand() - 0.5) * 0.0003;
      volMult = 0.9 + rand() * 0.3;
    }

    const noise = (rand() - 0.5) * (isFocus ? 0.0022 : 0.0012);
    const open = round4(price);
    const close = round4(Math.max(base * 0.905, Math.min(base * 1.095, open * (1 + drift + noise))));
    const spread = Math.abs(close - open) + base * (0.0006 + rand() * 0.0012);
    const high = round4(Math.max(open, close) + spread * 0.45);
    const low = round4(Math.max(0.01, Math.min(open, close) - spread * 0.45));
    const baseVol = holding.code === '000001' ? 2800 : holding.code === '601318' ? 1600 : 1200;
    const volume = Math.max(100, Math.round(baseVol * volMult * (0.7 + rand() * 0.6)));

    bars.push({ time, open, high, low, close, volume });
    price = close;
  }
  return bars;
}

/**
 * 东方财富交割单 / 委托记录 CSV/TSV 解析器（脱敏去重）
 * 兼容常见中文字段：成交日期、证券代码、证券名称、买卖标志/操作、成交价格、成交数量、佣金、印花税、过户费、成交编号/委托编号、状态
 */
export function parseEastmoneyCsv(csvText) {
  const lines = csvText
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) {
    throw new Error('CSV 内容至少需要包含表头和 1 行数据');
  }

  const sep = lines[0].includes('\t') ? '\t' : ',';
  const headers = lines[0].split(sep).map((h) => h.replace(/^"|"$/g, '').trim());

  const findIdx = (candidates) =>
    headers.findIndex((h) => candidates.some((c) => h.includes(c)));

  const idxDate = findIdx(['成交日期', '委托日期', '日期']);
  const idxCode = findIdx(['证券代码', '股票代码', '代码']);
  const idxName = findIdx(['证券名称', '股票名称', '名称']);
  const idxSide = findIdx(['买卖标志', '操作', '买卖', '方向']);
  const idxPrice = findIdx(['成交均价', '成交价格', '委托价格', '价格']);
  const idxQty = findIdx(['成交数量', '委托数量', '数量']);
  const idxFee = findIdx(['手续费', '佣金', '总费用']);
  const idxStamp = findIdx(['印花税']);
  const idxTransfer = findIdx(['过户费']);
  const idxDealNo = findIdx(['成交编号', '委托编号', '合同编号']);
  const idxStatus = findIdx(['状态', '委托状态']);

  if (idxCode < 0 || idxSide < 0 || idxQty < 0) {
    throw new Error('未能识别标准东方财富字段（需至少包含：证券代码、买卖标志/操作、成交/委托数量）');
  }

  const records = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(sep).map((c) => c.replace(/^"|"$/g, '').trim());
    const rawSide = cols[idxSide] || '';
    const side = rawSide.includes('卖') ? 'sell' : rawSide.includes('买') ? 'buy' : null;
    if (!side) continue;

    const code = (cols[idxCode] || '').replace(/\D/g, '').padStart(6, '0');
    const name = idxName >= 0 ? cols[idxName] : code;
    const price = idxPrice >= 0 ? parseFloat(cols[idxPrice]) || 0 : 0;
    const shares = Math.abs(parseInt(cols[idxQty], 10) || 0);
    if (!shares) continue;

    const commission = idxFee >= 0 ? parseFloat(cols[idxFee]) || 0 : 0;
    const stampTax = idxStamp >= 0 ? parseFloat(cols[idxStamp]) || 0 : 0;
    const transferFee = idxTransfer >= 0 ? parseFloat(cols[idxTransfer]) || 0 : 0;
    const totalFee = round2(commission + stampTax + transferFee);
    const dealNo = idxDealNo >= 0 && cols[idxDealNo] ? cols[idxDealNo] : `ROW_${i}_${code}_${side}_${shares}`;
    const rawStatus = idxStatus >= 0 ? cols[idxStatus] : '已成';
    const status = rawStatus.includes('撤') ? 'cancelled' : rawStatus.includes('未') ? 'unfilled' : 'filled';

    records.push({
      id: `em_${dealNo}`,
      dealNo,
      date: idxDate >= 0 ? cols[idxDate] : new Date().toISOString().slice(0, 10),
      code,
      name,
      side,
      price,
      shares,
      fee: totalFee,
      status,
      planTag: 'untagged', // 默认单列为未标注，绝不混入计划外统计
      pnl: 0,
      source: 'eastmoney_csv',
    });
  }
  return records;
}
