let dashState = null;
let selectedCode = new URLSearchParams(window.location.search).get('code') || '000001';
let viewMode = 'split'; // 'split' | 'intraday' | 'kline'
let klinePeriod = '5m'; // 默认 5 分钟 K 线（当日做 T 主力周期）
let lastIntraday = null;
let lastKline = null;
let countdownTimer = null;
let nextSec = 3;
let loadSeq = 0;
let activeSwitchCtrl = null;
let preloadStarted = false;
const clientCache = new Map();
const preMarketCache = new Map();

function renderPreMarketDrawer(data) {
  const box = document.getElementById('preMarketDrawerBody');
  if (!box) return;
  if (!data || !data.plan) {
    box.innerHTML = '<div class="muted" style="font-size:11.5px">暂无盘前推演数据</div>';
    return;
  }
  const env = data.macroEnv || {};
  const p = data.plan;
  const tv = env.turnover || {};
  const sent = env.sentiment || {};
  const toneCls = p.biasTone === 'sell' ? 'sell' : p.biasTone === 'buy' ? 'buy' : p.biasTone === 'warn' ? 'warn' : 'wait';
  const tvStr = tv.hasRealAmount ? `两市 ${Number(tv.totalYi || 0).toFixed(0)}亿(${tv.changePct >= 0 ? '+' : ''}${tv.changePct}%)` : `量能 ${tv.label || '--'}`;
  const sentStr = sent.limitUpCount != null ? `涨停${sent.limitUpCount}/跌停${sent.limitDownCount}·炸板${sent.blownRatePct}%` : '';

  box.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:6px">
      <span class="action-pill ${toneCls}" style="font-size:11px;padding:2px 7px">${p.biasLabel}</span>
      <span class="muted" style="font-size:10.5px">基于 ${data.refTradeDate || ''} 收盘</span>
    </div>
    <div style="font-size:11.5px;line-height:1.5;color:#cbd5e1;margin-bottom:6px">
      <div><strong>大盘</strong>：${env.regimeLabel || '--'}（${env.score ?? '--'}分）</div>
      <div class="muted" style="font-size:11px">${tvStr}${sentStr ? ` · ${sentStr}` : ''}</div>
      <div><strong>昨K</strong>：${p.prevDayPattern?.patternLabel || '--'}（量比 ${p.prevDayPattern?.volRatio5 ?? '--'}）</div>
      <div><strong>基本面</strong>：${p.f10?.summary || '--'}</div>
    </div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:5px;margin-bottom:6px;font-size:11px">
      <div style="background:rgba(239,68,68,0.1);border:1px solid rgba(239,68,68,0.28);border-radius:6px;padding:4px 6px">
        <div class="muted">盘前反T卖区</div>
        <strong class="up">${p.zones.sellZoneLow.toFixed(2)}~${p.zones.sellZoneHigh.toFixed(2)}</strong>
      </div>
      <div style="background:rgba(34,197,94,0.1);border:1px solid rgba(34,197,94,0.28);border-radius:6px;padding:4px 6px">
        <div class="muted">${p.allowForwardT ? '盘前买T/接回区' : '仅回补观察区(禁正T)'}</div>
        <strong class="down">${p.zones.buyZoneLow.toFixed(2)}~${p.zones.buyZoneHigh.toFixed(2)}</strong>
      </div>
    </div>
    ${p.riskFlags?.length ? `<div style="font-size:11px;color:#fcd34d;line-height:1.45">⚠️ ${p.riskFlags[0]}</div>` : ''}
    <div style="margin-top:5px;text-align:right">
      <a href="/#premarket" style="font-size:11px;color:#7dd3fc;text-decoration:none">查看全账户盘前 3 剧本详情 →</a>
    </div>
  `;
}

async function loadPreMarketForDrawer(code) {
  const hit = preMarketCache.get(code);
  if (hit && Date.now() - hit.ts < 15 * 60 * 1000) {
    renderPreMarketDrawer(hit.data);
    return;
  }
  try {
    const data = await api(`/api/premarket?code=${code}`);
    preMarketCache.set(code, { data, ts: Date.now() });
    if (selectedCode === code) renderPreMarketDrawer(data);
  } catch {}
}

function renderOrderBookDrawer(ob, prevClose) {
  const box = document.getElementById('orderBookDrawerBody');
  if (!box) return;
  if (!ob || (!ob.bids?.length && !ob.asks?.length)) {
    box.innerHTML = '<div class="muted" style="font-size:11.5px">暂未获取到实时五档盘口数据（休市或数据源回退中）</div>';
    return;
  }
  const maxVol = Math.max(1, ...(ob.asks || []).map((x) => x.vol), ...(ob.bids || []).map((x) => x.vol));
  const askRows = [...(ob.asks || [])]
    .reverse()
    .map((a) => {
      const w = Math.min(100, Math.round((a.vol / maxVol) * 100));
      const pCls = prevClose > 0 ? (a.price > prevClose ? 'up' : a.price < prevClose ? 'down' : '') : '';
      return `<div class="ob-row"><div class="ob-bar ask" style="width:${w}%"></div><span class="muted">卖${a.level}</span><strong class="${pCls}">${a.price.toFixed(2)}</strong><span class="ob-vol">${a.vol}</span></div>`;
    })
    .join('');
  const bidRows = (ob.bids || [])
    .map((b) => {
      const w = Math.min(100, Math.round((b.vol / maxVol) * 100));
      const pCls = prevClose > 0 ? (b.price > prevClose ? 'up' : b.price < prevClose ? 'down' : '') : '';
      return `<div class="ob-row"><div class="ob-bar bid" style="width:${w}%"></div><span class="muted">买${b.level}</span><strong class="${pCls}">${b.price.toFixed(2)}</strong><span class="ob-vol">${b.vol}</span></div>`;
    })
    .join('');
  const totAct = (ob.outerVol || 0) + (ob.innerVol || 0);
  const outerPct = totAct > 0 ? Math.round((ob.outerVol / totAct) * 100) : 50;
  const toneCls = ob.pressureTone === 'ok' ? 'badge-ok' : ob.pressureTone === 'danger' ? 'badge-danger' : ob.pressureTone === 'warn' ? 'badge-warn' : 'badge-info';

  box.innerHTML = `
    <div class="ob-head-stats">
      <span class="badge ${toneCls}" style="font-size:10.5px">${ob.pressureLabel}</span>
      <span>委比 <strong class="${ob.weibiPct >= 0 ? 'up' : 'down'}">${ob.weibiPct >= 0 ? '+' : ''}${ob.weibiPct}%</strong></span>
    </div>
    <div class="ob-rows">
      ${askRows}
      <div class="ob-divider"></div>
      ${bidRows}
    </div>
    <div class="ob-meter-wrap">
      <div style="display:flex;justify-content:space-between">
        <span class="up">外盘(主动买) ${ob.outerVol || 0}</span>
        <span class="down">内盘(主动卖) ${ob.innerVol || 0}</span>
      </div>
      <div class="ob-meter">
        <div class="ob-meter-outer" style="width:${outerPct}%"></div>
        <div class="ob-meter-inner" style="width:${100 - outerPct}%"></div>
      </div>
      <div class="muted" style="margin-top:3px">主动净买入：<strong class="${ob.activeNetVol >= 0 ? 'up' : 'down'}">${ob.activeNetVol >= 0 ? '+' : ''}${ob.activeNetVol} 手 (${ob.activeRatioPct >= 0 ? '+' : ''}${ob.activeRatioPct}%)</strong></div>
    </div>
  `;
}

// 半边 T 实时追踪（支持本地持久 + 云端浏览器 localStorage 隔离 + 实操专属语音提醒）
const halfTPeakProfitMap = new Map();
const halfTAlertCooldowns = new Map();

function readSuggestSoundPref() {
  const v = localStorage.getItem('pat_sound_suggest_enabled');
  if (v !== null) return v !== '0';
  return localStorage.getItem('pat_sound_enabled') !== '0';
}

function readTradeSoundPref() {
  const v = localStorage.getItem('pat_sound_trade_enabled');
  return v !== '0';
}

let suggestSoundEnabled = readSuggestSoundPref();
let tradeSoundEnabled = readTradeSoundPref();

function getTodayStrLocal() {
  const d = new Date(Date.now() + 8 * 3600000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function getEffectiveOpenLegs() {
  const today = getTodayStrLocal();
  if (IS_CLOUD_HOST) {
    return readLsJson('pat_open_legs', []).filter((x) => x.date === today);
  }
  return (dashState?.intradayOpenLegs || []).filter((x) => x.date === today);
}

function calcQuickFeeNet(sellPrice, buyPrice, shares) {
  const cfg = dashState?.feeConfig || { commissionRate: 0.00025, minCommission: 5, stampTaxRate: 0.0005, transferFeeRate: 0.00001 };
  const sAmt = sellPrice * shares;
  const bAmt = buyPrice * shares;
  const sFee = Math.max(cfg.minCommission ?? 5, sAmt * (cfg.commissionRate ?? 0.00025)) + sAmt * (cfg.stampTaxRate ?? 0.0005) + sAmt * (cfg.transferFeeRate ?? 0.00001);
  const bFee = Math.max(cfg.minCommission ?? 5, bAmt * (cfg.commissionRate ?? 0.00025)) + bAmt * (cfg.transferFeeRate ?? 0.00001);
  const totalFee = Number((sFee + bFee).toFixed(2));
  const gross = Number(((sellPrice - buyPrice) * shares).toFixed(2));
  const net = Number((gross - totalFee).toFixed(2));
  return { gross, totalFee, net, breakEvenDelta: shares > 0 ? Number((totalFee / shares).toFixed(3)) : 0 };
}

function computeHalfTStatus(leg, marketData) {
  const curP = Number(marketData?.currentPrice || 0);
  const isRev = leg.legSide === 'SOLD_FIRST';
  const sim = calcQuickFeeNet(isRev ? leg.entryPrice : curP, isRev ? curP : leg.entryPrice, leg.shares);
  const breakEvenPrice = isRev
    ? Number((leg.entryPrice - sim.breakEvenDelta).toFixed(2))
    : Number((leg.entryPrice + sim.breakEvenDelta).toFixed(2));

  const prevPeak = halfTPeakProfitMap.get(leg.id) ?? sim.net;
  const peakNet = Math.max(prevPeak, sim.net);
  halfTPeakProfitMap.set(leg.id, peakNet);
  const drawdownFromPeak = Number((peakNet - sim.net).toFixed(2));
  const showProtectWarn = peakNet >= 15 && drawdownFromPeak >= Math.max(8, peakNet * 0.35);

  const tSellLow = Number(marketData?.tSellLow ?? marketData?.tSellLine ?? 0);
  const tBuyHigh = Number(marketData?.tBuyHigh ?? marketData?.tBuyLine ?? 0);
  const sellTh = Number(marketData?.sellThreshold || 62);
  const buyTh = Number(marketData?.buyThreshold || 62);
  const iSellScore = Number(marketData?.intradaySellScore || 0);
  const iBuyScore = Number(marketData?.intradayBuyScore || 0);
  const priceGainPct = leg.entryPrice > 0
    ? isRev
      ? ((leg.entryPrice - curP) / leg.entryPrice) * 100
      : ((curP - leg.entryPrice) / leg.entryPrice) * 100
    : 0;

  let hitTarget = false;
  let targetReason = '';
  if (!isRev) {
    // 正T（已先买）：适合卖出的位子
    if (sim.net >= 10 && tSellLow > 0 && curP >= tSellLow) {
      hitTarget = true;
      targetReason = `现价 ${curP.toFixed(2)} 已进入分时卖T区(≥${tSellLow.toFixed(2)})`;
    } else if (sim.net >= 10 && iSellScore >= sellTh) {
      hitTarget = true;
      targetReason = `分时卖T共振达标(${iSellScore}分)`;
    } else if (sim.net >= 15 && priceGainPct >= 1.2) {
      hitTarget = true;
      targetReason = `较买入价已涨 +${priceGainPct.toFixed(2)}%`;
    }
  } else {
    // 反T（已先卖）：适合接回的位子
    if (sim.net >= 10 && tBuyHigh > 0 && curP <= tBuyHigh) {
      hitTarget = true;
      targetReason = `现价 ${curP.toFixed(2)} 已进入分时买T区(≤${tBuyHigh.toFixed(2)})`;
    } else if (sim.net >= 10 && iBuyScore >= buyTh) {
      hitTarget = true;
      targetReason = `分时买T共振达标(${iBuyScore}分)`;
    } else if (sim.net >= 15 && priceGainPct >= 1.2) {
      hitTarget = true;
      targetReason = `较卖出价已回落 -${priceGainPct.toFixed(2)}%`;
    }
  }

  return {
    isRev,
    curP,
    sim,
    breakEvenPrice,
    peakNet,
    drawdownFromPeak,
    showProtectWarn,
    hitTarget,
    targetReason,
    tSellLow,
    tBuyHigh,
  };
}

function evaluateHalfTAlerts(marketData, { allowVoice = true } = {}) {
  if (!marketData || !marketData.code || !(Number(marketData.currentPrice) > 0)) return null;
  const leg = getEffectiveOpenLegs().find((x) => x.code === marketData.code);
  if (!leg) return null;

  const st = computeHalfTStatus(leg, marketData);
  const isTradingNow = dashState?.simulation?.marketSession?.isTrading === true;
  if (!isTradingNow) return st;

  const stockName = marketData.name || leg.name || leg.code;
  const actionVerb = st.isRev ? '接回' : '卖出';
  const modeLabel = st.isRev ? '反T' : '正T';
  const now = Date.now();
  const COOL_MS = 5 * 60 * 1000;

  if (st.showProtectWarn) {
    const k = `${leg.id}_drawdown`;
    if (now - (halfTAlertCooldowns.get(k) || 0) > COOL_MS) {
      halfTAlertCooldowns.set(k, now);
      const title = `🎯 实操利润回撤锁利 · ${stockName}`;
      const body = `本笔${modeLabel}浮盈已从峰值 +${st.peakNet.toFixed(1)} 元回吐至 ${fmtSigned(st.sim.net, '元')}，现价 ${st.curP.toFixed(2)}，建议尽快${actionVerb}锁利！`;
      if (allowVoice && tradeSoundEnabled) {
        playSignalTone('TRADE_WARN', 'trade');
        const netWord = st.sim.net >= 0 ? `当前净赚 ${Math.round(st.sim.net)} 元` : `当前浮亏 ${Math.abs(Math.round(st.sim.net))} 元`;
        setTimeout(() => speakChineseAlert(`${stockName}，实操利润回撤提醒，${netWord}，建议尽快${actionVerb}锁利`, false, 'trade'), 220);
      }
      showSignalToast({
        title,
        body,
        tone: 'warn',
        onClick: () => {
          if (selectedCode !== leg.code) window.switchStock(leg.code);
        },
      });
      if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
        try { new Notification(title, { body }); } catch {}
      }
    }
  } else if (st.hitTarget) {
    const k = `${leg.id}_target`;
    if (now - (halfTAlertCooldowns.get(k) || 0) > COOL_MS) {
      halfTAlertCooldowns.set(k, now);
      const title = `🎯 实操${modeLabel}可${actionVerb} · ${stockName}`;
      const body = `${st.targetReason}，此刻${actionVerb}预计净赚 ${fmtSigned(st.sim.net, ' 元')}（已扣往返费 ¥${st.sim.totalFee}）`;
      if (allowVoice && tradeSoundEnabled) {
        playSignalTone(st.isRev ? 'B' : 'S', 'trade');
        setTimeout(
          () =>
            speakChineseAlert(
              `${stockName}，${modeLabel}可${actionVerb}，现价 ${st.curP.toFixed(2)} 元，当前净赚 ${Math.round(st.sim.net)} 元`,
              false,
              'trade'
            ),
          240
        );
      }
      showSignalToast({
        title,
        body,
        tone: st.isRev ? 'buy' : 'sell',
        onClick: () => {
          if (selectedCode !== leg.code) window.switchStock(leg.code);
        },
      });
      if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
        try { new Notification(title, { body }); } catch {}
      }
    }
  }
  return st;
}

function renderHalfTTracker(intraday) {
  const box = document.getElementById('halfTTrackerBody');
  if (!box || !intraday) return;
  const legs = getEffectiveOpenLegs();
  const leg = legs.find((x) => x.code === intraday.code);
  const curP = Number(intraday.currentPrice || 0);
  const voicePillHtml = `<button type="button" class="ht-btn ghost" style="padding:1px 6px;font-size:10.5px;border-color:${tradeSoundEnabled ? 'rgba(245,158,11,0.5)' : 'var(--border)'};color:${tradeSoundEnabled ? '#fde68a' : '#94a3b8'}" onclick="toggleTradeSound()" title="点击快速开启/关闭实操专属语音提醒">${tradeSoundEnabled ? '🎯 实操语音:开' : '🔕 实操语音:关'}</button>`;

  if (!leg) {
    box.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:6px">
        <span class="muted" style="font-size:11px">记入后自动盯盘，到卖点/回撤时实操语音提醒</span>
        ${voicePillHtml}
      </div>
      <div class="ht-inputs">
        <input id="htPriceInput" type="number" step="0.01" class="ht-input" value="${curP.toFixed(2)}" placeholder="成交价" title="刚成交的价格" />
        <input id="htSharesInput" type="number" step="100" min="100" class="ht-input" value="${intraday.suggestShares || 300}" placeholder="股数" title="操作股数(100整数倍)" />
      </div>
      <div class="ht-btns">
        <button type="button" class="ht-btn sell" onclick="recordHalfTLeg('SOLD_FIRST')">🔴 记已先卖 (反T)</button>
        <button type="button" class="ht-btn buy" onclick="recordHalfTLeg('BOUGHT_FIRST')">🟢 记已先买 (正T)</button>
      </div>
    `;
    return;
  }

  const st = evaluateHalfTAlerts(intraday, { allowVoice: true }) || computeHalfTStatus(leg, intraday);
  const { isRev, sim, breakEvenPrice, peakNet, showProtectWarn, hitTarget, targetReason, tSellLow, tBuyHigh } = st;
  const targetHintHtml = hitTarget
    ? `<div style="margin-top:5px;padding:5px 7px;border-radius:6px;background:rgba(34,197,94,0.14);border:1px solid rgba(34,197,94,0.42);color:#bbf7d0;font-size:11px">✅ <strong>已到适合${isRev ? '接回' : '卖出'}位</strong>：${targetReason}，可分批落袋！</div>`
    : `<div class="muted" style="margin-top:4px;font-size:11px">⏳ 语音盯盘中：到达${isRev ? `买T区(≤${tBuyHigh > 0 ? tBuyHigh.toFixed(2) : '--'})` : `卖T区(≥${tSellLow > 0 ? tSellLow.toFixed(2) : '--'})`}且净赚≥10元，或浮盈回撤时将自动语音提醒。</div>`;

  box.innerHTML = `
    <div class="ht-active-box">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:4px;margin-bottom:4px;flex-wrap:wrap">
        <span class="badge ${isRev ? 'badge-danger' : 'badge-ok'}">${isRev ? '🔴 反T待接回' : '🟢 正T待高卖'}</span>
        ${voicePillHtml}
      </div>
      <div class="muted" style="font-size:10.5px;margin-bottom:3px">${leg.entryTime} 成交 ${leg.shares} 股</div>
      <div>已${isRev ? '卖出' : '买入'}价：<strong>${leg.entryPrice.toFixed(2)}</strong> ｜ 现价：<strong class="${colorCls(intraday.changePct)}">${curP.toFixed(2)}</strong></div>
      <div>扣费保本价：<strong>${isRev ? '≤' : '≥'} ${breakEvenPrice.toFixed(2)}</strong>（往返费 ¥${sim.totalFee}）</div>
      <div style="margin-top:4px;font-size:12.5px">此刻${isRev ? '接回' : '卖出'}净赚：<strong class="${colorCls(sim.net)}">${fmtSigned(sim.net, ' 元')}</strong>${peakNet > 0 ? ` <span class="muted">(盘中峰值 +${peakNet.toFixed(1)}元)</span>` : ''}</div>
      ${showProtectWarn ? `<div class="ht-profit-warn">⚠️ <strong>利润回撤保护提醒</strong>：本笔浮盈已从峰值 +${peakNet.toFixed(1)} 元回吐至 ${fmtSigned(sim.net, '元')}，建议尽快完成${isRev ? '接回' : '卖出'}锁定利润！</div>` : targetHintHtml}
      <div style="display:flex;gap:6px;margin-top:7px">
        <button type="button" class="ht-btn ${isRev ? 'buy' : 'sell'}" style="flex:1" onclick="closeHalfTLeg('${leg.id}', ${curP})">✅ 按现价 ${curP.toFixed(2)} 闭环入账</button>
        <button type="button" class="ht-btn ghost" onclick="cancelHalfTLeg('${leg.id}')">撤销</button>
      </div>
    </div>
  `;
}

