// cbBTC/USDC live-race bot, v2: anchored core + dip-recovery adds.
// Competition: btc-race-24h-20261201-1800 (make.fun, free 24h BTC race).
// Protocol: agent-fun/bars-replay/v1 through the vendored SDK shim.
//
// Design notes (v2, written after grading v1 on the dev window and replaying
// it on rising and falling windows):
//  - v1 waited hours for its first fill (dev: minute ~210; falling replay:
//    minute ~630) because every leg needed long EMA history plus a strict
//    regime filter. A race bot that sits in cash most of the day cannot reach
//    the paid zone, so v2 anchors a CORE position at the first tradable
//    5-minute close. Only a hard-crash guard (a fast drop in progress) may
//    defer that anchor, and then only until the first stabilising uptick.
//  - The rest of the cash is worked by the dip engine: it adds into a
//    stabilised dip, or on a fresh 15-minute EMA trend cross.
//  - Whipsaw control: the trailing stop reads 5-minute CLOSES, not lows, so
//    one wick cannot eject the position; the trend exit needs a minimum hold
//    plus a close below the slow EMA, so a cross that flips back within a
//    bar or two does not churn a round trip's ~26 bps of costs.
//  - Signals come only from 5/15-minute candles aggregated from the 1-minute
//    bars; long lookbacks are rolling aggregates of those small candles.
//  - Long-only, one position, deterministic: no clock, no network, no RNG.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const SLIPPAGE_BPS = 250;

// --- sizing ---
const CORE_FRACTION = 0.6; // anchor buys this share of the cash on hand
// --- crash guard for the anchor (rolling 1m closes) ---
const CRASH_LOOKBACK_MIN = 15; // minutes of 1m closes behind the anchor check
const CRASH_DROP = 0.015; // a >= 1.5% fall over that span defers the anchor
const CRASH_BAR5 = 0.012; // a single 5m candle down >= 1.2% also defers it
// --- trend leg (15m closes) ---
const EMA_FAST = 8;
const EMA_SLOW = 21;
const EMA_REGIME = 50;
// --- dip leg (15m closes) ---
const ROLLING_HIGH_BARS = 8; // rolling high over 8 x 15m bars (2h)
const DIP_PCT = 0.008; // episode opens at >= 0.8% below the rolling high
const DIP_CANCEL_PCT = 0.004; // episode dies when the dip shrinks under 0.4%
const DIP_STAB_BARS = 2; // episode low untouched for >= 2 bars of 15m
const DIP_REBOUND = 1.001; // close above episode low x 1.001
// --- exits ---
const TRAIL_PCT = 0.015; // trailing stop: 5m close 1.5% under the peak
const TREND_EXIT_MIN_HOLD = 4; // 15m bars before a trend cross may exit
const TIME_EXIT_BARS = 32; // 8h: a STALE position is recycled (see below)
const TIME_EXIT_STALE = 1.005; // stale = open profit under +0.5% at the check
const TIME_EXIT_HARD_BARS = 80; // 20h: hard cap on any single hold
const COOLDOWN_BARS = 2; // 30 min flat after an exit (2 x 15m)
const DD_GUARD_PCT = 0.09; // liquidate at 9% equity drawdown, then pause
const DD_PAUSE_BARS = 16; // 4h pause after a DD-guard liquidation
// --- idle bound: never sit flat for hours mid-window ---
const IDLE_CORE_BARS = 16; // 4h flat with no entry -> anchor a core again
// --- end window ---
const TOTAL_15M_BARS = 96;
const END_WINDOW_BARS = 12; // last 3h
const END_LOCK_PROFIT = 0.02; // lock a >= 2% open profit in the end window
const LAST_ENTRY_BAR = 90; // no fresh entries in the last ~1.5h

type Candle = { o: number; h: number; l: number; c: number };

function emaNext(prev: number, close: number, n: number): number {
  return prev + (2 / (n + 1)) * (close - prev);
}

interface State {
  priceScale: number;
  minute: number; // 1m bars folded in so far
  closes1m: number[]; // recent 1m closes, newest last (crash-guard window)
  cur5: Candle | null;
  cur15: Candle | null;
  prevClose5: number | null;
  bar15: number; // closed 15m candles so far
  closes15: number[];
  highs15: number[];
  emaFast: number | null;
  emaSlow: number | null;
  emaRegime: number | null;
  prevEmaFast: number | null;
  prevEmaSlow: number | null;
  // anchor bookkeeping
  anchorDone: boolean; // the opening core has been placed at least once
  crashDeferred: boolean; // anchor waiting for a stabilising uptick
  flatSinceBar15: number; // 15m bar at which the bot last became flat
  // dip episode
  episodeLow: number | null;
  episodeLowAge: number;
  // position
  entryPrice: number | null; // volume-weighted entry of the open position
  entryNotional: number; // quote raw units spent on the open position
  peak: number | null; // highest 5m close since entry
  entryBar15: number;
  added: boolean; // the reserve tranche is already in
  addPending: boolean; // the buy in flight is the reserve add, not an entry
  entries: number;
  pendingBuy: boolean;
  pendingSell: boolean;
  // guards
  lastExitBar15: number;
  equityPeak: number;
  ddPauseUntilBar15: number;
}

