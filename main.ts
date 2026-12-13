// Pump.fun Paper Sprint: Sharpest 6h Trader Wins
// Protocol: agent-fun/replay/v2  -  reads NDJSON on stdin, replies one JSON line per batch.
// Deterministic: no Date.now / Math.random in decisions.

import * as readline from "node:readline";

const LAMPORTS = (sol: number): bigint => BigInt(Math.round(sol * 1e9));
const PCT = (ratio: number): bigint => BigInt(Math.round(ratio * 100));
const minBig = (a: bigint, b: bigint): bigint => (a < b ? a : b);

const CFG = {
  entryMinPriceMult: 1.08,
  entryMaxPriceMult: 1.35,
  entryMaxAge: 250,
  entryMinBuyers: 6,
  entryMinBuyVol: LAMPORTS(3.0),
  entryMaxSellRatio: 0.35,
  entryMinRealSol: LAMPORTS(4),
  maxEntries: 30,
  maxEntriesRelaxed: 70,
  entryCooldownSlots: 15,
  maxPositions: 5,
  cashFloor: LAMPORTS(1.5),
  sizeCap: LAMPORTS(0.5),
  sizePctNum: 8n,
  sizePctDen: 1000n,
  sizeMin: LAMPORTS(0.02),

  stopLoss: -0.04,
  takeProfit: 0.20,
  trailStart: 0.08,
  trailDrop: 0.06,
  timeExitSlots: 300,

  stubRealSol: LAMPORTS(35),
  stubTimeExitSlots: 3500,
  stubHalfTakeProfit: 0.7,
  stubFullTakeProfit: 1.6,
  stubTrailDrop: 0.12,

  sellSpikeDrop: 0.04,
  sellSpikeRatio: 1.5,
  sellSpikeMin: LAMPORTS(0.2),

  relaxAfterSlots: 25000,
  relaxMinMints: 25,
  relaxMaxAge: 700,
  relaxMinBuyers: 2,
  relaxMinBuyVol: LAMPORTS(0.3),
  relaxSizeCap: LAMPORTS(0.05),

  buySlippageBps: 300,
  sellSlippageBps: 500,
};

type MintState = {
  mint: string;
  createSlot: number;
  createPrice: number;
  buyers: Set<string>;
  buyVol: bigint;
  sellVol: bigint;
  lastPrice: number;
  realSol: bigint;
  peakPrice: number;
  batchStartPrice: number;
  batchStartBuyVol: bigint;
  batchStartSellVol: bigint;
};

type Position = {
  mint: string;
  entryPrice: number;
  peakPrice: number;
  entrySlot: number;
  tokenAmount: bigint;
  halfSold: boolean;
  stub: boolean;
};

const mints = new Map<string, MintState>();
const positions = new Map<string, Position>();
const exited = new Set<string>();
const pendingBuys = new Map<string, { mint: string; price: number; slot: number }>();

let cash = 0n;
let firstSlot: number | null = null;
let orderSeq = 0;
let enteredCount = 0;
let lastEntrySlot: number | null = null;

function priceOf(vSol: number, vTok: number): number {
  if (!(vTok > 0) || !(vSol > 0)) return 0;
  return vSol / vTok;
}

