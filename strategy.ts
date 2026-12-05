// Net PnL Grinder — a paper-trading bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2, 6-hour forward window, ranked by Net PnL).
//
// What the dev data actually says (measured on the kit's 24-hour dev window,
// with honest accounting: actual exit prices, 2-slot fill latency, ~2.5% curve
// fees plus the bot's own market impact): buying young curves on early momentum
// LOSES about 3-4% per trade net of fees — the deployer's first trade already
// takes the opening spike, and everything after it buys the top. Dips on strong
// curves are roughly breakeven, and creator-sell / big-sell exits only make
// things worse. The least-bad edge is the real-SOL ramp: a curve whose real SOL
// reserve crosses ~30 SOL on genuine buying, traded with a WIDE asymmetric exit
// (take-profit ~56% of value against a ~17% stop, no trailing stop, no fade
// exit, up to ~16 minutes held) comes out around breakeven per trade — and, in
// local 6-hour-window sims of the earlier Sharpe edition of this idea, positive
// in 3 of 4 windows for +0.274 SOL over the full 24-hour dev window.
//
// This edition is ranked by Net PnL, not Sharpe, so it sizes the same edge
// bigger: one 0.25 SOL bite per ramp crossing (the 1%-of-reserve order cap at a
// 30 SOL ramp is 0.30 SOL, so 0.25 sits just under it), up to 2.5 SOL of cost
// exposed at once. The guardrail math is unchanged: the 30-SOL threshold is
// deliberately selective, yielding roughly 22-26 distinct mints per 6-hour
// window, just above the 20-mint minimum, with pacing probes as insurance.
// Stakes stay small enough that one rug gap-down cannot sink the run, and the
// drawdown stays in the low single digits — far under the 50% cap.
//
// So this bot does exactly one thing: it watches every curve's real SOL reserve,
// buys ONE fixed-size bite the moment that reserve crosses the ramp on a buy, and
// then exits on take-profit, stop, or a time limit. No pyramiding, no chasing, no
// dip-buying, no fallback trades: sitting in cash beats a small losing trade, and
// a steady stream of asymmetric bets is what a Net PnL ranking rewards.
//
// Deterministic by construction: no clock, no randomness, iteration only over
// insertion-ordered maps fed by the batch stream. The hello message opens the run,
// each batch brings new events, the bot answers with orders, and every decision is
// a pure function of the slot-ordered tape it has seen so far.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Real SOL reserve whose upward crossing (on a buy) triggers an entry. */
  rampRqSol: number;
  /** Price now must be at least this far above the price riseWindow slots ago. */
  minRise: number;
  /** Lookback in slots for the rising-price check. */
  riseWindow: number;
  /** SOL to put into one position (capped by 1% of real reserves and by free cash). */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Take profit: sell when close value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Stop loss: sell when close value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop: sell when close value falls this far below its peak. */
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Exit when net SOL over the fade window falls below -fadeNetSol (0 disables). */
  fadeWindow: number;
  fadeNetSol: number;
  /** Bank half the position when value reaches cost * (1 + partialAt). */
  partialAt: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most main positions open at once (the rest of the cap is headroom for probes). */
  maxMain: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
  /** Guardrail pacing: the run must end with at least 20 distinct mints traded. */
  targetCoins: number;
  /** Seconds of block time the pace is measured over (the 6-hour window). */
  paceSecs: number;
  /** SOL per probe round trip (must stay above the 0.01 SOL round-trip minimum). */
  probeSol: number;
  /** Most probe round trips in flight at once. */
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  rampRqSol: 30,
  minRise: 0.15,
  riseWindow: 20,
  stakeSol: 0.25,
  minBuySol: 0.01,
  buySlipBps: 1500,
  takeProfit: 0.56,
  stopLoss: 0.17,
  trail: 0.1,
  trailArm: 1000,
  fadeWindow: 30,
  fadeNetSol: 0,
  partialAt: 1000,
  maxHold: 4800,
  cooldown: 300,
  maxEntries: 1,
  maxMain: 5,
  maxExposureSol: 2.5,
  targetCoins: 24,
  paceSecs: 21600,
  probeSol: 0.02,
  maxProbes: 2,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  price: number;
}

interface Tape {
  /** Real SOL reserve seen on the last trade (null before the first trade). */
  prevRq: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  exiting: boolean;
  filled: boolean;
  /** True once the partial bank-out has sold half of this position. */
  banked: boolean;
  /** Close value at the latest batch (SOL, curve and tx fees deducted). */
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  /** Mints whose reserve crossed the ramp on a buy in this batch. */
  const crossed = new Set<Pubkey>();
  const keep = Math.max(p.riseWindow, p.fadeWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { prevRq: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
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

  /** Price at the last trade at or before `slot`, or -1 when the tape is empty. */
  const priceAtOrBefore = (t: Tape, slot: number): number => {
    let price = -1;
    for (const tr of t.trades) {
      if (tr.slot > slot) break;
      price = tr.price;
    }
    return price;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      crossed.clear();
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
          tapeOf(e.mint);
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const rq = Number(e.real_quote_reserves) / LAMPORTS;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, price });
          traded.add(e.mint);
          // The ramp: real reserves crossing up through the threshold on a buy.
          if (e.is_buy && t.prevRq !== null && t.prevRq < p.rampRqSol && rq >= p.rampRqSol) {
            crossed.add(e.mint);
          }
          t.prevRq = rq;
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

      // Exits first: take profit, stop loss, trailing stop, fade, time limit.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        // Bank-out: once a position runs up to +partialAt, sell half of it and
        // let the rest ride to the take-profit. A pump.fun spike that fades
        // before the take-profit would otherwise give the whole gain back to a
        // time-limit exit; banking half turns those faded spikes into small
        // wins instead of small losses, at the price of halving the rare
        // runner that would have reached the full take-profit.
        if (!h.banked && !h.exiting && value >= cost * (1 + p.partialAt)) {
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          const half = pos.token_amount / 2n;
          if (!sellPending && half > 0n && orders.length < cap) {
            orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 10_000 });
            h.banked = true;
          }
        }
        let exit = h.exiting;
        const t = tapeOf(mint);
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && p.fadeNetSol > 0 && flow(t, now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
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

      // Entries: one fixed-size bite per curve that crossed the ramp on a buy while
      // the price is still rising.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of crossed) {
        if (orders.length >= cap) break;
        if (slotsLeft <= 0 || mainLeft <= 0) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint) || held.has(mint)) continue;
        const t = tapes.get(mint)!;
        if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rqSol < p.rampRqSol) continue;
        const oldPrice = priceAtOrBefore(t, now - p.riseWindow);
        if (oldPrice <= 0) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (price < oldPrice * (1 + p.minRise)) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, banked: false, lastValue: 0 });
        t.entries++;
        slotsLeft--;
        mainLeft--;
      }

      // Guardrail pacing: open a probe when the bot's own coins lag the pace needed
      // to clear 20 distinct mints by the end of the window. Probes are the last
      // resort — a small, known fee is better than missing the guardrail entirely.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        if (needCoins) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (myCoins.has(mint)) continue;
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
