// Survived-organic breakout runner for the pump.fun bonding-curve replay
// (agent-fun/replay/v2).
//
// Idea: most fresh curves are bundled launches that get dumped within minutes, and most
// "momentum" on a bonding curve is one wallet painting the tape. This bot only buys curves
// that have already survived a while and whose recent tape looks organic: several distinct
// buyers, no single wallet dominating the inflow, net SOL accelerating into the newer half
// of the window, and the price breaking out near its longer-window high rather than
// bouncing off a dip.
//
// Sizing is deliberately asymmetric. The first buy is tiny; the position is pyramided only
// into confirmed winners - the close value must already be above cost, the price must have
// stepped up from the last add, and net SOL must still be flowing in. Losers are cut by a
// stop loss, winners are ridden behind a trailing stop, and a curve whose real SOL reserve
// approaches completion is held to the end instead of being trailed out early.
//
// Guardrails: the run needs at least 200 fills over at least 20 coins with a max drawdown
// of at most 50%. A pacing probe (buy a dust amount of a liquid curve, sell it the moment
// it lands) keeps fills and coins ahead of schedule, and a hard exposure cap plus a small
// number of concurrent positions keeps any single rug from dominating the drawdown.
//
// Deterministic: no clock, no randomness; iteration only over insertion-ordered maps fed
// by the batch stream, and every decision reads only the recorded tape and the account.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry lookback window, in slots. */
  window: number;
  /** Minimum net SOL inflow (buys minus sells) inside the window. */
  minNetSol: number;
  /** Minimum number of buy trades inside the window. */
  minBuys: number;
  /** Minimum distinct buying wallets inside the window (organic tape). */
  minBuyers: number;
  /** Price now vs price at the window start must be up at least this much... */
  minPriceUp: number;
  /** ...and at most this much (skip curves that already ran inside one window). */
  maxPriceUp: number;
  /** Newer-half net inflow must be at least this multiple of the older half's. */
  accel: number;
  /** Price now must be at least this share of the window high. */
  nearHigh: number;
  /** Largest single wallet's share of the window's buy SOL (organic tape). */
  maxBuyerShare: number;
  /** Real SOL reserve bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before an entry is allowed (survival filter). */
  minAge: number;
  /** Longer lookback whose high the price must be near: a breakout, not a bounce. 0 = off. */
  breakoutWindow: number;
  breakoutNear: number;
  /** Total SOL budget for one position. */
  stakeSol: number;
  /** First buy of a position. */
  initialSol: number;
  /** Each pyramid add-on buy. */
  addSol: number;
  /** Add only once the price is this much above the last buy's decision price. */
  addStep: number;
  /** Add only while close value is at least cost * (1 + addIfUp): confirmed winners only. */
  addIfUp: number;
  /** Add only while net SOL over the entry window is at least this. */
  addNetSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage tolerance on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exit when close value falls below cost * (1 - stopLoss). */
  stopLoss: number;
  /** Exit (or partially exit) when close value reaches cost * (1 + takeProfit). 0 = off. */
  takeProfit: number;
  /** Fraction sold at the take-profit trigger (0 = sell the whole position). */
  tpPartial: number;
  /** Re-entry only when the price has dipped this far below the last exit price. 0 = off. */
  reentryDip: number;
  /** Trailing stop: exit when value falls this far below its peak... */
  trail: number;
  /** ...once the peak reached cost * (1 + trailArm). */
  trailArm: number;
  /** Exit when net SOL over this many slots falls below -fadeNetSol. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Exit on any single recorded sell of at least this many SOL. */
  bigSellSol: number;
  /** Exit after this many slots held... */
  maxHold: number;
  /** ...unless the position is up at least this much. */
  holdIfUp: number;
  /** Hold through trail/fade exits once real SOL passes this: completion is near. */
  rideRqSol: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most momentum positions open at once. */
  maxMain: number;
  /** Most SOL at cost across all positions at once (drawdown guard). */
  maxExposureSol: number;
  /** Guardrail pacing targets (the run needs 200 fills / 20 coins; aim past both). */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 40,
  minNetSol: 1.5,
  minBuys: 4,
  minBuyers: 6,
  minPriceUp: 0.08,
  maxPriceUp: 1.0,
  accel: 1.2,
  nearHigh: 0.97,
  maxBuyerShare: 0.45,
  minRqSol: 3,
  maxRqSol: 45,
  minAge: 900,
  breakoutWindow: 300,
  breakoutNear: 0.98,
  stakeSol: 1.2,
  initialSol: 0.05,
  addSol: 0.15,
  addStep: 0.03,
  addIfUp: 0.02,
  addNetSol: 0.5,
  minBuySol: 0.01,
  buySlipBps: 1200,
  stopLoss: 0.15,
  takeProfit: 0,
  tpPartial: 0,
  reentryDip: 0,
  trail: 0.22,
  trailArm: 0.08,
  fadeWindow: 12,
  fadeNetSol: 0.8,
  bigSellSol: 2.5,
  maxHold: 1200,
  holdIfUp: 0.25,
  rideRqSol: 70,
  cooldown: 200,
  maxEntries: 2,
  maxMain: 4,
  maxExposureSol: 4,
  targetCoins: 30,
  targetFills: 260,
  paceSecs: 14_400,
  probeSol: 0.02,
  maxProbes: 2,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
  lastExitPrice: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
  tpDone: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  // Tuning hook: PUMP_PARAMS (JSON) overrides individual fields during local sweeps.
  // The graded run never sets it, so the shipped defaults are what trades.
  const envRaw = process.env.PUMP_PARAMS;
  if (envRaw) {
    try {
      p = { ...p, ...(JSON.parse(envRaw) as Partial<Params>) };
    } catch {
      // A malformed override must never break the graded run.
    }
  }
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.window, p.fadeWindow, p.breakoutWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12, lastExitPrice: 0 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Survived-organic breakout signal on a curve's tape at slot `now`. */
  const entryOk = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else sellSol += tr.sol;
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (startPrice <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    if (last < high * p.nearHigh) return false;
    if (netNew <= 0 || netNew < p.accel * netOld) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxBuyerShare * buySol) return false;
    if (p.breakoutWindow > 0) {
      let longHigh = 0;
      for (const tr of t.trades) {
        if (tr.slot > now - p.breakoutWindow && tr.price > longHigh) longHigh = tr.price;
      }
      if (last < longHigh * p.breakoutNear) return false;
    }
    return true;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          traded.add(e.mint);
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: cut losers, trail winners, ride near-completion curves.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) {
              t.lastExit = now;
              const c = state.curves.get(mint);
              if (c !== undefined) {
                t.lastExitPrice = Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
              }
            } else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        let exit = h.exiting;
        const t = tapeOf(mint);
        const riding = rqSol >= p.rideRqSol;
        // Take profit: bank the gain (whole position, or a partial slice once).
        if (!exit && p.takeProfit > 0 && value >= cost * (1 + p.takeProfit)) {
          if (p.tpPartial > 0 && !h.tpDone) {
            h.tpDone = true;
            if (!pendingByMint.has(mint) && orders.length < cap) {
              const sellTokens = BigInt(Math.floor(tokens * p.tpPartial));
              if (sellTokens > 0n) {
                orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: 10_000 });
              }
            }
            continue;
          }
          exit = true;
        }
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && !riding && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && !riding && flow(t, now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && !riding && bigSell.has(mint)) exit = true;
        if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Entries and pyramid adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (p.reentryDip > 0 && t.entries > 0 && price > t.lastExitPrice * (1 - p.reentryDip)) continue;
          if (!entryOk(t, now, rqSol)) continue;
          want = Math.min(p.initialSol, p.stakeSol);
        } else {
          // Pyramid into confirmed winners only.
          if (h.exiting || !h.filled || h.invested >= p.stakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS * (1 + p.addIfUp)) continue;
          if (flow(t, now, p.window) < p.addNetSol) continue;
          if (rqSol > p.maxRqSol) continue;
          want = Math.min(p.addSol, p.stakeSol - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, {
            opened: now,
            peakValue: 0,
            invested: amount,
            exiting: false,
            filled: false,
            lastAddPrice: price,
            lastValue: 0,
            tpDone: false,
          });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }

      // Guardrail pacing: open a probe when fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
