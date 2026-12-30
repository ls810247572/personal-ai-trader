let appState = null;
let wlOverview = [];
let selectedCode = new URLSearchParams(window.location.search).get('code') || '';
let activeF10 = null;

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function colorCls(v) {
  const n = Number(v || 0);
  return n > 0 ? 'up' : n < 0 ? 'down' : '';
}

function fmtSigned(v, suffix = '') {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return '--';
  const n = Number(v);
  return `${n > 0 ? '+' : ''}${n.toFixed(2)}${suffix}`;
}

function fmtPct(v) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return '--';
  const n = Number(v);
  return `${n > 0 ? '+' : ''}${n.toFixed(2)}%`;
}

function fmtNum(v, digits = 2, suffix = '') {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return '--';
  return `${Number(v).toFixed(digits)}${suffix}`;
}

function fmtYiWan(yuan) {
  if (yuan === null || yuan === undefined || !Number.isFinite(Number(yuan))) return '--';
  const n = Number(yuan);
  const abs = Math.abs(n);
  if (abs >= 1e8) return `${(n / 1e8).toFixed(2)}亿`;
  if (abs >= 1e4) return `${(n / 1e4).toFixed(1)}万`;
  return `${n.toFixed(0)}元`;
}

function toneCls(tone) {
  return `badge ${tone === 'ok' ? 'badge-ok' : tone === 'warn' ? 'badge-warn' : tone === 'danger' ? 'badge-danger' : 'badge-info'}`;
}

const IS_CLOUD_HOST = !['127.0.0.1', 'localhost'].includes(window.location.hostname);

function readLsJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function getRemovedHoldingsSet() {
  return new Set(IS_CLOUD_HOST ? readLsJson('pat_removed_holdings', []) : []);
}

function getRemovedWatchlistSet() {
  return new Set(IS_CLOUD_HOST ? readLsJson('pat_removed_watchlist', []) : []);
}

function applyLocalOverrides(state) {
  if (!state || !IS_CLOUD_HOST) return state;
  const rmH = getRemovedHoldingsSet();
  const rmW = getRemovedWatchlistSet();
  const customWl = readLsJson('pat_local_watchlist', []);
  const holdings = (state.holdings || []).filter((h) => !rmH.has(h.code));
  const buySellPlans = (state.buySellPlans || []).filter((p) => !rmH.has(p.code));
  const wlMap = new Map();
  for (const w of state.watchlist || []) {
    if (!rmW.has(w.code)) wlMap.set(w.code, w);
  }
  for (const w of customWl) {
    if (!rmW.has(w.code) && !holdings.some((h) => h.code === w.code)) {
      wlMap.set(w.code, w);
    }
  }
  return { ...state, holdings, buySellPlans, watchlist: [...wlMap.values()] };
}

function renderSidebar() {
  const effective = applyLocalOverrides(appState);
  const wl = effective?.watchlist || [];
  document.getElementById('wlCountPill').textContent = `${wl.length}只`;
  const wlBox = document.getElementById('f10Watchlist');

  if (!wl.length) {
    wlBox.innerHTML = '<div class="muted" style="padding:6px 2px">暂无自选股，在上方输入 6 位代码即可加入自选并自动运行 F10 深度分析。</div>';
  } else {
    wlBox.innerHTML = wl
      .map((w) => {
        const ov = wlOverview.find((x) => x.code === w.code);
        const priceTxt = ov?.price ? `${ov.price.toFixed(2)}` : '--';
        const chgTxt = ov?.changePct != null ? fmtSigned(ov.changePct, '%') : '';
        const gradeBadge = ov?.grade ? `<span class="${toneCls(ov.gradeTone)}" style="padding:0 6px;font-size:10.5px">${ov.grade}级 ${ov.totalScore}分</span>` : '';
        return `<div class="s-item ${w.code === selectedCode ? 'active' : ''}" onclick="selectF10Stock('${w.code}')">
          <div class="s-left">
            <div class="s-name"><span>${ov?.name || w.name}</span><span class="muted">${w.code}</span>${gradeBadge}</div>
            <div class="s-sub">
              ${ov?.industry ? `${ov.industry} · ` : ''}现价 <strong class="${colorCls(ov?.changePct)}">${priceTxt}</strong> <span class="${colorCls(ov?.changePct)}">${chgTxt}</span>
            </div>
          </div>
          <button class="btn-del" title="移除自选" onclick="event.stopPropagation(); deleteWatchStock('${w.code}')">×</button>
        </div>`;
      })
      .join('');
  }

  const holdings = effective?.buySellPlans || effective?.holdings || [];
  const holdBox = document.getElementById('f10Holdings');
  if (!holdings.length) {
    holdBox.innerHTML = '<div class="muted" style="padding:6px 2px">暂无持仓股票</div>';
  } else {
    holdBox.innerHTML = holdings
      .map(
        (h) => `<div class="s-item ${h.code === selectedCode ? 'active' : ''}" onclick="selectF10Stock('${h.code}')">
          <div class="s-left">
            <div class="s-name"><span>${h.name}</span><span class="muted">${h.code}</span></div>
            <div class="s-sub">现价 <strong class="${colorCls(h.changePct)}">${Number(h.currentPrice || h.prevClose).toFixed(2)}</strong> ${h.changePct != null ? `<span class="${colorCls(h.changePct)}">${fmtSigned(h.changePct, '%')}</span>` : ''}</div>
          </div>
          <button class="btn-del" title="删除该股" onclick="event.stopPropagation(); deleteHoldingStock('${h.code}')">×</button>
        </div>`
      )
      .join('');
  }
}

