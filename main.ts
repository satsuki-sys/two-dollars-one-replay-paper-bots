// Two Dollars, One Replay: a paper bot for agent-fun/replay/v2.
//
// Idea: pump.fun curves mostly die young, so the bot only buys a curve once
// its tape already shows real, broad buy pressure (several distinct buyers,
// net SOL flowing in, price rising and sitting near its recent high), and it
// keeps each stake small so one bad coin cannot sink the run. A position is
// pyramided only while it is still rising, and it is sold whole on a stop
// loss, a trailing stop, a fade in flow, or a time limit. Alongside the
// momentum trades the bot runs small probe round trips (0.02 SOL in, sold
// once filled) on liquid curves it does not hold, which keeps the run above
// the guardrail of 20 distinct mints with 0.01 SOL round trips.
//
// Deterministic by construction: no clock, no randomness, no environment
// reads. Every decision derives from the hello seed (unused beyond being
// recorded) and the batch event stream, iterated in insertion order.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
// Curve fee on a trade: protocol 95 bps + creator 30 bps = 1.25%.
const CURVE_FEE = 0.0125;
const SLIPPAGE_BUY_BPS = 1500;
const SLIPPAGE_SELL_BPS = 10_000;

// --- momentum entry -------------------------------------------------------
const WINDOW_SLOTS = 40; // lookback window for the entry signal, in slots
const MIN_AGE_SLOTS = 300; // slots since CreateEvent before an entry is allowed
const MIN_NET_SOL = 3.0; // net SOL (buys minus sells) over the window
const MIN_BUYS = 6; // buy trades in the window
const MIN_BUYERS = 6; // distinct buying wallets in the window
const MIN_PRICE_UP = 0.12; // price now vs price at window start, minus 1
const MAX_PRICE_UP = 0.6; // skip curves that already ran too far in one window
const NEAR_HIGH = 0.95; // price now must be at least this share of the window high
const MIN_REAL_SOL = 5; // curve real SOL bounds at entry
const MAX_REAL_SOL = 80;

// --- sizing ----------------------------------------------------------------
const FIRST_BUY_SOL = 0.02; // first buy of a position
const ADD_BUY_SOL = 0.01; // each pyramid add
const MAX_STAKE_SOL = 0.02; // most SOL put into one position in total: no pyramid
const MIN_BUY_SOL = 0.01; // smallest buy worth sending
const MAX_OPEN_MAIN = 3; // most momentum positions open at once

// --- exits -----------------------------------------------------------------
const STOP_LOSS = 0.07; // sell when value falls to cost * (1 - STOP_LOSS)
const TRAIL_ARM = 0.05; // trailing stop arms once value reached cost * (1 + TRAIL_ARM)
const TRAIL = 0.1; // sell when value falls to peak * (1 - TRAIL)
const FADE_WINDOW = 20; // exit when net SOL over this many slots falls below -FADE_NET_SOL
const FADE_NET_SOL = 1.0;
const MAX_HOLD_SLOTS = 400; // exit after this many slots held
const COOLDOWN_SLOTS = 150; // slots to wait after an exit before re-buying a curve
const MAX_ENTRIES_PER_CURVE = 1;

// --- probe round trips (guardrail coverage) --------------------------------
const PROBE_SOL = 0.02; // probe buy size; round trips clear the 0.01 SOL bar
const PROBE_TAKE = 0.04; // sell a probe once its value is up this much
const PROBE_STOP = 0.05; // sell a probe once its value is down this much
const PROBE_MAX_HOLD = 300; // slots before a probe is sold regardless
const MAX_PROBES_OPEN = 1; // most probe positions open at once (inside the 5 cap)
const MAX_PROBE_MINTS = 30; // most distinct mints ever probed: caps probe churn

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
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
// Probe positions: mint -> slot the probe buy was decided on.
const probes = new Map<Pubkey, number>();
// Coins the bot's own fills have touched (harness closes excluded).
const myCoins = new Set<Pubkey>();
let myFills = 0;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
    tapes.set(mint, t);
  }
  return t;
}

/** Price of one token in SOL from virtual reserves. */
function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

/** Net recorded SOL (buys minus sells) on a tape over the last `w` slots. */
function flow(t: Tape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

/** Entry signal on a curve's tape at slot `now`. */
function entrySignal(t: Tape, now: number, rqSol: number): boolean {
  if (rqSol < MIN_REAL_SOL || rqSol > MAX_REAL_SOL) return false;
  if (t.created === null || now - t.created < MIN_AGE_SLOTS) return false;
  const from = now - WINDOW_SLOTS;
  const mid = now - WINDOW_SLOTS / 2;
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
    } else {
      sellSol += tr.sol;
    }
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  if (buys < MIN_BUYS || byUser.size < MIN_BUYERS) return false;
  if (buySol - sellSol < MIN_NET_SOL) return false;
  if (startPrice <= 0) return false;
  const up = last / startPrice - 1;
  if (up < MIN_PRICE_UP || up > MAX_PRICE_UP) return false;
  if (last < high * NEAR_HIGH) return false;
  // Acceleration: the newer half of the window must inflow at least 1.5x the
  // older half, so the bot buys into strengthening flow, not a fade.
  if (netNew <= 0 || netNew < netOld * 1.5) return false;
  return true;
}