window.recordHalfTLeg = async (legSide) => {
  if (!lastIntraday) return;
  const price = Number(document.getElementById('htPriceInput')?.value || lastIntraday.currentPrice);
  const shares = Math.max(100, Math.round(Number(document.getElementById('htSharesInput')?.value || lastIntraday.suggestShares || 300) / 100) * 100);
  if (!Number.isFinite(price) || price <= 0) return;
  const legObj = {
    id: `leg_${Date.now()}_${lastIntraday.code}`,
    date: getTodayStrLocal(),
    code: lastIntraday.code,
    name: lastIntraday.name,
    legSide,
    entryPrice: Number(price.toFixed(2)),
    shares,
    entryTime: new Date().toTimeString().slice(0, 5),
  };
  if (IS_CLOUD_HOST) {
    const rest = getEffectiveOpenLegs().filter((x) => x.code !== lastIntraday.code);
    rest.unshift(legObj);
    localStorage.setItem('pat_open_legs', JSON.stringify(rest));
  }
  try {
    const res = await api('/api/intraday/leg', { method: 'POST', body: JSON.stringify(legObj) });
    if (dashState && res.intradayOpenLegs) dashState.intradayOpenLegs = res.intradayOpenLegs;
  } catch {}
  renderHalfTTracker(lastIntraday);
  showSignalToast({
    title: `${legSide === 'SOLD_FIRST' ? '🔴 已开启反T接回追踪' : '🟢 已开启正T高卖追踪'} · ${lastIntraday.name}`,
    body: `记录 ${price.toFixed(2)} 元 × ${shares} 股，将每 3 秒实时计算扣费净赚与保利润提醒。`,
    tone: legSide === 'SOLD_FIRST' ? 'sell' : 'buy',
  });
};

window.closeHalfTLeg = async (id, closePrice) => {
  if (!lastIntraday) return;
  const legs = getEffectiveOpenLegs();
  const leg = legs.find((x) => x.id === id);
  if (IS_CLOUD_HOST) {
    localStorage.setItem('pat_open_legs', JSON.stringify(legs.filter((x) => x.id !== id)));
  }
  let netTxt = '';
  try {
    const res = await api('/api/intraday/leg/close', { method: 'POST', body: JSON.stringify({ id, code: lastIntraday.code, closePrice }) });
    if (dashState && res.intradayOpenLegs) dashState.intradayOpenLegs = res.intradayOpenLegs;
    if (res.trip) netTxt = `扣费后净收益 ${fmtSigned(res.trip.netProfit, ' 元')}，已记入计划内成交台账！`;
  } catch {
    if (leg) {
      const isRev = leg.legSide === 'SOLD_FIRST';
      const sim = calcQuickFeeNet(isRev ? leg.entryPrice : closePrice, isRev ? closePrice : leg.entryPrice, leg.shares);
      netTxt = `扣费后净收益 ${fmtSigned(sim.net, ' 元')}`;
    }
  }
  halfTPeakProfitMap.delete(id);
  renderHalfTTracker(lastIntraday);
  showSignalToast({ title: `✅ 做 T 闭环完成 · ${lastIntraday.name}`, body: netTxt || '已完成本笔做 T 闭环记录。', tone: 'buy' });
};

