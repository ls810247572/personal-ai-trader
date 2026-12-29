/**
 * A 股费用与滑点计算模块
 * 融合 ashare-strategy-lab/trading_costs.py 与 vibe-astock/fees.ts 口径
 */

export const DEFAULT_FEE_CONFIG = Object.freeze({
  commissionRate: 0.00025, // 万分之 2.5（双向）
  minCommission: 5.0,      // 单笔最低佣金（元），可在设置中按交割单改为 0
  stampTaxRate: 0.0005,    // 印花税 0.05%（仅卖出）
  transferFeeRate: 0.00001,// 过户费 0.001%（双向）
  slippageBps: 5,          // 默认回测滑点 0.05% (5 bps)
});

export function round2(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

export function round4(value) {
  return Math.round((Number(value) + Number.EPSILON) * 10000) / 10000;
}

export function validateFeeConfig(cfg = {}) {
  const merged = { ...DEFAULT_FEE_CONFIG, ...cfg };
  const rateKeys = ['commissionRate', 'stampTaxRate', 'transferFeeRate'];
  for (const key of [...rateKeys, 'minCommission', 'slippageBps']) {
    const val = merged[key];
    if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
      throw new Error(`无效的费用参数 ${key}: ${val}`);
    }
  }
  for (const key of rateKeys) {
    if (merged[key] > 0.01) {
      throw new Error(`费率 ${key}=${merged[key]} 超过 1%，万 2.5 应填 0.00025`);
    }
  }
  if (merged.slippageBps >= 10000) {
    throw new Error('滑点不能超过 10000 bps');
  }
  return merged;
}

export function applySlippage(price, side, slippageBps = 0) {
  const factor = side === 'buy' ? 1 + slippageBps / 10000 : 1 - slippageBps / 10000;
  return round4(Math.max(price * factor, 0.01));
}

/**
 * 计算单笔委托/成交费用（精确到分）
 */
export function calculateTradeFee(side, price, shares, rawConfig = DEFAULT_FEE_CONFIG, options = {}) {
  const cfg = validateFeeConfig(rawConfig);
  const useSlippage = options.useSlippage ?? false;
  const execPrice = useSlippage ? applySlippage(price, side, cfg.slippageBps) : round4(price);
  const turnover = execPrice * shares;
  const commission = round2(Math.max(turnover * cfg.commissionRate, cfg.minCommission));
  const stampTax = side === 'sell' ? round2(turnover * cfg.stampTaxRate) : 0;
  const transferFee = round2(turnover * cfg.transferFeeRate);
  const total = round2(commission + stampTax + transferFee);
  return {
    side,
    price: execPrice,
    shares,
    turnover: round2(turnover),
    commission,
    stampTax,
    transferFee,
    total,
  };
}

/**
 * 计算一轮完整做 T（卖出 + 买回，或 买入 + 卖出）的扣费后净收益与成本摊薄
 */
export function calculateRoundTripT({
  sellPrice,
  buyPrice,
  shares,
  baseShares = 0,
  costPrice = 0,
  feeConfig = DEFAULT_FEE_CONFIG,
  useSlippage = false,
}) {
  const sellFee = calculateTradeFee('sell', sellPrice, shares, feeConfig, { useSlippage });
  const buyFee = calculateTradeFee('buy', buyPrice, shares, feeConfig, { useSlippage });
  const grossProfit = round2((sellFee.price - buyFee.price) * shares);
  const totalFees = round2(sellFee.total + buyFee.total);
  const netProfit = round2(grossProfit - totalFees);
  const breakEvenSpread = shares > 0 ? round4(totalFees / shares) : 0;
  const costReductionPerShare = baseShares > 0 ? round4(netProfit / baseShares) : 0;
  const newCostPrice = baseShares > 0 && costPrice > 0 ? round4(costPrice - costReductionPerShare) : costPrice;

  return {
    shares,
    sellPrice: sellFee.price,
    buyPrice: buyFee.price,
    grossProfit,
    sellFee,
    buyFee,
    totalFees,
    netProfit,
    breakEvenSpread,
    costReductionPerShare,
    newCostPrice,
    worthDoing: netProfit > 0,
  };
}
