/**
 * 个人 AI 交易助手 — 本地 HTTP API 与可视化工作台服务器
 * 默认监听 127.0.0.1:3888，仅本机访问，不连接任何实盘下单通道
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { calculateRoundTripT, round2, validateFeeConfig } from './core/fees.js';
import { analyzeStockSnapshot } from './core/indicators.js';
import { compareMultiDayTStrategies, compareSwingBandStrategies, compareTStrategies } from './core/t_strategy.js';
import { computeDisciplineAttribution, evaluateOrderDiscipline } from './core/discipline.js';
import { routeAnalysisEvent } from './core/router.js';
import { generateIntradayBars, parseEastmoneyCsv, SCENARIOS } from './core/simulator.js';
import {
  CACHE_DIR,
  fetchHistoricalKlines,
  fetchIndexIntradayTrends,
  fetchIntradayTrends,
  fetchLiveSnapshots,
  getAShareMarketSession,
} from './core/market_data.js';
import {
  buildIntradayTPayload,
  buildKlineChartPayload,
  buildMinuteKlinePayload,
  buildMorningTRadar,
  computeBuySellPlan,
} from './core/signals.js';
import { analyzeF10Impact, buildF10AiPrompt, fetchStockF10 } from './core/f10.js';
import {
  analyzeMarketEnvironment,
  buildPreMarketPlan,
  fetchMarketMacroContext,
  generatePreMarketReport,
  getBeijingDateStr,
} from './core/premarket.js';
import { evaluateIntradaySignalScorecard, generateDailyReview, saveReviewReport } from './core/review.js';
import { loadStore, saveStore, STORE_FILE } from './store.js';

const SERVER_DIR = import.meta.url ? path.dirname(fileURLToPath(import.meta.url)) : process.cwd();
const PUBLIC_DIR = path.resolve(SERVER_DIR, '../public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

function getQuoteAgeSeconds(state) {
  if (state.simulation.dataMode !== 'live' && state.simulation.scenarioId === 'stale_data') {
    return 185; // 模拟行情滞后 185 秒（超过 90 秒阈值）
  }
  const updatedMs = Date.parse(state.simulation.lastQuoteUpdatedAt || new Date().toISOString());
  return Math.max(0, Math.round((Date.now() - updatedMs) / 1000));
}

function buildMarketContext(scenarioId, minuteIndex) {
  if (scenarioId === 'weak_downtrend') {
    return { indexName: '上证指数', indexChangePct: -0.68, upCount: 1420, downCount: 3680, turnoverBn: 785 };
  }
  if (scenarioId === 'sell_fly_rally') {
    return { indexName: '上证指数', indexChangePct: 1.12, upCount: 3820, downCount: 1210, turnoverBn: 1120 };
  }
  if (scenarioId === 'surge_and_fade') {
    const pct = minuteIndex < 55 ? 0.45 : -0.12;
    return { indexName: '上证指数', indexChangePct: pct, upCount: 2560, downCount: 2490, turnoverBn: 940 };
  }
  return { indexName: '上证指数', indexChangePct: 0.08, upCount: 2480, downCount: 2520, turnoverBn: 820 };
}

function sanitizeRouterConfig(cfg) {
  return {
    mode: cfg.mode,
    staleThresholdSeconds: cfg.staleThresholdSeconds,
    layer2: {
      providerName: cfg.layer2.providerName,
      baseUrl: cfg.layer2.baseUrl,
      model: cfg.layer2.model,
      estCostPerCallYuan: cfg.layer2.estCostPerCallYuan,
      hasApiKey: Boolean(cfg.layer2.apiKey),
    },
    layer3: {
      providerName: cfg.layer3.providerName,
      baseUrl: cfg.layer3.baseUrl,
      model: cfg.layer3.model,
      estCostPerCallYuan: cfg.layer3.estCostPerCallYuan,
      hasApiKey: Boolean(cfg.layer3.apiKey),
    },
  };
}

export function createRequestHandler({ storePath = STORE_FILE } = {}) {
  let state = loadStore(storePath);
  const premarketMem = new Map();
  const f10AiMem = new Map();
  let scorecardMem = null;

  function readCachedDailyBars(code) {
    try {
      for (const limit of [60, 90]) {
        const f = path.join(CACHE_DIR, `kline_${code}_1d_${limit}.json`);
        if (fs.existsSync(f)) {
          const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
          if (Array.isArray(parsed.bars) && parsed.bars.length > 0) return parsed.bars;
        }
      }
    } catch {}
    return [];
  }

  function buildBuySellPlans(enrichedHoldings, marketContext, liveSnaps = {}) {
    const plans = enrichedHoldings.map((h) => {
      const dailyBars = readCachedDailyBars(h.code);
      const changePct = h.prevClose > 0 ? round2(((h.currentPrice - h.prevClose) / h.prevClose) * 100) : 0;
      const snap = liveSnaps[h.code] || {
        price: h.currentPrice,
        prevClose: h.prevClose,
        open: h.prevClose,
        high: h.currentPrice,
        low: h.currentPrice,
        vwap: h.currentPrice,
        changePct,
        volumeRatio: 1.0,
      };
      return computeBuySellPlan({
        holding: h,
        currentPrice: h.currentPrice,
        changePct,
        snapshot: snap,
        dailyBars,
        marketContext,
        feeConfig: state.feeConfig,
      });
    });
    // 排序：重点监控标的重点置顶，其次按明确买卖点/临近买卖区优先
    const priority = (p) =>
      (p.focusT ? 4 : 0) +
      (p.hitSellZone || p.hitBuyZone ? 2 : p.action === 'SELL_PREPARE' || p.action === 'BUY_PREPARE' ? 1 : 0);
    return plans.sort((a, b) => priority(b) - priority(a));
  }

  function computeDashboardView() {
    const dataMode = state.simulation.dataMode || 'simulated';
    const scenarioId = state.simulation.scenarioId;
    const minuteIndex = Math.max(10, Math.min(239, state.simulation.minuteIndex || 52));
    const marketSession = getAShareMarketSession();
    const liveSnaps = state.simulation.liveSnapshots || {};
    const liveTrends = state.simulation.liveTrends || {};

    let marketContext = buildMarketContext(scenarioId, minuteIndex);
    if (dataMode === 'live' && liveSnaps['000001']) {
      const sh = liveSnaps['000001'];
      marketContext = {
        indexName: `上证指数 ${sh.price}`,
        indexChangePct: sh.changePct,
        upCount: '--',
        downCount: '--',
        turnoverBn: round2((sh.amount || 0) / 1e8),
      };
    }

    const quoteAgeSeconds = getQuoteAgeSeconds(state);
    // 实盘模式下，仅在交易时段内严格触发过期告警；休市/收盘时段不误报过期
    const isStale =
      dataMode === 'live'
        ? marketSession.isTrading && quoteAgeSeconds > (state.routerConfig.staleThresholdSeconds ?? 90)
        : quoteAgeSeconds > (state.routerConfig.staleThresholdSeconds ?? 90);

    let totalMarketValue = 0;
    let totalCostValue = 0;
    const enrichedHoldings = [];
    const analyses = [];

    for (const h of state.holdings) {
      let currentBars = [];
      let currentPrice = h.prevClose;
      let prevClose = h.prevClose;
      let barTime = '15:00';

      if (dataMode === 'live' && liveSnaps[h.code]) {
        const snap = liveSnaps[h.code];
        currentPrice = snap.price;
        prevClose = snap.prevClose || h.prevClose;
        const trends = liveTrends[h.code];
        if (Array.isArray(trends) && trends.length > 0) {
          currentBars = trends;
          barTime = trends[trends.length - 1].time;
        } else {
          barTime = snap.fetchedAt ? new Date(snap.fetchedAt).toTimeString().slice(0, 5) : '实时';
          currentBars = [
            {
              time: barTime,
              open: snap.open || currentPrice,
              high: snap.high || currentPrice,
              low: snap.low || currentPrice,
              close: currentPrice,
              volume: snap.volume || 100,
            },
          ];
        }
      } else {
        const fullBars = generateIntradayBars(h, scenarioId);
        currentBars = fullBars.slice(0, minuteIndex + 1);
        const latestBar = currentBars[currentBars.length - 1];
        currentPrice = latestBar.close;
        barTime = latestBar.time;
      }

      const marketValue = round2(h.shares * currentPrice);
      const costValue = round2(h.shares * h.costPrice);
      const pnl = round2(marketValue - costValue);
      const pnlPct = costValue > 0 ? round2((pnl / costValue) * 100) : 0;
      const breakEvenRisePct = pnl < 0 && currentPrice > 0 ? round2(((h.costPrice - currentPrice) / currentPrice) * 100) : 0;

      totalMarketValue = round2(totalMarketValue + marketValue);
      totalCostValue = round2(totalCostValue + costValue);

      enrichedHoldings.push({
        ...h,
        prevClose,
        currentPrice,
        marketValue,
        costValue,
        pnl,
        pnlPct,
        breakEvenRisePct,
        barTime,
      });

      const sectorChangePct = h.code === '000001' ? marketContext.indexChangePct + 0.35 : marketContext.indexChangePct;
      const snapAnalysis = analyzeStockSnapshot({
        holding: { ...h, prevClose },
        bars: currentBars,
        marketContext,
        sectorChangePct,
      });
      if (snapAnalysis) analyses.push(snapAnalysis);
    }

    const totalAssets = round2(state.account.cash + totalMarketValue);
    const totalHoldingPnl = round2(totalMarketValue - totalCostValue);
    const netAccountPnl = round2(totalHoldingPnl + (state.account.realizedProfitBefore || 0));
    const totalLossOnly = enrichedHoldings.reduce((acc, h) => (h.pnl < 0 ? acc + Math.abs(h.pnl) : acc), 0);

    for (const h of enrichedHoldings) {
      h.positionPct = totalAssets > 0 ? round2((h.marketValue / totalAssets) * 100) : 0;
      h.lossContributionPct = h.pnl < 0 && totalLossOnly > 0 ? round2((Math.abs(h.pnl) / totalLossOnly) * 100) : 0;
    }

    enrichedHoldings.sort((a, b) => b.marketValue - a.marketValue);

    const attribution = computeDisciplineAttribution(state.journal);
    const buySellPlans = buildBuySellPlans(enrichedHoldings, marketContext, dataMode === 'live' ? liveSnaps : {});

    return {
      summary: {
        totalAssets,
        cash: round2(state.account.cash),
        cashPct: totalAssets > 0 ? round2((state.account.cash / totalAssets) * 100) : 0,
        totalMarketValue,
        stockPct: totalAssets > 0 ? round2((totalMarketValue / totalAssets) * 100) : 0,
        totalCostValue,
        totalHoldingPnl,
        totalHoldingPnlPct: totalCostValue > 0 ? round2((totalHoldingPnl / totalCostValue) * 100) : 0,
        realizedProfitBefore: state.account.realizedProfitBefore || 0,
        netAccountPnl,
      },
      marketContext,
      simulation: {
        dataMode,
        scenarioId: state.simulation.scenarioId,
        minuteIndex: state.simulation.minuteIndex,
        lastQuoteUpdatedAt: state.simulation.lastQuoteUpdatedAt,
        liveSource: state.simulation.liveSource || null,
        liveError: state.simulation.liveError || null,
        marketSession,
        barTime: enrichedHoldings[0]?.barTime || '10:22',
        quoteAgeSeconds,
        isStale,
        scenarios: SCENARIOS,
      },
      holdings: enrichedHoldings,
      watchlist: state.watchlist || [],
      intradayOpenLegs: (state.intradayOpenLegs || []).filter((leg) => leg.date === getBeijingDateStr()),
      buySellPlans,
      analyses,
      plans: state.plans,
      journal: state.journal,
      attribution,
      challenge10Days: state.challenge10Days,
      routingStats: state.routingStats,
      routingEvents: state.routingEvents.slice(0, 40),
      feeConfig: state.feeConfig,
      disciplineRules: state.disciplineRules,
      routerConfig: sanitizeRouterConfig(state.routerConfig),
    };
  }

  async function runRoutingTick() {
    const view = computeDashboardView();
    const newAlerts = [];
    for (const snap of view.analyses) {
      const holding = state.holdings.find((h) => h.code === snap.code);
      const evt = await routeAnalysisEvent({
        analysis: snap,
        holding,
        marketContext: view.marketContext,
        quoteAgeSeconds: view.simulation.quoteAgeSeconds,
        config: state.routerConfig,
      });

      if (evt.layer === 'LAYER_1_LOCAL') state.routingStats.layer1Count += 1;
      else if (evt.layer === 'LAYER_2_LIGHT') state.routingStats.layer2Count += 1;
      else if (evt.layer === 'LAYER_3_STRONG') state.routingStats.layer3Count += 1;
      else if (evt.layer === 'BLOCKED_STALE') state.routingStats.blockedStaleCount += 1;

      state.routingStats.estTotalCostYuan = round2(state.routingStats.estTotalCostYuan + evt.estCostYuan);

      // Layer 2 / Layer 3 / 过期告警写入事件流；Layer 1 只计统计避免刷屏
      if (evt.layer !== 'LAYER_1_LOCAL') {
        state.routingEvents.unshift(evt);
        if (evt.shouldAlert) newAlerts.push(evt);
      }
    }
    state.routingEvents = state.routingEvents.slice(0, 120);
    saveStore(state, storePath);
    return { newAlerts, view: computeDashboardView() };
  }

  return async function handleRequest(req, res) {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const pathname = url.pathname;

      if (pathname === '/api/health' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, app: 'personal-ai-trader', time: new Date().toISOString() });
      }

      if (pathname === '/api/state' && req.method === 'GET') {
        return sendJson(res, 200, computeDashboardView());
      }

      if (pathname === '/api/sim/step' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const step = Number(body.step ?? 5);
        if (typeof body.minuteIndex === 'number') {
          state.simulation.minuteIndex = Math.max(10, Math.min(239, body.minuteIndex));
        } else {
          let nextIdx = (state.simulation.minuteIndex || 52) + step;
          if (nextIdx > 239) nextIdx = 20;
          state.simulation.minuteIndex = nextIdx;
        }
        state.simulation.lastQuoteUpdatedAt = new Date().toISOString();
        const result = await runRoutingTick();
        return sendJson(res, 200, result);
      }

      if (pathname === '/api/sim/scenario' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const exists = SCENARIOS.find((s) => s.id === body.scenarioId);
        if (!exists) return sendJson(res, 400, { error: '未知的模拟情景' });
        state.simulation.dataMode = 'simulated';
        state.simulation.scenarioId = exists.id;
        state.simulation.minuteIndex = exists.id === 'surge_and_fade' ? 52 : exists.id === 'weak_downtrend' ? 120 : 60;
        state.simulation.lastQuoteUpdatedAt = new Date().toISOString();
        const result = await runRoutingTick();
        return sendJson(res, 200, result);
      }

      if (pathname === '/api/market/mode' && req.method === 'POST') {
        const body = await readJsonBody(req);
        state.simulation.dataMode = body.dataMode === 'live' ? 'live' : 'simulated';
        saveStore(state, storePath);
        return sendJson(res, 200, { view: computeDashboardView() });
      }

      async function buildStockIntradayResponse(code, view) {
        let holding = view.holdings.find((h) => h.code === code);
        const liveSnaps = state.simulation.liveSnapshots || {};
        let snap = liveSnaps[code];

        const [trendData, idxTrends, freshSnapRes] = await Promise.all([
          fetchIntradayTrends(code),
          fetchIndexIntradayTrends('sh000001').catch(() => ({ bars: [] })),
          !snap?.orderBook ? fetchLiveSnapshots([code]).catch(() => null) : Promise.resolve(null),
        ]);
        if (freshSnapRes?.snapshots?.[code]) {
          snap = freshSnapRes.snapshots[code];
          state.simulation.liveSnapshots = { ...(state.simulation.liveSnapshots || {}), [code]: snap };
        }

        if (!holding) {
          const wlItem = (state.watchlist || []).find((w) => w.code === code);
          const lastPrice = trendData.bars?.[trendData.bars.length - 1]?.close || snap?.price || 10;
          holding = {
            code,
            name: wlItem?.name || snap?.name || code,
            shares: 300,
            costPrice: lastPrice,
            prevClose: trendData.prevClose || snap?.prevClose || lastPrice,
            currentPrice: lastPrice,
          };
        }

        const bars =
          trendData.bars && trendData.bars.length > 0
            ? trendData.bars
            : (() => {
                const simBars = generateIntradayBars(holding, state.simulation.scenarioId);
                let cumPV = 0;
                let cumVol = 0;
                return simBars.map((b) => {
                  const v = Math.max(1, b.volume || 100);
                  cumPV += b.close * v;
                  cumVol += v;
                  return { ...b, vwap: Number((cumPV / cumVol).toFixed(4)) };
                });
              })();

        const pmHit = premarketMem.get(`pm_one_${code}`);
        const preMarketContext = pmHit?.data?.plan
          ? {
              allowForwardT: pmHit.data.plan.allowForwardT,
              macroRegime: pmHit.data.macroEnv?.regime || 'RANGE_ROTATION',
              biasLabel: pmHit.data.plan.biasLabel,
            }
          : null;

        const payload = buildIntradayTPayload({
          holding,
          bars,
          prevClose: trendData.prevClose || holding.prevClose,
          feeConfig: state.feeConfig,
          indexBars: idxTrends?.bars || [],
          orderBook: snap?.orderBook || null,
          preMarketContext,
        });
        return {
          ...payload,
          source: trendData.source,
          fetchedAt: trendData.fetchedAt || new Date().toISOString(),
        };
      }

      async function buildStockKlineResponse(code, period, daysParam, view) {
        const existingHolding = state.holdings.find((h) => h.code === code);
        const liveSnaps = state.simulation.liveSnapshots || {};
        let holding = view.holdings.find((h) => h.code === code);
        let snap = state.simulation.dataMode === 'live' ? liveSnaps[code] : null;

        if (!holding) {
          if (!snap) {
            try {
              const sRes = await fetchLiveSnapshots([code]);
              snap = sRes.snapshots?.[code] || null;
              if (snap) state.simulation.liveSnapshots = { ...liveSnaps, [code]: snap };
            } catch {}
          }
          const wlItem = (state.watchlist || []).find((w) => w.code === code);
          const lastClose = snap?.price || 10;
          holding = {
            code,
            name: wlItem?.name || snap?.name || existingHolding?.name || code,
            shares: 300,
            availableShares: 300,
            costPrice: lastClose,
            prevClose: snap?.prevClose || lastClose,
            currentPrice: lastClose,
            fundamentalRisk: 'medium',
            focusT: false,
          };
        }

        const changePct = holding.prevClose > 0 ? round2(((holding.currentPrice - holding.prevClose) / holding.prevClose) * 100) : 0;
        const effectiveSnap = snap || {
          price: holding.currentPrice,
          prevClose: holding.prevClose,
          open: holding.prevClose,
          high: holding.currentPrice,
          low: holding.currentPrice,
          vwap: holding.currentPrice,
          changePct,
          volumeRatio: 1.0,
        };

        if (period !== '1d') {
          const limit = period === '1m' ? 120 : period === '5m' ? 96 : 80;
          let minBars = [];
          let source = 'cache';
          try {
            const fetched = await fetchHistoricalKlines(code, period, limit);
            minBars = fetched.bars || [];
            source = fetched.source;
          } catch {}
          if (!minBars.length) {
            minBars = generateIntradayBars(holding, state.simulation.scenarioId).slice(-80);
            source = 'simulated';
          }
          const minPayload = buildMinuteKlinePayload({
            holding,
            period,
            bars: minBars.slice(-limit),
            snapshot: effectiveSnap,
            feeConfig: state.feeConfig,
          });
          return {
            ...minPayload,
            source,
            isHolding: Boolean(existingHolding),
          };
        }

        let dailyBars = daysParam <= 60 ? readCachedDailyBars(code) : [];
        if (dailyBars.length < daysParam) {
          try {
            const fetched = await fetchHistoricalKlines(code, '1d', Math.max(60, daysParam));
            dailyBars = fetched.bars || dailyBars;
          } catch {}
        }

        const fullPayload = buildKlineChartPayload({
          holding,
          snapshot: effectiveSnap,
          dailyBars,
          marketContext: view.marketContext,
          feeConfig: state.feeConfig,
        });

        const totalLen = fullPayload.bars.length;
        const sliceStart = Math.max(0, totalLen - daysParam);
        return {
          ...fullPayload,
          period: '1d',
          bars: fullPayload.bars.slice(sliceStart),
          ma5: fullPayload.ma5.slice(sliceStart),
          ma10: fullPayload.ma10.slice(sliceStart),
          ma20: fullPayload.ma20.slice(sliceStart),
          markers: fullPayload.markers
            .filter((m) => m.index >= sliceStart)
            .map((m) => ({ ...m, index: m.index - sliceStart })),
          isHolding: Boolean(existingHolding),
        };
      }

      // 单请求合并拉取「分时 + K线」：切换个股只占 1 条 HTTP 连接，毫秒级原子出图
      if (pathname.startsWith('/api/stock-bundle/') && req.method === 'GET') {
        const code = pathname.split('/').pop().replace(/\D/g, '').padStart(6, '0');
        const rawPeriod = url.searchParams.get('period') || '5m';
        const period = ['1m', '5m', '15m', '30m', '60m', '1d'].includes(rawPeriod) ? rawPeriod : '5m';
        const daysParam = Math.max(20, Math.min(120, Number(url.searchParams.get('days') || 60)));
        const view = computeDashboardView();
        const [intraday, kline] = await Promise.all([
          buildStockIntradayResponse(code, view),
          buildStockKlineResponse(code, period, daysParam, view),
        ]);
        return sendJson(res, 200, { code, period, intraday, kline });
      }

      async function resolveTargetsFromQuery(url, view, defaultList) {
        if (!url.searchParams.has('codes')) return defaultList;
        const raw = String(url.searchParams.get('codes') || '').trim();
        if (!raw) return [];
        const codes = [...new Set(raw.split(',').map((s) => s.replace(/\D/g, '').padStart(6, '0')).filter((c) => c.length === 6))].slice(0, 20);
        if (!codes.length) return [];

        const liveSnaps = state.simulation.liveSnapshots || {};
        const missingNameCodes = codes.filter(
          (c) => !state.holdings.some((h) => h.code === c) && !(state.watchlist || []).some((w) => w.code === c) && !liveSnaps[c]
        );
        if (missingNameCodes.length) {
          try {
            const sRes = await fetchLiveSnapshots(missingNameCodes);
            if (sRes?.snapshots) {
              state.simulation.liveSnapshots = { ...liveSnaps, ...sRes.snapshots };
            }
          } catch {}
        }
        const snapsNow = state.simulation.liveSnapshots || {};
        return codes.map((c) => {
          const h = (view?.holdings || state.holdings).find((x) => x.code === c);
          if (h) return h;
          const w = (state.watchlist || []).find((x) => x.code === c);
          const snap = snapsNow[c];
          const p = snap?.price || 10;
          return {
            code: c,
            name: snap?.name || w?.name || c,
            shares: 300,
            availableShares: 300,
            costPrice: p,
            prevClose: snap?.prevClose || p,
            currentPrice: p,
            fundamentalRisk: 'medium',
            focusT: false,
          };
        });
      }

      if ((pathname === '/api/intraday/scan' || pathname === '/api/intraday/radar') && req.method === 'GET') {
        const view = computeDashboardView();
        const defaultTargets = view.holdings.length
          ? view.holdings
          : (state.watchlist || []).map((w) => ({ code: w.code, name: w.name, shares: 300, costPrice: 0 }));
        const targetList = await resolveTargetsFromQuery(url, view, defaultTargets);
        const liveSnaps = state.simulation.liveSnapshots || {};
        const items = [];
        for (const h of targetList) {
          try {
            const pay = await buildStockIntradayResponse(h.code, view);
            const lastBar = pay.bars?.[pay.bars.length - 1];
            const snap = liveSnaps[h.code] || state.simulation.liveSnapshots?.[h.code];
            items.push({
              code: h.code,
              name: pay.name || snap?.name || h.name,
              shares: h.shares || 300,
              fundamentalRisk: h.fundamentalRisk || 'medium',
              date: lastBar?.date || new Date().toISOString().slice(0, 10),
              openPrice: pay.openPrice,
              openGapPct: pay.openGapPct,
              earlyAmpPct: pay.earlyAmpPct,
              earlyTrendPct: pay.earlyTrendPct,
              currentPrice: pay.currentPrice,
              changePct: pay.changePct,
              currentVwap: pay.currentVwap,
              dayHigh: pay.dayHigh,
              dayLow: pay.dayLow,
              amplitudePct: pay.amplitudePct,
              volumeRatio: snap?.volumeRatio || 1.0,
              tSellLow: pay.tSellLow,
              tSellHigh: pay.tSellHigh,
              tBuyLow: pay.tBuyLow,
              tBuyHigh: pay.tBuyHigh,
              distToTSellPct: pay.distToTSellPct,
              distToTBuyPct: pay.distToTBuyPct,
              suggestShares: pay.suggestShares,
              estNetProfit: pay.estNetProfit,
              estFees: pay.estFees,
              canCoverFee: pay.canCoverFee,
              recommendedTMode: pay.recommendedTMode,
              recommendedTLabel: pay.recommendedTLabel,
              recommendedTTone: pay.recommendedTTone,
              preAlert: pay.preAlert,
              intradaySellScore: pay.intradaySellScore,
              intradayBuyScore: pay.intradayBuyScore,
              intradayStatus: pay.intradayStatus,
              intradayActionLabel: pay.intradayActionLabel,
              intradayActionTone: pay.intradayActionTone,
              source: pay.source,
              markers: pay.markers,
            });
          } catch {}
        }
        const radar = buildMorningTRadar({ items, session: view.simulation.marketSession });
        return sendJson(res, 200, { scannedAt: new Date().toISOString(), items, radar });
      }

      if (pathname.startsWith('/api/intraday/') && req.method === 'GET') {
        const code = pathname.split('/').pop().replace(/\D/g, '').padStart(6, '0');
        const view = computeDashboardView();
        return sendJson(res, 200, await buildStockIntradayResponse(code, view));
      }

      if (pathname === '/api/f10/watchlist-overview' && req.method === 'GET') {
        const wl = await resolveTargetsFromQuery(url, null, state.watchlist || []);
        const settled = await Promise.allSettled(
          wl.map(async (w) => {
            const raw = await fetchStockF10(w.code);
            const analyzed = analyzeF10Impact(raw);
            return {
              code: w.code,
              name: analyzed.name || w.name || w.code,
              price: analyzed.valuation.price,
              changePct: analyzed.valuation.changePct,
              peTtm: analyzed.valuation.peTtm,
              pb: analyzed.valuation.pb,
              grade: analyzed.scores.grade,
              gradeLabel: analyzed.scores.gradeLabel,
              gradeTone: analyzed.scores.gradeTone,
              totalScore: analyzed.scores.total,
              pricingRegime: analyzed.valuation.pricingRegime,
              industry: analyzed.profile.industryEm,
            };
          })
        );
        const items = settled.filter((r) => r.status === 'fulfilled' && r.value).map((r) => r.value);
        return sendJson(res, 200, { count: items.length, items });
      }

      if (pathname === '/api/intraday/leg' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const code = String(body.code || '').replace(/\D/g, '').padStart(6, '0');
        const entryPrice = Number(body.entryPrice);
        const shares = Math.max(100, Math.round(Number(body.shares || 300) / 100) * 100);
        const legSide = body.legSide === 'BOUGHT_FIRST' ? 'BOUGHT_FIRST' : 'SOLD_FIRST';
        if (code.length !== 6 || !Number.isFinite(entryPrice) || entryPrice <= 0) {
          return sendJson(res, 400, { error: '请输入有效的股票代码、成交价与股数' });
        }
        const today = getBeijingDateStr();
        const holding = state.holdings.find((h) => h.code === code) || (state.watchlist || []).find((w) => w.code === code);
        const leg = {
          id: `leg_${Date.now()}_${code}`,
          date: today,
          code,
          name: body.name || holding?.name || code,
          legSide,
          entryPrice: round2(entryPrice),
          shares,
          entryTime: new Date().toTimeString().slice(0, 5),
          note: String(body.note || '').trim(),
        };
        state.intradayOpenLegs = (state.intradayOpenLegs || []).filter((x) => x.date === today && x.code !== code);
        state.intradayOpenLegs.unshift(leg);
        saveStore(state, storePath);
        return sendJson(res, 201, { leg, intradayOpenLegs: state.intradayOpenLegs });
      }

      if (pathname === '/api/intraday/leg/close' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const closePrice = Number(body.closePrice);
        if (!Number.isFinite(closePrice) || closePrice <= 0) {
          return sendJson(res, 400, { error: '请输入有效的回补/卖出成交价' });
        }
        state.intradayOpenLegs = state.intradayOpenLegs || [];
        const idx = state.intradayOpenLegs.findIndex((x) => x.id === body.id || x.code === body.code);
        if (idx < 0) return sendJson(res, 404, { error: '未找到对应的半边 T 记录' });
        const leg = state.intradayOpenLegs[idx];
        const holding = state.holdings.find((h) => h.code === leg.code);
        const isReverse = leg.legSide === 'SOLD_FIRST';
        const trip = calculateRoundTripT({
          sellPrice: isReverse ? leg.entryPrice : closePrice,
          buyPrice: isReverse ? closePrice : leg.entryPrice,
          shares: leg.shares,
          baseShares: holding?.shares || leg.shares,
          costPrice: holding?.costPrice || leg.entryPrice,
          feeConfig: state.feeConfig,
          useSlippage: false,
        });
        const entry = {
          id: `tclose_${Date.now()}`,
          dealNo: `HALF_T_${Date.now()}`,
          date: getBeijingDateStr(),
          code: leg.code,
          name: leg.name,
          side: isReverse ? 'buy' : 'sell',
          price: round2(closePrice),
          shares: leg.shares,
          fee: trip.totalFees,
          status: 'filled',
          planTag: 'planned',
          pnl: trip.netProfit,
          note: `${isReverse ? '反T闭环' : '正T闭环'}：${leg.entryPrice}→${round2(closePrice)}（${leg.shares}股，扣费 ¥${trip.totalFees}，净赚 ${trip.netProfit >= 0 ? '+' : ''}${trip.netProfit} 元）`,
          source: 'half_t_tracker',
        };
        state.journal.unshift(entry);
        state.intradayOpenLegs.splice(idx, 1);
        saveStore(state, storePath);
        return sendJson(res, 200, { closedLeg: leg, trip, journalEntry: entry, intradayOpenLegs: state.intradayOpenLegs });
      }

      if (pathname.startsWith('/api/intraday/leg/') && req.method === 'DELETE') {
        const id = decodeURIComponent(pathname.split('/').pop() || '');
        state.intradayOpenLegs = (state.intradayOpenLegs || []).filter((x) => x.id !== id && x.code !== id);
        saveStore(state, storePath);
        return sendJson(res, 200, { intradayOpenLegs: state.intradayOpenLegs });
      }

      if (pathname === '/api/review/scorecard' && req.method === 'GET') {
        const forceRefresh = url.searchParams.get('refresh') === '1';
        const defaultTargets = state.holdings.length
          ? state.holdings
          : (state.watchlist || []).map((w) => ({ code: w.code, name: w.name, shares: 300, costPrice: 0 }));
        const targets = await resolveTargetsFromQuery(url, null, defaultTargets);
        const sigKey = targets.map((h) => h.code).join(',');
        if (!forceRefresh && scorecardMem && scorecardMem.sigKey === sigKey && Date.now() < scorecardMem.expiresAt) {
          return sendJson(res, 200, scorecardMem.data);
        }
        const data = await evaluateIntradaySignalScorecard({
          holdings: targets,
          fetchKlinesFn: fetchHistoricalKlines,
          feeConfig: state.feeConfig,
        });
        scorecardMem = { sigKey, data, expiresAt: Date.now() + 20 * 60 * 1000 };
        return sendJson(res, 200, data);
      }

      if (pathname === '/api/premarket' && req.method === 'GET') {
        const forceRefresh = url.searchParams.get('refresh') === '1';
        const singleCodeRaw = url.searchParams.get('code');
        if (singleCodeRaw) {
          const code = String(singleCodeRaw).replace(/\D/g, '').padStart(6, '0');
          const cacheKey = `pm_one_${code}`;
          const hit = premarketMem.get(cacheKey);
          if (!forceRefresh && hit && Date.now() < hit.expiresAt) {
            return sendJson(res, 200, hit.data);
          }
          const macro = await fetchMarketMacroContext({ forceRefresh });
          const macroEnv = analyzeMarketEnvironment(macro);
          const holding =
            state.holdings.find((h) => h.code === code) ||
            (state.watchlist || []).find((w) => w.code === code) || {
              code,
              name: code,
              shares: 300,
              costPrice: 0,
              prevClose: 0,
            };
          const [kRes, f10Res] = await Promise.allSettled([
            fetchHistoricalKlines(code, '1d', 60),
            fetchStockF10(code, { forceRefresh: false }).then((raw) => analyzeF10Impact(raw)),
          ]);
          const dailyBars = kRes.status === 'fulfilled' ? kRes.value?.bars || [] : [];
          const f10Analysis = f10Res.status === 'fulfilled' ? f10Res.value : null;
          const plan = buildPreMarketPlan({
            holding: {
              ...holding,
              name: f10Analysis?.name || holding.name || code,
            },
            dailyBars,
            macroEnv,
            f10Analysis,
            feeConfig: state.feeConfig,
            todayStr: macro.todayDate,
            isAfterClose: macro.isAfterClose,
          });
          const data = { generatedAt: new Date().toISOString(), targetLabel: macro.targetLabel, refTradeDate: macro.refTradeDate, macroEnv, plan };
          premarketMem.set(cacheKey, { data, expiresAt: Date.now() + 15 * 60 * 1000 });
          return sendJson(res, 200, data);
        }

        const defaultTargets = state.holdings.length
          ? state.holdings
          : (state.watchlist || []).map((w) => ({ code: w.code, name: w.name, shares: 300, costPrice: 0 }));
        const targets = await resolveTargetsFromQuery(url, null, defaultTargets);
        const fullKey = `pm_all_${targets.map((h) => h.code).join(',')}`;
        const hitAll = premarketMem.get(fullKey);
        if (!forceRefresh && hitAll && Date.now() < hitAll.expiresAt) {
          return sendJson(res, 200, hitAll.data);
        }
        const report = await generatePreMarketReport({
          holdings: targets,
          watchlist: [],
          feeConfig: state.feeConfig,
          fetchF10Fn: fetchStockF10,
          analyzeF10Fn: analyzeF10Impact,
          forceRefresh,
        });
        premarketMem.set(fullKey, { data: report, expiresAt: Date.now() + 15 * 60 * 1000 });
        for (const p of report.plans || []) {
          premarketMem.set(`pm_one_${p.code}`, {
            data: { generatedAt: report.generatedAt, targetLabel: report.targetLabel, refTradeDate: report.refTradeDate, macroEnv: report.macroEnv, plan: p },
            expiresAt: Date.now() + 15 * 60 * 1000,
          });
        }
        return sendJson(res, 200, report);
      }

      function resolveLlmTarget(body, routerConfig) {
        const reqCfg = body?.llmConfig;
        if (reqCfg && typeof reqCfg === 'object' && reqCfg.apiKey && reqCfg.baseUrl) {
          return {
            layer: String(reqCfg.layer || '个人浏览器 Key'),
            baseUrl: String(reqCfg.baseUrl).trim().replace(/\/+$/, ''),
            model: String(reqCfg.model || 'gemini-2.5-flash').trim(),
            apiKey: String(reqCfg.apiKey).trim(),
            fromClient: true,
          };
        }
        const l3 = routerConfig?.layer3 || {};
        const l2 = routerConfig?.layer2 || {};
        if (l3.apiKey && l3.baseUrl) {
          return {
            layer: 'Layer 3',
            baseUrl: String(l3.baseUrl).trim().replace(/\/+$/, ''),
            model: String(l3.model || 'deepseek-reasoner').trim(),
            apiKey: String(l3.apiKey).trim(),
            fromClient: false,
          };
        }
        if (l2.apiKey && l2.baseUrl) {
          return {
            layer: 'Layer 2',
            baseUrl: String(l2.baseUrl).trim().replace(/\/+$/, ''),
            model: String(l2.model || 'deepseek-chat').trim(),
            apiKey: String(l2.apiKey).trim(),
            fromClient: false,
          };
        }
        return null;
      }

      // buildIntradayAiConsultPrompt 已提升为模块导出函数，便于单测验证字段映射

      if (pathname.startsWith('/api/intraday/') && pathname.endsWith('/ai-consult') && req.method === 'POST') {
        const parts = pathname.split('/').filter(Boolean);
        const code = String(parts[2] || '').replace(/\D/g, '').padStart(6, '0');
        if (code.length !== 6) return sendJson(res, 400, { error: '请输入 6 位股票代码' });

        const body = await readJsonBody(req).catch(() => ({}));
        const picked = resolveLlmTarget(body, state.routerConfig);
        if (!picked) {
          return sendJson(res, 400, {
            error: '尚未绑定你的大模型 API Key。请点左上角「← 工作台 → 设置 → C 方案 AI 模型分层接口」，选择 Gemini / OpenAI GPT / OpenRouter / DeepSeek 并填入你自己的 API Key 保存（云端模式下 Key 仅存在你自己的浏览器中）。',
          });
        }

        const view = computeDashboardView();
        const [intraday, kline5m] = await Promise.all([
          buildStockIntradayResponse(code, view),
          buildStockKlineResponse(code, '5m', 36, view),
        ]);
        const pmHit = premarketMem.get(`pm_one_${code}`);
        const openLeg =
          body.openLeg ||
          (state.intradayOpenLegs || []).find((x) => x.code === code) ||
          null;

        const { systemPrompt, userPrompt } = buildIntradayAiConsultPrompt({
          intraday,
          kline5m,
          premarket: pmHit?.data || null,
          openLeg,
          feeConfig: state.feeConfig,
        });

        const endpoint = `${picked.baseUrl}/chat/completions`;
        const resp = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${picked.apiKey}`,
          },
          body: JSON.stringify({
            model: picked.model,
            temperature: 0.2,
            max_tokens: 1400,
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: userPrompt },
            ],
          }),
          signal: AbortSignal.timeout(45000),
        });

        if (!resp.ok) {
          const errTxt = (await resp.text().catch(() => '')).slice(0, 240);
          return sendJson(res, 502, { error: `大模型接口返回 HTTP ${resp.status}：${errTxt}` });
        }
        const json = await resp.json();
        const msg = json?.choices?.[0]?.message || {};
        const markdown = String(msg.content || '').trim();
        const reasoning = String(msg.reasoning_content || '').trim();
        if (!markdown) {
          return sendJson(res, 502, { error: '大模型返回内容为空，请检查模型名与账户额度' });
        }

        return sendJson(res, 200, {
          code,
          name: intraday?.name || code,
          price: intraday?.currentPrice ?? null,
          layer: picked.layer,
          model: picked.model,
          markdown,
          reasoning: reasoning ? reasoning.slice(0, 1000) : '',
          usage: json?.usage || null,
          generatedAt: new Date().toISOString(),
        });
      }

      if (pathname.startsWith('/api/f10/') && pathname.endsWith('/ai-report') && req.method === 'POST') {
        const parts = pathname.split('/').filter(Boolean);
        const code = String(parts[2] || '').replace(/\D/g, '').padStart(6, '0');
        if (code.length !== 6) return sendJson(res, 400, { error: '请输入 6 位股票代码' });

        const body = await readJsonBody(req).catch(() => ({}));
        const forceRefresh = Boolean(body.refresh) || url.searchParams.get('refresh') === '1';

        const picked = resolveLlmTarget(body, state.routerConfig);
        if (!picked) {
          return sendJson(res, 400, {
            error: '尚未配置云端大模型 API Key。请先回到「工作台 → 设置 → C 方案 AI 模型分层接口」填入你自己的 Gemini / GPT / DeepSeek API Key 并保存（云端模式下 Key 仅存在你自己的浏览器中）。',
          });
        }

        const cacheKey = `${code}_${picked.model}`;
        const hit = !picked.fromClient ? f10AiMem.get(cacheKey) : null;
        if (!forceRefresh && hit && Date.now() < hit.expiresAt) {
          return sendJson(res, 200, { ...hit.data, cached: true });
        }

        const raw = await fetchStockF10(code, { forceRefresh: false });
        const analysis = analyzeF10Impact(raw);
        const { systemPrompt, userPrompt } = buildF10AiPrompt(analysis);

        const endpoint = `${picked.baseUrl}/chat/completions`;
        const resp = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${picked.apiKey}`,
          },
          body: JSON.stringify({
            model: picked.model,
            temperature: 0.25,
            max_tokens: 2200,
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: userPrompt },
            ],
          }),
          signal: AbortSignal.timeout(65000),
        });

        if (!resp.ok) {
          const errTxt = (await resp.text().catch(() => '')).slice(0, 240);
          return sendJson(res, 502, { error: `大模型接口返回 HTTP ${resp.status}：${errTxt}` });
        }
        const json = await resp.json();
        const msg = json?.choices?.[0]?.message || {};
        const markdown = String(msg.content || '').trim();
        const reasoning = String(msg.reasoning_content || '').trim();
        if (!markdown) {
          return sendJson(res, 502, { error: '大模型返回内容为空，请检查模型名与账户额度' });
        }

        const data = {
          code,
          name: analysis.name,
          layer: picked.layer,
          model: picked.model,
          markdown,
          reasoning: reasoning ? reasoning.slice(0, 1200) : '',
          usage: json?.usage || null,
          announcementCount: (analysis.announcements || []).length,
          latestReportDate: analysis.financialSeries?.[0]?.reportDate || '--',
          generatedAt: new Date().toISOString(),
          cached: false,
        };
        if (!picked.fromClient) {
          f10AiMem.set(cacheKey, { data, expiresAt: Date.now() + 30 * 60 * 1000 });
        }
        return sendJson(res, 200, data);
      }

      if (pathname.startsWith('/api/f10/') && req.method === 'GET') {
        const code = pathname.split('/').pop().replace(/\D/g, '').padStart(6, '0');
        if (code.length !== 6) return sendJson(res, 400, { error: '请输入 6 位股票代码' });
        const forceRefresh = url.searchParams.get('refresh') === '1';
        const raw = await fetchStockF10(code, { forceRefresh });
        const analysis = analyzeF10Impact(raw);
        const isWatchlist = (state.watchlist || []).some((w) => w.code === code);
        const isHolding = state.holdings.some((h) => h.code === code);
        return sendJson(res, 200, { ...analysis, isWatchlist, isHolding });
      }

      if (pathname === '/api/watchlist' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const code = String(body.code || '').replace(/\D/g, '').padStart(6, '0');
        if (code.length !== 6) return sendJson(res, 400, { error: '请输入 6 位 A 股代码（如 600519）' });
        state.watchlist = state.watchlist || [];
        if (state.holdings.some((h) => h.code === code) || state.watchlist.some((w) => w.code === code)) {
          return sendJson(res, 200, { watchlist: state.watchlist, alreadyExists: true });
        }
        let name = String(body.name || '').trim() || code;
        try {
          const sRes = await fetchLiveSnapshots([code]);
          if (sRes.snapshots?.[code]) {
            name = sRes.snapshots[code].name || name;
            state.simulation.liveSnapshots = { ...(state.simulation.liveSnapshots || {}), [code]: sRes.snapshots[code] };
          }
        } catch {}
        state.watchlist.push({ code, name, addedAt: new Date().toISOString() });
        saveStore(state, storePath);
        return sendJson(res, 201, { item: { code, name }, watchlist: state.watchlist });
      }

      if (pathname.startsWith('/api/watchlist/') && req.method === 'DELETE') {
        const code = pathname.split('/').pop().replace(/\D/g, '').padStart(6, '0');
        state.watchlist = (state.watchlist || []).filter((w) => w.code !== code);
        saveStore(state, storePath);
        return sendJson(res, 200, { watchlist: state.watchlist });
      }

      if (pathname.startsWith('/api/holdings/') && req.method === 'DELETE') {
        const code = pathname.split('/').pop().replace(/\D/g, '').padStart(6, '0');
        state.holdings = (state.holdings || []).filter((h) => h.code !== code);
        saveStore(state, storePath);
        return sendJson(res, 200, { holdings: state.holdings });
      }

      if (pathname.startsWith('/api/kline/') && req.method === 'GET') {
        const code = pathname.split('/').pop().replace(/\D/g, '').padStart(6, '0');
        const rawPeriod = url.searchParams.get('period') || '1d';
        const period = ['1m', '5m', '15m', '30m', '60m', '1d'].includes(rawPeriod) ? rawPeriod : '1d';
        const daysParam = Math.max(20, Math.min(120, Number(url.searchParams.get('days') || 60)));
        const view = computeDashboardView();
        return sendJson(res, 200, await buildStockKlineResponse(code, period, daysParam, view));
      }

      if (pathname === '/api/signals/refresh' && req.method === 'POST') {
        const codes = state.holdings.map((h) => h.code);
        let liveSource = state.simulation.liveSource;
        try {
          const snapRes = await fetchLiveSnapshots(codes);
          state.simulation.dataMode = 'live';
          state.simulation.liveSource = snapRes.source;
          state.simulation.liveSnapshots = snapRes.snapshots;
          state.simulation.liveError = snapRes.warning || null;
          state.simulation.lastQuoteUpdatedAt = snapRes.fetchedAt || new Date().toISOString();
          liveSource = snapRes.source;
        } catch (err) {
          state.simulation.liveError = err.message;
        }

        // 并行拉取 9 只股票近 60 日真实日线（自动缓存到 data/market_cache/）
        const klineResults = await Promise.allSettled(codes.map((c) => fetchHistoricalKlines(c, '1d', 60)));
        const klineOkCount = klineResults.filter((r) => r.status === 'fulfilled').length;

        saveStore(state, storePath);
        const view = computeDashboardView();
        const triggered = view.buySellPlans.filter((p) => p.hitSellZone || p.hitBuyZone);
        return sendJson(res, 200, {
          source: liveSource,
          klineOkCount,
          triggeredCount: triggered.length,
          triggered,
          view,
        });
      }

      if (pathname === '/api/market/refresh' && req.method === 'POST') {
        const codes = state.holdings.map((h) => h.code);
        try {
          const snapRes = await fetchLiveSnapshots(codes);
          state.simulation.dataMode = 'live';
          state.simulation.liveSource = snapRes.source;
          state.simulation.liveSnapshots = snapRes.snapshots;
          state.simulation.liveError = snapRes.warning || null;
          state.simulation.lastQuoteUpdatedAt = snapRes.fetchedAt || new Date().toISOString();

          const result = await runRoutingTick();
          return sendJson(res, 200, { ...result, source: snapRes.source, warning: snapRes.warning || null });
        } catch (err) {
          state.simulation.liveError = err.message;
          saveStore(state, storePath);
          return sendJson(res, 502, { error: err.message, view: computeDashboardView() });
        }
      }

      if (pathname === '/api/backtest/real' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const holding = state.holdings.find((h) => h.code === (body.code || '000001')) || state.holdings[0];
        const mode = body.mode === '1d_swing' ? '1d_swing' : '5m_intraday';
        const period = mode === '1d_swing' ? '1d' : '5m';
        const limit = mode === '1d_swing' ? Number(body.limit || 90) : Number(body.limit || 960);

        const klineData = await fetchHistoricalKlines(holding.code, period, limit);
        const comparison =
          mode === '1d_swing'
            ? compareSwingBandStrategies({
                dailyBars: klineData.bars,
                baseShares: Number(body.baseShares ?? holding.shares),
                swingShares: Number(body.tShares ?? 300),
                reboundSellPct: Number(body.upTriggerPct ?? 3.5),
                pullbackBuyPct: Number(body.downTriggerPct ?? 3.0),
                feeConfig: state.feeConfig,
              })
            : compareMultiDayTStrategies({
                bars: klineData.bars,
                baseShares: Number(body.baseShares ?? holding.shares),
                tShares: Number(body.tShares ?? 300),
                upTriggerPct: Number(body.upTriggerPct ?? 1.0),
                downTriggerPct: Number(body.downTriggerPct ?? 1.0),
                feeConfig: state.feeConfig,
              });

        return sendJson(res, 200, {
          stock: { code: holding.code, name: holding.name, costPrice: holding.costPrice },
          source: klineData.source,
          fetchedAt: klineData.fetchedAt,
          rawPrice: klineData.rawPrice,
          warning: klineData.warning || null,
          ...comparison,
        });
      }

      if (pathname === '/api/calc/t-trade' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const holding = state.holdings.find((h) => h.code === body.code);
        const result = calculateRoundTripT({
          sellPrice: Number(body.sellPrice),
          buyPrice: Number(body.buyPrice),
          shares: Number(body.shares),
          baseShares: Number(body.baseShares ?? holding?.shares ?? 0),
          costPrice: Number(body.costPrice ?? holding?.costPrice ?? 0),
          feeConfig: body.feeConfig ? validateFeeConfig(body.feeConfig) : state.feeConfig,
          useSlippage: Boolean(body.useSlippage),
        });
        return sendJson(res, 200, result);
      }

      if (pathname === '/api/backtest/compare' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const holding = state.holdings.find((h) => h.code === (body.code || '000001')) || state.holdings[0];
        const scenarioId = body.scenarioId || state.simulation.scenarioId;
        const bars = generateIntradayBars(holding, scenarioId);
        const comparison = compareTStrategies({
          bars,
          baseShares: Number(body.baseShares ?? holding.shares),
          tShares: Number(body.tShares ?? 300),
          upTriggerPct: Number(body.upTriggerPct ?? 1.0),
          downTriggerPct: Number(body.downTriggerPct ?? 1.0),
          feeConfig: state.feeConfig,
        });
        return sendJson(res, 200, {
          stock: { code: holding.code, name: holding.name, prevClose: holding.prevClose },
          scenarioId,
          ...comparison,
        });
      }

      if (pathname === '/api/plans' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const holding = state.holdings.find((h) => h.code === body.code);
        const plan = {
          id: `plan_${Date.now()}`,
          createdAt: new Date().toISOString(),
          code: body.code,
          name: holding?.name || body.name || body.code,
          allowedSides: Array.isArray(body.allowedSides) && body.allowedSides.length ? body.allowedSides : ['sell'],
          maxShares: Math.max(100, Number(body.maxShares || 300)),
          triggerCondition: String(body.triggerCondition || '').trim(),
          invalidationCondition: String(body.invalidationCondition || '').trim(),
          status: 'active',
        };
        if (!plan.code || !plan.triggerCondition) {
          return sendJson(res, 400, { error: '请填写股票代码和触发条件' });
        }
        state.plans.unshift(plan);
        saveStore(state, storePath);
        return sendJson(res, 201, { plan, plans: state.plans });
      }

      if (pathname.startsWith('/api/plans/') && req.method === 'DELETE') {
        const id = pathname.split('/').pop();
        state.plans = state.plans.filter((p) => p.id !== id);
        saveStore(state, storePath);
        return sendJson(res, 200, { plans: state.plans });
      }

      if (pathname === '/api/discipline/check' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const holding = state.holdings.find((h) => h.code === body.code);
        const today = new Date().toISOString().slice(0, 10);
        const todayOrders = state.journal.filter((j) => j.date === today);
        const result = evaluateOrderDiscipline({
          order: {
            code: body.code,
            name: holding?.name || body.code,
            side: body.side === 'sell' ? 'sell' : 'buy',
            shares: Number(body.shares || 300),
            price: Number(body.price || holding?.prevClose || 0),
            isTBuyback: Boolean(body.isTBuyback),
          },
          holding,
          plans: state.plans,
          todayOrders,
          rules: state.disciplineRules,
        });

        if (body.logToJournal) {
          state.journal.unshift({
            id: `chk_${Date.now()}`,
            dealNo: `CHK_${Date.now()}`,
            date: today,
            code: body.code,
            name: holding?.name || body.code,
            side: body.side === 'sell' ? 'sell' : 'buy',
            price: Number(body.price || holding?.prevClose || 0),
            shares: Number(body.shares || 300),
            fee: 0,
            status: result.passed ? 'filled' : 'cancelled',
            planTag: result.passed ? 'planned' : 'unplanned',
            pnl: 0,
            note: result.passed ? '纪律检查通过（模拟记录）' : `纪律拦截：${result.violations[0]?.message || '计划外操作'}`,
            source: 'discipline_check',
          });
          saveStore(state, storePath);
        }
        return sendJson(res, 200, result);
      }

      if (pathname === '/api/journal' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const holding = state.holdings.find((h) => h.code === body.code);
        const rec = {
          id: `j_${Date.now()}`,
          dealNo: body.dealNo || `MAN_${Date.now()}`,
          date: body.date || new Date().toISOString().slice(0, 10),
          code: body.code,
          name: holding?.name || body.name || body.code,
          side: body.side === 'sell' ? 'sell' : 'buy',
          price: Number(body.price || 0),
          shares: Number(body.shares || 0),
          fee: Number(body.fee || 0),
          status: body.status || 'filled',
          planTag: ['planned', 'unplanned', 'untagged'].includes(body.planTag) ? body.planTag : 'untagged',
          pnl: Number(body.pnl || 0),
          note: String(body.note || ''),
          source: 'manual',
        };
        state.journal.unshift(rec);
        saveStore(state, storePath);
        return sendJson(res, 201, { record: rec, attribution: computeDisciplineAttribution(state.journal) });
      }

      if (pathname.startsWith('/api/journal/') && req.method === 'PATCH') {
        const id = pathname.split('/').pop();
        const body = await readJsonBody(req);
        const rec = state.journal.find((j) => j.id === id);
        if (!rec) return sendJson(res, 404, { error: '记录不存在' });
        if (['planned', 'unplanned', 'untagged'].includes(body.planTag)) rec.planTag = body.planTag;
        if (typeof body.pnl === 'number') rec.pnl = body.pnl;
        if (typeof body.note === 'string') rec.note = body.note;
        saveStore(state, storePath);
        return sendJson(res, 200, { record: rec, attribution: computeDisciplineAttribution(state.journal) });
      }

      if (pathname === '/api/import/eastmoney' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const parsed = parseEastmoneyCsv(String(body.csvText || ''));
        const existingNos = new Set(state.journal.map((j) => j.dealNo));
        let added = 0;
        let skipped = 0;
        for (const rec of parsed) {
          if (existingNos.has(rec.dealNo)) {
            skipped += 1;
          } else {
            state.journal.unshift(rec);
            existingNos.add(rec.dealNo);
            added += 1;
          }
        }
        saveStore(state, storePath);
        return sendJson(res, 200, {
          added,
          skipped,
          totalParsed: parsed.length,
          attribution: computeDisciplineAttribution(state.journal),
        });
      }

      if (pathname === '/api/challenge/update' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const row = state.challenge10Days.find((r) => r.day === Number(body.day));
        if (!row) return sendJson(res, 400, { error: '无效的天数（1-10）' });
        row.date = String(body.date ?? row.date);
        row.triggerEvent = String(body.triggerEvent ?? row.triggerEvent);
        row.myAction = String(body.myAction ?? row.myAction);
        row.unplannedOrderCount = Math.max(0, Number(body.unplannedOrderCount ?? row.unplannedOrderCount));
        row.nextDayChange = String(body.nextDayChange ?? row.nextDayChange);
        row.completed = Boolean(body.completed ?? true);
        saveStore(state, storePath);
        return sendJson(res, 200, { challenge10Days: state.challenge10Days });
      }

      if (pathname === '/api/holdings/update' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (typeof body.cash === 'number' && body.cash >= 0) {
          state.account.cash = round2(body.cash);
        }
        if (body.code) {
          const h = state.holdings.find((x) => x.code === body.code);
          if (h) {
            if (typeof body.shares === 'number' && body.shares >= 0) h.shares = body.shares;
            if (typeof body.availableShares === 'number' && body.availableShares >= 0) h.availableShares = body.availableShares;
            if (typeof body.costPrice === 'number' && body.costPrice > 0) h.costPrice = body.costPrice;
          }
        }
        saveStore(state, storePath);
        return sendJson(res, 200, computeDashboardView());
      }

      if (pathname === '/api/review/generate' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const view = computeDashboardView();
        const review = generateDailyReview(view);
        let savedPath = null;
        if (body.saveToDisk !== false) {
          savedPath = saveReviewReport(review);
        }
        return sendJson(res, 200, { ...review, savedPath });
      }

      if (pathname === '/api/settings/test-llm' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const layerKey = body.layer === 'layer3' ? 'layer3' : 'layer2';
        const saved = state.routerConfig[layerKey] || {};
        const baseUrl = String(body.baseUrl || saved.baseUrl || '').trim().replace(/\/+$/, '');
        const model = String(body.model || saved.model || '').trim();
        const apiKey = String(body.apiKey || saved.apiKey || '').trim();

        if (!apiKey) {
          return sendJson(res, 200, {
            ok: false,
            message: '尚未填写 API Key（留空不影响使用，系统会继续用内置免费本地引擎，0 费用）。',
          });
        }
        if (!baseUrl || !model) {
          return sendJson(res, 200, { ok: false, message: '请先填写 Base URL 和模型名（可点上方一键预设）。' });
        }

        const t0 = Date.now();
        try {
          const resp = await fetch(`${baseUrl}/chat/completions`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
              model,
              temperature: 0,
              max_tokens: 16,
              messages: [{ role: 'user', content: '只回复 OK 两个字母' }],
            }),
            signal: AbortSignal.timeout(10000),
          });
          const latencyMs = Date.now() - t0;
          if (!resp.ok) {
            const errTxt = (await resp.text()).slice(0, 160);
            return sendJson(res, 200, {
              ok: false,
              latencyMs,
              message: `接口返回 HTTP ${resp.status}：${resp.status === 401 ? 'API Key 无效或未开通余额' : errTxt}`,
            });
          }
          const json = await resp.json();
          const reply = json?.choices?.[0]?.message?.content?.trim() || 'OK';
          return sendJson(res, 200, {
            ok: true,
            latencyMs,
            model,
            reply,
            message: `连接成功！模型 ${model} 响应耗时 ${latencyMs}ms，返回：“${reply}”。`,
          });
        } catch (err) {
          return sendJson(res, 200, {
            ok: false,
            latencyMs: Date.now() - t0,
            message: `连接失败：${err.message}`,
          });
        }
      }

      if (pathname === '/api/settings' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (body.feeConfig) {
          state.feeConfig = validateFeeConfig(body.feeConfig);
        }
        if (body.disciplineRules) {
          state.disciplineRules = { ...state.disciplineRules, ...body.disciplineRules };
        }
        if (body.routerConfig) {
          const rc = body.routerConfig;
          if (typeof rc.staleThresholdSeconds === 'number') {
            state.routerConfig.staleThresholdSeconds = Math.max(10, rc.staleThresholdSeconds);
          }
          for (const key of ['layer2', 'layer3']) {
            if (rc[key]) {
              state.routerConfig[key] = {
                ...state.routerConfig[key],
                baseUrl: rc[key].baseUrl ?? state.routerConfig[key].baseUrl,
                model: rc[key].model ?? state.routerConfig[key].model,
                apiKey: rc[key].clearApiKey ? '' : rc[key].apiKey ? rc[key].apiKey : state.routerConfig[key].apiKey,
              };
            }
          }
          const hasAnyKey = Boolean(state.routerConfig.layer2.apiKey || state.routerConfig.layer3.apiKey);
          state.routerConfig.mode = hasAnyKey ? 'live_api' : 'simulated';
        }
        saveStore(state, storePath);
        return sendJson(res, 200, {
          feeConfig: state.feeConfig,
          disciplineRules: state.disciplineRules,
          routerConfig: sanitizeRouterConfig(state.routerConfig),
        });
      }

      // 静态前端资源服务
      const safePath = pathname === '/' ? '/index.html' : pathname;
      const fullPath = path.resolve(PUBLIC_DIR, `.${safePath}`);
      if (!fullPath.startsWith(PUBLIC_DIR) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Not Found');
      }
      const ext = path.extname(fullPath);
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      fs.createReadStream(fullPath).pipe(res);
    } catch (err) {
      sendJson(res, 400, { error: err.message || '请求处理失败' });
    }
  };
}

export function buildIntradayAiConsultPrompt({ intraday, kline5m, premarket, openLeg, feeConfig }) {
  const fmtNum = (v, digits = 2) => (v != null && Number.isFinite(Number(v)) ? Number(v).toFixed(digits) : '--');
  const fmtSigned = (v, digits = 2) =>
    v != null && Number.isFinite(Number(v)) ? `${Number(v) >= 0 ? '+' : ''}${Number(v).toFixed(digits)}` : '--';

  const price = intraday?.currentPrice ?? null;
  const prevClose = intraday?.prevClose ?? null;
  const openPrice = intraday?.openPrice ?? null;
  const changePct = intraday?.changePct ?? null;
  const dayHigh = intraday?.dayHigh ?? null;
  const dayLow = intraday?.dayLow ?? null;
  const amplitudePct = intraday?.amplitudePct ?? null;
  const vwap = intraday?.currentVwap ?? null;
  const vwapDevPct = intraday?.vwapDevPct ?? null;
  const intradayPosPct =
    dayHigh != null && dayLow != null && price != null
      ? dayHigh > dayLow
        ? Number((((price - dayLow) / (dayHigh - dayLow)) * 100).toFixed(1))
        : 50
      : null;

  const ob = intraday?.orderBook || null;
  const idx = intraday?.indexContext || null;
  const bars1m = intraday?.bars || [];
  const recentPts = bars1m
    .slice(-15)
    .map((p) => `${p.time}:${fmtNum(p.close ?? p.price)}(均${fmtNum(p.vwap ?? p.avgPrice)})`)
    .join(' | ');
  const bars5m = (kline5m?.bars || []).slice(-10).map(
    (b) => `${b.time || b.date} O${b.open} H${b.high} L${b.low} C${b.close} V${b.volume}`
  );

  const obText = ob
    ? `买一~买五: ${(ob.bids || []).map((b) => `${b.price}×${b.vol}手`).join(', ')}；卖一~卖五: ${(ob.asks || []).map((a) => `${a.price}×${a.vol}手`).join(', ')}；委比: ${fmtSigned(ob.weibiPct)}%；外盘(主动买): ${ob.outerVol ?? '--'}手 / 内盘(主动卖): ${ob.innerVol ?? '--'}手（内外盘净买占比 ${fmtSigned(ob.activeRatioPct)}%，盘口结论: ${ob.pressureLabel || '--'}）`
    : '暂无五档盘口快照';

  const idxDiving = idx?.change5mPct != null && Number(idx.change5mPct) <= -0.22;
  const idxText =
    idx && idx.currentPct != null
      ? `${idx.name || '上证指数'}最新涨幅 ${fmtSigned(idx.currentPct)}%，近5分钟斜率 ${fmtSigned(idx.change5mPct)}%，个股相对大盘强弱 ${fmtSigned(idx.relativeAlphaPct)}%，大盘跳水风控: ${idxDiving ? '已触发（禁止盲目抄底）' : '正常'}`
      : '暂无上证指数联动数据';

  const pmPlan = premarket?.plan || null;
  const pmZones = pmPlan?.zones || null;
  const pmSellZone =
    pmZones?.sellZoneLow != null && pmZones?.sellZoneHigh != null
      ? `${fmtNum(pmZones.sellZoneLow)}~${fmtNum(pmZones.sellZoneHigh)}`
      : '--';
  const pmBuyZone =
    pmZones?.buyZoneLow != null && pmZones?.buyZoneHigh != null
      ? `${fmtNum(pmZones.buyZoneLow)}~${fmtNum(pmZones.buyZoneHigh)}`
      : '--';
  const pmDefense = pmZones?.defenseStop != null ? `，防守止损位 ${fmtNum(pmZones.defenseStop)}` : '';
  const pmText = pmPlan
    ? `盘前定调：${pmPlan.biasLabel || '--'}；建议卖区 ${pmSellZone}，建议买区 ${pmBuyZone}${pmDefense}；风险提示：${(pmPlan.riskFlags || []).join('；') || '无特殊风险'}`
    : '盘前推演未缓存（以实时分时与5分钟K线为准）';

  const buyZoneText =
    intraday?.tBuyLow != null && intraday?.tBuyHigh != null
      ? `${fmtNum(intraday.tBuyLow)}~${fmtNum(intraday.tBuyHigh)}`
      : '--';
  const sellZoneText =
    intraday?.tSellLow != null && intraday?.tSellHigh != null
      ? `${fmtNum(intraday.tSellLow)}~${fmtNum(intraday.tSellHigh)}`
      : '--';
  const gateNotes = [intraday?.intradayBuyGate, intraday?.intradaySellGate, intraday?.intradayAdvice]
    .filter(Boolean)
    .slice(0, 3);

  const legText = openLeg
    ? `当前已开半边T：${openLeg.legSide === 'SOLD_FIRST' ? '已先卖(反T等接回)' : '已先买(正T等高抛)'}，成本 ${openLeg.entryPrice} 元，${openLeg.shares} 股`
    : '当前无未平仓半边T记录';

  const systemPrompt = [
    '你是一位拥有 15 年 A 股实盘经验的日内做 T（T+0）交易台资深风控交易员。',
    '铁律：',
    '1. 严禁编造任何未提供的价格、成交量或基本面数字，只允许基于输入数据推理。',
    '2. 必须遵循 A 股 T+1 交易制度（围绕底仓做正 T 先买后卖，或反 T 先卖后买）并考虑印花税+双向佣金保本门槛。',
    '3. 单边瀑布下跌或大盘5分钟跳水时，必须直接给「观望不动」，绝不鼓动接飞刀。',
    '4. 输出必须极度精炼、结论先行，适配窄侧边栏一屏看完：**总字数严格控制在 120~200 字以内**，禁止长段分析、禁止逐项复述输入数据、禁止寒暄废话。',
    '5. 严格按以下 3 个短块输出中文 Markdown（直接给操作建议）：',
    '   **🎯 结论**：`观望不动` / `反T（先卖后买）` / `正T（先买后卖）` — 一句话核心理由（≤25字）',
    '   **📌 挂单参考**：',
    '   - 建议操作：精确价格区间与方向（若观望则写「等待什么价位/条件再动手」）',
    '   - 止损/防踏空：明确 1 个关键防守价位',
    '   **⚡ 核心依据**：最多 3 条短句（每条 ≤22 字，浓缩盘面结构/VWAP、盘口与大盘共振、风控红线）',
  ].join('\n');

  const userPrompt = [
    `【标的】${intraday?.name || intraday?.code}（${intraday?.code}），现价 ${fmtNum(price)} 元，今开 ${fmtNum(openPrice)} 元，昨收 ${fmtNum(prevClose)} 元，涨跌幅 ${fmtSigned(changePct)}%，今日最高 ${fmtNum(dayHigh)} / 最低 ${fmtNum(dayLow)}，日内振幅 ${fmtNum(amplitudePct)}%。`,
    `【分时均价 VWAP】最新均价 ${fmtNum(vwap, 3)} 元，现价偏离均价 ${fmtSigned(vwapDevPct)}%，相对日内高低点分位 ${fmtNum(intradayPosPct, 1)}%。`,
    `【本地量化引擎实时打分】当前结论：${intraday?.intradayActionLabel || '--'}（买T分 ${intraday?.intradayBuyScore ?? 0}/100，卖T分 ${intraday?.intradaySellScore ?? 0}/100）；推荐模式：${intraday?.recommendedTLabel || '--'}；系统建议买区 ${buyZoneText}，卖区 ${sellZoneText}；触发门禁/提示：${gateNotes.join('；') || '无'}。`,
    `【大盘分时联动】${idxText}。`,
    `【实时五档盘口与内外盘】${obText}。`,
    `【盘前多维推演】${pmText}。`,
    `【半边T持仓状态】${legText}。`,
    `【费率参数】佣金万 ${(Number(feeConfig?.commissionRate || 0.00025) * 10000).toFixed(2)}（最低 ${feeConfig?.minCommission ?? 5} 元），印花税 ${(Number(feeConfig?.stampTaxRate || 0.0005) * 100).toFixed(2)}%（仅卖出）。`,
    `【近15分钟分时轨迹】${recentPts || '暂无'}`,
    `【近10根5分钟K线】\n${bars5m.join('\n') || '暂无'}`,
    '请立即给出当前这一刻的做 T 实盘会诊建议。',
  ].join('\n');

  return { systemPrompt, userPrompt };
}

export function createAppServer(options = {}) {
  return http.createServer(createRequestHandler(options));
}

// 直接运行时启动本地服务 + 后台静默预热 9 只持仓的分时与 5 分钟 K 线缓存（Windows 盘符大小写不敏感）
const isDirectRun =
  !process.env.NETLIFY &&
  !process.env.VERCEL &&
  !process.env.AWS_LAMBDA_FUNCTION_NAME &&
  process.argv[1] &&
  import.meta.url &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
if (isDirectRun) {
  const PORT = Number(process.env.PORT || 3888);
  const HOST = '127.0.0.1';
  const server = createAppServer();
  server.listen(PORT, HOST, () => {
    console.log(`个人 AI 交易助手已启动: http://${HOST}:${PORT}`);
    // 后台柔和预热（逐只错峰 120ms，避免并发突发触发腾讯限流，约 1.5 秒全部缓存就绪）
    (async () => {
      const st = loadStore(STORE_FILE);
      const codes = [...new Set([...st.holdings.map((h) => h.code), ...(st.watchlist || []).map((w) => w.code)])];
      await fetchLiveSnapshots(codes).catch(() => {});
      for (const c of codes) {
        await Promise.allSettled([fetchIntradayTrends(c), fetchHistoricalKlines(c, '5m', 96)]);
        await new Promise((r) => setTimeout(r, 120));
      }
    })();
  });
}