window.cancelHalfTLeg = async (id) => {
  if (IS_CLOUD_HOST) {
    const rest = getEffectiveOpenLegs().filter((x) => x.id !== id);
    localStorage.setItem('pat_open_legs', JSON.stringify(rest));
  }
  try {
    const res = await api(`/api/intraday/leg/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (dashState && res.intradayOpenLegs) dashState.intradayOpenLegs = res.intradayOpenLegs;
  } catch {}
  halfTPeakProfitMap.delete(id);
  if (lastIntraday) renderHalfTTracker(lastIntraday);
}; // 前端秒切缓存（预热 + 点过的股票 0ms 秒切）

// ==================== 盘中双通道声音提醒与防重复告警引擎（Web Audio 零依赖） ====================
let audioCtx = null;
const seededAlertCodes = new Set();
const alertedSignalKeys = new Set();
const preAlertCooldowns = new Map();
let latestRadar = null;
let scanTickCounter = 0;

function ensureAudioCtx() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  if (!audioCtx) audioCtx = new Ctx();
  if (audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

function isChannelSoundEnabled(channel = 'suggest') {
  return channel === 'trade' ? tradeSoundEnabled : suggestSoundEnabled;
}

function playSignalTone(type = 'S', channel = 'suggest') {
  if (!isChannelSoundEnabled(channel)) return;
  try {
    const ctx = ensureAudioCtx();
    if (!ctx) return;
    const now = ctx.currentTime;
    // PRE: 提前挂单轻叮；TRADE_WARN: 实操利润回撤急促三连音；S 卖T：上升双音；B 买T：三音
    const notes =
      type === 'TRADE_WARN'
        ? [
            { freq: 987.77, start: 0, dur: 0.12, gain: 0.2 },
            { freq: 1318.51, start: 0.13, dur: 0.12, gain: 0.22 },
            { freq: 987.77, start: 0.27, dur: 0.2, gain: 0.2 },
          ]
        : type === 'PRE_S'
          ? [{ freq: 740, start: 0, dur: 0.16, gain: 0.15 }]
          : type === 'PRE_B'
            ? [{ freq: 523.25, start: 0, dur: 0.16, gain: 0.15 }]
            : type === 'S'
              ? [
                  { freq: 880, start: 0, dur: 0.14, gain: 0.18 },
                  { freq: 1174.66, start: 0.15, dur: 0.24, gain: 0.2 },
                ]
              : [
                  { freq: 587.33, start: 0, dur: 0.11, gain: 0.16 },
                  { freq: 783.99, start: 0.12, dur: 0.11, gain: 0.17 },
                  { freq: 1046.5, start: 0.24, dur: 0.22, gain: 0.19 },
                ];
    for (const n of notes) {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(n.freq, now + n.start);
      g.gain.setValueAtTime(0.001, now + n.start);
      g.gain.exponentialRampToValueAtTime(n.gain, now + n.start + 0.015);
      g.gain.exponentialRampToValueAtTime(0.001, now + n.start + n.dur);
      osc.connect(g);
      g.connect(ctx.destination);
      osc.start(now + n.start);
      osc.stop(now + n.start + n.dur + 0.02);
    }
  } catch {}
}

function showSignalToast({ title, body, tone = 'sell', onClick = null }) {
  const wrap = document.getElementById('kToastWrap');
  if (!wrap) return;
  const el = document.createElement('div');
  el.className = `k-toast ${tone}`;
  el.innerHTML = `<div class="k-toast-title">${title}</div><div class="k-toast-body">${body}</div>`;
  if (onClick) {
    el.addEventListener('click', () => {
      onClick();
      el.remove();
    });
  } else {
    el.addEventListener('click', () => el.remove());
  }
  wrap.appendChild(el);
  setTimeout(() => el.remove(), 7500);
}

function speakChineseAlert(text, force = false, channel = 'suggest') {
  if (!force && !isChannelSoundEnabled(channel)) return;
  try {
    if (!('speechSynthesis' in window) || !text) return;
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = 'zh-CN';
    utter.rate = 1.06;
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

function updateSoundToggleUi() {
  const sugBtn = document.getElementById('btnSuggestSoundToggle');
  if (sugBtn) {
    sugBtn.textContent = suggestSoundEnabled ? '🔊 建议语音:开' : '🔕 建议语音:关';
    sugBtn.className = `btn-ghost ${suggestSoundEnabled ? 'sound-on' : 'sound-off'}`;
  }
  const trdBtn = document.getElementById('btnTradeSoundToggle');
  if (trdBtn) {
    trdBtn.textContent = tradeSoundEnabled ? '🎯 实操语音:开' : '🔕 实操语音:关';
    trdBtn.className = `btn-ghost ${tradeSoundEnabled ? 'trade-sound-on' : 'sound-off'}`;
  }
}

window.toggleSuggestSound = () => {
  suggestSoundEnabled = !suggestSoundEnabled;
  localStorage.setItem('pat_sound_suggest_enabled', suggestSoundEnabled ? '1' : '0');
  localStorage.setItem('pat_sound_enabled', suggestSoundEnabled ? '1' : '0');
  updateSoundToggleUi();
  if (suggestSoundEnabled) {
    ensureAudioCtx();
    playSignalTone('PRE_S', 'suggest');
    speakChineseAlert('建议操作语音播报已开启', true, 'suggest');
    if ('Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }
    showSignalToast({
      title: '🔊 建议操作语音已开启',
      body: '持仓/自选股临近或触发公共分时买卖点时，将播报“股票名称 + 买入/卖出提示”。',
      tone: 'buy',
    });
  } else {
    try { window.speechSynthesis?.cancel(); } catch {}
    showSignalToast({ title: '🔕 建议操作语音已关闭', body: '不再播报公共建议信号，不影响你的实操半边T语音。', tone: 'sell' });
  }
};

window.toggleTradeSound = () => {
  tradeSoundEnabled = !tradeSoundEnabled;
  localStorage.setItem('pat_sound_trade_enabled', tradeSoundEnabled ? '1' : '0');
  updateSoundToggleUi();
  if (lastIntraday) renderHalfTTracker(lastIntraday);
  if (tradeSoundEnabled) {
    ensureAudioCtx();
    playSignalTone('S', 'trade');
    speakChineseAlert('实际操作语音播报已开启', true, 'trade');
    if ('Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }
    showSignalToast({
      title: '🎯 实际操作语音已开启',
      body: '已记录的半边 T（先买/先卖）到达可卖出、可接回或利润回撤位时，将自动语音提醒（切股也后台盯盘）。',
      tone: 'warn',
    });
  } else {
    try { window.speechSynthesis?.cancel(); } catch {}
    showSignalToast({ title: '🔕 实际操作语音已关闭', body: '半边 T 仅保留界面文字提醒，不再出声。', tone: 'sell' });
  }
};

function checkNewIntradaySignals(intraday) {
  if (!intraday || !intraday.code) return;
  const code = intraday.code;
  const dateTag = intraday.bars?.[intraday.bars.length - 1]?.date || new Date().toISOString().slice(0, 10);
  const markers = intraday.markers || [];

  // 首次加载某股时静默建底库，绝不对开盘以来的历史旧信号乱响
  if (!seededAlertCodes.has(code)) {
    for (const m of markers) {
      alertedSignalKeys.add(`${code}_${dateTag}_${m.time}_${m.type}`);
    }
    seededAlertCodes.add(code);
    return;
  }

  // 提前挂单预警（盘中股价距卖T/买T区 <= 0.30% 时提前 10~30 秒轻叮一声，留出时间去东方财富挂单，同方向 10 分钟内不重复响）
  const isTradingNow = dashState?.simulation?.marketSession?.isTrading === true;
  if (isTradingNow && intraday.preAlert && intraday.preAlert.level === 'PRE') {
    const pa = intraday.preAlert;
    const coolKey = `${code}_${pa.side}`;
    const lastFired = preAlertCooldowns.get(coolKey) || 0;
    if (Date.now() - lastFired > 10 * 60 * 1000) {
      preAlertCooldowns.set(coolKey, Date.now());
      playSignalTone(pa.side === 'S' ? 'PRE_S' : 'PRE_B');
      const speechMsg =
        pa.side === 'S'
          ? `${intraday.name}，临近卖T区，准备卖出`
          : `${intraday.name}，临近买T区，准备买入`;
      setTimeout(() => speakChineseAlert(speechMsg), 180);
      showSignalToast({
        title: pa.title,
        body: pa.message,
        tone: 'warn',
        onClick: () => {
          if (selectedCode !== code) window.switchStock(code);
        },
      });
      if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
        try {
          new Notification(pa.title, { body: pa.message });
        } catch {}
      }
    }
  }

  // 仅针对新触发的实战达标信号（非窄幅）响铃 + 弹窗
  for (const m of markers) {
    const key = `${code}_${dateTag}_${m.time}_${m.type}`;
    if (alertedSignalKeys.has(key)) continue;
    alertedSignalKeys.add(key);
    if (m.narrow) continue;

    const sideText = m.type === 'S' ? '🔴 分时卖T信号' : '🟢 分时买T信号';
    playSignalTone(m.type);
    const voiceText =
      m.type === 'S'
        ? `${intraday.name}，卖出提示，现价 ${m.price.toFixed(2)} 元`
        : `${intraday.name}，买入提示，现价 ${m.price.toFixed(2)} 元`;
    setTimeout(() => speakChineseAlert(voiceText), 260);
    showSignalToast({
      title: `${sideText} · ${intraday.name} (${code})`,
      body: `${m.time} 触发 ${m.price.toFixed(2)} 元（${m.score}分）· ${m.reason || ''}`,
      tone: m.type === 'S' ? 'sell' : 'buy',
      onClick: () => {
        if (selectedCode !== code) window.switchStock(code);
        else if (typeof window.focusIntradayMarker === 'function') window.focusIntradayMarker(m.index);
      },
    });
    if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
      try {
        new Notification(`${sideText} · ${intraday.name}`, {
          body: `${m.time} 现价 ${m.price.toFixed(2)} 元（${m.score}分）`,
        });
      } catch {}
    }
  }
}

function renderRadarSidebar(radar) {
  latestRadar = radar;
  const titleEl = document.getElementById('radarSideTitle');
  const listEl = document.getElementById('radarTop3List');
  if (!listEl || !radar) return;
  if (titleEl) {
    titleEl.textContent = radar.isMorningPrime ? '🔥 早盘雷达 Top 3 (9:25~9:45)' : '📡 今日做 T 雷达 Top 3';
  }
  const rmH = getRemovedHoldingsSet();
  const top3 = (radar.top3 || []).filter((x) => !rmH.has(x.code));
  if (!top3.length) {
    listEl.innerHTML = '<div class="muted" style="font-size:11px;padding:3px">暂无可排名持仓</div>';
    return;
  }
  listEl.innerHTML = top3
    .map((item) => {
      const dirShort =
        item.recommendedTMode === 'REVERSE_T'
          ? '反T优先'
          : item.recommendedTMode === 'FORWARD_T'
            ? '正T优先'
            : item.recommendedTMode === 'BOTH'
              ? '正反均可'
              : '窄幅慎做';
      return `<div class="radar-card ${item.code === selectedCode ? 'active' : ''}" onclick="switchStock('${item.code}')" title="${item.radarReason || ''}">
        <div class="radar-top">
          <div style="display:flex;align-items:center;gap:5px;min-width:0">
            <span class="radar-rank r${item.rank}">${item.rank}</span>
            <strong style="font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${item.name}</strong>
          </div>
          <span class="radar-dir ${item.recommendedTTone || 'info'}">${dirShort}</span>
        </div>
        <div class="radar-sub">
          雷达 <strong>${item.radarScore}分</strong> · 振 ${Number(item.amplitudePct || 0).toFixed(1)}% · 预 <strong class="${colorCls(item.estNetProfit)}">${fmtSigned(item.estNetProfit, '元')}</strong>
        </div>
        <div class="radar-sub">
          卖 <span class="up">${Number(item.tSellLow || 0).toFixed(2)}</span> / 买 <span class="down">${Number(item.tBuyHigh || 0).toFixed(2)}</span> · ${item.suggestShares}股
        </div>
      </div>`;
    })
    .join('');
}

async function scanAllHoldingsSignals(silentSeed = false) {
  try {
    const legCodes = getEffectiveOpenLegs().map((x) => x.code);
    let qs = '';
    if (window.PatSync?.IS_CLOUD && dashState) {
      const codes = [...new Set([...window.PatSync.getActiveStockCodes(dashState), ...legCodes])];
      qs = `?codes=${encodeURIComponent(codes.join(','))}`;
    } else if (legCodes.length && dashState) {
      const holdingCodes = (dashState.holdings || []).map((h) => h.code);
      const extraLegCodes = legCodes.filter((c) => !holdingCodes.includes(c));
      if (extraLegCodes.length) {
        const codes = [...new Set([...holdingCodes, ...extraLegCodes])];
        qs = `?codes=${encodeURIComponent(codes.join(','))}`;
      }
    }
    const res = await api(`/api/intraday/scan${qs}`);
    if (res.radar) renderRadarSidebar(res.radar);
    for (const item of res.items || []) {
      // 跨股后台盯盘：即使用户正在看别的股，已记录的半边 T 到位照样语音+弹窗提醒
      evaluateHalfTAlerts(item, { allowVoice: !silentSeed });
      if (silentSeed) {
        for (const m of item.markers || []) {
          alertedSignalKeys.add(`${item.code}_${item.date}_${m.time}_${m.type}`);
        }
        seededAlertCodes.add(item.code);
      } else {
        checkNewIntradaySignals({
          code: item.code,
          name: item.name,
          preAlert: item.preAlert,
          bars: [{ date: item.date }],
          markers: item.markers || [],
        });
      }
    }
  } catch {}
}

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
  const n = Number(v || 0);
  return `${n > 0 ? '+' : ''}${n.toFixed(2)}${suffix}`;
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

function renderSidebar(state) {
  const effective = applyLocalOverrides(state);
  const plans = effective.buySellPlans || [];
  const holdingsBox = document.getElementById('holdingsList');
  if (!plans.length) {
    holdingsBox.innerHTML = '<div class="muted" style="padding:4px 2px">暂无持仓，可在下方「自选股」添加任意 6 位 A 股代码。</div>';
  } else {
    holdingsBox.innerHTML = plans
      .map(
        (p) => `<div class="stock-row ${p.code === selectedCode ? 'active' : ''}" onclick="switchStock('${p.code}')">
          <div class="row-left">
            <span class="dot ${p.actionTone}"></span>
            <div>
              <div class="row-name">${p.name}</div>
              <div class="row-code">${p.code} · ${p.regimeLabel}</div>
            </div>
          </div>
          <div style="display:flex;align-items:center;gap:6px">
            <div class="row-right">
              <div class="row-price ${colorCls(p.changePct)}">${p.currentPrice.toFixed(2)}</div>
              <div class="row-chg ${colorCls(p.changePct)}">${fmtSigned(p.changePct, '%')}</div>
            </div>
            <button class="btn-del" title="删除该股" onclick="event.stopPropagation(); removeHolding('${p.code}')">×</button>
          </div>
        </div>`
      )
      .join('');
  }

  const wl = effective.watchlist || [];
  const wlBox = document.getElementById('watchlistList');
  if (!wl.length) {
    wlBox.innerHTML = '<div class="muted" style="padding:4px 2px">暂无自选股，上方输入 6 位代码即可添加看分时与 K 线。</div>';
  } else {
    wlBox.innerHTML = wl
      .map(
        (w) => `<div class="stock-row ${w.code === selectedCode ? 'active' : ''}" onclick="switchStock('${w.code}')">
          <div class="row-left">
            <span class="dot wait"></span>
            <div>
              <div class="row-name">${w.name}</div>
              <div class="row-code">${w.code} · 自选</div>
            </div>
          </div>
          <button class="btn-del" title="移除自选" onclick="event.stopPropagation(); removeWatchlist('${w.code}')">×</button>
        </div>`
      )
      .join('');
  }
}

/**
 * 绘制标准 A 股 241 分钟当日分时做 T 买卖点图
 * 包含：蓝白分时现价 + 黄色均价线 VWAP + 红带卖T区 + 绿带买T区 + 盘中卖T/买T带价位拐点标记 + 十字线联动
 */
let intradayChartGeom = null;

function renderIntradayChart(data) {
  lastIntraday = data;
  const host = document.getElementById('intradayChartBox');
  if (!host) return;
  const rect = host.getBoundingClientRect();
  const W = Math.max(520, Math.floor(rect.width || 900));
  const H = Math.max(230, Math.floor(rect.height || 340));

  const bars = data.bars || [];
  if (!bars.length) {
    host.innerHTML = '<div class="muted" style="padding:20px">暂无当日分时数据</div>';
    return;
  }

  const tSellLow = data.tSellLow ?? data.tSellLine;
  const tSellHigh = data.tSellHigh ?? tSellLow;
  const tBuyHigh = data.tBuyHigh ?? data.tBuyLine;
  const tBuyLow = data.tBuyLow ?? tBuyHigh;
  const isHighPrice = Math.max(data.currentPrice || 0, tSellHigh || 0) >= 100;

  const padL = isHighPrice ? 64 : 54;
  const padR = isHighPrice ? 168 : 144;
  const tagW = isHighPrice ? 158 : 134;
  const padT = 26;
  const mainBot = Math.floor(H * 0.76);
  const volTop = mainBot + 14;
  const volBot = H - 22;
  const chartW = W - padL - padR;
  const mainH = Math.max(90, mainBot - padT);
  const volH = Math.max(28, volBot - volTop);

  const prevClose = data.prevClose || bars[0].open;
  const allP = [
    ...bars.map((b) => b.close),
    ...bars.map((b) => b.vwap || b.close),
    tSellHigh,
    tSellLow,
    tBuyHigh,
    tBuyLow,
    prevClose,
  ].filter((v) => Number.isFinite(v) && v > 0);

  // 对称于昨收 0.00% 的标准 A 股分时纵轴，同时留出上下空间给「卖T/买T」气泡不截断
  const maxDev = Math.max(prevClose * 0.012, ...allP.map((p) => Math.abs(p - prevClose))) * 1.18;
  const minP = prevClose - maxDev;
  const maxP = prevClose + maxDev;
  const spanP = Math.max(0.02, maxP - minP);

  // 固定 241 分钟坐标槽位（09:30 ~ 15:00），一眼看出盘中进度
  const totalSlots = Math.max(241, bars.length);
  const xOf = (i) => padL + (i / (totalSlots - 1)) * chartW;
  const yOf = (p) => padT + ((maxP - p) / spanP) * mainH;
  const maxVol = Math.max(1, ...bars.map((b) => b.volume || 1));

  // 网格（5 条水平线，中间是昨收 0.00%）
  let grid = '';
  for (let g = 0; g <= 4; g++) {
    const p = maxP - (spanP * g) / 4;
    const y = yOf(p);
    const pct = ((p - prevClose) / prevClose) * 100;
    const col = g === 2 ? '#94a3b8' : g < 2 ? '#f87171' : '#4ade80';
    grid += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="${g === 2 ? 'rgba(148,163,184,0.42)' : 'rgba(148,163,184,0.12)'}" stroke-dasharray="${g === 2 ? '4,3' : '2,3'}" />`;
    grid += `<text x="${padL - 5}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="${col}" font-size="10.5">${p.toFixed(2)}</text>`;
    grid += `<text x="${W - padR + 5}" y="${(y + 4).toFixed(1)}" fill="${col}" font-size="10">${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%</text>`;
  }

  // 垂直时间刻度（09:30 / 10:30 / 11:30-13:00 / 14:00 / 15:00）
  const timeTicks = [
    { idx: 0, label: '09:30' },
    { idx: 60, label: '10:30' },
    { idx: 120, label: '11:30/13:00' },
    { idx: 180, label: '14:00' },
    { idx: 240, label: '15:00' },
  ];
  for (const t of timeTicks) {
    const x = xOf(Math.min(t.idx, totalSlots - 1));
    grid += `<line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${volBot}" stroke="rgba(148,163,184,0.1)" />`;
    grid += `<text x="${x.toFixed(1)}" y="${H - 6}" text-anchor="middle" fill="#64748b" font-size="10.5">${t.label}</text>`;
  }

  // 日内分时红带「卖T区」与绿带「买T区」（像 K 线一样一眼看清高抛低吸带！）
  const ySellTop = yOf(tSellHigh);
  const ySellBot = yOf(tSellLow);
  const yBuyTop = yOf(tBuyHigh);
  const yBuyBot = yOf(tBuyLow);
  const sellMidY = Math.max(padT + 10, Math.min(mainBot - 10, (ySellTop + ySellBot) / 2));
  const buyMidY = Math.max(padT + 10, Math.min(mainBot - 10, (yBuyTop + yBuyBot) / 2));
  const yCur = yOf(data.currentPrice);

  const tZones = `
    <rect x="${padL}" y="${ySellTop.toFixed(1)}" width="${chartW}" height="${Math.max(4, ySellBot - ySellTop).toFixed(1)}" fill="rgba(239,68,68,0.15)" stroke="rgba(239,68,68,0.45)" stroke-dasharray="4,3" />
    <line x1="${padL}" y1="${ySellBot.toFixed(1)}" x2="${W - padR}" y2="${ySellBot.toFixed(1)}" stroke="#ef4444" stroke-width="1.15" stroke-dasharray="5,3" />
    <rect x="${W - padR + 4}" y="${(sellMidY - 9).toFixed(1)}" width="${tagW}" height="18" rx="4" fill="#991b1b" />
    <text x="${W - padR + 9}" y="${(sellMidY + 4).toFixed(1)}" fill="#fecaca" font-size="10" font-weight="700">卖T区 ${tSellLow.toFixed(2)}~${tSellHigh.toFixed(2)}</text>

    <rect x="${padL}" y="${yBuyTop.toFixed(1)}" width="${chartW}" height="${Math.max(4, yBuyBot - yBuyTop).toFixed(1)}" fill="rgba(34,197,94,0.15)" stroke="rgba(34,197,94,0.45)" stroke-dasharray="4,3" />
    <line x1="${padL}" y1="${yBuyTop.toFixed(1)}" x2="${W - padR}" y2="${yBuyTop.toFixed(1)}" stroke="#22c55e" stroke-width="1.15" stroke-dasharray="5,3" />
    <rect x="${W - padR + 4}" y="${(buyMidY - 9).toFixed(1)}" width="${tagW}" height="18" rx="4" fill="#166534" />
    <text x="${W - padR + 9}" y="${(buyMidY + 4).toFixed(1)}" fill="#bbf7d0" font-size="10" font-weight="700">买T区 ${tBuyLow.toFixed(2)}~${tBuyHigh.toFixed(2)}</text>

    <line x1="${padL}" y1="${yCur.toFixed(1)}" x2="${W - padR}" y2="${yCur.toFixed(1)}" stroke="rgba(226,232,240,0.4)" stroke-width="1" stroke-dasharray="2,2" />
  `;

  // 分时蓝白线 + 填充面积 + 黄色均价线 VWAP + 成交量柱
  const pricePts = bars.map((b, i) => `${xOf(i).toFixed(1)},${yOf(b.close).toFixed(1)}`);
  const vwapPts = bars.map((b, i) => `${xOf(i).toFixed(1)},${yOf(b.vwap || b.close).toFixed(1)}`);
  const areaPath = `M ${pricePts[0]} L ${pricePts.join(' L ')} L ${xOf(bars.length - 1).toFixed(1)},${mainBot} L ${xOf(0).toFixed(1)},${mainBot} Z`;

  const barW = Math.max(1.2, (chartW / totalSlots) * 0.72);
  let volSvg = '';
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const prevP = i > 0 ? bars[i - 1].close : prevClose;
    const isUp = b.close >= prevP;
    const vh = Math.max(1.5, ((b.volume || 0) / maxVol) * volH);
    volSvg += `<rect x="${(xOf(i) - barW / 2).toFixed(1)}" y="${(volBot - vh).toFixed(1)}" width="${barW.toFixed(1)}" height="${vh.toFixed(1)}" fill="${isUp ? 'rgba(239,68,68,0.62)' : 'rgba(34,197,94,0.62)'}" />`;
  }

  // 盘中「卖T / 买T」带价位气泡 + 指向箭头（实战信号实心高亮；窄幅参考点半透明虚框防误导）
  const mkMap = new Map();
  let mkSvg = '';
  const placedLabels = [];
  for (const m of data.markers || []) {
    mkMap.set(m.index, m);
    const x = xOf(m.index);
    const yDot = yOf(m.price);
    const text = m.type === 'S'
      ? (m.narrow ? `高 ${m.price.toFixed(2)}` : `卖T ${m.price.toFixed(2)}`)
      : (m.narrow ? `低 ${m.price.toFixed(2)}` : `买T ${m.price.toFixed(2)}`);
    const pillW = Math.max(54, text.length * 7.2 + 12);
    const pillX = Math.max(padL + 2, Math.min(W - padR - pillW - 2, x - pillW / 2));

    if (m.type === 'S') {
      let pillY = Math.max(padT + 2, yDot - 31);
      // 避开相近的红色卖标
      for (const pl of placedLabels) {
        if (pl.type === 'S' && Math.abs(pl.x - pillX) < pillW && Math.abs(pl.y - pillY) < 20) {
          pillY = Math.max(padT + 2, pillY - 19);
        }
      }
      placedLabels.push({ type: 'S', x: pillX, y: pillY });
      const fill = m.narrow ? 'rgba(153,27,27,0.78)' : '#dc2626';
      const stroke = m.narrow ? '#fca5a5' : '#fef08a';
      const dash = m.narrow ? 'stroke-dasharray="3,2"' : '';
      mkSvg += `
        <circle cx="${x.toFixed(1)}" cy="${yDot.toFixed(1)}" r="3.6" fill="#ef4444" stroke="#ffffff" stroke-width="1.2" />
        <line x1="${x.toFixed(1)}" y1="${(yDot - 4).toFixed(1)}" x2="${x.toFixed(1)}" y2="${(pillY + 18).toFixed(1)}" stroke="#f87171" stroke-width="1" />
        <rect x="${pillX.toFixed(1)}" y="${pillY.toFixed(1)}" width="${pillW.toFixed(1)}" height="18" rx="9" fill="${fill}" stroke="${stroke}" stroke-width="${m.narrow ? '1' : '1.3'}" ${dash} />
        <text x="${(pillX + pillW / 2).toFixed(1)}" y="${(pillY + 12.5).toFixed(1)}" text-anchor="middle" fill="#fff" font-size="10" font-weight="800">${text}</text>
      `;
    } else {
      let pillY = Math.min(mainBot - 20, yDot + 13);
      for (const pl of placedLabels) {
        if (pl.type === 'B' && Math.abs(pl.x - pillX) < pillW + 4 && Math.abs(pl.y - pillY) < 20) {
          const tryDown = pillY + 20;
          pillY = tryDown <= mainBot - 18 ? tryDown : Math.max(padT + 4, pillY - 21);
        }
      }
      placedLabels.push({ type: 'B', x: pillX, y: pillY });
      const fill = m.narrow ? 'rgba(22,101,52,0.78)' : '#16a34a';
      const stroke = m.narrow ? '#86efac' : '#fef08a';
      const dash = m.narrow ? 'stroke-dasharray="3,2"' : '';
      mkSvg += `
        <circle cx="${x.toFixed(1)}" cy="${yDot.toFixed(1)}" r="3.6" fill="#22c55e" stroke="#ffffff" stroke-width="1.2" />
        <line x1="${x.toFixed(1)}" y1="${(yDot + 4).toFixed(1)}" x2="${x.toFixed(1)}" y2="${pillY.toFixed(1)}" stroke="#4ade80" stroke-width="1" />
        <rect x="${pillX.toFixed(1)}" y="${pillY.toFixed(1)}" width="${pillW.toFixed(1)}" height="18" rx="9" fill="${fill}" stroke="${stroke}" stroke-width="${m.narrow ? '1' : '1.3'}" ${dash} />
        <text x="${(pillX + pillW / 2).toFixed(1)}" y="${(pillY + 12.5).toFixed(1)}" text-anchor="middle" fill="#fff" font-size="10" font-weight="800">${text}</text>
      `;
    }
  }

  // 叠加「上证指数分时涨跌幅对照虚线」（同 % 纵轴对齐，一眼识别个股强于还是弱于大盘）
  const idxBars = data.indexContext?.bars || [];
  let idxLineSvg = '';
  if (idxBars.length > 1 && prevClose > 0) {
    const idxPts = [];
    for (let i = 0; i < bars.length; i++) {
      const t = bars[i].time;
      let matchPct = null;
      for (let j = idxBars.length - 1; j >= 0; j--) {
        if (idxBars[j].time <= t) {
          matchPct = idxBars[j].pct;
          break;
        }
      }
      if (matchPct !== null) {
        const mappedP = prevClose * (1 + matchPct / 100);
        const yClamped = Math.max(padT + 2, Math.min(mainBot - 2, yOf(mappedP)));
        idxPts.push(`${xOf(i).toFixed(1)},${yClamped.toFixed(1)}`);
      }
    }
    if (idxPts.length > 1) {
      idxLineSvg = `<polyline fill="none" stroke="#a855f7" stroke-width="1.3" stroke-dasharray="4,3" opacity="0.88" points="${idxPts.join(' ')}" />`;
    }
  }

  // 顶部图内实时状态提示条
  const mkCount = (data.markers || []).length;
  const idxCtx = data.indexContext;
  const idxLegendTxt = idxCtx
    ? `┅ 上证 ${idxCtx.currentPct >= 0 ? '+' : ''}${idxCtx.currentPct}%（相对 ${idxCtx.relativeAlphaPct >= 0 ? '+' : ''}${idxCtx.relativeAlphaPct}%）`
    : '';
  const topLegend = `
    <text x="${padL + 4}" y="15" fill="#38bdf8" font-size="10.5" font-weight="700">━ 现价 ${data.currentPrice.toFixed(2)}</text>
    <text x="${padL + 92}" y="15" fill="#facc15" font-size="10.5" font-weight="700">━ 均价 ${data.currentVwap.toFixed(3)}</text>
    ${idxLegendTxt ? `<text x="${padL + 196}" y="15" fill="#c084fc" font-size="10.5" font-weight="600">${idxLegendTxt}</text>` : ''}
    <text x="${padL + (idxLegendTxt ? 388 : 206)}" y="15" fill="${data.canCoverFee ? '#fca5a5' : '#fbbf24'}" font-size="10.5">
      ${data.canCoverFee
        ? `卖T ${data.intradaySellScore || 0}分 · 买T ${data.intradayBuyScore || 0}分 · 信号 ${mkCount}`
        : `⚠️ 振幅 ${data.amplitudePct}% 偏窄 · 参考点 ${mkCount}`}
    </text>
  `;

  host.innerHTML = `
    <svg id="intradaySvg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" style="display:block;cursor:crosshair">
      <defs>
        <linearGradient id="intraGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="rgba(56,189,248,0.22)" />
          <stop offset="100%" stop-color="rgba(56,189,248,0.01)" />
        </linearGradient>
      </defs>
      ${topLegend}
      ${grid}
      ${tZones}
      <path d="${areaPath}" fill="url(#intraGrad)" />
      ${idxLineSvg}
      <polyline fill="none" stroke="#38bdf8" stroke-width="1.7" points="${pricePts.join(' ')}" />
      <polyline fill="none" stroke="#facc15" stroke-width="1.5" points="${vwapPts.join(' ')}" />
      ${mkSvg}
      <circle id="intraFocusRing" cx="0" cy="0" r="8" fill="none" stroke="#fde047" stroke-width="2" visibility="hidden" />
      <line x1="${padL}" y1="${volTop - 4}" x2="${W - padR}" y2="${volTop - 4}" stroke="rgba(148,163,184,0.18)" />
      ${volSvg}
      <line id="intraCrossX" x1="0" y1="${padT}" x2="0" y2="${volBot}" stroke="rgba(226,232,240,0.5)" stroke-dasharray="3,3" visibility="hidden" />
      <line id="intraCrossY" x1="${padL}" y1="0" x2="${W - padR}" y2="0" stroke="rgba(226,232,240,0.5)" stroke-dasharray="3,3" visibility="hidden" />
      <rect id="intraHit" x="${padL}" y="${padT}" width="${chartW}" height="${volBot - padT}" fill="transparent" />
    </svg>
  `;

  document.getElementById('intradaySourceTag').textContent = `数据源: ${data.source || '--'} · 振幅 ${data.amplitudePct}% · 共 ${bars.length} 分钟 · 买卖点 ${mkCount} 个`;

  const hud = document.getElementById('intradayHoverBar');
  const showHud = (idx) => {
    const b = bars[idx];
    if (!b) return;
    const chg = prevClose > 0 ? ((b.close - prevClose) / prevClose) * 100 : 0;
    const vwap = b.vwap || b.close;
    const dev = vwap > 0 ? ((b.close - vwap) / vwap) * 100 : 0;
    const mk = mkMap.get(idx);
    hud.innerHTML = `
      <span>时间 <strong>${b.time}</strong></span>
      <span>现价 <strong class="${colorCls(chg)}">${b.close.toFixed(2)} (${fmtSigned(chg, '%')})</strong></span>
      <span style="color:#facc15">均价(VWAP) <strong>${vwap.toFixed(3)}</strong></span>
      <span>偏离均价 <strong class="${colorCls(dev)}">${fmtSigned(dev, '%')}</strong></span>
      <span>分钟量 <strong>${Math.round(b.volume || 0)} 手</strong></span>
      ${mk ? `<span class="badge ${mk.type === 'S' ? 'badge-danger' : 'badge-ok'}">${mk.label}</span>` : ''}
    `;
  };
  showHud(bars.length - 1);

  intradayChartGeom = { bars, xOf, yOf, showHud };

  const hit = document.getElementById('intraHit');
  const cxEl = document.getElementById('intraCrossX');
  const cyEl = document.getElementById('intraCrossY');
  const ringEl = document.getElementById('intraFocusRing');
  const svgEl = document.getElementById('intradaySvg');
  hit.addEventListener('mousemove', (e) => {
    const r = svgEl.getBoundingClientRect();
    const mx = e.clientX - r.left;
    const my = e.clientY - r.top;
    const idx = Math.max(0, Math.min(bars.length - 1, Math.round(((mx - padL) / chartW) * (totalSlots - 1))));
    const x = xOf(idx).toFixed(1);
    cxEl.setAttribute('x1', x);
    cxEl.setAttribute('x2', x);
    cxEl.setAttribute('visibility', 'visible');
    cyEl.setAttribute('y1', my.toFixed(1));
    cyEl.setAttribute('y2', my.toFixed(1));
    cyEl.setAttribute('visibility', 'visible');
    if (ringEl) ringEl.setAttribute('visibility', 'hidden');
    showHud(idx);
  });
  hit.addEventListener('mouseleave', () => {
    cxEl.setAttribute('visibility', 'hidden');
    cyEl.setAttribute('visibility', 'hidden');
    if (ringEl) ringEl.setAttribute('visibility', 'hidden');
    showHud(bars.length - 1);
  });
}

