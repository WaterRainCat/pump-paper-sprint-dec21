// Lantern Flow — a deterministic paper-trading bot for the pump.fun 6h replay
// (protocol agent-fun/replay/v2). Self-contained: it speaks the hello / batch /
// orders wire format directly over stdin/stdout, no vendored SDK.
//
// Idea: bonding curves that graduate are usually carried by broad, accelerating
// buy flow, while bundled launches dump within minutes. So the bot only buys
// curves that are past their first minutes and whose recent tape shows net SOL
// inflow from several distinct buyers with the price rising near its window
// high. The first buy is small; size is added only into strength (pyramiding)
// while flow stays positive. Exits are mechanical: a hard stop, a trailing
// stop once in profit, a partial take-profit on a near-double, a flow-reversal
// exit when sellers take over the tape, and a time limit. A pacing probe keeps
// the run above the guardrail of round trips on at least 20 distinct coins
// without spending much: tiny 0.012 SOL round trips on liquid curves, only
// when real trades are behind pace.
//
// Deterministic: no clock, no randomness; iteration follows insertion order.

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol + creator fee share taken on each fill

// ---- strategy parameters -------------------------------------------------
const WINDOW = 40; // slots of tape scored for an entry
const MIN_AGE = 500; // slots since CreateEvent before a curve may be bought
const MIN_RQ = 5; // real SOL reserve bounds at entry
const MAX_RQ = 60;
const MIN_NET = 2.5; // net SOL inflow over the window
const MIN_BUYS = 5;
const MIN_BUYERS = 8;
const MIN_UP = 0.05; // price rise over the window
const MAX_UP = 0.8; // already ran too far in one window: skip
const NEAR_HIGH = 0.95; // price vs window high
const MAX_SELL_SHARE = 0.25; // sell SOL / (buy+sell SOL) in window
const MAX_BUYER_SHARE = 0.5; // one wallet dominating buys is a bundle smell
const INITIAL_SOL = 0.05;
const ADD_SOL = 0.1;
const STAKE_SOL = 0.45; // max SOL into one position
const MAX_EXPOSURE = 1.2; // max SOL at cost across positions
const MAX_MAIN = 3; // momentum slots; the rest stays free for probes
const ADD_GAP = 25; // slots between adds on one mint
const STOP_LOSS = 0.1;
const TRAIL_ARM = 0.1; // trailing stop arms at +10% value vs cost
const TRAIL = 0.2; // sell when value falls 20% below its peak
const TP_MULT = 1.9; // sell half once value reaches 1.9x cost
const FADE_WINDOW = 20;
const FADE_NET = -0.8; // net outflow over fade window triggers exit
const BIG_SELL_SOL = 2.5; // a single recorded sell this big on a held mint
const MAX_HOLD = 700; // slots
const MAX_HOLD_UP = 2000; // longer leash while comfortably up
const COOLDOWN = 400; // slots before re-entering an exited mint
const MAX_ENTRIES = 1; // per mint over the run
const MAX_MAIN_ENTRIES = 48; // total momentum entries over the run
const LOSS_BUDGET = 0.35; // stop opening main trades once equity is this far under water
const BUY_SLIP_BPS = 1500;
const PROBE_SOL = 0.012;
const TARGET_COINS = 24;
const PACE_SLOTS = 42000; // aim to have the coin count done by here

interface Trade {
  slot: number;
  sol: number; // signed: + buy, - sell
  user: string;
  price: number;
}

interface Curve {
  mint: string;
  createdSlot: number | null;
  vq: number; // virtual quote reserves (lamports, as float)
  vt: number; // virtual token reserves
  rq: number; // real quote reserves in SOL
  complete: boolean;
  tape: Trade[];
}

interface Held {
  entrySlot: number;
  peakValue: number;
  lastAddSlot: number;
  lastBuyPrice: number;
  invested: number; // SOL sent in buys (approx, for stake cap)
  tpDone: boolean;
  probe: boolean;
}

interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

