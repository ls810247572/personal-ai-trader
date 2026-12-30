/**
 * 跨页面股票列表统一同步器（kline.html / f10.html / index.html 共享同一数据源）
 * - 本地模式（127.0.0.1 / localhost）：直接以本地 store.json 为准；
 * - 云端脱敏模式（Netlify / Vercel）：每个访客在各自浏览器 localStorage 中维护独立的持仓删减与自选股，
 *   并在请求 /api/premarket、/api/intraday/scan、/api/review/scorecard、/api/f10/watchlist-overview 时携带 ?codes=...，
 *   确保所有页面与标签页看到的股票列表 100% 同步、互不串号。
 */
(function initPatSync() {
  const IS_CLOUD = !['127.0.0.1', 'localhost'].includes(window.location.hostname);

  function readJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function writeJson(key, val) {
    try {
      localStorage.setItem(key, JSON.stringify(val));
    } catch {}
  }

  function getRemovedHoldings() {
    return new Set(IS_CLOUD ? readJson('pat_removed_holdings', []) : []);
  }

  function getRemovedWatchlist() {
    return new Set(IS_CLOUD ? readJson('pat_removed_watchlist', []) : []);
  }

  function getLocalWatchlist() {
    return IS_CLOUD ? readJson('pat_local_watchlist', []) : [];
  }

  function removeHolding(code) {
    if (!IS_CLOUD) return;
    const rm = getRemovedHoldings();
    rm.add(code);
    writeJson('pat_removed_holdings', [...rm]);
  }

  function addWatchlist(code, name) {
    if (!IS_CLOUD) return;
    const rmW = getRemovedWatchlist();
    rmW.delete(code);
    writeJson('pat_removed_watchlist', [...rmW]);
    const list = getLocalWatchlist().filter((w) => w.code !== code);
    list.push({ code, name: name || code, addedAt: new Date().toISOString() });
    writeJson('pat_local_watchlist', list);
  }

  function removeWatchlist(code) {
    if (!IS_CLOUD) return;
    const rmW = getRemovedWatchlist();
    rmW.add(code);
    writeJson('pat_removed_watchlist', [...rmW]);
    const list = getLocalWatchlist().filter((w) => w.code !== code);
    writeJson('pat_local_watchlist', list);
  }

  function applyState(state) {
    if (!state || !IS_CLOUD) return state;
    const rmH = getRemovedHoldings();
    const rmW = getRemovedWatchlist();
    const customWl = getLocalWatchlist();

    const holdings = (state.holdings || []).filter((h) => !rmH.has(h.code));
    const buySellPlans = (state.buySellPlans || []).filter((p) => !rmH.has(p.code));
    const analyses = (state.analyses || []).filter((a) => !rmH.has(a.code));

    const wlMap = new Map();
    for (const w of state.watchlist || []) {
      if (!rmW.has(w.code) && !holdings.some((h) => h.code === w.code)) {
        wlMap.set(w.code, w);
      }
    }
    for (const w of customWl) {
      if (!rmW.has(w.code) && !holdings.some((h) => h.code === w.code)) {
        wlMap.set(w.code, w);
      }
    }
    const watchlist = [...wlMap.values()];

    return {
      ...state,
      holdings,
      buySellPlans,
      analyses,
      watchlist,
    };
  }

  function getActiveStockCodes(state) {
    const eff = applyState(state);
    if (!eff) return [];
    const seen = new Set();
    const out = [];
    for (const h of eff.holdings || []) {
      if (h.code && !seen.has(h.code)) {
        seen.add(h.code);
        out.push(h.code);
      }
    }
    for (const w of eff.watchlist || []) {
      if (w.code && !seen.has(w.code)) {
        seen.add(w.code);
        out.push(w.code);
      }
    }
    return out;
  }

  function getWatchlistCodes(state) {
    const eff = applyState(state);
    return (eff?.watchlist || []).map((w) => w.code).filter(Boolean);
  }

  function buildCodesParam(codes) {
    if (!IS_CLOUD) return '';
    return `codes=${encodeURIComponent((codes || []).join(','))}`;
  }

  // 云端独立大模型 API Key 管理：仅存在当前访客自己的浏览器 localStorage，绝不写入共享云端服务器
  const CLOUD_LLM_KEY = 'pat_user_llm_config';

  function getCloudLlmConfig() {
    const def = {
      staleThresholdSeconds: 90,
      layer2: { baseUrl: '', model: '', apiKey: '' },
      layer3: { baseUrl: '', model: '', apiKey: '' },
    };
    if (!IS_CLOUD) return null;
    const saved = readJson(CLOUD_LLM_KEY, null);
    if (!saved || typeof saved !== 'object') return def;
    return {
      staleThresholdSeconds: Number(saved.staleThresholdSeconds || 90),
      layer2: {
        baseUrl: String(saved.layer2?.baseUrl || '').trim(),
        model: String(saved.layer2?.model || '').trim(),
        apiKey: String(saved.layer2?.apiKey || '').trim(),
      },
      layer3: {
        baseUrl: String(saved.layer3?.baseUrl || '').trim(),
        model: String(saved.layer3?.model || '').trim(),
        apiKey: String(saved.layer3?.apiKey || '').trim(),
      },
    };
  }

  function saveCloudLlmConfig(patch) {
    if (!IS_CLOUD) return null;
    const cur = getCloudLlmConfig();
    const next = {
      staleThresholdSeconds: Math.max(10, Number(patch?.staleThresholdSeconds || cur.staleThresholdSeconds || 90)),
      layer2: {
        baseUrl: String(patch?.layer2?.baseUrl ?? cur.layer2.baseUrl).trim(),
        model: String(patch?.layer2?.model ?? cur.layer2.model).trim(),
        apiKey: patch?.layer2?.clearApiKey
          ? ''
          : String(patch?.layer2?.apiKey || '').trim() || cur.layer2.apiKey,
      },
      layer3: {
        baseUrl: String(patch?.layer3?.baseUrl ?? cur.layer3.baseUrl).trim(),
        model: String(patch?.layer3?.model ?? cur.layer3.model).trim(),
        apiKey: patch?.layer3?.clearApiKey
          ? ''
          : String(patch?.layer3?.apiKey || '').trim() || cur.layer3.apiKey,
      },
    };
    writeJson(CLOUD_LLM_KEY, next);
    return next;
  }

  function clearCloudLlmConfig() {
    if (!IS_CLOUD) return;
    try {
      localStorage.removeItem(CLOUD_LLM_KEY);
    } catch {}
  }

  function getActiveCloudLlmForRequest() {
    if (!IS_CLOUD) return null;
    const cfg = getCloudLlmConfig();
    if (!cfg) return null;
    if (cfg.layer3.apiKey && cfg.layer3.baseUrl) {
      return {
        layer: 'Layer 3 (个人浏览器 Key)',
        baseUrl: cfg.layer3.baseUrl,
        model: cfg.layer3.model || 'gemini-2.5-pro',
        apiKey: cfg.layer3.apiKey,
      };
    }
    if (cfg.layer2.apiKey && cfg.layer2.baseUrl) {
      return {
        layer: 'Layer 2 (个人浏览器 Key)',
        baseUrl: cfg.layer2.baseUrl,
        model: cfg.layer2.model || 'gemini-2.5-flash',
        apiKey: cfg.layer2.apiKey,
      };
    }
    return null;
  }

  window.PatSync = {
    IS_CLOUD,
    readJson,
    writeJson,
    getRemovedHoldings,
    getRemovedWatchlist,
    getLocalWatchlist,
    removeHolding,
    addWatchlist,
    removeWatchlist,
    applyState,
    getActiveStockCodes,
    getWatchlistCodes,
    buildCodesParam,
    getCloudLlmConfig,
    saveCloudLlmConfig,
    clearCloudLlmConfig,
    getActiveCloudLlmForRequest,
  };
})();
