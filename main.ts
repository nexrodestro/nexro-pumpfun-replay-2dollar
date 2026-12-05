// rq-ladder rider — a pump.fun bonding-curve replay trader.
//
// The idea: catch a curve just as its real SOL reserve climbs through 10 SOL
// while the tape is still hot — fresh cross (no more than 300 slots old),
// reserve inside [10, 60] SOL, the last 40 trades at least 60% buys with
// non-negative net flow, fifteen or more distinct buyers, nobody holding
// over a quarter of the buy volume, the creator never having sold, and the
// price hugging its 100-slot high (within 2%). Open with 0.5 SOL, then add
// 0.5 SOL at each reserve rung [16, 32] as long as the price is at or above
// the last fill and the position is in profit — never more than 1.5 SOL in
// one coin, 6 SOL deployed overall.
//
// Get out of the whole position when any of these trips: +15% profit,
// -25% loss, a trailing stop (once up 12%, exit 4% under the peak), 2000
// slots held, 2000 slots without a trade, a single sell of 3 SOL or more
// in this batch, or net flow under -2 SOL across the last 30 ticks. Buys
// allow 1500 bps of slippage, sells 10000 bps. One entry per mint, a
// 300-slot rest after an exit, and no fresh entries while equity sits
// more than 25% below its peak (peak starts at the 10 SOL bankroll).
//
// Everything here is a pure function of the batch stream — no clock, no
// randomness, no I/O. Iteration follows insertion order of the maps the
// batches feed, so two runs agree byte for byte.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAM = 1e9;
const SELL_FEE = 0.0125; // 95 protocol + 30 creator bps on sells.

const CFG = {
  entryRqSol: 10,
  entryRqMaxSol: 60,
  crossFreshSlots: 300,
  minBuyers: 15,
  maxTopBuyerShare: 0.25,
  flowTrades: 40,
  minBuyShare: 0.60,
  nearHigh: 0.98,
  initialSol: 0.5,
  addSol: 0.5,
  maxPositionSol: 1.5,
  addRungs: [16, 32],
  maxExposureSol: 6,
  takeProfit: 0.15,
  stopLoss: 0.25,
  trailArm: 0.12,
  trail: 0.04,
  maxHoldSlots: 2000,
  staleSlots: 2000,
  dumpNetSol: -2,
  bigSellSol: 3,
  buySlippageBps: 1500,
  cooldownSlots: 300,
  maxEntriesPerMint: 1,
  ddHalt: 0.25,
} as const;

interface Trade {
  slot: number;
  isBuy: boolean;
  amt: number;
  trader: string;
  price: number;
  rq: number;
}

interface Mint {
  creator: string | null;
  devSold: boolean;
  trades: Trade[];
  entries: number;
  lastExit: number;
  lastRq: number;
  crossSlot: number;
  lastTradeSlot: number;
}

interface OpenPos {
  firstSlot: number;
  peakValue: number;
  invested: number;
  rung: number;
  exiting: boolean;
  filled: boolean;
  lastBuyPrice: number;
}

const mints = new Map<Pubkey, Mint>();
const open = new Map<Pubkey, OpenPos>();
let peakEq = 10; // SOL; starting capital.

function mintState(mint: Pubkey): Mint {
  let m = mints.get(mint);
  if (m === undefined) {
    m = {
      creator: null,
      devSold: false,
      trades: [],
      entries: 0,
      lastExit: -1e12,
      lastRq: 0,
      crossSlot: -1,
      lastTradeSlot: -1e12,
    };
    mints.set(mint, m);
  }
  return m;
}

/** What `tokens` are worth in SOL right now, curve fee and one tx fee taken off. */
function sellNow(tokens: number, qRes: number, tRes: number, txFee: number): number {
  return ((tokens * qRes) / (tRes + tokens) / LAM) * (1 - SELL_FEE) - txFee;
}

