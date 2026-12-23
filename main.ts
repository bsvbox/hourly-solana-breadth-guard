// Hourly Solana breadth-momentum bot for make.fun bars-replay/v1.
// Strategy: score every symbol by blended 12/48/120-bar log momentum,
// penalised by recent volatility. Hold the top 3 only while market breadth
// (share of symbols above their 48-bar mean) is healthy; otherwise sit in
// cash. Rebalance every 12 bars, trailing stop 7% from the peak close since
// entry. Deterministic: no clock, no randomness, no network.
import { runBars } from './vendor/makefun-bars.ts';

const SYMBOLS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const history = new Map<string, number[]>();
const peak = new Map<string, number>();
let barCount = 0;

function mean(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}
function stdev(xs: number[]): number {
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) * (x - m))));
}

await runBars({
  onBatch(state, batch) {
    barCount++;
    for (const bar of batch.bars) {
      const px = Number(bar.c);
      if (!history.has(bar.symbol)) history.set(bar.symbol, []);
      history.get(bar.symbol)!.push(px);
      const pos = state.positions.get(bar.symbol);
      if (pos && pos.qty > 0n) {
        peak.set(bar.symbol, Math.max(peak.get(bar.symbol) ?? px, px));
      }
    }
    if (state.warmingUp) return [];
    const orders: any[] = [];

    // Trailing stop first, any bar.
    for (const [symbol, pos] of state.positions) {
      if (pos.qty <= 0n) continue;
      const px = Number(state.close(symbol) ?? 0n);
      const pk = peak.get(symbol) ?? px;
      if (pk > 0 && px < pk * 0.93) {
        orders.push({ side: 'sell', symbol, qty_base_units: pos.qty, max_slippage_bps: 300 });
        peak.delete(symbol);
      }
    }
    if (orders.length) return orders;
    if (barCount % 12 !== 0) return [];

    // Score symbols with enough history.
    const scored: { symbol: string; score: number }[] = [];
    let above = 0;
    let counted = 0;
    for (const symbol of SYMBOLS) {
      const h = history.get(symbol) ?? [];
      if (h.length < 130) continue;
      counted++;
      const last = h[h.length - 1];
      const ma48 = mean(h.slice(-48));
      if (last > ma48) above++;
      const mom = (n: number) => Math.log(last / h[h.length - 1 - n]);
      const rets: number[] = [];
      for (let i = h.length - 48; i < h.length; i++) rets.push(Math.log(h[i] / h[i - 1]));
      const vol = stdev(rets) || 0.01;
      const score = (0.5 * mom(12) + 0.3 * mom(48) + 0.2 * mom(120)) / (vol * 10);
      scored.push({ symbol, score });
    }
    if (!counted) return [];
    const breadth = above / counted;
    scored.sort((a, b) => b.score - a.score);
    const picks = breadth >= 0.4 ? scored.filter((s) => s.score > 0.15).slice(0, 3) : [];
    const pickSet = new Set(picks.map((p) => p.symbol));

    // Sell holdings no longer picked.
    for (const [symbol, pos] of state.positions) {
      if (pos.qty > 0n && !pickSet.has(symbol)) {
        orders.push({ side: 'sell', symbol, qty_base_units: pos.qty, max_slippage_bps: 300 });
        peak.delete(symbol);
      }
    }
    if (orders.length) return orders;

    // Buy picks up to 28% equity each, spending at most 90% of cash.
    const budget = (state.cash * 90n) / 100n;
    let spent = 0n;
    for (const pick of picks) {
      const held = state.value(pick.symbol, state.positions.get(pick.symbol)?.qty ?? 0n);
      const target = (state.equity * 28n) / 100n;
      if (held >= target) continue;
      let amount = target - held;
      if (spent + amount > budget) amount = budget - spent;
      if (amount <= 0n) break;
      spent += amount;
      orders.push({ side: 'buy', symbol: pick.symbol, notional_quote_units: amount, max_slippage_bps: 200 });
    }
    return orders;
  },
});