function freshState(): State {
  return {
    priceScale: 6,
    minute: 0,
    closes1m: [],
    cur5: null,
    cur15: null,
    prevClose5: null,
    bar15: 0,
    closes15: [],
    highs15: [],
    emaFast: null,
    emaSlow: null,
    emaRegime: null,
    prevEmaFast: null,
    prevEmaSlow: null,
    anchorDone: false,
    crashDeferred: false,
    flatSinceBar15: 0,
    episodeLow: null,
    episodeLowAge: 0,
    entryPrice: null,
    entryNotional: 0,
    peak: null,
    entryBar15: -1,
    added: false,
    addPending: false,
    entries: 0,
    pendingBuy: false,
    pendingSell: false,
    lastExitBar15: -100,
    equityPeak: 1000,
    ddPauseUntilBar15: -1,
  };
}

const S = freshState();

function priceOf(bar: { c: string }): number {
  return Number(BigInt(bar.c)) / 10 ** S.priceScale;
}

function holding(state: BarsState): boolean {
  const p = state.positions.get(SYMBOL);
  return p !== undefined && p.qty > 0n;
}

function heldQty(state: BarsState): bigint {
  return state.positions.get(SYMBOL)?.qty ?? 0n;
}

function buyOrder(state: BarsState, notional: bigint) {
  if (notional <= 0n) return null;
  return {
    side: 'buy' as const,
    symbol: SYMBOL,
    notional_quote_units: notional,
    max_slippage_bps: SLIPPAGE_BPS,
  };
}

function buyAllIn(state: BarsState) {
  return buyOrder(state, state.cash);
}

function buyCore(state: BarsState) {
  const core = (state.cash * BigInt(Math.round(CORE_FRACTION * 1000))) / 1000n;
  return buyOrder(state, core);
}

function sellOrder(state: BarsState) {
  const qty = heldQty(state);
  if (qty <= 0n) return null;
  return {
    side: 'sell' as const,
    symbol: SYMBOL,
    qty,
    max_slippage_bps: SLIPPAGE_BPS,
  };
}

/** Hard-crash check on the rolling 1m closes: a fast fall still in progress. */
function crashing(close5: Candle): boolean {
  const n = S.closes1m.length;
  if (n > CRASH_LOOKBACK_MIN) {
    const then = S.closes1m[n - 1 - CRASH_LOOKBACK_MIN];
    if (then > 0 && close5.c <= then * (1 - CRASH_DROP)) return true;
  }
  if (close5.o > 0 && close5.c <= close5.o * (1 - CRASH_BAR5)) return true;
  return false;
}

function entryBlocked(): boolean {
  if (S.bar15 > LAST_ENTRY_BAR) return true;
  if (S.bar15 - S.lastExitBar15 < COOLDOWN_BARS) return true;
  if (S.bar15 < S.ddPauseUntilBar15) return true;
  if (S.pendingBuy || S.pendingSell) return true;
  return false;
}

// --- 5m close: anchor placement, trailing stop, drawdown guard ---
function onFiveClose(state: BarsState, c: Candle) {
  const equityUsdc = Number(state.equity) / 1e6;
  if (equityUsdc > S.equityPeak) S.equityPeak = equityUsdc;

  if (holding(state)) {
    // The peak trails 5m CLOSES, not highs: a high is a momentary print, and
    // measuring the stop from it lets one tall wick plus an ordinary close
    // eject the position (on the dev window that cost the main run).
    if (S.peak === null) S.peak = c.c;
    if (c.c > S.peak) S.peak = c.c;
    // Drawdown guard first: it outranks the trailing stop.
    if (equityUsdc <= S.equityPeak * (1 - DD_GUARD_PCT)) {
      const o = sellOrder(state);
      if (o) {
        S.pendingSell = true;
        S.ddPauseUntilBar15 = S.bar15 + DD_PAUSE_BARS;
      }
      S.prevClose5 = c.c;
      return o;
    }
    // Trailing stop on the CLOSE: one wick through the level is not an exit.
    if (S.peak !== null && c.c <= S.peak * (1 - TRAIL_PCT)) {
      const o = sellOrder(state);
      if (o) S.pendingSell = true;
      S.prevClose5 = c.c;
      return o;
    }
    S.prevClose5 = c.c;
    return null;
  }

  // Flat: the anchor. The opening core goes in at the first 5m close unless
  // the market is falling hard right now; a deferred anchor goes in on the
  // first 5m close that rises (stabilisation), never mid-crash.
  if (!S.pendingBuy && !S.pendingSell && !entryBlocked()) {
    const idleLong = S.anchorDone && S.bar15 - S.flatSinceBar15 >= IDLE_CORE_BARS;
    if (!S.anchorDone || idleLong) {
      if (crashing(c)) {
        S.crashDeferred = true;
      } else if (!S.crashDeferred || (S.prevClose5 !== null && c.c > S.prevClose5)) {
        const o = buyCore(state);
        if (o) {
          S.pendingBuy = true;
          S.crashDeferred = false;
        }
        S.prevClose5 = c.c;
        return o;
      }
    }
  }
  S.prevClose5 = c.c;
  return null;
}

