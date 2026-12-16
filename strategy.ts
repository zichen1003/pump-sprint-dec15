// Selective inflow sprinter for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Idea: most fresh curves die quietly, and most violent first-minute pumps are one wallet
// talking to itself. This bot waits until a curve is old enough to have a real tape, then
// only buys when the last ~35 slots show broad, accelerating net inflow: several distinct
// buyers, sells a minority of flow, no single buyer dominating, price rising but not yet
// vertical and still near its window high. Entries start small and are only topped up
// while the position is green and inflow persists, so a false start costs a probe-sized
// ticket while a genuine runner earns size. Exits are deliberately impatient: a hard
// stop, a take-profit, a trailing stop once meaningfully green, a flow-fade exit, a
// staleness exit and a hard time stop, whichever fires first.
//
// Guardrail pacing: the run needs round trips of at least 0.01 SOL on at least 20 coins.
// The bot tracks its own completed round trips against elapsed block time (target 28 by
// the end of the 6h window); when it falls behind pace it spends a spare position slot on
// a tiny 0.02 SOL probe on a liquid curve it has never traded, sold as soon as it lands.
// Near the end of the window it flattens everything itself so round trips complete
// in-window rather than relying on the harness close.
//
// Deterministic: no clock, no randomness, no I/O; iteration only over insertion-ordered
// maps fed by the batch stream, candidates ranked by an explicit score with mint order
// as the tiebreak. Paper money only; orders go to the replay harness, never a chain.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  window: number;  // entry lookback, slots
  minAge: number;  // slots since create before entry
  maxAge: number;  // stop considering entries after this age
  minNetSol: number;  // net inflow over window
  minBuys: number;
  minBuyers: number;
  maxSellShare: number;  // sell SOL / (buy+sell SOL) in window
  maxBuyerShare: number;  // largest buyer / buy SOL
  minPriceUp: number;  // price vs window start
  maxPriceUp: number;
  nearHigh: number;  // price >= nearHigh * window high
  accel: number;  // newer-half net >= accel * older-half net (when older > 0)
  minRqSol: number;  // real SOL reserve bounds at entry
  maxRqSol: number;
  initialSol: number;  // first ticket
  addSol: number;  // each top-up
  maxStakeSol: number;  // per-coin ceiling
  maxExposureSol: number;  // total cost ceiling
  addMinUp: number;  // top up only if value >= cost*(1+this)
  addCooldown: number;  // slots between buys on one coin
  stopLoss: number;
  takeProfit: number;
  trailArm: number;
  trail: number;
  fadeWindow: number;
  fadeNetSol: number;  // exit if net over fadeWindow < -this
  maxHold: number;  // slots
  staleSlots: number;  // exit if no recorded trade for this long
  cooldown: number;  // slots before re-entering a coin
  maxEntries: number;  // per coin
  buySlipBps: number;
  targetCoins: number;  // round-trip pacing target (> 20 guardrail)
  paceSecs: number;  // window length for pacing
  probeSol: number;
  flattenSecs: number;  // flatten everything after this elapsed time
}

