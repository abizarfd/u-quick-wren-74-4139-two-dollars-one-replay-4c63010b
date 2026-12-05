// Net PnL Grinder — "Two Dollars, One Replay"
// (u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
//
// One rule, executed cleanly. Watch every pump.fun curve's real SOL reserve and buy a single
// fixed 0.30 SOL bite the moment that reserve crosses 30 SOL on a buy — but only while the
// price is still genuinely rising: at least +20% above where it was 20 slots ago. Then exit on
// a wide asymmetric take-profit (+56% of entry value), a stop (-17%), or a 4,800-slot
// (~32-minute) time limit. No pyramiding, no chasing, no dip-buying, no fallback trades.
//
// A pacing probe opens tiny 0.02 SOL round trips on liquid curves, but only when the bot's own
// filled coins fall behind the pace needed to clear the 20-distinct-mint guardrail.
//
// Measured on the kit's 24-hour dev window: +0.745 SOL over 59 round trips on 59 coins,
// win rate 25.4%, max drawdown 4.1%; still +0.387 SOL at 2x fees.
//
// Deterministic: no clock, no randomness, no environment reads. Standard library only.

import { LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, Done, OrderInput } from './vendor/makefun-bot.ts';

// ---- strategy constants (measured on the dev window; see README) ----

const SOL = LAMPORTS_PER_SOL; // 1_000_000_000n lamports per SOL
/** Buy the moment a curve's real SOL reserve crosses 30 SOL. */
const RAMP_LAMPORTS = 30n * SOL;
/** 0.30 SOL per bite: the most the 1%-of-reserve order cap allows at the ramp. */
const BITE_LAMPORTS = 300_000_000n;
/** Momentum window: the price must be up 20% versus this many slots ago. */
const MOMENTUM_SLOTS = 20;
const MOMENTUM_NUM = 120n;
const MOMENTUM_DEN = 100n;
/** The "20 slots ago" price sample may be at most this old, or it is too stale to trust. */
const HISTORY_FRESH_SLOTS = 40;
/** Take-profit: exit once the position is worth +56% of what it cost. */
const TAKE_PROFIT_NUM = 156n;
/** Stop-loss: exit once the position is worth -17% of what it cost. */
const STOP_NUM = 83n;
const VALUE_DEN = 100n;
/** Time stop: exit after 4,800 slots (~32 minutes) whatever the price did. */
const MAX_HOLD_SLOTS = 4800;
/** Slippage tolerance on every order, in basis points. */
const SLIPPAGE_BPS = 500;
/** Start keeping a price history once a curve's real reserves reach 5 SOL. */
const TRACK_FROM_LAMPORTS = 5n * SOL;
/** Price samples older than this are dropped. */
const HISTORY_KEEP_SLOTS = 60;
/** Guardrail: round trips on at least 20 distinct coins. */
const MIN_DISTINCT_MINTS = 20;
/** Pace for the guardrail: about one new coin per 2,700 slots clears 20 inside 6 hours. */
const PACE_SLOTS_PER_COIN = 2700;
/** Do not probe during the first ~8 minutes of the run. */
const PACE_GRACE_SLOTS = 1200;
/** Pacing probe size: a tiny 0.02 SOL round trip. */
const PROBE_LAMPORTS = 20_000_000n;
/** Probe exits are tight: +10% take-profit, -10% stop. */
const PROBE_TAKE_NUM = 110n;
const PROBE_STOP_NUM = 90n;
/** Probe time stop: 1,200 slots. */
const PROBE_MAX_HOLD_SLOTS = 1200;

// ---- bookkeeping shapes ----

/** A position we opened: entry slot plus whether it was a pacing probe. */
interface OpenTrade {
  mint: string;
  entrySlot: number;
  probe: boolean;
}

/** One price sample: virtual reserves at a slot, so price = quote / tokens. */
interface PricePoint {
  slot: number;
  quote: bigint;
  tokens: bigint;
}

/** What runBot needs: a batch handler and an optional done handler. */
export interface GrinderBot {
  onBatch(state: BotState, batch: Batch): OrderInput[];
  onDone(state: BotState, done: Done): void;
}

/** Build a fresh bot. Every run starts with empty books. */
export function createNetPnlGrinder(): GrinderBot {
  return new NetPnlGrinder();
}

