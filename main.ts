// Driftline: a dip-buy mean-reversion bot for cbBTC on 1-minute bars.
// Buy when the close is 25+ bps below its 10-bar average on a bar that
// also closes up on the bar before it (the fall is pausing), all in once;
// sell at +300 bps, on an 80 bps trailing stop once +50 bps up, on a 100
// bps hard stop, or after 720 bars. One position at a time, no leverage,
// no shorts, 5 bars of cooldown after an exit, silent on the last bar.
// A round trip costs ~26 bps (4 fee + 2 slippage + ~7 impact each way),
// so small scalps cannot pay: dip 15 / take-profit 50 loses $17 on the
// dev window after fees, an EMA 8/21 trend variant loses $9 to $28. The
// grid over the frozen 1,440-bar dev window puts this shape at +$31.13
// net PnL on 4 trades, 1.05% max drawdown, $1.64 fees (+$29.50 at 2x
// fees); the neighbourhood is a plateau (dip 20 / 30 give +$36.48 /
// +$37.62) and the 6-hour rotations average +$8.63.
// Determinism: BigInt integer math on the replay's own units. No clock,
// no environment, no randomness, no network, no files.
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