function num(v: unknown): number {
  if (v === undefined || v === null) return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function big(v: unknown): bigint {
  if (v === undefined || v === null) return 0n;
  try {
    return BigInt(String(v));
  } catch {
    const n = Number(v);
    return Number.isFinite(n) ? BigInt(Math.round(n)) : 0n;
  }
}

function getMint(mint: string): MintState {
  let m = mints.get(mint);
  if (!m) {
    m = {
      mint,
      createSlot: -1,
      createPrice: 0,
      buyers: new Set(),
      buyVol: 0n,
      sellVol: 0n,
      lastPrice: 0,
      realSol: 0n,
      peakPrice: 0,
      batchStartPrice: 0,
      batchStartBuyVol: 0n,
      batchStartSellVol: 0n,
    };
    mints.set(mint, m);
  }
  return m;
}

function applyEvent(ev: Record<string, unknown>): void {
  const mint = String(ev.mint ?? "");
  if (!mint) return;
  const slot = num(ev.slot);
  const m = getMint(mint);

  if (ev.event === "CreateEvent") {
    const p = priceOf(num(ev.virtual_sol_reserves), num(ev.virtual_token_reserves));
    if (m.createSlot < 0) m.createSlot = slot;
    if (p > 0) {
      m.createPrice = p;
      m.lastPrice = p;
      m.peakPrice = Math.max(m.peakPrice, p);
    }
    if (ev.real_sol_reserves !== undefined) m.realSol = big(ev.real_sol_reserves);
    return;
  }

  if (ev.event === "TradeEvent") {
    const p = priceOf(num(ev.virtual_sol_reserves), num(ev.virtual_token_reserves));
    if (p > 0) {
      m.lastPrice = p;
      m.peakPrice = Math.max(m.peakPrice, p);
    }
    const amt = big(ev.sol_amount);
    if (ev.is_buy === true || ev.is_buy === "true") {
      m.buyVol += amt;
      const user = String(ev.user ?? "");
      if (user) m.buyers.add(user);
    } else {
      m.sellVol += amt;
    }
    if (ev.real_sol_reserves !== undefined) m.realSol = big(ev.real_sol_reserves);
    return;
  }
}

function applyMark(mk: Record<string, unknown>): void {
  const mint = String(mk.mint ?? "");
  if (!mint) return;
  const m = getMint(mint);
  let p = priceOf(num(mk.virtual_quote_reserves), num(mk.virtual_token_reserves));
  if (p <= 0) p = priceOf(num(mk.real_quote_reserves), num(mk.real_token_reserves));
  if (p > 0) {
    m.lastPrice = p;
    m.peakPrice = Math.max(m.peakPrice, p);
  }
}

function syncAccount(acct: Record<string, unknown> | undefined, slot: number): void {
  if (!acct) return;
  if (acct.cash_lamports !== undefined) cash = big(acct.cash_lamports);

  const seen = new Set<string>();
  const list = Array.isArray(acct.positions) ? (acct.positions as Record<string, unknown>[]) : [];
  for (const p of list) {
    const mint = String(p.mint ?? "");
    if (!mint) continue;
    seen.add(mint);
    const tok = big(p.token_amount);
    let pos = positions.get(mint);
    if (!pos) {
      const m = getMint(mint);
      let entryPrice = m.lastPrice > 0 ? m.lastPrice : m.createPrice;
      let entrySlot = slot;
      for (const [, pend] of pendingBuys) {
        if (pend.mint === mint) {
          entryPrice = pend.price;
          entrySlot = pend.slot;
          break;
        }
      }
      pos = {
        mint,
        entryPrice,
        peakPrice: Math.max(entryPrice, m.lastPrice),
        entrySlot,
        tokenAmount: tok,
        halfSold: false,
        stub: m.realSol >= CFG.stubRealSol,
      };
      positions.set(mint, pos);
      enteredCount += 1;
    }
    pos.tokenAmount = tok;
    const m = getMint(mint);
    if (m.lastPrice > 0) pos.peakPrice = Math.max(pos.peakPrice, m.lastPrice);
    if (m.realSol >= CFG.stubRealSol) pos.stub = true;
  }

  for (const [mint] of positions) {
    if (!seen.has(mint)) {
      positions.delete(mint);
      exited.add(mint);
    }
  }
}

type Order = Record<string, unknown>;

function nextClientId(): string {
  orderSeq += 1;
  return `o${orderSeq}`;
}

function sellOrder(mint: string, tokenAmount: bigint): Order | null {
  if (tokenAmount <= 0n) return null;
  return {
    side: "sell",
    client_id: nextClientId(),
    mint,
    token_amount: tokenAmount.toString(),
    max_slippage_bps: CFG.sellSlippageBps,
  };
}

function decideExits(slot: number, orders: Order[]): void {
  for (const pos of positions.values()) {
    const m = getMint(pos.mint);
    const price = m.lastPrice > 0 ? m.lastPrice : pos.entryPrice;
    if (!(pos.entryPrice > 0) || !(price > 0)) continue;
    pos.peakPrice = Math.max(pos.peakPrice, price);

    const fromEntry = price / pos.entryPrice - 1;
    const ageHeld = slot - pos.entrySlot;
    const stub = pos.stub || m.realSol >= CFG.stubRealSol;

    const batchSell = m.sellVol - m.batchStartSellVol;
    const batchBuy = m.buyVol - m.batchStartBuyVol;
    const startP = m.batchStartPrice;
    const dropped = startP > 0 && price <= startP * (1 - CFG.sellSpikeDrop);
    const sellDominant =
      batchSell >= CFG.sellSpikeMin && batchSell > (batchBuy * PCT(CFG.sellSpikeRatio)) / 100n;

    if (dropped && sellDominant) {
      const o = sellOrder(pos.mint, pos.tokenAmount);
      if (o) orders.push(o);
      continue;
    }

    if (stub) {
      const fromPeak = pos.peakPrice > 0 ? price / pos.peakPrice - 1 : 0;
      if (!pos.halfSold && fromEntry >= CFG.stubHalfTakeProfit) {
        const o = sellOrder(pos.mint, pos.tokenAmount / 2n);
        if (o) {
          orders.push(o);
          pos.halfSold = true;
        }
        continue;
      }
      if (pos.halfSold) {
        if (fromEntry >= CFG.stubFullTakeProfit || fromPeak <= -CFG.stubTrailDrop) {
          const o = sellOrder(pos.mint, pos.tokenAmount);
          if (o) orders.push(o);
          continue;
        }
      }
      if (ageHeld >= CFG.stubTimeExitSlots) {
        const o = sellOrder(pos.mint, pos.tokenAmount);
        if (o) orders.push(o);
        continue;
      }
      continue;
    }

    let exit = false;
    if (fromEntry <= CFG.stopLoss) exit = true;
    else if (fromEntry >= CFG.takeProfit) exit = true;
    else if (pos.peakPrice >= pos.entryPrice * (1 + CFG.trailStart)) {
      const fromPeak = price / pos.peakPrice - 1;
      if (fromPeak <= -CFG.trailDrop) exit = true;
    }
    if (ageHeld >= CFG.timeExitSlots) exit = true;

    if (exit) {
      const o = sellOrder(pos.mint, pos.tokenAmount);
      if (o) orders.push(o);
    }
  }
}

function pendingBuysHasMint(mint: string): boolean {
  for (const p of pendingBuys.values()) if (p.mint === mint) return true;
  return false;
}

function decideEntries(slot: number, orders: Order[]): void {
  const elapsed = firstSlot === null ? 0 : slot - firstSlot;
  const relaxed = elapsed > CFG.relaxAfterSlots && enteredCount < CFG.relaxMinMints;
  const maxEntries = relaxed ? CFG.maxEntriesRelaxed : CFG.maxEntries;

  if (enteredCount + pendingBuys.size >= maxEntries) return;
  if (lastEntrySlot !== null && slot - lastEntrySlot < CFG.entryCooldownSlots) return;

  const maxAge = relaxed ? CFG.relaxMaxAge : CFG.entryMaxAge;
  const minBuyers = relaxed ? CFG.relaxMinBuyers : CFG.entryMinBuyers;
  const minBuyVol = relaxed ? CFG.relaxMinBuyVol : CFG.entryMinBuyVol;
  const sizeCap = relaxed ? minBig(CFG.sizeCap, CFG.relaxSizeCap) : CFG.sizeCap;

  const candidates: MintState[] = [];
  for (const m of mints.values()) {
    if (positions.has(m.mint) || exited.has(m.mint) || pendingBuysHasMint(m.mint)) continue;
    if (m.createSlot < 0 || m.createPrice <= 0) continue;
    const age = slot - m.createSlot;
    if (age < 0 || age > maxAge) continue;
    const price = m.lastPrice > 0 ? m.lastPrice : m.createPrice;
    const mult = price / m.createPrice;
    if (mult < CFG.entryMinPriceMult || mult > CFG.entryMaxPriceMult) continue;
    if (m.buyers.size < minBuyers) continue;
    if (m.buyVol < minBuyVol) continue;
    if (m.sellVol > (m.buyVol * PCT(CFG.entryMaxSellRatio)) / 100n) continue;
    if (m.realSol < CFG.entryMinRealSol) continue;
    candidates.push(m);
  }

  candidates.sort((a, b) => {
    if (b.buyVol !== a.buyVol) return b.buyVol > a.buyVol ? 1 : -1;
    return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
  });

  let reserved = 0n;
  for (const m of candidates) {
    if (positions.size + pendingBuys.size >= CFG.maxPositions) break;
    const price = m.lastPrice > 0 ? m.lastPrice : m.createPrice;
    const pctReal = (m.realSol * CFG.sizePctNum) / CFG.sizePctDen;
    let size = pctReal < sizeCap ? pctReal : sizeCap;
    const spendable = cash - CFG.cashFloor - reserved;
    if (spendable < size) size = spendable;
    if (size < CFG.sizeMin) continue;

    const cid = nextClientId();
    reserved += size;
    lastEntrySlot = slot;
    pendingBuys.set(cid, { mint: m.mint, price, slot });
    orders.push({
      side: "buy",
      client_id: cid,
      mint: m.mint,
      quote_lamports: size.toString(),
      max_slippage_bps: CFG.buySlippageBps,
    });
    break;
  }
}

function handleBatch(msg: Record<string, unknown>): void {
  const seq = msg.seq;
  const slot = num(msg.slot);
  if (firstSlot === null) firstSlot = slot;

  for (const m of mints.values()) {
    m.batchStartPrice = m.lastPrice;
    m.batchStartBuyVol = m.buyVol;
    m.batchStartSellVol = m.sellVol;
  }

  const events = Array.isArray(msg.events) ? (msg.events as Record<string, unknown>[]) : [];
  for (const ev of events) applyEvent(ev);
  const marks = Array.isArray(msg.marks) ? (msg.marks as Record<string, unknown>[]) : [];
  for (const mk of marks) applyMark(mk);

  const fills = Array.isArray(msg.fills) ? msg.fills : [];
  for (const f of fills) {
    const fill = f as Record<string, unknown>;
    const cid = String(fill.client_id ?? "");
    const status = String(fill.status ?? "");
    if (!cid) continue;
    if (status === "rejected" || status === "failed" || status === "error") pendingBuys.delete(cid);
  }

  syncAccount(msg.account as Record<string, unknown> | undefined, slot);
  for (const [cid, pend] of pendingBuys) {
    if (positions.has(pend.mint)) pendingBuys.delete(cid);
  }

  const orders: Order[] = [];
  decideExits(slot, orders);
  decideEntries(slot, orders);

  process.stdout.write(JSON.stringify({ type: "reply", seq: seq, orders }) + "\n");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line: string) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return;
  }
  if (msg.type === "hello") {
    const acct = msg.account as Record<string, unknown> | undefined;
    if (acct && acct.cash_lamports !== undefined) cash = big(acct.cash_lamports);
    return;
  }
  if (msg.type === "batch") {
    handleBatch(msg);
    return;
  }
  if (msg.type === "done") {
    rl.close();
  }
});
rl.on("close", () => process.exit(0));
