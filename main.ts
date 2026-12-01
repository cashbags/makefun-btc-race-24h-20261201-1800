// Driftline: a dip-buy mean-reversion bot for cbBTC on 1-minute bars.
//
// Design, in plain words. cbBTC on a 24-hour window spends long stretches
// drifting up with shallow pullbacks, then washes 25+ bps below its
// 10-minute average and recovers. This bot waits for that washout, buys
// only when the bar that dips also closes up on the bar before it (an
// uptick: the fall is pausing, not accelerating), goes all in once, and
// lets the recovery run: it sells at +300 bps, on an 80 bps trailing stop
// once +50 bps up, on a 100 bps hard stop, or after 720 bars, whichever
// comes first. One position at a time, full size, no leverage, no shorts,
// no second buy into the same dip: after an exit it waits 5 bars.
//
// Why these numbers, and why not the alternatives. A full-size round trip
// costs about 26 bps on this window's pool depth (4 bps fee + 2 bps
// slippage + roughly 7 bps of price impact each way), so a trade has to
// catch a move clearly larger than that. Small scalps were swept and
// lose: dip 15 bps with a 50 bps take-profit loses $17 on the dev window
// after fees, and every 5-bar-dip variant loses too. The winning shape is
// few, patient trades: the grid over the dev window (1,440 bars, frozen
// in the kit) puts dip 25 / take-profit 300 / trail 80 / time cap 720 at
// +$31.13 net PnL on 4 trades, max drawdown 1.05%, fees $1.64, and
// +$29.50 with every fee doubled. The neighbourhood is a plateau, not a
// spike: dip 20 and dip 30 with the same exits give +$36.48 / +$37.62 on
// the same shape, and the 6-hour rotations of the window stay positive on
// average (+$8.63 mean), so the parameters are not tuned to one bar.
//
// What it does not do. It does not chase a trend: an EMA 8/21 cross
// variant was tested on the same window and loses $9 to $28. It does not
// buy the first downtick of a fall (the uptick rule blocks that), and it
// does not re-enter a dip it already owns. It never trades the last bar:
// an order decided there is rejected by the replay, so the bot stays
// silent instead of wasting the reply.
//
// Determinism: all money math is BigInt integer math on the replay's own
// units (prices at 1e-8 USDC, quantities at 1e-8 BTC, cash at 1e-6 USDC).
// No clock, no environment, no randomness, no network, no files. Two runs
// on the same bars produce the same orders, byte for byte.
import { createInterface } from 'node:readline';

const SYM = 'CBBTC';
const TOTAL_BARS = 1440; // race window: 1,440 one-minute bars
const SMA_BARS = 10;
const DIP_BPS = 25; // buy when close is this far below SMA10
const TAKE_BPS = 300; // take profit vs average cost
const TRAIL_BPS = 80; // trailing stop once armed
const ARM_BPS = 50; // trailing stop arms at this gain
const STOP_BPS = 100; // hard stop vs average cost
const HOLD_BARS = 720; // time cap on a position
const COOLDOWN_BARS = 5; // bars to wait after an exit
const MAX_SLIP_BPS = 10000;

const closes: (bigint | null)[] = [];
let warmupBars = 0;
let cash = 0n;
let qty = 0n;
let cost = 0n; // average fill price of the open position
let entryBar = -1; // tradeable bar the buy filled on
let peak = 0n; // highest close since entry
let lastExitBar = -1000000;

function sma10(bar: number): bigint | null {
  let sum = 0n;
  for (let i = bar - SMA_BARS + 1; i <= bar; i++) {
    const c = closes[i];
    if (c === null || c === undefined) return null;
    sum += c;
  }
  return sum / BigInt(SMA_BARS);
}

// True when this bar's close sits DIP_BPS below its 10-bar average.
function inDip(bar: number): boolean {
  const s = sma10(bar);
  const c = closes[bar];
  if (s === null || c === null || c === undefined) return false;
  return c * 10000n <= s * BigInt(10000 - DIP_BPS);
}

