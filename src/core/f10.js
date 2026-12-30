/**
 * A 股 F10 基本面抓取与金融专业影响分析引擎
 * 数据源：东方财富 PC_HSF10（公司概况 / 主要财务指标 / 股东研究 / 经营分析 / 分红融资 / 操盘必读）
 * 估值源：腾讯行情快照（PE_TTM / PB / 总市值 / 流通市值 / 换手率）
 *
 * 设计原则：
 *   1. 严格区分「通用制造/贸易」与「银行/金融」财务口径（避免把银行高负债率误判为财务危机）。
 *   2. 不仅展示数字，还从机构投研视角拆解“数据变化将如何影响市场定价、筹码结构、流动性与交易策略”。
 */
import fs from 'node:fs';
import path from 'node:path';
import { round2 } from './fees.js';
import { CACHE_DIR, parseTencentSnapshots, toTencentSymbol } from './market_data.js';

const F10_MEM_CACHE = new Map();
const F10_TTL_MS = 30 * 60 * 1000;

export function toEastmoneyF10Code(code) {
  const c = String(code || '').replace(/\D/g, '').padStart(6, '0');
  if (c.startsWith('8') || c.startsWith('4') || c.startsWith('92')) return `BJ${c}`;
  if (c.startsWith('6') || c.startsWith('5')) return `SH${c}`;
  return `SZ${c}`;
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function fmtYuanAmount(yuan) {
  const n = numOrNull(yuan);
  if (n === null) return '--';
  const abs = Math.abs(n);
  if (abs >= 1e8) return `${(n / 1e8).toFixed(2)} 亿`;
  if (abs >= 1e4) return `${(n / 1e4).toFixed(2)} 万`;
  return `${n.toFixed(2)} 元`;
}

async function fetchEmF10Json(endpoint) {
  const url = `https://emweb.securities.eastmoney.com/PC_HSF10/${endpoint}`;
  const resp = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      Referer: 'https://emweb.securities.eastmoney.com/',
    },
    signal: AbortSignal.timeout(5500),
  });
  if (!resp.ok) throw new Error(`F10 HTTP ${resp.status}`);
  return resp.json();
}

