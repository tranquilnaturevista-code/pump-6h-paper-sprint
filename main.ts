// Pump.fun 6H Paper Sprint — deterministic paper-trading bot.
// Protocol agent-fun/replay/v2: a hello line, then one batch per slot; this
// bot answers every batch with its orders (buy/sell) for that slot.
// Node 22, standard library only, vendored SDK shim in vendor/makefun-bot.ts.
//
// Design notes (from the earlier scored pump.fun replay entry, re-sized for a
// 6-hour final window instead of 24h):
//  * Instant creation-slot spikes almost never recover after a 30% retrace,
//    so entries wait for gradual risers: a few slots old, modestly above the
//    creation price, still near a fresh high, rising over the last 25 slots,
//    with buy flow dominating sell flow and several distinct buyers.
//  * Round-trip fees are ~2.5% plus tx fees, so exits are asymmetric: cut at
//    -18%, let winners run to +45% or a 10% trailing stop once +18% ahead.
//  * Net PnL is ranked in absolute lamports on 10 SOL of paper capital, and
//    max drawdown guardrail is 50%, so core stakes are 0.18 SOL (capped by
//    the harness at 1% of a coin's real reserve) rather than dust: five
//    concurrent core positions risk under 1 SOL even in a total wipeout.
//  * A minimum-size filler tier (0.015 SOL, above the 0.01 SOL round-trip
//    floor) trades a looser fresh-high screen only while fewer than 2
//    positions are committed and fewer than 35 coins have been bought, purely
//    to clear the >=20 distinct-coin round-trip guardrail inside 6 hours.
//  * One entry per coin ever; at most 5 open positions; at most 16 orders
//    per batch (both also enforced from hello caps).
// Determinism: no clock, no environment, no randomness, no network. Every
// decision is a pure function of the hello/batch stream, iterated in
// insertion order, so both graded executions emit identical orders.

import {
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

const CORE_STAKE = 180_000_000n; // 0.18 SOL
const FILLER_STAKE = 15_000_000n; // 0.015 SOL
const MIN_BUY = 12_000_000n; // never place a buy below the round-trip floor
const CORE_RESERVE_MIN = 3_000_000_000n; // >= 3 SOL real reserve for core
const FILLER_RESERVE_MIN = 1_500_000_000n; // >= 1.5 SOL for filler
const SLIPPAGE_BPS = 10_000; // wide open: a refused fill costs more than slippage here

const CORE_MIN_AGE = 8; // slots since CreateEvent
const CORE_MIN_TRADES = 8;
const CORE_MOM_LO = 1.03; // up 3%..35% from creation price
const CORE_MOM_HI = 1.35;
const CORE_NEAR_HIGH = 0.97; // within 3% of the so-far high
const CORE_HIGH_AGE = 60; // that high at most 60 slots old
const SLOPE_SLOTS = 25;
const SLOPE_MIN = 1.06; // +6% over the last 25 slots
const FLOW_SLOTS = 100;
const FLOW_BUY_MIN = 600_000_000n; // >= 0.6 SOL bought in the flow window
const FLOW_RATIO = 2n; // buys at least twice sells (lamports)
const CORE_MIN_BUYERS = 6;

const FILLER_MIN_AGE = 30; // core screen gets first claim on a coin (needs 25-slot slope)
const FILLER_MIN_TRADES = 5;
const FILLER_MOM_LO = 1.02;
const FILLER_MOM_HI = 1.5;
const FILLER_NEAR_HIGH = 0.95;
const FILLER_HIGH_AGE = 40;
const FILLER_MAX_COMMITTED = 2;
const FILLER_MAX_BOUGHT = 35; // stop filling once the guardrail is well covered

const TAKE_PROFIT = 1.45;
const STOP_LOSS = 0.82;
const TRAIL_ARM = 1.18;
const TRAIL_KEEP = 0.9; // exit 10% below the peak once armed
const GIVE_UP_SLOTS = 120;
const GIVE_UP_FRAC = 0.97;
const MAX_HOLD_SLOTS = 900; // ~6 minutes of slots; the window is 6 hours

interface Coin {
  createSlot: number | null;
  firstPrice: number;
  peak: number;
  peakSlot: number;
  trades: number;
  buyers: Set<string>;
  flow: Array<[number, bigint, bigint]>; // [slot, buyLamports, sellLamports]
  hist: Array<[number, number]>; // [slot, price], newest last, capped
}

interface Hold {
  tokens: bigint;
  entryPrice: number; // quote paid (net of curve fees) per token
  peakPrice: number;
  entrySlot: number;
}

const coins = new Map<string, Coin>();
const holds = new Map<string, Hold>();
const pendingBuy = new Map<string, string>(); // client_id -> mint
const pendingSell = new Map<string, string>();
const traded = new Set<string>(); // mints already bought (one entry per coin)
let boughtCount = 0;
let nextId = 1;

function track(mint: string, slot: number, price: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      createSlot: null,
      firstPrice: price,
      peak: price,
      peakSlot: slot,
      trades: 0,
      buyers: new Set(),
      flow: [],
      hist: [],
    };
    coins.set(mint, c);
  }
  return c;
}

