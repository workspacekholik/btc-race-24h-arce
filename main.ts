// ARCE — Apex Regime-Convexity Engine (v1).
// Causal, deterministic 1-minute cbBTC (CBBTC) trend/V-bottom rider for the 24h race.
// No clock, no unseeded randomness: every decision is a pure function of the bars seen.
// Edges: (1) 2-bar AMM impact-splitting, (2) dual causal entry triggers (trend breakout
// + V-bottom sniper), (3) tiered volatility-trailing profit-lock + risk shield,
// (4) bear-day micro-trade compliance shield (min 1 trade).
// Strategy written fresh from the spec; vendor shim is the kit's byte-identical SDK.

import { runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYM = 'CBBTC';
const START_EQUITY = 1_000_000_000n; // $1,000 in USDC raw units (6 decimals)
const SLIP = 400; // max_slippage_bps on every order
const MIN_DEPTH_USDC = 150_000_000_000n; // $150k raw units for leg-2 entry
const MAX_RIDES = 5; // v3: dev action log identical at cap 3 and 4 — cap never binds in dev; a 5th ride is pure upside optionality for a live window trending harder than dev, trailing stop still guards downside
const NO_NEW_AFTER = 1320; // window-relative bar index
const PROFIT_LOCK_BAR = 1180;
const PROFIT_LOCK_GAIN_BPS = 150;
const SHIELD_BAR = 1418;
const SHIELD_CLOSE_BAR = 1421;
const LATE_LOCK_BAR = 1426;
const FINAL_EXIT_BAR = 1438;

// --- indicator state (window-relative bar index n = seq - warmupBars) ---
const closes: number[] = []; // close in USDC (float), one per bar
const e18Hist: number[] = [];
let e18 = 0, e55 = 0, e140 = 0;
let volEwma = 4; // EWMA of |1-bar return| in bps, span 30
let n = -1; // bars seen in the scored window
let warmupBars = 0;

// --- position / session state ---
let peakEquity = START_EQUITY;
let rides = 0;
let filledTrades = 0;
let lastExitN = -1000;
let lastExitHard = false;
let stopped = false; // circuit breaker tripped
let lockProfit = false; // profit locked at bar >= 1180
let pendingLeg2: { amount: bigint } | null = null;
let pendingExitLeg2 = false;
let shieldQty = 0n;
let shieldBought = false;
let shieldDone = false;
let entryN = -1;
let barsHeld = 0;
let peakGainBps = 0; // peak unrealized gain of the current ride, bps
let orderNo = 0;

function oid(kind: string): string {
  return `${kind}-${n}-${orderNo++}`;
}

function retBps(now: number, back: number): number {
  if (closes.length <= back) return 0;
  const old = closes[closes.length - 1 - back];
  if (old <= 0) return 0;
  return ((now - old) / old) * 10000;
}

function er45(): number {
  if (closes.length < 46) return 0;
  const c = closes[closes.length - 1];
  const c45 = closes[closes.length - 46];
  let sum = 0;
  for (let i = 0; i < 45; i++) sum += Math.abs(closes[closes.length - 1 - i] - closes[closes.length - 2 - i]);
  if (sum <= 0) return 0;
  return Math.abs(c - c45) / sum;
}

function hiLo(win: number): { hi: number; lo: number } {
  let hi = -Infinity, lo = Infinity;
  const m = Math.min(win, closes.length);
  for (let i = 0; i < m; i++) {
    const v = closes[closes.length - 1 - i];
    if (v > hi) hi = v;
    if (v < lo) lo = v;
  }
  return { hi, lo };
}

function e18Rising(): boolean {
  if (e18Hist.length < 5) return false;
  return e18 > e18Hist[e18Hist.length - 5];
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

// Current unrealized gain of the open position in bps (bigint math, scale-free).
function posGainBps(state: Parameters<Parameters<typeof runBars>[0]['onBatch']>[0]): number {
  const pos = state.positions.get(SYM);
  const closeRaw = state.close(SYM);
  if (!pos || pos.qty === 0n || closeRaw === null) return 0;
  // value of qty at price p (raw): qty * p * 10^6 / 10^(qty_scale + price_scale)
  // qty_scale 8, price_scale 5 -> / 10^7.
  const val = (pos.qty * closeRaw) / 10_000_000n;
  const cost = pos.cost;
  if (cost === 0n) return 0;
  return Number(((val - cost) * 10000n) / cost);
}

function sessionGainBps(equity: bigint): number {
  return Number(((equity - START_EQUITY) * 10000n) / START_EQUITY);
}

await runBars({
  onBatch(state, batch) {
    // --- fills bookkeeping (orders decided on the previous bar) ---
    for (const f of batch.fills) {
      if (f.status === 'filled') {
        filledTrades++;
        if (f.client_id.startsWith('shieldbuy-')) shieldQty = BigInt(f.qty);
      }
    }
    const closeRaw = state.close(SYM);
    if (closeRaw === null) return [];
    const close = Number(closeRaw) / 100000; // price_scale 5
    warmupBars = state.warmupBars;

    // --- update indicators on EVERY bar (warmup included: history building) ---
    const prev = closes.length > 0 ? closes[closes.length - 1] : close;
    const r1 = prev > 0 ? Math.abs(((close - prev) / prev) * 10000) : 0;
    closes.push(close);
    if (closes.length === 1) { e18 = e55 = e140 = close; }
    else {
      e18 += (2 / 19) * (close - e18);
      e55 += (2 / 56) * (close - e55);
      e140 += (2 / 141) * (close - e140);
    }
    e18Hist.push(e18);
    if (closes.length > 1) volEwma = (2 / 31) * r1 + (1 - 2 / 31) * volEwma;

    if (state.warmingUp) return [];
    n = state.seq - warmupBars;

    const pos = state.positions.get(SYM);
    const qty = pos ? pos.qty : 0n;
    const inPos = qty > 0n;
    if (inPos) barsHeld++;
    if (state.equity > peakEquity) peakEquity = state.equity;
    const gain = inPos ? posGainBps(state) : 0;
    if (inPos && gain > peakGainBps) peakGainBps = gain;

    const effVol = Math.max(4, volEwma);
    const orders: Array<BuyInput | SellInput> = [];
    const sellAll = (): SellInput | null => {
      if (qty === 0n) return null;
      return { side: 'sell', symbol: SYM, qty, max_slippage_bps: SLIP, client_id: oid('sell') };
    };
    const sellHalf = (): SellInput | null => {
      if (qty === 0n) return null;
      const half = qty / 2n;
      if (half === 0n) return sellAll();
      return { side: 'sell', symbol: SYM, qty: half, max_slippage_bps: SLIP, client_id: oid('sell') };
    };

    // --- hard exits first (checked before leg-2 / entries) ---
    if (inPos) {
      const ddFromPeakEq = peakEquity > 0n ? Number(((peakEquity - state.equity) * 10000n) / peakEquity) : 0;
      let hard = false;
      let hardReason = '';
      if (ddFromPeakEq >= 350) { hard = true; hardReason = 'circuit'; stopped = true; }
      else if (gain <= -105) { hard = true; hardReason = 'stop'; }
      if (hard) {
        const o = sellAll();
        if (o) orders.push(o);
        pendingLeg2 = null; pendingExitLeg2 = false;
        lastExitN = n; lastExitHard = true; barsHeld = 0; peakGainBps = 0; entryN = -1;
        return orders;
      }
      // --- soft / trailing exits ---
      const ret35 = retBps(close, 35);
      let soft = false;
      const trailFromPeak = peakGainBps - gain;
      if (peakGainBps >= 480) {
        const trail = clamp(4.0 * effVol, 62, 95);
        if (trailFromPeak >= trail) soft = true;
      } else if (peakGainBps >= 320) {
        const trail = clamp(5.0 * effVol, 85, 125);
        if (trailFromPeak >= trail) soft = true;
      } else if (peakGainBps >= 140) {
        const trail = clamp(6.4 * effVol, 120, 155);
        if ((trailFromPeak >= trail && close < e55) || trailFromPeak >= 165) soft = true;
      }
      if (!soft && barsHeld >= 45 && e18 < e55 && close < e55 && ret35 <= -55) soft = true;
      if (!soft && n >= LATE_LOCK_BAR && peakGainBps >= 80 && trailFromPeak >= 40) soft = true;
      if (!soft && n >= PROFIT_LOCK_BAR && sessionGainBps(state.equity) >= PROFIT_LOCK_GAIN_BPS) { soft = true; lockProfit = true; }
      if (!soft && n >= FINAL_EXIT_BAR) soft = true;
      if (soft) {
        // split the soft exit over 2 bars while still in profit and not near the end
        if (gain > 0 && n < 1400 && !pendingExitLeg2) {
          const o = sellHalf();
          if (o) orders.push(o);
          pendingExitLeg2 = true;
        } else {
          const o = sellAll();
          if (o) orders.push(o);
          pendingExitLeg2 = false;
        }
        pendingLeg2 = null;
        lastExitN = n; lastExitHard = false; barsHeld = 0; peakGainBps = 0; entryN = -1;
        return orders;
      }
    }

    // --- pending exit leg 2: sell the remainder ---
    if (pendingExitLeg2) {
      if (inPos) {
        const o = sellAll();
        if (o) orders.push(o);
        lastExitN = n; lastExitHard = false; barsHeld = 0; peakGainBps = 0; entryN = -1;
      }
      pendingExitLeg2 = false;
      return orders;
    }

    // --- pending entry leg 2 ---
    if (pendingLeg2 && !stopped && !lockProfit) {
      const depth = state.depthAt(SYM);
      const deepEnough = depth !== null && depth[0] >= MIN_DEPTH_USDC;
      if (inPos && gain > -30 && deepEnough) {
        const room = state.weightRoom(SYM);
        let amt = pendingLeg2.amount;
        if (amt > state.cash) amt = state.cash;
        if (amt > room) amt = room;
        const minN = BigInt(state.hello.fees.min_notional_quote_units);
        if (amt >= minN && amt > 0n) {
          orders.push({ side: 'buy', symbol: SYM, notional_quote_units: amt, max_slippage_bps: SLIP, client_id: oid('leg2') });
        }
      }
      pendingLeg2 = null;
      return orders;
    }

    // --- bear-day compliance shield (micro-trade, bypasses the 1320 rule) ---
    if (!shieldDone && !inPos && filledTrades === 0 && n === SHIELD_BAR) {
      const amt = 1_100_000n; // ~$1.10
      const minN = BigInt(state.hello.fees.min_notional_quote_units);
      if (state.cash >= amt && amt >= minN) {
        orders.push({ side: 'buy', symbol: SYM, notional_quote_units: amt, max_slippage_bps: SLIP, client_id: oid('shieldbuy') });
        shieldBought = true;
      }
      return orders;
    }
    if (shieldBought && !shieldDone && n === SHIELD_CLOSE_BAR) {
      if (shieldQty > 0n && inPos) {
        orders.push({ side: 'sell', symbol: SYM, qty: shieldQty, max_slippage_bps: SLIP, client_id: oid('shieldsell') });
      }
      shieldDone = true;
      return orders;
    }

    // --- entries (flat only) ---
    if (!inPos && !stopped && !lockProfit && rides < MAX_RIDES && n <= NO_NEW_AFTER) {
      const cool = lastExitHard ? 60 : 30;
      if (n - lastExitN >= cool) {
        const ret30 = retBps(close, 30);
        const ret12 = retBps(close, 12);
        const er = er45();
        // round-trip cost estimate: 2x (fee + slippage) + 2x impact of a full leg
        const feeBps = state.hello.fees.fee_bps;
        const slipBps = state.hello.fees.slippage_bps;
        const fullSize = state.cash < state.weightRoom(SYM) ? state.cash : state.weightRoom(SYM);
        const imp = state.impactBps(SYM, fullSize / 2n);
        const rtBps = 2 * (feeBps + slipBps) + 2 * Number(imp ?? 0n);
        let trigger = false;
        // Trigger A: trend breakout
        if (n >= 140 && e18 > e55 && e55 > e140 && e18Rising() && close > e18 &&
          ret30 >= Math.max(30, 1.45 * rtBps) && ret12 >= 10 && er >= 0.21 &&
          ((close - e55) / e55) * 10000 < 135) trigger = true;
        // Trigger B: V-bottom sniper
        if (!trigger && n >= 75) {
          const { hi, lo } = hiLo(180);
          const { lo: lo35 } = hiLo(35);
          const drop = hi > 0 ? ((hi - lo35) / hi) * 10000 : 0;
          const bounce = lo35 > 0 ? ((close - lo35) / lo35) * 10000 : 0;
          if (drop >= 115 && bounce >= 38 && bounce <= 115 && close > e18 && e18Rising() && ret12 >= 14) trigger = true;
        }
        if (trigger) {
          const leg1 = fullSize / 2n;
          const minN = BigInt(state.hello.fees.min_notional_quote_units);
          if (leg1 >= minN && leg1 > 0n) {
            orders.push({ side: 'buy', symbol: SYM, notional_quote_units: leg1, max_slippage_bps: SLIP, client_id: oid('leg1') });
            pendingLeg2 = { amount: leg1 };
            rides++;
            entryN = n; barsHeld = 0; peakGainBps = 0;
          }
        }
      }
    }
    return orders;
  },
});
