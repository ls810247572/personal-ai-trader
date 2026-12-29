/**
 * C 方案：三层 AI 分流路由引擎
 *  - Layer 1 (本地规则引擎，0 成本)：处理常规行情与指标计算，平盘/无信号直接拦截不调用大模型
 *  - Layer 2 (异动轻量模型，如 DeepSeek / Qwen)：仅在量价异动或接近计划点位时触发
 *  - Layer 3 (复杂行情强模型，如 Codex / ChatGPT)：重仓风险股（重点监控标的）触发关键信号、
 *    大盘与个股严重背离或触发风控预警时升级复核
 *
 * 严格遵守：
 *  1) 行情过期时停止产生新提醒并显式告警
 *  2) 绝不向外部模型发送券商账号密码或原始交割单
 *  3) 未配置外部 API Key 时，使用本地高保真确定性解释器（明确标注「本地模拟AI」）
 */
import { round2 } from './fees.js';

export const DEFAULT_ROUTER_CONFIG = Object.freeze({
  mode: 'C_HYBRID',
  staleThresholdSeconds: 90,
  layer2: {
    providerName: '轻量模型（DeepSeek / 通义千问）',
    baseUrl: '',
    apiKey: '',
    model: 'deepseek-chat',
    estCostPerCallYuan: 0.005,
  },
  layer3: {
    providerName: '强模型复核（Codex / ChatGPT）',
    baseUrl: '',
    apiKey: '',
    model: 'gpt-4.1',
    estCostPerCallYuan: 0.06,
  },
});

/**
 * 判断某条分析快照应该分流到哪一层
 */
export function decideRoutingLayer({ analysis, holding, marketContext, quoteAgeSeconds, config = DEFAULT_ROUTER_CONFIG }) {
  if (quoteAgeSeconds > (config.staleThresholdSeconds ?? 90)) {
    return {
      layer: 'BLOCKED_STALE',
      reason: `行情数据已过期 ${quoteAgeSeconds} 秒（阈值 ${config.staleThresholdSeconds} 秒），已自动暂停产生新提醒。`,
      shouldAlert: false,
      estCostYuan: 0,
    };
  }

  // Layer 3 升级条件：重点亏损持仓触发高危/反T信号，或大盘与个股背离超 2%
  const divergence = Math.abs((analysis.changePct || 0) - (marketContext?.indexChangePct || 0));
  if (
    analysis.severity === 'high' ||
    (holding.focusT && analysis.signalType !== 'WATCH') ||
    divergence >= 2.5
  ) {
    return {
      layer: 'LAYER_3_STRONG',
      reason:
        analysis.signalType === 'RISK_WARNING'
          ? '重点承压持仓触发弱势风控预警，升级强模型复核反证。'
          : holding.focusT
            ? '重点做 T 监控标的（重点监控标的）触发关键观察信号，升级强模型复核。'
            : `个股与大盘走势背离达 ${round2(divergence)}%，升级强模型复核。`,
      shouldAlert: true,
      estCostYuan: config.layer3?.estCostPerCallYuan ?? 0.06,
    };
  }

  // Layer 2 触发条件：中等异动信号
  if (analysis.severity === 'medium' || analysis.signalType !== 'WATCH') {
    return {
      layer: 'LAYER_2_LIGHT',
      reason: `盘中量价/波动触发异动（${analysis.signalLabel}），分流至轻量模型解读。`,
      shouldAlert: true,
      estCostYuan: config.layer2?.estCostPerCallYuan ?? 0.005,
    };
  }

  // Layer 1 拦截：常规行情 0 成本本地消化
  return {
    layer: 'LAYER_1_LOCAL',
    reason: '常规平稳行情，本地 Python/JS 规则层直接处理，节省大模型调用。',
    shouldAlert: false,
    estCostYuan: 0,
  };
}

/**
 * 脱敏构造提示词（绝不包含账户密码或原始交割单）
 */
function buildSanitizedPrompt(analysis, holding, layer) {
  return [
    `你是严格遵守风控纪律的 A 股交易辅助分析员（${layer}）。`,
    `标的：${holding.name}(${holding.code})，现价 ${analysis.price}，涨跌幅 ${analysis.changePct}%，VWAP ${analysis.vwap}（偏离 ${analysis.vwapDevPct}%），量比 ${analysis.volumeRatio}，RSI ${analysis.rsi}。`,
    `本地规则信号：${analysis.signalLabel}；综合参考分：${analysis.scores.total}/100。`,
    `请用 3 句话输出：1）当前盘面核心判断；2）反证风险（什么情况下判断失效）；3）纪律提示（严禁建议计划外补仓，人工确认下单）。`,
  ].join('\n');
}

