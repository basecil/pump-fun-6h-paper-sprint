// Crowded Dip-Rider: a selective pump.fun paper bot for a 6-hour final window.
//
// Two entry shapes, both demanding a crowd rather than a lone whale:
//  A) crowded runup — a mature curve already pushed up by many distinct
//     buyers with strong net inflow, still near its high;
//  B) dip rebound — a mature curve knocked well below its high by selling,
//     where distinct buyers have started stepping back in and price is
//     recovering off the recent low.
// Size is built by pyramiding into re-confirmed strength because each order
// is capped at 1% of real reserve. Exits are a hard stop, a trailing stop
// after a real peak, a flow-reversal exit in profit, and a max-hold clock;
// near-completion curves are ridden to the completion close instead.
// A loss brake stops new entries after a bad stretch, and a cheap probe
// program guarantees the 20-coin round-trip guardrail on a short window.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const P = {
  // shared entry frame
  minReal: 18, maxReal: 86,
  // A: crowded runup
  runTrades: 10, runNet: 0.9, runBuyers: 6, runBuyShare: 0.62,
  runMinUp: 0.28, runMaxUp: 0.95, runNearHigh: 0.9,
  // B: dip rebound
  dipTrades: 8, dipNet: 0.35, dipBuyers: 4, dipBuyShare: 0.6,
  dipFromHigh: 0.18, dipRecover: 0.08,
  maxSellShare: 0.45,
  // sizing
  firstBuy: 0.5, addBuy: 0.5, maxPerCoin: 1.6, maxAdds: 3, addMinUp: 0.03,
  // exits
  stopLoss: 0.12, trailArm: 0.1, trail: 0.1, maxHold: 2400,
  dumpNetFlow: -0.6, rideReal: 78,
  // risk / guardrail
  lossBrake: -1.4, probeSol: 0.012, probeCoins: 26, probeEvery: 900,
  buySlip: 1800, sellSlip: 2500,
};

interface Tape { slot: number; buy: boolean; sol: number; user: string; price: number }
interface Coin {
  creator: string; tape: Tape[]; high: number;
  enteredSlot: number; peakValue: number; adds: number;
  lastBuySlot: number; lastBuyPrice: number; cooldownUntil: number;
  probe: boolean; probeSellAt: number;
}
const coins = new Map<Pubkey, Coin>();
const tradedCoins = new Set<Pubkey>();
let firstSlot = -1;
let lastProbeSlot = -1e9;

function coin(mint: Pubkey): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { creator: '', tape: [], high: 0, enteredSlot: -1, peakValue: 0,
      adds: 0, lastBuySlot: -1e9, lastBuyPrice: 0, cooldownUntil: 0,
      probe: false, probeSellAt: -1 };
    coins.set(mint, c);
  }
  return c;
}
function priceOf(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}
function realSol(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / SOL : 0;
}
// Rough liquidation value of the whole holding, curve fees included.
function liqValue(state: BotState, mint: Pubkey): number {
  const pos = state.positions.get(mint);
  const c = state.curves.get(mint);
  if (!pos || !c) return 0;
  const tokens = Number(pos.token_amount);
  const vq = Number(c.virtual_quote_reserves);
  const vt = Number(c.virtual_token_reserves);
  if (tokens <= 0 || vt <= 0) return 0;
  return (vq * tokens) / (vt + tokens) / SOL * 0.9875;
}

interface Flow { net: number; buyers: number; buyShare: number; sellShare: number; up: number; low: number }
function flow(c: Coin, n: number, price: number): Flow | null {
  const tape = c.tape.slice(-n);
  if (tape.length < n) return null;
  let net = 0, buySol = 0, sellSol = 0, buys = 0, low = Infinity;
  const buyers = new Set<string>();
  for (const t of tape) {
    if (t.price < low) low = t.price;
    if (t.buy) { net += t.sol; buySol += t.sol; buys++; if (t.user !== c.creator) buyers.add(t.user); }
    else { net -= t.sol; sellSol += t.sol; }
  }
  const ref = tape[0].price;
  return {
    net, buyers: buyers.size,
    buyShare: buys / tape.length,
    sellShare: buySol + sellSol > 0 ? sellSol / (buySol + sellSol) : 1,
    up: ref > 0 ? price / ref - 1 : 0,
    low,
  };
}

