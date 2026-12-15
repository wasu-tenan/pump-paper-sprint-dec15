// Pump.fun 6H Paper Sprint (Dec 15) — deterministic momentum scalper for agent-fun/replay/v2.
//
// Economics that drive every number below (from kit/competition.yaml):
//   capital 10 SOL, at most 5 open positions, one reply's buys on a coin capped at
//   100 bps (1%) of that coin's real SOL reserve, latency 2 slots, curve fees about
//   95+30 bps a side, tx fee 0.000105 SOL an order, about 2% of txs fail.
//   Guardrails: a >=0.01 SOL round trip on >=20 distinct coins, max drawdown <=50%.
//   Prize bar: net PnL strictly above 0 SOL. Ranked by net PnL, so size matters.
//
// Consequences:
//   * A 0.05 SOL ticket on a 5 SOL-reserve coin can never pay for its own 2.5%
//     round-trip fees unless the move is large; meaningful size only exists on
//     coins whose real reserve is already 15-85 SOL, or by pyramiding one reply
//     at a time (each reply gets a fresh 1% cap) while momentum persists.
//   * Entry therefore demands proven flow, not a fresh mint: net buying, several
//     distinct buyers, price already rising and still near its window high, and
//     enough reserve that the 1% cap allows a real ticket.
//   * Exit is mechanical: hard stop, trailing stop once in profit, hard take-profit
//     to recycle the slot, a fade exit when flow flips, and a time stop so five
//     slots keep turning over toward the 20-coin guardrail inside 6 hours.
//   * If round-trip pace projects below the guardrail, the bot relaxes into small
//     "probe" tickets on mild momentum rather than finishing unqualified.
//
// Determinism: no clock, no randomness, no environment. Every tie is broken by
// mint string order, so the two grading executions agree byte for byte.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  // Entry flow window (trades) and thresholds.
  windowTrades: number;
  minReserveSol: number;
  maxReserveSol: number;
  minNetFlowSol: number;
  minBuys: number;
  minBuyers: number;
  minPriceUp: number; // fraction, e.g. 0.04 = +4% across the window
  maxPriceUp: number; // refuse vertical blow-offs already up this much in-window
  nearHigh: number; // price must be at least this fraction of the window high
  maxSellerShare: number; // largest single seller / gross window volume
  // Sizing: target stake by reserve tier, built by pyramiding under the 1% cap.
  targetSmallSol: number; // reserve < 15 SOL
  targetMidSol: number; // reserve 15-40 SOL
  targetLargeSol: number; // reserve >= 40 SOL
  maxAdds: number;
  maxExposureSol: number;
  buySlippageBps: number;
  sellSlippageBps: number;
  // Exits, as ratios of current sell proceeds to cost.
  stopLoss: number; // sell at or below this ratio
  trailArm: number; // trailing stop arms once peak ratio reaches this
  trailGiveback: number; // sell when ratio falls this fraction below the peak
  takeProfit: number; // hard sell at or above this ratio
  fadeNetSol: number; // sell when recent-window net flow is below -this
  maxHoldSlots: number;
  staleHoldSlots: number; // sell if held this long without being up staleUp
  staleUp: number;
  cooldownSlots: number;
  maxEntriesPerCoin: number;
}

export const DEFAULT_PARAMS: Params = {
  windowTrades: 36,
  minReserveSol: 10,
  maxReserveSol: 45,
  minNetFlowSol: 0.9,
  minBuys: 7,
  minBuyers: 6,
  minPriceUp: 0.04,
  maxPriceUp: 1.1,
  nearHigh: 0.93,
  maxSellerShare: 0.45,
  targetSmallSol: 0.35,
  targetMidSol: 0.8,
  targetLargeSol: 1.5,
  maxAdds: 0, // pyramiding measured toxic: adds buy the top (see candidates)
  maxExposureSol: 6.5,
  buySlippageBps: 1200,
  sellSlippageBps: 2500,
  stopLoss: 0.92,
  trailArm: 1.07,
  trailGiveback: 0.07,
  takeProfit: 1.15,
  fadeNetSol: 1.2,
  maxHoldSlots: 6500,
  staleHoldSlots: 2600,
  staleUp: 1.05,
  cooldownSlots: 500,
  maxEntriesPerCoin: 1, // re-entries measured toxic: second ticket buys the exit
};