/** Net SOL (buys minus sells) across the last `n` recorded ticks. */
function netFlow(m: Mint, n: number): number {
  let net = 0;
  const start = Math.max(0, m.trades.length - n);
  for (let i = start; i < m.trades.length; i++) {
    const t = m.trades[i]!;
    net += t.isBuy ? t.amt : -t.amt;
  }
  return net;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slotNow = batch.slot;
    const txFee = Number(state.txFeeLamports()) / LAM;

    // 1. A filled buy (not a harness close) marks its open position filled.
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'buy' && !f.client_id.startsWith('_')) {
        const p = open.get(f.mint);
        if (p !== undefined) p.filled = true;
      }
    }

    // 2. Take in this batch's events.
    const bigSells = new Set<Pubkey>();
    const seen = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        mintState(e.mint).creator = e.creator;
        seen.add(e.mint);
      } else if (e.event === 'TradeEvent') {
        const m = mintState(e.mint);
        const amt = Number(e.sol_amount) / LAM;
        const px = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        const rq = Number(e.real_quote_reserves) / LAM;
        m.trades.push({ slot: e.slot, isBuy: e.is_buy, amt, trader: e.user, price: px, rq });
        if (m.trades.length > 100) m.trades.splice(0, m.trades.length - 100);
        m.lastTradeSlot = e.slot;
        if (!e.is_buy) {
          const creator = e.creator ?? m.creator;
          if (creator !== null && e.user === creator) m.devSold = true;
          if (amt >= CFG.bigSellSol) bigSells.add(e.mint);
        }
        if (m.lastRq < CFG.entryRqSol && rq >= CFG.entryRqSol) m.crossSlot = e.slot;
        m.lastRq = rq;
        seen.add(e.mint);
      }
    }

    // 3. Equity and the drawdown halt.
    let eq = Number(state.cash) / LAM;
    for (const [mint, position] of state.positions) {
      const cv = state.curves.get(mint);
      if (cv === undefined || cv.complete) continue;
      eq += sellNow(
        Number(position.token_amount),
        Number(cv.virtual_quote_reserves),
        Number(cv.virtual_token_reserves),
        txFee,
      );
    }
    if (eq > peakEq) peakEq = eq;
    const halt = eq < peakEq * (1 - CFG.ddHalt);

    const out: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const pendMints = new Set<Pubkey>();
    const pendSells = new Set<Pubkey>();
    for (const po of state.pending.values()) {
      pendMints.add(po.order.mint);
      if (po.order.side === 'sell') pendSells.add(po.order.mint);
    }

    // 4. Exits go out before any new entry.
    for (const [mint, p] of open) {
      const position = state.positions.get(mint);
      const cv = state.curves.get(mint);
      if (position === undefined) {
        if (!pendMints.has(mint)) {
          open.delete(mint);
          const m = mintState(mint);
          if (p.filled) m.lastExit = slotNow;
          else m.entries--;
        }
        continue;
      }
      if (cv === undefined || cv.complete) continue;
      const qRes = Number(cv.virtual_quote_reserves);
      const tRes = Number(cv.virtual_token_reserves);
      const val = sellNow(Number(position.token_amount), qRes, tRes, txFee);
      const basis = Number(position.cost_lamports) / LAM;
      if (val > p.peakValue) p.peakValue = val;
      const m = mintState(mint);
      let shouldExit = p.exiting;
      if (!shouldExit && netFlow(m, 30) < CFG.dumpNetSol) shouldExit = true;
      if (!shouldExit && bigSells.has(mint)) shouldExit = true;
      if (!shouldExit && slotNow - m.lastTradeSlot >= CFG.staleSlots) shouldExit = true;
      if (!shouldExit && slotNow - p.firstSlot >= CFG.maxHoldSlots) shouldExit = true;
      if (!shouldExit && p.peakValue >= basis * (1 + CFG.trailArm) && val <= p.peakValue * (1 - CFG.trail)) shouldExit = true;
      if (!shouldExit && val <= basis * (1 - CFG.stopLoss)) shouldExit = true;
      if (!shouldExit && val >= basis * (1 + CFG.takeProfit)) shouldExit = true;
      if (!shouldExit) continue;
      p.exiting = true;
      if (pendSells.has(mint)) continue;
      if (out.length >= maxOrders) break;
      out.push({ side: 'sell', mint, token_amount: position.token_amount, max_slippage_bps: 10_000 });
    }

    // 5. Entries and pyramids, only for mints seen this batch with a live curve.
    let cash = Number(state.freeCashLamports()) / LAM;
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    let totalIn = 0;
    for (const p of open.values()) totalIn += p.invested;

    for (const mint of seen) {
      if (out.length >= maxOrders) break;
      const cv = state.curves.get(mint);
      if (cv === undefined || cv.complete) continue;
      if (pendMints.has(mint)) continue;
      const m = mints.get(mint)!;
      const p = open.get(mint);
      const px = Number(cv.virtual_quote_reserves) / Number(cv.virtual_token_reserves);
      const rq = Number(cv.real_quote_reserves) / LAM;

      if (p !== undefined) {
        // Pyramid into strength only.
        const position = state.positions.get(mint);
        if (position === undefined) continue;
        if (p.exiting || !p.filled || p.rung >= CFG.addRungs.length) continue;
        if (rq < CFG.addRungs[p.rung]!) continue;
        if (px < p.lastBuyPrice) continue;
        const val = sellNow(
          Number(position.token_amount),
          Number(cv.virtual_quote_reserves),
          Number(cv.virtual_token_reserves),
          txFee,
        );
        const basis = Number(position.cost_lamports) / LAM;
        if (val < basis) continue;
        if (p.invested >= CFG.maxPositionSol - 0.001) continue;
        if (totalIn + CFG.addSol > CFG.maxExposureSol) continue;
        let amt = Math.min(
          CFG.addSol,
          CFG.maxPositionSol - p.invested,
          Number(state.maxBuyLamports(mint)) / LAM,
        );
        if (amt > cash - txFee) amt = cash - txFee;
        if (amt < 0.01) continue;
        out.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amt * LAM)),
          max_slippage_bps: CFG.buySlippageBps,
        });
        cash -= amt + txFee;
        totalIn += amt;
        p.invested += amt;
        p.rung++;
        p.lastBuyPrice = px;
      } else {
        // A brand-new entry.
        if (halt) continue;
        if (slots <= 0) continue;
        if (m.entries >= CFG.maxEntriesPerMint) continue;
        if (slotNow - m.lastExit < CFG.cooldownSlots) continue;
        if (m.crossSlot < 0 || slotNow - m.crossSlot > CFG.crossFreshSlots) continue;
        if (rq < CFG.entryRqSol || rq > CFG.entryRqMaxSol) continue;
        if (m.devSold) continue;
        if (m.trades.length < CFG.flowTrades) continue;
        const window = m.trades.slice(-CFG.flowTrades);
        let nBuys = 0;
        let buyAmt = 0;
        let sellAmt = 0;
        const buyerMap = new Map<string, number>();
        for (const t of window) {
          if (t.isBuy) {
            nBuys++;
            buyAmt += t.amt;
            buyerMap.set(t.trader, (buyerMap.get(t.trader) ?? 0) + t.amt);
          } else {
            sellAmt += t.amt;
          }
        }
        if (nBuys < CFG.minBuyShare * window.length) continue;
        if (buyAmt - sellAmt < 0) continue;
        if (buyerMap.size < CFG.minBuyers) continue;
        let topBuyer = 0;
        for (const v of buyerMap.values()) if (v > topBuyer) topBuyer = v;
        if (buyAmt <= 0 || topBuyer > CFG.maxTopBuyerShare * buyAmt) continue;
        let highPx = 0;
        for (const t of m.trades) if (t.slot > slotNow - 100 && t.price > highPx) highPx = t.price;
        if (highPx <= 0) for (const t of m.trades) if (t.price > highPx) highPx = t.price;
        if (px < CFG.nearHigh * highPx) continue;
        if (totalIn + CFG.initialSol > CFG.maxExposureSol) continue;
        let amt = Math.min(CFG.initialSol, Number(state.maxBuyLamports(mint)) / LAM);
        if (amt > cash - txFee) amt = cash - txFee;
        if (amt < 0.01) continue;
        out.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amt * LAM)),
          max_slippage_bps: CFG.buySlippageBps,
        });
        cash -= amt + txFee;
        totalIn += amt;
        open.set(mint, {
          firstSlot: slotNow,
          peakValue: 0,
          invested: amt,
          rung: 0,
          exiting: false,
          filled: false,
          lastBuyPrice: px,
        });
        m.entries++;
        slots--;
      }
    }

    return out;
  },
});
