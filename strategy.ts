// Graduation-rider pyramid strategy for agent-fun/replay/v2 (pump.fun bonding curves).
//
// Thesis, measured on the kit dev window: a curve that completes ends near 85 SOL of
// real reserve, and price scales with the square of virtual quote reserves, so a coin
// ridden from 10 SOL of real reserve to completion is worth roughly 8x, from 30 SOL
// roughly 3.7x, from 50 SOL roughly 2x, before fees and own impact. The order cap is
// 1% of real reserve per reply, so size is built by adding on many consecutive
// batches while the curve proves demand (many distinct buyers, reserve near its
// peak, sell share contained), then harvesting before completion. Exits are hard:
// a shock sell, a reserve drawdown from peak, a stall, or a value stop all flatten
// the position. A small probe tier keeps the 20-coin round-trip guardrail covered
// in a six-hour final window without occupying pyramid slots for long.
//
// Deterministic: no clock, no environment, no randomness; insertion-ordered maps.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  entryMinRq: number; // SOL of real reserve to open
  entryMaxRq: number; // do not open above this (too late)
  minBuyers: number; // distinct buyers required
  maxBuyers: number; // completers rocket with few buyers; broad = late
  maxCreatorBuy: number; // creator buy volume cap (SOL)
  maxAgeSlots: number; // first-seen age cap for opening
  maxSellRatio: number; // sell volume share cap at entry
  nearPeak: number; // rq must be at least this fraction of peak rq
  posFrac: number; // target cost per position as fraction of equity
  maxPyramid: number; // concurrent pyramid positions
  harvestRq: number; // sell all at/above this reserve
  shockFrac: number; // single sell >= this fraction of reserve -> exit
  ddExit: number; // reserve drawdown from peak -> exit
  stallSlots: number; // slots without a new reserve peak -> exit
  stopLoss: number; // estimated value below cost*(1-stopLoss) -> exit
  bankMult: number; // bank a slice when value >= cost*bankMult (0 = off)
  bankFrac: number; // fraction of tokens banked per bank event
  addOnlyNewPeak: number; // 1 = adds only while rq within 2% of peak
  probeTarget: number; // distinct coins to reach via probes
  probeSol: number; // probe buy size
  rqFrac: number; // position cost cap as fraction of real reserve
  sellSliceFrac: number; // max sell quote per order as fraction of reserve
  addMinRq: number; // pyramid adds only at/above this reserve
  probationSol: number; // max cost before the curve proves itself
  reenter: number; // 1 = allow a second leg after an exit on a fresh peak
  multiBank: number; // 1 = bank a slice at each successive multiple
  requireCreate: number; // 1 = pyramid only on coins whose CreateEvent was seen
  governor: number; // equity drawdown from peak that halts new opens (0 = off)
  addStop: number; // no adds while position value is below cost*(1-addStop)
}

export const DEFAULT_PARAMS: Params = {
  entryMinRq: 22,
  entryMaxRq: 70,
  minBuyers: 15,
  maxBuyers: 9999,
  maxCreatorBuy: 999,
  maxAgeSlots: 100000,
  maxSellRatio: 0.05,
  nearPeak: 0.92,
  posFrac: 0.75,
  maxPyramid: 3,
  harvestRq: 76,
  shockFrac: 0.08,
  ddExit: 0.025,
  stallSlots: 600,
  stopLoss: 0.18,
  bankMult: 1.25,
  bankFrac: 0.7,
  addOnlyNewPeak: 1,
  probeTarget: 28,
  probeSol: 0.011,
  rqFrac: 0.3,
  sellSliceFrac: 0.45,
  addMinRq: 0,
  probationSol: 0.05,
  reenter: 0,
  multiBank: 0,
  requireCreate: 1,
  governor: 0.08,
  addStop: 0,
};

const SOL = 1e9;

interface Coin {
  firstSlot: number;
  creator: string;
  creatorSold: boolean;
  creatorBuy: number;
  firstTradeSlot: number;
  sawCreate: boolean;
  buyers: Set<string>;
  buyVol: number;
  sellVol: number;
  peakRq: number;
  peakSlot: number;
  lastRq: number;
  shockSlot: number;
  complete: boolean;
  banked: boolean;
  bankLevel: number;
  exitPeak: number;
  probe: boolean;
  dead: boolean; // exited; never re-enter
  exiting: boolean; // flatten in slices until flat
}