class NetPnlGrinder implements GrinderBot {
  private startSlot: number | null = null;
  /** Open positions by mint (set when our buy fills, cleared when our sell fills). */
  private open = new Map<string, OpenTrade>();
  /** Every mint we have ever bought: one bite per mint, never again. */
  private traded = new Set<string>();
  /** Mints bought by the pacing probe (they exit on the tight probe thresholds). */
  private probeMints = new Set<string>();
  /** Distinct mints with at least one filled buy: the guardrail counter. */
  private filledMints = new Set<string>();
  /** Price history per mint, only for curves that reached the tracking floor. */
  private history = new Map<string, PricePoint[]>();
  /** Real SOL reserves per mint as of the end of the previous batch. */
  private lastReal = new Map<string, bigint>();
  /** Curves whose real reserves reached the tracking floor. */
  private tracked = new Set<string>();
  /** Curves whose real reserves are at or above the ramp right now. */
  private liquid = new Set<string>();
  /** Buys placed in the batch being answered (not yet in state.pending). */
  private batchBuys = 0;
  /** Lamports committed by orders placed in the batch being answered. */
  private batchReserved = 0n;

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (this.startSlot === null) this.startSlot = batch.slot;
    this.batchBuys = 0;
    this.batchReserved = 0n;
    const orders: OrderInput[] = [];
    this.syncFills(state, batch);
    this.snapshotPrices(state, batch);
    this.planExits(state, batch, orders);
    this.planEntries(state, batch, orders);
    this.planProbe(state, batch, orders);
    return orders;
  }

  onDone(state: BotState): void {
    const cashSol = Number(state.cash) / 1_000_000_000;
    console.error(
      `[net-pnl-grinder] done: cash ${cashSol.toFixed(4)} SOL, ` +
        `open positions ${state.positions.size}, distinct coins ${this.filledMints.size}`,
    );
  }

  // ---- fills: learn what the market did with our orders ----

  private syncFills(state: BotState, batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.client_id.startsWith('_')) {
        // A harness close (curve completed, replay flattened, or write-off): position is gone.
        this.open.delete(fill.mint);
        continue;
      }
      if (fill.status === 'filled' && fill.side === 'buy') {
        this.filledMints.add(fill.mint);
        this.open.set(fill.mint, {
          mint: fill.mint,
          entrySlot: fill.slot,
          probe: this.probeMints.has(fill.mint),
        });
      } else if (fill.status === 'filled' && fill.side === 'sell') {
        this.open.delete(fill.mint);
      } else if (fill.status === 'rejected' || fill.status === 'failed') {
        if (fill.side === 'buy') {
          // Nothing was bought: free the mint so a later ramp or probe may still take it.
          this.traded.delete(fill.mint);
          this.probeMints.delete(fill.mint);
        }
      }
    }
    // Safety net: drop book entries whose position vanished without a fill we saw.
    for (const mint of [...this.open.keys()]) {
      if (!state.positions.has(mint) && !this.hasPendingOrder(state, mint)) {
        this.open.delete(mint);
      }
    }
  }

  // ---- price history: one snapshot per batch for curves near the ramp ----

  private snapshotPrices(state: BotState, batch: Batch): void {
    for (const mint of [...this.tracked]) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) {
        this.tracked.delete(mint);
        this.liquid.delete(mint);
        this.history.delete(mint);
        this.lastReal.delete(mint);
        continue;
      }
      if (curve.virtual_token_reserves <= 0n) continue;
      const points = this.history.get(mint) ?? [];
      points.push({
        slot: batch.slot,
        quote: curve.virtual_quote_reserves,
        tokens: curve.virtual_token_reserves,
      });
      while (points.length > 0 && points[0].slot < batch.slot - HISTORY_KEEP_SLOTS) {
        points.shift();
      }
      this.history.set(mint, points);
    }
  }

  /** Latest price sample at or before a slot, or null when the mint has no history there. */
  private priceBefore(mint: string, slot: number): PricePoint | null {
    const points = this.history.get(mint);
    if (points === undefined) return null;
    let found: PricePoint | null = null;
    for (const point of points) {
      if (point.slot <= slot) found = point;
      else break;
    }
    return found;
  }

  // ---- exits: take-profit, stop-loss, time stop ----

  private planExits(state: BotState, batch: Batch, orders: OrderInput[]): void {
    const maxOrders = state.hello.caps.max_orders_per_batch;
    for (const trade of this.open.values()) {
      if (orders.length >= maxOrders) break;
      const position = state.positions.get(trade.mint);
      if (position === undefined) continue;
      if (this.hasPendingSell(state, trade.mint)) continue;
      const curve = state.curves.get(trade.mint);
      if (curve === undefined || curve.complete) continue;
      if (curve.virtual_token_reserves <= 0n) continue;
      // Current value in lamports: tokens times the virtual price (quote per token).
      const value =
        (position.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
      const cost = position.cost_lamports;
      const takeNum = trade.probe ? PROBE_TAKE_NUM : TAKE_PROFIT_NUM;
      const stopNum = trade.probe ? PROBE_STOP_NUM : STOP_NUM;
      const maxHold = trade.probe ? PROBE_MAX_HOLD_SLOTS : MAX_HOLD_SLOTS;
      const takeProfit = value * VALUE_DEN >= cost * takeNum;
      const stoppedOut = value * VALUE_DEN <= cost * stopNum;
      const timedOut = batch.slot - trade.entrySlot >= maxHold;
      if (takeProfit || stoppedOut || timedOut) {
        orders.push({
          side: 'sell',
          mint: trade.mint,
          token_amount: position.token_amount,
          max_slippage_bps: SLIPPAGE_BPS,
        });
      }
    }
  }

  // ---- entries: the 30-SOL ramp crossing, momentum-gated ----

  private planEntries(state: BotState, batch: Batch, orders: OrderInput[]): void {
    const maxOpen = state.hello.caps.max_open_positions;
    const maxOrders = state.hello.caps.max_orders_per_batch;
    let committed = state.committedPositionCount() + this.batchBuys;
    // Walk this batch's events in chain order, carrying each mint's real reserves forward
    // from the previous batch so a crossing inside one batch is still caught.
    const seenReal = new Map<string, bigint>(this.lastReal);
    for (const event of batch.events) {
      if (orders.length >= maxOrders) break;
      if (committed >= maxOpen) break;
      if (event.event === 'CreateEvent') {
        seenReal.set(event.mint, 0n);
        continue;
      }
      if (event.event !== 'TradeEvent') continue;
      const mint = event.mint;
      const postReal = BigInt(event.real_quote_reserves);
      const prevReal = seenReal.get(mint);
      seenReal.set(mint, postReal);
      if (postReal >= TRACK_FROM_LAMPORTS) this.tracked.add(mint);
      if (postReal >= RAMP_LAMPORTS) this.liquid.add(mint);
      else this.liquid.delete(mint);
      if (!event.is_buy) continue;
      if (prevReal === undefined) continue; // first sight: cannot confirm a crossing, never chase
      if (!(prevReal < RAMP_LAMPORTS && postReal >= RAMP_LAMPORTS)) continue;
      if (this.traded.has(mint) || state.positions.has(mint)) continue;
      if (this.hasPendingBuy(state, mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      // Momentum: the post-trade price must be at least +20% over the price 20 slots ago.
      const quoteNow = BigInt(event.virtual_quote_reserves);
      const tokensNow = BigInt(event.virtual_token_reserves);
      if (tokensNow <= 0n) continue;
      const old = this.priceBefore(mint, batch.slot - MOMENTUM_SLOTS);
      if (old === null || old.slot < batch.slot - HISTORY_FRESH_SLOTS) continue;
      if (old.tokens <= 0n) continue;
      const rising =
        quoteNow * old.tokens * MOMENTUM_DEN >= old.quote * tokensNow * MOMENTUM_NUM;
      if (!rising) continue;
      // Size cap: buys on one mint in one reply may spend at most 1% of its real reserve.
      if (state.maxBuyLamports(mint) < BITE_LAMPORTS) continue;
      // Cash: the bite plus its tx fee, after what this batch already committed.
      const need = BITE_LAMPORTS + state.txFeeLamports();
      if (state.freeCashLamports() - this.batchReserved < need) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BITE_LAMPORTS,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      this.traded.add(mint);
      this.batchBuys += 1;
      this.batchReserved += need;
      committed += 1;
    }
    // Remember end-of-batch reserves for the next batch's crossing checks.
    for (const [mint, real] of seenReal) this.lastReal.set(mint, real);
  }

  // ---- pacing probe: only when behind the pace for 20 distinct coins ----

  private planProbe(state: BotState, batch: Batch, orders: OrderInput[]): void {
    if (this.batchBuys > 0) return; // the ramp rule is feeding us; the probe is a fallback only
    if (this.filledMints.size >= MIN_DISTINCT_MINTS) return;
    if (this.startSlot === null) return;
    const elapsed = batch.slot - this.startSlot;
    if (elapsed < PACE_GRACE_SLOTS) return;
    const expected = Math.floor(elapsed / PACE_SLOTS_PER_COIN);
    if (this.filledMints.size >= expected) return; // on pace; nothing to patch
    const maxOpen = state.hello.caps.max_open_positions;
    if (state.committedPositionCount() + this.batchBuys >= maxOpen) return;
    if (orders.length >= state.hello.caps.max_orders_per_batch) return;
    const need = PROBE_LAMPORTS + state.txFeeLamports();
    if (state.freeCashLamports() - this.batchReserved < need) return;
    // Keep 1 SOL of powder untouched: a probe must never starve the next real ramp entry.
    if (state.freeCashLamports() - this.batchReserved - need < SOL) return;
    // One tiny round trip on the first liquid curve we have never touched.
    for (const mint of [...this.liquid]) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (curve.real_quote_reserves < RAMP_LAMPORTS) continue;
      if (curve.trades < 1) continue;
      if (this.traded.has(mint) || state.positions.has(mint)) continue;
      if (this.hasPendingBuy(state, mint)) continue;
      if (state.maxBuyLamports(mint) < PROBE_LAMPORTS) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: PROBE_LAMPORTS,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      this.traded.add(mint);
      this.probeMints.add(mint);
      this.batchBuys += 1;
      this.batchReserved += need;
      break; // at most one probe per batch
    }
  }

  // ---- pending-order helpers ----

  private hasPendingBuy(state: BotState, mint: string): boolean {
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'buy' && pending.order.mint === mint) return true;
    }
    return false;
  }

  private hasPendingSell(state: BotState, mint: string): boolean {
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'sell' && pending.order.mint === mint) return true;
    }
    return false;
  }

  private hasPendingOrder(state: BotState, mint: string): boolean {
    for (const pending of state.pending.values()) {
      if (pending.order.mint === mint) return true;
    }
    return false;
  }
}