function drawFinancialSvg(series = []) {
  if (!series.length) return '<div class="muted" style="padding:18px">暂无多期财报数据</div>';
  const list = [...series].reverse(); // 按时间从旧到新排列
  const W = 540;
  const H = 220;
  const padL = 54;
  const padR = 16;
  const padT = 26;
  const padB = 34;
  const cW = W - padL - padR;
  const cH = H - padT - padB;

  const revs = list.map((x) => (x.rev || 0) / 1e8);
  const profits = list.map((x) => (x.netProfit || 0) / 1e8);
  const deducts = list.map((x) => (x.deductProfit || 0) / 1e8);
  const maxRev = Math.max(0.1, ...revs);
  const step = cW / Math.max(1, list.length);
  const barW = Math.min(26, step * 0.45);

  // 盈利/扣非采用独立居中坐标（支持负亏损显示在零轴下方）
  const pMin = Math.min(0, ...profits, ...deducts);
  const pMax = Math.max(0.05, ...profits, ...deducts);
  const pSpan = Math.max(0.1, pMax - pMin);
  const yProfit = (v) => padT + ((pMax - v) / pSpan) * cH;
  const yZero = yProfit(0);

  let revBars = '';
  let xLabels = '';
  const npPts = [];
  const dedPts = [];
  for (let i = 0; i < list.length; i++) {
    const cx = padL + (i + 0.5) * step;
    const rh = Math.max(2, (revs[i] / maxRev) * (cH * 0.72));
    const dName = list[i].reportDate || '';
    const tip = `${dName}｜营收 ${revs[i].toFixed(2)}亿 · 归母 ${profits[i].toFixed(2)}亿 · 扣非 ${deducts[i].toFixed(2)}亿`;
    revBars += `<rect x="${(cx - barW / 2).toFixed(1)}" y="${(padT + cH - rh).toFixed(1)}" width="${barW.toFixed(1)}" height="${rh.toFixed(1)}" rx="2" fill="rgba(59,130,246,0.28)" stroke="rgba(59,130,246,0.5)"><title>${tip}</title></rect>`;
    npPts.push(`${cx.toFixed(1)},${yProfit(profits[i]).toFixed(1)}`);
    dedPts.push(`${cx.toFixed(1)},${yProfit(deducts[i]).toFixed(1)}`);
    const lbl = String(dName).replace(/^20/, '');
    xLabels += `<text x="${cx.toFixed(1)}" y="${H - 10}" text-anchor="middle" fill="#64748b" font-size="10">${lbl}</text>`;
  }

  return `
    <svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;display:block">
      <text x="${padL}" y="15" fill="#60a5fa" font-size="10.5">■ 营业收入(亿)</text>
      <text x="${padL + 100}" y="15" fill="#f87171" font-size="10.5">━ 归母净利润(亿)</text>
      <text x="${padL + 215}" y="15" fill="#facc15" font-size="10.5">━ 扣非净利润(亿)</text>
      <line x1="${padL}" y1="${yZero.toFixed(1)}" x2="${W - padR}" y2="${yZero.toFixed(1)}" stroke="rgba(148,163,184,0.38)" stroke-dasharray="3,3" />
      <text x="${padL - 5}" y="${(yZero + 4).toFixed(1)}" text-anchor="end" fill="#94a3b8" font-size="10">0</text>
      <text x="${padL - 5}" y="${(padT + 8).toFixed(1)}" text-anchor="end" fill="#94a3b8" font-size="10">${pMax.toFixed(1)}亿</text>
      ${pMin < 0 ? `<text x="${padL - 5}" y="${(padT + cH).toFixed(1)}" text-anchor="end" fill="#4ade80" font-size="10">${pMin.toFixed(1)}亿</text>` : ''}
      ${revBars}
      ${npPts.length > 1 ? `<polyline fill="none" stroke="#ef4444" stroke-width="2" points="${npPts.join(' ')}" />` : ''}
      ${dedPts.length > 1 ? `<polyline fill="none" stroke="#facc15" stroke-width="1.8" stroke-dasharray="4,2" points="${dedPts.join(' ')}" />` : ''}
      ${npPts.map((pt, idx) => `<circle cx="${pt.split(',')[0]}" cy="${pt.split(',')[1]}" r="3" fill="${profits[idx] >= 0 ? '#ef4444' : '#22c55e'}" />`).join('')}
      ${xLabels}
    </svg>
  `;
}