async function callOpenAICompatible(layerCfg, prompt) {
  const endpoint = `${layerCfg.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${layerCfg.apiKey}`,
    },
    body: JSON.stringify({
      model: layerCfg.model,
      temperature: 0.2,
      max_tokens: 220,
      messages: [
        { role: 'system', content: '你只做透明、可解释的盘面分析与风险反证，不代替用户下单，不鼓励计划外补仓。' },
        { role: 'user', content: prompt },
      ],
    }),
    signal: AbortSignal.timeout(8000),
  });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status}`);
  }
  const data = await resp.json();
  return data?.choices?.[0]?.message?.content?.trim() || '';
}

/**
 * 执行一次完整的 C 方案分流与解读
 */
export async function routeAnalysisEvent({
  analysis,
  holding,
  marketContext,
  quoteAgeSeconds = 3,
  config = DEFAULT_ROUTER_CONFIG,
}) {
  const start = Date.now();
  const decision = decideRoutingLayer({ analysis, holding, marketContext, quoteAgeSeconds, config });

  let aiSummary = '';
  let executionMode = 'local_rule';

  if (decision.layer === 'BLOCKED_STALE') {
    aiSummary = decision.reason;
    executionMode = 'blocked_stale';
  } else if (decision.layer === 'LAYER_1_LOCAL') {
    aiSummary = `【Layer 1 本地规则】${holding.name} 现价 ${analysis.price} 元（${analysis.changePct >= 0 ? '+' : ''}${analysis.changePct}%），${analysis.volumePriceTag}，继续观望。`;
    executionMode = 'local_rule';
  } else {
    const layerCfg = decision.layer === 'LAYER_3_STRONG' ? config.layer3 : config.layer2;
    const prompt = buildSanitizedPrompt(analysis, holding, decision.layer);

    if (layerCfg?.baseUrl && layerCfg?.apiKey) {
      try {
        aiSummary = await callOpenAICompatible(layerCfg, prompt);
        executionMode = 'live_llm';
      } catch (err) {
        aiSummary = `[外部模型调用失败(${err.message})，已降级本地模拟解读] ` + buildSimulatedInsight(analysis, holding, decision.layer);
        executionMode = 'simulated_fallback';
      }
    } else {
      aiSummary = buildSimulatedInsight(analysis, holding, decision.layer);
      executionMode = 'simulated_llm';
    }
  }

  return {
    id: `evt_${Date.now()}_${holding.code}`,
    timestamp: new Date().toISOString(),
    barTime: analysis.timestamp,
    code: holding.code,
    name: holding.name,
    price: analysis.price,
    changePct: analysis.changePct,
    signalType: analysis.signalType,
    signalLabel: analysis.signalLabel,
    score: analysis.scores.total,
    layer: decision.layer,
    routeReason: decision.reason,
    shouldAlert: decision.shouldAlert,
    estCostYuan: decision.estCostYuan,
    executionMode,
    aiSummary,
    invalidation: analysis.invalidation,
    latencyMs: Date.now() - start,
  };
}

function buildSimulatedInsight(analysis, holding, layer) {
  const tag = layer === 'LAYER_3_STRONG' ? '【Layer 3 强模型复核·模拟】' : '【Layer 2 轻量模型·模拟】';
  if (analysis.signalType === 'RISK_WARNING') {
    return `${tag}${holding.name} 处于弱势缩量阴跌（VWAP偏离 ${analysis.vwapDevPct}%），基本面尚未反转。反证：仅当放量站稳均价线且板块走强时才解除弱势；纪律提示：严格禁止在下跌过程中临时补仓。`;
  }
  if (analysis.signalType === 'REVERSE_T_SELL_WATCH') {
    return `${tag}${holding.name} 冲高偏离均价线 +${analysis.vwapDevPct}% 且量比 ${analysis.volumeRatio} 出现滞涨，可观察盘前计划中的反 T 卖出机会（建议不超过底仓 20%）。反证：${analysis.invalidation}；纪律提示：若卖出后继续大涨，接受少赚，绝不追高回补。`;
  }
  if (analysis.signalType === 'REVERSE_T_BUYBACK_WATCH') {
    return `${tag}${holding.name} 回落至均价下方 ${analysis.vwapDevPct}% 且缩量企稳，仅对当日已先卖出的反 T 仓位提供买回参考。反证：${analysis.invalidation}；纪律提示：未先卖出底仓者严禁借此名义新增仓位。`;
  }
  return `${tag}${holding.name} 盘中出现波动异动（涨跌 ${analysis.changePct}%，量比 ${analysis.volumeRatio}），建议结合所属板块强弱复核盘前计划，未达触发价前保持空操作。`;
}
