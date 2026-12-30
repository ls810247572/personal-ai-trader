/**
 * 本地 JSON 持久化仓库（单一数据源与单一成交账本）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_FEE_CONFIG } from './core/fees.js';
import { DEFAULT_DISCIPLINE_RULES } from './core/discipline.js';
import { DEFAULT_ROUTER_CONFIG } from './core/router.js';
import { INITIAL_ACCOUNT, INITIAL_HOLDINGS } from './core/simulator.js';

const STORE_MODULE_DIR = import.meta.url ? path.dirname(fileURLToPath(import.meta.url)) : process.cwd();
const IS_SERVERLESS = Boolean(process.env.VERCEL || process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME);
export const DATA_DIR = IS_SERVERLESS ? '/tmp/personal-ai-trader-data' : path.resolve(STORE_MODULE_DIR, '../data');
export const STORE_FILE = path.join(DATA_DIR, 'store.json');

function createDefault10DayCard() {
  return Array.from({ length: 10 }, (_, idx) => ({
    day: idx + 1,
    date: '',
    triggerEvent: '',
    myAction: '',
    unplannedOrderCount: 0,
    nextDayChange: '',
    completed: false,
  }));
}

export function createDefaultState() {
  const today = new Date().toISOString().slice(0, 10);
  return {
    version: 1,
    account: { ...INITIAL_ACCOUNT },
    holdings: INITIAL_HOLDINGS.map((h) => ({ ...h })),
    watchlist: [{ code: '600036', name: '招商银行', addedAt: today }],
    intradayOpenLegs: [],
    feeConfig: { ...DEFAULT_FEE_CONFIG },
    disciplineRules: { ...DEFAULT_DISCIPLINE_RULES },
    routerConfig: structuredClone(DEFAULT_ROUTER_CONFIG),
    plans: [
      {
        id: 'plan_init_000001',
        createdAt: `${today}T09:15:00+08:00`,
        code: '000001',
        name: '平安银行',
        allowedSides: ['sell', 'buy'],
        maxShares: 300,
        triggerCondition: '早盘冲高偏离均价线 +1.2% 且出现放量滞涨，观察反 T 卖出 300 股；回落 0.12 元以上企稳买回',
        invalidationCondition: '若放量突破日内高点并维持强势，取消反 T，绝不追高回补',
        status: 'active',
      },
      {
        id: 'plan_init_601318',
        createdAt: `${today}T09:15:00+08:00`,
        code: '601318',
        name: '中国平安',
        allowedSides: ['sell'],
        maxShares: 300,
        triggerCondition: '10 天纪律训练期仅做模拟观察，不临时补仓；仅反弹至强压力位考虑减仓 300 股',
        invalidationCondition: '缩量阴跌期间严禁以摊薄成本为由补仓',
        status: 'active',
      },
    ],
    journal: [
      {
        id: 'demo_j1',
        dealNo: 'SIM_001',
        date: today,
        code: '000001',
        name: '平安银行',
        side: 'sell',
        price: 5.34,
        shares: 300,
        fee: 5.82,
        status: 'filled',
        planTag: 'planned',
        pnl: 25.17,
        note: '示例模拟：按盘前计划反 T（5.34 卖 / 5.22 买回，扣费后净赚 25.17 元）',
        source: 'simulation',
      },
      {
        id: 'demo_j2',
        dealNo: 'SIM_002',
        date: today,
        code: '601318',
        name: '中国平安',
        side: 'buy',
        price: 9.38,
        shares: 300,
        fee: 5.03,
        status: 'cancelled',
        planTag: 'unplanned',
        pnl: -18.5,
        note: '示例模拟：盘中冲动想补仓后撤单（按纪律卡规则，计划外撤单也计入破例复盘）',
        source: 'simulation',
      },
      {
        id: 'demo_j3',
        dealNo: 'SIM_003',
        date: today,
        code: '600519',
        name: '贵州茅台',
        side: 'sell',
        price: 7.82,
        shares: 200,
        fee: 5.8,
        status: 'filled',
        planTag: 'untagged',
        pnl: 42.0,
        note: '示例模拟：历史未标注交易（系统单列统计，不混入纪律违规成本）',
        source: 'simulation',
      },
    ],
    challenge10Days: createDefault10DayCard(),
    routingEvents: [],
    routingStats: {
      layer1Count: 0,
      layer2Count: 0,
      layer3Count: 0,
      blockedStaleCount: 0,
      estTotalCostYuan: 0,
    },
    simulation: {
      dataMode: 'simulated', // 'simulated' | 'live'
      scenarioId: 'surge_and_fade',
      minuteIndex: 52, // 默认停在 10:22 冲高回落窗口，方便一打开就能看到真实分流与信号
      lastQuoteUpdatedAt: new Date().toISOString(),
      liveSource: null,
      liveSnapshots: {},
      liveTrends: {},
      liveError: null,
    },
  };
}

export function loadStore(storePath = STORE_FILE) {
  try {
    if (fs.existsSync(storePath)) {
      const raw = fs.readFileSync(storePath, 'utf8');
      const parsed = JSON.parse(raw);
      return { ...createDefaultState(), ...parsed };
    }
  } catch {
    // 损坏时回退默认状态
  }
  const initial = createDefaultState();
  saveStore(initial, storePath);
  return initial;
}

export function saveStore(state, storePath = STORE_FILE) {
  const dir = path.dirname(storePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(storePath, JSON.stringify(state, null, 2), 'utf8');
}