let caps = { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16 };
let txFeeSol = 0.000105;
let cashSol = 10;
let startCashSol = 10;
let mainEntries = 0;
let orderSeq = 0;
let firstSlot = -1;

const curves = new Map<string, Curve>();
const positions = new Map<string, { tokens: number; costSol: number }>();
const held = new Map<string, Held>();
const pending = new Map<string, Order>(); // client_id -> order sent
const entriesPerMint = new Map<string, number>();
const exitedAt = new Map<string, number>();
const roundTripped = new Set<string>(); // mints with a filled buy >= 0.01 SOL
const bigSellFlag = new Set<string>();

function curveOf(mint: string): Curve {
  let c = curves.get(mint);
  if (!c) {
    c = { mint, createdSlot: null, vq: 0, vt: 0, rq: 0, complete: false, tape: [] };
    curves.set(mint, c);
  }
  return c;
}

function priceOf(c: Curve): number {
  return c.vt > 0 ? c.vq / c.vt : 0;
}

/** SOL received if the whole position were sold now, fees and tx fee included. */
function closeValue(c: Curve, tokens: number): number {
  if (tokens <= 0 || c.vt <= 0) return 0;
  return ((tokens * c.vq) / (c.vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - txFeeSol;
}

function maxBuySol(c: Curve): number {
  return (c.rq * caps.max_order_bps_of_real_reserve) / 10000;
}

function pendingFor(mint: string, side: 'buy' | 'sell'): boolean {
  for (const o of pending.values()) if (o.mint === mint && o.side === side) return true;
  return false;
}

function committedCount(): number {
  const mints = new Set<string>(positions.keys());
  for (const o of pending.values()) if (o.side === 'buy') mints.add(o.mint);
  return mints.size;
}

function freeCashSol(): number {
  let free = cashSol;
  for (const o of pending.values()) {
    free -= txFeeSol;
    if (o.side === 'buy') free -= Number(o.quote_lamports) / LAMPORTS;
  }
  return free;
}

interface WindowStats {
  net: number;
  buys: number;
  buyers: number;
  sellShare: number;
  topBuyerShare: number;
  up: number;
  nearHigh: number;
}

function windowStats(c: Curve, now: number, window: number): WindowStats | null {
  const from = now - window;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let high = 0;
  let firstPrice = 0;
  const byUser = new Map<string, number>();
  for (const t of c.tape) {
    if (t.slot <= from) continue;
    if (firstPrice === 0) firstPrice = t.price;
    if (t.price > high) high = t.price;
    if (t.sol > 0) {
      buySol += t.sol;
      buys += 1;
      byUser.set(t.user, (byUser.get(t.user) ?? 0) + t.sol);
    } else {
      sellSol -= t.sol;
    }
  }
  if (buys === 0 || firstPrice === 0) return null;
  let top = 0;
  for (const v of byUser.values()) if (v > top) top = v;
  const price = priceOf(c);
  return {
    net: buySol - sellSol,
    buys,
    buyers: byUser.size,
    sellShare: buySol + sellSol > 0 ? sellSol / (buySol + sellSol) : 0,
    topBuyerShare: buySol > 0 ? top / buySol : 1,
    up: price / firstPrice - 1,
    nearHigh: high > 0 ? price / high : 0,
  };
}

function flowNet(c: Curve, now: number, window: number): number {
  let net = 0;
  for (const t of c.tape) if (t.slot > now - window) net += t.sol;
  return net;
}

/** Entry score, or -1 when the curve does not qualify. Higher is stronger. */
function entryScore(c: Curve, now: number): number {
  if (c.complete || c.createdSlot === null) return -1;
  if (now - c.createdSlot < MIN_AGE) return -1;
  if (c.rq < MIN_RQ || c.rq > MAX_RQ) return -1;
  if ((entriesPerMint.get(c.mint) ?? 0) >= MAX_ENTRIES) return -1;
  const exited = exitedAt.get(c.mint);
  if (exited !== undefined && now - exited < COOLDOWN) return -1;
  const s = windowStats(c, now, WINDOW);
  if (!s) return -1;
  if (s.net < MIN_NET || s.buys < MIN_BUYS || s.buyers < MIN_BUYERS) return -1;
  if (s.up < MIN_UP || s.up > MAX_UP) return -1;
  if (s.nearHigh < NEAR_HIGH) return -1;
  if (s.sellShare > MAX_SELL_SHARE || s.topBuyerShare > MAX_BUYER_SHARE) return -1;
  // Rank by inflow relative to curve size, breadth of buyers, and price push,
  // with a mild penalty for curves that already ran a lot in the window.
  return (s.net / Math.max(1, c.rq)) * 2 + s.buyers * 0.08 + Math.min(s.up, 0.6) - s.sellShare * 0.5;
}

function decide(now: number, tradedMints: Set<string>): Order[] {
  const orders: Order[] = [];
  const send = (o: Omit<Order, 'client_id'>) => {
    if (orders.length >= caps.max_orders_per_batch) return false;
    const full: Order = { ...o, client_id: `o${++orderSeq}` };
    orders.push(full);
    pending.set(full.client_id, full);
    return true;
  };
  const sellAll = (mint: string) => {
    const pos = positions.get(mint);
    if (!pos || pos.tokens <= 0 || pendingFor(mint, 'sell')) return;
    send({
      side: 'sell',
      mint,
      token_amount: String(Math.floor(pos.tokens)),
      max_slippage_bps: 10000,
    });
  };

  // ---- exits -------------------------------------------------------------
  for (const [mint, h] of held) {
    const pos = positions.get(mint);
    const c = curves.get(mint);
    if (!pos || !c) continue;
    if (h.probe) {
      sellAll(mint);
      continue;
    }
    const value = closeValue(c, pos.tokens);
    if (value > h.peakValue) h.peakValue = value;
    const cost = pos.costSol;
    const age = now - h.entrySlot;
    let exit = false;
    if (value <= cost * (1 - STOP_LOSS)) exit = true;
    else if (h.peakValue >= cost * (1 + TRAIL_ARM) && value <= h.peakValue * (1 - TRAIL)) exit = true;
    else if (bigSellFlag.has(mint) && value < cost * 1.3) exit = true;
    else if (flowNet(c, now, FADE_WINDOW) < FADE_NET && value < cost * 1.05) exit = true;
    else if (age > (value > cost * 1.3 ? MAX_HOLD_UP : MAX_HOLD)) exit = true;
    if (exit) {
      sellAll(mint);
      continue;
    }
    if (!h.tpDone && value >= cost * TP_MULT && !pendingFor(mint, 'sell')) {
      h.tpDone = true;
      send({
        side: 'sell',
        mint,
        token_amount: String(Math.floor(pos.tokens / 2)),
        max_slippage_bps: 10000,
      });
    }
  }
  bigSellFlag.clear();

  // ---- pyramid adds --------------------------------------------------------
  let exposure = 0;
  for (const [mint, h] of held) {
    if (!h.probe) exposure += Math.max(h.invested, positions.get(mint)?.costSol ?? 0);
  }
  for (const [mint, h] of held) {
    if (h.probe || orders.length >= caps.max_orders_per_batch) continue;
    const pos = positions.get(mint);
    const c = curves.get(mint);
    if (!pos || !c || c.complete) continue;
    if (pendingFor(mint, 'buy') || pendingFor(mint, 'sell')) continue;
    if (now - h.lastAddSlot < ADD_GAP) continue;
    if (h.invested >= STAKE_SOL || exposure >= MAX_EXPOSURE) continue;
    const value = closeValue(c, pos.tokens);
    if (value < pos.costSol * 1.02) continue; // only add into real strength: a position merely near cost has not proven itself, and each add pays ~1.25% curve fee plus slippage
    if (priceOf(c) < h.lastBuyPrice * 0.99) continue;
    if (flowNet(c, now, WINDOW) < 0.2) continue;
    const amount = Math.min(ADD_SOL, maxBuySol(c), STAKE_SOL - h.invested, MAX_EXPOSURE - exposure);
    if (amount < 0.02 || freeCashSol() < amount + txFeeSol) continue;
    if (
      send({
        side: 'buy',
        mint,
        quote_lamports: String(Math.floor(amount * LAMPORTS)),
        max_slippage_bps: BUY_SLIP_BPS,
      })
    ) {
      h.invested += amount;
      h.lastAddSlot = now;
      h.lastBuyPrice = priceOf(c);
      exposure += amount;
    }
  }

  // ---- new entries, best score first --------------------------------------
  const mainOpen = [...held.values()].filter((h) => !h.probe).length;
  const pendingBuys = [...pending.values()].filter((o) => o.side === 'buy').length;
  let equity = cashSol;
  for (const [mint, pos] of positions) {
    const c = curves.get(mint);
    if (c) equity += closeValue(c, pos.tokens);
  }
  const budgetOk = equity > startCashSol - LOSS_BUDGET && mainEntries < MAX_MAIN_ENTRIES;
  if (budgetOk && mainOpen + pendingBuys < MAX_MAIN && committedCount() < caps.max_open_positions) {
    const candidates: { c: Curve; score: number }[] = [];
    for (const mint of tradedMints) {
      if (held.has(mint) || positions.has(mint) || pendingFor(mint, 'buy')) continue;
      const c = curves.get(mint);
      if (!c) continue;
      const score = entryScore(c, now);
      if (score >= 0) candidates.push({ c, score });
    }
    candidates.sort((a, b) => b.score - a.score);
    let slotsLeft = Math.min(
      MAX_MAIN - mainOpen - pendingBuys,
      caps.max_open_positions - committedCount(),
    );
    for (const { c } of candidates) {
      if (slotsLeft <= 0 || orders.length >= caps.max_orders_per_batch) break;
      if (exposure >= MAX_EXPOSURE) break;
      const amount = Math.min(INITIAL_SOL, maxBuySol(c));
      if (amount < 0.02 || freeCashSol() < amount + txFeeSol) continue;
      if (
        send({
          side: 'buy',
          mint: c.mint,
          quote_lamports: String(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: BUY_SLIP_BPS,
        })
      ) {
        held.set(c.mint, {
          entrySlot: now,
          peakValue: 0,
          lastAddSlot: now,
          lastBuyPrice: priceOf(c),
          invested: amount,
          tpDone: false,
          probe: false,
        });
        entriesPerMint.set(c.mint, (entriesPerMint.get(c.mint) ?? 0) + 1);
        mainEntries += 1;
        exposure += amount;
        slotsLeft -= 1;
      }
    }
  }

  // ---- guardrail probes -----------------------------------------------------
  const elapsed = firstSlot >= 0 ? now - firstSlot : 0;
  const paceTarget = Math.min(TARGET_COINS, (TARGET_COINS * elapsed) / PACE_SLOTS + 2);
  const probeOpen = [...held.values()].some((h) => h.probe) || pendingForProbe();
  if (
    roundTripped.size < paceTarget &&
    !probeOpen &&
    committedCount() < caps.max_open_positions &&
    orders.length < caps.max_orders_per_batch
  ) {
    for (const mint of tradedMints) {
      if (held.has(mint) || positions.has(mint) || roundTripped.has(mint)) continue;
      if (pendingFor(mint, 'buy')) continue;
      const c = curves.get(mint);
      if (!c || c.complete || c.rq < 2) continue;
      if (maxBuySol(c) < PROBE_SOL) continue;
      if (freeCashSol() < PROBE_SOL + txFeeSol) break;
      if (
        send({
          side: 'buy',
          mint,
          quote_lamports: String(Math.floor(PROBE_SOL * LAMPORTS)),
          max_slippage_bps: 10000,
        })
      ) {
        held.set(mint, {
          entrySlot: now,
          peakValue: 0,
          lastAddSlot: now,
          lastBuyPrice: priceOf(c),
          invested: PROBE_SOL,
          tpDone: true,
          probe: true,
        });
      }
      break;
    }
  }

  return orders;
}

function pendingForProbe(): boolean {
  for (const o of pending.values()) {
    if (o.side === 'buy' && held.get(o.mint)?.probe) return true;
  }
  return false;
}

// ---- wire protocol ---------------------------------------------------------
function handleBatch(batch: any): Order[] {
  const now: number = batch.slot;
  if (firstSlot < 0) firstSlot = now;

  for (const f of batch.fills ?? []) {
    pending.delete(f.client_id);
    if (f.side === 'buy' && f.status === 'filled' && Number(f.quote_lamports) >= 0.01 * LAMPORTS) {
      roundTripped.add(f.mint);
    }
    if (f.side === 'sell' && f.status === 'filled') {
      const pos = positions.get(f.mint);
      const soldAll = !pos || Number(f.token_amount) >= pos.tokens * 0.99;
      if (soldAll && held.has(f.mint)) {
        held.delete(f.mint);
        exitedAt.set(f.mint, now);
      }
    }
    if (f.status !== 'filled' && f.side === 'buy') {
      // A rejected/failed first buy leaves a held record with no position:
      // drop it so the slot and the mint are free again.
      const h = held.get(f.mint);
      if (h && !positions.has(f.mint) && !pendingFor(f.mint, 'buy')) {
        held.delete(f.mint);
        exitedAt.set(f.mint, now);
      }
    }
  }

  cashSol = Number(batch.account.cash_lamports) / LAMPORTS;
  positions.clear();
  for (const p of batch.account.positions ?? []) {
    const tokens = Number(p.token_amount);
    if (tokens > 0) {
      positions.set(p.mint, { tokens, costSol: Number(p.cost_lamports) / LAMPORTS });
    }
  }
  // Positions closed by the harness (complete / flatten) drop their record.
  for (const mint of [...held.keys()]) {
    if (!positions.has(mint) && !pendingFor(mint, 'buy')) held.delete(mint);
  }

  for (const m of batch.marks ?? []) {
    const c = curveOf(m.mint);
    c.vq = Number(m.virtual_quote_reserves);
    c.vt = Number(m.virtual_token_reserves);
    c.rq = Number(m.real_quote_reserves) / LAMPORTS;
  }

  const tradedMints = new Set<string>();
  for (const e of batch.events ?? []) {
    const c = curveOf(e.mint);
    if (e.event === 'CreateEvent') {
      c.createdSlot = e.slot;
      c.vq = Number(e.virtual_quote_reserves);
      c.vt = Number(e.virtual_token_reserves);
      c.rq = 0;
    } else if (e.event === 'TradeEvent') {
      c.vq = Number(e.virtual_quote_reserves);
      c.vt = Number(e.virtual_token_reserves);
      c.rq = Number(e.real_quote_reserves) / LAMPORTS;
      const sol = Number(e.sol_amount) / LAMPORTS;
      c.tape.push({
        slot: e.slot,
        sol: e.is_buy ? sol : -sol,
        user: e.user,
        price: priceOf(c),
      });
      if (c.tape.length > 600) c.tape.splice(0, c.tape.length - 600);
      tradedMints.add(e.mint);
      if (!e.is_buy && sol >= BIG_SELL_SOL && held.has(e.mint)) bigSellFlag.add(e.mint);
    } else if (e.event === 'CompleteEvent') {
      c.complete = true;
    }
  }

  return decide(now, tradedMints);
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let idx: number;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      caps = msg.caps;
      txFeeSol =
        (Number(msg.fees.base_fee_lamports) + Number(msg.fees.priority_fee_lamports)) / LAMPORTS;
      cashSol = Number(msg.capital.lamports) / LAMPORTS;
      startCashSol = cashSol;
    } else if (msg.type === 'batch') {
      const orders = handleBatch(msg);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
});