function curvePrice(state: BotState, mint: string): number | null {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves === 0n) return null;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function foldFills(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.client_id.startsWith('_')) {
      if (f.side === 'sell') holds.delete(f.mint); // harness close
      continue;
    }
    if (f.status !== 'filled') {
      pendingBuy.delete(f.client_id);
      pendingSell.delete(f.client_id);
      continue;
    }
    if (f.side === 'buy') {
      pendingBuy.delete(f.client_id);
      const tokens = BigInt(f.token_amount);
      if (tokens === 0n) continue;
      const paid = BigInt(f.quote_lamports) - BigInt(f.fee_lamports);
      const prev = holds.get(f.mint);
      if (prev !== undefined) {
        const totalPaid = prev.entryPrice * Number(prev.tokens) + Number(paid);
        prev.tokens += tokens;
        prev.entryPrice = totalPaid / Number(prev.tokens);
      } else {
        const px = Number(paid) / Number(tokens);
        holds.set(f.mint, { tokens, entryPrice: px, peakPrice: px, entrySlot: f.slot });
      }
      if (!traded.has(f.mint)) {
        traded.add(f.mint);
        boughtCount += 1;
      }
    } else {
      pendingSell.delete(f.client_id);
      const h = holds.get(f.mint);
      if (h !== undefined) {
        h.tokens -= BigInt(f.token_amount);
        if (h.tokens <= 0n) holds.delete(f.mint);
      }
    }
  }
  // Reconcile with the authoritative account snapshot in this batch.
  for (const mint of [...holds.keys()]) {
    if (!state.positions.has(mint) && ![...pendingBuy.values()].includes(mint)) {
      holds.delete(mint);
    }
  }
  for (const [mint, p] of state.positions) {
    if (!holds.has(mint)) {
      const px = curvePrice(state, mint);
      if (px !== null) {
        holds.set(mint, {
          tokens: BigInt(p.token_amount),
          entryPrice: px,
          peakPrice: px,
          entrySlot: state.slot,
        });
      }
    }
  }
}

function foldEvents(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CompleteEvent') {
      coins.delete(e.mint);
      continue;
    }
    const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
    const c = track(e.mint, e.slot, price);
    if (e.event === 'CreateEvent') {
      c.createSlot = e.slot;
      c.firstPrice = price;
      c.peak = price;
      c.peakSlot = e.slot;
    } else {
      c.trades += 1;
      if (price > c.peak) {
        c.peak = price;
        c.peakSlot = e.slot;
      }
      const amount = BigInt(e.sol_amount);
      c.flow.push([e.slot, e.is_buy ? amount : 0n, e.is_buy ? 0n : amount]);
      if (e.is_buy && c.buyers.size < 64) c.buyers.add(e.user);
    }
    c.hist.push([e.slot, price]);
    if (c.hist.length > 120) c.hist.shift();
  }
}

function slopeOk(c: Coin, slot: number, px: number): boolean {
  const cut = slot - SLOPE_SLOTS;
  let base: number | null = null;
  for (const [hs, hp] of c.hist) {
    if (hs <= cut) base = hp;
    else break;
  }
  return base !== null && px >= base * SLOPE_MIN;
}