function drawHolderSvg(trend = []) {
  if (!trend.length) return '<div class="muted" style="padding:18px">暂无股东户数走势</div>';
  const list = [...trend].reverse();
  const W = 540;
  const H = 220;
  const padL = 58;
  const padR = 54;
  const padT = 26;
  const padB = 34;
  const cW = W - padL - padR;
  const cH = H - padT - padB;

  const hs = list.map((x) => Number(x.holders || 0));
  const avgs = list.map((x) => Number(x.avgShares || 0));
  const maxH = Math.max(100, ...hs) * 1.1;
  const minA = Math.min(...avgs) * 0.9;
  const maxA = Math.max(100, ...avgs) * 1.08;
  const spanA = Math.max(1, maxA - minA);
  const step = cW / Math.max(1, list.length);
  const barW = Math.min(28, step * 0.48);

  let bars = '';
  let labels = '';
  const avgPts = [];
  for (let i = 0; i < list.length; i++) {
    const cx = padL + (i + 0.5) * step;
    const bh = Math.max(4, (hs[i] / maxH) * cH);
    const chg = list[i].changePct;
    const barCol = chg !== null && chg < 0 ? 'rgba(34,197,94,0.45)' : 'rgba(239,68,68,0.45)';
    bars += `<rect x="${(cx - barW / 2).toFixed(1)}" y="${(padT + cH - bh).toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="2" fill="${barCol}" />`;
    const ay = padT + ((maxA - avgs[i]) / spanA) * cH;
    avgPts.push(`${cx.toFixed(1)},${ay.toFixed(1)}`);
    labels += `<text x="${cx.toFixed(1)}" y="${H - 10}" text-anchor="middle" fill="#64748b" font-size="10">${list[i].date.slice(2)}</text>`;
  }

  return `
    <svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;display:block">
      <text x="${padL}" y="15" fill="#94a3b8" font-size="10.5">■ 股东户数(绿柱=户数减少/筹码集中 · 红柱=户数增加)</text>
      <text x="${W - padR}" y="15" text-anchor="end" fill="#facc15" font-size="10.5">━ 户均持股</text>
      <text x="${padL - 5}" y="${padT + 8}" text-anchor="end" fill="#94a3b8" font-size="10">${Math.round(maxH).toLocaleString()}户</text>
      <text x="${W - padR + 5}" y="${padT + 8}" fill="#facc15" font-size="10">${Math.round(maxA).toLocaleString()}股</text>
      ${bars}
      ${avgPts.length > 1 ? `<polyline fill="none" stroke="#facc15" stroke-width="2" points="${avgPts.join(' ')}" />` : ''}
      ${avgPts.map((pt) => `<circle cx="${pt.split(',')[0]}" cy="${pt.split(',')[1]}" r="3" fill="#facc15" />`).join('')}
      ${labels}
    </svg>
  `;
}

