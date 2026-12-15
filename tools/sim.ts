// Local approximation of the pumpfun-replay harness over the kit dev dataset.
// Not run by the grader. Usage:
//   node tools/sim.ts <events-dir> [sliceSlots] [paramJson]
// Fills resolve latency_slots after decision against the latest known reserves,
// curve fees 1.25% a side, tx fee 0.000105 SOL, 2% seeded tx failures,
// slippage checked against decision-time reserves, completion/flatten closes
// at curve value. Prints one JSON line per 6h-style slice plus a total.
import { createReadStream, readdirSync } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { BotState, type Batch, type Fill, type Hello, type Order } from '../vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS, type Params } from '../strategy.ts';

const dir = process.argv[2];
const sliceSlots = Number(process.argv[3] ?? 54000);
const overrides = process.argv[4] ? JSON.parse(process.argv[4]) : {};
const params: Params = { ...DEFAULT_PARAMS, ...overrides };

interface Curve { vt: bigint; vq: bigint; rt: bigint; rq: bigint; complete: boolean }
interface Pending { order: Order; decidedSlot: number; fillSlot: number; expectTokens: bigint; expectProceeds: bigint }

const hello: Hello = {
  type: 'hello', protocol: 'agent-fun/replay/v2', seed: '42',
  universe: { program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', quote: 'SOL', mayhem: 'excluded', exclude_cashback: true, sample: { hash: 'sha256', modulus: 1, residue: 0 } },
  capital: { lamports: '10000000000' },
  caps: { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16, shorts: false, leverage: false },
  latency_slots: 2,
  fees: { protocol_bps_fallback: 95, creator_bps_fallback: 30, base_fee_lamports: '5000', priority_fee_lamports: '100000', failed_tx_bps: 200 },
};
const TX = 105000n;
const FEE_NUM = 9875n; // keep 98.75% after ~1.25% curve fees

function buyTokens(c: Curve, quote: bigint): bigint {
  const net = (quote * FEE_NUM) / 10000n;
  return c.vt - (c.vq * c.vt) / (c.vq + net);
}
function sellProceeds(c: Curve, tokens: bigint): bigint {
  const gross = c.vq - (c.vq * c.vt) / (c.vt + tokens);
  return (gross * FEE_NUM) / 10000n;
}
// Deterministic 2% failure coin from the client id.
function txFails(id: string): boolean {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) { h ^= id.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0) % 10000 < 200;
}

async function loadEvents(): Promise<any[]> {
  const events: any[] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.gz')).sort()) {
    const rl = createInterface({ input: createReadStream(`${dir}/${f}`).pipe(createGunzip()) });
    for await (const line of rl) if (line) events.push(JSON.parse(line));
  }
  events.sort((a, b) => a.slot - b.slot);
  return events;
}