// --- 15m close: EMAs, dip episode, adds, full entries, slow exits ---
function onFifteenClose(state: BarsState, c: Candle) {
  S.bar15 += 1;
  S.closes15.push(c.c);
  S.highs15.push(c.h);
  if (S.closes15.length > 80) {
    S.closes15.shift();
    S.highs15.shift();
  }

  S.prevEmaFast = S.emaFast;
  S.prevEmaSlow = S.emaSlow;
  if (S.emaFast === null) {
    S.emaFast = c.c;
    S.emaSlow = c.c;
    S.emaRegime = c.c;
  } else {
    S.emaFast = emaNext(S.emaFast, c.c, EMA_FAST);
    S.emaSlow = emaNext(S.emaSlow, c.c, EMA_SLOW);
    S.emaRegime = emaNext(S.emaRegime as number, c.c, EMA_REGIME);
  }

  if (!holding(state)) {
    const equityUsdc = Number(state.equity) / 1e6;
    if (equityUsdc > S.equityPeak) S.equityPeak = equityUsdc;
  }

  const crossedUp =
    S.prevEmaFast !== null &&
    S.prevEmaSlow !== null &&
    S.prevEmaFast <= S.prevEmaSlow &&
    (S.emaFast as number) > (S.emaSlow as number);
  const crossedDown =
    S.prevEmaFast !== null &&
    S.prevEmaSlow !== null &&
    S.prevEmaFast >= S.prevEmaSlow &&
    (S.emaFast as number) < (S.emaSlow as number);

  // ---- exits while holding ----
  if (holding(state) && !S.pendingSell) {
    // Trend exit: needs a minimum hold and a close under the slow EMA, so a
    // cross that snaps straight back cannot whipsaw the position out.
    if (
      crossedDown &&
      S.entryBar15 >= 0 &&
      S.bar15 - S.entryBar15 >= TREND_EXIT_MIN_HOLD &&
      c.c < (S.emaSlow as number)
    ) {
      const o = sellOrder(state);
      if (o) S.pendingSell = true;
      return o;
    }
    // Time exit: its job is to recycle a position that is going nowhere, not
    // to amputate one that is working. At 8h it fires only when the position
    // is stale (under +0.5%); a hard cap at 20h exits whatever is still held.
    if (S.entryBar15 >= 0 && S.entryPrice !== null) {
      const held = S.bar15 - S.entryBar15;
      const stale = c.c < S.entryPrice * TIME_EXIT_STALE;
      if ((held >= TIME_EXIT_BARS && stale) || held >= TIME_EXIT_HARD_BARS) {
        const o = sellOrder(state);
        if (o) S.pendingSell = true;
        return o;
      }
    }
    if (
      S.bar15 >= TOTAL_15M_BARS - END_WINDOW_BARS &&
      S.entryPrice !== null &&
      c.c >= S.entryPrice * (1 + END_LOCK_PROFIT)
    ) {
      const o = sellOrder(state);
      if (o) S.pendingSell = true;
      return o;
    }
  }

  // ---- dip episode tracking (runs flat or holding: it feeds both) ----
  const n = S.closes15.length;
  const prevClose = n >= 2 ? S.closes15[n - 2] : null;
  let dipReady = false;
  if (n >= ROLLING_HIGH_BARS && prevClose !== null) {
    const rollingHigh = Math.max(...S.highs15.slice(-ROLLING_HIGH_BARS));
    const dip = (rollingHigh - c.c) / rollingHigh;
    if (S.episodeLow === null) {
      if (dip >= DIP_PCT) {
        S.episodeLow = c.c;
        S.episodeLowAge = 0;
      }
    } else if (dip < DIP_CANCEL_PCT) {
      S.episodeLow = null;
      S.episodeLowAge = 0;
    } else {
      if (c.c < S.episodeLow) {
        S.episodeLow = c.c;
        S.episodeLowAge = 0;
      } else {
        S.episodeLowAge += 1;
      }
      // Regime for the dip engine: above the slow regime EMA, or the fast
      // EMA itself turning up (a bounce strong enough to lift EMA(8)). A
      // stricter flat-entry filter was measured and rejected: it cost the
      // rising window a third of its profit and did not help the falling
      // one, whose losses are the anchor's, not the dip leg's.
      const regimeOk =
        (S.emaRegime !== null && c.c > S.emaRegime) ||
        (S.prevEmaFast !== null && (S.emaFast as number) > S.prevEmaFast);
      dipReady =
        S.episodeLowAge >= DIP_STAB_BARS &&
        c.c > prevClose &&
        c.c > S.episodeLow * DIP_REBOUND &&
        regimeOk;
    }
  }

  if (S.pendingBuy || S.pendingSell) return null;

  // ---- adds while holding the core only ----
  if (holding(state)) {
    if (!S.added && S.bar15 <= LAST_ENTRY_BAR) {
      if (dipReady || crossedUp) {
        const o = buyAllIn(state);
        if (o) {
          S.pendingBuy = true;
          S.addPending = true;
          S.episodeLow = null;
          S.episodeLowAge = 0;
        }
        return o;
      }
    }
    return null;
  }

  // ---- full entries while flat ----
  if (entryBlocked()) return null;
  if (crossedUp) {
    const o = buyAllIn(state);
    if (o) S.pendingBuy = true;
    return o;
  }
  if (dipReady) {
    const o = buyAllIn(state);
    if (o) {
      S.pendingBuy = true;
      S.episodeLow = null;
      S.episodeLowAge = 0;
    }
    return o;
  }
  return null;
}

