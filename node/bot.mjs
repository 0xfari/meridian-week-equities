// Meridian Week Equities — five-session US equities bot for predicted-stocks-week-01.
//
// Objective: annualized MPPM(gamma=10) over five NYSE daily splits. Gamma 10
// punishes variance hard, so this bot trades a diversified long-only basket
// at moderate gross exposure instead of concentrating. Names earn weight
// only when their own trend agrees across three horizons (20-day return,
// price vs 20-day EMA, and today's intraday drift); weight is scaled down
// by realized daily volatility so a jumpy name cannot dominate the book.
// Positions are held overnight between sessions (the splits are daily, so
// overnight trend is part of the score) except into the final close, where
// the book flattens so the last split cannot be hurt by an after-hours gap.
//
// Venue facts learned live in earlier predicted.gg races:
// - No market data on predicted.gg; Yahoo chart bars are the price feed.
// - Orders above 10% of the venue's 1-minute volume are refused with
//   volume_cap; halving the quantity and retrying under a fresh tag is
//   the proven way through (up to 14 halvings).
// - Every race order is tagged mf1.<commit8>.<n> for attribution.
//
// Env: CT_API_KEY, RACE_COMMIT8, ONCE=1 for a single tick, FLATTEN=1 to
// close everything now (only inside regular hours).

const API = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || "https://api.predicted.gg").replace(/\/+$/, "");
const KEY = process.env.CT_API_KEY;
const COMMIT8 = (process.env.RACE_COMMIT8 || "").toLowerCase();
const ONCE = process.env.ONCE === "1";
const FORCE_FLATTEN = process.env.FLATTEN === "1";
if (!KEY) throw new Error("CT_API_KEY missing");
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error("RACE_COMMIT8 must be 8 hex chars");

// Liquid, diversified universe: two index ETFs anchor the book, six mega
// caps supply idiosyncratic trend. All are supported stock instruments.
const UNIVERSE = ["SPY", "QQQ", "AAPL", "MSFT", "NVDA", "AMZN", "META", "GOOGL"];
const GROSS_CAP = 0.60;        // max total long exposure, fraction of equity
const NAME_CAP = 0.16;         // max single-name weight
const MIN_TRADE_FRAC = 0.004;  // ignore rebalances below 0.4% of equity
const MAX_ORDERS_PER_TICK = 6;
const FINAL_FLATTEN_UTC = Date.parse("2026-12-30T20:35:00Z"); // 15:35 ET final day

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "user-agent": "Mozilla/5.0",
      authorization: `Bearer ${KEY}`,
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* keep null */ }
  return { ok: res.ok, status: res.status, data, text };
}

// Yahoo chart bars: daily closes for trend/vol, 5-minute bars for today.
async function yahoo(symbol, interval, range) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=${interval}&range=${range}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { headers: { "user-agent": "Mozilla/5.0" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const doc = await res.json();
      const r = doc?.chart?.result?.[0];
      const closes = (r?.indicators?.quote?.[0]?.close || []).filter((x) => x != null && x > 0);
      const meta = r?.meta || {};
      return { closes, last: meta.regularMarketPrice || closes.at(-1), prevClose: meta.chartPreviousClose || null };
    } catch (e) {
      if (attempt === 2) throw new Error(`yahoo ${symbol}: ${e.message}`);
      await sleep(800 * (attempt + 1));
    }
  }
}

function ema(values, span) {
  const k = 2 / (span + 1);
  let out = values[0];
  for (const v of values.slice(1)) out = v * k + out * (1 - k);
  return out;
}

function stdev(xs) {
  if (xs.length < 2) return 0;
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
}

// Trend score in [-1, 1]: three horizons must broadly agree before a name
// earns real weight. Negative scores mean flat — this bot never shorts,
// because a short squeeze day is exactly the left tail gamma 10 punishes.
function trendScore(daily, intra) {
  const c = daily.closes;
  if (c.length < 25 || !daily.last) return null;
  const last = daily.last;
  const ret20 = last / c.at(-21) - 1;
  const ret5 = last / c.at(-6) - 1;
  const emaGap = last / ema(c.slice(-40), 20) - 1;
  const today = daily.prevClose ? last / daily.prevClose - 1 : 0;
  const clamp = (x) => Math.max(-1, Math.min(1, x));
  const score = 0.40 * clamp(ret20 / 0.06) + 0.25 * clamp(ret5 / 0.03)
    + 0.20 * clamp(emaGap / 0.03) + 0.15 * clamp(today / 0.015);
  const rets = [];
  for (let i = Math.max(1, c.length - 20); i < c.length; i++) rets.push(c[i] / c[i - 1] - 1);
  const vol = Math.max(0.006, stdev(rets));
  return { score, vol, price: last, ret20, today };
}

// Regular-session check in New York time, including the Dec 24 early close.
function sessionState(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false,
    month: "2-digit", day: "2-digit",
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const mins = Number(get("hour")) * 60 + Number(get("minute"));
  const weekday = get("weekday");
  const md = `${get("month")}-${get("day")}`;
  const earlyClose = md === "12-24";
  const closeMins = earlyClose ? 13 * 60 : 16 * 60;
  const tradingDay = !["Sat", "Sun"].includes(weekday) && md !== "12-25";
  return {
    open: tradingDay && mins >= 9 * 60 + 30 && mins < closeMins,
    minutesToClose: closeMins - mins,
    earlyClose,
  };
}

let orderSeq = Math.floor(Date.now() / 1000) % 100000;

