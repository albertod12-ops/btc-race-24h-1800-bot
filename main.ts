// Dip-rider BTC bot — vol-scaled dip buys in a confirmed uptrend, TWAP execution.
// Own implementation of the agent-fun/bars-replay/v1 wire protocol (NDJSON on
// stdin/stdout): hello once, one batch per minute, one reply per batch, done.
// Strategy (swept on the frozen dev window + 9 stress windows, local mirror sim):
//   - regime: close > EMA75 with rising slope over 30 bars; no entries otherwise
//   - entry: pullback from the 30-bar high >= clip(1.2 * sigma60 * sqrt(30), 0.30%, 1.40%)
//     with a 1-bar green confirmation; first tranche 50% of cash, rest only once the
//     position is +0.8% (confirmation tranche), so a false dawn costs a third
//   - execution: TWAP — first slice total/K by pool depth (3 bps impact target), rest
//     on the next bar; tight max_slippage (expected impact + 2 + 5 bps) on patient
//     orders, loose (500 bps) on exits, so adverse gaps are rejected, not chased
//   - exits: partial take-profit 67% at clip(3.5 * sigma60 * sqrt(240), 1.2%, 5.0%);
//     vol-scaled trailing stop that tightens once the peak gain passes +3%,
//     to clip(1.5 * sigma60 * sqrt(240), 1.0%, 2.2%) (v3: stays loose in
//     high-vol bull runs instead of a fixed 1.0%); disaster stop -1.5% below
//     entry; regime exit only on a strong downtrend
//   - v3: flat entries only while close is above EMA180 (macro chop filter);
//     a disaster stop or regime exit cancels a pending buy TWAP and sells
//     the whole position instead of sending the next slice (preempt_stop)
//   - at most 2 entries per window; a re-entry needs a 1.5x deeper dip
//   - end-of-window unwind in the last 4 scored bars; guardrail fallback buys $2
//     from bar 1430 (retrying to 1437) and sells it the next bar if nothing
//     ever filled (min 1 trade); the time index is the harness batch seq, so
//     up to 28 missing minutes cannot stall the guardrail or the unwind
// Deterministic: no clock, no randomness, no environment, no files, stdlib only.
// All indicator math is float; all money is bigint (USDC raw, 1e6 per USDC;
// prices are ints at price_scale 5, quantities raw at qty_scale 8).

import { createInterface } from 'node:readline';

const SYMBOL = 'CBBTC';
const PRICE_SCALE = 100000; // 1e5
const QTY_SCALE_DIV = 10000000; // qty_raw * price_int / 1e7 = USDC raw value
const MIN_SLICE = 1500000n; // $1.50 in USDC raw, buffer above the $1 min notional
const GUARD_BUY = 2000000n; // $2 guardrail fallback buy

// ---- tuned parameters (local sweep; see workspace notes) ----
const EMA_SLOW = 75;
const SLOPE_WIN = 30;
const W_HIGH = 30;
const K_DIP = 1.2;
const DIP_FLOOR = 0.003;
const DIP_CAP = 0.014;
const K_TP = 3.5;
const TP_FRAC_NUM = 67n;
const TP_FLOOR = 0.012;
const TP_CAP = 0.05;
const K_TRAIL_WIDE = 2.5;
const K_TRAIL_TIGHT = 1.5; // v3: vol-scaled tight trail, clip(1.5*sig*sqrt(240), 1.0%, 2.2%)
const TRAIL_ARM = 0.03;
const EMA_MACRO = 180; // v3: flat entries only while close is above EMA180
const KMAX_TWAP = 4;
const TARGET_IMPACT_BPS = 3;
const SLIP_PAD_BPS = 5;
const TRANCHE0_NUM = 50n;
const TRANCHE_GAIN = 0.008;
const STOP_PCT = 0.015;
const STOP_COOLDOWN = 120;
const COOLDOWN = 20;
const MAX_ENTRIES = 2;
const REENTRY_MULT = 1.5;
const REENTRY_CAP = 0.02;

type Side = 'buy' | 'sell';
interface OrderOut { side: Side; client_id: string; symbol: string; notional_quote_units?: string; qty?: string; max_slippage_bps: number }

