let appState = null;
let intradaySuggestItems = [];
let latestHomeRadar = null;
let autoTimer = null;
let countdownTimer = null;
let nextRefreshSec = 3;
let isRefreshing = false;
let cooldownInterval = null;
const alertedKeys = new Set();

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function fmtMoney(v) {
  const num = Number(v || 0);
  return num.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtSigned(v, suffix = '') {
  const num = Number(v || 0);
  const sign = num > 0 ? '+' : '';
  return `${sign}${fmtMoney(num)}${suffix}`;
}

function colorClass(v) {
  const num = Number(v || 0);
  if (num > 0) return 'up';
  if (num < 0) return 'down';
  return '';
}

function showToast(title, body, high = false) {
  const box = document.getElementById('toastContainer');
  const el = document.createElement('div');
  el.className = `toast ${high ? 'high' : ''}`;
  el.innerHTML = `<strong>${title}</strong><div style="margin-top:4px;color:#cbd5e1">${body}</div>`;
  box.appendChild(el);
  setTimeout(() => el.remove(), 6500);

  if (window.Notification && Notification.permission === 'granted') {
    try {
      new Notification(title, { body });
    } catch {}
  }
}

let preMarketReportCache = null;
let scorecardCache = null;

function activateTab(tabName) {
  const btn = document.querySelector(`#mainTabs .tab[data-tab="${tabName}"]`);
  const panel = document.getElementById(`tab-${tabName}`);
  if (!btn || !panel) return;
  document.querySelectorAll('#mainTabs .tab[data-tab]').forEach((b) => b.classList.remove('active'));
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
  btn.classList.add('active');
  panel.classList.add('active');
  if (tabName === 'premarket' && !preMarketReportCache) {
    loadPreMarketReport(false);
  }
  if (tabName === 'review' && !scorecardCache) {
    loadSignalScorecard(false);
  }
}

function setupTabs() {
  document.querySelectorAll('#mainTabs .tab[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => activateTab(btn.dataset.tab));
  });
}

function badgeToneCls(tone) {
  return `badge ${tone === 'ok' ? 'badge-ok' : tone === 'danger' ? 'badge-danger' : tone === 'warn' ? 'badge-warn' : 'badge-info'}`;
}

function renderPreMarketTab(report) {
  preMarketReportCache = report;
  const env = report.macroEnv || {};
  const tv = env.turnover || {};
  const sent = env.sentiment || {};
  const idx = env.indices || {};

  const titleEl = document.getElementById('pmTitle');
  if (titleEl) {
    titleEl.textContent = `🌅 ${report.targetLabel || '每日盘前多维推演'}（基准收盘日：${report.refTradeDate || '--'}）`;
  }

  const macroBox = document.getElementById('premarketMacroBox');
  if (macroBox) {
    const tvVal = tv.hasRealAmount ? `${(tv.totalYi / 10000).toFixed(2)} 万亿` : `${tv.changePct >= 0 ? '+' : ''}${tv.changePct}%`;
    const tvSub = tv.hasRealAmount
      ? `前日 ${tv.totalYi.toFixed(0)} 亿 · 较前日 ${tv.deltaYi >= 0 ? '+' : ''}${tv.deltaYi.toFixed(0)} 亿 (${tv.changePct >= 0 ? '+' : ''}${tv.changePct}%) · 5日均量比 ${tv.vsMa5Ratio}`
      : `两市量能变化：${tv.label || '--'}`;
    const idxLine = [idx.sh, idx.sz, idx.cy]
      .filter(Boolean)
      .map((x) => `${x.name.slice(0, 2)} ${x.close} (${x.changePct >= 0 ? '+' : ''}${x.changePct}%·${x.trendLabel})`)
      .join(' ｜ ');
    const hotStr = (sent.hotSectors || []).length
      ? sent.hotSectors.map((s) => `${s.name}(${s.count})`).join(' · ')
      : '暂无集中热点';

    macroBox.innerHTML = `
      <div class="pm-macro-top">
        <div>
          <span class="${badgeToneCls(env.regimeTone)}" style="font-size:13px;padding:4px 10px">${env.regimeLabel || '--'}</span>
          <span class="muted" style="margin-left:8px;font-size:12px">大盘综合环境得分：<strong>${env.score ?? '--'} / 100</strong></span>
        </div>
        <div class="muted" style="font-size:12px">生成于 ${new Date(report.generatedAt).toLocaleTimeString('zh-CN')}</div>
      </div>
      <div class="pm-kpi-grid">
        <div class="pm-kpi">
          <div class="pm-kpi-label">前一日两市成交额与量能</div>
          <div class="pm-kpi-val ${tv.changePct >= 0 ? 'up' : 'down'}">${tvVal}</div>
          <div class="pm-kpi-sub">${tvSub}</div>
        </div>
        <div class="pm-kpi">
          <div class="pm-kpi-label">前一日全市场情绪温度</div>
          <div class="pm-kpi-val">${sent.label || '--'}</div>
          <div class="pm-kpi-sub">涨停 <strong class="up">${sent.limitUpCount ?? '--'}</strong> · 跌停 <strong class="down">${sent.limitDownCount ?? '--'}</strong> · 炸板率 <strong>${sent.blownRatePct ?? '--'}%</strong> · 最高 ${sent.maxBoardHeight ?? '--'} 板</div>
        </div>
        <div class="pm-kpi">
          <div class="pm-kpi-label">核心指数技术位置</div>
          <div class="pm-kpi-val" style="font-size:14px">${idx.sh ? `上证 ${idx.sh.close} (${idx.sh.trendLabel})` : '--'}</div>
          <div class="pm-kpi-sub">${idxLine || '--'}</div>
        </div>
        <div class="pm-kpi">
          <div class="pm-kpi-label">昨日资金主线热点</div>
          <div class="pm-kpi-val" style="font-size:14px">${sent.hotSectors?.[0]?.name || '轮动分散'}</div>
          <div class="pm-kpi-sub">${hotStr}</div>
        </div>
      </div>
      <div class="pm-drivers">
        <div>
          <strong style="color:#7dd3fc">📊 次日走势推演与做 T 总方针</strong>
          <div style="margin-top:3px">• <strong>推演判断</strong>：${env.nextDayExpectation || '--'}</div>
          <div>• <strong>总操作纪律</strong>：${env.tGuidance || '--'}</div>
        </div>
        <div>
          <strong style="color:#fcd34d">🔍 大盘定调量化依据</strong>
          ${(env.drivers || []).map((d) => `<div>• ${d}</div>`).join('')}
        </div>
      </div>
    `;
  }

  const grid = document.getElementById('premarketPlansGrid');
  if (!grid) return;
  const plans = report.plans || [];
  if (!plans.length) {
    grid.innerHTML = '<div class="card muted">暂无持仓或自选股可推演</div>';
    return;
  }

  grid.innerHTML = plans
    .map((p) => {
      const biasBadge = badgeToneCls(p.biasTone === 'sell' ? 'danger' : p.biasTone === 'buy' ? 'ok' : p.biasTone === 'warn' ? 'warn' : 'info');
      return `<div class="pm-card ${!p.allowForwardT ? 'risk-lock' : ''}">
        <div class="pm-card-head">
          <div>
            <strong style="font-size:15px">${p.name}</strong>
            <span class="muted" style="margin-left:4px">${p.code}</span>
            ${p.focusT ? '<span class="badge badge-warn" style="margin-left:6px;font-size:10.5px">重点做T</span>' : ''}
            <div class="muted" style="font-size:11.5px;margin-top:2px">基准昨收 ${p.refClose.toFixed(2)}（${p.refDate || '--'}）· 预期日波幅(ATR) ${p.expectedAmpPct}% · 建议 ${p.suggestShares} 股</div>
          </div>
          <span class="${biasBadge}">${p.biasLabel}</span>
        </div>

        <div class="pm-zones">
          <div class="pm-zone-box">
            <span class="muted">反T参考卖区</span>
            <strong class="up">${p.zones.sellZoneLow.toFixed(2)}~${p.zones.sellZoneHigh.toFixed(2)}</strong>
          </div>
          <div class="pm-zone-box">
            <span class="muted">${p.allowForwardT ? '正T/接回买区' : '仅回补区(禁正T)'}</span>
            <strong class="down">${p.zones.buyZoneLow.toFixed(2)}~${p.zones.buyZoneHigh.toFixed(2)}</strong>
          </div>
          <div class="pm-zone-box">
            <span class="muted">防守止损线</span>
            <strong style="color:#fcd34d">${p.zones.defenseStop.toFixed(2)}</strong>
          </div>
          <div class="pm-zone-box">
            <span class="muted">扣费预估净赚</span>
            <strong class="${p.estNetProfit > 0 ? 'up' : 'down'}">${p.estNetProfit >= 0 ? '+' : ''}${p.estNetProfit.toFixed(2)}元</strong>
          </div>
        </div>

        <div class="pm-dims">
          ${(p.dimensions || [])
            .map(
              (d) => `<div class="pm-dim">
                <div class="muted" style="font-size:10.5px">${d.name}</div>
                <div style="margin-top:1px">${d.text}</div>
              </div>`
            )
            .join('')}
        </div>

        <div class="pm-scenarios">
          ${(p.scenarios || [])
            .map(
              (sc) => `<div class="pm-sc ${sc.tone}">
                <div class="pm-sc-head"><span>${sc.title}</span><span>${sc.zone}</span></div>
                <div>${sc.action}</div>
              </div>`
            )
            .join('')}
        </div>

        <div style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;margin-top:2px">
          <button type="button" class="btn btn-ghost btn-sm" onclick="fillCalcFromPreMarket('${p.code}', ${p.zones.sellZoneLow}, ${p.zones.buyZoneHigh}, ${p.suggestShares})">🧮 填入做T测算器</button>
          <a href="/f10.html?code=${p.code}" class="btn btn-ghost btn-sm" style="text-decoration:none">🏢 查 F10</a>
          <a href="/kline.html?code=${p.code}" class="btn btn-primary btn-sm" style="text-decoration:none">⚡ 进分时盯盘</a>
        </div>
      </div>`;
    })
    .join('');
}

window.fillCalcFromPreMarket = async (code, sellPrice, buyPrice, shares) => {
  activateTab('tbacktest');
  const sel = document.getElementById('tCalcCode');
  const shInput = document.getElementById('tCalcShares');
  const sellInput = document.getElementById('tCalcSell');
  const buyInput = document.getElementById('tCalcBuy');
  if (sel) sel.value = code;
  if (shInput) shInput.value = shares || 300;
  if (sellInput) sellInput.value = Number(sellPrice).toFixed(2);
  if (buyInput) buyInput.value = Number(buyPrice).toFixed(2);
  syncShareChipActive();
  await runTCalc();
  showToast('已填入盘前参考区间', `${code} 卖 ${Number(sellPrice).toFixed(2)} / 买 ${Number(buyPrice).toFixed(2)}（${shares}股）`);
};

