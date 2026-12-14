// Survived-Organic Breakout & Confirmed-Winner Pyramid Runner (v8 spec).
//
// Three sleeves over the pump.fun replay:
//  - Core: coins that survived their first minutes with broad organic buying
//    (many unique buyers, real SOL depth, price near its high, accelerating
//    30-slot net flow) get a scout position capped at 0.28 SOL.
//  - Pyramid: a core position that proves itself (+10%, then +25% vs the
//    first tranche's entry price, still near the high, flow confirming) adds
//    up to two tranches of at most 0.45 SOL; a reversal to -8% after adding
//    exits the whole position.
//  - Breadth: minimum-size 0.011 SOL entries paced against a per-6h distinct
//    coin target, always leaving one position slot free for Core.
//
// Exits are deliberately patient: no fixed take-profit and no hard stop on
// the first tranche. A position leaves on creator-sold (any creator sell),
// pyramid reversal, or a clean time-stop (210 slots core / 80 breadth),
// unless the curve is near graduation with the position in profit.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const MIN_ROUND_TRIP = 11_000_000n; // 0.011 SOL, above the 0.01 guardrail floor
const BREADTH_STAKE = 11_000_000n;
const MAX_CORE_STAKE = 280_000_000n; // 0.28 SOL
const MAX_ADDON_STAKE = 450_000_000n; // 0.45 SOL
const MAX_TRANCHES = 3;
const WINDOW_SLOTS = 30;
const QUARTER_SLOTS = 100_000;
const TARGET_MINTS_PER_QUARTER = 30;

const BUY_SLIPPAGE_BPS = 600;
const SELL_CREATOR_BPS = 8000;
const SELL_REVERSAL_BPS = 5000;
const SELL_FALLBACK_BPS = 5000;
const SELL_TIME_STOP_BPS = 4000;

export interface Params {
  targetMintsPerQuarter: number;
  quarterSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  targetMintsPerQuarter: TARGET_MINTS_PER_QUARTER,
  quarterSlots: QUARTER_SLOTS,
};

type Tier = 'core' | 'breadth';

interface RecentTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: Pubkey;
}

interface MintStats {
  creator: Pubkey | null;
  createdSlot: number | null;
  firstSeenSlot: number;
  lastPrice: number;
  peakPrice: number;
  lastRealSol: number;
  totalBuys: number;
  totalSells: number;
  totalBuySol: number;
  uniqueBuyers: Set<Pubkey>;
  creatorSold: boolean;
  recent: RecentTrade[];
  coreTraded: boolean;
  breadthTraded: boolean;
  cooldownUntilSlot: number;
}

interface PosMeta {
  tier: Tier;
  entryPrice: number;
  entrySlot: number;
  lastAddSlot: number;
  tranches: number;
  peakPrice: number;
  exitRequested: boolean;
}