function clip(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

const closes: number[] = []; // USD closes, scored bars only (warmup bars seed it too)
let ema = 0;
let emaMacro = 0; // v3: EMA180, seeded in main() next to ema (warmup bars included)
const emaHist: number[] = [];
let entryAvg: number | null = null; // USD, volume-weighted fill price
let entryQty = 0n;
let peak: number | null = null;
let tpDone = false;
let tranche2Done = false;
let pending: { kind: Side; remaining: bigint; id: string } | null = null;
let coolUntil = -1;
let entries = 0;
let fills = 0;
let guardActive = false;
let guardSold = false;
let unwound = false;
let warmupBars = 0;
let nextClient = 1;
// client_ids whose fill confirms a state change (never set on send: a rejected
// order must not burn an entry, a tranche, or a take-profit)
let entryOrderId: string | null = null;
let tranche2OrderId: string | null = null;
let tpOrderId: string | null = null;

function clientId(): string {
  return `o${nextClient++}`;
}

function sigma60(): number {
  if (closes.length < 10) return 0.0007;
  const seg = closes.slice(-61);
  if (seg.length < 6) return 0.0007;
  const rets: number[] = [];
  for (let j = 0; j + 1 < seg.length; j++) {
    if (seg[j] > 0 && seg[j + 1] > 0) rets.push(Math.log(seg[j + 1] / seg[j]));
  }
  if (rets.length < 5) return 0.0007;
  const m = rets.reduce((a, b) => a + b, 0) / rets.length;
  let v = 0;
  for (const r of rets) v += (r - m) * (r - m);
  return Math.max(Math.sqrt(v / rets.length), 0.0003);
}

function twapK(notionalUsd: number, depthUsd: number): number {
  if (depthUsd <= 0) return 1;
  const k = Math.ceil(notionalUsd / (depthUsd * TARGET_IMPACT_BPS / 10000));
  return Math.max(1, Math.min(KMAX_TWAP, k));
}

function slipFor(sliceNotionalRaw: bigint, depthUsd: number): number {
  const sliceUsd = Number(sliceNotionalRaw) / 1e6;
  const imp = depthUsd > 0 ? Math.trunc((sliceUsd / depthUsd) * 10000) : 0;
  // max_slippage_bps must stay in [0, 10000]: a thin pool must never turn an
  // order into a protocol violation (OrderError -> failed run, unranked)
  return Math.min(10000, Math.max(0, imp + 2 + SLIP_PAD_BPS));
}

function decide(bar: { o: bigint; c: bigint; cDepth: bigint } | null, cash: bigint, qty: bigint, seq: number): OrderOut[] {
  // time index is the harness batch seq, NOT the count of bars seen: up to 28
  // minutes of a window may have no bar, and the guardrail/unwind must still
  // fire on wall-clock minutes 1430/1435 of the window
  const i = seq - warmupBars;
  const orders: OrderOut[] = [];
  if (bar === null) return orders;
  const c = Number(bar.c) / PRICE_SCALE;
  const depthUsd = Number(bar.cDepth) / 1e6;

  // regime first (v3): slope / uptrend / gain are needed by preempt_stop,
  // which must run before any pending TWAP slice is sent
  let slope = 0;
  if (emaHist.length > SLOPE_WIN) slope = (emaHist[emaHist.length - 1] - emaHist[emaHist.length - 1 - SLOPE_WIN]) / emaHist[emaHist.length - 1 - SLOPE_WIN];
  const uptrend = c > ema && slope > 0;
  const gain = qty > 0n && entryAvg !== null ? c / entryAvg - 1 : 0;

  // v3 preempt_stop: a disaster stop or regime exit cancels a pending buy
  // TWAP and sells the whole position instead of sending the next slice
  if (pending !== null && pending.kind === 'buy' && qty > 0n && entryAvg !== null) {
    const stopHit = gain <= -STOP_PCT;
    const regimeHit = !uptrend && c < ema * 0.995 && slope < -0.005;
    if (stopHit || regimeHit) {
      pending = null;
      entryOrderId = null;
      tranche2OrderId = null;
      coolUntil = i + (stopHit ? STOP_COOLDOWN : COOLDOWN);
      orders.push({ side: 'sell', client_id: clientId(), symbol: SYMBOL, qty: qty.toString(), max_slippage_bps: 500 });
      return orders;
    }
  }

  // pending TWAP slice first (committed): one slice per bar, rest next bar
  if (pending !== null) {
    if (pending.kind === 'buy' && cash > 0n) {
      const sliceN = pending.remaining < cash ? pending.remaining : cash;
      if (sliceN >= MIN_SLICE) {
        const id = clientId();
        orders.push({ side: 'buy', client_id: id, symbol: SYMBOL, notional_quote_units: sliceN.toString(), max_slippage_bps: slipFor(sliceN, depthUsd) });
        pending = pending.remaining - sliceN > 0n ? { kind: 'buy', remaining: pending.remaining - sliceN, id } : null;
        return orders;
      }
      pending = null;
    } else if (pending.kind === 'sell' && qty > 0n) {
      const sliceQ = pending.remaining < qty ? pending.remaining : qty;
      if (sliceQ > 0n) {
        const gvRaw = (sliceQ * bar.c) / BigInt(QTY_SCALE_DIV);
        const id = clientId();
        orders.push({ side: 'sell', client_id: id, symbol: SYMBOL, qty: sliceQ.toString(), max_slippage_bps: slipFor(gvRaw, depthUsd) });
        pending = pending.remaining - sliceQ > 0n ? { kind: 'sell', remaining: pending.remaining - sliceQ, id } : null;
        return orders;
      }
      pending = null;
    } else {
      pending = null;
    }
  }

  // end-of-window unwind: first slice now, rest via pending
  if (i >= 1435 && qty > 0n && !unwound) {
    unwound = true;
    const sliceQ = qty / 4n;
    if (sliceQ > 0n) {
      const gvRaw = (sliceQ * bar.c) / BigInt(QTY_SCALE_DIV);
      const id = clientId();
      orders.push({ side: 'sell', client_id: id, symbol: SYMBOL, qty: sliceQ.toString(), max_slippage_bps: slipFor(gvRaw, depthUsd) });
      pending = qty - sliceQ > 0n ? { kind: 'sell', remaining: qty - sliceQ, id } : null;
    }
    return orders;
  }

  // guardrail fallback: never finish with zero trades. Retry every bar up to
  // 1437 (a fill can still be sold the next bar); never lock after one reject.
  if (i >= 1430 && i <= 1437 && fills === 0 && qty === 0n) {
    guardActive = true;
    orders.push({ side: 'buy', client_id: clientId(), symbol: SYMBOL, notional_quote_units: GUARD_BUY.toString(), max_slippage_bps: 500 });
    return orders;
  }
  if (guardActive && guardSold === false && qty > 0n && i >= 1431 && i <= 1438) {
    guardSold = true;
    orders.push({ side: 'sell', client_id: clientId(), symbol: SYMBOL, qty: qty.toString(), max_slippage_bps: 500 });
    return orders;
  }

  const n = closes.length;
  if (n < EMA_SLOW + 5 || i >= 1435) return orders;

  // regime: price above EMA75 and EMA75 rising over 30 bars (slope/uptrend
  // already computed at the top of decide() for preempt_stop)
  const sig = sigma60();

  if (qty > 0n && entryAvg !== null) {
    // confirmation tranche: add the rest once the first tranche proves itself
    if (tranche2Done === false && tranche2OrderId === null && gain >= TRANCHE_GAIN && cash >= MIN_SLICE && uptrend) {
      const notional = cash;
      const k = twapK(Number(notional) / 1e6, depthUsd);
      const sliceN = notional / BigInt(k);
      if (sliceN >= MIN_SLICE) {
        const id = clientId();
        tranche2OrderId = id;
        orders.push({ side: 'buy', client_id: id, symbol: SYMBOL, notional_quote_units: sliceN.toString(), max_slippage_bps: slipFor(sliceN, depthUsd) });
        pending = notional - sliceN > 0n ? { kind: 'buy', remaining: notional - sliceN, id } : null;
        return orders;
      }
    }
    // partial take-profit
    const tpPct = clip(K_TP * sig * Math.sqrt(240), TP_FLOOR, TP_CAP);
    if (tpDone === false && tpOrderId === null && gain >= tpPct) {
      const sellQ = (qty * TP_FRAC_NUM) / 100n;
      if (sellQ > 0n) {
        const first = sellQ > 1n ? sellQ / 2n : sellQ;
        const gvRaw = (first * bar.c) / BigInt(QTY_SCALE_DIV);
        const id = clientId();
        tpOrderId = id;
        orders.push({ side: 'sell', client_id: id, symbol: SYMBOL, qty: first.toString(), max_slippage_bps: slipFor(gvRaw, depthUsd) });
        pending = sellQ - first > 0n ? { kind: 'sell', remaining: sellQ - first, id } : null;
        return orders;
      }
    }
    // trailing stop (tightens once the peak gain passes +3%; v3: vol-scaled)
    let trailPct = clip(K_TRAIL_WIDE * sig * Math.sqrt(240), 0.008, 0.03);
    const peakGain = peak !== null ? peak / entryAvg - 1 : 0;
    if (peakGain >= TRAIL_ARM) trailPct = clip(K_TRAIL_TIGHT * sig * Math.sqrt(240), 0.010, 0.022);
    if (peak !== null && c <= peak * (1 - trailPct)) {
      coolUntil = i + COOLDOWN;
      orders.push({ side: 'sell', client_id: clientId(), symbol: SYMBOL, qty: qty.toString(), max_slippage_bps: 500 });
      return orders;
    }
    // disaster stop
    if (gain <= -STOP_PCT) {
      coolUntil = i + STOP_COOLDOWN;
      orders.push({ side: 'sell', client_id: clientId(), symbol: SYMBOL, qty: qty.toString(), max_slippage_bps: 500 });
      return orders;
    }
    // regime exit: only on a strong confirmed downtrend
    if (uptrend === false && c < ema * (1 - 0.005) && slope < -0.005) {
      coolUntil = i + COOLDOWN;
      orders.push({ side: 'sell', client_id: clientId(), symbol: SYMBOL, qty: qty.toString(), max_slippage_bps: 500 });
      return orders;
    }
  }

  // entries: flat, in an uptrend, above the macro EMA180 (v3), on a
  // vol-scaled dip with a green confirmation
  if (qty === 0n && i < 1430 && i >= coolUntil && pending === null) {
    if (uptrend && c > emaMacro) {
      let hi = 0;
      for (let j = Math.max(0, n - W_HIGH); j < n; j++) if (closes[j] > hi) hi = closes[j];
      const dip = (hi - c) / hi;
      let dipThr = clip(K_DIP * sig * Math.sqrt(W_HIGH), DIP_FLOOR, DIP_CAP);
      if (entries >= 1) dipThr = Math.min(dipThr * REENTRY_MULT, REENTRY_CAP);
      const conf = n >= 2 ? c > closes[n - 2] : true;
      if (dip >= dipThr && conf && entries < MAX_ENTRIES && entryOrderId === null) {
        const notional = (cash * TRANCHE0_NUM) / 100n;
        const k = twapK(Number(notional) / 1e6, depthUsd);
        const sliceN = notional / BigInt(k);
        if (sliceN >= MIN_SLICE) {
          const id = clientId();
          entryOrderId = id;
          orders.push({ side: 'buy', client_id: id, symbol: SYMBOL, notional_quote_units: sliceN.toString(), max_slippage_bps: slipFor(sliceN, depthUsd) });
          pending = notional - sliceN > 0n ? { kind: 'buy', remaining: notional - sliceN, id } : null;
          return orders;
        }
      }
    }
  }
  return orders;
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const enc = new TextEncoder();
  for await (const line of lines) {
    if (line.trim() === '') continue;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line);
    } catch {
      process.stderr.write('bad json line\n');
      process.exit(1);
    }
    const type = msg.type as string;
    if (type === 'hello') {
      const h = msg as unknown as { warmup_bars?: number; protocol?: string };
      if (h.protocol !== 'agent-fun/bars-replay/v1') {
        process.stderr.write('unknown protocol\n');
        process.exit(1);
      }
      warmupBars = h.warmup_bars ?? 0;
      continue;
    }
    if (type === 'done') {
      return;
    }
    if (type !== 'batch') {
      process.stderr.write(`unknown message ${type}\n`);
      process.exit(1);
    }
    const batch = msg as unknown as {
      seq: number;
      bars: Array<{ symbol: string; o: string; h: string; l: string; c: string; c_depth: string[] }>;
      fills: Array<{ client_id: string; side: string; status: string; reason: string | null; price: string; qty: string }>;
      account: { cash_quote_units: string; positions: Array<{ symbol: string; qty: string }> };
    };
    const cash = BigInt(batch.account.cash_quote_units);
    const pos = batch.account.positions.find((p) => p.symbol === SYMBOL);
    const qty = pos === undefined ? 0n : BigInt(pos.qty);
    // fold this batch's fills into entry tracking (every filled order counts
    // toward the guardrail's "has traded" check; only buys set the entry price).
    // State changes (entry count, tranche, TP) confirm ONLY on a fill: a
    // rejected order must not burn an entry or a take-profit. A rejected
    // pending slice drops the pending TWAP so the signal is re-evaluated.
    for (const f of batch.fills) {
      if (f.status === 'rejected') {
        if (pending !== null && f.client_id === pending.id) pending = null;
        if (f.client_id === entryOrderId) entryOrderId = null;
        if (f.client_id === tranche2OrderId) tranche2OrderId = null;
        if (f.client_id === tpOrderId) tpOrderId = null;
        continue;
      }
      if (f.status !== 'filled') continue;
      fills++;
      if (f.client_id === entryOrderId) {
        entries++;
        entryOrderId = null;
      }
      if (f.client_id === tranche2OrderId) {
        tranche2Done = true;
        tranche2OrderId = null;
      }
      if (f.client_id === tpOrderId) {
        tpDone = true;
        tpOrderId = null;
      }
      if (f.side !== 'buy') continue;
      const fp = Number(BigInt(f.price)) / PRICE_SCALE;
      const fq = BigInt(f.qty);
      if (entryAvg === null) entryAvg = fp;
      else entryAvg = (entryAvg * Number(entryQty) + fp * Number(fq)) / Number(entryQty + fq);
      entryQty += fq;
      if (peak === null || fp > peak) peak = fp;
    }
    if (qty === 0n) {
      entryAvg = null;
      entryQty = 0n;
      peak = null;
      tpDone = false;
      tranche2Done = false;
      tpOrderId = null;
      tranche2OrderId = null;
    } else if (peak === null) {
      peak = Number(BigInt(batch.bars.find((b) => b.symbol === SYMBOL)?.c ?? '0')) / PRICE_SCALE;
    }
    const barRow = batch.bars.find((b) => b.symbol === SYMBOL);
    const warmingUp = warmupBars > 0 && batch.seq < warmupBars;
    if (barRow === undefined) {
      // missing minute: no new close, no orders
      process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders: [] }) + '\n');
      continue;
    }
    const bar = { o: BigInt(barRow.o), c: BigInt(barRow.c), cDepth: BigInt(barRow.c_depth[0]) };
    const closeUsd = Number(bar.c) / PRICE_SCALE;
    closes.push(closeUsd);
    // EMA75 over all closes (warmup bars seed it)
    const k = 2 / (EMA_SLOW + 1);
    ema = closes.length === 1 ? closeUsd : ema + k * (closeUsd - ema);
    // v3: EMA180 seeded the same way, in the same place
    const kMacro = 2 / (EMA_MACRO + 1);
    emaMacro = closes.length === 1 ? closeUsd : emaMacro + kMacro * (closeUsd - emaMacro);
    if (closes.length > SLOPE_WIN) {
      emaHist.push(ema);
      if (emaHist.length > SLOPE_WIN + 1) emaHist.shift();
    }
    if (qty > 0n && peak !== null && closeUsd > peak) peak = closeUsd;
    let orders: OrderOut[] = [];
    if (warmingUp === false) orders = decide(bar, cash, qty, batch.seq);
    if (orders.length > 16) {
      process.stderr.write('too many orders\n');
      process.exit(1);
    }
    const text = JSON.stringify({ type: 'reply', seq: batch.seq, orders });
    if (enc.encode(text).byteLength > 65536) {
      process.stderr.write('reply too large\n');
      process.exit(1);
    }
    process.stdout.write(text + '\n');
  }
}

await main();