function renderF10Report(d) {
  activeF10 = d;
  document.getElementById('navKlineLink').href = `/kline.html?code=${d.code}`;
  const v = d.valuation || {};
  const p = d.profile || {};
  const sc = d.scores || {};
  const sh = d.shareholders || {};

  const watchBtnHtml = d.isWatchlist
    ? `<span class="badge badge-ok">⭐ 已在自选股</span>`
    : `<button type="button" class="btn btn-ghost btn-sm" onclick="quickAddWatch('${d.code}', '${d.name}')">⭐ 加入自选股</button>`;

  const main = document.getElementById('f10Main');
  main.innerHTML = `
    <!-- 1. 个股估值头图 -->
    <section class="card hero-f10">
      <div style="flex:1;min-width:280px">
        <div class="hero-title">
          <strong>${d.name}</strong>
          <span class="muted">${d.code}</span>
          <span class="hero-price ${colorCls(v.changePct)}">${fmtNum(v.price)}</span>
          <span class="${colorCls(v.changePct)}" style="font-weight:700;font-size:16px">${fmtPct(v.changePct)}</span>
          <span class="${toneCls(sc.gradeTone)}">${sc.gradeLabel}</span>
          ${watchBtnHtml}
        </div>
        <div class="hero-meta">
          <span class="meta-chip">行业：${p.industryEm}</span>
          <span class="meta-chip">市场：${p.market}</span>
          <span class="meta-chip">地域：${p.province}</span>
          <span class="meta-chip">实控人：${p.controller}${p.isCentralSoe ? ' (国资/央企)' : ''}</span>
          <span class="meta-chip">上市：${p.listingDate}</span>
          <span class="meta-chip">定价机制：<strong>${v.pricingRegime}</strong></span>
        </div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button type="button" id="btnRunF10Ai" class="btn btn-ai" onclick="runF10AiDeepAnalysis('${d.code}', false)">🤖 AI 大模型深度解读公告与财报</button>
        <a href="/kline.html?code=${d.code}" class="btn btn-pri">⚡ 去分时做 T + K 线看盘</a>
      </div>
      <div class="val-strip">
        <div class="val-cell"><div class="val-k">滚动市盈率 PE(TTM)</div><div class="val-v">${fmtNum(v.peTtm)}</div></div>
        <div class="val-cell"><div class="val-k">市净率 PB</div><div class="val-v">${fmtNum(v.pb)}</div></div>
        <div class="val-cell"><div class="val-k">每股净资产 BPS</div><div class="val-v">${fmtNum(v.bps)} 元</div></div>
        <div class="val-cell"><div class="val-k">总市值 / 流通市值</div><div class="val-v">${fmtNum(v.totalMvYi, 1)}亿 / ${fmtNum(v.circMvYi, 1)}亿</div></div>
        <div class="val-cell"><div class="val-k">当日换手率</div><div class="val-v">${v.turnoverPct !== null ? `${Number(v.turnoverPct).toFixed(2)}%` : '--'}</div></div>
        <div class="val-cell"><div class="val-k">近12月股息率 / 最新方案</div><div class="val-v ${v.impliedYieldPct >= 3 ? 'down' : ''}">${v.impliedYieldPct !== null ? `${v.impliedYieldPct}%` : '暂无'} <span class="muted" style="font-size:11px">${v.latestDivPlan}</span></div></div>
      </div>
    </section>

    <!-- 1.5 AI 大模型深度解读公告与财报（按需触发，0 闲置消耗） -->
    <section class="card ai-report-card" id="f10AiReportCard" style="display:none">
      <div class="card-head">
        <div>
          <h2 id="f10AiTitle">🤖 AI 大模型深度解读：最新公告 + 财报质量 + 筹码博弈</h2>
          <div id="f10AiMeta" class="muted" style="margin-top:2px"></div>
        </div>
        <button type="button" id="btnRefreshF10Ai" class="btn btn-ghost btn-sm" onclick="runF10AiDeepAnalysis('${d.code}', true)">🔄 重新解读</button>
      </div>
      <div id="f10AiBody" class="ai-md-body"></div>
    </section>

    <!-- 2. 金融专业评分 & 四大市场影响传导 -->
    <section class="card">
      <div class="card-head">
        <h2>🏦 金融专业视角：F10 五维评分与市场影响传导</h2>
        <span class="muted">最新财报：${d.financialSeries?.[0]?.reportDate || '--'}（披露 ${d.financialSeries?.[0]?.noticeDate || '--'}）· 股东截止：${sh.latestPeriod || '--'}</span>
      </div>
      <div class="verdict-layout">
        <div class="score-box">
          <div style="display:flex;justify-content:space-between;align-items:baseline">
            <div>
              <div class="muted">F10 基本面综合分</div>
              <div class="score-num ${sc.total >= 70 ? 'down' : sc.total < 45 ? 'up' : 'warn'}">${sc.total}<span style="font-size:15px;color:#94a3b8"> / 100</span></div>
            </div>
            <span class="${toneCls(sc.gradeTone)}">${sc.grade} 级</span>
          </div>
          ${(sc.dimensions || [])
            .map(
              (dim) => `<div class="dim-row">
                <div class="dim-top"><span>${dim.name}</span><strong>${dim.score} / ${dim.max}</strong></div>
                <div class="bar-bg"><div class="bar-fill" style="width:${Math.round((dim.score / dim.max) * 100)}%"></div></div>
              </div>`
            )
            .join('')}
        </div>

        <div class="impact-grid">
          ${(d.impactAssessments || [])
            .map(
              (imp) => `<div class="imp-card ${imp.tone}">
                <div class="imp-title">${imp.title}</div>
                <div class="imp-text">${imp.summary}</div>
              </div>`
            )
            .join('')}
        </div>
      </div>

      <div class="driver-grid">
        ${(sc.dimensions || [])
          .filter((dim) => dim.drivers && dim.drivers.length > 0)
          .map(
            (dim) => `<div class="drv-box">
              <h4>📌 ${dim.name}（${dim.score}/${dim.max}分）拆解依据</h4>
              <ul>${dim.drivers.map((txt) => `<li>• ${txt}</li>`).join('')}</ul>
            </div>`
          )
          .join('')}
      </div>
    </section>

    <!-- 3. 可视化趋势图 -->
    <section class="split-2">
      <div class="card">
        <div class="card-head">
          <h2>📊 多期营收、归母与扣非净利润趋势</h2>
          <span class="muted">识别“主业盈利 vs 非经常损益”</span>
        </div>
        <div class="chart-box">${drawFinancialSvg(d.financialSeries || [])}</div>
      </div>
      <div class="card">
        <div class="card-head">
          <h2>👥 股东户数与户均持股走势（筹码集中度）</h2>
          <span class="muted">绿柱=户数下降（筹码趋集中）</span>
        </div>
        <div class="chart-box">${drawHolderSvg(sh.holderCountTrend || [])}</div>
      </div>
    </section>

    <!-- 4. 多期核心财务指标对比表 -->
    <section class="card">
      <div class="card-head">
        <h2>📑 多期核心财务指标对比（${p.orgType || '通用'}口径）</h2>
        <span class="muted">红色正增长 / 绿色负值亏损</span>
      </div>
      <div class="table-wrap">
        <table class="f10-table">
          <thead>
            <tr>
              <th>报告期</th>
              <th>营业收入</th>
              <th>营收同比</th>
              <th>归母净利润</th>
              <th>归母同比</th>
              <th>扣非净利润</th>
              <th>扣非同比</th>
              <th>毛利率</th>
              <th>净利率</th>
              <th>ROE</th>
              <th>每股现金流</th>
              <th>资产负债率</th>
              <th>流动比率</th>
            </tr>
          </thead>
          <tbody>
            ${(d.financialSeries || [])
              .map(
                (r) => `<tr>
                  <td><strong>${r.reportDate}</strong></td>
                  <td>${fmtYiWan(r.rev)}</td>
                  <td class="${colorCls(r.revYoy)}">${fmtPct(r.revYoy)}</td>
                  <td class="${colorCls(r.netProfit)}">${fmtYiWan(r.netProfit)}</td>
                  <td class="${colorCls(r.netProfitYoy)}">${fmtPct(r.netProfitYoy)}</td>
                  <td class="${colorCls(r.deductProfit)}"><strong>${fmtYiWan(r.deductProfit)}</strong></td>
                  <td class="${colorCls(r.deductProfitYoy)}">${fmtPct(r.deductProfitYoy)}</td>
                  <td>${r.grossMargin !== null ? `${Number(r.grossMargin).toFixed(2)}%` : '--'}</td>
                  <td class="${colorCls(r.netMargin)}">${r.netMargin !== null ? `${Number(r.netMargin).toFixed(2)}%` : '--'}</td>
                  <td class="${colorCls(r.roe)}"><strong>${r.roe !== null ? `${Number(r.roe).toFixed(2)}%` : '--'}</strong></td>
                  <td class="${colorCls(r.ocfPerShare)}">${fmtNum(r.ocfPerShare)}</td>
                  <td>${r.debtRatio !== null ? `${Number(r.debtRatio).toFixed(2)}%` : '--'}</td>
                  <td>${fmtNum(r.currentRatio)}</td>
                </tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>
    </section>

    <!-- 5. 股东结构 & 筹码明细 -->
    <section class="split-2">
      <div class="card">
        <div class="card-head">
          <h2>🏛️ 前十大流通股东（截止 ${sh.latestPeriod || '--'}）</h2>
          <span class="muted">${sh.upcomingUnlocks?.length ? `⚠️ 半年内有${sh.upcomingUnlocks.length}笔限售解禁` : '✅ 半年内无限售解禁冲击'}</span>
        </div>
        <div class="table-wrap">
          <table class="f10-table">
            <thead><tr><th>#</th><th>股东名称</th><th>持股数</th><th>占流通比</th><th>较上期变动</th></tr></thead>
            <tbody>
              ${(sh.top10Float || [])
                .map((h) => {
                  const isAdd = String(h.change).includes('新进') || String(h.change).startsWith('+') || Number(h.change) > 0;
                  const isSub = String(h.change).startsWith('-');
                  return `<tr>
                    <td>${h.rank}</td>
                    <td style="max-width:220px;overflow:hidden;text-overflow:ellipsis" title="${h.name}"><strong>${h.name}</strong></td>
                    <td>${h.shares ? `${(h.shares / 1e4).toFixed(1)}万` : '--'}</td>
                    <td>${h.ratioPct}%</td>
                    <td class="${isAdd ? 'up' : isSub ? 'down' : 'muted'}"><strong>${h.change}</strong></td>
                  </tr>`;
                })
                .join('') || '<tr><td colspan="5" class="muted">暂无流通股东明细</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <h2>👥 股东户数变化 & 💳 近 5 日融资融券</h2>
          <span class="muted">监控筹码分散度与杠杆资金流向</span>
        </div>
        <div class="table-wrap" style="margin-bottom:12px">
          <table class="f10-table">
            <thead><tr><th>统计日期</th><th>股东户数</th><th>较上期变动</th><th>户均流通股</th><th>筹码集中度</th></tr></thead>
            <tbody>
              ${(sh.holderCountTrend || [])
                .map(
                  (g) => `<tr>
                    <td>${g.date}</td>
                    <td><strong>${Number(g.holders || 0).toLocaleString()}</strong></td>
                    <td class="${g.changePct < 0 ? 'down' : g.changePct > 0 ? 'up' : ''}"><strong>${fmtPct(g.changePct)}</strong></td>
                    <td>${Math.round(g.avgShares || 0).toLocaleString()} 股</td>
                    <td>${g.focus}</td>
                  </tr>`
                )
                .join('')}
            </tbody>
          </table>
        </div>
        <div class="table-wrap">
          <table class="f10-table">
            <thead><tr><th>交易日</th><th>融资余额</th><th>当日融资净买入</th><th>融券余额</th></tr></thead>
            <tbody>
              ${(d.marginTrend || [])
                .map(
                  (r) => `<tr>
                    <td>${r.date}</td>
                    <td>${fmtYiWan(r.finBalance)}</td>
                    <td class="${colorCls(r.netBuy)}"><strong>${r.netBuy >= 0 ? '+' : ''}${fmtYiWan(r.netBuy)}</strong></td>
                    <td>${fmtYiWan(r.loanBalance)}</td>
                  </tr>`
                )
                .join('') || '<tr><td colspan="4" class="muted">非融资融券标的或暂无数据</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- 6. 主营构成 + 管理层评述 + 核心题材 + 公告大事 -->
    <section class="split-2">
      <div class="card">
        <div class="card-head">
          <h2>🏭 主营业务构成与经营评述</h2>
          <span class="muted">高毛利赛道决定盈利弹性</span>
        </div>
        <div class="table-wrap" style="margin-bottom:10px">
          <table class="f10-table">
            <thead><tr><th>业务/产品分类</th><th>主营收入</th><th>营收占比</th><th>业务毛利率</th></tr></thead>
            <tbody>
              ${(d.businessMix || [])
                .map(
                  (b) => `<tr>
                    <td><strong>${b.name}</strong></td>
                    <td>${fmtYiWan(b.income)}</td>
                    <td>${b.ratioPct !== null ? `${b.ratioPct}%` : '--'}</td>
                    <td>${b.grossMarginPct !== null ? `${b.grossMarginPct}%` : '--'}</td>
                  </tr>`
                )
                .join('') || '<tr><td colspan="4" class="muted">暂无分业务构成披露</td></tr>'}
            </tbody>
          </table>
        </div>
        ${p.mgmtReview ? `<div class="review-box"><strong>📢 管理层经营环境评述：</strong><br/>${p.mgmtReview}</div>` : ''}
      </div>

      <div class="card">
        <div class="card-head">
          <h2>💰 历次分红融资与重要事件 / 公告</h2>
        </div>
        <div class="table-wrap" style="margin-bottom:10px">
          <table class="f10-table">
            <thead><tr><th>公告日</th><th>分红/送转方案</th><th>进度</th><th>除权除息日</th></tr></thead>
            <tbody>
              ${(d.dividends || [])
                .map((dv) => `<tr><td>${dv.noticeDate}</td><td><strong>${dv.plan}</strong></td><td>${dv.progress}</td><td>${dv.exDate}</td></tr>`)
                .join('') || '<tr><td colspan="4" class="muted">暂无分红记录</td></tr>'}
            </tbody>
          </table>
        </div>
        ${(d.upcomingEvents || []).length ? `<div class="review-box" style="margin-bottom:8px"><strong>⏰ 操盘大事提醒：</strong>${d.upcomingEvents.map((e) => `<div style="margin-top:3px">• [${e.date}] ${e.type}：${e.content}</div>`).join('')}</div>` : ''}
        ${(d.announcements || []).length ? `<div class="review-box"><strong>📰 最新公告：</strong>${d.announcements.map((a) => `<div style="margin-top:3px">• [${a.date}] ${a.title}</div>`).join('')}</div>` : ''}
      </div>
    </section>

    <!-- 7. 核心题材与公司简介 -->
    <section class="card">
      <div class="card-head">
        <h2>🧩 核心题材要点 & 公司简介</h2>
        <span class="muted">${p.orgName}</span>
      </div>
      ${(d.themes || []).length ? `<div class="theme-grid" style="margin-bottom:12px">${d.themes.map((t) => `<div class="theme-item"><div class="theme-k">🔹 ${t.keyword}</div><div class="theme-v">${t.content}</div></div>`).join('')}</div>` : ''}
      ${p.intro ? `<div class="review-box"><strong>🏢 公司简介：</strong>${p.intro}</div>` : ''}
    </section>
  `;
}

async function loadF10Stock(code, forceRefresh = false) {
  if (!code) {
    document.getElementById('f10Main').innerHTML =
      '<div class="loading-box">还没有选择分析标的，请在左侧输入任意 6 位 A 股代码加入自选股，或点击持仓股查看 F10 深度分析。</div>';
    return;
  }
  selectedCode = code;
  const u = new URL(window.location.href);
  u.searchParams.set('code', code);
  window.history.replaceState({}, '', u);
  renderSidebar();

  const badge = document.getElementById('f10StatusBadge');
  badge.className = 'badge badge-info';
  badge.textContent = `分析 ${code} 中...`;

  try {
    const data = await api(`/api/f10/${code}${forceRefresh ? '?refresh=1' : ''}`);
    renderF10Report(data);
    badge.className = 'badge badge-ok';
    badge.textContent = `已分析 ${data.name}(${data.code}) · ${new Date(data.fetchedAt).toTimeString().slice(0, 8)}`;
  } catch (err) {
    badge.className = 'badge badge-danger';
    badge.textContent = `加载失败`;
    document.getElementById('f10Main').innerHTML = `<div class="loading-box up">❌ ${code} F10 分析加载失败：${err.message}</div>`;
  }
}

window.selectF10Stock = (code) => loadF10Stock(code, false);

const f10AiClientCache = new Map();

function escapeHtmlSafe(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function renderSimpleMarkdown(md) {
  const lines = escapeHtmlSafe(md).split(/\r?\n/);
  let html = '';
  let inUl = false;
  const fmtInline = (t) => t.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      if (inUl) { html += '</ul>'; inUl = false; }
      continue;
    }
    if (line.startsWith('### ')) {
      if (inUl) { html += '</ul>'; inUl = false; }
      html += `<h3>${fmtInline(line.slice(4))}</h3>`;
    } else if (line.startsWith('## ') || line.startsWith('# ')) {
      if (inUl) { html += '</ul>'; inUl = false; }
      html += `<h2>${fmtInline(line.replace(/^#+\s+/, ''))}</h2>`;
    } else if (/^[-*•]\s+/.test(line) || /^\d+\.\s+/.test(line)) {
      if (!inUl) { html += '<ul>'; inUl = true; }
      html += `<li>${fmtInline(line.replace(/^([-*•]|\d+\.)\s+/, ''))}</li>`;
    } else {
      if (inUl) { html += '</ul>'; inUl = false; }
      html += `<p>${fmtInline(line)}</p>`;
    }
  }
  if (inUl) html += '</ul>';
  return html;
}

function displayF10AiCard(res) {
  const card = document.getElementById('f10AiReportCard');
  const meta = document.getElementById('f10AiMeta');
  const body = document.getElementById('f10AiBody');
  if (!card || !body) return;
  card.style.display = 'block';
  const tokStr = res.usage?.total_tokens ? ` · 消耗 ${res.usage.total_tokens} tokens` : '';
  if (meta) {
    meta.textContent = `引擎：${res.layer} (${res.model}) · 覆盖最新 ${res.announcementCount} 条公告 + ${res.latestReportDate} 财报 · ${new Date(res.generatedAt).toLocaleTimeString('zh-CN')}${res.cached ? '（缓存）' : ''}${tokStr}`;
  }
  const reasonHtml = res.reasoning
    ? `<details style="margin-bottom:8px;font-size:12px;color:#94a3b8"><summary style="cursor:pointer">查看大模型深度推理过程</summary><div style="margin-top:6px;white-space:pre-wrap;padding:8px;background:rgba(15,23,42,0.7);border-radius:6px">${escapeHtmlSafe(res.reasoning)}</div></details>`
    : '';
  body.innerHTML = reasonHtml + renderSimpleMarkdown(res.markdown);
}

window.runF10AiDeepAnalysis = async (code, forceRefresh = false) => {
  const card = document.getElementById('f10AiReportCard');
  const meta = document.getElementById('f10AiMeta');
  const body = document.getElementById('f10AiBody');
  const btn = document.getElementById('btnRunF10Ai');

  if (!forceRefresh && f10AiClientCache.has(code)) {
    displayF10AiCard(f10AiClientCache.get(code));
    card?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    return;
  }

  if (card) card.style.display = 'block';
  if (meta) meta.textContent = '正在调用你配置的云端大模型深度研读最新公告与近 5 期财报，请稍候（约 5～20 秒）...';
  if (body) body.innerHTML = '<div class="loading-box" style="padding:18px">🤖 AI 大模型正在逐条分析公司最新公告、财报扣非质量、两融与筹码变化...</div>';
  if (btn) {
    btn.disabled = true;
    btn.textContent = '🤖 AI 深度解读中...';
  }
  try {
    const cloudLlm = window.PatSync?.getActiveCloudLlmForRequest?.() || undefined;
    const res = await api(`/api/f10/${code}/ai-report`, {
      method: 'POST',
      body: JSON.stringify({ refresh: forceRefresh, llmConfig: cloudLlm }),
    });
    f10AiClientCache.set(code, res);
    displayF10AiCard(res);
  } catch (err) {
    if (meta) meta.textContent = '调用失败';
    if (body) body.innerHTML = `<div class="up" style="padding:10px">❌ AI 解读失败：${escapeHtmlSafe(err.message)}</div>`;
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '🤖 AI 大模型深度解读公告与财报';
    }
  }
};

window.quickAddWatch = async (code, name) => {
  const added = await api('/api/watchlist', { method: 'POST', body: JSON.stringify({ code, name }) });
  if (IS_CLOUD_HOST) {
    const rmW = getRemovedWatchlistSet();
    rmW.delete(code);
    localStorage.setItem('pat_removed_watchlist', JSON.stringify([...rmW]));
    const customWl = readLsJson('pat_local_watchlist', []).filter((w) => w.code !== code);
    customWl.push({ code, name: added?.item?.name || name || code, addedAt: new Date().toISOString() });
    localStorage.setItem('pat_local_watchlist', JSON.stringify(customWl));
  }
  await refreshAllLists(code);
};

window.deleteHoldingStock = async (code) => {
  if (IS_CLOUD_HOST) {
    const rm = getRemovedHoldingsSet();
    rm.add(code);
    localStorage.setItem('pat_removed_holdings', JSON.stringify([...rm]));
  }
  try {
    await api(`/api/holdings/${code}`, { method: 'DELETE' });
  } catch {}
  const nextState = applyLocalOverrides(await api('/api/state'));
  appState = nextState;
  const nextDefault = nextState.watchlist?.[0]?.code || nextState.holdings?.[0]?.code || '';
  if (selectedCode === code) selectedCode = nextDefault;
  await refreshAllLists(selectedCode);
};

window.deleteWatchStock = async (code) => {
  if (IS_CLOUD_HOST) {
    const rm = getRemovedWatchlistSet();
    rm.add(code);
    localStorage.setItem('pat_removed_watchlist', JSON.stringify([...rm]));
    const customWl = readLsJson('pat_local_watchlist', []).filter((w) => w.code !== code);
    localStorage.setItem('pat_local_watchlist', JSON.stringify(customWl));
  }
  try {
    await api(`/api/watchlist/${code}`, { method: 'DELETE' });
  } catch {}
  const nextState = applyLocalOverrides(await api('/api/state'));
  appState = nextState;
  const nextDefault = nextState.watchlist?.[0]?.code || nextState.holdings?.[0]?.code || '';
  if (selectedCode === code) selectedCode = nextDefault;
  await refreshAllLists(selectedCode);
};

async function refreshAllLists(targetCode = selectedCode) {
  appState = applyLocalOverrides(await api('/api/state'));
  if (!targetCode) {
    targetCode = appState.watchlist?.[0]?.code || appState.holdings?.[0]?.code || '';
  }
  renderSidebar();
  if (targetCode) await loadF10Stock(targetCode, false);
  try {
    let qs = '';
    if (window.PatSync?.IS_CLOUD) {
      const wlCodes = window.PatSync.getWatchlistCodes(appState);
      qs = `?codes=${encodeURIComponent(wlCodes.join(','))}`;
    }
    const ov = await api(`/api/f10/watchlist-overview${qs}`);
    wlOverview = ov.items || [];
    renderSidebar();
  } catch {}
}

document.getElementById('btnRefreshF10').addEventListener('click', () => {
  if (selectedCode) loadF10Stock(selectedCode, true);
});

document.getElementById('f10AddForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = document.getElementById('f10CodeInput');
  const errEl = document.getElementById('f10AddErr');
  errEl.textContent = '';
  const code = input.value.trim();
  if (!/^\d{6}$/.test(code)) {
    errEl.textContent = '请输入 6 位数字 A 股代码';
    return;
  }
  try {
    const added = await api('/api/watchlist', { method: 'POST', body: JSON.stringify({ code }) });
    if (IS_CLOUD_HOST) {
      const rmW = getRemovedWatchlistSet();
      rmW.delete(code);
      localStorage.setItem('pat_removed_watchlist', JSON.stringify([...rmW]));
      const customWl = readLsJson('pat_local_watchlist', []).filter((w) => w.code !== code);
      customWl.push({ code, name: added?.item?.name || code, addedAt: new Date().toISOString() });
      localStorage.setItem('pat_local_watchlist', JSON.stringify(customWl));
    }
    input.value = '';
    selectedCode = code;
    await refreshAllLists(code);
  } catch (err) {
    errEl.textContent = err.message;
  }
});

refreshAllLists(selectedCode);

window.addEventListener('storage', () => {
  refreshAllLists(selectedCode);
});