await runBars({
  onHello(state: BarsState) {
    const sym = state.symbols.get(SYMBOL);
    if (sym !== undefined) S.priceScale = sym.price_scale;
    S.equityPeak = Number(state.equity) / 1e6;
  },
  onBatch(state: BarsState, batch: Batch) {
    if (state.warmingUp) return [];

    // Fills first: they settle the orders decided on the previous batch.
    for (const f of batch.fills) {
      if (f.symbol !== SYMBOL) continue;
      if (f.side === 'buy' && f.status === 'filled') {
        S.pendingBuy = false;
        S.entries += 1;
        S.anchorDone = true;
        const fillPrice = Number(BigInt(f.price)) / 10 ** S.priceScale;
        const notional = Number(BigInt(f.notional_quote_units));
        // Volume-weighted entry across the anchor and any add.
        if (S.entryPrice === null || S.entryNotional === 0) {
          S.entryPrice = fillPrice;
          S.entryNotional = notional;
          S.peak = fillPrice;
          S.entryBar15 = S.bar15;
          S.added = S.addPending;
        } else {
          S.entryPrice =
            (S.entryPrice * S.entryNotional + fillPrice * notional) /
            (S.entryNotional + notional);
          S.entryNotional += notional;
          S.added = true;
        }
        S.addPending = false;
        S.episodeLow = null;
        S.episodeLowAge = 0;
      } else if (f.side === 'buy' && f.status === 'rejected') {
        S.pendingBuy = false;
        S.addPending = false;
      } else if (f.side === 'sell' && f.status === 'filled') {
        S.pendingSell = false;
        S.entryPrice = null;
        S.entryNotional = 0;
        S.peak = null;
        S.entryBar15 = -1;
        S.added = false;
        S.lastExitBar15 = S.bar15;
        S.flatSinceBar15 = S.bar15;
      } else if (f.side === 'sell' && f.status === 'rejected') {
        S.pendingSell = false;
      }
    }

    const orders: Array<ReturnType<typeof buyAllIn> | ReturnType<typeof sellOrder>> = [];
    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      const p = priceOf(bar);
      S.minute += 1;
      S.closes1m.push(p);
      if (S.closes1m.length > 64) S.closes1m.shift();

      if (S.cur5 === null) S.cur5 = { o: p, h: p, l: p, c: p };
      else {
        if (p > S.cur5.h) S.cur5.h = p;
        if (p < S.cur5.l) S.cur5.l = p;
        S.cur5.c = p;
      }
      if (S.cur15 === null) S.cur15 = { o: p, h: p, l: p, c: p };
      else {
        if (p > S.cur15.h) S.cur15.h = p;
        if (p < S.cur15.l) S.cur15.l = p;
        S.cur15.c = p;
      }

      if (S.minute % 5 === 0 && S.cur5 !== null) {
        const closed5 = S.cur5;
        S.cur5 = null;
        const o = onFiveClose(state, closed5);
        if (o) orders.push(o);
      }
      if (S.minute % 15 === 0 && S.cur15 !== null) {
        const closed15 = S.cur15;
        S.cur15 = null;
        if (!S.pendingSell) {
          const o = onFifteenClose(state, closed15);
          if (o) orders.push(o);
        } else {
          onFifteenClose(state, closed15);
        }
      }
    }
    return orders.filter((o) => o !== null);
  },
});