export function createStrategy(p: Params) {
  const coins = new Map<string, Coin>();
  const traded = new Set<string>();
  let startSlot = -1;
  let peakEquity = 0;

  const coin = (mint: string, slot: number): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        firstSlot: slot, creator: '', creatorSold: false, creatorBuy: 0, firstTradeSlot: -1, sawCreate: false, buyers: new Set(),
        buyVol: 0, sellVol: 0, peakRq: 0, peakSlot: slot, lastRq: 0,
        shockSlot: -1, complete: false, banked: false, bankLevel: 0, exitPeak: 0, probe: false, dead: false, exiting: false,
      };
      coins.set(mint, c);
    }
    return c;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (startSlot < 0) startSlot = slot;
      for (const f of batch.fills) if (f.status === 'filled') traded.add(f.mint);

      // Fold this batch's tape into per-coin features.
      const touched = new Set<string>();
      for (const e of batch.events) {
        const c = coin(e.mint, slot);
        touched.add(e.mint);
        if (e.event === 'CreateEvent') {
          c.creator = e.creator;
          c.sawCreate = true;
          c.firstSlot = slot;
        } else if (e.event === 'TradeEvent') {
          const rq = Number(BigInt(e.real_quote_reserves)) / SOL;
          const amt = Number(BigInt(e.quote_amount)) / SOL;
          if (c.firstTradeSlot < 0) c.firstTradeSlot = slot;
          if (e.is_buy) {
            c.buyers.add(e.user);
            c.buyVol += amt;
            if (e.user === c.creator) c.creatorBuy += amt;
          } else {
            c.sellVol += amt;
            if (e.user === c.creator && amt > 0.05) c.creatorSold = true;
            if (amt >= p.shockFrac * Math.max(rq, 0.001) && rq > 1) c.shockSlot = slot;
          }
          c.lastRq = rq;
          if (rq > c.peakRq) {
            c.peakRq = rq;
            c.peakSlot = slot;
          }
        } else {
          c.complete = true;
        }
      }

      const orders: OrderInput[] = [];
      const capOrders = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      let free = state.freeCashLamports();
      const pendingSell = new Set<string>();
      const pendingBuy = new Set<string>();
      const pendingCost = new Map<string, number>();
      for (const pend of state.pending.values()) {
        if (pend.order.side === 'sell') pendingSell.add(pend.order.mint);
        else {
          pendingBuy.add(pend.order.mint);
          pendingCost.set(pend.order.mint, (pendingCost.get(pend.order.mint) ?? 0) + Number(BigInt(pend.order.quote_lamports)) / SOL);
        }
      }

      // Equity estimate: cash plus position costs (conservative, no marking games).
      let equity = Number(state.cash) / SOL;
      for (const h of state.positions.values()) equity += Number(h.cost_lamports) / SOL;
      if (equity > peakEquity) peakEquity = equity;
      const eqDd = peakEquity > 0 ? 1 - equity / peakEquity : 0;
      const govScale = p.governor > 0 && eqDd > p.governor ? 0.3 : p.governor > 0 && eqDd > p.governor / 2 ? 0.6 : 1;
      const targetCost = Math.max(0.05, equity * p.posFrac * govScale);

      const estValue = (mint: string): number => {
        const h = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!h || !curve || curve.virtual_token_reserves === 0n) return 0;
        const t = Number(h.token_amount);
        const vq = Number(curve.virtual_quote_reserves) / SOL;
        const vt = Number(curve.virtual_token_reserves);
        return (t * vq) / (vt + t) * 0.9875;
      };

      // ---- Exits first: free slots and cash before any new risk.
      let pyramidHeld = 0;
      for (const [mint, h] of state.positions) {
        const c = coins.get(mint);
        if (c && !c.probe) pyramidHeld++;
        if (pendingSell.has(mint) || orders.length >= capOrders) continue;
        const curve = state.curves.get(mint);
        if (curve?.complete) continue;
        const rq = c ? c.lastRq : Number(curve?.real_quote_reserves ?? 0n) / SOL;
        const cost = Number(h.cost_lamports) / SOL;
        const value = estValue(mint);
        let sellAll = c?.exiting === true;
        if (c?.probe) sellAll = true; // probes round-trip immediately
        else if (rq >= p.harvestRq) sellAll = true;
        else if (c && c.shockSlot >= slot - 2 && c.shockSlot >= 0) sellAll = true;
        else if (c && c.peakRq > 0 && rq < c.peakRq * (1 - p.ddExit)) sellAll = true;
        else if (c && slot - c.peakSlot > p.stallSlots && rq < p.harvestRq) sellAll = true;
        else if (cost > 0.02 && value < cost * (1 - p.stopLoss)) sellAll = true;
        if (sellAll) {
          // Slice the exit: a sell whose quote exceeds the reserve is rejected
          // whole, so cap each slice's quote at a fraction of the reserve and
          // keep flattening on later batches until flat.
          const rqEff = Math.max(rq, Number(curve?.real_quote_reserves ?? 0n) / SOL);
          let tokens = h.token_amount;
          const sliceCap = rqEff * p.sellSliceFrac;
          if (value > sliceCap && value > 0) {
            tokens = (h.token_amount * BigInt(Math.max(1, Math.floor((sliceCap / value) * 10000)))) / 10000n;
            if (tokens === 0n) tokens = h.token_amount / 100n + 1n;
          }
          orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 9000 });
          free -= tx;
          if (c) {
            c.dead = true;
            c.exiting = true;
            if (c.exitPeak === 0) c.exitPeak = c.peakRq;
            if (!c.probe && tokens === h.token_amount) pyramidHeld--;
          }
          continue;
        }
        // Optional bank: realise a slice at a multiple, ride the rest.
        if (p.bankMult > 0 && c && cost > 0) {
          const level = p.multiBank === 1 ? c.bankLevel : c.banked ? 99 : 0;
          const trigger = p.bankMult * Math.pow(1.35, level);
          if (value >= cost * trigger) {
            const part = (h.token_amount * BigInt(Math.round(p.bankFrac * 1000))) / 1000n;
            if (part > 0n && part < h.token_amount) {
              orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 9000 });
              c.banked = true;
              c.bankLevel++;
            }
          }
        }
      }

      // ---- Pyramid adds and opens, best proven demand first.
      const candidates: { mint: string; c: Coin; held: boolean; score: number }[] = [];
      for (const mint of touched) {
        const c = coins.get(mint)!;
        if (c.complete || c.probe) continue;
        if (c.dead) {
          // Second leg: only on a fresh reserve peak well above the exit peak,
          // and only once the flatten has finished.
          if (p.reenter !== 1 || state.positions.has(mint) || pendingSell.has(mint)) continue;
          if (c.lastRq < c.exitPeak * 1.12) continue;
          c.dead = false; c.exiting = false; c.banked = false; c.bankLevel = 0; c.exitPeak = 0;
        }
        const held = state.positions.has(mint);
        if (!held) {
          if (pyramidHeld >= p.maxPyramid) continue;
          if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= state.hello.caps.max_open_positions) continue;
          if (c.lastRq < p.entryMinRq || c.lastRq > p.entryMaxRq) continue;
          if (c.buyers.size < p.minBuyers || c.buyers.size > p.maxBuyers) continue;
          if (c.creatorBuy > p.maxCreatorBuy) continue;
          if (p.requireCreate === 1 && !c.sawCreate) continue;
          if (c.firstTradeSlot >= 0 && slot - c.firstTradeSlot > p.maxAgeSlots) continue;
          const tot = c.buyVol + c.sellVol;
          if (tot > 0 && c.sellVol / tot > p.maxSellRatio) continue;
          if (c.creatorSold) continue;
          if (c.peakRq > 0 && c.lastRq < c.peakRq * p.nearPeak) continue;
          if (c.shockSlot >= slot - 2 && c.shockSlot >= 0) continue;
        } else {
          if (c.lastRq < p.addMinRq) continue;
          if (c.lastRq >= p.harvestRq) continue;
          if (p.addOnlyNewPeak === 1 && c.peakRq > 0 && c.lastRq < c.peakRq * 0.98) continue;
        }
        candidates.push({ mint, c, held, score: c.buyers.size * Math.min(c.lastRq, 60) });
      }
      // Also keep adding to held positions on batches where they did not trade.
      for (const mint of state.positions.keys()) {
        if (touched.has(mint)) continue;
        const c = coins.get(mint);
        if (!c || c.probe || c.dead || c.complete) continue;
        if (c.lastRq < p.addMinRq || c.lastRq >= p.harvestRq) continue;
        if (p.addOnlyNewPeak === 1 && c.peakRq > 0 && c.lastRq < c.peakRq * 0.98) continue;
        candidates.push({ mint, c, held: true, score: c.buyers.size * Math.min(c.lastRq, 60) });
      }
      candidates.sort((a, b) => b.score - a.score);

      for (const { mint, c, held } of candidates) {
        if (orders.length >= capOrders) break;
        if (pendingSell.has(mint) || c.exiting) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap <= 0n) continue;
        const cost = held ? Number(state.positions.get(mint)!.cost_lamports) / SOL : 0;
        if (held && p.addStop > 0 && cost > 0.02 && estValue(mint) < cost * (1 - p.addStop)) continue;
        const mintTarget = c.lastRq < p.addMinRq ? p.probationSol : Math.min(targetCost, c.lastRq * p.rqFrac);
        const room = mintTarget - cost - (pendingCost.get(mint) ?? 0);
        if (room <= 0.005) continue;
        let amount = BigInt(Math.floor(Math.min(room, Number(cap) / SOL * 0.97) * SOL));
        if (amount > free - tx) amount = free - tx;
        if (amount < 10_000_000n) continue; // below round-trip minimum: skip dust
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 3000 });
        free -= amount + tx;
        if (!held) pyramidHeld++;
      }

      // ---- Guardrail probes: cheap round trips on liquid, untraded coins.
      if (traded.size < p.probeTarget && orders.length < capOrders) {
        const committed = state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length;
        if (committed < state.hello.caps.max_open_positions) {
          for (const mint of touched) {
            if (orders.length >= capOrders) break;
            const c = coins.get(mint)!;
            if (c.complete || c.dead || traded.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
            if (c.lastRq < 2 || c.buyers.size < 3) continue;
            const cap = state.maxBuyLamports(mint);
            const amount = BigInt(Math.floor(p.probeSol * SOL));
            if (cap < amount || free < amount + tx) continue;
            c.probe = true;
            orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 3000 });
            free -= amount + tx;
            break; // one probe at a time; it exits next batch after filling
          }
        }
      }

      return orders.slice(0, capOrders);
    },
  };
}