function runSlice(events: any[], label: string) {
  const state = new BotState(hello);
  const bot = createStrategy(params);
  const curves = new Map<string, Curve>();
  let cash = 10_000_000_000n;
  const positions = new Map<string, { tokens: bigint; cost: bigint }>();
  let pending: Pending[] = [];
  let seq = 0;
  let orders = 0, fills = 0, rejected = 0, failed = 0;
  const bought = new Set<string>(); const roundTrips = new Set<string>();
  let peakEquity = 10; let maxDd = 0;
  const perCoin = new Map<string, number>();

  const equity = (): number => {
    let e = Number(cash) / 1e9;
    for (const [mint, pos] of positions) {
      const c = curves.get(mint);
      if (c) e += Number(sellProceeds(c, pos.tokens)) / 1e9;
    }
    return e;
  };
  const account = () => ({
    cash_lamports: cash.toString(),
    positions: [...positions].map(([mint, p]) => ({ mint, token_amount: p.tokens.toString(), cost_lamports: p.cost.toString() })),
  });

  const resolve = (slot: number): Fill[] => {
    const out: Fill[] = [];
    const due = pending.filter((p) => p.fillSlot <= slot);
    pending = pending.filter((p) => p.fillSlot > slot);
    for (const p of due) {
      const o = p.order;
      const c = curves.get(o.mint);
      const base: Fill = { client_id: o.client_id, mint: o.mint, side: o.side, status: 'rejected', reason: null, decided_slot: p.decidedSlot, slot, quote_lamports: '0', token_amount: '0', fee_lamports: '0', tx_fee_lamports: TX.toString(), fee_fallback: false };
      if (txFails(o.client_id)) { cash -= TX; failed++; out.push({ ...base, status: 'failed' }); continue; }
      if (!c || c.complete) { rejected++; out.push({ ...base, reason: 'token_complete' }); continue; }
      if (o.side === 'buy') {
        const quote = BigInt(o.quote_lamports);
        const cap = (c.rq * 100n) / 10000n;
        if (quote > cap || cash < quote + TX || (positions.size >= 5 && !positions.has(o.mint))) {
          rejected++; out.push({ ...base, reason: quote > cap ? 'max_order_size' : 'insufficient_cash' }); continue;
        }
        const tokens = buyTokens(c, quote);
        if (p.expectTokens > 0n && tokens * 10000n < p.expectTokens * BigInt(10000 - o.max_slippage_bps)) {
          rejected++; out.push({ ...base, reason: 'max_slippage' }); continue;
        }
        const net = (quote * FEE_NUM) / 10000n;
        c.vq += net; c.rq += net; c.vt -= tokens; c.rt -= tokens;
        cash -= quote + TX;
        const pos = positions.get(o.mint) ?? { tokens: 0n, cost: 0n };
        pos.tokens += tokens; pos.cost += quote + TX; positions.set(o.mint, pos);
        if (quote >= 10_000_000n) bought.add(o.mint);
        perCoin.set(o.mint, (perCoin.get(o.mint) ?? 0) - Number(quote + TX) / 1e9);
        fills++; out.push({ ...base, status: 'filled', quote_lamports: quote.toString(), token_amount: tokens.toString() });
      } else {
        const pos = positions.get(o.mint);
        const tokens = BigInt(o.token_amount);
        if (!pos || pos.tokens < tokens) { rejected++; out.push({ ...base, reason: 'insufficient_tokens' }); continue; }
        const proceeds = sellProceeds(c, tokens);
        if (p.expectProceeds > 0n && proceeds * 10000n < p.expectProceeds * BigInt(10000 - o.max_slippage_bps)) {
          rejected++; out.push({ ...base, reason: 'max_slippage' }); continue;
        }
        const gross = c.vq - (c.vq * c.vt) / (c.vt + tokens);
        c.vq -= gross; c.rq -= gross > c.rq ? c.rq : gross; c.vt += tokens; c.rt += tokens;
        cash += proceeds - TX;
        pos.tokens -= tokens; pos.cost = pos.tokens === 0n ? 0n : (pos.cost * pos.tokens) / (pos.tokens + tokens);
        if (pos.tokens === 0n) positions.delete(o.mint);
        if (bought.has(o.mint)) roundTrips.add(o.mint);
        perCoin.set(o.mint, (perCoin.get(o.mint) ?? 0) + Number(proceeds - TX) / 1e9);
        fills++; out.push({ ...base, status: 'filled', quote_lamports: proceeds.toString(), token_amount: tokens.toString() });
      }
    }
    return out;
  };

  let i = 0;
  while (i < events.length) {
    const slot = events[i].slot;
    const batchEvents: any[] = [];
    while (i < events.length && events[i].slot === slot) batchEvents.push(events[i++]);
    const fillsNow = resolve(slot);
    // Completion closes at curve value before the batch is delivered.
    for (const e of batchEvents) {
      if (e.event === 'CompleteEvent' && positions.has(e.mint)) {
        const c = curves.get(e.mint); const pos = positions.get(e.mint)!;
        if (c) { const pr = sellProceeds(c, pos.tokens); cash += pr - TX; perCoin.set(e.mint, (perCoin.get(e.mint) ?? 0) + Number(pr - TX) / 1e9); if (bought.has(e.mint)) roundTrips.add(e.mint); }
        positions.delete(e.mint);
      }
    }
    const batch: Batch = { type: 'batch', seq: seq++, slot, events: batchEvents, marks: [], fills: fillsNow, account: account() };
    state.applyBatch(batch);
    const result = bot.onBatch(state, batch) as OrderInputLike[];
    const wire = state.toOrders(result ?? []);
    state.recordOrders(wire);
    orders += wire.length;
    for (const o of wire) {
      const c = curves.get(o.mint) ?? { vt: 0n, vq: 0n, rt: 0n, rq: 0n, complete: false };
      pending.push({
        order: o, decidedSlot: slot, fillSlot: slot + 2,
        expectTokens: o.side === 'buy' && c.vq > 0n ? buyTokens(c, BigInt(o.quote_lamports)) : 0n,
        expectProceeds: o.side === 'sell' && c.vq > 0n ? sellProceeds(c, BigInt(o.token_amount)) : 0n,
      });
    }
    // Fold events into sim curves after decisions (reserves are post-trade).
    for (const e of batchEvents) {
      if (e.event === 'CreateEvent') curves.set(e.mint, { vt: BigInt(e.virtual_token_reserves), vq: BigInt(e.virtual_quote_reserves), rt: BigInt(e.real_token_reserves), rq: 0n, complete: false });
      else if (e.event === 'TradeEvent') curves.set(e.mint, { vt: BigInt(e.virtual_token_reserves), vq: BigInt(e.virtual_quote_reserves), rt: BigInt(e.real_token_reserves), rq: BigInt(e.real_quote_reserves), complete: curves.get(e.mint)?.complete ?? false });
      else if (e.event === 'CompleteEvent') { const c = curves.get(e.mint); if (c) c.complete = true; }
    }
    const eq = equity();
    if (eq > peakEquity) peakEquity = eq;
    const dd = peakEquity > 0 ? (peakEquity - eq) / peakEquity : 0;
    if (dd > maxDd) maxDd = dd;
  }
  // Flatten whatever is left at curve value.
  let flattenCoins = 0;
  for (const [mint, pos] of positions) {
    const c = curves.get(mint);
    if (c) { const pr = sellProceeds(c, pos.tokens); cash += pr - TX; perCoin.set(mint, (perCoin.get(mint) ?? 0) + Number(pr - TX) / 1e9); flattenCoins++; }
  }
  const pnl = Number(cash) / 1e9 - 10;
  const coinPnls = [...perCoin.values()].sort((a, b) => b - a);
  console.log(JSON.stringify({
    label, pnlSol: +pnl.toFixed(4), roundTrips: roundTrips.size, flattenCoins,
    orders, fills, rejected, failed, maxDrawdown: +maxDd.toFixed(4),
    top3Sol: +coinPnls.slice(0, 3).reduce((a, b) => a + b, 0).toFixed(4),
    pnlWithoutTop3: +(pnl - coinPnls.slice(0, 3).reduce((a, b) => a + b, 0)).toFixed(4),
    coinsTraded: perCoin.size,
  }));
  return pnl;
}

type OrderInputLike = any;

const events = await loadEvents();
const start = events[0].slot;
const end = events[events.length - 1].slot;
let total = 0; let n = 0;
for (let s = start; s + sliceSlots <= end + 1; s += sliceSlots) {
  total += runSlice(events.filter((e) => e.slot >= s && e.slot < s + sliceSlots), `slice${n++}`);
}
console.log(JSON.stringify({ label: 'TOTAL', slices: n, sumPnlSol: +total.toFixed(4), meanPnlSol: +(total / Math.max(n, 1)).toFixed(4) }));