interface Flow {
  buySol: number;
  sellSol: number;
  netSol: number;
  recentBuyers: number;
}

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken <= 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const stats = new Map<Pubkey, MintStats>();
  const posMeta = new Map<Pubkey, PosMeta>();
  const pendingBuyTier = new Map<Pubkey, Tier>();
  const distinctTraded = new Set<Pubkey>();
  let firstSlot: number | null = null;

  function statsFor(mint: Pubkey, slot: number): MintStats {
    let s = stats.get(mint);
    if (s === undefined) {
      s = {
        creator: null,
        createdSlot: null,
        firstSeenSlot: slot,
        lastPrice: 0,
        peakPrice: 0,
        lastRealSol: 0,
        totalBuys: 0,
        totalSells: 0,
        totalBuySol: 0,
        uniqueBuyers: new Set(),
        creatorSold: false,
        recent: [],
        coreTraded: false,
        breadthTraded: false,
        cooldownUntilSlot: 0,
      };
      stats.set(mint, s);
    }
    return s;
  }

  function flowOf(s: MintStats, now: number): Flow {
    let buySol = 0;
    let sellSol = 0;
    const buyers = new Set<Pubkey>();
    for (const t of s.recent) {
      if (t.slot < now - WINDOW_SLOTS) continue;
      if (t.isBuy) {
        buySol += t.sol;
        buyers.add(t.user);
      } else {
        sellSol += t.sol;
      }
    }
    return { buySol, sellSol, netSol: buySol - sellSol, recentBuyers: buyers.size };
  }

  function hasPending(state: BotState, mint: Pubkey, side?: 'buy' | 'sell'): boolean {
    for (const pend of state.pending.values()) {
      if (pend.order.mint === mint && (side === undefined || pend.order.side === side)) return true;
    }
    return false;
  }

  function processFills(state: BotState, batch: Batch): void {
    for (const f of batch.fills) {
      const s = stats.get(f.mint);
      if (f.side === 'buy') {
        const tier = pendingBuyTier.get(f.mint);
        pendingBuyTier.delete(f.mint);
        if (f.status === 'filled') {
          distinctTraded.add(f.mint);
          if (s !== undefined) {
            if (tier === 'breadth') s.breadthTraded = true;
            else s.coreTraded = true;
          }
          const meta = posMeta.get(f.mint);
          if (meta !== undefined) {
            meta.tranches += 1;
            meta.lastAddSlot = f.slot;
            meta.peakPrice = Math.max(meta.peakPrice, meta.entryPrice);
          } else {
            let entryPrice = 0;
            const tok = BigInt(f.token_amount);
            if (tok > 0n) entryPrice = Number(BigInt(f.quote_lamports)) / Number(tok);
            if (entryPrice <= 0) {
              const c = state.curves.get(f.mint);
              if (c !== undefined) entryPrice = priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
            }
            if (entryPrice <= 0 && s !== undefined) entryPrice = s.lastPrice;
            posMeta.set(f.mint, {
              tier: tier ?? 'core',
              entryPrice,
              entrySlot: f.slot,
              lastAddSlot: f.slot,
              tranches: 1,
              peakPrice: entryPrice,
              exitRequested: false,
            });
          }
        } else if (f.status === 'rejected' && f.reason === 'max_slippage') {
          if (s !== undefined) {
            if (tier === 'breadth') s.breadthTraded = true;
            else s.coreTraded = true;
          }
        } else if (s !== undefined) {
          s.cooldownUntilSlot = batch.slot + 30;
        }
      } else {
        if (f.status === 'filled') {
          posMeta.delete(f.mint);
        } else {
          const meta = posMeta.get(f.mint);
          if (meta !== undefined) meta.exitRequested = false;
        }
      }
    }
  }

  function evaluateExit(
    meta: PosMeta | undefined,
    s: MintStats | undefined,
    curPrice: number,
    realSol: number,
    holdSlots: number,
  ): number | null {
    if (meta === undefined || meta.entryPrice <= 0 || curPrice <= 0) return SELL_FALLBACK_BPS;
    if (s !== undefined && s.creatorSold) return SELL_CREATOR_BPS;
    const pnlRatio = curPrice / meta.entryPrice - 1;
    if (meta.tier === 'core' && meta.tranches >= 2 && pnlRatio <= -0.08) return SELL_REVERSAL_BPS;
    const ddFromPeak = meta.peakPrice > 0 ? 1 - curPrice / meta.peakPrice : 0;
    if (realSol >= 75.0 && pnlRatio > 0.05 && ddFromPeak < 0.15) return null;
    if (meta.tier === 'core' && holdSlots >= 210) return SELL_TIME_STOP_BPS;
    if (meta.tier === 'breadth' && holdSlots >= 80) return SELL_TIME_STOP_BPS;
    return null;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (firstSlot === null) firstSlot = batch.slot;
      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();
      let freeCash = state.freeCashLamports();

      processFills(state, batch);

      const activeMints: Pubkey[] = [];
      const activeSeen = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const s = statsFor(e.mint, e.slot);
          if (s.createdSlot === null) {
            s.creator = e.creator;
            s.createdSlot = e.slot;
          }
        } else if (e.event === 'TradeEvent') {
          const s = statsFor(e.mint, e.slot);
          const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          s.lastPrice = price;
          s.peakPrice = Math.max(s.peakPrice, price);
          s.lastRealSol = Number(BigInt(e.real_quote_reserves)) / 1e9;
          const sol = Number(BigInt(e.sol_amount)) / 1e9;
          if (e.is_buy) {
            s.totalBuys += 1;
            s.totalBuySol += sol;
            s.uniqueBuyers.add(e.user);
          } else {
            s.totalSells += 1;
            if (s.creator !== null && e.user === s.creator) s.creatorSold = true;
          }
          s.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
          while (s.recent.length > 0 && s.recent[0].slot < batch.slot - WINDOW_SLOTS) s.recent.shift();
          if (!activeSeen.has(e.mint)) {
            activeSeen.add(e.mint);
            activeMints.push(e.mint);
          }
        } else {
          posMeta.delete(e.mint);
          pendingBuyTier.delete(e.mint);
        }
      }

      for (const m of batch.marks) {
        const meta = posMeta.get(m.mint);
        if (meta === undefined) continue;
        const markPrice = priceOf(BigInt(m.virtual_quote_reserves), BigInt(m.virtual_token_reserves));
        meta.peakPrice = Math.max(meta.peakPrice, markPrice);
        const s = stats.get(m.mint);
        if (s !== undefined) {
          s.lastPrice = markPrice;
          s.lastRealSol = Number(BigInt(m.real_quote_reserves)) / 1e9;
        }
      }

      // Positions first: exits, then pyramid adds.
      for (const [mint, holding] of state.positions) {
        if (orders.length >= maxOrders) break;
        if (holding.token_amount <= 0n) continue;
        if (hasPending(state, mint, 'sell')) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const meta = posMeta.get(mint);
        const s = stats.get(mint);
        const curPrice = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const realSol = Number(curve.real_quote_reserves) / 1e9;
        if (meta !== undefined) meta.peakPrice = Math.max(meta.peakPrice, curPrice);
        const holdSlots = meta !== undefined ? batch.slot - meta.entrySlot : 0;

        const exitBps = evaluateExit(meta, s, curPrice, realSol, holdSlots);
        if (exitBps !== null) {
          orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: exitBps });
          freeCash -= txFee;
          if (meta !== undefined) meta.exitRequested = true;
          continue;
        }

        if (
          meta !== undefined &&
          s !== undefined &&
          meta.tier === 'core' &&
          meta.tranches < MAX_TRANCHES &&
          !meta.exitRequested &&
          !s.creatorSold &&
          !hasPending(state, mint) &&
          holdSlots >= 8 &&
          holdSlots <= 110 &&
          batch.slot - meta.lastAddSlot >= 10
        ) {
          const pnlRatio = meta.entryPrice > 0 ? curPrice / meta.entryPrice - 1 : 0;
          const need = meta.tranches === 1 ? 0.1 : 0.25;
          const flow = flowOf(s, batch.slot);
          if (
            pnlRatio >= need &&
            curPrice >= s.peakPrice * 0.96 &&
            s.lastRealSol <= 74.0 &&
            flow.netSol >= 2.0 &&
            flow.recentBuyers >= 4 &&
            flow.buySol > flow.sellSol * 1.4
          ) {
            const safeCap = (state.maxBuyLamports(mint) * 95n) / 100n;
            const cashShare = freeCash / 3n;
            let addon = safeCap < MAX_ADDON_STAKE ? safeCap : MAX_ADDON_STAKE;
            if (cashShare < addon) addon = cashShare;
            if (addon >= MIN_ROUND_TRIP && freeCash >= addon + txFee * 2n) {
              orders.push({ side: 'buy', mint, quote_lamports: addon, max_slippage_bps: BUY_SLIPPAGE_BPS });
              freeCash -= addon + txFee;
              pendingBuyTier.set(mint, 'core');
            }
          }
        }
      }

      // New entries.
      let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      if (openSlots > 0 && orders.length < maxOrders) {
        const elapsed = batch.slot - firstSlot;
        const expectedDistinct = Math.floor(((elapsed + 15_000) / p.quarterSlots) * p.targetMintsPerQuarter);
        const needBreadth = distinctTraded.size < expectedDistinct;

        interface Cand {
          mint: Pubkey;
          tier: Tier;
          amount: bigint;
          score: number;
        }
        const cands: Cand[] = [];
        for (const mint of activeMints) {
          if (state.positions.has(mint)) continue;
          if (hasPending(state, mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const s = stats.get(mint);
          if (s === undefined) continue;
          if (batch.slot < s.cooldownUntilSlot) continue;
          if (s.creatorSold) continue;
          const safeCap = (state.maxBuyLamports(mint) * 95n) / 100n;
          if (safeCap < MIN_ROUND_TRIP) continue;

          const ageSlots = s.createdSlot !== null ? batch.slot - s.createdSlot : batch.slot - s.firstSeenSlot;
          const flow = flowOf(s, batch.slot);
          const avgBuyPerBuyer = s.uniqueBuyers.size > 0 ? s.totalBuySol / s.uniqueBuyers.size : 0;

          const coreOk =
            !s.coreTraded &&
            ageSlots >= 180 &&
            ageSlots <= 1500 &&
            s.lastRealSol >= 10.0 &&
            s.lastRealSol <= 76.0 &&
            s.uniqueBuyers.size >= 25 &&
            avgBuyPerBuyer >= 0.45 &&
            s.lastPrice >= s.peakPrice * 0.95 &&
            flow.netSol >= 1.8 &&
            flow.recentBuyers >= 4 &&
            flow.buySol > flow.sellSol * 1.5;

          if (coreOk) {
            const cashShare = freeCash / 3n;
            let desired = safeCap < MAX_CORE_STAKE ? safeCap : MAX_CORE_STAKE;
            if (cashShare < desired) desired = cashShare;
            if (desired >= MIN_ROUND_TRIP) {
              cands.push({ mint, tier: 'core', amount: desired, score: 50 + flow.netSol * 5 + s.lastRealSol * 0.5 });
            }
            continue;
          }

          const breadthOk =
            needBreadth &&
            !s.breadthTraded &&
            !s.coreTraded &&
            ageSlots >= 90 &&
            ageSlots <= 2500 &&
            s.lastRealSol >= 1.5 &&
            s.lastRealSol <= 72.0 &&
            s.uniqueBuyers.size >= 12 &&
            flow.netSol >= 0.4 &&
            flow.recentBuyers >= 3 &&
            flow.buySol > flow.sellSol * 1.3;

          if (breadthOk) {
            const desired = safeCap < BREADTH_STAKE ? safeCap : BREADTH_STAKE;
            if (desired >= MIN_ROUND_TRIP) {
              cands.push({ mint, tier: 'breadth', amount: desired, score: 10 + flow.netSol * 3 + s.uniqueBuyers.size * 0.1 });
            }
          }
        }

        cands.sort((a, b) => b.score - a.score);
        for (const c of cands) {
          if (openSlots <= 0 || orders.length >= maxOrders) break;
          if (c.tier === 'breadth' && openSlots < 2) continue;
          if (freeCash < c.amount + txFee * 2n) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
          freeCash -= c.amount + txFee;
          openSlots -= 1;
          pendingBuyTier.set(c.mint, c.tier);
        }
      }

      return orders;
    },
  };
}