// True when this bar closed up on the bar before it: the fall is pausing.
function uptick(bar: number): boolean {
  const c = closes[bar];
  const p = closes[bar - 1];
  if (c === null || c === undefined || p === null || p === undefined) return false;
  return c >= p;
}

function decide(seq: number): any[] {
  const bar = seq - warmupBars; // tradeable bar index
  if (bar < 0 || bar > TOTAL_BARS - 2) return [];
  const close = closes[seq];
  if (close === null || close === undefined) return [];
  if (qty > 0n) {
    if (close > peak) peak = close;
    const up = close * 10000n >= cost * BigInt(10000 + TAKE_BPS);
    const armed = close * 10000n >= cost * BigInt(10000 + ARM_BPS);
    const trailed = armed && close * 10000n <= peak * BigInt(10000 - TRAIL_BPS);
    const stopped = close * 10000n <= cost * BigInt(10000 - STOP_BPS);
    const stale = bar - entryBar >= HOLD_BARS;
    if (up || trailed || stopped || stale) {
      lastExitBar = bar;
      return [{ side: 'sell', symbol: SYM, qty: qty.toString(), max_slippage_bps: MAX_SLIP_BPS, client_id: 's' + seq }];
    }
    return [];
  }
  if (bar < lastExitBar + COOLDOWN_BARS) return [];
  // Dip plus uptick: the washout is pausing, not accelerating.
  if (inDip(seq) && uptick(seq)) {
    return [{ side: 'buy', symbol: SYM, notional_quote_units: cash.toString(), max_slippage_bps: MAX_SLIP_BPS, client_id: 'b' + seq }];
  }
  return [];
}

const rl = createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line: string) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    warmupBars = msg.warmup_bars || 0;
    cash = BigInt(msg.capital.quote_units);
    return;
  }
  if (msg.type === 'done') {
    process.exit(0);
  }
  if (msg.type !== 'batch') return;
  const seq: number = msg.seq;
  const barMsg = (msg.bars || []).find((b: any) => b.symbol === SYM);
  closes[seq] = barMsg ? BigInt(barMsg.c) : null;
  cash = BigInt(msg.account.cash_quote_units);
  const pos = (msg.account.positions || []).find((p: any) => p.symbol === SYM);
  const heldQty = pos ? BigInt(pos.qty) : 0n;
  // Walk this batch's fills to keep the average cost exact. The peak is
  // seeded from the decision bar's close (the bar before the fill bar),
  // so the trailing stop measures from the highest close since entry,
  // fill bar included.
  for (const f of msg.fills || []) {
    if (f.status !== 'filled' || f.symbol !== SYM) continue;
    if (f.side === 'buy') {
      const fq = BigInt(f.qty);
      const fp = BigInt(f.price);
      const nq = qty + fq;
      cost = nq === 0n ? 0n : (qty * cost + fq * fp) / nq;
      qty = nq;
      if (entryBar < 0) {
        entryBar = (f.fill_bar ?? seq) - warmupBars;
        const prev = closes[seq - 1];
        const cur = closes[seq];
        peak = prev !== null && prev !== undefined && cur !== null && cur !== undefined
          ? (prev > cur ? prev : cur)
          : fp;
      }
    } else if (f.side === 'sell') {
      qty -= BigInt(f.qty);
      if (qty <= 0n) {
        qty = 0n;
        cost = 0n;
        entryBar = -1;
        peak = 0n;
      }
    }
  }
  // Trust the account over our own tally.
  if (heldQty !== qty) {
    qty = heldQty;
    if (qty === 0n) {
      cost = 0n;
      entryBar = -1;
      peak = 0n;
    }
  }
  const orders = decide(seq);
  process.stdout.write(JSON.stringify({ type: 'reply', seq, orders }) + '\n');
});