interface Signal { ok: boolean; score: number }
function signal(state: BotState, mint: Pubkey): Signal {
  const c = coin(mint);
  const real = realSol(state, mint);
  const price = priceOf(state, mint);
  if (real < P.minReal || real > P.maxReal || price <= 0 || c.high <= 0) {
    return { ok: false, score: 0 };
  }
  // A: crowded runup near the high.
  const run = flow(c, P.runTrades, price);
  if (run && run.net >= P.runNet && run.buyers >= P.runBuyers
      && run.buyShare >= P.runBuyShare && run.sellShare <= P.maxSellShare
      && run.up >= P.runMinUp && run.up <= P.runMaxUp
      && price >= c.high * P.runNearHigh) {
    return { ok: true, score: run.net + run.buyers * 0.1 };
  }
  // B: dip rebound — well off the high, buyers returning, price off the low.
  const dip = flow(c, P.dipTrades, price);
  if (dip && price <= c.high * (1 - P.dipFromHigh)
      && dip.net >= P.dipNet && dip.buyers >= P.dipBuyers
      && dip.buyShare >= P.dipBuyShare && dip.sellShare <= P.maxSellShare
      && dip.low > 0 && price >= dip.low * (1 + P.dipRecover)) {
    return { ok: true, score: dip.net + dip.buyers * 0.1 };
  }
  return { ok: false, score: 0 };
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot < 0) firstSlot = batch.slot;
  const orders: OrderInput[] = [];
  const touched = new Set<Pubkey>();

  for (const e of batch.events) {
    const c = coin(e.mint);
    if (e.event === 'CreateEvent') c.creator = e.creator;
    if (e.event === 'TradeEvent') {
      const price = Number(e.virtual_quote_reserves) / Math.max(1, Number(e.virtual_token_reserves));
      c.tape.push({ slot: e.slot, buy: e.is_buy, sol: Number(e.sol_amount) / SOL, user: e.user, price });
      if (c.tape.length > 90) c.tape.splice(0, c.tape.length - 90);
      if (price > c.high) c.high = price;
      touched.add(e.mint);
    }
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    const c = coin(f.mint);
    if (f.side === 'buy') {
      tradedCoins.add(f.mint);
      if (c.enteredSlot < 0) c.enteredSlot = batch.slot;
    } else {
      c.enteredSlot = -1; c.adds = 0; c.peakValue = 0; c.probe = false;
      c.cooldownUntil = batch.slot + 600;
    }
  }

  const equity = Number(state.cash) / SOL
    + [...state.positions.keys()].reduce((s, m) => s + liqValue(state, m), 0);
  const pendingBuys = new Set([...state.pending.values()].filter(p => p.order.side === 'buy').map(p => p.order.mint));
  const pendingSells = new Set([...state.pending.values()].filter(p => p.order.side === 'sell').map(p => p.order.mint));
  let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();

  // ---- exits first
  for (const mint of [...state.positions.keys()]) {
    if (pendingSells.has(mint)) continue;
    const c = coin(mint);
    const pos = state.positions.get(mint)!;
    const cost = Number(pos.cost_lamports) / SOL;
    const value = liqValue(state, mint);
    if (value > c.peakValue) c.peakValue = value;
    const held = c.enteredSlot >= 0 ? batch.slot - c.enteredSlot : 0;
    const real = realSol(state, mint);
    let sell = false;
    if (c.probe) sell = batch.slot >= c.probeSellAt;
    else if (cost > 0 && value <= cost * (1 - P.stopLoss)) sell = true;
    else if (c.peakValue >= cost * (1 + P.trailArm) && value <= c.peakValue * (1 - P.trail)) sell = true;
    else if (held >= P.maxHold && real < P.rideReal) sell = true;
    else if (cost > 0 && value >= cost * 1.05 && real < P.rideReal) {
      const tape = c.tape.slice(-10);
      const net = tape.reduce((s, t) => s + (t.buy ? t.sol : -t.sol), 0);
      if (tape.length >= 8 && net <= P.dumpNetFlow) sell = true;
    }
    if (sell) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: P.sellSlip });
      slotsFree++;
    }
  }

  const brake = equity - 10 <= P.lossBrake;
  const freeCash = Number(state.freeCashLamports()) / SOL;

  // ---- pyramid adds into positions still confirming
  if (!brake) {
    for (const mint of [...state.positions.keys()]) {
      if (orders.length >= 8 || pendingBuys.has(mint) || pendingSells.has(mint)) continue;
      const c = coin(mint);
      if (c.probe || c.adds >= P.maxAdds || batch.slot - c.lastBuySlot < 25) continue;
      const pos = state.positions.get(mint)!;
      const cost = Number(pos.cost_lamports) / SOL;
      if (cost >= P.maxPerCoin) continue;
      const price = priceOf(state, mint);
      if (c.lastBuyPrice > 0 && price < c.lastBuyPrice * (1 + P.addMinUp)) continue;
      if (!signal(state, mint).ok) continue;
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      const spend = Math.min(P.addBuy, cap * 0.98, P.maxPerCoin - cost, freeCash - 0.05);
      if (spend < 0.02) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(spend * SOL)), max_slippage_bps: P.buySlip });
      c.adds++; c.lastBuySlot = batch.slot; c.lastBuyPrice = price;
    }
  }

  // ---- fresh entries, strongest crowd first
  if (!brake && slotsFree > 0) {
    const cands: { mint: Pubkey; score: number }[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
      const c = coin(mint);
      if (batch.slot < c.cooldownUntil) continue;
      const sig = signal(state, mint);
      if (sig.ok) cands.push({ mint, score: sig.score });
    }
    cands.sort((a, b) => b.score - a.score);
    for (const { mint } of cands) {
      if (slotsFree <= 0 || orders.length >= 8) break;
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      const spend = Math.min(P.firstBuy, cap * 0.98, freeCash - 0.05);
      if (spend < 0.02) continue;
      const c = coin(mint);
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(spend * SOL)), max_slippage_bps: P.buySlip });
      c.enteredSlot = batch.slot; c.lastBuySlot = batch.slot;
      c.lastBuyPrice = priceOf(state, mint);
      c.peakValue = 0; c.adds = 0; c.probe = false;
      slotsFree--;
    }
  }

  // ---- guardrail probes: cheap round trips spread over time
  if (tradedCoins.size < P.probeCoins && slotsFree > 0 && orders.length < 8
      && batch.slot - lastProbeSlot >= P.probeEvery && batch.slot - firstSlot >= 300) {
    for (const mint of touched) {
      if (tradedCoins.has(mint) || state.positions.has(mint) || pendingBuys.has(mint)) continue;
      const real = realSol(state, mint);
      if (real < 5 || real > 80) continue;
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
      if (cap < P.probeSol) continue;
      const c = coin(mint);
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(P.probeSol * SOL)), max_slippage_bps: P.buySlip });
      c.probe = true; c.probeSellAt = batch.slot + 30; c.enteredSlot = batch.slot;
      lastProbeSlot = batch.slot;
      break;
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

await runBot({ onBatch });
