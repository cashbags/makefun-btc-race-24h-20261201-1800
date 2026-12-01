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
import { createInterface } from "node:readline";

const SYM = "CBBTC";
const BARS = 1440;
const WIN = 10;
const DIP = 25;
const TAKE = 300;
const TRAIL = 80;
const ARM = 50;
const STOP = 100;
const HOLD = 720;
const COOL = 5;
const SLIP = 10000;

const closes: Array<bigint | null> = [];
let warmup = 0;
let cash = 0n;
let held = 0n;
let avg = 0n;
let opened = -1;
let high = 0n;
let exitedAt = -1000000;

// Mean of the last WIN closes ending at i, or null when any is missing.
function mean10(i: number): bigint | null {
  let total = 0n;
  for (let j = i - WIN + 1; j <= i; j++) {
    const v = closes[j];
    if (v === null || v === undefined) return null;
  }
  for (let j = i - WIN + 1; j <= i; j++) total += closes[j] as bigint;
  return total / BigInt(WIN);
}

function dipped(i: number): boolean {
  const m = mean10(i);
  const c = closes[i];
  if (m === null || c === null || c === undefined) return false;
  return c * 10000n <= m * BigInt(10000 - DIP);
}

function rising(i: number): boolean {
  const c = closes[i];
  const p = closes[i - 1];
  if (c === null || c === undefined) return false;
  if (p === null || p === undefined) return false;
  return c >= p;
}

function ordersFor(seq: number): Array<Record<string, string | number>> {
  const bar = seq - warmup;
  if (bar < 0 || bar > BARS - 2) return [];
  const close = closes[seq];
  if (close === null || close === undefined) return [];
  if (held > 0n) {
    if (close > high) high = close;
    const take = close * 10000n >= avg * BigInt(10000 + TAKE);
    const armed = close * 10000n >= avg * BigInt(10000 + ARM);
    const trailHit = armed && close * 10000n <= high * BigInt(10000 - TRAIL);
    const stopHit = close * 10000n <= avg * BigInt(10000 - STOP);
    const stale = bar - opened >= HOLD;
    if (take || trailHit || stopHit || stale) {
      exitedAt = bar;
      return [{ side: "sell", symbol: SYM, qty: held.toString(), max_slippage_bps: SLIP, client_id: `s${seq}` }];
    }
    return [];
  }
  if (bar < exitedAt + COOL) return [];
  if (dipped(seq) && rising(seq)) {
    return [{ side: "buy", symbol: SYM, notional_quote_units: cash.toString(), max_slippage_bps: SLIP, client_id: `b${seq}` }];
  }
  return [];
}

const rl = createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line: string) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "hello") {
    warmup = msg.warmup_bars || 0;
    cash = BigInt(msg.capital.quote_units);
    return;
  }
  if (msg.type === "done") process.exit(0);
  if (msg.type !== "batch") return;
  const seq: number = msg.seq;
  const barMsg = (msg.bars || []).find((b: any) => b.symbol === SYM);
  closes[seq] = barMsg ? BigInt(barMsg.c) : null;
  cash = BigInt(msg.account.cash_quote_units);
  const pos = (msg.account.positions || []).find((p: any) => p.symbol === SYM);
  const acctQty = pos ? BigInt(pos.qty) : 0n;
  for (const f of msg.fills || []) {
    if (f.status !== "filled" || f.symbol !== SYM) continue;
    if (f.side === "buy") {
      const fq = BigInt(f.qty);
      const fp = BigInt(f.price);
      const nq = held + fq;
      avg = nq === 0n ? 0n : (held * avg + fq * fp) / nq;
      held = nq;
      if (opened < 0) {
        opened = (f.fill_bar ?? seq) - warmup;
        const prev = closes[seq - 1];
        const cur = closes[seq];
        high = prev !== null && prev !== undefined && cur !== null && cur !== undefined
          ? (prev > cur ? prev : cur)
          : fp;
      }
    } else if (f.side === "sell") {
      held -= BigInt(f.qty);
      if (held <= 0n) {
        held = 0n;
        avg = 0n;
        opened = -1;
        high = 0n;
      }
    }
  }
  if (acctQty !== held) {
    held = acctQty;
    if (held === 0n) {
      avg = 0n;
      opened = -1;
      high = 0n;
    }
  }
  const orders = ordersFor(seq);
  process.stdout.write(JSON.stringify({ type: "reply", seq, orders }) + "\n");
});