function renderSignalScorecard(sc) {
  scorecardCache = sc;
  const kpiBox = document.getElementById('scorecardSummaryKpis');
  const tblBox = document.getElementById('scorecardTableWrap');
  if (kpiBox) {
    kpiBox.innerHTML = `
      <div class="pm-kpi">
        <div class="pm-kpi-label">近 5～10 日实战信号总数</div>
        <div class="pm-kpi-val">${sc.totalSignals} 次</div>
        <div class="pm-kpi-sub">覆盖 ${sc.stockCount} 只持仓标的</div>
      </div>
      <div class="pm-kpi">
        <div class="pm-kpi-label">发出后 30 分钟命中率</div>
        <div class="pm-kpi-val ${sc.overallWinRate30mPct >= 55 ? 'up' : 'down'}">${sc.overallWinRate30mPct ?? '--'}%</div>
        <div class="pm-kpi-sub">收盘同口径命中率 ${sc.overallWinRateClosePct ?? '--'}%</div>
      </div>
      <div class="pm-kpi">
        <div class="pm-kpi-label">按信号做 T 扣费累计净赚</div>
        <div class="pm-kpi-val ${colorClass(sc.totalNetPnl)}">${fmtSigned(sc.totalNetPnl, ' 元')}</div>
        <div class="pm-kpi-sub">已扣万 2.5（最低 5 元佣金）+ 印花税</div>
      </div>
      <div class="pm-kpi">
        <div class="pm-kpi-label">胜率筛选建议</div>
        <div class="pm-kpi-val" style="font-size:13px">${sc.stopTCodes?.length ? `🚫 建议停T ${sc.stopTCodes.length} 只` : '✅ 暂无明显拖后腿标的'}</div>
        <div class="pm-kpi-sub">${sc.stopTCodes?.length ? sc.stopTCodes.join('、') : (sc.recommendedCodes?.length ? `优先做T：${sc.recommendedCodes.slice(0, 3).join('、')}` : '继续观察')}</div>
      </div>
    `;
  }
  if (tblBox) {
    const rows = (sc.items || [])
      .map(
        (it) => `<tr>
          <td><strong>${it.name}</strong> <span class="muted">${it.code}</span></td>
          <td>${it.daysEvaluated} 日</td>
          <td>${it.signalCount} 次（卖${it.sellCount}/买${it.buyCount}）</td>
          <td class="${it.winRate30mPct >= 60 ? 'up' : it.winRate30mPct != null && it.winRate30mPct < 45 ? 'down' : ''}"><strong>${it.winRate30mPct != null ? `${it.winRate30mPct}%` : '--'}</strong> (${it.hit30m}/${it.signalCount})</td>
          <td>${it.winRateClosePct != null ? `${it.winRateClosePct}%` : '--'}</td>
          <td class="${colorClass(it.totalEstNetPnl)}"><strong>${fmtSigned(it.totalEstNetPnl, ' 元')}</strong></td>
          <td><span class="${badgeToneCls(it.verdictTone)}">${it.verdict}</span></td>
        </tr>`
      )
      .join('');
    tblBox.innerHTML = `
      <table class="data-table">
        <thead>
          <tr>
            <th>标的</th>
            <th>回放天数</th>
            <th>实战信号数</th>
            <th>30分钟命中率</th>
            <th>收盘胜率</th>
            <th>扣费净收益估算</th>
            <th>系统淘汰/保留判定</th>
          </tr>
        </thead>
        <tbody>${rows || '<tr><td colspan="7" class="muted">暂无可评估持仓</td></tr>'}</tbody>
      </table>
    `;
  }
}