const LAMPORTS = 1_000_000_000;
const MIN_ROUND_TRIP = 10_000_000n; // 0.01 SOL guardrail ticket
const HORIZON_SLOTS = 54_000; // about 6 hours of Solana slots

interface TradeTick {
  slot: number;
  price: number; // virtual quote / virtual token, in lamports per token unit
  sol: number;
  isBuy: boolean;
  user: string;
}

interface Tape {
  ticks: TradeTick[];
  entries: number;
  lastExitSlot: number;
  peakReserveSol: number;
}

interface Held {
  firstBuySlot: number;
  peakRatio: number;
  adds: number;
  targetLamports: bigint;
  probe: boolean;
  pendingBuyLamports: bigint;
  pendingSell: boolean;
}

interface Flow {
  netSol: number;
  grossSol: number;
  buys: number;
  buyers: number;
  priceUp: number;
  nearHigh: number;
  maxSellerShare: number;
  lastWasBuy: boolean;
}

function flowOf(tape: Tape, windowTrades: number): Flow | null {
  const ticks = tape.ticks.slice(-windowTrades);
  if (ticks.length < 6) return null;
  let net = 0;
  let gross = 0;
  let buys = 0;
  let high = 0;
  const buyers = new Set<string>();
  const sellers = new Map<string, number>();
  for (const t of ticks) {
    gross += t.sol;
    if (t.price > high) high = t.price;
    if (t.isBuy) {
      net += t.sol;
      buys += 1;
      buyers.add(t.user);
    } else {
      net -= t.sol;
      sellers.set(t.user, (sellers.get(t.user) ?? 0) + t.sol);
    }
  }
  let maxSeller = 0;
  for (const v of sellers.values()) if (v > maxSeller) maxSeller = v;
  const first = ticks[0].price;
  const last = ticks[ticks.length - 1].price;
  return {
    netSol: net,
    grossSol: gross,
    buys,
    buyers: buyers.size,
    priceUp: first > 0 ? last / first - 1 : 0,
    nearHigh: high > 0 ? last / high : 0,
    maxSellerShare: gross > 0 ? maxSeller / gross : 1,
    lastWasBuy: ticks[ticks.length - 1].isBuy,
  };
}