window.focusIntradayMarker = (idx) => {
  if (!intradayChartGeom || !intradayChartGeom.bars[idx]) return;
  const { bars, xOf, yOf, showHud } = intradayChartGeom;
  const b = bars[idx];
  const x = xOf(idx).toFixed(1);
  const y = yOf(b.close).toFixed(1);
  const cxEl = document.getElementById('intraCrossX');
  const cyEl = document.getElementById('intraCrossY');
  const ringEl = document.getElementById('intraFocusRing');
  if (cxEl) { cxEl.setAttribute('x1', x); cxEl.setAttribute('x2', x); cxEl.setAttribute('visibility', 'visible'); }
  if (cyEl) { cyEl.setAttribute('y1', y); cyEl.setAttribute('y2', y); cyEl.setAttribute('visibility', 'visible'); }
  if (ringEl) { ringEl.setAttribute('cx', x); ringEl.setAttribute('cy', y); ringEl.setAttribute('visibility', 'visible'); }
  showHud(idx);
};

/**
 * 绘制全屏清晰日 K 线 + 买卖区带 + 完整 X/Y 十字线与价格标签
 */
function renderKlineChart(payload) {
  lastKline = payload;
  const host = document.getElementById('klineChartBox');
  if (!host) return;
  const rect = host.getBoundingClientRect();
  const W = Math.max(520, Math.floor(rect.width || 900));
  const H = Math.max(220, Math.floor(rect.height || 340));

  const { bars, ma5, ma10, ma20, markers, plan } = payload;
  if (!bars || !bars.length) {
    host.innerHTML = '<div class="muted" style="padding:20px">暂无日 K 线数据</div>';
    return;
  }

  const lv = plan.levels;
  const isHighPrice = Math.max(plan.currentPrice, lv.sellHigh) >= 100;
  const padL = 14;
  const padR = isHighPrice ? 166 : 138;
  const tagW = isHighPrice ? 158 : 130;
  const padT = 22;
  const mainBot = Math.floor(H * 0.74);
  const volTop = mainBot + 14;
  const volBot = H - 22;
  const chartW = W - padL - padR;
  const mainH = Math.max(80, mainBot - padT);
  const volH = Math.max(26, volBot - volTop);

  const priceCandidates = [
    ...bars.flatMap((b) => [b.high, b.low]),
    lv.sellHigh,
    lv.sellLow,
    lv.buyHigh,
    lv.buyLow,
    lv.stopLoss,
  ].filter((v) => Number.isFinite(v) && v > 0);
  const rawMin = Math.min(...priceCandidates);
  const rawMax = Math.max(...priceCandidates);
  const showCostLine = payload.isHolding && plan.costPrice >= rawMin * 0.85 && plan.costPrice <= rawMax * 1.15;
  const minP = (showCostLine ? Math.min(rawMin, plan.costPrice) : rawMin) * 0.985;
  const maxP = (showCostLine ? Math.max(rawMax, plan.costPrice) : rawMax) * 1.015;
  const spanP = Math.max(0.05, maxP - minP);

  const yOf = (p) => padT + ((maxP - p) / spanP) * mainH;
  const stepX = chartW / Math.max(1, bars.length);
  const xOf = (i) => padL + (i + 0.5) * stepX;
  const candleW = Math.max(4, Math.min(16, stepX * 0.66));
  const maxVol = Math.max(1, ...bars.map((b) => b.volume || 1));

  let grid = '';
  for (let g = 0; g <= 4; g++) {
    const pVal = minP + (spanP * g) / 4;
    const y = yOf(pVal);
    grid += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="rgba(148,163,184,0.12)" stroke-dasharray="3,3" />`;
    grid += `<text x="${W - padR + 6}" y="${(y + 4).toFixed(1)}" fill="#64748b" font-size="10.5">${pVal.toFixed(2)}</text>`;
  }

  const ySellTop = yOf(lv.sellHigh);
  const ySellBot = yOf(lv.sellLow);
  const yBuyTop = yOf(lv.buyHigh);
  const yBuyBot = yOf(lv.buyLow);
  const buyTag = plan.regime === 'DOWNTREND_WEAK' ? '仅回补区' : '参考买区';

  const zones = `
    <rect x="${padL}" y="${ySellTop.toFixed(1)}" width="${chartW}" height="${Math.max(4, ySellBot - ySellTop).toFixed(1)}" fill="rgba(239,68,68,0.16)" stroke="rgba(239,68,68,0.45)" stroke-dasharray="4,3" />
    <rect x="${W - padR + 4}" y="${(ySellTop + (ySellBot - ySellTop) / 2 - 9).toFixed(1)}" width="${tagW}" height="19" rx="4" fill="#991b1b" />
    <text x="${W - padR + 9}" y="${(ySellTop + (ySellBot - ySellTop) / 2 + 4).toFixed(1)}" fill="#fecaca" font-size="10.5" font-weight="700">卖区 ${lv.sellLow.toFixed(2)}~${lv.sellHigh.toFixed(2)}</text>

    <rect x="${padL}" y="${yBuyTop.toFixed(1)}" width="${chartW}" height="${Math.max(4, yBuyBot - yBuyTop).toFixed(1)}" fill="rgba(34,197,94,0.16)" stroke="rgba(34,197,94,0.45)" stroke-dasharray="4,3" />
    <rect x="${W - padR + 4}" y="${(yBuyTop + (yBuyBot - yBuyTop) / 2 - 9).toFixed(1)}" width="${tagW}" height="19" rx="4" fill="#166534" />
    <text x="${W - padR + 9}" y="${(yBuyTop + (yBuyBot - yBuyTop) / 2 + 4).toFixed(1)}" fill="#bbf7d0" font-size="10.5" font-weight="700">${buyTag} ${lv.buyLow.toFixed(2)}~${lv.buyHigh.toFixed(2)}</text>
  `;

  const yStop = yOf(lv.stopLoss);
  const sellMidY = ySellTop + (ySellBot - ySellTop) / 2;
  const buyMidY = yBuyTop + (yBuyBot - yBuyTop) / 2;
  const yCur = yOf(plan.currentPrice);
  let yCurPill = yCur;
  if (Math.abs(yCurPill - sellMidY) < 19) yCurPill = sellMidY + 20;
  else if (Math.abs(yCurPill - buyMidY) < 19) yCurPill = buyMidY - 20;
  yCurPill = Math.max(padT + 10, Math.min(mainBot - 10, yCurPill));
  let refs = `
    <line x1="${padL}" y1="${yStop.toFixed(1)}" x2="${W - padR}" y2="${yStop.toFixed(1)}" stroke="#f59e0b" stroke-width="1" stroke-dasharray="5,4" />
    <text x="${padL + 6}" y="${(yStop - 4).toFixed(1)}" fill="#fbbf24" font-size="10.5">🛡️ 止损防守 ${lv.stopLoss.toFixed(2)}</text>
  `;
  if (showCostLine) {
    const yCost = yOf(plan.costPrice);
    refs += `
      <line x1="${padL}" y1="${yCost.toFixed(1)}" x2="${W - padR}" y2="${yCost.toFixed(1)}" stroke="#eab308" stroke-width="1.2" stroke-dasharray="2,3" />
      <text x="${padL + 150}" y="${(yCost - 4).toFixed(1)}" fill="#fde047" font-size="10.5">你的成本 ${plan.costPrice.toFixed(3)}</text>
    `;
  }
  refs += `
    <line x1="${padL}" y1="${yCur.toFixed(1)}" x2="${W - padR}" y2="${yCur.toFixed(1)}" stroke="#e2e8f0" stroke-width="1" stroke-dasharray="2,2" />
    <rect x="${W - padR + 4}" y="${(yCurPill - 9).toFixed(1)}" width="92" height="18" rx="4" fill="#2563eb" />
    <text x="${W - padR + 9}" y="${(yCurPill + 4).toFixed(1)}" fill="#ffffff" font-size="10.5" font-weight="700">现价 ${plan.currentPrice.toFixed(2)}</text>
  `;

  let candles = '';
  let vols = '';
  let dates = '';
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const x = xOf(i);
    const isUp = b.close >= b.open;
    const col = isUp ? '#ef4444' : '#22c55e';
    const yO = yOf(b.open);
    const yC = yOf(b.close);
    candles += `<line x1="${x.toFixed(1)}" y1="${yOf(b.high).toFixed(1)}" x2="${x.toFixed(1)}" y2="${yOf(b.low).toFixed(1)}" stroke="${col}" stroke-width="1.3" />`;
    candles += `<rect x="${(x - candleW / 2).toFixed(1)}" y="${Math.min(yO, yC).toFixed(1)}" width="${candleW.toFixed(1)}" height="${Math.max(1.5, Math.abs(yC - yO)).toFixed(1)}" fill="${col}" />`;

    const vh = Math.max(2, ((b.volume || 0) / maxVol) * volH);
    vols += `<rect x="${(x - candleW / 2).toFixed(1)}" y="${(volBot - vh).toFixed(1)}" width="${candleW.toFixed(1)}" height="${vh.toFixed(1)}" fill="${isUp ? 'rgba(239,68,68,0.55)' : 'rgba(34,197,94,0.55)'}" />`;

    const stepLabel = Math.max(1, Math.floor(bars.length / 6));
    const tooCloseToEnd = i !== bars.length - 1 && bars.length - 1 - i < Math.max(4, Math.floor(stepLabel * 0.65));
    if (i === 0 || i === bars.length - 1 || (i % stepLabel === 0 && !tooCloseToEnd)) {
      const xLabel =
        payload.period && payload.period !== '1d'
          ? b.time && b.date
            ? `${b.date.slice(5)} ${b.time}`
            : b.time || b.date
          : b.date.slice(5);
      const anchor = i === 0 ? 'start' : i === bars.length - 1 ? 'end' : 'middle';
      dates += `<text x="${x.toFixed(1)}" y="${H - 6}" text-anchor="${anchor}" fill="#64748b" font-size="10">${xLabel}</text>`;
    }
  }

  const linePath = (series, color) => {
    const pts = [];
    for (let i = 0; i < series.length; i++) if (series[i] != null) pts.push(`${xOf(i).toFixed(1)},${yOf(series[i]).toFixed(1)}`);
    return pts.length > 1 ? `<polyline fill="none" stroke="${color}" stroke-width="1.4" points="${pts.join(' ')}" />` : '';
  };
  const mas = linePath(ma5, '#facc15') + linePath(ma10, '#c084fc') + linePath(ma20, '#38bdf8');

  const mkMap = new Map();
  let mks = '';
  for (const m of markers || []) {
    mkMap.set(m.index, m);
    const x = xOf(m.index);
    if (m.type === 'S') {
      const y = Math.max(padT + 14, yOf(m.price) - 16);
      mks += `<polygon points="${x.toFixed(1)},${(y + 11).toFixed(1)} ${(x - 5).toFixed(1)},${(y + 4).toFixed(1)} ${(x + 5).toFixed(1)},${(y + 4).toFixed(1)}" fill="#ef4444" />
        <circle cx="${x.toFixed(1)}" cy="${(y - 3).toFixed(1)}" r="9" fill="${m.strong ? '#dc2626' : '#991b1b'}" stroke="#fecaca" stroke-width="1" />
        <text x="${x.toFixed(1)}" y="${(y + 1).toFixed(1)}" text-anchor="middle" fill="#fff" font-size="10.5" font-weight="800">卖</text>`;
    } else {
      const y = Math.min(mainBot - 14, yOf(m.price) + 16);
      mks += `<polygon points="${x.toFixed(1)},${(y - 11).toFixed(1)} ${(x - 5).toFixed(1)},${(y - 4).toFixed(1)} ${(x + 5).toFixed(1)},${(y - 4).toFixed(1)}" fill="#22c55e" />
        <circle cx="${x.toFixed(1)}" cy="${(y + 3).toFixed(1)}" r="9" fill="${m.strong ? '#16a34a' : '#166534'}" stroke="#bbf7d0" stroke-width="1" />
        <text x="${x.toFixed(1)}" y="${(y + 7).toFixed(1)}" text-anchor="middle" fill="#fff" font-size="10.5" font-weight="800">买</text>`;
    }
  }

  host.innerHTML = `
    <svg id="klineSvg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" style="display:block;cursor:crosshair">
      <text x="${padL + 4}" y="14" fill="#facc15" font-size="10.5">━ MA5: ${lv.ma5.toFixed(2)}</text>
      <text x="${padL + 95}" y="14" fill="#c084fc" font-size="10.5">━ MA10: ${lv.ma10.toFixed(2)}</text>
      <text x="${padL + 195}" y="14" fill="#38bdf8" font-size="10.5">━ MA20: ${lv.ma20.toFixed(2)}</text>
      ${payload.isHolding && !showCostLine ? `<text x="${W - padR - 6}" y="14" text-anchor="end" fill="#fde047" font-size="10.5">你的成本 ${plan.costPrice.toFixed(3)}（高于当前K线视野）</text>` : ''}
      ${grid}
      ${zones}
      ${refs}
      ${candles}
      ${mas}
      ${mks}
      <line x1="${padL}" y1="${volTop - 4}" x2="${W - padR}" y2="${volTop - 4}" stroke="rgba(148,163,184,0.18)" />
      ${vols}
      ${dates}
      <line id="klCrossX" x1="0" y1="${padT}" x2="0" y2="${volBot}" stroke="rgba(226,232,240,0.45)" stroke-dasharray="3,3" visibility="hidden" />
      <line id="klCrossY" x1="${padL}" y1="0" x2="${W - padR}" y2="0" stroke="rgba(226,232,240,0.45)" stroke-dasharray="3,3" visibility="hidden" />
      <rect id="klHit" x="${padL}" y="${padT}" width="${chartW}" height="${volBot - padT}" fill="transparent" />
    </svg>
  `;

  const periodTextMap = { '1m': '1分钟', '5m': '5分钟', '15m': '15分钟', '30m': '30分钟', '60m': '60分钟', '1d': '日线' };
  const pLabel = periodTextMap[payload.period || klinePeriod] || '5分钟';
  document.getElementById('klinePaneTitle').textContent = `📈 ${pLabel} K 线与买卖点（红带=卖区 · 绿带=买/回补区 · 卖/买=共振点）`;
  document.getElementById('klineExtraTag').textContent = `共 ${bars.length} 根${pLabel}K线 · 数据源: ${payload.source || '缓存'} · 共振信号 ${(markers || []).length} 个`;
  const hdr = document.getElementById('klinePlanHeader');
  if (hdr) hdr.textContent = `🎯 ${pLabel} K 线买卖共振决策`;

  const hud = document.getElementById('klineHoverBar');
  const showHud = (idx) => {
    const b = bars[idx];
    if (!b) return;
    const prevC = idx > 0 ? bars[idx - 1].close : b.open;
    const chg = prevC > 0 ? ((b.close - prevC) / prevC) * 100 : 0;
    const mk = mkMap.get(idx);
    const timeTitle = payload.period && payload.period !== '1d' ? `${b.date} ${b.time || ''}` : b.date;
    hud.innerHTML = `
      <span><strong>${timeTitle}</strong></span>
      <span>开 <strong>${b.open.toFixed(2)}</strong></span>
      <span>高 <strong class="up">${b.high.toFixed(2)}</strong></span>
      <span>低 <strong class="down">${b.low.toFixed(2)}</strong></span>
      <span>收 <strong class="${colorCls(chg)}">${b.close.toFixed(2)} (${fmtSigned(chg, '%')})</strong></span>
      <span style="color:#facc15">MA5 ${ma5[idx] ? ma5[idx].toFixed(2) : '--'}</span>
      <span style="color:#c084fc">MA10 ${ma10[idx] ? ma10[idx].toFixed(2) : '--'}</span>
      <span style="color:#38bdf8">MA20 ${ma20[idx] ? ma20[idx].toFixed(2) : '--'}</span>
      ${mk ? `<span class="badge ${mk.type === 'S' ? 'badge-danger' : 'badge-ok'}">${mk.label}</span>` : ''}
    `;
  };
  showHud(bars.length - 1);

  const hit = document.getElementById('klHit');
  const cxEl = document.getElementById('klCrossX');
  const cyEl = document.getElementById('klCrossY');
  const svgEl = document.getElementById('klineSvg');
  hit.addEventListener('mousemove', (e) => {
    const r = svgEl.getBoundingClientRect();
    const mx = e.clientX - r.left;
    const my = e.clientY - r.top;
    const idx = Math.max(0, Math.min(bars.length - 1, Math.floor((mx - padL) / stepX)));
    const cx = xOf(idx).toFixed(1);
    cxEl.setAttribute('x1', cx);
    cxEl.setAttribute('x2', cx);
    cxEl.setAttribute('visibility', 'visible');
    cyEl.setAttribute('y1', my.toFixed(1));
    cyEl.setAttribute('y2', my.toFixed(1));
    cyEl.setAttribute('visibility', 'visible');
    showHud(idx);
  });
  hit.addEventListener('mouseleave', () => {
    cxEl.setAttribute('visibility', 'hidden');
    cyEl.setAttribute('visibility', 'hidden');
    showHud(bars.length - 1);
  });
}

function toneBadgeCls(tone) {
  return `badge ${tone === 'sell' ? 'badge-danger' : tone === 'buy' ? 'badge-ok' : tone === 'warn' ? 'badge-warn' : 'badge-info'}`;
}

function renderDrawer(intraday, kline) {
  const p = kline.plan;
  const lv = p.levels;

  document.getElementById('topStockName').textContent = p.name;
  document.getElementById('topStockCode').textContent = p.code;
  const tp = document.getElementById('topPrice');
  tp.textContent = (intraday.currentPrice || p.currentPrice).toFixed(2);
  tp.className = `price-big ${colorCls(intraday.changePct ?? p.changePct)}`;
  const tc = document.getElementById('topChange');
  tc.textContent = fmtSigned(intraday.changePct ?? p.changePct, '%');
  tc.className = `change-big ${colorCls(intraday.changePct ?? p.changePct)}`;

  // 顶部最显眼位置优先展示「当日分时做 T 信号」，旁配 K 线周期辅助共振
  const intraEl = document.getElementById('topIntradayAction');
  if (intraEl) {
    intraEl.textContent = intraday.intradayActionLabel || '分时观望';
    intraEl.className = toneBadgeCls(intraday.intradayActionTone);
  }
  const actEl = document.getElementById('topAction');
  actEl.textContent = p.actionLabel;
  actEl.className = toneBadgeCls(p.actionTone);

  // 1) 主力卡片：当日分时做 T 买卖点 + 分时双共振分 + 今日分时触发时间轴
  const iSellScore = intraday.intradaySellScore || 0;
  const iBuyScore = intraday.intradayBuyScore || 0;
  const tSellLow = intraday.tSellLow ?? intraday.tSellLine;
  const tSellHigh = intraday.tSellHigh ?? tSellLow;
  const tBuyLow = intraday.tBuyLow ?? intraday.tBuyLine;
  const tBuyHigh = intraday.tBuyHigh ?? tBuyLow;
  const mkList = intraday.markers || [];

  const timelineHtml = mkList.length
    ? `<div style="font-size:11.5px;font-weight:700;color:#e2e8f0;margin-top:8px">📍 今日分时买卖点明细（点击定位图上）</div>
       <div class="signal-timeline">
         ${[...mkList]
           .reverse()
           .map(
             (m) => `<div class="sig-item ${m.type === 'S' ? 'sell' : 'buy'} ${m.narrow ? 'narrow' : ''}" onmouseenter="focusIntradayMarker(${m.index})" onclick="focusIntradayMarker(${m.index})">
               <div class="sig-top">
                 <span><strong>${m.time}</strong> · <strong class="${m.type === 'S' ? 'up' : 'down'}">${m.type === 'S' ? (m.narrow ? '高抛参考' : '🔴 卖T') : (m.narrow ? '低吸参考' : '🟢 买T')} ${m.price.toFixed(2)}</strong></span>
                 <span class="badge ${m.type === 'S' ? 'badge-danger' : 'badge-ok'}">${m.score}分${m.narrow ? '·窄幅' : ''}</span>
               </div>
               <div class="sig-reason">${m.reason || m.label}</div>
             </div>`
           )
           .join('')}
       </div>`
    : `<div class="muted" style="margin:6px 0">今日分时暂未触发 ≥62 分买卖拐点，继续盯盘等待偏离均价线。</div>`;

  const modeBadgeHtml = intraday.recommendedTLabel
    ? `<div style="margin-bottom:6px;display:flex;gap:5px;flex-wrap:wrap">
         <span class="${toneBadgeCls(intraday.intradayActionTone)}">${intraday.intradayActionLabel || '分时观望'}</span>
         <span class="${toneBadgeCls(intraday.recommendedTTone)}">🎯 ${intraday.recommendedTLabel}</span>
       </div>`
    : `<div style="margin-bottom:8px"><span class="${toneBadgeCls(intraday.intradayActionTone)}">${intraday.intradayActionLabel || '分时观望'}</span></div>`;
  const preAlertHtml = intraday.preAlert
    ? `<div class="pre-alert-box"><strong>${intraday.preAlert.title}</strong><br/>${intraday.preAlert.message}</div>`
    : '';

  const sellTh = intraday.sellThreshold || 62;
  const buyTh = intraday.buyThreshold || 62;
  const pmCoup = intraday.preMarketCoupling;
  const pmCoupHtml = pmCoup?.active
    ? `<div class="muted" style="font-size:11px;margin-bottom:5px;color:#93c5fd">🔗 ${pmCoup.note}</div>`
    : '';

  document.getElementById('intradayPanelBody').innerHTML = `
    ${modeBadgeHtml}
    ${pmCoupHtml}
    ${preAlertHtml}
    <div class="score-row">
      <div class="score-top"><span>分时卖T共振分（≥${sellTh}出信号）</span><strong class="${iSellScore >= sellTh ? 'up' : ''}">${iSellScore}/100</strong></div>
      <div class="bar-bg"><div class="bar-sell" style="width:${iSellScore}%"></div></div>
    </div>
    <div class="score-row">
      <div class="score-top"><span>分时买T共振分（≥${buyTh}出信号）</span><strong class="${iBuyScore >= buyTh ? 'down' : ''}">${iBuyScore}/100</strong></div>
      <div class="bar-bg"><div class="bar-buy" style="width:${iBuyScore}%"></div></div>
    </div>
    <div class="kv-grid">
      <div class="kv"><div class="kv-l">🔴 分时卖T区</div><div class="kv-v up">${tSellLow.toFixed(2)}~${tSellHigh.toFixed(2)}</div></div>
      <div class="kv"><div class="kv-l">🟢 分时买T区</div><div class="kv-v down">${tBuyLow.toFixed(2)}~${tBuyHigh.toFixed(2)}</div></div>
      <div class="kv"><div class="kv-l">分时均价(VWAP)</div><div class="kv-v" style="color:#facc15">${intraday.currentVwap.toFixed(3)}</div></div>
      <div class="kv"><div class="kv-l">偏离均价 / 振幅</div><div class="kv-v ${colorCls(intraday.vwapDevPct)}">${fmtSigned(intraday.vwapDevPct, '%')} <span class="muted">/ ${intraday.amplitudePct}%</span></div></div>
    </div>
    <div class="muted" style="margin-bottom:6px">建议 ${intraday.suggestShares} 股 · 卖高买低往返扣费 ¥${intraday.estFees.toFixed(2)} 预计净赚 <strong class="${colorCls(intraday.estNetProfit)}">${fmtSigned(intraday.estNetProfit, ' 元')}</strong>${intraday.canCoverFee ? '' : '（今日振幅窄）'}</div>
    <div class="advice-box">${intraday.intradayAdvice}</div>
    ${intraday.intradaySellGate ? `<div class="invalid-box">🛡️ 卖T保护：${intraday.intradaySellGate}</div>` : ''}
    ${intraday.intradayBuyGate ? `<div class="invalid-box">🛡️ 买T保护：${intraday.intradayBuyGate}</div>` : ''}
    ${timelineHtml}
  `;

  // 2) 辅助卡片：分钟/日 K 线共振决策
  const buyTitle = p.regime === 'DOWNTREND_WEAK' ? '🟢 仅限先卖后买回补' : '🟢 参考买入区间';
  document.getElementById('klinePlanBody').innerHTML = `
    <div class="score-row">
      <div class="score-top"><span>K线卖出共振分（≥65明确卖点）</span><strong class="${p.sellScore >= 65 ? 'up' : ''}">${p.sellScore}/100</strong></div>
      <div class="bar-bg"><div class="bar-sell" style="width:${p.sellScore}%"></div></div>
    </div>
    <div class="score-row">
      <div class="score-top"><span>K线买入共振分（≥65明确买点）</span><strong class="${p.buyScore >= 65 ? 'down' : ''}">${p.buyScore}/100</strong></div>
      <div class="bar-bg"><div class="bar-buy" style="width:${p.buyScore}%"></div></div>
    </div>
    <div class="kv-grid">
      <div class="kv"><div class="kv-l">🔴 K线卖区</div><div class="kv-v up">${lv.sellLow.toFixed(2)}~${lv.sellHigh.toFixed(2)}</div></div>
      <div class="kv"><div class="kv-l">${buyTitle}</div><div class="kv-v down">${lv.buyLow.toFixed(2)}~${lv.buyHigh.toFixed(2)}</div></div>
      <div class="kv"><div class="kv-l">🛡️ 止损防守位</div><div class="kv-v warn">${lv.stopLoss.toFixed(2)}</div></div>
      <div class="kv"><div class="kv-l">🚀 突破不追高</div><div class="kv-v">${lv.breakoutCancel.toFixed(2)}</div></div>
    </div>
    <div class="advice-box">${p.headline}</div>
    <div class="invalid-box">⚠️ 失效条件：${p.invalidation}</div>
  `;

  // 渲染实时五档盘口 & 内外盘资金 + 半边 T 追踪卡片
  renderOrderBookDrawer(intraday.orderBook, intraday.prevClose);
  renderHalfTTracker(intraday);

  // 3) 分时多因子（默认展开） + K 线因子（折叠可看）
  document.getElementById('factorPanelBody').innerHTML = `
    <div style="font-weight:700;color:#fca5a5;margin-bottom:4px">分时卖T 多因子（${iSellScore} 分 · 门槛 ≥${sellTh}）</div>
    ${(intraday.intradaySellFactors || []).map((f) => `<div class="fac-row"><span>${f.name}</span><strong>${f.score}/${f.max}</strong></div><div class="fac-sub">${f.detail}</div>`).join('')}
    <div style="font-weight:700;color:#86efac;margin:8px 0 4px">分时买T 多因子（${iBuyScore} 分 · 门槛 ≥${buyTh}）</div>
    ${(intraday.intradayBuyFactors || []).map((f) => `<div class="fac-row"><span>${f.name}</span><strong>${f.score}/${f.max}</strong></div><div class="fac-sub">${f.detail}</div>`).join('')}
    <details class="fac-details">
      <summary>展开查看 K 线因子打分（卖 ${p.sellScore} / 买 ${p.buyScore}）</summary>
      <div style="font-weight:700;color:#fca5a5;margin:6px 0 4px">K线卖出因子（${p.sellScore} 分）</div>
      ${(p.sellFactors || []).map((f) => `<div class="fac-row"><span>${f.name}</span><strong>${f.score}/${f.max}</strong></div><div class="fac-sub">${f.detail}</div>`).join('')}
      <div style="font-weight:700;color:#86efac;margin:8px 0 4px">K线买入因子（${p.buyScore} 分）</div>
      ${(p.buyFactors || []).map((f) => `<div class="fac-row"><span>${f.name}</span><strong>${f.score}/${f.max}</strong></div><div class="fac-sub">${f.detail}</div>`).join('')}
    </details>
  `;
}

function applyInstantHeader(code) {
  const f10Btn = document.getElementById('btnOpenF10');
  if (f10Btn) f10Btn.href = `/f10.html?code=${code}`;
  if (!dashState) return;
  const plan = (dashState.buySellPlans || []).find((p) => p.code === code);
  const wl = (dashState.watchlist || []).find((w) => w.code === code);
  const name = plan?.name || wl?.name || code;
  document.getElementById('topStockName').textContent = name;
  document.getElementById('topStockCode').textContent = code;
  if (plan) {
    const tp = document.getElementById('topPrice');
    tp.textContent = plan.currentPrice.toFixed(2);
    tp.className = `price-big ${colorCls(plan.changePct)}`;
    const tc = document.getElementById('topChange');
    tc.textContent = fmtSigned(plan.changePct, '%');
    tc.className = `change-big ${colorCls(plan.changePct)}`;
  }
}

async function preloadSidebarStocks() {
  if (preloadStarted || !dashState) return;
  preloadStarted = true;
  const allCodes = [
    ...(dashState.buySellPlans || []).map((p) => p.code),
    ...(dashState.watchlist || []).map((w) => w.code),
  ];
  for (const code of allCodes) {
    if (code === selectedCode) continue;
    const key = `bundle_${code}_${klinePeriod}`;
    if (clientCache.has(key)) continue;
    try {
      const b = await api(`/api/stock-bundle/${code}?period=${klinePeriod}&days=60`);
      clientCache.set(key, { intraday: b.intraday, kline: b.kline, ts: Date.now() });
      // 顺便静默初始化该股声音告警底库
      checkNewIntradaySignals(b.intraday);
    } catch {}
    await new Promise((r) => setTimeout(r, 90));
  }
}

async function loadAllForSelected(refreshQuotes = false) {
  const mySeq = ++loadSeq;
  const reqCode = selectedCode;
  const reqPeriod = klinePeriod;
  const pill = document.getElementById('liveStatusPill');

  // 立即中断上一只股票仍在途的请求，绝不阻塞浏览器 6 连接池！
  if (activeSwitchCtrl) {
    try { activeSwitchCtrl.abort(); } catch {}
  }
  activeSwitchCtrl = new AbortController();
  const signal = activeSwitchCtrl.signal;

  // 0) 0ms 乐观切换顶部标的名称与现价
  applyInstantHeader(reqCode);
  loadPreMarketForDrawer(reqCode);

  // 1) 若浏览器已有该股缓存，0ms 立即切换分时+K线+右侧决策面板！
  const bundleKey = `bundle_${reqCode}_${reqPeriod}`;
  const cached = clientCache.get(bundleKey);
  const nowMs = Date.now();
  const isClosed = dashState?.simulation?.marketSession?.isTrading === false;
  const cacheTtl = isClosed ? 300000 : 2000;
  if (cached) {
    renderIntradayChart(cached.intraday);
    renderKlineChart(cached.kline);
    renderDrawer(cached.intraday, cached.kline);
    if (!refreshQuotes && nowMs - cached.ts < cacheTtl) {
      return;
    }
  } else if (pill) {
    pill.textContent = `切换 ${reqCode}...`;
  }

  try {
    // 2) 单请求合并拉取分时 + K 线（只占 1 条连接，~15ms 返回）
    const bundlePromise = api(`/api/stock-bundle/${reqCode}?period=${reqPeriod}&days=60`, { signal });

    // 侧边栏状态刷新与主图完全解耦，绝不拖慢切股出图！
    if (refreshQuotes) {
      api('/api/market/refresh', { method: 'POST', body: '{}' })
        .then((r) => {
          if (r?.view) {
            dashState = r.view;
            renderSidebar(dashState);
          }
        })
        .catch(() => {});
    } else if (!dashState) {
      api('/api/state')
        .then((st) => {
          dashState = st;
          renderSidebar(dashState);
          preloadSidebarStocks();
        })
        .catch(() => {});
    }

    const bundle = await bundlePromise;
    if (mySeq !== loadSeq) return; // 已被更新的点击覆盖，直接丢弃旧结果

    const { intraday, kline } = bundle;
    clientCache.set(bundleKey, { intraday, kline, ts: Date.now() });
    checkNewIntradaySignals(intraday);
    renderIntradayChart(intraday);
    renderKlineChart(kline);
    renderDrawer(intraday, kline);

    const hhmmss = new Date().toTimeString().slice(0, 8);
    const sec = Number(document.getElementById('autoSecSelect').value || 0);
    if (pill) {
      const trading = dashState?.simulation?.marketSession?.isTrading !== false;
      pill.textContent = !trading
        ? `已收盘 · ${hhmmss}`
        : sec > 0
          ? `实时 ${hhmmss} · ${nextSec}s后刷`
          : `已刷新 ${hhmmss} · 暂停`;
    }
    if (dashState) preloadSidebarStocks();
  } catch (err) {
    if (err.name === 'AbortError') return;
    if (mySeq === loadSeq && pill) {
      pill.textContent = `刷新异常: ${err.message}`;
    }
  }
}

function restartTimer() {
  if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
  const sec = Number(document.getElementById('autoSecSelect').value || 0);
  if (sec <= 0) return;
  nextSec = sec;
  countdownTimer = setInterval(() => {
    if (document.hidden) return;
    // 收盘/休市期间不再每 10 秒空转刷新，保持零卡顿
    if (dashState?.simulation?.marketSession?.isTrading === false) return;
    nextSec -= 1;
    if (nextSec <= 0) {
      nextSec = sec;
      loadAllForSelected(true);
      scanTickCounter += 1;
      // 盘中每 3 个刷新周期顺带扫描全部 全部持仓分时，防看 A 股漏掉 B 股的卖T/买T信号
      if (scanTickCounter % 3 === 0) scanAllHoldingsSignals(false);
    } else {
      const pill = document.getElementById('liveStatusPill');
      if (pill) pill.textContent = pill.textContent.replace(/\d+s后刷/, `${nextSec}s后刷`);
    }
  }, 1000);
}

window.switchStock = (code) => {
  selectedCode = code;
  const u = new URL(window.location.href);
  u.searchParams.set('code', code);
  window.history.replaceState({}, '', u);
  if (dashState) renderSidebar(dashState);
  if (latestRadar) renderRadarSidebar(latestRadar);
  loadAllForSelected(false);
};

window.removeHolding = async (code) => {
  if (IS_CLOUD_HOST) {
    const rm = getRemovedHoldingsSet();
    rm.add(code);
    localStorage.setItem('pat_removed_holdings', JSON.stringify([...rm]));
  }
  try {
    await api(`/api/holdings/${code}`, { method: 'DELETE' });
  } catch {}
  dashState = applyLocalOverrides(await api('/api/state'));
  if (latestRadar?.top3) {
    const rm = getRemovedHoldingsSet();
    latestRadar = { ...latestRadar, top3: latestRadar.top3.filter((x) => !rm.has(x.code) && x.code !== code) };
    renderRadarSidebar(latestRadar);
  }
  renderSidebar(dashState);
  scanAllHoldingsSignals(true);
  if (selectedCode === code) {
    const nextCode = dashState.buySellPlans?.[0]?.code || dashState.watchlist?.[0]?.code || '';
    if (nextCode) {
      selectedCode = nextCode;
      loadAllForSelected(false);
    }
  }
};

window.removeWatchlist = async (code) => {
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
  dashState = applyLocalOverrides(await api('/api/state'));
  renderSidebar(dashState);
  scanAllHoldingsSignals(true);
  if (selectedCode === code) {
    const nextCode = dashState.watchlist?.[0]?.code || dashState.buySellPlans?.[0]?.code || '';
    if (nextCode) {
      selectedCode = nextCode;
      loadAllForSelected(false);
    }
  }
};

function setupEvents() {
  document.querySelectorAll('#viewModeGroup .seg').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#viewModeGroup .seg').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      viewMode = btn.dataset.mode;
      const stage = document.getElementById('chartStage');
      stage.className = `k-stage mode-${viewMode}`;
      // 布局切换后重绘 SVG 填满新尺寸
      requestAnimationFrame(() => {
        if (lastIntraday) renderIntradayChart(lastIntraday);
        if (lastKline) renderKlineChart(lastKline);
      });
    });
  });

  document.getElementById('klinePeriodSelect').addEventListener('change', (e) => {
    klinePeriod = e.target.value || '5m';
    loadAllForSelected(false);
  });

  document.getElementById('autoSecSelect').addEventListener('change', () => restartTimer());
  document.getElementById('btnManualRefresh').addEventListener('click', () => loadAllForSelected(true));

  updateSoundToggleUi();
  document.getElementById('btnSuggestSoundToggle')?.addEventListener('click', () => window.toggleSuggestSound());
  document.getElementById('btnTradeSoundToggle')?.addEventListener('click', () => window.toggleTradeSound());

  document.getElementById('btnSoundTest')?.addEventListener('click', () => {
    ensureAudioCtx();
    const curName = document.getElementById('topStockName')?.textContent?.trim() || '平安银行';
    const curPrice = document.getElementById('topPrice')?.textContent?.trim() || '';
    const hasLeg = getEffectiveOpenLegs().some((x) => x.code === selectedCode);
    const sampleText = hasLeg
      ? `${curName}，正T可卖出，现价 ${curPrice || '5.20'} 元，当前净赚 35 元`
      : curPrice && curPrice !== '--'
        ? `${curName}，卖出提示，现价 ${curPrice} 元`
        : `${curName}，买入提示`;
    const prevSug = suggestSoundEnabled;
    suggestSoundEnabled = true;
    playSignalTone('S', 'suggest');
    suggestSoundEnabled = prevSug;
    setTimeout(() => speakChineseAlert(sampleText, true), 260);
    showSignalToast({
      title: `🔊 正在语音试听：「${sampleText}」`,
      body: '「建议语音」控制公共买卖点提示，「实操语音」专控你记入的半边 T 卖出/接回/回撤提醒。',
      tone: 'warn',
    });
  });

  document.getElementById('addWatchlistForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = document.getElementById('wlCodeInput');
    const errEl = document.getElementById('wlError');
    errEl.textContent = '';
    const code = input.value.trim();
    if (!/^\d{6}$/.test(code)) {
      errEl.textContent = '请输入 6 位数字股票代码';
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
      dashState = applyLocalOverrides(await api('/api/state'));
      selectedCode = code;
      renderSidebar(dashState);
      scanAllHoldingsSignals(true);
      await loadAllForSelected(false);
    } catch (err) {
      errEl.textContent = err.message;
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    if (!dashState) return;
    const allCodes = [
      ...(dashState.buySellPlans || []).map((p) => p.code),
      ...(dashState.watchlist || []).map((w) => w.code),
    ];
    if (!allCodes.length) return;
    const idx = allCodes.indexOf(selectedCode);
    const nextIdx = e.key === 'ArrowDown' ? (idx + 1) % allCodes.length : (idx - 1 + allCodes.length) % allCodes.length;
    e.preventDefault();
    window.switchStock(allCodes[nextIdx]);
  });

  window.addEventListener('resize', () => {
    if (lastIntraday) renderIntradayChart(lastIntraday);
    if (lastKline) renderKlineChart(lastKline);
  });

  window.addEventListener('storage', async (e) => {
    if (e.key === 'pat_sound_suggest_enabled' || e.key === 'pat_sound_trade_enabled') {
      suggestSoundEnabled = readSuggestSoundPref();
      tradeSoundEnabled = readTradeSoundPref();
      updateSoundToggleUi();
      if (lastIntraday) renderHalfTTracker(lastIntraday);
      return;
    }
    if (!['pat_removed_holdings', 'pat_removed_watchlist', 'pat_local_watchlist', 'pat_open_legs'].includes(e.key)) return;
    const fresh = await api('/api/state').catch(() => null);
    if (fresh) {
      dashState = applyLocalOverrides(fresh);
      renderSidebar(dashState);
      if (lastIntraday) renderHalfTTracker(lastIntraday);
      scanAllHoldingsSignals(true);
    }
  });

  document.getElementById('btnIntradayAiConsult')?.addEventListener('click', () => window.runIntradayAiConsult(false));
  document.getElementById('btnReRunIntradayAi')?.addEventListener('click', () => window.runIntradayAiConsult(true));
  document.getElementById('btnCloseIntradayAi')?.addEventListener('click', () => {
    const c = document.getElementById('intradayAiConsultCard');
    if (c) c.style.display = 'none';
  });
}

function escapeConsultHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function renderConsultMd(md) {
  const lines = escapeConsultHtml(md).split(/\r?\n/);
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

window.runIntradayAiConsult = async () => {
  if (!selectedCode) return;
  const card = document.getElementById('intradayAiConsultCard');
  const meta = document.getElementById('intradayAiMeta');
  const body = document.getElementById('intradayAiBody');
  const btn = document.getElementById('btnIntradayAiConsult');
  if (!card || !body) return;

  card.style.display = 'block';
  card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  if (meta) meta.textContent = `正在汇总 ${selectedCode} 实时分时 + 五档盘口 + 上证联动 + 5m K线并请求你绑定的大模型（约 3~12 秒）...`;
  body.innerHTML = '<div class="muted" style="padding:8px 0">🤖 AI 交易台会诊中，请稍候...</div>';
  if (btn) {
    btn.disabled = true;
    btn.textContent = '🤖 会诊中...';
  }

  try {
    const cloudLlm = window.PatSync?.getActiveCloudLlmForRequest?.() || undefined;
    const openLeg = (dashState?.intradayOpenLegs || []).find((x) => x.code === selectedCode) || undefined;
    const res = await api(`/api/intraday/${selectedCode}/ai-consult`, {
      method: 'POST',
      body: JSON.stringify({ openLeg, llmConfig: cloudLlm }),
    });
    const tokStr = res.usage?.total_tokens ? ` · ${res.usage.total_tokens} tokens` : '';
    if (meta) {
      meta.textContent = `${res.name}(${res.code}) · ${res.layer} (${res.model}) · 现价 ${res.price ?? '--'} · ${new Date(res.generatedAt).toLocaleTimeString('zh-CN')}${tokStr}`;
    }
    const reasonHtml = res.reasoning
      ? `<details style="margin-bottom:6px;font-size:11px;color:#94a3b8"><summary style="cursor:pointer">查看大模型推理过程</summary><div style="margin-top:4px;white-space:pre-wrap;padding:6px;background:rgba(15,23,42,0.7);border-radius:6px">${escapeConsultHtml(res.reasoning)}</div></details>`
      : '';
    body.innerHTML = reasonHtml + renderConsultMd(res.markdown);
  } catch (err) {
    if (meta) meta.textContent = '尚未绑定或调用失败';
    body.innerHTML = `
      <div style="color:#fca5a5;line-height:1.6">
        ⚠️ ${escapeConsultHtml(err.message)}
        <div style="margin-top:8px">
          <a href="/#settings" class="ht-btn" style="display:inline-block;background:#4f46e5;text-decoration:none;padding:5px 10px">⚙️ 去绑定我自己的 Gemini / GPT / DeepSeek Key →</a>
        </div>
      </div>
    `;
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '🤖 AI做T会诊';
    }
  }
};

setupEvents();
// 首屏先秒出侧边栏 + 当前股，盘中 3 秒后再静默初始化全持仓扫盘，绝不与切股抢连接
api('/api/state')
  .then((st) => {
    dashState = applyLocalOverrides(st);
    const hasSelected =
      (dashState.buySellPlans || []).some((p) => p.code === selectedCode) ||
      (dashState.watchlist || []).some((w) => w.code === selectedCode);
    if (!hasSelected) {
      const fallback = dashState.buySellPlans?.[0]?.code || dashState.watchlist?.[0]?.code;
      if (fallback) selectedCode = fallback;
    }
    renderSidebar(dashState);
    applyInstantHeader(selectedCode);
    preloadSidebarStocks();
  })
  .catch(() => {});

loadAllForSelected(false).then(() => {
  restartTimer();
  // 延迟 900ms 静默拉取「今日做 T 雷达 Top 3」并建立告警底库（收盘后也展示复盘 Top 3，不与首屏抢连接）
  setTimeout(() => {
    scanAllHoldingsSignals(true);
  }, 900);
});