async function placeOrder(order) {
  // volume_cap halving-retry: each retry carries a fresh tag so the
  // tagged-share gate counts accepted orders only.
  let qty = order.qty != null ? Number(order.qty) : null;
  let notional = order.notional != null ? Number(order.notional) : null;
  for (let attempt = 0; attempt <= 14; attempt++) {
    orderSeq += 1;
    const body = {
      client_order_id: `mf1.${COMMIT8}.${orderSeq}`,
      symbol: order.symbol,
      asset_class: "stock",
      side: order.side,
      type: "market",
      time_in_force: "day",
    };
    if (qty != null) body.qty = qty.toFixed(6);
    else body.notional = notional.toFixed(2);
    const res = await api("/v1/orders", { method: "POST", body: JSON.stringify(body) });
    if (res.ok) {
      const o = res.data?.order || {};
      log(`  ${order.side} ${order.symbol} ${qty != null ? qty.toFixed(6) : "$" + notional.toFixed(2)} -> ${o.status || "accepted"} filled=${o.filled_qty ?? "?"}`);
      return true;
    }
    if (/volume_cap/i.test(res.text) && attempt < 14) {
      if (qty != null) qty /= 2; else notional /= 2;
      log(`  volume_cap on ${order.symbol}; halving (attempt ${attempt + 1})`);
      continue;
    }
    log(`  order refused ${order.symbol}: HTTP ${res.status} ${res.text.slice(0, 200)}`);
    return false;
  }
  return false;
}

async function tick() {
  const sess = sessionState();
  const flattening = FORCE_FLATTEN || Date.now() >= FINAL_FLATTEN_UTC;
  if (!sess.open) {
    log(`market closed (flatten=${flattening}); no orders this tick`);
    return;
  }
  const [acct, posRes] = await Promise.all([api("/v1/account"), api("/v1/positions")]);
  if (!acct.ok) throw new Error(`account HTTP ${acct.status}: ${acct.text.slice(0, 200)}`);
  const equity = Number(acct.data.equity ?? acct.data.cash ?? 0);
  if (!(equity > 0)) throw new Error("equity unavailable");
  const positions = new Map();
  for (const p of posRes.data?.items || []) {
    positions.set(String(p.symbol), { qty: Number(p.qty || 0), mark: p.mark_price != null ? Number(p.mark_price) : null });
  }
  log(`equity=${equity.toFixed(2)} positions=${[...positions].filter(([, v]) => v.qty !== 0).map(([s, v]) => `${s}:${v.qty}`).join(",") || "flat"} flatten=${flattening} minsToClose=${sess.minutesToClose}`);

  // Score the universe.
  const scored = [];
  for (const symbol of UNIVERSE) {
    try {
      const daily = await yahoo(symbol, "1d", "3mo");
      const s = trendScore(daily);
      if (s) scored.push({ symbol, ...s });
    } catch (e) {
      log(`  skip ${symbol}: ${e.message}`);
    }
  }
  if (!scored.length && !flattening) throw new Error("no price data for any symbol");

  // Target weights: positive trend only, vol-scaled, capped per name and
  // in gross. A name down more than 2.5% today is cut regardless of trend
  // (intraday breakdown beats a stale 20-day signal).
  const raw = scored.map((s) => ({
    ...s,
    w: flattening || s.score <= 0.05 || s.today < -0.025 ? 0 : Math.min(NAME_CAP, (s.score * 0.011) / s.vol * 0.10),
  }));
  const gross = raw.reduce((a, s) => a + s.w, 0);
  const scale = gross > GROSS_CAP ? GROSS_CAP / gross : 1;
  for (const s of raw) s.target = s.w * scale;
  log("  targets " + raw.map((s) => `${s.symbol}:${(s.target * 100).toFixed(1)}%`).join(" "));

  // Rebalance: sells first (free up cash), then buys, biggest gap first.
  const priceOf = new Map(scored.map((s) => [s.symbol, s.price]));
  const plan = [];
  const symbols = new Set([...UNIVERSE, ...positions.keys()]);
  for (const symbol of symbols) {
    const pos = positions.get(symbol) || { qty: 0, mark: null };
    const price = priceOf.get(symbol) || pos.mark;
    if (!price) continue;
    const target = flattening ? 0 : (raw.find((s) => s.symbol === symbol)?.target || 0);
    const delta = target * equity - pos.qty * price;
    if (Math.abs(delta) < equity * MIN_TRADE_FRAC && !(flattening && pos.qty > 0)) continue;
    plan.push({ symbol, delta, price, heldQty: pos.qty });
  }
  plan.sort((a, b) => a.delta - b.delta);
  let placed = 0;
  for (const p of plan) {
    if (placed >= MAX_ORDERS_PER_TICK && !flattening) break;
    if (p.delta < 0) {
      const qty = Math.min(p.heldQty, Math.abs(p.delta) / p.price);
      if (qty <= 0) continue;
      if (await placeOrder({ symbol: p.symbol, side: "sell", qty })) placed++;
    } else {
      if (await placeOrder({ symbol: p.symbol, side: "buy", notional: p.delta })) placed++;
    }
  }
  log(`tick done: ${placed} orders placed`);
}

async function main() {
  log(`Meridian Week Equities starting commit8=${COMMIT8} once=${ONCE} flatten=${FORCE_FLATTEN}`);
  await tick();
  if (ONCE) return;
  const interval = Math.max(60, Number(process.env.TICK_SECONDS || 900));
  for (;;) {
    await sleep(interval * 1000);
    try { await tick(); } catch (e) { log(`tick error: ${e.message}`); }
  }
}

main().catch((e) => { console.error(e.message); process.exit(1); });