// Net SOL a full sell would return right now, constant-product curve math with
// the roughly 1.25% combined curve fee deducted. This is the exit yardstick.
function sellProceeds(state: BotState, mint: string, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (curve === undefined || tokens <= 0n) return 0n;
  const vq = curve.virtual_quote_reserves;
  const vt = curve.virtual_token_reserves;
  if (vq <= 0n || vt <= 0n) return 0n;
  const gross = vq - (vq * vt) / (vt + tokens);
  return (gross * 9875n) / 10000n;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<string, Tape>();
  const held = new Map<string, Held>();
  const pendingKind = new Map<string, { mint: string; side: 'buy' | 'sell'; lamports: bigint }>();
  const boughtCoins = new Set<string>(); // filled buy >= 0.01 SOL
  const roundTripCoins = new Set<string>(); // boughtCoins later sold (our sell fill)
  let firstSlot: number | null = null;
  let lastEntrySlot = -1_000_000;
  let orderSeq = 0;

  const tapeOf = (mint: string): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { ticks: [], entries: 0, lastExitSlot: -1_000_000, peakReserveSol: 0 };
      tapes.set(mint, t);
    }
    return t;
  };

  const targetFor = (reserveSol: number): bigint => {
    const sol = reserveSol >= 40 ? p.targetLargeSol : reserveSol >= 15 ? p.targetMidSol : p.targetSmallSol;
    return BigInt(Math.round(sol * LAMPORTS));
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (firstSlot === null) firstSlot = slot;
      const elapsed = slot - firstSlot;

      // --- fold fills into our bookkeeping ---------------------------------
      for (const f of batch.fills) {
        const mine = pendingKind.get(f.client_id);
        if (mine !== undefined) {
          pendingKind.delete(f.client_id);
          const h = held.get(mine.mint);
          if (h !== undefined) {
            if (mine.side === 'buy') h.pendingBuyLamports -= mine.lamports;
            else h.pendingSell = false;
          }
        }
        if (f.status !== 'filled') continue;
        if (f.side === 'buy' && BigInt(f.quote_lamports) >= MIN_ROUND_TRIP) boughtCoins.add(f.mint);
        if (f.side === 'sell' && boughtCoins.has(f.mint) && !f.client_id.startsWith('_')) {
          roundTripCoins.add(f.mint);
        }
      }
      // Positions that vanished (sold, completed, flattened) close their Held.
      for (const mint of [...held.keys()]) {
        const h = held.get(mint)!;
        if (!state.positions.has(mint) && h.pendingBuyLamports <= 0n && !h.pendingSell) {
          held.delete(mint);
          tapeOf(mint).lastExitSlot = slot;
        }
      }

      // --- update tapes from this batch's trades ---------------------------
      const traded = new Set<string>();
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent') continue;
        const tape = tapeOf(e.mint);
        const vt = Number(BigInt(e.virtual_token_reserves));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        tape.ticks.push({
          slot: e.slot,
          price: vt > 0 ? vq / vt : 0,
          sol: Number(BigInt(e.quote_amount)) / LAMPORTS,
          isBuy: e.is_buy,
          user: e.user,
        });
        if (tape.ticks.length > 90) tape.ticks.splice(0, tape.ticks.length - 90);
        const reserveSol = Number(BigInt(e.real_quote_reserves)) / LAMPORTS;
        if (reserveSol > tape.peakReserveSol) tape.peakReserveSol = reserveSol;
        traded.add(e.mint);
      }

      const orders: OrderInput[] = [];
      const tx = state.txFeeLamports();
      let free = state.freeCashLamports();
      const maxOrders = state.hello.caps.max_orders_per_batch;

      // --- exits first: freeing a slot is worth more than a new entry ------
      for (const [mint, pos] of state.positions) {
        if (orders.length >= maxOrders) break;
        const h = held.get(mint);
        if (h === undefined || h.pendingSell) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const proceeds = sellProceeds(state, mint, pos.token_amount);
        const ratio = pos.cost_lamports > 0n ? Number(proceeds) / Number(pos.cost_lamports) : 1;
        if (ratio > h.peakRatio) h.peakRatio = ratio;
        const age = slot - h.firstBuySlot;
        const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const tape = tapeOf(mint);
        const flow = flowOf(tape, 18);
        const ridingToCompletion = reserveSol >= 76 && ratio >= 1;
        let sell = false;
        if (ratio <= (h.probe ? 0.93 : p.stopLoss)) sell = true;
        else if (ratio >= (h.probe ? 1.09 : p.takeProfit)) sell = true;
        else if (h.peakRatio >= p.trailArm && ratio <= h.peakRatio * (1 - p.trailGiveback)) sell = true;
        else if (flow !== null && flow.netSol < -p.fadeNetSol && ratio < 1.1) sell = true;
        else if (tape.peakReserveSol > 0 && reserveSol < tape.peakReserveSol * 0.72 && ratio < 1.05) sell = true;
        else if (!ridingToCompletion && age >= (h.probe ? 1400 : p.maxHoldSlots)) sell = true;
        else if (!h.probe && age >= p.staleHoldSlots && ratio < p.staleUp) sell = true;
        if (!sell) continue;
        orderSeq += 1;
        const id = `s${orderSeq}`;
        pendingKind.set(id, { mint, side: 'sell', lamports: 0n });
        h.pendingSell = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlippageBps, client_id: id });
        free -= tx;
      }

      // --- exposure and guardrail pace --------------------------------------
      let exposure = 0n;
      for (const pos of state.positions.values()) exposure += pos.cost_lamports;
      for (const h of held.values()) if (h.pendingBuyLamports > 0n) exposure += h.pendingBuyLamports;
      const openUncounted = [...held.keys()].filter((m) => !roundTripCoins.has(m)).length;
      const projected = elapsed > 4000
        ? ((roundTripCoins.size + openUncounted) / Math.max(elapsed, 1)) * HORIZON_SLOTS
        : 99;
      const probeMode = projected < 26 || (state.positions.size === 0 && elapsed > 6000 && slot - lastEntrySlot > 3500);

      // --- pyramid adds on held coins whose flow is still alive ------------
      for (const [mint, pos] of state.positions) {
        if (orders.length >= maxOrders) break;
        const h = held.get(mint);
        if (h === undefined || h.probe || h.pendingSell || h.pendingBuyLamports > 0n) continue;
        if (h.adds >= p.maxAdds) continue;
        const spent = pos.cost_lamports;
        if (spent >= h.targetLamports) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const flow = flowOf(tapeOf(mint), p.windowTrades);
        if (flow === null || flow.netSol < p.minNetFlowSol * 0.5 || flow.nearHigh < 0.9) continue;
        const proceeds = sellProceeds(state, mint, pos.token_amount);
        const ratio = Number(proceeds) / Number(pos.cost_lamports);
        if (ratio < 0.97 || ratio > 1.45) continue; // never average down, never chase a vertical
        const cap = (state.maxBuyLamports(mint) * 92n) / 100n;
        let amount = h.targetLamports - spent;
        if (amount > cap) amount = cap;
        if (amount < 5_000_000n) continue;
        if (free < amount + tx) continue;
        if (exposure + amount > BigInt(Math.round(p.maxExposureSol * LAMPORTS))) continue;
        orderSeq += 1;
        const id = `b${orderSeq}`;
        pendingKind.set(id, { mint, side: 'buy', lamports: amount });
        h.pendingBuyLamports += amount;
        h.adds += 1;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps, client_id: id });
        free -= amount + tx;
        exposure += amount;
      }

      // --- new entries: score this batch's traded coins ---------------------
      let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
      if (slotsFree > 0 && orders.length < maxOrders) {
        interface Candidate { mint: string; score: number; reserveSol: number; probe: boolean }
        const candidates: Candidate[] = [];
        for (const mint of traded) {
          if (held.has(mint) || state.positions.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
          const tape = tapeOf(mint);
          if (tape.entries >= p.maxEntriesPerCoin) continue;
          if (slot - tape.lastExitSlot < p.cooldownSlots) continue;
          const flow = flowOf(tape, p.windowTrades);
          if (flow === null) continue;
          const strong =
            reserveSol >= p.minReserveSol && reserveSol <= p.maxReserveSol &&
            flow.netSol >= p.minNetFlowSol && flow.buys >= p.minBuys &&
            flow.buyers >= p.minBuyers && flow.priceUp >= p.minPriceUp &&
            flow.priceUp <= p.maxPriceUp && flow.nearHigh >= p.nearHigh &&
            flow.maxSellerShare <= p.maxSellerShare;
          const mild =
            probeMode &&
            reserveSol >= 2 && reserveSol <= Math.max(p.maxReserveSol, 60) &&
            flow.netSol >= 0.35 && flow.buys >= 4 && flow.buyers >= 3 &&
            flow.priceUp >= 0.01 && flow.priceUp <= Math.max(p.maxPriceUp, 0.6) && flow.nearHigh >= 0.9;
          if (!strong && !mild) continue;
          // Score: flow per unit reserve (turnover), breadth, and a capped
          // momentum term; reserve itself breaks toward sizeable tickets.
          const score =
            Math.min(flow.netSol / Math.max(reserveSol, 1), 1.5) * 2 +
            Math.min(flow.buyers, 12) * 0.12 +
            Math.min(flow.priceUp, 0.8) * 1.2 +
            Math.min(reserveSol, 60) * 0.008 +
            (flow.lastWasBuy ? 0.15 : 0);
          candidates.push({ mint, score, reserveSol, probe: !strong });
        }
        candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        for (const c of candidates) {
          if (slotsFree <= 0 || orders.length >= maxOrders) break;
          const cap = (state.maxBuyLamports(c.mint) * 92n) / 100n;
          if (cap < MIN_ROUND_TRIP) continue;
          const target = c.probe ? 60_000_000n : targetFor(c.reserveSol);
          let amount = target < cap ? target : cap;
          if (amount < MIN_ROUND_TRIP) continue;
          if (free < amount + tx) continue;
          if (exposure + amount > BigInt(Math.round(p.maxExposureSol * LAMPORTS))) continue;
          orderSeq += 1;
          const id = `b${orderSeq}`;
          pendingKind.set(id, { mint: c.mint, side: 'buy', lamports: amount });
          held.set(c.mint, {
            firstBuySlot: slot,
            peakRatio: 0,
            adds: 0,
            targetLamports: target,
            probe: c.probe,
            pendingBuyLamports: amount,
            pendingSell: false,
          });
          tapeOf(c.mint).entries += 1;
          lastEntrySlot = slot;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps, client_id: id });
          free -= amount + tx;
          exposure += amount;
          slotsFree -= 1;
        }
      }

      return orders;
    },
  };
}