function flowOk(c: Coin, slot: number): boolean {
  const cut = slot - FLOW_SLOTS;
  while (c.flow.length > 0 && c.flow[0][0] < cut) c.flow.shift();
  let buys = 0n;
  let sells = 0n;
  for (const [, b, s] of c.flow) {
    buys += b;
    sells += s;
  }
  return buys >= FLOW_BUY_MIN && buys >= sells * FLOW_RATIO;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const txFee = state.txFeeLamports();
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const maxPositions = state.hello.caps.max_open_positions;
    const orders: OrderInput[] = [];
    let free = state.freeCashLamports();
    let addedBuys = 0;

    foldFills(state, batch);
    foldEvents(batch);

    // Prune stale candidates so per-batch scans stay cheap over 6 hours:
    // a coin created >3000 slots ago that we do not hold can no longer pass
    // the fresh-high screens. Deterministic (slot-driven, insertion order).
    if (slot % 250 === 0) {
      for (const [mint, c] of coins) {
        if (holds.has(mint)) continue;
        if (c.createSlot !== null && slot - c.createSlot > 3000) coins.delete(mint);
      }
    }

    const committed = (): number => state.committedPositionCount() + addedBuys;

    // Exits first, so a closing slot frees room for a fresh entry.
    for (const [mint, h] of [...holds.entries()]) {
      if (orders.length >= maxOrders) break;
      if ([...pendingSell.values()].includes(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || h.tokens === 0n) continue;
      const px = curvePrice(state, mint);
      if (px === null) continue;
      if (px > h.peakPrice) h.peakPrice = px;
      const ratio = px / h.entryPrice;
      const held = slot - h.entrySlot;
      const exit =
        ratio >= TAKE_PROFIT ||
        ratio <= STOP_LOSS ||
        (h.peakPrice >= h.entryPrice * TRAIL_ARM && px <= h.peakPrice * TRAIL_KEEP) ||
        held >= MAX_HOLD_SLOTS ||
        (held >= GIVE_UP_SLOTS && ratio <= GIVE_UP_FRAC);
      if (!exit || free < txFee) continue;
      const id = `s${nextId++}`;
      orders.push({
        side: 'sell',
        client_id: id,
        mint,
        token_amount: h.tokens,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      pendingSell.set(id, mint);
      free -= txFee;
    }

    const tryBuy = (mint: string, stake: bigint): boolean => {
      if (orders.length >= maxOrders) return false;
      const cap = state.maxBuyLamports(mint);
      const amount = cap < stake ? cap : stake;
      if (amount < MIN_BUY || free < amount + txFee) return false;
      const id = `b${nextId++}`;
      orders.push({
        side: 'buy',
        client_id: id,
        mint,
        quote_lamports: amount,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      pendingBuy.set(id, mint);
      free -= amount + txFee;
      addedBuys += 1;
      return true;
    };

    const eligible = (mint: string): Coin | null => {
      if (traded.has(mint) || holds.has(mint)) return null;
      if ([...pendingBuy.values()].includes(mint)) return null;
      const c = coins.get(mint);
      if (c === undefined || c.createSlot === null) return null;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) return null;
      return c;
    };

    // Core tier: strict gradual-riser screen, full stake.
    for (const [mint] of coins) {
      if (orders.length >= maxOrders || committed() >= maxPositions) break;
      const c = eligible(mint);
      if (c === null || c.createSlot === null) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.real_quote_reserves < CORE_RESERVE_MIN) continue;
      if (c.trades < CORE_MIN_TRADES || slot - c.createSlot < CORE_MIN_AGE) continue;
      const px = curvePrice(state, mint);
      if (px === null) continue;
      const mom = px / c.firstPrice;
      if (mom < CORE_MOM_LO || mom > CORE_MOM_HI) continue;
      if (px < c.peak * CORE_NEAR_HIGH || slot - c.peakSlot > CORE_HIGH_AGE) continue;
      if (!slopeOk(c, slot, px) || c.buyers.size < CORE_MIN_BUYERS) continue;
      if (!flowOk(c, slot)) continue;
      tryBuy(mint, CORE_STAKE);
    }

    // Filler tier: looser screen, minimum stake, guardrail coverage only.
    if (boughtCount + addedBuys < FILLER_MAX_BOUGHT) {
      for (const [mint] of coins) {
        if (orders.length >= maxOrders || committed() >= FILLER_MAX_COMMITTED) break;
        if (boughtCount + addedBuys >= FILLER_MAX_BOUGHT) break;
        const c = eligible(mint);
        if (c === null || c.createSlot === null) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.real_quote_reserves < FILLER_RESERVE_MIN) continue;
        if (c.trades < FILLER_MIN_TRADES || slot - c.createSlot < FILLER_MIN_AGE) continue;
        const px = curvePrice(state, mint);
        if (px === null) continue;
        const mom = px / c.firstPrice;
        if (mom < FILLER_MOM_LO || mom > FILLER_MOM_HI) continue;
        if (px < c.peak * FILLER_NEAR_HIGH || slot - c.peakSlot > FILLER_HIGH_AGE) continue;
        tryBuy(mint, FILLER_STAKE);
      }
    }

    return orders;
  },
});