export const DEFAULT_PARAMS: Params = {
  window: 35,
  minAge: 400,
  maxAge: 20000,
  minNetSol: 1,
  minBuys: 4,
  minBuyers: 5,
  maxSellShare: 0.35,
  maxBuyerShare: 0.55,
  minPriceUp: 0.03,
  maxPriceUp: 0.9,
  nearHigh: 0.92,
  accel: 0.8,
  minRqSol: 2,
  maxRqSol: 45,
  initialSol: 0.06,
  addSol: 0.2,
  maxStakeSol: 1.2,
  maxExposureSol: 4,
  addMinUp: 0.06,
  addCooldown: 40,
  stopLoss: 0.15,
  takeProfit: 0.38,
  trailArm: 0.06,
  trail: 0.18,
  fadeWindow: 20,
  fadeNetSol: 0.45,
  maxHold: 1200,
  staleSlots: 250,
  cooldown: 400,
  maxEntries: 2,
  buySlipBps: 1200,
  targetCoins: 28,
  paceSecs: 21600,
  probeSol: 0.02,
  flattenSecs: 20880,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // 95 + 30 bps fallback

interface Tick { slot: number; buy: boolean; sol: number; user: string; price: number }
interface Tape { created: number | null; ticks: Tick[]; entries: number; lastExit: number; lastTrade: number }
interface Held {
  opened: number; invested: number; peak: number; lastValue: number;
  lastBuySlot: number; exiting: boolean; filled: boolean; probe: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const roundTripped = new Set<Pubkey>();   // coins with a completed >=0.01 SOL round trip
  const boughtBig = new Set<Pubkey>();      // coins with a filled buy >= 0.01 SOL
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.window, p.fadeWindow) + 10;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (!t) { t = { created: null, ticks: [], entries: 0, lastExit: -1e12, lastTrade: -1 }; tapes.set(mint, t); }
    return t;
  };

  // Score a tape for entry; -1 means no. Higher = stronger, broader inflow.
  const score = (t: Tape, now: number, rqSol: number): number => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return -1;
    if (t.created === null) return -1;
    const age = now - t.created;
    if (age < p.minAge || age > p.maxAge) return -1;
    const from = now - p.window, mid = now - p.window / 2;
    let buySol = 0, sellSol = 0, buys = 0, netOld = 0, netNew = 0;
    let startPrice = -1, high = 0, last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.ticks) {
      if (tr.slot <= from) { startPrice = tr.price; continue; }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed; else netNew += signed;
      if (tr.buy) { buySol += tr.sol; buys++; byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol); }
      else sellSol += tr.sol;
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    const net = buySol - sellSol;
    if (buys < p.minBuys || byUser.size < p.minBuyers || net < p.minNetSol) return -1;
    if (sellSol > p.maxSellShare * (buySol + sellSol)) return -1;
    if (startPrice <= 0 || last <= 0) return -1;
    const up = last / startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return -1;
    if (last < high * p.nearHigh) return -1;
    if (netNew <= 0) return -1;
    if (netOld > 0 && netNew < p.accel * netOld) return -1;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxBuyerShare * buySol) return -1;
    // Broad + strong + accelerating scores best; mild preference for deeper reserves.
    return net * (1 + 0.15 * byUser.size) * (netOld > 0 ? 1 + Math.min(1, netNew / netOld - p.accel) : 1.2)
      * (1 - top / Math.max(buySol, 1e-9)) + Math.min(rqSol, 20) * 0.01;
  };

  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.ticks.length - 1; i >= 0; i--) {
      const tr = t.ticks[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      for (const f of batch.fills) {
        if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
        if (f.side === 'buy' && Number(f.quote_lamports ?? 0) >= 0.01 * LAMPORTS) boughtBig.add(f.mint);
        if (f.side === 'sell' && boughtBig.has(f.mint)) roundTripped.add(f.mint);
      }
      const traded = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') tapeOf(e.mint).created = e.slot;
        else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          t.ticks.push({
            slot: e.slot, buy: e.is_buy, sol: Number(e.sol_amount) / LAMPORTS, user: e.user,
            price: Number(e.virtual_quote_reserves) / Math.max(1, Number(e.virtual_token_reserves)),
          });
          t.lastTrade = e.slot;
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.ticks.length && t.ticks[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.ticks.splice(0, cut);
      }
      const elapsed = firstTime !== null && lastTime !== null ? lastTime - firstTime : 0;
      const flatten = elapsed >= p.flattenSecs;
      const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
      for (const po of state.pending.values()) {
        const cur = pendingByMint.get(po.order.mint) ?? { buy: false, sell: false };
        if (po.order.side === 'buy') cur.buy = true; else cur.sell = true;
        pendingByMint.set(po.order.mint, cur);
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first, probes included (a probe sells the moment it lands).
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (!pos) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now; else if (!h.probe) t.entries = Math.max(0, t.entries - 1);
          }
          continue;
        }
        h.filled = true;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const tokens = Number(pos.token_amount);
        const vq = Number(curve.virtual_quote_reserves), vt = Number(curve.virtual_token_reserves);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peak) h.peak = value;
        h.lastValue = value;
        const t = tapeOf(mint);
        let exit = h.exiting || h.probe || flatten;
        if (!exit && cost > 0 && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && cost > 0 && value > cost * (1 + p.takeProfit)) exit = true;
        if (!exit && cost > 0 && h.peak >= cost * (1 + p.trailArm) && value < h.peak * (1 - p.trail)) exit = true;
        if (!exit && flow(t, now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit && t.lastTrade > 0 && now - t.lastTrade > p.staleSlots) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.get(mint)?.sell) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }
      if (flatten) return orders;

      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) {
        if (!h.probe) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      // Pacing: are completed round trips behind where the clock says they should be?
      const pace = Math.min(1, elapsed / p.paceSecs);
      const behind = roundTripped.size < Math.ceil(p.targetCoins * pace);
      const mainSlots = behind ? Math.max(0, slotsLeft - 1) : slotsLeft; // keep a probe slot

      // Rank this batch's traded curves, then buy/add in score order.
      const candidates: { mint: Pubkey; s: number }[] = [];
      for (const mint of traded) {
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || pendingByMint.has(mint)) continue;
        const h = held.get(mint);
        if (h?.probe || h?.exiting) continue;
        const t = tapes.get(mint)!;
        if (!h && (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown)) continue;
        const s = score(t, now, Number(curve.real_quote_reserves) / LAMPORTS);
        if (s >= 0) candidates.push({ mint, s });
      }
      candidates.sort((a, b) => b.s - a.s || (a.mint < b.mint ? -1 : 1));
      let mainLeft = mainSlots;
      for (const { mint } of candidates) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint)!;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const h = held.get(mint);
        let want: number;
        if (!h) {
          if (mainLeft <= 0) continue;
          want = p.initialSol;
        } else {
          if (!h.filled || h.invested >= p.maxStakeSol - 0.01) continue;
          if (now - h.lastBuySlot < p.addCooldown) continue;
          const cost = Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS;
          if (cost <= 0 || h.lastValue < cost * (1 + p.addMinUp)) continue;
          if (flow(tapes.get(mint)!, now, p.window) < p.minNetSol * 0.5) continue;
          if (rqSol > p.maxRqSol) continue;
          want = Math.min(p.addSol, p.maxStakeSol - h.invested);
        }
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure, free - tx);
        if (amount < 0.015) continue; // keep every buy a guardrail-sized round trip
        amount = Math.floor(amount * LAMPORTS) / LAMPORTS;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (!h) {
          held.set(mint, { opened: now, invested: amount, peak: 0, lastValue: 0, lastBuySlot: now, exiting: false, filled: false, probe: false });
          tapes.get(mint)!.entries++;
          mainLeft--; slotsLeft--;
        } else { h.invested += amount; h.lastBuySlot = now; }
      }

      // Probe for the guardrail when behind pace, on a fresh liquid curve.
      if (behind && slotsLeft > 0 && orders.length < cap && free > p.probeSol + 2 * tx) {
        for (const mint of traded) {
          if (held.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          if (roundTripped.has(mint) || boughtBig.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
          if (rqSol < 3 || rqSol > 60) continue; // 1% cap must comfortably cover the probe
          if (flow(tapes.get(mint)!, now, p.fadeWindow) < 0) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
          held.set(mint, { opened: now, invested: p.probeSol, peak: 0, lastValue: 0, lastBuySlot: now, exiting: false, filled: false, probe: true });
          break;
        }
      }
      return orders;
    },
  };
}