function readDiskF10(code) {
  try {
    const f = path.join(CACHE_DIR, `f10_${code}.json`);
    if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {}
  return null;
}

function writeDiskF10(code, payload) {
  try {
    if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(path.join(CACHE_DIR, `f10_${code}.json`), JSON.stringify(payload, null, 2), 'utf8');
  } catch {}
}

async function fetchSingleTencentValuation(code) {
  const sym = toTencentSymbol(code);
  const resp = await fetch(`https://qt.gtimg.cn/q=${sym}`, {
    headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://gu.qq.com/' },
    signal: AbortSignal.timeout(3500),
  });
  if (!resp.ok) throw new Error(`QT HTTP ${resp.status}`);
  const buf = await resp.arrayBuffer();
  let text = '';
  try {
    text = new TextDecoder('gbk').decode(buf);
  } catch {
    text = new TextDecoder('utf-8').decode(buf);
  }
  const snaps = parseTencentSnapshots(text);
  return snaps[code] || null;
}

/**
 * 抓取单只股票全维度 F10 原始数据 + 实时估值快照
 */
export async function fetchStockF10(code, { forceRefresh = false } = {}) {
  const cleanCode = String(code || '').replace(/\D/g, '').padStart(6, '0');
  if (!forceRefresh) {
    const mem = F10_MEM_CACHE.get(cleanCode);
    if (mem && Date.now() < mem.expiresAt) return mem.value;
    const disk = readDiskF10(cleanCode);
    if (disk && disk.fetchedAt && Date.now() - Date.parse(disk.fetchedAt) < F10_TTL_MS && disk.valuation?.price > 0) {
      F10_MEM_CACHE.set(cleanCode, { value: disk, expiresAt: Date.now() + F10_TTL_MS });
      return disk;
    }
  }

  const f10Code = toEastmoneyF10Code(cleanCode);
  const endpoints = [
    `CompanySurvey/PageAjax?code=${f10Code}`,
    `NewFinanceAnalysis/ZYZBAjaxNew?type=0&code=${f10Code}`,
    `ShareholderResearch/PageAjax?code=${f10Code}`,
    `BusinessAnalysis/PageAjax?code=${f10Code}`,
    `BonusFinancing/PageAjax?code=${f10Code}`,
    `OperationsRequired/PageAjax?code=${f10Code}`,
  ];

  const [settled, snap] = await Promise.all([
    Promise.allSettled(endpoints.map((ep) => fetchEmF10Json(ep))),
    fetchSingleTencentValuation(cleanCode).catch(() => null),
  ]);

  const valOrNull = (idx) => (settled[idx].status === 'fulfilled' ? settled[idx].value : null);
  const companySurvey = valOrNull(0);
  const financeAnalysis = valOrNull(1);
  const shareholderResearch = valOrNull(2);
  const businessAnalysis = valOrNull(3);
  const bonusFinancing = valOrNull(4);
  const operationsRequired = valOrNull(5);

  const hasCore = Boolean(companySurvey?.jbzl?.length || financeAnalysis?.data?.length || shareholderResearch?.gdrs?.length);
  if (!hasCore) {
    const disk = readDiskF10(cleanCode);
    if (disk) return { ...disk, source: `${disk.source || 'eastmoney_f10'} (离线缓存)` };
    throw new Error(`未获取到 ${cleanCode} 的 F10 基本面数据`);
  }

  const opHq = operationsRequired?.zxzbhq || {};
  const valuation = {
    price: snap?.price ?? null,
    changePct: snap?.changePct ?? null,
    turnoverPct: snap?.turnoverPct ?? numOrNull(opHq.f168),
    // f164 为滚动市盈率 PE(TTM)，f162 为动态市盈率
    peTtm: snap?.peTtm ?? numOrNull(opHq.f164) ?? numOrNull(opHq.f162),
    pb: snap?.pb ?? numOrNull(opHq.f167),
    totalMvYi: snap?.totalMvYi ?? (numOrNull(opHq.f116) !== null ? round2(Number(opHq.f116) / 1e8) : null),
    circMvYi: snap?.circMvYi ?? (numOrNull(opHq.f117) !== null ? round2(Number(opHq.f117) / 1e8) : null),
  };

  const payload = {
    code: cleanCode,
    f10Code,
    source: 'eastmoney_f10',
    fetchedAt: new Date().toISOString(),
    valuation,
    companySurvey,
    financeAnalysis,
    shareholderResearch,
    businessAnalysis,
    bonusFinancing,
    operationsRequired,
  };

  F10_MEM_CACHE.set(cleanCode, { value: payload, expiresAt: Date.now() + F10_TTL_MS });
  writeDiskF10(cleanCode, payload);
  return payload;
}

/**
 * 基于真实 F10 财务、估值、股东与资金数据，从金融投研视角产出量化评分与影响研判
 */
export function analyzeF10Impact(rawF10) {
  const jbzl = rawF10?.companySurvey?.jbzl?.[0] || {};
  const fxxg = rawF10?.companySurvey?.fxxg?.[0] || {};
  const finList = Array.isArray(rawF10?.financeAnalysis?.data) ? rawF10.financeAnalysis.data : [];
  const sr = rawF10?.shareholderResearch || {};
  const ba = rawF10?.businessAnalysis || {};
  const bf = rawF10?.bonusFinancing || {};
  const op = rawF10?.operationsRequired || {};
  const val = rawF10?.valuation || {};

  const latestFin = finList[0] || {};
  const prevFin = finList[1] || {};
  const orgType = latestFin.ORG_TYPE || '通用';
  const isBank = orgType === '银行';
  const isFinancial = orgType === '银行' || orgType === '证券' || orgType === '保险';

  const name = jbzl.SECURITY_NAME_ABBR || latestFin.SECURITY_NAME_ABBR || op?.zxzb?.[0]?.SECURITY_NAME_ABBR || rawF10.code;
  const controller = sr?.sjkzr?.[0]?.HOLDER_NAME || '暂无披露';
  const isCentralSoe = /国资|国务院|财政部|央企|中央汇金|国新|诚通|中投|全国社保|国家电网|招商局|保利|华润|五矿集团/.test(
    `${controller} ${jbzl.ORG_NAME || ''}`
  );

  // ==================== 1. 整理多期财务核心指标 ====================
  const financialSeries = finList
    .slice(0, 8)
    .map((r) => ({
      reportDate: r.REPORT_DATE_NAME || (r.REPORT_DATE || '').slice(0, 10),
      noticeDate: (r.NOTICE_DATE || '').slice(0, 10),
      rev: numOrNull(r.TOTALOPERATEREVE),
      revYoy: numOrNull(r.TOTALOPERATEREVETZ),
      netProfit: numOrNull(r.PARENTNETPROFIT),
      netProfitYoy: numOrNull(r.PARENTNETPROFITTZ),
      deductProfit: numOrNull(r.KCFJCXSYJLR),
      deductProfitYoy: numOrNull(r.KCFJCXSYJLRTZ),
      qoqRev: numOrNull(r.DJD_TOI_QOQ),
      qoqDeductProfit: numOrNull(r.DJD_DEDUCTDPNP_QOQ),
      roe: numOrNull(r.ROEJQ),
      roic: numOrNull(r.ROIC),
      grossMargin: numOrNull(r.XSMLL),
      grossMarginDelta: numOrNull(r.XSMLL_TB),
      netMargin: numOrNull(r.XSJLL),
      eps: numOrNull(r.EPSJB),
      bps: numOrNull(r.BPS),
      ocfPerShare: numOrNull(r.MGJYXJJE),
      debtRatio: numOrNull(r.ZCFZL),
      currentRatio: numOrNull(r.LD),
      quickRatio: numOrNull(r.SD),
      cashToRevRatio: numOrNull(r.XJLLB),
      invDays: numOrNull(r.CHZZTS),
      arDays: numOrNull(r.YSZKZZTS),
      nonPerLoan: numOrNull(r.NONPERLOAN),
      provisionCov: numOrNull(r.BLDKBBL),
      capAdequacy: numOrNull(r.NEWCAPITALADER),
    }));

  const lf = financialSeries[0] || {};
  const revYoy = lf.revYoy;
  const npYoy = lf.netProfitYoy;
  const dedYoy = lf.deductProfitYoy;
  const roe = lf.roe;
  const gm = lf.grossMargin;
  const nm = lf.netMargin;
  const debtRatio = lf.debtRatio;
  const ld = lf.currentRatio;
  const sd = lf.quickRatio;
  const ocfPs = lf.ocfPerShare;

  // ==================== 2. 维度一：盈利质量与成长动量 (0~30分) ====================
  let profitScore = 0;
  const profitDrivers = [];

  if (roe !== null) {
    if (roe >= 15) {
      profitScore += 12;
      profitDrivers.push(`ROE 高达 ${round2(roe)}%，股东资本回报率处于 A 股第一梯队。`);
    } else if (roe >= 8) {
      profitScore += 8;
      profitDrivers.push(`ROE 为 ${round2(roe)}%，保持稳健资本回报。`);
    } else if (roe > 0) {
      profitScore += 4;
      profitDrivers.push(`ROE 仅 ${round2(roe)}%，资本利用效率偏弱，限制戴维斯双击空间。`);
    } else {
      profitDrivers.push(`ROE 为负（${round2(roe)}%），主业处于亏损或盈亏平衡边缘。`);
    }
  }

  const coreProfit = lf.deductProfit;
  if (coreProfit !== null && coreProfit > 0) {
    if (dedYoy !== null && dedYoy >= 20) {
      profitScore += 10;
      profitDrivers.push(`扣非净利润同比增长 +${round2(dedYoy)}%，主业增长动量强劲。`);
    } else if (dedYoy !== null && dedYoy >= 0) {
      profitScore += 7;
      profitDrivers.push(`扣非净利润保持正增长（+${round2(dedYoy)}%），主业经营平稳。`);
    } else if (dedYoy !== null) {
      profitScore += 3;
      profitDrivers.push(`扣非净利润同比下滑 ${round2(dedYoy)}%，需跟踪主业需求复苏进度。`);
    }
  } else if (coreProfit !== null) {
    profitDrivers.push(`扣非净利润亏损（${fmtYuanAmount(coreProfit)}），主营业务盈利承压。`);
  }

  if (revYoy !== null) {
    if (revYoy >= 10) profitScore += 4;
    else if (revYoy >= 0) profitScore += 2;
  }

  if (isBank) {
    if (lf.nonPerLoan !== null && lf.nonPerLoan <= 1.3 && (lf.provisionCov || 0) >= 200) {
      profitScore += 4;
      profitDrivers.push(`银行资产质量稳健：不良率 ${round2(lf.nonPerLoan)}%、拨备覆盖率 ${round2(lf.provisionCov)}%。`);
    }
  } else if (gm !== null) {
    if (gm >= 30) {
      profitScore += 4;
      profitDrivers.push(`销售毛利率 ${round2(gm)}%，具备较强的产品议价与抗成本波动能力。`);
    } else if (gm >= 15) {
      profitScore += 2;
    } else {
      profitDrivers.push(`毛利率仅 ${round2(gm)}%，属于薄利周转型业务，上游原料/价格微幅波动就会剧烈放大利润弹性或亏损。`);
    }
  }

  const nonGaapGap = lf.netProfit !== null && coreProfit !== null && lf.netProfit > 0 && coreProfit <= 0;
  if (nonGaapGap) {
    profitDrivers.push(`⚠️ 业绩结构预警：账面归母净利润盈利（${fmtYuanAmount(lf.netProfit)}），但扣非净利润实为亏损（${fmtYuanAmount(coreProfit)}），利润主要依赖政府补助/处置收益等非经常性项目，市场通常对这类“非主业盈利”给予估值折价。`);
  }
  profitScore = clamp(Math.round(profitScore), 0, 30);

  // ==================== 3. 维度二：现金流与资产负债安全边际 (0~20分) ====================
  let safetyScore = 0;
  const safetyDrivers = [];

  if (ocfPs !== null) {
    if (ocfPs > 0 && lf.eps !== null && ocfPs >= lf.eps * 0.8) {
      safetyScore += 10;
      safetyDrivers.push(`每股经营现金流 ${round2(ocfPs)} 元（高于/覆盖每股收益 ${round2(lf.eps)} 元），盈利含金量高、回款扎实。`);
    } else if (ocfPs > 0) {
      safetyScore += 6;
      safetyDrivers.push(`每股经营现金流为正（${round2(ocfPs)} 元），保持经营造血能力。`);
    } else {
      safetyScore += 1;
      safetyDrivers.push(`⚠️ 每股经营现金流为负（${round2(ocfPs)} 元），经营性现金流出压力明显，若持续为负将制约分红并增加举债成本。`);
    }
  }

  if (isFinancial) {
    if (isBank && lf.capAdequacy !== null && lf.capAdequacy >= 11.5) {
      safetyScore += 10;
      safetyDrivers.push(`银行资本充足率 ${round2(lf.capAdequacy)}%（高于监管红线），负债率 ${round2(debtRatio)}% 属银行吸收存款业务常态，不可按制造业标准误判。`);
    } else {
      safetyScore += 7;
    }
  } else {
    if (debtRatio !== null) {
      if (debtRatio <= 45) {
        safetyScore += 6;
        safetyDrivers.push(`资产负债率仅 ${round2(debtRatio)}%，财务杠杆低、抗行业寒冬与利率波动能力强。`);
      } else if (debtRatio <= 65) {
        safetyScore += 4;
        safetyDrivers.push(`资产负债率 ${round2(debtRatio)}%，处于中等可控区间。`);
      } else {
        safetyScore += 1;
        safetyDrivers.push(`⚠️ 资产负债率高达 ${round2(debtRatio)}%（偏高），需警惕有息负债利息吞噬净利润与再融资压力。`);
      }
    }
    if (ld !== null && sd !== null) {
      if (ld >= 1.5 && sd >= 1.0) {
        safetyScore += 4;
        safetyDrivers.push(`流动比率 ${round2(ld)} / 速动比率 ${round2(sd)}，短期偿债流动性充裕。`);
      } else if (ld >= 1.1) {
        safetyScore += 2;
      } else {
        safetyDrivers.push(`⚠️ 流动比率仅 ${round2(ld)}，短期资金周转偏紧。`);
      }
    }
    if (lf.arDays !== null && lf.arDays >= 120) {
      safetyDrivers.push(`应收账款周转天数达 ${Math.round(lf.arDays)} 天，下游回款周期偏慢，景气下行期存在坏账计提隐患。`);
    }
  }
  safetyScore = clamp(Math.round(safetyScore), 0, 20);

  // ==================== 4. 维度三：估值体系、分红回报与股本弹性 (0~20分) ====================
  let valuationScore = 0;
  const valDrivers = [];
  const pe = val.peTtm;
  const pb = val.pb;
  const mvYi = val.circMvYi || val.totalMvYi;

  // 历史分红提取（合并近 12 个月含中期+年度分红，精准核算 TTM 股息率）
  const dividends = Array.isArray(bf.fhyx) ? bf.fhyx.slice(0, 6) : [];
  const annualDivStats = Array.isArray(bf.lnfhrz) ? bf.lnfhrz : [];
  const paidDivs = dividends.filter((d) => d.IMPL_PLAN_PROFILE && !/不分配|未/.test(d.IMPL_PLAN_PROFILE));
  const latestPaidDiv = paidDivs[0] || null;
  const recent3YrDivCount = Math.max(
    annualDivStats.filter((y) => Number(y.TOTAL_DIVIDEND || 0) > 0 && Number(y.STATISTICS_YEAR || 0) >= new Date().getFullYear() - 3).length,
    paidDivs.length >= 2 ? 2 : paidDivs.length
  );

  let impliedYieldPct = null;
  if (val.price > 0 && paidDivs.length > 0) {
    const cutoffMs = Date.now() - 370 * 86400000;
    let ttmDivPerShare = 0;
    for (const d of paidDivs) {
      const dtMs = Date.parse(d.EX_DIVIDEND_DATE || d.NOTICE_DATE || '');
      const m = String(d.IMPL_PLAN_PROFILE).match(/10派([\d.]+)元/);
      if (m && (!Number.isFinite(dtMs) || dtMs >= cutoffMs)) {
        ttmDivPerShare += parseFloat(m[1]) / 10;
      }
    }
    if (ttmDivPerShare === 0 && latestPaidDiv) {
      const m = String(latestPaidDiv.IMPL_PLAN_PROFILE).match(/10派([\d.]+)元/);
      if (m) ttmDivPerShare = parseFloat(m[1]) / 10;
    }
    if (ttmDivPerShare > 0) impliedYieldPct = round2((ttmDivPerShare / val.price) * 100);
  }

  let pricingRegime = '均衡估值定价';
  if (pe === null || pe <= 0 || pe >= 80) {
    pricingRegime = isCentralSoe ? 'PB 净资产 + 央企改革/周期反转定价' : '亏损/高估值题材情绪驱动定价';
    valDrivers.push(
      `当前市盈率 PE(TTM) 为 ${pe === null ? '--' : round2(pe)}（亏损或微利阶段 PE 分母失真），机构实盘将放弃 PE，改用市净率 PB=${pb !== null ? round2(pb) : '--'} 倍与每股净资产 ${lf.bps !== null ? round2(lf.bps) : '--'} 元作为底部估值锚。`
    );
    if (pb !== null && pb <= 1.2) valuationScore += 8;
    else if (pb !== null && pb <= 2.2) valuationScore += 5;
    else valuationScore += 2;
  } else if (pe <= 15) {
    pricingRegime = (impliedYieldPct || 0) >= 3.0 ? '低估值高股息防御定价' : '低估值价值修复定价';
    valuationScore += 12;
    valDrivers.push(`动态 PE(TTM) 仅 ${round2(pe)} 倍、PB ${pb !== null ? round2(pb) : '--'} 倍，处于绝对低估值区间，向下估值压缩空间有限。`);
  } else if (pe <= 35) {
    pricingRegime = '业绩成长匹配(GARP)定价';
    valuationScore += 9;
    valDrivers.push(`PE(TTM) 为 ${round2(pe)} 倍，估值适中，后续股价空间高度取决于扣非净利增速能否兑现。`);
  } else {
    pricingRegime = '高估值成长预期/题材溢价定价';
    valuationScore += 4;
    valDrivers.push(`⚠️ PE(TTM) 处于 ${round2(pe)} 倍偏高区间，已透支较多未来预期，一旦季度业绩不及预期极易触发“杀估值”急跌。`);
  }

  if (impliedYieldPct !== null && impliedYieldPct >= 3.5 && recent3YrDivCount >= 2) {
    valuationScore += 8;
    valDrivers.push(`最近一次分红方案「${latestPaidDiv.IMPL_PLAN_PROFILE}」，对应股息率约 ${impliedYieldPct}%（近3年分红${recent3YrDivCount}次），高股息吸引险资与长期价值资金，具备显著跌不深抗跌属性。`);
  } else if (recent3YrDivCount >= 1 && latestPaidDiv) {
    valuationScore += 4;
    valDrivers.push(`最近分红「${latestPaidDiv.IMPL_PLAN_PROFILE}」${impliedYieldPct !== null ? `（股息率约 ${impliedYieldPct}%）` : ''}，现金回馈一般，配置型买盘托底偏弱。`);
  } else {
    valuationScore += 1;
    valDrivers.push(`近年分红较少或暂无分配，缺乏红利长线配置资金托底，股价更偏波段博弈属性。`);
  }

  if (mvYi !== null) {
    if (mvYi >= 50 && mvYi <= 300) {
      valDrivers.push(`流通市值 ${round2(mvYi)} 亿元，属于流动性充沛且仍有弹性空间的中盘体量，既不易被极端操纵，又适合盘中波段或做 T。`);
    } else if (mvYi < 50) {
      valDrivers.push(`流通市值仅 ${round2(mvYi)} 亿元（小盘股），游资弹性大但急涨急跌剧烈，盘中冲高回落频率高。`);
    } else {
      valDrivers.push(`流通市值达 ${round2(mvYi)} 亿元（大盘权重），筹码沉重、大资金进出稳定但单日日内振幅通常偏窄。`);
    }
  }
  valuationScore = clamp(Math.round(valuationScore), 0, 20);

  // ==================== 5. 维度四：筹码结构、股东变动与融资资金博弈 (0~20分) ====================
  let chipScore = 0;
  const chipDrivers = [];
  const gdrsList = Array.isArray(sr.gdrs) ? sr.gdrs.slice(0, 6) : [];
  const latestGdrs = gdrsList[0] || {};
  const sdltgdList = Array.isArray(sr.sdltgd) ? sr.sdltgd : [];
  const latestGdDate = sr?.sdltgd_date?.[0]?.END_DATE || sdltgdList[0]?.END_DATE || '';
  const top10Float = sdltgdList.filter((x) => !latestGdDate || x.END_DATE === latestGdDate).slice(0, 10);
  const instSummary = Array.isArray(sr.jgcc) ? sr.jgcc.filter((x) => !latestGdDate || x.REPORT_DATE === latestGdDate) : [];
  const totalInstRow = instSummary.find((x) => x.ORG_TYPE === '00') || instSummary[0];
  const xsjjList = Array.isArray(sr.xsjj) ? sr.xsjj : [];
  const rzrqList = Array.isArray(op.rzrq) ? op.rzrq.slice(0, 5) : [];

  // 股东户数变化分析
  const holderNumRatio = numOrNull(latestGdrs.TOTAL_NUM_RATIO);
  if (holderNumRatio !== null) {
    if (holderNumRatio <= -5) {
      chipScore += 10;
      chipDrivers.push(
        `筹码呈集中趋势：最新股东户数 ${Number(latestGdrs.HOLDER_TOTAL_NUM || 0).toLocaleString()} 户（较上期 ${round2(holderNumRatio)}%），户均持股增至 ${Math.round(latestGdrs.AVG_FREE_SHARES || 0).toLocaleString()} 股，说明散户在震荡中离场、大资金在吸筹锁仓，利好中期弹性。`
      );
    } else if (holderNumRatio <= 3) {
      chipScore += 6;
      chipDrivers.push(`股东户数变化温和（${holderNumRatio >= 0 ? '+' : ''}${round2(holderNumRatio)}%），筹码结构基本稳定。`);
    } else {
      chipScore += 2;
      chipDrivers.push(
        `⚠️ 筹码发散提示：股东户数较上期增加 +${round2(holderNumRatio)}%（至 ${Number(latestGdrs.HOLDER_TOTAL_NUM || 0).toLocaleString()} 户），通常意味着上涨或反弹过程中主力向散户派发筹码，短期上方解套抛压偏重。`
      );
    }
  } else {
    chipScore += 5;
  }

  // 十大流通股东与机构阵容识别
  const newEntries = top10Float.filter((h) => String(h.HOLD_NUM_CHANGE || '').includes('新进'));
  const increases = top10Float.filter((h) => {
    const chg = String(h.HOLD_NUM_CHANGE || '');
    return chg.startsWith('+') || Number(chg) > 0;
  });
  const reductions = top10Float.filter((h) => String(h.HOLD_NUM_CHANGE || '').startsWith('-'));
  const northbound = top10Float.find((h) => String(h.HOLDER_NAME || '').includes('香港中央结算'));
  const stateTeam = top10Float.find((h) => /国新|汇金|证金|社保|养老|央企/.test(String(h.HOLDER_NAME || '')));

  if (newEntries.length > 0 || increases.length > 0) {
    chipScore += 5;
    const names = [...newEntries, ...increases].slice(0, 3).map((x) => `${x.HOLDER_NAME}(${x.HOLD_NUM_CHANGE})`).join('、');
    chipDrivers.push(`前十大流通股东出现主动建仓/加仓（${names}），主力阵营有增量资金背书。`);
  } else if (reductions.length >= 3) {
    chipScore += 1;
    chipDrivers.push(`前十大流通股东中有 ${reductions.length} 家出现减持，机构/大资金兑现意愿偏强，反弹易遇老股东逢高减仓压制。`);
  } else {
    chipScore += 3;
  }

  if (northbound) {
    const nbChg = String(northbound.HOLD_NUM_CHANGE || '不变');
    chipDrivers.push(`北向资金（香港中央结算）位列第 ${northbound.HOLDER_RANK} 大流通股东（持股 ${round2(northbound.FREE_HOLDNUM_RATIO)}%，变动 ${nbChg}），外资流向对短线情绪有风向标意义。`);
  }
  if (stateTeam) {
    chipDrivers.push(`国家队/战略资本（${stateTeam.HOLDER_NAME}，${stateTeam.HOLD_NUM_CHANGE}）在列，下档存在中长线价值护盘或资产整合预期。`);
  }
  if (totalInstRow) {
    chipDrivers.push(`机构合计持股占流通股 ${round2(totalInstRow.TOTAL_SHARES_RATIO)}%（共 ${totalInstRow.TOTAL_ORG_NUM} 家机构）。`);
  }

  // 限售股解禁风险审计
  const upcomingUnlocks = xsjjList.filter((u) => {
    const t = Date.parse(u.FREE_DATE || u.LIFT_DATE || '');
    return Number.isFinite(t) && t >= Date.now() - 86400000 && t <= Date.now() + 180 * 86400000;
  });
  if (upcomingUnlocks.length > 0) {
    chipScore = Math.max(0, chipScore - 4);
    const u0 = upcomingUnlocks[0];
    chipDrivers.push(`🚨 供给冲击预警：未来半年内存在限售股解禁计划（最近一笔 ${(u0.FREE_DATE || u0.LIFT_DATE || '').slice(0, 10)}），解禁前 30 天内极易对股价形成预期压制。`);
  } else {
    chipScore += 3;
  }

  // 融资余额近 5 日流向分析
  if (rzrqList.length >= 2) {
    const latestRz = rzrqList[0];
    const netBuy = (numOrNull(latestRz.FIN_BUY_AMT) || 0) - (numOrNull(latestRz.FIN_REPAY_AMT) || 0);
    const prevRz = rzrqList[Math.min(4, rzrqList.length - 1)];
    const bal5dChange = (numOrNull(latestRz.FIN_BALANCE) || 0) - (numOrNull(prevRz.FIN_BALANCE) || 0);
    if (netBuy > 0 && bal5dChange > 0) {
      chipScore += 2;
      chipDrivers.push(`融资杠杆情绪活跃：最新融资余额 ${fmtYuanAmount(latestRz.FIN_BALANCE)}，近5日净流入 ${fmtYuanAmount(bal5dChange)}，短线资金做多意愿上升（但急跌时需防融资盘平仓踩踏）。`);
    } else if (bal5dChange < 0) {
      chipDrivers.push(`融资余额近5日净流出 ${fmtYuanAmount(Math.abs(bal5dChange))}（最新余额 ${fmtYuanAmount(latestRz.FIN_BALANCE)}），短线杠杆资金正在退潮观望。`);
    }
  }
  chipScore = clamp(Math.round(chipScore), 0, 20);

  // ==================== 6. 维度五：催化题材与交易策略适配度 (0~10分) ====================
  const themes = (op.hxtc || []).slice(0, 6).map((t) => ({
    keyword: t.KEYWORD || '',
    content: t.MAINPOINT_CONTENT || '',
  }));
  const businessMix = (ba.zygcfx || []).slice(0, 10);
  const latestMixDate = businessMix[0]?.REPORT_DATE;
  const topSegments = businessMix
    .filter((b) => !latestMixDate || b.REPORT_DATE === latestMixDate)
    .filter((b) => String(b.MAINOP_TYPE) === '1' || String(b.MAINOP_TYPE) === '2')
    .slice(0, 5)
    .map((b) => ({
      name: b.ITEM_NAME,
      ratioPct: numOrNull(b.MBI_RATIO) !== null ? round2(b.MBI_RATIO * 100) : null,
      grossMarginPct: numOrNull(b.GROSS_RATES) !== null ? round2(b.GROSS_RATES * 100) : null,
      income: numOrNull(b.MAIN_BUSINESS_INCOME),
    }));
  const mgmtReview = ba.jyps?.[0]?.BUSINESS_REVIEW || '';

  let stratScore = 5;
  if (isCentralSoe) stratScore += 2;
  if (themes.length >= 3) stratScore += 2;
  if (val.turnoverPct !== null && val.turnoverPct >= 1.5 && val.turnoverPct <= 8.0) stratScore += 1;
  stratScore = clamp(stratScore, 0, 10);

  const totalScore = clamp(profitScore + safetyScore + valuationScore + chipScore + stratScore, 0, 100);

  let grade = 'C';
  let gradeLabel = 'C 级 · 周期/事件博弈型';
  let gradeTone = 'warn';
  if (totalScore >= 75) {
    grade = 'A';
    gradeLabel = 'A 级 · 基本面优质稳健';
    gradeTone = 'ok';
  } else if (totalScore >= 58) {
    grade = 'B';
    gradeLabel = 'B 级 · 基本面均衡可跟踪';
    gradeTone = 'info';
  } else if (totalScore < 40) {
    grade = 'D';
    gradeLabel = 'D 级 · 基本面承压高警示';
    gradeTone = 'danger';
  }

  // ==================== 7. 金融专业视角四大传导影响总结 ====================
  const impactAssessments = [
    {
      title: '1️⃣ 定价逻辑与上涨空间传导',
      tone: profitScore >= 18 ? 'ok' : profitScore >= 10 ? 'warn' : 'danger',
      summary:
        nonGaapGap || (coreProfit !== null && coreProfit <= 0)
          ? `公司当前扣非主业未形成稳定盈利（扣非 ${fmtYuanAmount(coreProfit)}），传统 PE 估值已失效（${pe !== null ? `PE=${round2(pe)}` : 'PE缺失'}）。在市场定价机制上，该股短期不会按“成长股业绩戴维斯双击”上涨，而是围绕 PB=${pb !== null ? round2(pb) : '--'} 倍净资产安全垫与「${isCentralSoe ? '央企改革/并购整合' : '行业周期拐点/题材催化'}」做波段重估；一旦财报季来临且无明确扭亏预期，上冲后易出现资金避险回吐。`
          : `扣非净利润（${fmtYuanAmount(coreProfit)}，同比 ${dedYoy !== null ? `${dedYoy >= 0 ? '+' : ''}${round2(dedYoy)}%` : '--'}）与 ROE（${roe !== null ? `${round2(roe)}%` : '--'}）构成了核心定价锚。当前属于「${pricingRegime}」，只要后续季报维持该盈利质量，股价具备中期价值中枢上移支撑。`,
    },
    {
      title: '2️⃣ 筹码博弈与资金承接影响',
      tone: chipScore >= 13 ? 'ok' : chipScore >= 8 ? 'info' : 'warn',
      summary:
        `${holderNumRatio !== null && holderNumRatio < 0 ? '股东户数下降显示筹码正在向大资金归拢，市场浮筹减少；' : holderNumRatio !== null && holderNumRatio > 5 ? '股东户数上升说明散户承接了部分高位筹码，反弹途中遇密集成交区抛压会较明显；' : ''}${northbound || stateTeam ? `前十大流通股东包含${[stateTeam?.HOLDER_NAME, northbound?.HOLDER_NAME].filter(Boolean).join('、')}，底部机构持仓较稳定；` : ''}${upcomingUnlocks.length > 0 ? '⚠️ 但需高度防范即将到来的限售解禁减持预期。' : '近期无限售解禁供给冲击，走势主要受场内资金博弈主导。'}`,
    },
    {
      title: '3️⃣ 财务爆雷与回撤风控评估',
      tone: safetyScore >= 14 ? 'ok' : safetyScore >= 9 ? 'warn' : 'danger',
      summary: safetyDrivers.join(' ') || '资产负债与现金流结构处于常规水平，注意关注季报披露前后的波动。',
    },
    {
      title: '4️⃣ 对你实盘策略的直接映射（做 T vs 持仓）',
      tone: grade === 'A' ? 'ok' : grade === 'D' ? 'danger' : 'info',
      summary:
        grade === 'A' && profitScore >= 18
          ? `【中线拿得住 + 可顺势高抛低吸】基本面与现金流过关，回撤时有真实业绩与股息买盘托底，适合底仓持有，分时仅在显著高估偏离均价时做减仓/正 T，不宜在主升阶段轻易卖丢全部底仓。`
          : `【严禁只看低价盲目死扛加仓 · 更适合波段/高抛低吸】由于${nonGaapGap || (coreProfit !== null && coreProfit <= 0) ? '主业盈利薄弱或扣非亏损' : '业绩波动偏大/分红托底偏弱'}，缺少长线险资锁仓买盘。若作为自选股或底仓参与，务必尊重当日分时红绿做 T 区间与止损线，冲高偏离均价优先高抛兑现，绝不在基本面拐点未确认前用补仓摊平亏损。`,
    },
  ];

  // 大事提醒 & 公告梳理
  const upcomingEvents = [];
  if (Array.isArray(op.dstx?.data)) {
    for (const grp of op.dstx.data) {
      if (!Array.isArray(grp) || !grp.length) continue;
      for (const ev of grp.slice(0, 2)) {
        upcomingEvents.push({
          type: ev.SPECIFIC_EVENTTYPE || ev.EVENT_TYPE || '事件提醒',
          date: ev.NOTICE_DATE || '',
          content: ev.LEVEL1_CONTENT || '',
        });
      }
    }
  }
  const announcements = (op.zxgg || [])
    .map((a) => ({
      title: a.title || a.NOTICE_TITLE || a.TITLE || '',
      date: (a.notice_date || a.NOTICE_DATE || '').slice(0, 10),
      type: a.column_name || a.COLUMN_NAME || '公司公告',
    }))
    .filter((a) => a.title)
    .slice(0, 6);

  return {
    code: rawF10.code,
    name,
    source: rawF10.source,
    fetchedAt: rawF10.fetchedAt,
    profile: {
      orgName: jbzl.ORG_NAME || name,
      industryEm: jbzl.EM2016 || '--',
      industryCsrc: jbzl.INDUSTRYCSRC1 || '--',
      market: jbzl.TRADE_MARKET || jbzl.SECURITY_TYPE || '--',
      province: jbzl.PROVINCE || '--',
      controller,
      isCentralSoe,
      orgType,
      chairman: jbzl.CHAIRMAN || '--',
      listingDate: (fxxg.LISTING_DATE || '').slice(0, 10) || '--',
      empNum: jbzl.EMP_NUM || null,
      intro: jbzl.ORG_PROFILE || '',
      mgmtReview,
    },
    valuation: {
      ...val,
      bps: lf.bps ?? null,
      impliedYieldPct,
      latestDivPlan: latestPaidDiv?.IMPL_PLAN_PROFILE || (dividends[0]?.IMPL_PLAN_PROFILE ?? '暂无'),
      recent3YrDivCount,
      pricingRegime,
    },
    scores: {
      total: totalScore,
      grade,
      gradeLabel,
      gradeTone,
      dimensions: [
        { key: 'profit', name: '盈利质量与成长动量', score: profitScore, max: 30, drivers: profitDrivers },
        { key: 'safety', name: '现金流与偿债安全垫', score: safetyScore, max: 20, drivers: safetyDrivers },
        { key: 'valuation', name: '估值体系与分红回报', score: valuationScore, max: 20, drivers: valDrivers },
        { key: 'chip', name: '股东筹码与资金博弈', score: chipScore, max: 20, drivers: chipDrivers },
        { key: 'strategy', name: '催化与交易适配度', score: stratScore, max: 10, drivers: [] },
      ],
    },
    impactAssessments,
    financialSeries,
    shareholders: {
      latestPeriod: latestGdDate ? latestGdDate.slice(0, 10) : (latestGdrs.END_DATE || '').slice(0, 10),
      holderCountTrend: gdrsList.map((g) => ({
        date: (g.END_DATE || '').slice(0, 10),
        holders: g.HOLDER_TOTAL_NUM,
        changePct: numOrNull(g.TOTAL_NUM_RATIO),
        avgShares: g.AVG_FREE_SHARES,
        focus: g.HOLD_FOCUS || '--',
        top10TotalRatio: numOrNull(g.HOLD_RATIO_TOTAL),
      })),
      top10Float: top10Float.map((h) => ({
        rank: h.HOLDER_RANK,
        name: h.HOLDER_NAME,
        type: h.HOLDER_TYPE || h.SHARES_TYPE || '',
        shares: h.HOLD_NUM,
        ratioPct: round2(h.FREE_HOLDNUM_RATIO || 0),
        change: h.HOLD_NUM_CHANGE || '不变',
      })),
      instSummary: instSummary.slice(0, 6).map((x) => ({
        orgType: x.ORG_TYPE,
        orgCount: x.TOTAL_ORG_NUM,
        shares: x.TOTAL_FREE_SHARES,
        floatRatioPct: round2(x.TOTAL_SHARES_RATIO || 0),
      })),
      upcomingUnlocks,
    },
    marginTrend: rzrqList.map((r) => ({
      date: (r.TRADE_DATE || '').slice(0, 10),
      finBalance: r.FIN_BALANCE,
      netBuy: (numOrNull(r.FIN_BUY_AMT) || 0) - (numOrNull(r.FIN_REPAY_AMT) || 0),
      loanBalance: r.LOAN_BALANCE,
    })),
    dividends: dividends.map((d) => ({
      noticeDate: (d.NOTICE_DATE || '').slice(0, 10),
      plan: d.IMPL_PLAN_PROFILE || '--',
      progress: d.ASSIGN_PROGRESS || '--',
      exDate: (d.EX_DIVIDEND_DATE || '').slice(0, 10) || '--',
    })),
    businessMix: topSegments,
    themes,
    upcomingEvents: upcomingEvents.slice(0, 8),
    announcements,
  };
}

/**
 * 构建提交给云端 AI 大模型（DeepSeek / 通义千问 / GLM / OpenAI）的 F10 财报与公告深度解读 Prompt
 * 严格只传入公开上市公司真实财务、股东、两融、解禁与公告数据，绝不包含任何个人持仓/资金隐私。
 */
export function buildF10AiPrompt(analysis) {
  const p = analysis.profile || {};
  const v = analysis.valuation || {};
  const sc = analysis.scores || {};
  const sh = analysis.shareholders || {};

  const fmtYi = (n) => (n === null || n === undefined || !Number.isFinite(Number(n)) ? '--' : `${(Number(n) / 1e8).toFixed(2)}亿`);
  const finRows = (analysis.financialSeries || [])
    .slice(0, 5)
    .map(
      (r) =>
        `- ${r.reportDate}(披露 ${r.noticeDate}): 营收 ${fmtYi(r.rev)}(同比 ${r.revYoy ?? '--'}%), 归母净利 ${fmtYi(r.netProfit)}(同比 ${r.netProfitYoy ?? '--'}%), 扣非净利 ${fmtYi(r.deductProfit)}(同比 ${r.deductYoy ?? '--'}%), ROE ${r.roe ?? '--'}%, 毛利率 ${r.grossMargin ?? '--'}%, 净利率 ${r.netMargin ?? '--'}%, 负债率 ${r.debtRatio ?? '--'}%, 每股经营现金流 ${r.ocfPerShare ?? '--'}元`
    )
    .join('\n');

  const top10Rows = (sh.top10 || [])
    .slice(0, 8)
    .map((x) => `- #${x.rank} ${x.name} (${x.type || '--'}): 占流通 ${x.ratioPct}% · 变动 ${x.changeText || x.changeShares || '--'}`)
    .join('\n');

  const holderTrendRows = (sh.holderTrend || [])
    .slice(0, 4)
    .map((x) => `- ${x.date}: 股东户数 ${x.holders} 户 (较上期 ${x.changePct ?? '--'}%) · 户均持股 ${x.avgShares ?? '--'}`)
    .join('\n');

  const marginRows = (analysis.marginTrend || [])
    .slice(0, 5)
    .map((x) => `- ${x.date}: 融资余额 ${fmtYi(x.finBalance)} · 当日融资净买 ${((x.netBuy || 0) / 1e4).toFixed(1)}万`)
    .join('\n');

  const unlockRows = (sh.upcomingUnlocks || [])
    .slice(0, 5)
    .map((u) => `- 解禁日 ${u.date}: 数量 ${(Number(u.shares || 0) / 1e4).toFixed(1)}万股 · 类型 ${u.type || '--'}`)
    .join('\n');

  const annRows = (analysis.announcements || [])
    .slice(0, 12)
    .map((a, i) => `${i + 1}. [${a.date || '--'}] ${a.title}`)
    .join('\n');

  const bizRows = (analysis.businessMix || [])
    .slice(0, 5)
    .map((b) => `- ${b.name}: 营收占比 ${b.revRatioPct}% · 毛利率 ${b.marginPct ?? '--'}%`)
    .join('\n');

  const systemPrompt = [
    '你是一位拥有 15 年经验的 A 股资深买方/卖方金融分析师，擅长结合财报质量、公司公告、估值定价、筹码结构与两融资金做实战研判。',
    '请严格基于用户提供的真实上市公司 F10 数据输出深度分析，严禁编造不存在的数据或公告。',
    '请用清晰、克制、直击要害的中文 Markdown 分 5 个章节输出：',
    '## 一、核心一句话定性与定价逻辑',
    '## 二、财报深度拆解（盈利质量 · 扣非含金量 · 现金流 · 财务安全）',
    '## 三、最新公司公告逐条影响解读（标明【实质利好 / 实质利空 / 中性例行】及对股价催化）',
    '## 四、股东筹码、两融资金与解禁供给博弈',
    '## 五、交易实战启示（适合做 T 还是波段、核心看多/看空证伪条件）',
  ].join('\n');

  const userPrompt = [
    `【标的】${analysis.name} (${analysis.code}) ｜ 行业：${p.industryEm || '--'} ｜ 实控人：${p.controller || '--'}${p.isCentralSoe ? ' (国资/央企)' : ''}`,
    `【实时估值】现价 ${v.price ?? '--'} (${v.changePct ?? '--'}%) ｜ PE(TTM) ${v.peTtm ?? '--'} ｜ PB ${v.pb ?? '--'} ｜ BPS ${v.bps ?? '--'}元 ｜ 总市值 ${v.totalMvYi ?? '--'}亿 / 流通 ${v.circMvYi ?? '--'}亿 ｜ 近12月股息率 ${v.impliedYieldPct ?? '--'}% ｜ 定价机制：${v.pricingRegime || '--'}`,
    `【本地量化初评】${sc.total ?? '--'}/100 (${sc.gradeLabel || '--'})`,
    '',
    '【近 5 期核心财报】',
    finRows || '暂无',
    '',
    '【主营业务构成】',
    bizRows || '暂无',
    '',
    '【最新公司公告（重点逐条分析实质影响）】',
    annRows || '近期暂无披露公告',
    '',
    '【十大流通股东与筹码变化】',
    top10Rows || '暂无',
    holderTrendRows ? `股东户数走势：\n${holderTrendRows}` : '',
    '',
    '【近 5 日两融资金与解禁计划】',
    marginRows || '非两融标的或暂无数据',
    unlockRows ? `未来限售股解禁：\n${unlockRows}` : '近期无限售股解禁压力',
    '',
    p.mgmtReview ? `【管理层经营评述摘录】\n${String(p.mgmtReview).slice(0, 800)}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  return { systemPrompt, userPrompt };
}