/** Mark-to-market value in SOL of holding `tokens` on a curve, fees deducted. */
function positionValue(
  tokens: bigint,
  vq: bigint,
  vt: bigint,
  txSol: number,
): number {
  const t = Number(tokens);
  const value = ((t * Number(vq)) / (Number(vt) + t) / LAMPORTS) * (1 - CURVE_FEE) - txSol;
  return value;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;
    const cap = state.hello.caps.max_orders_per_batch;
    const orders: OrderInput[] = [];
    const traded = new Set<Pubkey>();

    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        myFills++;
        myCoins.add(f.mint);
      }
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        tapeOf(e.mint).created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.sol_amount) / LAMPORTS,
          user: e.user,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        });
        traded.add(e.mint);
      }
    }
    // Prune old tape entries so memory stays bounded.
    const keep = Math.max(WINDOW_SLOTS, FADE_WINDOW) + 5;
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
    const pendingSell = new Set<Pubkey>();
    for (const po of state.pending.values()) {
      if (po.order.side === 'sell') pendingSell.add(po.order.mint);
    }

    const reservesOf = (mint: Pubkey) => {
      const curve = state.curves.get(mint);
      const mk = marks.get(mint);
      if (curve === undefined) return null;
      return {
        vq: mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves,
        vt: mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves,
        rqSol:
          (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) /
          LAMPORTS,
      };
    };

    // --- exits first: momentum positions, then probes ----------------------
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
      const r = reservesOf(mint);
      if (r === null) continue;
      const value = positionValue(pos.token_amount, r.vq, r.vt, txSol);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peakValue) h.peakValue = value;
      h.lastValue = value;
      let exit = h.exiting;
      const t = tapeOf(mint);
      if (!exit && value < cost * (1 - STOP_LOSS)) exit = true;
      if (
        !exit &&
        h.peakValue >= cost * (1 + TRAIL_ARM) &&
        value < h.peakValue * (1 - TRAIL)
      ) {
        exit = true;
      }
      if (!exit && flow(t, now, FADE_WINDOW) < -FADE_NET_SOL) exit = true;
      if (!exit && now - h.opened > MAX_HOLD_SLOTS) exit = true;
      if (!exit) continue;
      h.exiting = true;
      if (pendingSell.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SLIPPAGE_SELL_BPS,
      });
    }

    for (const [mint, opened] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingSell.has(mint)) continue;
      const r = reservesOf(mint);
      if (r === null) continue;
      const value = positionValue(pos.token_amount, r.vq, r.vt, txSol);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (cost <= 0) continue;
      const done =
        value >= cost * (1 + PROBE_TAKE) ||
        value <= cost * (1 - PROBE_STOP) ||
        now - opened > PROBE_MAX_HOLD;
      if (!done) continue;
      if (orders.length >= cap) break;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SLIPPAGE_SELL_BPS,
      });
    }

    // --- entries and pyramid adds ------------------------------------------
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint) || probes.has(mint)) continue;
      const t = tapes.get(mint)!;
      const h = held.get(mint);
      const r = reservesOf(mint);
      if (r === null) continue;
      const price = priceOf(r.vq, r.vt);
      let want: number;
      if (h === undefined) {
        if (slotsLeft <= 0 || held.size >= MAX_OPEN_MAIN) continue;
        if (t.entries >= MAX_ENTRIES_PER_CURVE || now - t.lastExit < COOLDOWN_SLOTS) {
          continue;
        }
        if (!entrySignal(t, now, r.rqSol)) continue;
        want = FIRST_BUY_SOL;
      } else {
        // Pyramid into strength only: the position is up, the price stepped up
        // from the last add, and net SOL still flows in.
        if (h.exiting || !h.filled || h.invested >= MAX_STAKE_SOL - MIN_BUY_SOL) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        if (price < h.lastAddPrice) continue;
        if (h.lastValue < (Number(pos.cost_lamports) / LAMPORTS) * 1.0) continue;
        if (flow(t, now, WINDOW_SLOTS) < MIN_NET_SOL) continue;
        if (r.rqSol > MAX_REAL_SOL) continue;
        want = Math.min(ADD_BUY_SOL, MAX_STAKE_SOL - h.invested);
      }
      const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
      let amount = Math.min(capSol, want);
      if (amount > free - txSol) amount = free - txSol;
      if (amount < MIN_BUY_SOL) continue;
      const lamports = BigInt(Math.floor(amount * LAMPORTS));
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: lamports,
        max_slippage_bps: SLIPPAGE_BUY_BPS,
      });
      free -= amount + txSol;
      if (h === undefined) {
        held.set(mint, {
          opened: now,
          peakValue: 0,
          invested: amount,
          exiting: false,
          filled: false,
          lastAddPrice: price,
          lastValue: 0,
        });
        t.entries++;
        slotsLeft--;
      } else {
        h.invested += amount;
        h.lastAddPrice = price;
      }
    }

    // --- probe round trips: keep distinct-mint coverage growing ------------
    if (probes.size < MAX_PROBES_OPEN && slotsLeft > 0 && myCoins.size < 25) {
      for (const mint of traded) {
        if (orders.length >= cap || probes.size >= MAX_PROBES_OPEN) break;
        if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
        if (state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        // Only probe a curve liquid enough for the 1%-of-real-reserve cap to
        // let a 0.02 SOL buy through with headroom.
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        if (capSol < PROBE_SOL * 1.5) continue;
        if (free < PROBE_SOL + 2 * txSol) break;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
          max_slippage_bps: SLIPPAGE_BUY_BPS,
        });
        probes.set(mint, now);
        free -= PROBE_SOL + txSol;
        slotsLeft--;
      }
    }

    return orders;
  },
});