function getCloudCodesQuery(stateObj = appState, refreshFlag = false) {
  const parts = [];
  if (refreshFlag) parts.push('refresh=1');
  if (window.PatSync?.IS_CLOUD && stateObj) {
    const codes = window.PatSync.getActiveStockCodes(stateObj);
    parts.push(`codes=${encodeURIComponent(codes.join(','))}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

async function loadSignalScorecard(forceRefresh = false) {
  const btn = document.getElementById('btnRefreshScorecard');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '回放核算中...';
  }
  try {
    if (!appState) appState = window.PatSync ? window.PatSync.applyState(await api('/api/state')) : await api('/api/state');
    const sc = await api(`/api/review/scorecard${getCloudCodesQuery(appState, forceRefresh)}`);
    renderSignalScorecard(sc);
    if (forceRefresh) {
      showToast('信号胜率成绩单已更新', `共核验 ${sc.totalSignals} 个分时信号，30分钟命中率 ${sc.overallWinRate30mPct ?? '--'}%。`);
    }
  } catch (err) {
    const tblBox = document.getElementById('scorecardTableWrap');
    if (tblBox) tblBox.innerHTML = `<div class="up" style="padding:10px">❌ 信号胜率核算失败：${err.message}</div>`;
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '🔄 刷新信号胜率';
    }
  }
}

async function loadPreMarketReport(forceRefresh = false) {
  const btn = document.getElementById('btnRefreshPremarket');
  const macroBox = document.getElementById('premarketMacroBox');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '正在拉取大盘量能、情绪与个股 F10...';
  }
  try {
    if (!appState) appState = window.PatSync ? window.PatSync.applyState(await api('/api/state')) : await api('/api/state');
    const report = await api(`/api/premarket${getCloudCodesQuery(appState, forceRefresh)}`);
    renderPreMarketTab(report);
    if (forceRefresh) {
      showToast('盘前推演已更新', `基于 ${report.refTradeDate} 收盘数据，大盘定调：${report.macroEnv?.regimeLabel || ''}`);
    }
  } catch (err) {
    if (macroBox) {
      macroBox.innerHTML = `<div class="up" style="padding:12px">❌ 盘前推演加载失败：${err.message}</div>`;
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '🔄 刷新大盘量能与盘前推演';
    }
  }
}

function populateSelects(state) {
  const stockSelectIds = ['tCalcCode', 'btCode', 'dcCode', 'planCode', 'heCode'];
  const merged = [...(state.holdings || [])];
  for (const w of state.watchlist || []) {
    if (!merged.some((h) => h.code === w.code)) {
      merged.push({ code: w.code, name: w.name || w.code, shares: 300, isWatchlist: true });
    }
  }
  for (const id of stockSelectIds) {
    const sel = document.getElementById(id);
    if (!sel) continue;
    const prev = sel.value;
    sel.innerHTML = merged
      .map((h) => `<option value="${h.code}">${h.name} (${h.code}) · ${h.isWatchlist ? '自选' : `${h.shares}股`}</option>`)
      .join('');
    if (prev && merged.some((h) => h.code === prev)) sel.value = prev;
    else if ((id === 'tCalcCode' || id === 'btCode') && merged.some((h) => h.code === '000001')) sel.value = '000001';
    else if (id === 'dcCode' && merged.some((h) => h.code === '601318')) sel.value = '601318';
    else if (merged[0]) sel.value = merged[0].code;
  }

  for (const id of ['scenarioSelect', 'btScenario']) {
    const sel = document.getElementById(id);
    const prev = id === 'scenarioSelect' ? state.simulation.scenarioId : sel.value || state.simulation.scenarioId;
    sel.innerHTML = state.simulation.scenarios
      .map((s) => `<option value="${s.id}">${s.name}</option>`)
      .join('');
    sel.value = prev;
  }
}

function renderOverview(state) {
  const s = state.summary;
  const kpis = [
    { label: '账户总资产', value: `¥${fmtMoney(s.totalAssets)}`, sub: `股票 ${s.stockPct}% · 现金 ${s.cashPct}%`, cls: '' },
    { label: '可用现金（主动权缓冲）', value: `¥${fmtMoney(s.cash)}`, sub: '建议继续保留现金，不盲目补仓', cls: '' },
    { label: '持仓浮亏 / 浮盈', value: fmtSigned(s.totalHoldingPnl, ' 元'), sub: `收益率 ${fmtSigned(s.totalHoldingPnlPct, '%')}`, cls: colorClass(s.totalHoldingPnl) },
    { label: '含此前落袋 1 万的累计净盈亏', value: fmtSigned(s.netAccountPnl, ' 元'), sub: `历史已落袋 +¥${fmtMoney(s.realizedProfitBefore)}`, cls: colorClass(s.netAccountPnl) },
  ];
  document.getElementById('summaryKpis').innerHTML = kpis
    .map(
      (k) => `<div class="kpi-card">
        <div class="kpi-label">${k.label}</div>
        <div class="kpi-value ${k.cls}">${k.value}</div>
        <div class="kpi-sub">${k.sub}</div>
      </div>`
    )
    .join('');

  const m = state.marketContext;
  const isLive = state.simulation.dataMode === 'live';
  const thPrice = document.getElementById('thCurrentPrice');
  if (thPrice) thPrice.textContent = isLive ? '最新现价' : '模拟现价';
  document.getElementById('marketBar').textContent = `${m.indexName} ${m.indexChangePct >= 0 ? '+' : ''}${m.indexChangePct}% · 上涨 ${m.upCount} / 下跌 ${m.downCount} · 两市成交 ${m.turnoverBn} 亿 · ${isLive ? '行情时间' : '模拟时间'} ${state.simulation.barTime}`;

  document.getElementById('holdingsTableBody').innerHTML = state.holdings
    .map(
      (h) => `<tr>
        <td><strong>${h.name}</strong> <span class="muted">${h.code}</span></td>
        <td>${h.shares} / ${h.availableShares}</td>
        <td>${h.costPrice.toFixed(3)}</td>
        <td><strong>${h.currentPrice.toFixed(3)}</strong></td>
        <td>¥${fmtMoney(h.marketValue)} <span class="muted">(${h.positionPct}%)</span></td>
        <td class="${colorClass(h.pnl)}"><strong>${fmtSigned(h.pnl)}</strong> (${fmtSigned(h.pnlPct, '%')})</td>
        <td>${h.lossContributionPct > 0 ? `<span class="badge ${h.lossContributionPct > 20 ? 'badge-danger' : 'badge-warn'}">${h.lossContributionPct}%</span>` : '<span class="muted">—</span>'}</td>
        <td>${h.breakEvenRisePct > 0 ? `+${h.breakEvenRisePct}%` : '<span class="badge badge-ok">已盈利</span>'}</td>
        <td class="muted">${h.strategyHint}</td>
      </tr>`
    )
    .join('');
}

function renderMonitor(state) {
  const rs = state.routingStats;
  const totalCalls = rs.layer1Count + rs.layer2Count + rs.layer3Count + rs.blockedStaleCount;
  const savePct = totalCalls > 0 ? Math.round((rs.layer1Count / totalCalls) * 100) : 0;

  document.getElementById('routingKpis').innerHTML = [
    { label: 'Layer 1 本地规则拦截（0 成本）', value: `${rs.layer1Count} 次`, sub: `节省约 ${savePct}% 大模型调用` },
    { label: 'Layer 2 轻量模型分流', value: `${rs.layer2Count} 次`, sub: state.routerConfig.layer2.hasApiKey ? '实时 API 模式' : '本地高保真模拟' },
    { label: 'Layer 3 强模型复核', value: `${rs.layer3Count} 次`, sub: state.routerConfig.layer3.hasApiKey ? '实时 API 模式' : '本地高保真模拟' },
    { label: '预估累计 API 成本', value: `¥${fmtMoney(rs.estTotalCostYuan)}`, sub: `过期拦截 ${rs.blockedStaleCount} 次` },
  ]
    .map(
      (k) => `<div class="kpi-card">
        <div class="kpi-label">${k.label}</div>
        <div class="kpi-value">${k.value}</div>
        <div class="kpi-sub">${k.sub}</div>
      </div>`
    )
    .join('');

  document.getElementById('signalsGrid').innerHTML = state.analyses
    .map((a) => {
      const badgeCls =
        a.signalType === 'RISK_WARNING'
          ? 'badge-danger'
          : a.signalType === 'WATCH'
            ? 'badge-info'
            : 'badge-warn';
      return `<div class="signal-item">
        <div class="signal-top">
          <div>
            <strong>${a.name}</strong> <span class="muted">${a.code}</span>
            <span class="${colorClass(a.changePct)}" style="margin-left:6px;font-weight:700">${a.price.toFixed(3)} (${fmtSigned(a.changePct, '%')})</span>
          </div>
          <span class="badge ${badgeCls}">${a.signalLabel}</span>
        </div>
        <div class="muted" style="margin-bottom:4px">
          参考分 <strong>${a.scores.total}/100</strong> · VWAP ${a.vwap.toFixed(3)} (${fmtSigned(a.vwapDevPct, '%')}) · 量比 ${a.volumeRatio} · RSI ${a.rsi} · ${a.volumePriceTag}
        </div>
        <div style="font-size:12px;margin-bottom:3px">判断依据：${a.rationale}</div>
        <div style="font-size:12px;color:#fcd34d">失效条件：${a.invalidation}</div>
      </div>`;
    })
    .join('');

  if (!state.routingEvents.length) {
    document.getElementById('routingFeed').innerHTML = '<div class="muted">点击顶部「推进 5 分钟」或切换情景，立即查看 C 方案三层分流结果。</div>';
  } else {
    document.getElementById('routingFeed').innerHTML = state.routingEvents
      .map((e) => {
        const layerBadge =
          e.layer === 'LAYER_3_STRONG'
            ? '<span class="badge badge-danger">Layer 3 强模型</span>'
            : e.layer === 'LAYER_2_LIGHT'
              ? '<span class="badge badge-warn">Layer 2 轻量模型</span>'
              : '<span class="badge badge-danger">行情过期拦截</span>';
        return `<div class="event-item">
          <div class="signal-top">
            <div><strong>${e.name}</strong> <span class="muted">${e.barTime} · ${e.price.toFixed(3)}</span></div>
            ${layerBadge}
          </div>
          <div class="muted" style="margin-bottom:4px">分流原因：${e.routeReason}</div>
          <div style="font-size:13px">${e.aiSummary}</div>
        </div>`;
      })
      .join('');
  }
}

function renderDiscipline(state) {
  if (!document.getElementById('attributionPanel')) return;
  const att = state.attribution;
  document.getElementById('attributionPanel').innerHTML = `
    <div class="kpi-grid" style="margin-bottom:10px">
      <div class="kpi-card">
        <div class="kpi-label">纪律执行率（已标注）</div>
        <div class="kpi-value">${att.complianceRatePct}%</div>
        <div class="kpi-sub">标签覆盖率 ${att.tagCoveragePct}%</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">计划外违规成本（修正口径）</div>
        <div class="kpi-value ${colorClass(att.costOfIndiscipline)}">${fmtSigned(att.costOfIndiscipline, ' 元')}</div>
        <div class="kpi-sub">计划内 ${fmtSigned(att.groups.planned.pnl)} · 未标注单列 ${fmtSigned(att.groups.untagged.pnl)}</div>
      </div>
    </div>
    <div class="muted">${att.note}（含计划外撤单/未成交 ${att.cancelledOrUnfilledUnplanned} 笔）</div>
  `;

  document.getElementById('plansList').innerHTML = state.plans
    .map(
      (p) => `<div class="plan-item">
        <div class="signal-top">
          <div><strong>${p.name} (${p.code})</strong> · 上限 ${p.maxShares} 股</div>
          <button class="btn btn-ghost btn-sm" onclick="deletePlan('${p.id}')">删除</button>
        </div>
        <div style="font-size:12px">触发：${p.triggerCondition}</div>
        <div style="font-size:12px;color:#fcd34d">失效：${p.invalidationCondition || '—'}</div>
        <div class="muted">盘前保存时间：${p.createdAt}</div>
      </div>`
    )
    .join('');

  const passDays = state.challenge10Days.filter((r) => r.completed && r.unplannedOrderCount === 0).length;
  document.getElementById('challengeScore').textContent = `达标 ${passDays} / 10 天`;
  document.getElementById('challengeBody').innerHTML = state.challenge10Days
    .map(
      (r) => `<tr>
        <td>第 ${String(r.day).padStart(2, '0')} 天</td>
        <td><input id="ch_date_${r.day}" class="input-sm" style="width:105px" value="${r.date || ''}" placeholder="12月30日" /></td>
        <td><input id="ch_trig_${r.day}" class="input-sm" style="width:170px" value="${r.triggerEvent || ''}" placeholder="怕卖飞/急着回本" /></td>
        <td><input id="ch_act_${r.day}" class="input-sm" style="width:160px" value="${r.myAction || ''}" placeholder="离屏10分钟/仅模拟" /></td>
        <td><input id="ch_cnt_${r.day}" type="number" min="0" class="input-sm" style="width:70px" value="${r.unplannedOrderCount}" /></td>
        <td><input id="ch_next_${r.day}" class="input-sm" style="width:160px" value="${r.nextDayChange || ''}" placeholder="明天改一件事" /></td>
        <td><button class="btn btn-primary btn-sm" onclick="saveChallengeDay(${r.day})">保存</button></td>
      </tr>`
    )
    .join('');
}

function renderSync(state) {
  document.getElementById('heCash').value = state.summary.cash;
  const code = document.getElementById('heCode').value || state.holdings[0].code;
  const h = state.holdings.find((x) => x.code === code);
  if (h) {
    document.getElementById('heShares').value = h.shares;
    document.getElementById('heCost').value = h.costPrice;
  }

  document.getElementById('journalBody').innerHTML = state.journal
    .map(
      (j) => `<tr>
        <td>${j.date}</td>
        <td><strong>${j.name}</strong> <span class="muted">${j.code}</span></td>
        <td>${j.side === 'sell' ? '<span class="down">卖出</span>' : '<span class="up">买入</span>'} · <span class="muted">${j.status}</span></td>
        <td>${j.price} × ${j.shares}</td>
        <td>¥${fmtMoney(j.fee)}</td>
        <td class="${colorClass(j.pnl)}">${fmtSigned(j.pnl)}</td>
        <td>
          <select class="input-sm" onchange="retagJournal('${j.id}', this.value)">
            <option value="planned" ${j.planTag === 'planned' ? 'selected' : ''}>计划内</option>
            <option value="unplanned" ${j.planTag === 'unplanned' ? 'selected' : ''}>计划外</option>
            <option value="untagged" ${j.planTag === 'untagged' ? 'selected' : ''}>未标注</option>
          </select>
        </td>
        <td class="muted">${j.note || j.dealNo}</td>
      </tr>`
    )
    .join('');
}

function renderSettings(state) {
  const f = state.feeConfig;
  document.getElementById('setCommRate').value = f.commissionRate;
  document.getElementById('setMinComm').value = f.minCommission;
  document.getElementById('setStamp').value = f.stampTaxRate;
  document.getElementById('setTransfer').value = f.transferFeeRate;
  document.getElementById('setSlippage').value = f.slippageBps;

  const isCloud = Boolean(window.PatSync?.IS_CLOUD);
  const cloudNotice = document.getElementById('cloudLlmNotice');
  if (cloudNotice) cloudNotice.style.display = isCloud ? 'block' : 'none';

  const rc = isCloud
    ? (() => {
        const c = window.PatSync.getCloudLlmConfig();
        return {
          staleThresholdSeconds: c.staleThresholdSeconds,
          layer2: { baseUrl: c.layer2.baseUrl, model: c.layer2.model, hasApiKey: Boolean(c.layer2.apiKey) },
          layer3: { baseUrl: c.layer3.baseUrl, model: c.layer3.model, hasApiKey: Boolean(c.layer3.apiKey) },
        };
      })()
    : state.routerConfig;

  document.getElementById('setStaleSec').value = rc.staleThresholdSeconds;
  document.getElementById('setL2Url').value = rc.layer2.baseUrl || '';
  document.getElementById('setL2Model').value = rc.layer2.model || '';
  document.getElementById('setL3Url').value = rc.layer3.baseUrl || '';
  document.getElementById('setL3Model').value = rc.layer3.model || '';
  const modeBadge = document.getElementById('llmModeBadge');
  if (modeBadge) {
    const hasLive = rc.layer2.hasApiKey || rc.layer3.hasApiKey;
    modeBadge.className = `badge ${hasLive ? 'badge-ok' : 'badge-info'}`;
    modeBadge.textContent = hasLive
      ? `已接入实盘 API${isCloud ? '（仅本浏览器）' : ''}（L2:${rc.layer2.hasApiKey ? '✓' : '未配'} · L3:${rc.layer3.hasApiKey ? '✓' : '未配'}）`
      : isCloud
        ? '未绑定个人 Key（仅本浏览器生效）'
        : '内置免费本地引擎（0 费用）';
  }
}

const LLM_PRESETS = {
  gemini: {
    name: 'Google Gemini (OpenAI 兼容接口)',
    l2Url: 'https://generativelanguage.googleapis.com/v1beta/openai',
    l2Model: 'gemini-2.5-flash',
    l3Url: 'https://generativelanguage.googleapis.com/v1beta/openai',
    l3Model: 'gemini-2.5-pro',
  },
  openai: {
    name: 'OpenAI GPT',
    l2Url: 'https://api.openai.com/v1',
    l2Model: 'gpt-4o-mini',
    l3Url: 'https://api.openai.com/v1',
    l3Model: 'gpt-4.1',
  },
  openrouter: {
    name: 'OpenRouter（一 Key 通调 GPT / Gemini）',
    l2Url: 'https://openrouter.ai/api/v1',
    l2Model: 'google/gemini-2.5-flash',
    l3Url: 'https://openrouter.ai/api/v1',
    l3Model: 'openai/gpt-4.1',
  },
  deepseek: {
    name: 'DeepSeek',
    l2Url: 'https://api.deepseek.com/v1',
    l2Model: 'deepseek-chat',
    l3Url: 'https://api.deepseek.com/v1',
    l3Model: 'deepseek-reasoner',
  },
  qwen: {
    name: '通义千问 Qwen',
    l2Url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    l2Model: 'qwen-turbo',
    l3Url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    l3Model: 'qwen-max',
  },
  glm: {
    name: '智谱 GLM',
    l2Url: 'https://open.bigmodel.cn/api/paas/v4',
    l2Model: 'glm-4-flash',
    l3Url: 'https://open.bigmodel.cn/api/paas/v4',
    l3Model: 'glm-4-plus',
  },
};

window.applyLlmPreset = (key) => {
  const p = LLM_PRESETS[key];
  if (!p) return;
  document.getElementById('setL2Url').value = p.l2Url;
  document.getElementById('setL2Model').value = p.l2Model;
  document.getElementById('setL3Url').value = p.l3Url;
  document.getElementById('setL3Model').value = p.l3Model;
  const out = document.getElementById('llmTestResult');
  if (out) out.textContent = `已填入 ${p.name} 接口地址与模型名，粘贴你的 API Key 后点击「保存」或「测试连接」即可。`;
};

function renderBuySell(state) {
  const plans = state.buySellPlans || [];
  const sellCnt = plans.filter((p) => p.action === 'SELL_NOW').length;
  const buyCnt = plans.filter((p) => p.action === 'BUY_NOW').length;
  const prepCnt = plans.filter((p) => p.action === 'SELL_PREPARE' || p.action === 'BUY_PREPARE').length;
  const defendOrWaitCnt = plans.length - sellCnt - buyCnt - prepCnt;

  document.getElementById('buySellSummaryKpis').innerHTML = [
    { label: '🔴 明确卖点（共振 ≥ 65 分）', value: `${sellCnt} 只`, sub: '宁缺毋滥，多因子共振触发', cls: sellCnt > 0 ? 'up' : '' },
    { label: '🟢 明确买点（共振 ≥ 65 分）', value: `${buyCnt} 只`, sub: '已通过防接飞刀与空头门禁', cls: buyCnt > 0 ? 'down' : '' },
    { label: '🟡 临近观察区（52~64 分）', value: `${prepCnt} 只`, sub: '接近边界，盯紧分时确认', cls: prepCnt > 0 ? 'warn' : '' },
    { label: '⚪ 观望 / 弱势防守', value: `${defendOrWaitCnt} 只`, sub: '区间中游或空头压制，先管住手', cls: '' },
  ]
    .map(
      (k) => `<div class="kpi-card">
        <div class="kpi-label">${k.label}</div>
        <div class="kpi-value ${k.cls}">${k.value}</div>
        <div class="kpi-sub">${k.sub}</div>
      </div>`
    )
    .join('');

  const klineReady = plans.filter((p) => p.klineCount >= 20).length;
  document.getElementById('buySellMeta').textContent =
    klineReady === plans.length
      ? `v2 多因子共振引擎已就绪：全部 ${plans.length} 只持仓已接入 60 日真实日线 + 实时分时均价 VWAP + 4 大体制分类（≥65分才发明确买卖点，严控误报）。`
      : `当前有 ${klineReady}/${plans.length} 只已缓存 60 日真实日线，点击右侧「刷新真实行情 & 重算买卖点」补齐全部真实数据。`;

  document.getElementById('buySellCardsGrid').innerHTML = plans
    .map((p) => {
      const badgeCls =
        p.actionTone === 'sell'
          ? 'badge-danger'
          : p.actionTone === 'buy'
            ? 'badge-ok'
            : p.actionTone === 'warn'
              ? 'badge-warn'
              : 'badge-info';
      const buyZoneTitle =
        p.regime === 'DOWNTREND_WEAK'
          ? '🟢 仅限先卖后买回补区（禁主动补仓）'
          : '🟢 参考买入 / 低吸区间';
      return `<div class="bs-card tone-${p.actionTone} ${p.focusT ? 'focus' : ''}">
        <div class="bs-head">
          <div>
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              <strong style="font-size:16px">${p.name}</strong>
              <span class="muted">${p.code}</span>
              ${p.focusT ? '<span class="badge badge-warn">重点持仓</span>' : ''}
              <span class="badge badge-info">${p.regimeLabel || p.trendLabel}</span>
            </div>
            <div class="bs-price-row" style="margin-top:4px">
              <span class="bs-price ${colorClass(p.changePct)}">${p.currentPrice.toFixed(2)}</span>
              <span class="${colorClass(p.changePct)}" style="font-weight:700">${fmtSigned(p.changePct, '%')}</span>
              <span class="muted">均价 ${p.levels.vwap?.toFixed(2) ?? '--'} · 成本 ${p.costPrice.toFixed(3)}</span>
            </div>
          </div>
          <span class="badge ${badgeCls}">${p.actionLabel}</span>
        </div>

        <div class="score-bars">
          <div class="score-box">
            <div class="score-top"><span>卖出共振分（≥65触发）</span><strong class="${p.sellScore >= 65 ? 'up' : ''}">${p.sellScore} / 100</strong></div>
            <div class="bar-track"><div class="bar-fill-sell" style="width:${p.sellScore}%"></div></div>
          </div>
          <div class="score-box">
            <div class="score-top"><span>买入共振分（≥65触发）</span><strong class="${p.buyScore >= 65 ? 'down' : ''}">${p.buyScore} / 100</strong></div>
            <div class="bar-track"><div class="bar-fill-buy" style="width:${p.buyScore}%"></div></div>
          </div>
        </div>

        <div style="font-size:13px;font-weight:600;color:#f8fafc">${p.headline}</div>

        <div class="bs-zones">
          <div class="bs-zone sell-zone">
            <div class="bs-zone-label">🔴 参考卖出 / 减仓区间</div>
            <div class="bs-zone-val up">${p.levels.sellLow.toFixed(2)} ~ ${p.levels.sellHigh.toFixed(2)} 元</div>
            <div class="muted">距卖区 ${p.levels.distToResistPct > 0 ? `+${p.levels.distToResistPct}%` : '已进入卖区'} · 突破不追高 ${p.levels.breakoutCancel?.toFixed(2)}</div>
          </div>
          <div class="bs-zone buy-zone">
            <div class="bs-zone-label">${buyZoneTitle}</div>
            <div class="bs-zone-val down">${p.levels.buyLow.toFixed(2)} ~ ${p.levels.buyHigh.toFixed(2)} 元</div>
            <div class="muted">距买区 ${p.levels.distToSupportPct > 0 ? `-${p.levels.distToSupportPct}%` : '已进入买区'} · 止损防守 ${p.levels.stopLoss?.toFixed(2)}</div>
          </div>
        </div>

        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <div class="muted">
            建议 <strong>${p.suggestShares} 股</strong> · 区间一轮扣费（¥${fmtMoney(p.estFees)}）预计净赚
            <strong class="${colorClass(p.estNetProfit)}">${fmtSigned(p.estNetProfit, ' 元')}</strong>
          </div>
          <div style="display:flex;gap:6px">
            <a href="/kline.html?code=${p.code}" class="btn btn-primary btn-sm" style="text-decoration:none">🖥️ 全屏分时+K线</a>
          </div>
        </div>
        <div class="muted" style="margin-top:-4px">
          20日分位 ${p.levels.posIn20dPct}% · RSI ${p.levels.rsi} · KDJ.J ${p.levels.kdjJ} · 量比 ${p.levels.volumeRatio}
        </div>

        <ul class="bs-reasons">
          ${p.reasons.map((r) => `<li>• ${r}</li>`).join('')}
        </ul>

        <details class="factor-details">
          <summary>查看 5 因子透明打分依据（为什么是卖分 ${p.sellScore} / 买分 ${p.buyScore}）</summary>
          <div class="factor-grid">
            <div class="factor-col">
              <div style="font-weight:700;color:#fca5a5;margin-bottom:4px">卖出 5 因子</div>
              ${(p.sellFactors || []).map((f) => `<div class="factor-row"><span>${f.name}</span><strong>${f.score}/${f.max}</strong></div><div style="font-size:11px;color:#94a3b8;margin-bottom:3px">${f.detail}</div>`).join('')}
            </div>
            <div class="factor-col">
              <div style="font-weight:700;color:#86efac;margin-bottom:4px">买入 5 因子</div>
              ${(p.buyFactors || []).map((f) => `<div class="factor-row"><span>${f.name}</span><strong>${f.score}/${f.max}</strong></div><div style="font-size:11px;color:#94a3b8;margin-bottom:3px">${f.detail}</div>`).join('')}
            </div>
          </div>
        </details>

        <div class="bs-invalid">⚠️ 失效 / 防守条件：${p.invalidation}</div>
      </div>`;
    })
    .join('');
}

function renderAll(rawState) {
  const state = window.PatSync ? window.PatSync.applyState(rawState) : rawState;
  appState = state;
  populateSelects(state);

  const isLive = state.simulation.dataMode === 'live';
  document.getElementById('dataModeSelect').value = isLive ? 'live' : 'simulated';
  document.getElementById('scenarioSelect').classList.toggle('hidden', isLive);
  document.getElementById('btnStepSim').classList.toggle('hidden', isLive);
  document.getElementById('btnRefreshLive').classList.toggle('hidden', !isLive);

  const badge = document.getElementById('freshnessBadge');
  const banner = document.getElementById('staleBanner');
  const intervalSec = Number(document.getElementById('autoIntervalSelect')?.value || 0);
  const isClosedLive = isLive && state.simulation.marketSession?.isTrading === false;
  const autoTag = isClosedLive
    ? ''
    : intervalSec > 0
      ? ` · ${nextRefreshSec}s后刷新`
      : ' · 已暂停自动刷新';
  if (state.simulation.isStale) {
    badge.className = 'badge badge-danger';
    badge.textContent = `行情过期 (${state.simulation.quoteAgeSeconds}s) · 已暂停提醒`;
    banner.classList.remove('hidden');
  } else if (isLive) {
    const sess = state.simulation.marketSession?.label || '实时';
    const src = state.simulation.liveSource || '待拉取';
    const hhmmss = state.simulation.lastQuoteUpdatedAt
      ? new Date(state.simulation.lastQuoteUpdatedAt).toTimeString().slice(0, 8)
      : state.simulation.barTime;
    badge.className = 'badge badge-ok';
    badge.textContent = `实时(${src}) · ${sess} · ${hhmmss}${autoTag}`;
    banner.classList.add('hidden');
  } else {
    badge.className = 'badge badge-ok';
    badge.textContent = `模拟行情 · ${state.simulation.barTime}${autoTag}`;
    banner.classList.add('hidden');
  }

  renderBuySell(state);
  renderOverview(state);
  renderMonitor(state);
  renderDiscipline(state);
  renderSync(state);
  renderSettings(state);
}

function renderBacktestChart(results) {
  const width = 560;
  const height = 180;
  const pad = 24;
  const allEq = results.flatMap((r) => r.equityCurve.map((p) => p.equity));
  const minEq = Math.min(...allEq);
  const maxEq = Math.max(...allEq);
  const span = Math.max(1, maxEq - minEq);
  const colors = ['#94a3b8', '#f59e0b', '#3b82f6', '#ef4444'];

  const paths = results
    .map((r, idx) => {
      const pts = r.equityCurve
        .map((p, i) => {
          const x = pad + (i / Math.max(1, r.equityCurve.length - 1)) * (width - pad * 2);
          const y = height - pad - ((p.equity - minEq) / span) * (height - pad * 2);
          return `${x.toFixed(1)},${y.toFixed(1)}`;
        })
        .join(' ');
      return `<polyline fill="none" stroke="${colors[idx % colors.length]}" stroke-width="2" points="${pts}" />`;
    })
    .join('');

  const legend = results
    .map(
      (r, idx) =>
        `<span style="margin-right:12px;font-size:12px"><span style="display:inline-block;width:10px;height:3px;background:${colors[idx % colors.length]};vertical-align:middle;margin-right:4px"></span>${r.name}</span>`
    )
    .join('');

  document.getElementById('btChartWrap').innerHTML = `
    <div style="margin-bottom:6px">${legend}</div>
    <svg viewBox="0 0 ${width} ${height}" style="width:100%;height:175px;display:block">${paths}</svg>
  `;
}

function startCooldown(minutes) {
  if (cooldownInterval) clearInterval(cooldownInterval);
  const box = document.getElementById('cooldownBox');
  const timerEl = document.getElementById('cooldownTimer');
  if (!minutes) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');
  let leftSec = minutes * 60;
  const tick = () => {
    const m = String(Math.floor(leftSec / 60)).padStart(2, '0');
    const s = String(leftSec % 60).padStart(2, '0');
    timerEl.textContent = `${m}:${s}`;
    if (leftSec <= 0) clearInterval(cooldownInterval);
    leftSec -= 1;
  };
  tick();
  cooldownInterval = setInterval(tick, 1000);
}

window.deletePlan = async (id) => {
  await api(`/api/plans/${id}`, { method: 'DELETE' });
  renderAll(await api('/api/state'));
};

window.retagJournal = async (id, planTag) => {
  await api(`/api/journal/${id}`, { method: 'PATCH', body: JSON.stringify({ planTag }) });
  renderAll(await api('/api/state'));
};

window.saveChallengeDay = async (day) => {
  await api('/api/challenge/update', {
    method: 'POST',
    body: JSON.stringify({
      day,
      date: document.getElementById(`ch_date_${day}`).value,
      triggerEvent: document.getElementById(`ch_trig_${day}`).value,
      myAction: document.getElementById(`ch_act_${day}`).value,
      unplannedOrderCount: Number(document.getElementById(`ch_cnt_${day}`).value || 0),
      nextDayChange: document.getElementById(`ch_next_${day}`).value,
      completed: true,
    }),
  });
  showToast('10 天纪律卡已保存', `第 ${day} 天打卡已持久化到本地。`);
  renderAll(await api('/api/state'));
};

async function runStep(step = 5) {
  const res = await api('/api/sim/step', { method: 'POST', body: JSON.stringify({ step }) });
  renderAll(res.view);
  for (const al of res.newAlerts.slice(0, 2)) {
    showToast(`${al.name} · ${al.signalLabel}`, al.aiSummary, al.layer === 'LAYER_3_STRONG');
  }
}

function renderHomeRadar(radar) {
  latestHomeRadar = radar;
  const titleEl = document.getElementById('radarHomeTitle');
  const grid = document.getElementById('radarHomeGrid');
  if (!grid || !radar) return;
  if (titleEl) titleEl.textContent = radar.phaseLabel || '📡 今日做 T 候选雷达 Top 3';

  const top3 = radar.top3 || [];
  if (!top3.length) {
    grid.innerHTML = '<div class="muted" style="padding:8px">暂无持仓雷达数据。</div>';
    return;
  }
  grid.innerHTML = top3
    .map((item) => {
      const dirCls =
        item.recommendedTTone === 'sell'
          ? 'badge-danger'
          : item.recommendedTTone === 'buy'
            ? 'badge-ok'
            : item.recommendedTTone === 'info'
              ? 'badge-info'
              : 'badge-warn';
      const dirShort =
        item.recommendedTMode === 'REVERSE_T'
          ? '反T优先（冲高先卖）'
          : item.recommendedTMode === 'FORWARD_T'
            ? '正T优先（急跌先买）'
            : item.recommendedTMode === 'BOTH'
              ? '正反T均可'
              : '窄幅慎做';
      return `<div class="rh-card r${item.rank}">
        <div class="rh-top">
          <div style="display:flex;align-items:center;gap:6px">
            <span class="rh-rank r${item.rank}">Top ${item.rank}</span>
            <strong style="font-size:15px">${item.name}</strong>
            <span class="muted">${item.code}</span>
          </div>
          <span class="badge ${item.qualified ? 'badge-ok' : 'badge-info'}">雷达 ${item.radarScore}分</span>
        </div>
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
          <span class="badge ${dirCls}">🎯 ${dirShort}</span>
          <span class="muted">现价 <strong class="${colorClass(item.changePct)}">${Number(item.currentPrice).toFixed(2)}</strong> (${fmtSigned(item.changePct, '%')})</span>
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <span class="isug-pill sell">卖T ${Number(item.tSellLow).toFixed(2)}</span>
          <span class="isug-pill buy">买T ${Number(item.tBuyHigh).toFixed(2)}</span>
          <span class="muted">${item.suggestShares}股 · 预估 <strong class="${colorClass(item.estNetProfit)}">${fmtSigned(item.estNetProfit, '元')}</strong></span>
        </div>
        <div class="rh-reason">${item.radarReason || ''}</div>
        <div style="display:flex;gap:6px;margin-top:2px">
          <a href="/kline.html?code=${item.code}" class="btn btn-primary btn-sm" style="text-decoration:none;flex:1;text-align:center">🖥️ 进分时盯盘</a>
          <button type="button" class="btn btn-ghost btn-sm" onclick="jumpToTCalcWithStock('${item.code}')">🧮 一键测算</button>
        </div>
      </div>`;
    })
    .join('');
}

window.jumpToTCalcWithStock = async (code) => {
  const tabBtn = document.querySelector('#mainTabs .tab[data-tab="tbacktest"]');
  if (tabBtn) tabBtn.click();
  await window.applyIntradaySuggestion(code);
  window.scrollTo({ top: 0, behavior: 'smooth' });
};

function renderIntradaySuggestions() {
  const box = document.getElementById('intradaySuggestList');
  if (!box) return;
  if (!intradaySuggestItems.length) {
    box.innerHTML = '<div class="muted" style="padding:10px">暂无分时建议数据，请点击右上角「刷新分时价」。</div>';
    return;
  }
  const activeCode = document.getElementById('tCalcCode')?.value || '';
  const rankedList = latestHomeRadar?.allRanked?.length
    ? latestHomeRadar.allRanked
    : [...intradaySuggestItems].sort((a, b) => {
        const scoreA = (a.canCoverFee ? 100 : 0) + (a.amplitudePct || 0);
        const scoreB = (b.canCoverFee ? 100 : 0) + (b.amplitudePct || 0);
        return scoreB - scoreA;
      });

  box.innerHTML = rankedList
    .map((item) => {
      const isAct = item.code === activeCode;
      const sellVal = Number(item.tSellLow || item.currentPrice).toFixed(2);
      const buyVal = Number(item.tBuyHigh || item.currentPrice).toFixed(2);
      const dirShort =
        item.recommendedTMode === 'REVERSE_T'
          ? '反T优先'
          : item.recommendedTMode === 'FORWARD_T'
            ? '正T优先'
            : item.recommendedTMode === 'BOTH'
              ? '正反均可'
              : '窄幅慎做';
      const dirCls =
        item.recommendedTTone === 'sell'
          ? 'badge-danger'
          : item.recommendedTTone === 'buy'
            ? 'badge-ok'
            : item.recommendedTTone === 'info'
              ? 'badge-info'
              : 'badge-warn';
      const rankTag = item.rank && item.rank <= 3 ? `<span class="rh-rank r${item.rank}" style="padding:1px 5px;font-size:10px">Top${item.rank}</span>` : '';
      return `<div class="isug-row ${isAct ? 'active' : ''}" onclick="applyIntradaySuggestion('${item.code}')">
        <div class="isug-left">
          <div class="isug-title">
            ${rankTag}
            <strong>${item.name}</strong>
            <span class="muted">${item.code}</span>
            <span class="badge ${dirCls}" style="padding:1px 6px;font-size:10.5px">${dirShort}</span>
          </div>
          <div class="isug-meta">
            现价 <strong class="${colorClass(item.changePct)}">${Number(item.currentPrice || 0).toFixed(2)}</strong> (${fmtSigned(item.changePct, '%')}) · 均价 ${Number(item.currentVwap || 0).toFixed(2)} · 振幅 ${Number(item.amplitudePct || 0).toFixed(2)}%${item.radarScore != null ? ` · 雷达 ${item.radarScore}分` : ''}
          </div>
        </div>
        <div class="isug-prices">
          <span class="isug-pill sell" title="分时参考卖T区 ${Number(item.tSellLow).toFixed(2)}~${Number(item.tSellHigh).toFixed(2)}">卖 ${sellVal}</span>
          <span class="isug-pill buy" title="分时参考买T区 ${Number(item.tBuyLow).toFixed(2)}~${Number(item.tBuyHigh).toFixed(2)}">买 ${buyVal}</span>
          <span class="muted">${item.suggestShares}股 · 预估 <strong class="${colorClass(item.estNetProfit)}">${fmtSigned(item.estNetProfit, '元')}</strong></span>
        </div>
        <div class="isug-right">
          <button type="button" class="btn btn-primary btn-sm" onclick="event.stopPropagation(); applyIntradaySuggestion('${item.code}')">填入</button>
        </div>
      </div>`;
    })
    .join('');
}

function readMainSuggestSoundPref() {
  const v = localStorage.getItem('pat_sound_suggest_enabled');
  if (v !== null) return v !== '0';
  return localStorage.getItem('pat_sound_enabled') !== '0';
}

function readMainTradeSoundPref() {
  return localStorage.getItem('pat_sound_trade_enabled') !== '0';
}

let mainSuggestSoundEnabled = readMainSuggestSoundPref();
let mainTradeSoundEnabled = readMainTradeSoundPref();
const mainAlertedSignalKeys = new Set();
const mainHalfTPeakMap = new Map();
const mainHalfTCooldowns = new Map();
let mainSignalsSeeded = false;

function speakMainChineseAlert(text, force = false, channel = 'suggest') {
  const enabled = channel === 'trade' ? mainTradeSoundEnabled : mainSuggestSoundEnabled;
  if (!force && !enabled) return;
  if (!('speechSynthesis' in window) || typeof SpeechSynthesisUtterance === 'undefined') return;
  try {
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = 'zh-CN';
    utter.rate = 1.05;
    utter.pitch = 1.0;
    utter.volume = 1.0;
    const voices = window.speechSynthesis.getVoices() || [];
    const zhVoice =
      voices.find((v) => /zh[-_]CN/i.test(v.lang) && /Xiaoxiao|Yunjian|Huihui|Yaoyao|Microsoft/i.test(v.name)) ||
      voices.find((v) => /^zh/i.test(v.lang));
    if (zhVoice) utter.voice = zhVoice;
    window.speechSynthesis.speak(utter);
  } catch {}
}

function updateMainSoundUi() {
  const sugBtn = document.getElementById('btnSuggestSoundMain');
  if (sugBtn) {
    sugBtn.textContent = mainSuggestSoundEnabled ? '🔊 建议语音:开' : '🔕 建议语音:关';
    sugBtn.style.borderColor = mainSuggestSoundEnabled ? 'rgba(34,197,94,0.45)' : '';
    sugBtn.style.color = mainSuggestSoundEnabled ? '#86efac' : '#94a3b8';
  }
  const trdBtn = document.getElementById('btnTradeSoundMain');
  if (trdBtn) {
    trdBtn.textContent = mainTradeSoundEnabled ? '🎯 实操语音:开' : '🔕 实操语音:关';
    trdBtn.style.borderColor = mainTradeSoundEnabled ? 'rgba(245,158,11,0.55)' : '';
    trdBtn.style.color = mainTradeSoundEnabled ? '#fde68a' : '#94a3b8';
  }
}

function getMainEffectiveOpenLegs() {
  const d = new Date(Date.now() + 8 * 3600000);
  const today = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  if (window.PatSync?.IS_CLOUD) {
    try {
      const arr = JSON.parse(localStorage.getItem('pat_open_legs') || '[]');
      return Array.isArray(arr) ? arr.filter((x) => x.date === today) : [];
    } catch {
      return [];
    }
  }
  return (appState?.intradayOpenLegs || []).filter((x) => x.date === today);
}

function checkMainHalfTAlerts(items = []) {
  const isTrading = appState?.simulation?.marketSession?.isTrading === true;
  if (!isTrading || !Array.isArray(items) || !items.length) return;
  const legs = getMainEffectiveOpenLegs();
  if (!legs.length) return;
  const cfg = appState?.feeConfig || { commissionRate: 0.00025, minCommission: 5, stampTaxRate: 0.0005, transferFeeRate: 0.00001 };
  const now = Date.now();
  const COOL_MS = 5 * 60 * 1000;

  for (const leg of legs) {
    const it = items.find((x) => x.code === leg.code);
    if (!it || !(Number(it.currentPrice) > 0)) continue;
    const curP = Number(it.currentPrice);
    const isRev = leg.legSide === 'SOLD_FIRST';
    const sellP = isRev ? leg.entryPrice : curP;
    const buyP = isRev ? curP : leg.entryPrice;
    const sAmt = sellP * leg.shares;
    const bAmt = buyP * leg.shares;
    const sFee = Math.max(cfg.minCommission ?? 5, sAmt * (cfg.commissionRate ?? 0.00025)) + sAmt * (cfg.stampTaxRate ?? 0.0005) + sAmt * (cfg.transferFeeRate ?? 0.00001);
    const bFee = Math.max(cfg.minCommission ?? 5, bAmt * (cfg.commissionRate ?? 0.00025)) + bAmt * (cfg.transferFeeRate ?? 0.00001);
    const net = Number(((sellP - buyP) * leg.shares - (sFee + bFee)).toFixed(2));

    const peakNet = Math.max(mainHalfTPeakMap.get(leg.id) ?? net, net);
    mainHalfTPeakMap.set(leg.id, peakNet);
    const drawdown = Number((peakNet - net).toFixed(2));
    const showProtectWarn = peakNet >= 15 && drawdown >= Math.max(8, peakNet * 0.35);
    const gainPct = leg.entryPrice > 0 ? (isRev ? (leg.entryPrice - curP) / leg.entryPrice : (curP - leg.entryPrice) / leg.entryPrice) * 100 : 0;
    const hitTarget = !isRev
      ? net >= 10 && ((it.tSellLow > 0 && curP >= it.tSellLow) || (it.intradaySellScore || 0) >= 62 || (net >= 15 && gainPct >= 1.2))
      : net >= 10 && ((it.tBuyHigh > 0 && curP <= it.tBuyHigh) || (it.intradayBuyScore || 0) >= 62 || (net >= 15 && gainPct >= 1.2));

    const name = it.name || leg.name || leg.code;
    const actionVerb = isRev ? '接回' : '卖出';
    const modeLabel = isRev ? '反T' : '正T';
    if (showProtectWarn) {
      const k = `${leg.id}_drawdown`;
      if (now - (mainHalfTCooldowns.get(k) || 0) > COOL_MS) {
        mainHalfTCooldowns.set(k, now);
        const netWord = net >= 0 ? `当前净赚 ${Math.round(net)} 元` : `当前浮亏 ${Math.abs(Math.round(net))} 元`;
        speakMainChineseAlert(`${name}，实操利润回撤提醒，${netWord}，建议尽快${actionVerb}锁利`, false, 'trade');
        showToast(`🎯 实操利润回撤锁利 · ${name}`, `浮盈从 +${peakNet.toFixed(1)} 元回吐至 ${fmtSigned(net, '元')}，建议尽快${actionVerb}。`, true);
      }
    } else if (hitTarget) {
      const k = `${leg.id}_target`;
      if (now - (mainHalfTCooldowns.get(k) || 0) > COOL_MS) {
        mainHalfTCooldowns.set(k, now);
        speakMainChineseAlert(`${name}，${modeLabel}可${actionVerb}，现价 ${curP.toFixed(2)} 元，当前净赚 ${Math.round(net)} 元`, false, 'trade');
        showToast(`🎯 实操${modeLabel}可${actionVerb} · ${name}`, `现价 ${curP.toFixed(2)} 元，此刻${actionVerb}预计净赚 ${fmtSigned(net, ' 元')}`, !isRev);
      }
    }
  }
}

function checkMainIntradayVoiceAlerts(items = []) {
  if (!Array.isArray(items) || !items.length) return;
  checkMainHalfTAlerts(items);
  if (!mainSignalsSeeded) {
    for (const it of items) {
      for (const m of it.markers || []) {
        mainAlertedSignalKeys.add(`${it.code}_${it.date}_${m.time}_${m.type}`);
      }
    }
    mainSignalsSeeded = true;
    return;
  }
  const isTrading = appState?.simulation?.marketSession?.isTrading === true;
  if (!isTrading) return;
  for (const it of items) {
    for (const m of it.markers || []) {
      const key = `${it.code}_${it.date}_${m.time}_${m.type}`;
      if (mainAlertedSignalKeys.has(key)) continue;
      mainAlertedSignalKeys.add(key);
      if (m.narrow) continue;
      const voiceText =
        m.type === 'S'
          ? `${it.name}，卖出提示，现价 ${Number(m.price).toFixed(2)} 元`
          : `${it.name}，买入提示，现价 ${Number(m.price).toFixed(2)} 元`;
      speakMainChineseAlert(voiceText, false, 'suggest');
      showToast(
        `${m.type === 'S' ? '🔴 分时卖T信号' : '🟢 分时买T信号'} · ${it.name}`,
        `${m.time} 触发 ${Number(m.price).toFixed(2)} 元（${m.score}分）`,
        m.type === 'S'
      );
    }
  }
}

async function loadIntradaySuggestions(showNotice = false) {
  const btn = document.getElementById('btnRefreshIntradaySuggest');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '刷新中...';
  }
  try {
    const res = await api(`/api/intraday/scan${getCloudCodesQuery(appState, false)}`);
    intradaySuggestItems = res.items || [];
    checkMainIntradayVoiceAlerts(intradaySuggestItems);
    if (res.radar) renderHomeRadar(res.radar);
    renderIntradaySuggestions();
    if (showNotice) {
      showToast('分时雷达与建议价已更新', `已同步 ${intradaySuggestItems.length} 只持仓的早盘雷达排名与分时卖T/买T价。`);
    }
  } catch (err) {
    const box = document.getElementById('intradaySuggestList');
    if (box && !intradaySuggestItems.length) {
      box.innerHTML = `<div class="muted" style="padding:10px">加载分时建议价失败：${err.message}</div>`;
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '刷新分时价';
    }
  }
}

function syncShareChipActive() {
  const curVal = Number(document.getElementById('tCalcShares')?.value || 0);
  document.querySelectorAll('#tCalcShareChips .share-chip').forEach((btn) => {
    const fixed = Number(btn.dataset.shares || 0);
    btn.classList.toggle('active', fixed > 0 && fixed === curVal);
  });
}

function syncTCalcDirectionUi() {
  const dir = document.getElementById('tCalcDirection')?.value || 'reverse';
  const lblSell = document.getElementById('lblTCalcSell');
  const lblBuy = document.getElementById('lblTCalcBuy');
  if (lblSell) lblSell.textContent = dir === 'forward' ? '正 T 卖出底仓价（元）' : '反 T 卖出价（元）';
  if (lblBuy) lblBuy.textContent = dir === 'forward' ? '正 T 先买入价（元）' : '反 T 买回价（元）';
}

window.applyIntradaySuggestion = async (code) => {
  const item = intradaySuggestItems.find((x) => x.code === code);
  if (!item) return;
  const sel = document.getElementById('tCalcCode');
  const dirSel = document.getElementById('tCalcDirection');
  const shInput = document.getElementById('tCalcShares');
  const sellInput = document.getElementById('tCalcSell');
  const buyInput = document.getElementById('tCalcBuy');
  if (sel) sel.value = item.code;
  if (dirSel) {
    dirSel.value = item.recommendedTMode === 'FORWARD_T' ? 'forward' : 'reverse';
    syncTCalcDirectionUi();
  }
  if (shInput) shInput.value = item.suggestShares || 300;
  if (sellInput) sellInput.value = Number(item.tSellLow || item.currentPrice).toFixed(2);
  if (buyInput) buyInput.value = Number(item.tBuyHigh || item.currentPrice).toFixed(2);

  for (const el of [shInput, sellInput, buyInput]) {
    if (!el) continue;
    el.classList.remove('input-flash');
    void el.offsetWidth;
    el.classList.add('input-flash');
  }
  syncShareChipActive();
  renderIntradaySuggestions();
  await runTCalc();
};

async function runTCalc() {
  const dir = document.getElementById('tCalcDirection')?.value || 'reverse';
  const shares = Number(document.getElementById('tCalcShares').value);
  const sellPrice = Number(document.getElementById('tCalcSell').value);
  const buyPrice = Number(document.getElementById('tCalcBuy').value);
  const res = await api('/api/calc/t-trade', {
    method: 'POST',
    body: JSON.stringify({
      code: document.getElementById('tCalcCode').value,
      shares,
      sellPrice,
      buyPrice,
    }),
  });
  const needCash = Number((buyPrice * shares).toFixed(2));
  const availCash = Number(appState?.summary?.cash || 0);
  const modeHint =
    dir === 'forward'
      ? `<div class="muted" style="margin-top:4px;color:${availCash >= needCash ? '#86efac' : '#fca5a5'}">🟢 正 T 先买需占用现金约 <strong>¥${fmtMoney(needCash)}</strong>（当前可用现金 ¥${fmtMoney(availCash)}，${availCash >= needCash ? '资金充足' : '⚠️ 现金不足，请减少股数'}）</div>`
      : `<div class="muted" style="margin-top:4px">🔴 反 T 先卖底仓不占用额外现金，回落接回即可锁定差价</div>`;
  document.getElementById('tCalcResult').innerHTML = `
    <div>毛价差收益：<strong>${fmtSigned(res.grossProfit, ' 元')}</strong> ｜ 总费用（佣金+印花税+过户费）：<strong>¥${fmtMoney(res.totalFees)}</strong></div>
    <div style="margin-top:6px;font-size:16px">扣费后净收益：<strong class="${colorClass(res.netProfit)}">${fmtSigned(res.netProfit, ' 元')}</strong></div>
    <div class="muted" style="margin-top:4px">盈亏平衡价差：${res.breakEvenSpread} 元/股 ｜ 摊薄底仓成本：${res.costReductionPerShare} 元/股 → 新成本 ${res.newCostPrice} 元</div>
    ${modeHint}
  `;
}

async function refreshLiveMarket(silent = false) {
  if (isRefreshing) return;
  isRefreshing = true;
  const btn = document.getElementById('btnRefreshLive');
  if (!silent && btn) {
    btn.disabled = true;
    btn.textContent = '拉取中...';
  }
  try {
    const res = await api('/api/market/refresh', { method: 'POST', body: '{}' });
    renderAll(res.view);
    loadIntradaySuggestions(false);
    if (!silent) {
      showToast('真实行情已更新', `数据源：${res.source}，9 只持仓与买卖点已刷新。`);
    }
    // 只有真正触发明确买点/卖点（≥65分）时才主动弹窗提醒，同一价位不重复刷屏
    for (const p of res.view.buySellPlans || []) {
      if (p.hitSellZone || p.hitBuyZone) {
        const key = `${p.code}_${p.action}_${Math.floor(Date.now() / 300000)}`;
        if (!alertedKeys.has(key)) {
          alertedKeys.add(key);
          showToast(`${p.name} · ${p.actionLabel}`, p.headline, p.hitSellZone);
        }
      }
    }
  } catch (err) {
    if (!silent) showToast('真实行情拉取失败', err.message, true);
  } finally {
    isRefreshing = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = '立即刷新';
    }
  }
}

function restartAutoPolling() {
  if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
  if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }

  const intervalSec = Number(document.getElementById('autoIntervalSelect')?.value || 0);
  if (intervalSec <= 0) {
    if (appState) renderAll(appState);
    return;
  }

  nextRefreshSec = intervalSec;
  countdownTimer = setInterval(() => {
    if (document.hidden) return; // 浏览器标签隐藏时暂停计时省资源
    nextRefreshSec -= 1;
    if (nextRefreshSec <= 0) {
      nextRefreshSec = intervalSec;
      const isLive = appState?.simulation?.dataMode === 'live';
      if (isLive) {
        // 交易时段持续自动刷新；非交易时段不频繁骚扰接口
        if (appState?.simulation?.marketSession?.isTrading !== false) {
          refreshLiveMarket(true);
        }
      } else {
        runStep(5);
      }
    } else if (appState) {
      // 仅更新顶部倒计时徽章，避免每秒重绘整页影响点击
      const badge = document.getElementById('freshnessBadge');
      if (badge && !appState.simulation.isStale) {
        badge.textContent = badge.textContent.replace(/\d+s后刷新/, `${nextRefreshSec}s后刷新`);
      }
    }
  }, 1000);

  if (appState) renderAll(appState);
}

async function runBacktest() {
  const sourceType = document.getElementById('btSourceType').value;
  const code = document.getElementById('btCode').value;
  const tShares = Number(document.getElementById('btShares').value);
  const trigger = Number(document.getElementById('btTrigger').value);
  const btn = document.getElementById('btnRunBt');
  const verdictEl = document.getElementById('btVerdict');

  btn.disabled = true;
  btn.textContent = '回测计算中...';
  try {
    let res;
    if (sourceType === 'simulated') {
      res = await api('/api/backtest/compare', {
        method: 'POST',
        body: JSON.stringify({
          code,
          scenarioId: document.getElementById('btScenario').value,
          tShares,
          upTriggerPct: trigger,
          downTriggerPct: trigger,
        }),
      });
    } else {
      res = await api('/api/backtest/real', {
        method: 'POST',
        body: JSON.stringify({
          code,
          mode: sourceType === 'real_1d' ? '1d_swing' : '5m_intraday',
          tShares,
          upTriggerPct: sourceType === 'real_1d' ? Math.max(trigger, 2.5) : trigger,
          downTriggerPct: sourceType === 'real_1d' ? Math.max(trigger * 0.85, 2.0) : trigger,
        }),
      });
    }

    renderBacktestChart(res.results);

    // 生成直白结论
    const activeStrategies = res.results.filter((r) => r.strategyId !== 'buy_and_hold');
    const best = activeStrategies.reduce((a, b) => (b.excessReturn > a.excessReturn ? b : a), activeStrategies[0]);
    const periodDesc = res.dateRange ? `真实区间 ${res.dateRange}（${res.tradingDays} 个交易日，数据源：${res.source}，不复权原始价）` : `模拟情景（${res.barCount} 根分钟线）`;
    verdictEl.classList.remove('hidden');
    verdictEl.innerHTML = `
      <div><strong>${res.stock.name} (${res.stock.code})</strong> · ${periodDesc}</div>
      <div style="margin-top:4px">
        表现最优：<strong>${best.name}</strong>，相对持股不动扣费后超额收益
        <strong class="${colorClass(best.excessReturn)}">${fmtSigned(best.excessReturn, ' 元')}</strong>
        （摊薄每股成本 ${best.costReductionPerShare} 元，总费用 ¥${fmtMoney(best.totalFees)}，未回补 ${best.unclosedCount} 次）。
        ${best.excessReturn <= 0 ? '<span class="warn">提示：该区间内主动做 T 未能跑赢持股不动，建议降低操作频率或改用跨日波段。</span>' : ''}
      </div>
    `;

    document.getElementById('btTableWrap').innerHTML = `
      <table class="data-table">
        <thead>
          <tr>
            <th>策略</th>
            <th>期末净值</th>
            <th>相对持股超额收益</th>
            <th>总费用</th>
            <th>成交笔数</th>
            <th>未回补</th>
            <th>最大回撤</th>
          </tr>
        </thead>
        <tbody>
          ${res.results
            .map(
              (r) => `<tr>
                <td><strong>${r.name}</strong></td>
                <td>¥${fmtMoney(r.endEquity)}</td>
                <td class="${colorClass(r.excessReturn)}"><strong>${fmtSigned(r.excessReturn, ' 元')}</strong></td>
                <td>¥${fmtMoney(r.totalFees)}</td>
                <td>${r.tradeCount}</td>
                <td>${r.unclosedCount}</td>
                <td>${r.maxDrawdownPct}%</td>
              </tr>`
            )
            .join('')}
        </tbody>
      </table>
    `;
  } catch (err) {
    verdictEl.classList.remove('hidden');
    verdictEl.innerHTML = `<span class="up">回测失败：${err.message}</span>`;
  } finally {
    btn.disabled = false;
    btn.textContent = '运行多策略同口径对比';
  }
}

async function readFileSmartEncoding(file) {
  const buf = await file.arrayBuffer();
  const utf8 = new TextDecoder('utf-8').decode(buf);
  if (utf8.includes('证券代码') || utf8.includes('成交') || utf8.includes('买卖')) {
    return utf8;
  }
  try {
    return new TextDecoder('gbk').decode(buf);
  } catch {
    return utf8;
  }
}

window.adoptDraftPlan = async (code, maxShares, triggerCondition, invalidationCondition) => {
  await api('/api/plans', {
    method: 'POST',
    body: JSON.stringify({
      code,
      maxShares,
      allowedSides: ['sell', 'buy'],
      triggerCondition,
      invalidationCondition,
    }),
  });
  showToast('已采纳为明日盘前计划', `${code} 计划已写入交易纪律台账。`);
  renderAll(await api('/api/state'));
};

async function runDailyReview() {
  const btn = document.getElementById('btnGenReview');
  btn.disabled = true;
  btn.textContent = '生成中...';
  try {
    const rev = await api('/api/review/generate', {
      method: 'POST',
      body: JSON.stringify({ saveToDisk: true }),
    });
    document.getElementById('reviewSummaryBox').innerHTML = `
      <div><strong>${rev.date} 复盘结论</strong> · <span class="badge badge-ok">已保存至本地 reports 目录</span></div>
      <div style="margin-top:6px">📊 主动交易评估：${rev.activeVerdict}</div>
      <div style="margin-top:4px">🛡️ 交易纪律审计：${rev.disciplineVerdict}</div>
      ${rev.savedPath ? `<div class="muted" style="margin-top:4px">报告路径：${rev.savedPath}</div>` : ''}
    `;
    document.getElementById('reviewDraftsWrap').innerHTML = `
      <div class="card-header"><h3>明日重点持仓盘前计划草案（一键采纳）</h3></div>
      <div class="plan-list">
        ${rev.tomorrowDrafts
          .map(
            (d) => `<div class="plan-item">
              <div class="signal-top">
                <div><strong>${d.name} (${d.code})</strong> · 现价 ${d.currentPrice} / 成本 ${d.costPrice} · ${d.suggestedMode}</div>
                <button class="btn btn-primary btn-sm" onclick='adoptDraftPlan(${JSON.stringify(d.code)}, ${d.maxShares}, ${JSON.stringify(d.triggerDraft)}, ${JSON.stringify(d.invalidationDraft)})'>采纳为盘前计划</button>
              </div>
              <div style="font-size:12px">触发草案：${d.triggerDraft}</div>
              <div style="font-size:12px;color:#fcd34d">失效草案：${d.invalidationDraft}</div>
            </div>`
          )
          .join('')}
      </div>
    `;
    const pre = document.getElementById('reviewMarkdownPre');
    pre.textContent = rev.markdown;
    pre.classList.remove('hidden');
    showToast('今日复盘报告已生成', `已自动导出 ${rev.date}-复盘报告.md`);
  } catch (err) {
    showToast('复盘生成失败', err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = '生成并保存今日复盘报告';
  }
}

async function refreshBuySellSignals() {
  const btn = document.getElementById('btnRefreshSignals');
  btn.disabled = true;
  btn.textContent = '正在拉取 9 只股票真实行情与 60 日 K 线...';
  try {
    const res = await api('/api/signals/refresh', { method: 'POST', body: '{}' });
    renderAll(res.view);
    showToast(
      '买卖点已更新',
      `已刷新 ${res.klineOkCount}/9 只股票 60 日真实 K 线（行情源：${res.source || '缓存'}），当前触及买卖区 ${res.triggeredCount} 只。`,
      res.triggeredCount > 0
    );
  } catch (err) {
    showToast('刷新买卖点失败', err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = '🔄 刷新真实行情 & 重算买卖点';
  }
}

async function init() {
  setupTabs();
  const state = await api('/api/state');
  renderAll(state);
  await runTCalc();
  loadIntradaySuggestions(false);
  // 初次打开先跑一次模拟情景回测（避免无网环境首屏报错），用户可一键点“真实历史回测”
  document.getElementById('btSourceType').value = 'simulated';
  document.getElementById('btScenarioWrap').classList.remove('hidden');
  await runBacktest();

  document.getElementById('btSourceType').addEventListener('change', (e) => {
    const isSim = e.target.value === 'simulated';
    document.getElementById('btScenarioWrap').classList.toggle('hidden', !isSim);
    if (e.target.value === 'real_1d') {
      document.getElementById('btTrigger').value = '3.5';
    } else {
      document.getElementById('btTrigger').value = '1.0';
    }
  });

  document.getElementById('dataModeSelect').addEventListener('change', async (e) => {
    const mode = e.target.value;
    if (mode === 'live') {
      await refreshLiveMarket(false);
    } else {
      const res = await api('/api/market/mode', {
        method: 'POST',
        body: JSON.stringify({ dataMode: 'simulated' }),
      });
      renderAll(res.view);
    }
    restartAutoPolling();
  });

  document.getElementById('btnRefreshSignals').addEventListener('click', () => refreshBuySellSignals());
  document.getElementById('btnRefreshLive').addEventListener('click', () => refreshLiveMarket(false));
  document.getElementById('btnStepSim').addEventListener('click', () => runStep(5));
  document.getElementById('scenarioSelect').addEventListener('change', async (e) => {
    const res = await api('/api/sim/scenario', {
      method: 'POST',
      body: JSON.stringify({ scenarioId: e.target.value }),
    });
    renderAll(res.view);
    if (res.view.simulation.isStale) {
      showToast('行情已过期', '系统已自动暂停产生新提醒，请检查数据源。', true);
    } else if (res.newAlerts.length) {
      const top = res.newAlerts[0];
      showToast(`${top.name} · ${top.signalLabel}`, top.aiSummary, top.layer === 'LAYER_3_STRONG');
    }
  });

  document.getElementById('autoIntervalSelect').addEventListener('change', () => restartAutoPolling());

  // 默认进入即自动刷新一次真实行情，并启动 10 秒定时轮询（无需用户手动点按钮）
  if (state.simulation.dataMode === 'live') {
    refreshLiveMarket(true);
  }
  restartAutoPolling();

  document.getElementById('btnNotifyPerm').addEventListener('click', async () => {
    if (!window.Notification) return showToast('不支持桌面通知', '当前浏览器不支持桌面通知，将使用页内弹窗。');
    const perm = await Notification.requestPermission();
    showToast('桌面通知权限', perm === 'granted' ? '已开启系统桌面提醒。' : '未授权，将继续使用页内弹窗提醒。');
  });

  document.getElementById('tCalcForm').addEventListener('submit', (e) => {
    e.preventDefault();
    syncShareChipActive();
    runTCalc();
  });

  document.getElementById('tCalcShares')?.addEventListener('input', () => syncShareChipActive());

  document.querySelectorAll('#tCalcShareChips .share-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const shInput = document.getElementById('tCalcShares');
      if (!shInput) return;
      let targetShares = Number(btn.dataset.shares || 0);
      if (btn.dataset.ratio) {
        const code = document.getElementById('tCalcCode')?.value;
        const holding = appState?.holdings?.find((h) => h.code === code);
        const total = holding?.shares || 1000;
        const ratio = Number(btn.dataset.ratio);
        targetShares = Math.max(100, Math.floor((total * ratio) / 100) * 100);
      }
      if (targetShares > 0) {
        shInput.value = targetShares;
        shInput.classList.remove('input-flash');
        void shInput.offsetWidth;
        shInput.classList.add('input-flash');
        syncShareChipActive();
        runTCalc();
      }
    });
  });
  syncShareChipActive();

  document.getElementById('tCalcCode').addEventListener('change', (e) => {
    const code = e.target.value;
    if (intradaySuggestItems.some((x) => x.code === code)) {
      window.applyIntradaySuggestion(code);
    } else {
      renderIntradaySuggestions();
    }
  });

  document.getElementById('btnRefreshIntradaySuggest')?.addEventListener('click', () => loadIntradaySuggestions(true));
  document.getElementById('btnRefreshRadarHome')?.addEventListener('click', () => loadIntradaySuggestions(true));

  document.getElementById('btForm').addEventListener('submit', (e) => {
    e.preventDefault();
    runBacktest();
  });

  document.getElementById('discCheckForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const res = await api('/api/discipline/check', {
      method: 'POST',
      body: JSON.stringify({
        code: document.getElementById('dcCode').value,
        side: document.getElementById('dcSide').value,
        shares: Number(document.getElementById('dcShares').value),
        price: Number(document.getElementById('dcPrice').value),
        isTBuyback: document.getElementById('dcIsBuyback').checked,
        logToJournal: document.getElementById('dcLog').checked,
      }),
    });
    document.getElementById('discCheckResult').innerHTML = `
      <div class="${res.passed ? 'badge badge-ok' : 'badge badge-danger'}" style="margin-bottom:8px">${res.statusLabel}</div>
      ${res.violations.map((v) => `<div style="color:#fca5a5;margin-top:4px">❌ ${v.message}</div>`).join('')}
      ${res.warnings.map((w) => `<div style="color:#fcd34d;margin-top:4px">⚠️ ${w}</div>`).join('')}
      ${res.passed ? '<div class="muted" style="margin-top:4px">已核验通过，请到东方财富端按计划手动确认委托。</div>' : ''}
    `;
    startCooldown(res.cooldownMinutes);
    if (document.getElementById('dcLog').checked) renderAll(await api('/api/state'));
  });

  document.getElementById('btnDemoViolate')?.addEventListener('click', () => {
    document.getElementById('dcCode').value = '601318';
    document.getElementById('dcSide').value = 'buy';
    document.getElementById('dcShares').value = '500';
    document.getElementById('dcPrice').value = '52.00';
    document.getElementById('dcIsBuyback').checked = false;
    document.getElementById('discCheckForm').requestSubmit();
  });

  document.getElementById('planForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    await api('/api/plans', {
      method: 'POST',
      body: JSON.stringify({
        code: document.getElementById('planCode').value,
        maxShares: Number(document.getElementById('planMaxShares').value),
        allowedSides: ['sell', 'buy'],
        triggerCondition: document.getElementById('planTrigger').value,
        invalidationCondition: document.getElementById('planInvalid').value,
      }),
    });
    document.getElementById('planTrigger').value = '';
    document.getElementById('planInvalid').value = '';
    showToast('盘前计划已保存', '带时间戳的计划已写入本地台账。');
    renderAll(await api('/api/state'));
  });

  document.getElementById('btnSampleCsv').addEventListener('click', () => {
    document.getElementById('csvInput').value =
      '成交日期,证券代码,证券名称,买卖标志,成交价格,成交数量,佣金,印花税,过户费,成交编号,状态\n' +
      '2026-12-29,000001,平安银行,证券卖出,11.80,300,5.00,0.80,0.02,EM20261229001,已成\n' +
      '2026-12-29,000001,平安银行,证券买入,11.45,300,5.00,0.00,0.02,EM20261229002,已成';
  });

  document.getElementById('btnImportCsv').addEventListener('click', async () => {
    try {
      const res = await api('/api/import/eastmoney', {
        method: 'POST',
        body: JSON.stringify({ csvText: document.getElementById('csvInput').value }),
      });
      document.getElementById('importMsg').textContent = `导入成功：新增 ${res.added} 条，重复跳过 ${res.skipped} 条（默认单列为未标注）。`;
      renderAll(await api('/api/state'));
    } catch (err) {
      document.getElementById('importMsg').textContent = `导入失败：${err.message}`;
    }
  });

  // 文件拖拽 & 点击选择导入（支持 GBK / UTF-8）
  const dropZone = document.getElementById('csvDropZone');
  const fileInput = document.getElementById('csvFileInput');
  const handleFile = async (file) => {
    if (!file) return;
    const text = await readFileSmartEncoding(file);
    document.getElementById('csvInput').value = text;
    document.getElementById('importMsg').textContent = `已读取文件「${file.name}」，点击“解析并导入台账”完成入库。`;
  };
  dropZone.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', (e) => handleFile(e.target.files[0]));
  dropZone.addEventListener('dragover', (e) => { e.preventDefault(); dropZone.classList.add('dragover'); });
  dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
  dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropZone.classList.remove('dragover');
    handleFile(e.dataTransfer.files[0]);
  });

  document.getElementById('btnGenReview').addEventListener('click', () => runDailyReview());

  document.getElementById('heCode').addEventListener('change', () => {
    const h = appState.holdings.find((x) => x.code === document.getElementById('heCode').value);
    if (h) {
      document.getElementById('heShares').value = h.shares;
      document.getElementById('heCost').value = h.costPrice;
    }
  });

  document.getElementById('holdingEditForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const view = await api('/api/holdings/update', {
      method: 'POST',
      body: JSON.stringify({
        code: document.getElementById('heCode').value,
        shares: Number(document.getElementById('heShares').value),
        costPrice: Number(document.getElementById('heCost').value),
        cash: Number(document.getElementById('heCash').value),
      }),
    });
    showToast('持仓校准已保存', '资产与持仓成本已更新。');
    renderAll(view);
  });

  document.getElementById('feeSettingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    await api('/api/settings', {
      method: 'POST',
      body: JSON.stringify({
        feeConfig: {
          commissionRate: Number(document.getElementById('setCommRate').value),
          minCommission: Number(document.getElementById('setMinComm').value),
          stampTaxRate: Number(document.getElementById('setStamp').value),
          transferFeeRate: Number(document.getElementById('setTransfer').value),
          slippageBps: Number(document.getElementById('setSlippage').value),
        },
      }),
    });
    showToast('费率设置已更新', '后续做 T 测算与回测将立即按新费率计算。');
    renderAll(await api('/api/state'));
    await runTCalc();
  });

  document.getElementById('routerSettingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      staleThresholdSeconds: Number(document.getElementById('setStaleSec').value),
      layer2: {
        baseUrl: document.getElementById('setL2Url').value.trim(),
        model: document.getElementById('setL2Model').value.trim(),
        apiKey: document.getElementById('setL2Key').value.trim(),
      },
      layer3: {
        baseUrl: document.getElementById('setL3Url').value.trim(),
        model: document.getElementById('setL3Model').value.trim(),
        apiKey: document.getElementById('setL3Key').value.trim(),
      },
    };
    if (window.PatSync?.IS_CLOUD) {
      window.PatSync.saveCloudLlmConfig(payload);
      document.getElementById('setL2Key').value = '';
      document.getElementById('setL3Key').value = '';
      showToast('已保存到你的浏览器本地', '🔒 API Key 仅保存在本机浏览器，不上传共享服务器，可立即使用 AI 做 T 会诊与 F10 解读。');
      if (appState) renderSettings(appState);
      return;
    }
    await api('/api/settings', {
      method: 'POST',
      body: JSON.stringify({ routerConfig: payload }),
    });
    document.getElementById('setL2Key').value = '';
    document.getElementById('setL3Key').value = '';
    showToast('模型路由设置已保存', '已更新 C 方案三层分流配置。');
    renderAll(await api('/api/state'));
  });

  const testLlmLayer = async (layer) => {
    const out = document.getElementById('llmTestResult');
    if (out) out.textContent = `正在测试 ${layer === 'layer3' ? 'Layer 3' : 'Layer 2'} 连通性...`;
    try {
      const cloudSaved = window.PatSync?.IS_CLOUD ? window.PatSync.getCloudLlmConfig()?.[layer] : null;
      const typedKey = document.getElementById(layer === 'layer3' ? 'setL3Key' : 'setL2Key').value.trim();
      const res = await api('/api/settings/test-llm', {
        method: 'POST',
        body: JSON.stringify({
          layer,
          baseUrl: document.getElementById(layer === 'layer3' ? 'setL3Url' : 'setL2Url').value.trim(),
          model: document.getElementById(layer === 'layer3' ? 'setL3Model' : 'setL2Model').value.trim(),
          apiKey: typedKey || cloudSaved?.apiKey || '',
        }),
      });
      if (out) {
        out.innerHTML = res.ok
          ? `<span class="badge badge-ok">✅ ${res.message}</span>`
          : `<span class="badge badge-warn">⚠️ ${res.message}</span>`;
      }
    } catch (err) {
      if (out) out.innerHTML = `<span class="badge badge-danger">❌ 测试异常：${err.message}</span>`;
    }
  };
  document.getElementById('btnTestL2')?.addEventListener('click', () => testLlmLayer('layer2'));
  document.getElementById('btnTestL3')?.addEventListener('click', () => testLlmLayer('layer3'));
  document.getElementById('btnRefreshPremarket')?.addEventListener('click', () => loadPreMarketReport(true));
  document.getElementById('btnRefreshScorecard')?.addEventListener('click', () => loadSignalScorecard(true));
  document.getElementById('tCalcDirection')?.addEventListener('change', () => {
    syncTCalcDirectionUi();
    runTCalc();
  });
  syncTCalcDirectionUi();

  updateMainSoundUi();
  document.getElementById('btnSuggestSoundMain')?.addEventListener('click', () => {
    mainSuggestSoundEnabled = !mainSuggestSoundEnabled;
    localStorage.setItem('pat_sound_suggest_enabled', mainSuggestSoundEnabled ? '1' : '0');
    localStorage.setItem('pat_sound_enabled', mainSuggestSoundEnabled ? '1' : '0');
    updateMainSoundUi();
    if (mainSuggestSoundEnabled) {
      speakMainChineseAlert('建议操作语音播报已开启', true, 'suggest');
      showToast('🔊 建议操作语音已开启', '盘中公共分时买卖点触发时将自动播报。');
    } else {
      try { window.speechSynthesis?.cancel(); } catch {}
      showToast('🔕 建议操作语音已关闭', '不影响你的实操半边T语音播报。');
    }
  });
  document.getElementById('btnTradeSoundMain')?.addEventListener('click', () => {
    mainTradeSoundEnabled = !mainTradeSoundEnabled;
    localStorage.setItem('pat_sound_trade_enabled', mainTradeSoundEnabled ? '1' : '0');
    updateMainSoundUi();
    if (mainTradeSoundEnabled) {
      speakMainChineseAlert('实际操作语音播报已开启', true, 'trade');
      showToast('🎯 实际操作语音已开启', '半边 T 记录到达卖出/接回位或利润回撤时将自动语音提醒。');
    } else {
      try { window.speechSynthesis?.cancel(); } catch {}
      showToast('🔕 实际操作语音已关闭', '半边 T 仅保留文字提示，不再出声。');
    }
  });
  document.getElementById('btnSoundTestMain')?.addEventListener('click', () => {
    const first = appState?.holdings?.[0] || appState?.watchlist?.[0];
    const name = first?.name || '平安银行';
    const price = first?.currentPrice ? `，现价 ${Number(first.currentPrice).toFixed(2)} 元` : '';
    const sample = `${name}，正T可卖出${price}，当前净赚 35 元`;
    speakMainChineseAlert(sample, true);
    showToast(`🔊 正在试听：「${sample}」`, '顶部两个语音按钮可分别独立开关「建议操作」与「实际操作」播报。');
  });
  if (window.location.hash === '#premarket') {
    activateTab('premarket');
  } else if (window.location.hash === '#review') {
    activateTab('review');
  } else if (window.location.hash === '#settings') {
    activateTab('settings');
  }

  window.addEventListener('storage', async (e) => {
    if (e.key === 'pat_sound_suggest_enabled' || e.key === 'pat_sound_trade_enabled') {
      mainSuggestSoundEnabled = readMainSuggestSoundPref();
      mainTradeSoundEnabled = readMainTradeSoundPref();
      updateMainSoundUi();
      return;
    }
    if (!['pat_removed_holdings', 'pat_removed_watchlist', 'pat_local_watchlist', 'pat_open_legs'].includes(e.key)) return;
    preMarketReportCache = null;
    scorecardCache = null;
    const fresh = await api('/api/state').catch(() => null);
    if (fresh) {
      renderAll(fresh);
      loadIntradaySuggestions(false);
      if (document.getElementById('tab-premarket')?.classList.contains('active')) loadPreMarketReport(false);
      if (document.getElementById('tab-review')?.classList.contains('active')) loadSignalScorecard(false);
    }
  });
}

init().catch((err) => {
  showToast('初始化失败', err.message, true);
});
