const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

// Public base URL for external links / webhooks.
// On Render you can set PUBLIC_BASE_URL=https://flexbot-qpf2.onrender.com
const BASE_URL = (process.env.PUBLIC_BASE_URL || "https://flexbot-qpf2.onrender.com").trim();
// Internal base URL for self-referential API calls (avoids deadlock on single-threaded hosts)
const INTERNAL_BASE = `http://localhost:${process.env.PORT || 3000}`;

// --- Master broadcast gate (prevents other EA instances from posting to your Telegram group) ---
// Configure in Render env:
// - MASTER_LOGIN=511253083
// - MASTER_SERVER=FTMO-Server
function isMasterBroadcaster(body) {
  const login = String(body?.account_login ?? "").trim();
  const server = String(body?.server ?? "").trim();
  const masterLogin = String(process.env.MASTER_LOGIN || process.env.MAIN_ACCOUNT_LOGIN || "511253083").trim();
  const masterServer = String(process.env.MASTER_SERVER || process.env.MAIN_ACCOUNT_SERVER || "FTMO-Server").trim();

  // If EA didn't send account info, deny.
  if (!login || !server) return false;

  return login === masterLogin && server === masterServer;
}

// Market close guard (NL time). Goal: avoid opening new trades near 23:00 NL close,
// especially on Friday to prevent weekend-hanging positions.
// Defaults:
// - Block new signals Friday from 22:30 Europe/Amsterdam until Sunday 23:05.
// - Also block every day from 22:55–23:05 as a safety window.
function inAmsterdamParts(tsMs = Date.now()) {
  const fmt = new Intl.DateTimeFormat("nl-NL", {
    timeZone: "Europe/Amsterdam",
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = fmt.formatToParts(new Date(tsMs));
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const weekday = (get("weekday") || "").toLowerCase(); // e.g., "vr", "za", "zo"
  const y = Number(get("year"));
  const m = Number(get("month"));
  const d = Number(get("day"));
  const hour = Number(get("hour"));
  const minute = Number(get("minute"));
  return { weekday, y, m, d, hour, minute, minutesOfDay: hour * 60 + minute };
}

function marketBlockedNow(tsMs = Date.now()) {
  const { weekday, minutesOfDay } = inAmsterdamParts(tsMs);

  // Weekend: no trading/signals.
  // Block from Friday 22:00 until Monday 00:10 (NL time).
  if (weekday.startsWith("vr") && minutesOfDay >= (22 * 60)) {
    return { blocked: true, reason: "market_closed_weekend" };
  }
  if (weekday.startsWith("za")) {
    return { blocked: true, reason: "market_closed_weekend" };
  }
  if (weekday.startsWith("zo")) {
    return { blocked: true, reason: "market_closed_weekend" };
  }
  if (weekday.startsWith("ma") && minutesOfDay < 10) {
    return { blocked: true, reason: "market_close_window" };
  }

  // Daily block window: 22:00 → 23:10 (NL time)
  // Vantage daily break for XAUUSD: ~22:00 close, ~23:05 reopen.
  if (minutesOfDay >= (22 * 60) && minutesOfDay < (23 * 60 + 10)) {
    return { blocked: true, reason: "market_close_window" };
  }

  return { blocked: false, reason: null };
}

// ---- Risk helpers (equity daily-loss + consecutive-loss + trend regime) ----
function dayKeyInTz(tz = "Europe/Prague", tsMs = Date.now()) {
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
  return fmt.format(new Date(tsMs));
}

// Start-of-day timestamp in a given IANA timezone (best-effort, DST-safe).
// We compute YYYY-MM-DD in tz, then attach the tz offset at noon (same day) and build an ISO string.
function startOfDayMsInTz(tz = "Europe/Amsterdam", tsMs = Date.now()) {
  const d = new Date(tsMs);

  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(d);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  const y = get("year");
  const m = get("month");
  const day = get("day");
  if (!y || !m || !day) return NaN;

  // Get offset for this local day (use noon local time to avoid DST edge at midnight).
  const noonUtcGuess = Date.UTC(Number(y), Number(m) - 1, Number(day), 12, 0, 0);
  const offParts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    timeZoneName: "shortOffset",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date(noonUtcGuess));
  const off = offParts.find((p) => p.type === "timeZoneName")?.value || "GMT";
  // off looks like "GMT+1" / "GMT+01:00" / "GMT-5".
  const mOff = String(off).match(/^GMT([+-]\d{1,2})(?::?(\d{2}))?$/);
  const hh = mOff ? mOff[1].padStart(3, mOff[1].startsWith("-") ? "-" : "+0") : "+00";
  const mm = mOff && mOff[2] ? mOff[2] : "00";
  const offset = `${hh}:${mm}`;

  const iso = `${y}-${m}-${day}T00:00:00${offset}`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : NaN;
}

function readJsonFileSafe(fp, fallback) {
  try {
    const raw = fs.readFileSync(fp, "utf8");
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeJsonFileSafe(fp, obj) {
  try {
    const dir = path.dirname(fp);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(fp, JSON.stringify(obj, null, 2), "utf8");
    return true;
  } catch {
    return false;
  }
}

function ema(values, period) {
  if (!Array.isArray(values) || values.length === 0) return NaN;
  const p = Math.max(1, Math.floor(period));
  const k = 2 / (p + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

function trendBiasFromCandles(candles, fast = 20, slow = 50) {
  if (!Array.isArray(candles) || candles.length < slow + 2) return { ok: false, bias: "none", strength: 0 };
  const closes = candles.map((c) => Number(c.close)).filter((x) => Number.isFinite(x));
  if (closes.length < slow + 2) return { ok: false, bias: "none", strength: 0 };
  const eFast = ema(closes.slice(-Math.max(fast * 3, slow + 2)), fast);
  const eSlow = ema(closes.slice(-Math.max(slow * 3, slow + 2)), slow);
  if (!Number.isFinite(eFast) || !Number.isFinite(eSlow)) return { ok: false, bias: "none", strength: 0 };
  // strength: how far apart the EMAs are relative to price (0-1 scale, capped)
  const mid = (eFast + eSlow) / 2;
  const gap = Math.abs(eFast - eSlow);
  const strength = mid > 0 ? Math.min(gap / mid * 100, 1.0) : 0;
  return { ok: true, bias: eFast >= eSlow ? "BUY" : "SELL", strength };
}

// ATR (Average True Range) from OHLC candles
function atr(candles, period = 14) {
  if (!Array.isArray(candles) || candles.length < period + 1) return NaN;
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const h = Number(candles[i].high);
    const l = Number(candles[i].low);
    const pc = Number(candles[i - 1].close);
    if (!Number.isFinite(h) || !Number.isFinite(l) || !Number.isFinite(pc)) continue;
    trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
  }
  if (trs.length < period) return NaN;
  // Use EMA-style ATR (Wilder smoothing)
  let a = trs.slice(0, period).reduce((s, v) => s + v, 0) / period;
  for (let i = period; i < trs.length; i++) a = (a * (period - 1) + trs[i]) / period;
  return a;
}

// RSI (Relative Strength Index)
function rsi(candles, period = 14) {
  if (!Array.isArray(candles) || candles.length < period + 1) return NaN;
  const closes = candles.map((c) => Number(c.close)).filter((x) => Number.isFinite(x));
  if (closes.length < period + 1) return NaN;
  let avgGain = 0, avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) avgGain += d; else avgLoss += Math.abs(d);
  }
  avgGain /= period;
  avgLoss /= period;
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    avgGain = (avgGain * (period - 1) + (d > 0 ? d : 0)) / period;
    avgLoss = (avgLoss * (period - 1) + (d < 0 ? Math.abs(d) : 0)) / period;
  }
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - (100 / (1 + rs));
}

// Find recent swing high/low for smarter SL placement
function findSwingLevels(candles, lookback = 20) {
  if (!Array.isArray(candles) || candles.length < lookback) return null;
  const recent = candles.slice(-lookback);
  const highs = recent.map((c) => Number(c.high)).filter((v) => Number.isFinite(v));
  const lows = recent.map((c) => Number(c.low)).filter((v) => Number.isFinite(v));
  if (highs.length === 0 || lows.length === 0) return null;
  return { swingHigh: Math.max(...highs), swingLow: Math.min(...lows) };
}

function riskStatePath(kind, symbol) {
  const sym = String(symbol || "XAUUSD").toUpperCase();
  return path.join(__dirname, "state", `${kind}-${sym}.json`);
}

function getAndUpdateDailyEquityStart({ symbol, tz, equityUsd }) {
  const dayKey = dayKeyInTz(tz);
  const fp = riskStatePath("risk-day", symbol);
  const st = readJsonFileSafe(fp, { dayKey: "", tz, startEquity: null, updatedAtMs: 0 });
  if (st.dayKey !== dayKey || !Number.isFinite(Number(st.startEquity)) || Number(st.startEquity) <= 0) {
    const next = { dayKey, tz, startEquity: equityUsd, updatedAtMs: Date.now() };
    writeJsonFileSafe(fp, next);
    return next;
  }
  st.updatedAtMs = Date.now();
  writeJsonFileSafe(fp, st);
  return st;
}

function getAndUpdateDailyBalanceStart({ symbol, tz, balanceUsd }) {
  const dayKey = dayKeyInTz(tz);
  const fp = riskStatePath("balance-day", symbol);
  const st = readJsonFileSafe(fp, { dayKey: "", tz, startBalance: null, updatedAtMs: 0 });
  if (st.dayKey !== dayKey || !Number.isFinite(Number(st.startBalance)) || Number(st.startBalance) <= 0) {
    const next = { dayKey, tz, startBalance: balanceUsd, updatedAtMs: Date.now() };
    writeJsonFileSafe(fp, next);
    return next;
  }
  st.updatedAtMs = Date.now();
  writeJsonFileSafe(fp, st);
  return st;
}

function getConsecutiveLosses({ symbol, tz }) {
  const dayKey = dayKeyInTz(tz);
  const fp = riskStatePath("consec", symbol);
  const st = readJsonFileSafe(fp, { dayKey: "", tz, losses: 0, lastSignalId: "" });
  if (st.dayKey !== dayKey) {
    const next = { dayKey, tz, losses: 0, lastSignalId: "" };
    writeJsonFileSafe(fp, next);
    return next;
  }
  return st;
}

function bumpConsecutiveLosses({ symbol, tz, signalId, outcome }) {
  const fp = riskStatePath("consec", symbol);
  const dayKey = dayKeyInTz(tz);
  const st = readJsonFileSafe(fp, { dayKey, tz, losses: 0, lastSignalId: "" });
  if (st.dayKey !== dayKey) {
    st.dayKey = dayKey;
    st.tz = tz;
    st.losses = 0;
    st.lastSignalId = "";
  }
  if (signalId && st.lastSignalId === signalId) return st;

  const out = String(outcome || "").toLowerCase();
  const isTp = out.includes("tp");
  const isSl = out.includes("sl");
  if (isSl) st.losses = Math.max(0, Number(st.losses) || 0) + 1;
  else if (isTp) st.losses = 0;
  st.lastSignalId = String(signalId || "");
  writeJsonFileSafe(fp, st);
  return st;
}

// Optional persistence (Turso/libSQL). Enable by setting TURSO_DATABASE_URL and TURSO_AUTH_TOKEN in env.
let libsqlClient = null;
async function getDb() {
  if (libsqlClient) return libsqlClient;

  let url = process.env.TURSO_DATABASE_URL || process.env.DATABASE_URL;
  const authToken = process.env.TURSO_AUTH_TOKEN || process.env.DATABASE_AUTH_TOKEN;
  if (!url || !authToken) return null;

  // Render UI sometimes adds whitespace/newlines; also users may paste https://... instead of libsql://...
  url = String(url).trim();
  if (url.startsWith("https://")) url = "libsql://" + url.slice("https://".length);
  if (url.startsWith("http://")) url = "libsql://" + url.slice("http://".length);

  const { createClient } = require("@libsql/client");
  libsqlClient = createClient({ url, authToken });

  // Basic schema: store closed candles for history across restarts.
  await libsqlClient.execute(
    "CREATE TABLE IF NOT EXISTS candles (" +
      "symbol TEXT NOT NULL," +
      "interval TEXT NOT NULL," +
      "start_ms INTEGER NOT NULL," +
      "end_ms INTEGER NOT NULL," +
      "start_iso TEXT NOT NULL," +
      "end_iso TEXT NOT NULL," +
      "open REAL NOT NULL," +
      "high REAL NOT NULL," +
      "low REAL NOT NULL," +
      "close REAL NOT NULL," +
      "last_ts INTEGER," +
      "gap INTEGER DEFAULT 0," +
      "seeded INTEGER DEFAULT 0," +
      "created_at INTEGER NOT NULL," +
      "PRIMARY KEY (symbol, interval, start_ms)" +
    ")"
  );

  // Signals schema: minimal market-entry signals + executions (for MT5 EA integration)
  await libsqlClient.execute(
    "CREATE TABLE IF NOT EXISTS signals (" +
      "id TEXT PRIMARY KEY," +
      "symbol TEXT NOT NULL," +
      "direction TEXT NOT NULL," +
      "sl REAL NOT NULL," +
      "tp_json TEXT NOT NULL," +
      "risk_pct REAL NOT NULL," +
      "comment TEXT," +
      "status TEXT NOT NULL," +
      "created_at_ms INTEGER NOT NULL," +
      "created_at_mt5 TEXT NOT NULL," +
      // Telegram bookkeeping for public group teaser -> edit on close
      "tg_open_chat_id TEXT," +
      "tg_open_message_id INTEGER," +
      // Simple close metadata (optional)
      "closed_at_ms INTEGER," +
      "close_outcome TEXT," +
      "close_result TEXT," +
      // Close-sync: when the master account reports /signal/closed for this id,
      // we stamp this column. Customer EAs poll /ea/close-pending and use it
      // to know they should close their own copies of the trade.
      "master_closed_at_ms INTEGER" +
    ")"
  );

  // Best-effort migrations for older DBs (ignore 'duplicate column name')
  const alterCols = [
    "ALTER TABLE signals ADD COLUMN tg_open_chat_id TEXT",
    "ALTER TABLE signals ADD COLUMN tg_open_message_id INTEGER",
    "ALTER TABLE signals ADD COLUMN closed_at_ms INTEGER",
    "ALTER TABLE signals ADD COLUMN close_outcome TEXT",
    "ALTER TABLE signals ADD COLUMN close_result TEXT",
    "ALTER TABLE signals ADD COLUMN master_closed_at_ms INTEGER",
    // Equity-proportional copy: master EA pushes its actual lot + account
    // equity at broadcast time. Customer EAs read these and scale their own
    // lot to (master_lot × customer_equity / master_equity). Falls back to
    // the legacy risk_pct logic if either field is missing.
    "ALTER TABLE signals ADD COLUMN master_lot REAL",
    "ALTER TABLE signals ADD COLUMN master_equity REAL",
    // Per-account close ledger for close-sync (one row per customer who
    // confirmed they closed their copy of a signal).
    "CREATE TABLE IF NOT EXISTS signal_close2 (" +
      " signal_id TEXT NOT NULL," +
      " account_login TEXT NOT NULL," +
      " server TEXT NOT NULL," +
      " closed_at_ms INTEGER NOT NULL," +
      " PRIMARY KEY(signal_id, account_login, server)" +
      ")",
    // v4 install tracker — every hit on /ea/close-pending upserts this row.
    // Only v4 EAs poll that endpoint, so a fresh last_poll_ms is proof the
    // account is running v4. Surfaced in /admin/positions/all.
    "CREATE TABLE IF NOT EXISTS v4_pollers (" +
      " account_login TEXT NOT NULL," +
      " server TEXT NOT NULL," +
      " last_poll_ms INTEGER NOT NULL," +
      " PRIMARY KEY(account_login, server)" +
      ")",
  ];
  for (const sql of alterCols) {
    try {
      await libsqlClient.execute(sql);
    } catch {
      // ignore
    }
  }

  await libsqlClient.execute(
    "CREATE TABLE IF NOT EXISTS signal_exec (" +
      "signal_id TEXT PRIMARY KEY," +
      "ticket TEXT," +
      "fill_price REAL," +
      "filled_at_ms INTEGER," +
      "filled_at_mt5 TEXT," +
      "raw_json TEXT," +
      "FOREIGN KEY(signal_id) REFERENCES signals(id)" +
    ")"
  );

  // NEW: per-account executions (broadcast support)
  await libsqlClient.execute(
    "CREATE TABLE IF NOT EXISTS signal_exec2 (" +
      "signal_id TEXT NOT NULL," +
      "account_login TEXT NOT NULL," +
      "server TEXT NOT NULL," +
      "ticket TEXT," +
      "fill_price REAL," +
      "filled_at_ms INTEGER," +
      "filled_at_mt5 TEXT," +
      "ok_mod INTEGER DEFAULT 0," +
      "raw_json TEXT," +
      "PRIMARY KEY (signal_id, account_login, server)" +
    ")"
  );
  await libsqlClient.execute("CREATE INDEX IF NOT EXISTS idx_exec2_signal ON signal_exec2(signal_id)");
  await libsqlClient.execute("CREATE INDEX IF NOT EXISTS idx_exec2_account ON signal_exec2(account_login, server)");

  // SL/TP modifications applied to a live signal, one row per change.
  // Customer EAs poll /signal/mods to apply the latest values to their open
  // copy of the trade. Auto-pruned after 24h via a sparse cleanup in /signal/mods.
  await libsqlClient.execute(
    "CREATE TABLE IF NOT EXISTS signal_mods (" +
      "id INTEGER PRIMARY KEY AUTOINCREMENT," +
      "signal_id TEXT NOT NULL," +
      "ts_ms INTEGER NOT NULL," +
      "sl REAL," +
      "tp_json TEXT" +
      ")"
  );
  await libsqlClient.execute("CREATE INDEX IF NOT EXISTS idx_signal_mods_id_ts ON signal_mods(signal_id, ts_ms DESC)");
  await libsqlClient.execute("CREATE INDEX IF NOT EXISTS idx_signal_mods_ts ON signal_mods(ts_ms DESC)");

  // Best-effort migration from legacy table (safe to ignore failures)
  try {
    await libsqlClient.execute(
      "INSERT OR IGNORE INTO signal_exec2 (signal_id,account_login,server,ticket,fill_price,filled_at_ms,filled_at_mt5,ok_mod,raw_json) " +
        "SELECT signal_id,'legacy','legacy',ticket,fill_price,filled_at_ms,filled_at_mt5,1,raw_json FROM signal_exec"
    );
  } catch {
    // ignore
  }

  // De-dupe posting side-effects (Telegram OPEN/CLOSED) across multiple EA accounts.
  await libsqlClient.execute(
    "CREATE TABLE IF NOT EXISTS signal_posts (" +
      "signal_id TEXT NOT NULL," +
      "kind TEXT NOT NULL," +
      "created_at_ms INTEGER NOT NULL," +
      "PRIMARY KEY (signal_id, kind)" +
    ")"
  );

  // Licenses for the FlexBot installer wizard. One row per paying user.
  await libsqlClient.execute(
    "CREATE TABLE IF NOT EXISTS licenses (" +
      "id TEXT PRIMARY KEY," +
      "email TEXT," +
      "api_key TEXT NOT NULL UNIQUE," +
      "magic INTEGER NOT NULL UNIQUE," +
      "status TEXT NOT NULL DEFAULT 'active'," +  // active|revoked|expired
      "notes TEXT," +
      "created_at_ms INTEGER NOT NULL," +
      "expires_at_ms INTEGER," +
      "last_seen_ms INTEGER," +
      "last_seen_account_login TEXT," +
      "last_seen_server TEXT" +
    ")"
  );
  await libsqlClient.execute("CREATE INDEX IF NOT EXISTS idx_licenses_api_key ON licenses(api_key)");
  await libsqlClient.execute("CREATE INDEX IF NOT EXISTS idx_licenses_status ON licenses(status)");

  // Referral program columns (best-effort: tolerate already-existing).
  try { await libsqlClient.execute("ALTER TABLE licenses ADD COLUMN short_code TEXT"); } catch {}
  try { await libsqlClient.execute("ALTER TABLE licenses ADD COLUMN referred_by_short_code TEXT"); } catch {}
  try { await libsqlClient.execute("ALTER TABLE licenses ADD COLUMN referred_at_ms INTEGER"); } catch {}
  try { await libsqlClient.execute("ALTER TABLE licenses ADD COLUMN telegram_invite_link TEXT"); } catch {}
  try { await libsqlClient.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_licenses_short_code ON licenses(short_code)"); } catch {}
  try { await libsqlClient.execute("CREATE INDEX IF NOT EXISTS idx_licenses_ref ON licenses(referred_by_short_code)"); } catch {}

  // Telegram-group join attribution (free members tracked separately from paid).
  await libsqlClient.execute(
    "CREATE TABLE IF NOT EXISTS telegram_invites (" +
      "telegram_user_id INTEGER PRIMARY KEY," +
      "inviter_short_code TEXT NOT NULL," +
      "joined_at_ms INTEGER NOT NULL," +
      "verified_at_ms INTEGER," +
      "username TEXT" +
    ")"
  );
  await libsqlClient.execute("CREATE INDEX IF NOT EXISTS idx_tginv_inviter ON telegram_invites(inviter_short_code, verified_at_ms)");

  // Non-customer inviters: anyone in the Telegram community who isn't (yet)
  // a paying customer but is bringing in members. Gets their own short_code
  // so they can appear on the leaderboard and compete for the lifetime prize.
  await libsqlClient.execute(
    "CREATE TABLE IF NOT EXISTS inviters (" +
      "telegram_user_id INTEGER PRIMARY KEY," +
      "short_code TEXT UNIQUE NOT NULL," +
      "username TEXT," +
      "telegram_invite_link TEXT," +
      "created_at_ms INTEGER NOT NULL" +
    ")"
  );
  await libsqlClient.execute("CREATE INDEX IF NOT EXISTS idx_inviters_code ON inviters(short_code)");

  await libsqlClient.execute(
    "CREATE INDEX IF NOT EXISTS idx_signals_symbol_created ON signals(symbol, created_at_ms DESC)"
  );
  await libsqlClient.execute(
    "CREATE INDEX IF NOT EXISTS idx_signals_symbol_status ON signals(symbol, status)"
  );

  // EA notification de-dupe (so we only post once per cooldown window)
  await libsqlClient.execute(
    "CREATE TABLE IF NOT EXISTS ea_notifs (" +
      "symbol TEXT NOT NULL," +
      "kind TEXT NOT NULL," +
      "ref_ms INTEGER NOT NULL," +
      "created_at_ms INTEGER NOT NULL," +
      "PRIMARY KEY (symbol, kind, ref_ms)" +
    ")"
  );

  // Track last EA execution per symbol for cooldown-aware automations
  await libsqlClient.execute(
    "CREATE TABLE IF NOT EXISTS ea_state (" +
      "symbol TEXT NOT NULL PRIMARY KEY," +
      "last_executed_ms INTEGER NOT NULL," +
      "last_signal_id TEXT," +
      "last_ticket TEXT" +
    ")"
  );

  // EA live status (open position flag) per account/server/magic/symbol
  // Used by backend/bot to know if EA already has a trade open.
  await libsqlClient.execute(
    "CREATE TABLE IF NOT EXISTS ea_positions (" +
      "account_login TEXT NOT NULL," +
      "server TEXT NOT NULL," +
      "magic INTEGER NOT NULL," +
      "symbol TEXT NOT NULL," +
      "has_position INTEGER NOT NULL," +
      "tickets_json TEXT," +
      "equity REAL," +
      "balance REAL," +
      "updated_at_ms INTEGER NOT NULL," +
      "PRIMARY KEY (account_login, server, magic, symbol)" +
    ")"
  );

  // Add balance column if it doesn't exist (migration for existing DBs)
  try { await libsqlClient.execute("ALTER TABLE ea_positions ADD COLUMN balance REAL"); } catch { /* already exists */ }

  // Explicit EA cooldown state (written by EA, read by Flexbot cron/bot)
  await libsqlClient.execute(
    "CREATE TABLE IF NOT EXISTS ea_cooldown (" +
      "symbol TEXT NOT NULL PRIMARY KEY," +
      "active INTEGER NOT NULL," +
      "until_ms INTEGER NOT NULL," +
      "updated_at_ms INTEGER NOT NULL," +
      "reason TEXT" +
    ")"
  );

  // TP streak state (persistent across restarts / multiple instances)
  await libsqlClient.execute(
    "CREATE TABLE IF NOT EXISTS tp_streak (" +
      "symbol TEXT NOT NULL PRIMARY KEY," +
      "streak INTEGER NOT NULL," +
      "last_signal_id TEXT," +
      "updated_at_ms INTEGER NOT NULL" +
    ")"
  );

  // Mission Control: bot heartbeats (each bot reports its status)
  await libsqlClient.execute(
    "CREATE TABLE IF NOT EXISTS bot_heartbeats (" +
      "bot_id TEXT PRIMARY KEY," +
      "name TEXT," +
      "status TEXT," +
      "last_action TEXT," +
      "updated_at_ms INTEGER" +
    ")"
  );

  // Mission Control: commands from admin to bots
  await libsqlClient.execute(
    "CREATE TABLE IF NOT EXISTS bot_commands (" +
      "id INTEGER PRIMARY KEY AUTOINCREMENT," +
      "bot_id TEXT," +
      "command TEXT," +
      "created_at_ms INTEGER," +
      "executed_at_ms INTEGER" +
    ")"
  );

  return libsqlClient;
}

// Authorise an EA-side API key. Accepts either the legacy master EA_API_KEY env
// var (your own/master account) or any active, non-expired license key issued
// via /admin/license/create.
async function isAuthorizedEaApiKey(apiKey) {
  if (!apiKey) return false;
  const key = String(apiKey);
  const masterKey = process.env.EA_API_KEY ? String(process.env.EA_API_KEY).trim() : "";
  if (masterKey && key === masterKey) return true;
  try {
    const db = await getDb();
    if (!db) return false;
    const r = await db.execute({
      sql: "SELECT status,expires_at_ms FROM licenses WHERE api_key=? LIMIT 1",
      args: [key],
    });
    const lic = r.rows?.[0];
    if (!lic) return false;
    if (String(lic.status) !== "active") return false;
    if (lic.expires_at_ms != null && Number(lic.expires_at_ms) < Date.now()) return false;
    return true;
  } catch {
    return false;
  }
}

async function claimSignalPostOnce({ db, signalId, kind }) {
  if (!db || !signalId || !kind) return { ok: false, claimed: false };
  const created_at_ms = Date.now();
  try {
    const r = await db.execute({
      sql: "INSERT OR IGNORE INTO signal_posts (signal_id, kind, created_at_ms) VALUES (?,?,?)",
      args: [String(signalId), String(kind), created_at_ms],
    });
    const rowsAffected = r?.rowsAffected != null ? Number(r.rowsAffected) : NaN;
    if (Number.isFinite(rowsAffected)) return { ok: true, claimed: rowsAffected > 0 };
  } catch {
    // best effort (e.g. older DB without table) — fall through
  }

  // Fallback: best-effort select check (non-atomic, but avoids spam if insert path isn't available)
  try {
    const chk = await db.execute({
      sql: "SELECT 1 AS ok FROM signal_posts WHERE signal_id=? AND kind=? LIMIT 1",
      args: [String(signalId), String(kind)],
    });
    const exists = (chk?.rows || chk?.rowsAffected) ? (chk?.rows?.length || 0) > 0 : false;
    if (exists) return { ok: true, claimed: false };

    await db.execute({
      sql: "INSERT OR IGNORE INTO signal_posts (signal_id, kind, created_at_ms) VALUES (?,?,?)",
      args: [String(signalId), String(kind), created_at_ms],
    });
    return { ok: true, claimed: true };
  } catch {
    return { ok: false, claimed: false };
  }
}

async function isMainAccountLocked(symbol) {
  const db = await getDb();
  if (!db) return { ok: false, locked: false, reason: "db_required" };

  const account_login = String(process.env.MAIN_ACCOUNT_LOGIN || "").trim();
  const server = String(process.env.MAIN_ACCOUNT_SERVER || "").trim();
  const magicRaw = Number(process.env.MAIN_MAGIC || 0);
  const magic = Number.isFinite(magicRaw) ? Math.floor(magicRaw) : 0;

  const maxAgeRaw = Number(process.env.MAIN_EA_STATUS_MAX_AGE_MS || 0);
  const maxAgeMs = Number.isFinite(maxAgeRaw) && maxAgeRaw > 0 ? maxAgeRaw : 2 * 60 * 1000;

  if (!account_login || !server) {
    return { ok: false, locked: false, reason: "main_lock_not_configured" };
  }

  const rows = await db.execute({
    sql:
      "SELECT has_position,updated_at_ms FROM ea_positions WHERE account_login=? AND server=? AND magic=? AND symbol=? LIMIT 1",
    args: [account_login, server, magic, String(symbol).toUpperCase()],
  });
  const r = rows.rows?.[0] || null;
  if (!r) return { ok: true, locked: false, reason: "no_status" };

  const hasPos = Number(r.has_position) === 1;
  const updatedAt = r.updated_at_ms != null ? Number(r.updated_at_ms) : NaN;
  const fresh = Number.isFinite(updatedAt) ? Date.now() - updatedAt <= maxAgeMs : false;

  if (fresh && hasPos) return { ok: true, locked: true, reason: "open_position_lock" };
  return { ok: true, locked: false, reason: fresh ? "no_open_position" : "stale_status" };
}

function globalOpenTradeLockEnabled() {
  // Boss request: "Globaal" = only 1 open trade at a time (per symbol).
  // Default: enabled. Disable by setting GLOBAL_OPEN_TRADE_LOCK=0/false/off.
  const v = String(process.env.GLOBAL_OPEN_TRADE_LOCK || "1").toLowerCase();
  return !["0", "false", "no", "off"].includes(v);
}

function openTradeLockMode() {
  // Which source defines "already open"?
  // - "main" (default): ONLY the main account status (ea_positions) can lock.
  // - "any": any executed signal in DB locks.
  const m = String(process.env.OPEN_TRADE_LOCK_MODE || "main").toLowerCase();
  return m === "any" ? "any" : "main";
}

async function getAnyOpenSignalRow(db, symbol) {
  if (!db) return null;
  const sym = String(symbol || "").toUpperCase();
  const rows = await db.execute({
    sql:
      "SELECT id,symbol,status,tg_open_chat_id,tg_open_message_id,created_at_ms FROM signals " +
      "WHERE symbol=? AND status IN ('active') ORDER BY created_at_ms DESC LIMIT 1", 
    args: [sym],
  });
  return rows.rows?.[0] || null;
}

async function isOpenTradeLocked({ db, symbol }) {
  if (!globalOpenTradeLockEnabled()) return { ok: true, locked: false, reason: "disabled" };

  const mode = openTradeLockMode();
  if (mode === "main") {
    const r = await isMainAccountLocked(symbol);
    if (!r.ok) return { ok: false, locked: false, reason: r.reason || "main_status_error" };
    if (r.locked) return { ok: true, locked: true, reason: "main_open_position_lock" };
    return { ok: true, locked: false, reason: r.reason || "not_locked" };
  }

  // mode === "any"
  const open = await getAnyOpenSignalRow(db, symbol);
  if (open?.id) return { ok: true, locked: true, reason: "db_open_signal_lock", locked_by: String(open.id) };
  return { ok: true, locked: false, reason: "no_open" };
}

async function shouldSuppressOpenTeaserDueToGlobalLock({ db, symbol, chatId, currentSignalId }) {
  const lk = await isOpenTradeLocked({ db, symbol });
  if (!lk.locked) return { suppress: false, reason: lk.reason };

  // If DB already has a different open signal with a TG message in this chat, suppress.
  const open = await getAnyOpenSignalRow(db, symbol);
  const openId = open?.id != null ? String(open.id) : "";
  if (openId && currentSignalId && openId === String(currentSignalId)) return { suppress: false, reason: "same_signal" };

  const openChat = open?.tg_open_chat_id != null ? String(open.tg_open_chat_id) : null;
  const openMsg = open?.tg_open_message_id != null ? Number(open.tg_open_message_id) : null;
  if (openChat && openMsg && String(openChat) === String(chatId)) {
    return { suppress: true, reason: lk.reason, locked_by: openId || lk.locked_by || null, locked_msg_id: openMsg };
  }

  return { suppress: true, reason: lk.reason, locked_by: openId || lk.locked_by || null };
}

// Debug helper (optional)
// (moved) app.get("/ea/main/lock", async (req, res) => {
//  try {
//    const symbol = req.query.symbol ? String(req.query.symbol).toUpperCase() : "XAUUSD";
//    const r = await isMainAccountLocked(symbol);
//    return res.json({ ok: true, symbol, ...r });
//  } catch (e) {
//    return res.status(500).json({ ok: false, error: String(e?.message || e) });
//  }
//});

async function persistCandle(c) {
  try {
    const db = await getDb();
    if (!db) return;

    const startMs = Date.parse(c.start);
    const endMs = Date.parse(c.end);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return;

    await db.execute({
      sql:
        "INSERT OR REPLACE INTO candles (symbol,interval,start_ms,end_ms,start_iso,end_iso,open,high,low,close,last_ts,gap,seeded,created_at) " +
        "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      args: [
        String(c.symbol),
        String(c.interval),
        startMs,
        endMs,
        String(c.start),
        String(c.end),
        Number(c.open),
        Number(c.high),
        Number(c.low),
        Number(c.close),
        c.lastTs != null ? Number(c.lastTs) : null,
        c.gap ? 1 : 0,
        c.seeded ? 1 : 0,
        Date.now(),
      ],
    });
  } catch {
    // best-effort persistence
  }
}

const app = express();
// In-memory de-dupe lock for /signal/closed (prevents race condition with DB-only de-dupe)
const _closedPostLock = new Set();
// NOTE: Do NOT use global express.json() — MT5 EA sends JSON with null terminator
// which causes express.json() to return 400 before the route handler runs.
// Use express.text() globally and parse JSON in each handler, or add express.json()
// only on specific non-EA routes (like /api/fxcopy/bridge).
app.use(express.text({ type: "*/*" }));

// Debug: check main-account open-position lock state
app.get("/ea/main/lock", async (req, res) => {
  try {
    const symbol = req.query.symbol ? String(req.query.symbol).toUpperCase() : "XAUUSD";
    const r = await isMainAccountLocked(symbol);
    return res.json({ ok: true, symbol, ...r });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// Node 18+ heeft fetch standaard. Voor oudere Node versies: npm i node-fetch
const fetchFn =
  globalThis.fetch?.bind(globalThis) ||
  ((...args) => import("node-fetch").then(({ default: f }) => f(...args)));

// Telegram Bot API call via the built-in https module with IPv4 forced.
// Workaround for Render's flaky IPv6 outbound: undici's fetch tries both
// stacks and waits for IPv6 to time out, which hangs cold calls. The hot
// path (tgSendMessage) usually has a warm connection so this only bites
// rarely-used endpoints like createChatInviteLink.
function tgApiPost(method, payload, { timeoutMs = 12000 } = {}) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return Promise.reject(new Error("missing_TELEGRAM_BOT_TOKEN"));
  const https = require("https");
  const body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        method: "POST",
        hostname: "api.telegram.org",
        path: `/bot${token}/${method}`,
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
        family: 4,
        timeout: timeoutMs,
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode || 0, json: JSON.parse(data) });
          } catch {
            resolve({ status: res.statusCode || 0, json: null, raw: data });
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("ETIMEDOUT_https")));
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

let last = null;

// Laatste succesvolle chart per symbol+interval+format (fallback als QuickChart faalt)
const lastChartBuf = new Map(); // key -> { buf, tsMs, mime }

// ForexFactory calendar feed (JSON)
const FF_JSON_URL = "https://nfs.faireconomy.media/ff_calendar_thisweek.json";
let ffCache = { ts: 0, events: [] };
// Calendar changes slowly; cache more aggressively to avoid 429s.
const FF_CACHE_MS = 60 * 60 * 1000; // 1 hour
const NEWS_BLACKOUT_MIN_DEFAULT = 15;
// Default no-signal window around high-impact news (minutes before AND after)
// Set in Render env: NEWS_BLACKOUT_WINDOW_MIN=30
const NEWS_BLACKOUT_WINDOW_MIN_DEFAULT = 30;

// --- Timezone handling (MT5 server time) ---
// Many brokers run MT5 server time on EET/EEST (UTC+2 / UTC+3). Default to Europe/Athens.
const MT5_TZ = process.env.MT5_TZ || "Europe/Athens";

function formatMt5(tsMs) {
  try {
    const d = new Date(tsMs);
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: MT5_TZ,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).formatToParts(d);

    const get = (t) => parts.find((p) => p.type === t)?.value;
    // en-CA gives YYYY-MM-DD parts
    return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get(
      "minute"
    )}:${get("second")}`;
  } catch {
    return new Date(tsMs).toISOString();
  }
}

// Probeert de eerste "echte" JSON object string uit een tekst te halen.
function firstJsonObject(raw) {
  const s = String(raw || "");
  const a = s.indexOf("{");
  const b = s.lastIndexOf("}");
  if (a === -1 || b === -1 || b <= a) return null;
  return s.slice(a, b + 1);
}

// Time parsing (fallback)
function parseTimeToMs(input) {
  if (input == null) return NaN;

  if (typeof input === "number" && Number.isFinite(input)) {
    return input < 1e12 ? input * 1000 : input;
  }

  const s = String(input).trim();
  if (!s) return NaN;

  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n)) return NaN;
    return n < 1e12 ? n * 1000 : n;
  }

  // MetaTrader format: "YYYY.MM.DD HH:MM:SS"
  const m = s.match(/^(\d{4})\.(\d{2})\.(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/);
  if (m) {
    return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  }

  const p = Date.parse(s);
  return Number.isFinite(p) ? p : NaN;
}

// Candle aggregation (1m/5m/15m)
const INTERVALS = {
  "1m": 1 * 60 * 1000,
  "5m": 5 * 60 * 1000,
  "15m": 15 * 60 * 1000,
};

// symbol -> interval -> { current, history }
const candleStore = new Map();
const MAX_HISTORY_PER_SYMBOL = 4000;

function floorToBucketStart(tsMs, intervalMs) {
  return Math.floor(tsMs / intervalMs) * intervalMs;
}

function getOrCreateStore(symbol, interval) {
  const sym = String(symbol);
  if (!candleStore.has(sym)) candleStore.set(sym, new Map());
  const m = candleStore.get(sym);
  if (!m.has(interval)) m.set(interval, { current: null, history: [] });
  return m.get(interval);
}

function getStoreIfExists(symbol, interval) {
  const symMap = candleStore.get(String(symbol));
  return symMap ? symMap.get(interval) : null;
}

function pushHistoryCapped(store, candle) {
  store.history.push(candle);
  if (store.history.length > MAX_HISTORY_PER_SYMBOL) {
    store.history.splice(0, store.history.length - MAX_HISTORY_PER_SYMBOL);
  }
}

function pushHistoryCappedAsync(store, candle) {
  pushHistoryCapped(store, candle);
  // persist closed candles best-effort
  persistCandle(candle);
}

function updateCandle({ symbol, interval, price, tsMs }) {
  const intervalMs = INTERVALS[interval];
  if (!intervalMs) return;

  const store = getOrCreateStore(symbol, interval);

  const bucketStart = floorToBucketStart(tsMs, intervalMs);
  const bucketEnd = bucketStart + intervalMs;

  if (!store.current) {
    store.current = {
      symbol: String(symbol),
      interval,
      start: new Date(bucketStart).toISOString(),
      end: new Date(bucketEnd).toISOString(),
      open: price,
      high: price,
      low: price,
      close: price,
      lastTs: tsMs,
    };
    return;
  }

  const currentStartMs = Date.parse(store.current.start);
  if (tsMs < currentStartMs) return;

  if (currentStartMs === bucketStart) {
    store.current.high = Math.max(store.current.high, price);
    store.current.low = Math.min(store.current.low, price);
    store.current.close = price;
    store.current.lastTs = tsMs;
    return;
  }

  // sluit candle
  const finished = store.current;
  store.current = null;
  pushHistoryCappedAsync(store, finished);

  // gaps vullen (flat candles)
  const prevClose = finished.close;
  let nextStart = currentStartMs + intervalMs;
  while (nextStart < bucketStart) {
    pushHistoryCappedAsync(store, {
      symbol: String(symbol),
      interval,
      start: new Date(nextStart).toISOString(),
      end: new Date(nextStart + intervalMs).toISOString(),
      open: prevClose,
      high: prevClose,
      low: prevClose,
      close: prevClose,
      lastTs: nextStart,
      gap: true,
    });
    nextStart += intervalMs;
  }

  // start nieuwe candle
  store.current = {
    symbol: String(symbol),
    interval,
    start: new Date(bucketStart).toISOString(),
    end: new Date(bucketEnd).toISOString(),
    open: price,
    high: price,
    low: price,
    close: price,
    lastTs: tsMs,
  };
}

// Helpers
function setNoCacheImageHeaders(res, mime, symbol, interval, ext) {
  res.setHeader("Content-Type", mime);
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.setHeader("Surrogate-Control", "no-store");
  res.setHeader(
    "Content-Disposition",
    `inline; filename="chart-${symbol}-${interval}-${Date.now()}.${ext}"`
  );
}

// ForexFactory JSON helpers
function normImpact(x) {
  const s = String(x ?? "").toLowerCase();
  if (s.includes("high")) return "high";
  if (s.includes("medium")) return "medium";
  if (s.includes("low")) return "low";
  return s || "unknown";
}

function getEventTsMs(e) {
  if (e && e.timestamp != null) {
    const n = Number(e.timestamp);
    if (Number.isFinite(n)) return n * 1000;
  }
  const date = e?.date ?? "";
  const time = e?.time ?? "";
  const p = Date.parse(`${date} ${time}`.trim());
  return Number.isFinite(p) ? p : null;
}

function normalizeFfEvent(e) {
  const title = e?.title ?? e?.name ?? "";
  const currency = (e?.currency ?? e?.country ?? "").toString().toUpperCase();
  const impact = normImpact(e?.impact);
  const date = e?.date ?? "";
  const time = e?.time ?? "";
  const ts = getEventTsMs(e);
  const actual = e?.actual ?? null;
  const forecast = e?.forecast ?? null;
  const previous = e?.previous ?? null;
  const url = e?.url ?? null;

  return {
    title: String(title),
    currency: String(currency),
    impact,
    date: String(date),
    time: String(time),
    ts,
    mt5_time: ts ? formatMt5(ts) : null,
    actual,
    forecast,
    previous,
    url,
  };
}

async function getFfEvents() {
  const now = Date.now();
  if (now - ffCache.ts < FF_CACHE_MS && ffCache.events.length) return ffCache.events;

  const r = await fetchFn(FF_JSON_URL, {
    method: "GET",
    headers: { "User-Agent": "flexbot/1.0", Accept: "application/json,*/*" },
  });

  if (!r.ok) throw new Error(`ff_fetch_failed_${r.status}`);

  const arr = await r.json();
  const list = Array.isArray(arr) ? arr : [];
  const events = list.map(normalizeFfEvent);

  ffCache = { ts: now, events };
  return events;
}

async function getRedNews(req) {
  const currency = req.query.currency ? String(req.query.currency).toUpperCase() : null;
  const limit = req.query.limit ? Number(req.query.limit) : 20;
  const minutes = req.query.minutes ? Number(req.query.minutes) : null;

  const all = await getFfEvents();

  let events = all.filter((e) => e.impact === "high");
  if (currency) events = events.filter((e) => e.currency === currency);

  if (Number.isFinite(minutes) && minutes > 0) {
    const now = Date.now();
    const until = now + minutes * 60 * 1000;
    events = events.filter((e) => e.ts == null || (e.ts >= now && e.ts <= until));
  }

  const hardCap = Math.min(Math.max(Number.isFinite(limit) ? limit : 20, 1), 200);
  events = events.slice(0, hardCap);

  return { currency, events };
}

function computeBlackout(events, nowMs, windowMin) {
  const w = (Number.isFinite(windowMin) && windowMin > 0 ? windowMin : NEWS_BLACKOUT_MIN_DEFAULT) * 60 * 1000;
  // consider only events with ts
  const withTs = events.filter((e) => Number.isFinite(e.ts));
  let blackout = false;
  let next = null;
  let blackout_end_ms = null;

  for (const e of withTs) {
    const start = e.ts - w;
    const end = e.ts + w;
    if (nowMs >= start && nowMs <= end) {
      blackout = true;
      if (!blackout_end_ms || end > blackout_end_ms) blackout_end_ms = end;
    }
    if (e.ts >= nowMs && (!next || e.ts < next.ts)) next = e;
  }

  return { blackout, next_event: next, blackout_end_ms };
}

function formatNewsText(events, currency) {
  if (!events.length) return "No red news found.";

  const cur = currency ? ` (${currency})` : "";
  const lines = [`🟥 ForexFactory RED news${cur} (top ${events.length})`];

  for (const e of events) {
    const when = e?.mt5_time || (e.ts ? formatMt5(e.ts) : `${e.date} ${e.time}`);
    lines.push(`• ${when} — ${e.currency} — ${e.title}`);
  }
  return lines.join("\n");
}

// Routes

// --- Signals API (market entries) ---

async function globalCooldownGate({ db, symbol }) {
  const cdMinRaw = Number(process.env.GLOBAL_COOLDOWN_MIN || 0);
  const cdMin = Number.isFinite(cdMinRaw) && cdMinRaw > 0 ? cdMinRaw : 0;
  if (cdMin <= 0) return { active: false, cooldown_min: 0, until_ms: 0, last_created_at_ms: 0 };

  const rows = await db.execute({
    sql: "SELECT created_at_ms FROM signals WHERE symbol=? ORDER BY created_at_ms DESC LIMIT 1",
    args: [symbol],
  });
  const lastMsRaw = rows.rows?.[0]?.created_at_ms;
  const lastCreatedAtMs = lastMsRaw != null ? Number(lastMsRaw) : 0;
  if (!Number.isFinite(lastCreatedAtMs) || lastCreatedAtMs <= 0) {
    return { active: false, cooldown_min: cdMin, until_ms: 0, last_created_at_ms: 0 };
  }

  const untilMs = lastCreatedAtMs + cdMin * 60 * 1000;
  const nowMs = Date.now();
  if (nowMs < untilMs) {
    return { active: true, cooldown_min: cdMin, until_ms: untilMs, last_created_at_ms: lastCreatedAtMs };
  }
  return { active: false, cooldown_min: cdMin, until_ms: untilMs, last_created_at_ms: lastCreatedAtMs };
}

// GET /signal/create?secret=...&symbol=XAUUSD&direction=BUY&sl=...&tp=...&risk_pct=0.5&comment=...
// NOTE: This is designed for bot/web_fetch usage (no POST needed). Keep secret in Render env: SIGNAL_SECRET.
app.get("/signal/create", async (req, res) => {
  try {
    const secret = req.query.secret != null ? String(req.query.secret) : "";
    const expected = process.env.SIGNAL_SECRET ? String(process.env.SIGNAL_SECRET) : "";
    if (!expected || secret !== expected) return res.status(401).json({ ok: false, error: "unauthorized" });

    // Market pause guard (NL time): block creating signals during 23:00–00:10 and weekends.
    const m = marketBlockedNow();
    if (m.blocked) return res.status(409).json({ ok: false, error: "market_blocked", reason: m.reason });

    // News blackout guard: block creating signals X minutes BEFORE and AFTER HIGH impact news.
    // Configure in Render env:
    // - NEWS_BLACKOUT_WINDOW_MIN=30
    // - NEWS_BLACKOUT_CURRENCIES=USD (comma-separated)
    try {
      const wRaw = Number(process.env.NEWS_BLACKOUT_WINDOW_MIN || NEWS_BLACKOUT_WINDOW_MIN_DEFAULT);
      const windowMin = Number.isFinite(wRaw) && wRaw > 0 ? wRaw : NEWS_BLACKOUT_WINDOW_MIN_DEFAULT;
      const curList = String(process.env.NEWS_BLACKOUT_CURRENCIES || "USD")
        .toUpperCase()
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const all = await getFfEvents();
      const ev = all
        .filter((e) => String(e.impact) === "high")
        .filter((e) => (curList.length ? curList.includes(String(e.currency || "").toUpperCase()) : true));
      const blk = computeBlackout(ev, Date.now(), windowMin);
      if (blk.blackout) {
        return res.status(409).json({
          ok: false,
          error: "news_blackout",
          window_min: windowMin,
          currencies: curList,
          next_event: blk.next_event || null,
        });
      }
    } catch {
      // best-effort: if feed fails, don't block signal creation
    }

    const symbol = req.query.symbol ? String(req.query.symbol).toUpperCase() : "";
    const direction = req.query.direction ? String(req.query.direction).toUpperCase() : "";
    const sl = Number(req.query.sl);

    // Risk cap: never create signals above this risk % (default 1.0)
    let risk_pct = req.query.risk_pct != null ? Number(req.query.risk_pct) : 0.5;
    const maxRiskEnv = Number(process.env.SIGNAL_MAX_RISK_PCT || 1.0);
    const maxRiskPct = Number.isFinite(maxRiskEnv) && maxRiskEnv > 0 ? maxRiskEnv : 1.0;
    if (!Number.isFinite(risk_pct) || risk_pct <= 0) risk_pct = 0.5;
    risk_pct = Math.min(risk_pct, maxRiskPct);

    const comment = req.query.comment != null ? String(req.query.comment) : null;

    const tp = String(req.query.tp || "")
      .split(",")
      .map((x) => Number(String(x).trim()))
      .filter((n) => Number.isFinite(n) && n > 0);

    if (!symbol || !["XAUUSD"].includes(symbol)) return res.status(400).json({ ok: false, error: "bad_symbol" });
    if (!["BUY", "SELL"].includes(direction)) return res.status(400).json({ ok: false, error: "bad_direction" });
    if (!Number.isFinite(sl) || sl <= 0) return res.status(400).json({ ok: false, error: "bad_sl" });
    if (!tp.length) return res.status(400).json({ ok: false, error: "bad_tp" });

    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_required" });

    // Global cooldown gate: block creating ANY new signal until GLOBAL_COOLDOWN_MIN has elapsed
    // since the last created signal (per symbol). This ensures cooldown is identical for ALL accounts.
    {
      const cd = await globalCooldownGate({ db, symbol });
      if (cd.active) {
        return res.status(409).json({
          ok: false,
          error: "cooldown_active",
          symbol,
          cooldown_min: cd.cooldown_min,
          last_created_at_ms: cd.last_created_at_ms,
          until_ms: cd.until_ms,
          until: cd.until_ms ? formatMt5(cd.until_ms) : null,
        });
      }
    }

    // Global open-trade lock (Boss: "Globaal"): block creating any new signal while MAIN account has an open position.
    // (or, if OPEN_TRADE_LOCK_MODE=any, while any executed signal exists)
    {
      const lk = await isOpenTradeLocked({ db, symbol });
      if (lk.locked) {
        return res.status(409).json({ ok: false, error: "open_trade_lock", symbol, reason: lk.reason, locked_by: lk.locked_by || null });
      }
      // If main status is not configured / stale, we don't lock (fail-open).
    }

    const id = `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}-${Math.random()
      .toString(16)
      .slice(2)}`;

    const nowMs = Date.now();
    const created_at_mt5 = formatMt5(nowMs);

    await db.execute({
      sql: "INSERT OR REPLACE INTO signals (id,symbol,direction,sl,tp_json,risk_pct,comment,status,created_at_ms,created_at_mt5) VALUES (?,?,?,?,?,?,?,?,?,?)",
      args: [id, symbol, direction, sl, JSON.stringify(tp), Number.isFinite(risk_pct) ? risk_pct : 0.5, comment, "new", nowMs, created_at_mt5],
    });
    try { _invalidateNextSignalCache(symbol); } catch {}

    return res.json({ ok: true, id, symbol, direction, sl, tp, risk_pct, created_at: created_at_mt5 });
  } catch {
    return res.status(500).json({ ok: false, error: "error" });
  }
});

// GET /signal/auto/create?token=...&symbol=XAUUSD&direction=BUY&sl=...&tp=...&risk_pct=0.5&comment=...
// For OpenClaw cron automations: token is stored in Render env AUTO_SIGNAL_TOKEN.
// Optional gate: block creating new signals when EA already has an open position.
// Enable by setting EA_GATE_ENABLED=1.
// Gate lookup keys can be provided via query params or env defaults:
// - account_login (or env EA_GATE_ACCOUNT_LOGIN)
// - server        (or env EA_GATE_SERVER)
// - magic         (or env EA_GATE_MAGIC, default 0)
// Staleness: env EA_STATUS_MAX_AGE_MS (default 5 minutes). If status is older, gate won't block.
app.get("/signal/auto/create", async (req, res) => {
  try {
    const token = req.query.token != null ? String(req.query.token).trim() : "";
    const expected = process.env.AUTO_SIGNAL_TOKEN ? String(process.env.AUTO_SIGNAL_TOKEN).trim() : "";
    if (!expected || token !== expected) return res.status(401).json({ ok: false, error: "unauthorized" });

    // Market pause guard (NL time): block creating signals during 23:00–00:10 and weekends.
    const m = marketBlockedNow();
    if (m.blocked) return res.status(409).json({ ok: false, error: "market_blocked", reason: m.reason });

    // News blackout guard: block creating signals X minutes BEFORE and AFTER HIGH impact news.
    // Configure in Render env:
    // - NEWS_BLACKOUT_WINDOW_MIN=30
    // - NEWS_BLACKOUT_CURRENCIES=USD (comma-separated)
    try {
      const wRaw = Number(process.env.NEWS_BLACKOUT_WINDOW_MIN || NEWS_BLACKOUT_WINDOW_MIN_DEFAULT);
      const windowMin = Number.isFinite(wRaw) && wRaw > 0 ? wRaw : NEWS_BLACKOUT_WINDOW_MIN_DEFAULT;
      const curList = String(process.env.NEWS_BLACKOUT_CURRENCIES || "USD")
        .toUpperCase()
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const all = await getFfEvents();
      const ev = all
        .filter((e) => String(e.impact) === "high")
        .filter((e) => (curList.length ? curList.includes(String(e.currency || "").toUpperCase()) : true));
      const blk = computeBlackout(ev, Date.now(), windowMin);
      if (blk.blackout) {
        return res.status(409).json({
          ok: false,
          error: "news_blackout",
          window_min: windowMin,
          currencies: curList,
          next_event: blk.next_event || null,
        });
      }
    } catch {
      // best-effort: if feed fails, don't block signal creation
    }

    const symbol = req.query.symbol ? String(req.query.symbol).toUpperCase() : "";
    const direction = req.query.direction ? String(req.query.direction).toUpperCase() : "";
    const sl = Number(req.query.sl);

    // Risk cap: never create signals above this risk % (default 1.0)
    let risk_pct = req.query.risk_pct != null ? Number(req.query.risk_pct) : 0.5;
    const maxRiskEnv = Number(process.env.SIGNAL_MAX_RISK_PCT || 1.0);
    const maxRiskPct = Number.isFinite(maxRiskEnv) && maxRiskEnv > 0 ? maxRiskEnv : 1.0;
    if (!Number.isFinite(risk_pct) || risk_pct <= 0) risk_pct = 0.5;
    risk_pct = Math.min(risk_pct, maxRiskPct);

    const comment = req.query.comment != null ? String(req.query.comment) : null;

    const tp = String(req.query.tp || "")
      .split(",")
      .map((x) => Number(String(x).trim()))
      .filter((n) => Number.isFinite(n) && n > 0);

    if (!symbol || !["XAUUSD"].includes(symbol)) return res.status(400).json({ ok: false, error: "bad_symbol" });
    if (!["BUY", "SELL"].includes(direction)) return res.status(400).json({ ok: false, error: "bad_direction" });
    if (!Number.isFinite(sl) || sl <= 0) return res.status(400).json({ ok: false, error: "bad_sl" });
    if (!tp.length) return res.status(400).json({ ok: false, error: "bad_tp" });

    // Validate SL vs current market if we have a fresh local price snapshot.
    let curMid = NaN;
    try {
      if (last && String(last.symbol || "").toUpperCase() === symbol) {
        const age = last.ts != null ? Date.now() - Number(last.ts) : Infinity;
        if (Number.isFinite(age) && age <= 10 * 60 * 1000) {
          const bid = Number(last.bid);
          const ask = Number(last.ask);
          if (Number.isFinite(bid) && Number.isFinite(ask)) curMid = (bid + ask) / 2;
        }
      }
    } catch {
      curMid = NaN;
    }
    if (Number.isFinite(curMid)) {
      const invalidByPrice =
        (direction === "SELL" && curMid >= sl) ||
        (direction === "BUY" && curMid <= sl);
      if (invalidByPrice) {
        return res.status(400).json({ ok: false, error: "invalid_sl_vs_price", direction, sl, cur: Number(curMid.toFixed(3)) });
      }
    }

    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_required" });

    // Global cooldown gate: block creating ANY new signal until GLOBAL_COOLDOWN_MIN has elapsed
    // since the last created signal (per symbol). This ensures cooldown is identical for ALL accounts.
    {
      const cd = await globalCooldownGate({ db, symbol });
      if (cd.active) {
        return res.status(409).json({
          ok: false,
          error: "cooldown_active",
          symbol,
          cooldown_min: cd.cooldown_min,
          last_created_at_ms: cd.last_created_at_ms,
          until_ms: cd.until_ms,
          until: cd.until_ms ? formatMt5(cd.until_ms) : null,
        });
      }
    }

    // Global open-trade lock (Boss: "Globaal"): block creating any new signal while MAIN account has an open position.
    // (or, if OPEN_TRADE_LOCK_MODE=any, while any executed signal exists)
    {
      const lk = await isOpenTradeLocked({ db, symbol });
      if (lk.locked) {
        return res.status(409).json({ ok: false, error: "open_trade_lock", symbol, reason: lk.reason, locked_by: lk.locked_by || null });
      }
      // If main status is not configured / stale, we don't lock (fail-open).
    }

    // --- EA position gate ---
    const gateEnabled = ["1", "true", "yes", "on"].includes(String(process.env.EA_GATE_ENABLED || "").toLowerCase());
    if (gateEnabled) {
      const account_login = (req.query.account_login != null ? String(req.query.account_login) : String(process.env.EA_GATE_ACCOUNT_LOGIN || "")).trim();
      const server = (req.query.server != null ? String(req.query.server) : String(process.env.EA_GATE_SERVER || "")).trim();
      const magicRaw = req.query.magic != null ? Number(req.query.magic) : Number(process.env.EA_GATE_MAGIC || 0);
      const magic = Number.isFinite(magicRaw) ? Math.floor(magicRaw) : 0;

      const maxAgeRaw = Number(process.env.EA_STATUS_MAX_AGE_MS || 0);
      const maxAgeMs = Number.isFinite(maxAgeRaw) && maxAgeRaw > 0 ? maxAgeRaw : 5 * 60 * 1000;

      if (account_login && server) {
        const rows = await db.execute({
          sql:
            "SELECT has_position,updated_at_ms FROM ea_positions WHERE account_login=? AND server=? AND magic=? AND symbol=? LIMIT 1",
          args: [account_login, server, magic, symbol],
        });
        const r = rows.rows?.[0] || null;
        if (r) {
          const hasPos = Number(r.has_position) === 1;
          const updatedAt = r.updated_at_ms != null ? Number(r.updated_at_ms) : NaN;
          const fresh = Number.isFinite(updatedAt) ? Date.now() - updatedAt <= maxAgeMs : false;

          if (fresh && hasPos) {
            return res.status(409).json({
              ok: false,
              error: "ea_has_open_position",
              symbol,
              account_login,
              server,
              magic,
              updated_at_ms: updatedAt,
              updated_at: Number.isFinite(updatedAt) ? formatMt5(updatedAt) : null,
            });
          }
        }
      }
      // If no account/server configured, we don't block (safe default)
    }

    // --- Cooldown gate (optional) ---
    // Prevent creating new signals if the EA is still in cooldown.
    // Enable by setting EA_COOLDOWN_GATE_ENABLED=1.
    // Priority:
    //  1) Explicit EA cooldown state written to /ea/cooldown (table ea_cooldown)
    //  2) Fallback: last_executed_ms in ea_state + fixed EA_COOLDOWN_MIN duration
    const cdGateEnabled = ["1", "true", "yes", "on"].includes(String(process.env.EA_COOLDOWN_GATE_ENABLED || "").toLowerCase());
    if (cdGateEnabled) {
      // 1) explicit cooldown
      try {
        const rows = await db.execute({
          sql: "SELECT active,until_ms,updated_at_ms,reason FROM ea_cooldown WHERE symbol=? LIMIT 1",
          args: [symbol],
        });
        const r = rows.rows?.[0] || null;
        if (r) {
          const active = Number(r.active) === 1;
          const untilMs = r.until_ms != null ? Number(r.until_ms) : 0;
          if (active && Number.isFinite(untilMs) && untilMs > Date.now()) {
            const remainingMs = untilMs - Date.now();
            return res.status(409).json({
              ok: false,
              error: "ea_cooldown_active",
              symbol,
              remaining_ms: remainingMs,
              remaining_min: Math.max(0, Math.ceil(remainingMs / 60000)),
              until_ms: untilMs,
              until: formatMt5(untilMs),
              updated_at_ms: r.updated_at_ms != null ? Number(r.updated_at_ms) : null,
              reason: r.reason != null ? String(r.reason) : null,
              source: "ea_cooldown",
            });
          }
        }
      } catch {
        // ignore, fall back
      }

      // 2) fallback cooldown duration based on last execution
      const cdMinRaw = Number(process.env.EA_COOLDOWN_MIN || 0);
      const cdMin = Number.isFinite(cdMinRaw) && cdMinRaw > 0 ? cdMinRaw : 30;
      const cooldownMs = cdMin * 60 * 1000;

      const st = await db.execute({
        sql: "SELECT last_executed_ms FROM ea_state WHERE symbol=? LIMIT 1",
        args: [symbol],
      });

      const refMs = st.rows?.[0]?.last_executed_ms != null ? Number(st.rows[0].last_executed_ms) : NaN;
      if (Number.isFinite(refMs)) {
        const remainingMs = cooldownMs - (Date.now() - refMs);
        if (remainingMs > 0) {
          return res.status(409).json({
            ok: false,
            error: "ea_cooldown_active",
            symbol,
            cooldown_min: cdMin,
            remaining_ms: remainingMs,
            remaining_min: Math.max(0, Math.ceil(remainingMs / 60000)),
            last_executed_ms: refMs,
            last_executed: formatMt5(refMs),
            source: "ea_state",
          });
        }
      }
    }

    const id = `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}-${Math.random()
      .toString(16)
      .slice(2)}`;

    const nowMs = Date.now();
    const created_at_mt5 = formatMt5(nowMs);

    await db.execute({
      sql: "INSERT OR REPLACE INTO signals (id,symbol,direction,sl,tp_json,risk_pct,comment,status,created_at_ms,created_at_mt5) VALUES (?,?,?,?,?,?,?,?,?,?)",
      args: [id, symbol, direction, sl, JSON.stringify(tp), Number.isFinite(risk_pct) ? risk_pct : 0.5, comment, "new", nowMs, created_at_mt5],
    });
    try { _invalidateNextSignalCache(symbol); } catch {}

    return res.json({ ok: true, id, symbol, direction, sl, tp, risk_pct, created_at: created_at_mt5 });
  } catch {
    return res.status(500).json({ ok: false, error: "error" });
  }
});

// POST /signal/manual/open
// Auth: X-API-Key = EA_API_KEY
// Body (JSON): { symbol:"XAUUSD", direction:"BUY"|"SELL", sl:number, tp:[..] or "tp":"a,b,c", risk_pct?:number, comment?:string, ticket?:string|number, fill_price?:number, time?:ms|string }
// Purpose: when a manual trade is opened in MT5 while the EA is running, register it as a signal and post the OPEN teaser.
app.post("/signal/manual/open", async (req, res) => {
  try {
    const apiKey = req.header("x-api-key");
    if (!(await isAuthorizedEaApiKey(apiKey))) {
      return res.status(401).json({ ok: false, error: "unauthorized" });
    }

    // Market pause guard — skip for manual trades (crypto trades 24/7)
    // const m = marketBlockedNow();
    // if (m.blocked) return res.status(409).json({ ok: false, error: "market_blocked", reason: m.reason });

    let body = req.body;
    if (typeof body === "string") body = JSON.parse(firstJsonObject(body) || body);

    const symbol = body?.symbol ? String(body.symbol).toUpperCase() : "";
    const direction = body?.direction ? String(body.direction).toUpperCase() : "";
    const sl = Number(body?.sl);
    let risk_pct = body?.risk_pct != null ? Number(body.risk_pct) : 0.5;
    if (!Number.isFinite(risk_pct) || risk_pct <= 0) risk_pct = 0.5;

    const comment = body?.comment != null ? String(body.comment) : "manual";

    let tp = body?.tp;
    if (typeof tp === "string") {
      tp = tp
        .split(",")
        .map((x) => Number(String(x).trim()))
        .filter((n) => Number.isFinite(n) && n > 0);
    }
    if (!Array.isArray(tp)) tp = [];

    const ticket = body?.ticket != null ? String(body.ticket) : null;
    const fill_price = body?.fill_price != null ? Number(body.fill_price) : null;
    // Equity-proportional copy fields (optional). Customer EAs use these to
    // scale their lot to (master_lot × customer_equity / master_equity).
    const master_lot = body?.master_lot != null && Number.isFinite(Number(body.master_lot))
      ? Number(body.master_lot) : null;
    const master_equity = body?.master_equity != null && Number.isFinite(Number(body.master_equity))
      ? Number(body.master_equity) : null;

    const tsMs = body?.time != null ? parseTimeToMs(body.time) : Date.now();
    const executed_at_ms = Number.isFinite(tsMs) ? tsMs : Date.now();
    const executed_at_mt5 = formatMt5(executed_at_ms);

    const allowedManualSymbols = ["XAUUSD", "BTCUSD", "BTCUSDT", "ETHUSD", "ETHUSDT"];
    if (!symbol || !allowedManualSymbols.includes(symbol)) return res.status(400).json({ ok: false, error: "bad_symbol" });
    if (!["BUY", "SELL"].includes(direction)) return res.status(400).json({ ok: false, error: "bad_direction" });
    if (!Number.isFinite(sl) || sl <= 0) return res.status(400).json({ ok: false, error: "bad_sl" });
    if (!tp.length) return res.status(400).json({ ok: false, error: "bad_tp" });

    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_required" });

    const id =
      body?.id && String(body.id).length > 8
        ? String(body.id)
        : `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}-${Math.random().toString(16).slice(2)}`;
    const nowMs = Date.now();
    const created_at_mt5 = formatMt5(nowMs);

    // Insert as active (trade is already open)
    await db.execute({
      sql: "INSERT OR REPLACE INTO signals (id,symbol,direction,sl,tp_json,risk_pct,comment,status,created_at_ms,created_at_mt5,master_lot,master_equity) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
      args: [id, symbol, direction, sl, JSON.stringify(tp), risk_pct, comment, "active", nowMs, created_at_mt5, master_lot, master_equity],
    });
    try { _invalidateNextSignalCache(symbol); } catch {}

    // Record execution against the originating account so /signal/next won't
    // serve the manual broadcast back to the same account (would cause a duplicate trade).
    const originAccount = body?.account_login != null ? String(body.account_login).trim() : "";
    const originServer = body?.server != null ? String(body.server).trim() : "";
    await db.execute({
      sql: "INSERT OR REPLACE INTO signal_exec2 (signal_id,account_login,server,ticket,fill_price,filled_at_ms,filled_at_mt5,ok_mod,raw_json) VALUES (?,?,?,?,?,?,?,?,?)",
      args: [
        id,
        originAccount || "legacy",
        originServer || "legacy",
        ticket,
        Number.isFinite(fill_price) ? fill_price : null,
        executed_at_ms,
        executed_at_mt5,
        1,
        JSON.stringify(body),
      ],
    });

    // Post Telegram OPEN teaser (same style as /signal/executed) — master only
    if (isMasterBroadcaster(body)) {
      try {
        const chatId = process.env.TELEGRAM_CHAT_ID || "-1003611276978";
        // Fetch current win streak for badge on chart
        let winStreak = 0;
        try {
          const stRow = await db.execute({ sql: "SELECT streak FROM tp_streak WHERE symbol=? LIMIT 1", args: [symbol] });
          winStreak = stRow.rows?.[0]?.streak != null ? Number(stRow.rows[0].streak) : 0;
        } catch { /* best-effort */ }

        // Render chart as binary PNG buffer (bypass Telegram URL caching)
        let chartBuf = null;

        // For crypto symbols: fetch candles from Binance and render chart directly
        const cryptoChartMap = { BTCUSD: "BTCUSDT", BTCUSDT: "BTCUSDT", ETHUSD: "ETHUSDT", ETHUSDT: "ETHUSDT" };
        const binSym = cryptoChartMap[symbol.toUpperCase()];
        if (binSym) {
          try {
            const binUrl = `https://api.binance.com/api/v3/klines?symbol=${binSym}&interval=1m&limit=180`;
            const binResp = await fetchFn(binUrl);
            if (binResp.ok) {
              const klines = JSON.parse(await binResp.text());
              if (klines.length >= 10) {
                // Build candle array for chart renderer
                const fakeReq = { query: { symbol, interval: "1m", limit: "180" } };
                const chartCandles = klines.map((k) => ({
                  open: Number(k[1]), high: Number(k[2]), low: Number(k[3]), close: Number(k[4]),
                  start: new Date(k[0]).toISOString(),
                }));
                chartBuf = renderCandleChartPng({ candles: chartCandles, symbol, streak: winStreak });
              }
            }
          } catch (e) { console.error("crypto_chart_direct_failed", e?.message); }
        }

        // For XAUUSD: use existing chart endpoint
        if (!chartBuf) {
          try {
            const chartUrl = `http://127.0.0.1:${process.env.PORT || 10000}/chart.png?symbol=${encodeURIComponent(symbol)}&interval=1m&hours=3&streak=${winStreak}&t=${Date.now()}`;
            const chartResp = await fetchFn(chartUrl);
            if (chartResp.ok) {
              const buf = Buffer.from(await chartResp.arrayBuffer());
              if (buf.length > 1000) chartBuf = buf;
            }
          } catch (e) { console.error("chart_render_fetch_failed", e?.message); }
        }

        // Last fallback: styled signal card
        if (!chartBuf) {
          try {
            const fillPrice = Number.isFinite(fill_price) ? fill_price : null;
            const slPrice = Number(body?.sl);
            const tpPrice = tp.length ? tp[0] : null;
            chartBuf = renderManualOpenCard({ symbol, direction, entry: fillPrice, sl: slPrice, tp: tpPrice });
          } catch (e) { console.error("manual_open_card_failed", e?.message); }
        }

        const caption = formatSignalCaption({ id, symbol, direction, riskPct: risk_pct, comment });
        const photo = chartBuf || `${BASE_URL}/chart.png?symbol=${encodeURIComponent(symbol)}&interval=1m&hours=3&streak=${winStreak}&t=${Date.now()}`;
        const tgPosted = await tgSendPhoto({ chatId, photo, caption });
        const mid = tgPosted?.result?.message_id;
        if (mid != null) {
          await db.execute({
            sql: "UPDATE signals SET tg_open_chat_id=?, tg_open_message_id=? WHERE id=?",
            args: [String(chatId), Number(mid), String(id)],
          });
        }
      } catch (e) {
        const msg = String(e?.message || e);
        console.error("tg_open_manual_send_failed", msg);
        // Fallback: at least send text, so the group still sees the OPEN.
        try {
          const chatId2 = process.env.TELEGRAM_CHAT_ID || "-1003611276978";
          const caption2 = formatSignalCaption({ id, symbol, direction, riskPct: risk_pct, comment });
          await tgSendMessage({ chatId: chatId2, text: caption2 });
        } catch {
          // best effort
        }
      }
    }

    return res.json({ ok: true, id, symbol, direction });
  } catch {
    return res.status(400).json({ ok: false, error: "bad_json" });
  }
});

// POST /signal
// Body (JSON): { symbol:"XAUUSD", direction:"BUY"|"SELL", sl:number, tp:[..] or "tp":"a,b,c", risk_pct?:number, comment?:string }
app.post("/signal", async (req, res) => { 
  try {
    // Market pause guard (NL time): block creating signals during 23:00–00:10 and weekends.
    const m = marketBlockedNow();
    if (m.blocked) return res.status(409).json({ ok: false, error: "market_blocked", reason: m.reason });

    // News blackout guard: block creating signals X minutes BEFORE and AFTER HIGH impact news.
    // Configure in Render env:
    // - NEWS_BLACKOUT_WINDOW_MIN=30
    // - NEWS_BLACKOUT_CURRENCIES=USD (comma-separated)
    try {
      const wRaw = Number(process.env.NEWS_BLACKOUT_WINDOW_MIN || NEWS_BLACKOUT_WINDOW_MIN_DEFAULT);
      const windowMin = Number.isFinite(wRaw) && wRaw > 0 ? wRaw : NEWS_BLACKOUT_WINDOW_MIN_DEFAULT;
      const curList = String(process.env.NEWS_BLACKOUT_CURRENCIES || "USD")
        .toUpperCase()
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const all = await getFfEvents();
      const ev = all
        .filter((e) => String(e.impact) === "high")
        .filter((e) => (curList.length ? curList.includes(String(e.currency || "").toUpperCase()) : true));
      const blk = computeBlackout(ev, Date.now(), windowMin);
      if (blk.blackout) {
        return res.status(409).json({
          ok: false,
          error: "news_blackout",
          window_min: windowMin,
          currencies: curList,
          next_event: blk.next_event || null,
        });
      }
    } catch {
      // best-effort: if feed fails, don't block signal creation
    }

    let body = req.body;
    if (typeof body === "string") body = JSON.parse(firstJsonObject(body) || body);

    const symbol = body?.symbol ? String(body.symbol).toUpperCase() : "";
    const direction = body?.direction ? String(body.direction).toUpperCase() : "";
    const sl = Number(body?.sl);
    const risk_pct = body?.risk_pct != null ? Number(body.risk_pct) : 0.5;
    const comment = body?.comment != null ? String(body.comment) : null;

    let tp = body?.tp;
    if (typeof tp === "string") {
      tp = tp
        .split(",")
        .map((x) => Number(String(x).trim()))
        .filter((n) => Number.isFinite(n));
    }

    if (!symbol || !["XAUUSD"].includes(symbol)) return res.status(400).json({ ok: false, error: "bad_symbol" });
    if (!["BUY", "SELL"].includes(direction)) return res.status(400).json({ ok: false, error: "bad_direction" });
    if (!Number.isFinite(sl) || sl <= 0) return res.status(400).json({ ok: false, error: "bad_sl" });
    if (!Array.isArray(tp) || tp.length < 1 || !tp.every((n) => Number.isFinite(n) && n > 0)) {
      return res.status(400).json({ ok: false, error: "bad_tp" });
    }

    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_required" });

    // Global cooldown gate: block creating ANY new signal until GLOBAL_COOLDOWN_MIN has elapsed
    // since the last created signal (per symbol). This ensures cooldown is identical for ALL accounts.
    {
      const cd = await globalCooldownGate({ db, symbol });
      if (cd.active) {
        return res.status(409).json({
          ok: false,
          error: "cooldown_active",
          symbol,
          cooldown_min: cd.cooldown_min,
          last_created_at_ms: cd.last_created_at_ms,
          until_ms: cd.until_ms,
          until: cd.until_ms ? formatMt5(cd.until_ms) : null,
        });
      }
    }

    // Global open-trade lock (Boss: "Globaal"): block creating any new signal while MAIN account has an open position.
    // (or, if OPEN_TRADE_LOCK_MODE=any, while any executed signal exists)
    {
      const lk = await isOpenTradeLocked({ db, symbol });
      if (lk.locked) {
        return res.status(409).json({ ok: false, error: "open_trade_lock", symbol, reason: lk.reason, locked_by: lk.locked_by || null });
      }
      // If main status is not configured / stale, we don't lock (fail-open).
    }

    // uuid-ish without dep
    const id =
      body?.id && String(body.id).length > 8
        ? String(body.id)
        : `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}-${Math.random()
            .toString(16)
            .slice(2)}`;

    const nowMs = Date.now();
    const created_at_mt5 = formatMt5(nowMs);

    await db.execute({
      sql: "INSERT OR REPLACE INTO signals (id,symbol,direction,sl,tp_json,risk_pct,comment,status,created_at_ms,created_at_mt5) VALUES (?,?,?,?,?,?,?,?,?,?)",
      args: [
        id,
        symbol,
        direction,
        sl,
        JSON.stringify(tp),
        Number.isFinite(risk_pct) ? risk_pct : 0.5,
        comment,
        "new",
        nowMs,
        created_at_mt5,
      ],
    });
    try { _invalidateNextSignalCache(symbol); } catch {}

    return res.json({ ok: true, id, symbol, direction, sl, tp, risk_pct, created_at: created_at_mt5 });
  } catch {
    return res.status(400).json({ ok: false, error: "bad_json" });
  }
});

// ─── Standalone candlestick chart renderer (for crypto / non-local symbols) ───
function renderCandleChartPng({ candles, symbol, streak = 0 }) {
  const W = 1280, H = 720;
  const CL = 68, CT = 110, CW = 1090, CH = 520, CB = CT + CH, CR = CL + CW;

  let minL = Infinity, maxH = -Infinity;
  for (const c of candles) { minL = Math.min(minL, c.low); maxH = Math.max(maxH, c.high); }
  const range = maxH - minL || 1;
  const pad = Math.max(range * 0.03, maxH * 0.0005);
  const yMin = minL - pad, yMax = maxH + pad, yRange = yMax - yMin;
  const priceToY = (p) => CT + CH * (1 - (p - yMin) / yRange);
  const candleW = Math.max(3, Math.floor(CW / candles.length * 0.7));
  const wickW = Math.max(1, Math.round(candleW * 0.18));
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const fmt = (n) => Number(n).toFixed(n >= 1000 ? 2 : n >= 1 ? 4 : 6).replace(/\.?0+$/, "");

  // Y-axis ticks
  const rough = yRange / 8, mag = Math.pow(10, Math.floor(Math.log10(rough)));
  const norm = rough / mag;
  let step = norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10;
  step *= mag;
  const yTicks = [];
  for (let v = Math.ceil(yMin / step) * step; v <= yMax; v += step) yTicks.push(Number(v.toFixed(6)));

  // X-axis labels
  const xSkip = Math.max(1, Math.ceil(candles.length / 12));
  const labels = candles.map((c) => {
    if (!c.start) return "";
    const d = new Date(c.start);
    return String(d.getUTCHours()).padStart(2, "0") + ":" + String(d.getUTCMinutes()).padStart(2, "0");
  });

  let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<defs>
<linearGradient id="bgGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#0e1520"/><stop offset="1" stop-color="#080b14"/></linearGradient>
<linearGradient id="accentBar" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f7c948"/><stop offset="0.5" stop-color="#e6b820"/><stop offset="1" stop-color="#c9960c"/></linearGradient>
<pattern id="dots" x="0" y="0" width="32" height="32" patternUnits="userSpaceOnUse"><circle cx="16" cy="16" r="1.5" fill="rgba(255,255,255,0.06)"/></pattern>
<filter id="glowGold" x="-30%" y="-50%" width="160%" height="200%"><feGaussianBlur stdDeviation="8" result="b"/><feColorMatrix in="b" type="matrix" values="2.5 1.5 0 0 0 1.5 1 0 0 0 0 0 0 0 0 0 0 0 0.65 0" result="g"/><feMerge><feMergeNode in="g"/><feMergeNode in="SourceGraphic"/></feMerge></filter>
<filter id="glowCyan" x="-60%" y="-60%" width="220%" height="220%"><feGaussianBlur in="SourceGraphic" stdDeviation="2.5" result="b"/><feFlood flood-color="#00e5ff" flood-opacity="0.4"/><feComposite in2="b" operator="in" result="g"/><feMerge><feMergeNode in="g"/><feMergeNode in="SourceGraphic"/></feMerge></filter>
<filter id="glowRed" x="-60%" y="-60%" width="220%" height="220%"><feGaussianBlur in="SourceGraphic" stdDeviation="2.5" result="b"/><feFlood flood-color="#ff4d4d" flood-opacity="0.4"/><feComposite in2="b" operator="in" result="g"/><feMerge><feMergeNode in="g"/><feMergeNode in="SourceGraphic"/></feMerge></filter>
<clipPath id="chartClip"><rect x="${CL}" y="${CT}" width="${CW}" height="${CH}"/></clipPath>
</defs>
<rect width="${W}" height="${H}" fill="url(#bgGrad)"/>
<rect width="${W}" height="${H}" fill="url(#dots)"/>
<rect x="0" y="0" width="6" height="${H}" fill="url(#accentBar)"/>
<text x="30" y="40" font-family="Inter,Segoe UI,Arial" font-size="18" font-weight="900" fill="#f7c948" letter-spacing="6" filter="url(#glowGold)">FLEXBOT</text>
<text x="30" y="75" font-family="Inter,Segoe UI,Arial" font-size="32" font-weight="900" fill="#ffffff" letter-spacing="1">LIVE TRADE</text>
<text x="250" y="75" font-family="Inter,Segoe UI,Arial" font-size="32" font-weight="900" fill="rgba(255,255,255,0.5)">${esc(symbol)}</text>
<line x1="30" y1="92" x2="${W - 30}" y2="92" stroke="#f7c948" stroke-width="1" stroke-opacity="0.2"/>`;

  // Grid
  for (const tick of yTicks) {
    const ty = priceToY(tick);
    if (ty >= CT && ty <= CB) svg += `<line x1="${CL}" y1="${ty.toFixed(1)}" x2="${CR}" y2="${ty.toFixed(1)}" stroke="rgba(255,255,255,0.04)" stroke-width="1"/>`;
  }

  // Candles
  svg += `<g clip-path="url(#chartClip)">`;
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const cx = CL + (i + 0.5) * (CW / candles.length);
    const yO = priceToY(c.open), yC = priceToY(c.close), yH = priceToY(c.high), yL = priceToY(c.low);
    const bull = c.close >= c.open;
    const bodyTop = Math.min(yO, yC), bodyH = Math.max(1, Math.abs(yO - yC));
    const color = bull ? "#00d4e8" : "#ff4d4d";
    const filt = candles.length <= 200 ? ` filter="url(#${bull ? "glowCyan" : "glowRed"})"` : "";
    svg += `<line x1="${cx.toFixed(1)}" y1="${yH.toFixed(1)}" x2="${cx.toFixed(1)}" y2="${yL.toFixed(1)}" stroke="${color}" stroke-width="${wickW}" opacity="0.8"${filt}/>`;
    svg += `<rect x="${(cx - candleW / 2).toFixed(1)}" y="${bodyTop.toFixed(1)}" width="${candleW}" height="${bodyH.toFixed(1)}" rx="1" fill="${color}" opacity="0.92"${filt}/>`;
  }
  svg += `</g>`;

  // Y-axis labels
  for (const tick of yTicks) {
    const ty = priceToY(tick);
    if (ty >= CT && ty <= CB) svg += `<text x="${CR + 10}" y="${(ty + 4).toFixed(1)}" font-family="Inter,Segoe UI,Arial" font-size="12" fill="rgba(255,255,255,0.4)">${fmt(tick)}</text>`;
  }

  // X-axis labels
  for (let i = 0; i < labels.length; i++) {
    if (i % xSkip !== 0) continue;
    const cx = CL + (i + 0.5) * (CW / candles.length);
    svg += `<text x="${cx.toFixed(1)}" y="${CB + 22}" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="11" fill="rgba(255,255,255,0.35)">${esc(labels[i])}</text>`;
  }

  // Footer
  svg += `<rect x="0" y="${H - 50}" width="${W}" height="50" fill="rgba(0,0,0,0.4)"/>`;
  svg += `<line x1="0" y1="${H - 50}" x2="${W}" y2="${H - 50}" stroke="#f7c948" stroke-width="1" stroke-opacity="0.18"/>`;
  svg += `<text x="30" y="${H - 18}" font-family="Inter,Segoe UI,Arial" font-size="16" font-weight="900" fill="#f7c948" letter-spacing="5" filter="url(#glowGold)">FLEXBOT</text>`;
  svg += `<text x="${W - 30}" y="${H - 18}" text-anchor="end" font-family="Inter,Segoe UI,Arial" font-size="13" fill="rgba(255,255,255,0.25)">1m · LIVE</text>`;
  svg += `</svg>`;

  return renderSvgToPngBuffer(svg);
}

// ─── Manual Open Signal Card (SVG → PNG) for non-chart symbols ───
function renderManualOpenCard({ symbol, direction, entry, sl, tp }) {
  const W = 800, H = 500;
  const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const isBuy = String(direction).toUpperCase() === "BUY";
  const accent = isBuy ? "#00d084" : "#ff4757";
  const dirLabel = isBuy ? "BUY" : "SELL";
  const sym = esc(String(symbol || "").toUpperCase());

  const fmtPrice = (p) => {
    if (!Number.isFinite(p)) return "-";
    if (p >= 1000) return p.toFixed(2);
    if (p >= 1) return p.toFixed(4);
    return p.toFixed(6);
  };

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<defs>
  <linearGradient id="bg" x1="0" y1="0" x2="0.5" y2="1"><stop offset="0" stop-color="#080b14"/><stop offset="1" stop-color="#04060c"/></linearGradient>
  <radialGradient id="glow" cx="50%" cy="30%" r="60%"><stop offset="0" stop-color="${accent}" stop-opacity="0.12"/><stop offset="1" stop-color="${accent}" stop-opacity="0"/></radialGradient>
</defs>
<rect width="${W}" height="${H}" fill="url(#bg)"/>
<rect width="${W}" height="${H}" fill="url(#glow)"/>
<rect x="0" y="0" width="5" height="${H}" fill="${accent}"/>

<!-- Header -->
<text x="40" y="60" font-family="Inter,Segoe UI,Arial" font-size="18" fill="rgba(255,255,255,0.4)" letter-spacing="4">LIVE SIGNAL</text>
<text x="${W-40}" y="60" text-anchor="end" font-family="Inter,Segoe UI,Arial" font-size="22" fill="${accent}" font-weight="900">${dirLabel}</text>

<!-- Symbol -->
<text x="40" y="130" font-family="Inter,Segoe UI,Arial" font-size="56" fill="#ffffff" font-weight="900">${sym}</text>

<!-- Divider -->
<line x1="40" y1="160" x2="${W-40}" y2="160" stroke="rgba(255,255,255,0.08)" stroke-width="1"/>

<!-- Entry -->
<text x="40" y="210" font-family="Inter,Segoe UI,Arial" font-size="16" fill="rgba(255,255,255,0.4)" letter-spacing="2">ENTRY</text>
<text x="40" y="250" font-family="Inter,Segoe UI,Arial" font-size="36" fill="#ffffff" font-weight="900" style="font-variant-numeric:tabular-nums">${fmtPrice(entry)}</text>

<!-- SL -->
<text x="40" y="310" font-family="Inter,Segoe UI,Arial" font-size="16" fill="rgba(255,255,255,0.4)" letter-spacing="2">STOP LOSS</text>
<text x="40" y="350" font-family="Inter,Segoe UI,Arial" font-size="32" fill="#ff4757" font-weight="900" style="font-variant-numeric:tabular-nums">${fmtPrice(sl)}</text>

<!-- TP -->
<text x="400" y="310" font-family="Inter,Segoe UI,Arial" font-size="16" fill="rgba(255,255,255,0.4)" letter-spacing="2">TAKE PROFIT</text>
<text x="400" y="350" font-family="Inter,Segoe UI,Arial" font-size="32" fill="#00d084" font-weight="900" style="font-variant-numeric:tabular-nums">${fmtPrice(tp)}</text>

<!-- Footer -->
<rect x="0" y="${H-50}" width="${W}" height="50" fill="rgba(0,0,0,0.4)"/>
<line x1="5" y1="${H-50}" x2="${W}" y2="${H-50}" stroke="rgba(240,160,48,0.18)" stroke-width="1"/>
<text x="${W/2}" y="${H-18}" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="18" fill="rgba(240,160,48,0.80)" letter-spacing="6" font-weight="900">FLEXBOT</text>
</svg>`;

  return renderSvgToPngBuffer(svg);
}

// GET /signal/next?symbol=XAUUSD&since_ms=<unix_ms>
// - since_ms is optional; when present, only returns signals created at/after since_ms.
// - This lets MT5 EAs avoid executing old pending signals when first attached.
function renderSvgToPngBuffer(svg) {
  // Lazy-require to keep server boot safe even if optional deps fail.
  const { Resvg } = require("@resvg/resvg-js");
  const r = new Resvg(svg, {
    fitTo: { mode: "width", value: 1080 },
    font: {
      // Let system fonts resolve; we avoid custom font files to keep deploy simple.
      loadSystemFonts: true,
    },
  });
  const pngData = r.render();
  return Buffer.from(pngData.asPng());
}

// POST /signal/closed
// Body (JSON): { secret?:string, signal_id:string, outcome:"TP"|"SL"|string, result?:string, closed_at_ms?:number }
// Purpose: public group recap AFTER trade is closed (includes full details)
app.post("/signal/closed", async (req, res) => {
  try {
    let body = req.body;
    if (typeof body === "string") body = JSON.parse(firstJsonObject(body) || body);

    // Accept either the legacy SIGNAL_SECRET (for the master EA's body.secret)
    // OR a valid license api_key (sent by customer EAs as their InpSignalSecret).
    // Without this, customer-side close notifications get 401 and the server
    // never learns the trade actually closed on the customer's account.
    const secret = (body?.secret != null ? String(body.secret) : (req.query.secret != null ? String(req.query.secret) : "")).trim();
    const expected = process.env.SIGNAL_SECRET ? String(process.env.SIGNAL_SECRET).trim() : "";
    let secretOk = expected && secret === expected;
    if (!secretOk && secret) {
      secretOk = await isAuthorizedEaApiKey(secret);
    }
    if (!secretOk) return res.status(401).json({ ok: false, error: "unauthorized" });

    const signal_id = body?.signal_id ? String(body.signal_id) : "";
    let outcome = body?.outcome != null ? String(body.outcome) : null;
    const result = body?.result != null ? String(body.result) : null;
    const closedDirection = body?.direction != null ? String(body.direction).toUpperCase() : null;
    // Ignore body.closed_at_ms — the EA constructs it from TimeCurrent() which is
    // broker server time (e.g. GMT+3 on FTMO), causing the DB to store close times
    // that are hours ahead of UTC. Always use Date.now() instead — the close-post
    // fires within seconds of the actual fill, so server time is more reliable.
    const closedAtMsRaw = Date.now();
    const closed_at_ms = Number.isFinite(closedAtMsRaw) ? closedAtMsRaw : Date.now();

    if (!signal_id) return res.status(400).json({ ok: false, error: "bad_signal_id" });

    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_required" });

    const sigRow = await db.execute({
      sql: "SELECT id,symbol,direction,sl,tp_json,risk_pct,comment,status,created_at_ms,tg_open_chat_id,tg_open_message_id FROM signals WHERE id=? LIMIT 1",
      args: [signal_id],
    });
    const dbSymbol = sigRow.rows?.[0]?.symbol != null ? String(sigRow.rows[0].symbol) : "XAUUSD";
    const sig = sigRow.rows?.[0] || null;
    if (!sig) return res.status(404).json({ ok: false, error: "signal_not_found" });

    // Guard: ignore close calls that arrive shortly after signal creation,
    // measured by SERVER TIME (Date.now() vs created_at_ms), not by the
    // EA-supplied body.closed_at_ms (which can be in broker time and 1+ hours
    // off). Master EA fires spurious DEAL_ENTRY_OUT events in hedging mode
    // (commission/swap accounting deals) within seconds of a manual open,
    // which would mark the signal closed before any customer can poll for it.
    // 30 seconds is conservative — legit TP/SL hits this fast are rare.
    const createdAtMs = sig.created_at_ms != null ? Number(sig.created_at_ms) : 0;
    const ageMsServer = createdAtMs ? Date.now() - createdAtMs : Infinity;
    if (createdAtMs && ageMsServer < 30000 && String(sig.status) === "active") {
      return res.json({ ok: true, ignored: "too_soon_after_open", age_ms_server: ageMsServer });
    }

    let tp = [];
    try { tp = JSON.parse(String(sig.tp_json || "[]")); } catch { tp = []; }

    // Always use master account execution for entry price (consistent reporting)
    const masterLogin = String(process.env.MASTER_LOGIN || process.env.MAIN_ACCOUNT_LOGIN || "511253083").trim();
    const masterServer = String(process.env.MASTER_SERVER || process.env.MAIN_ACCOUNT_SERVER || "FTMO-Server").trim();
    const exRow = await db.execute({
      sql: "SELECT fill_price, account_login FROM signal_exec2 WHERE signal_id=? AND ok_mod=1 AND account_login=? AND server=? LIMIT 1",
      args: [signal_id, masterLogin, masterServer],
    });
    // Fallback: if master hasn't executed yet, use any execution
    const entry = exRow.rows?.[0]?.fill_price != null
      ? Number(exRow.rows[0].fill_price)
      : await (async () => {
          const fb = await db.execute({ sql: "SELECT fill_price FROM signal_exec2 WHERE signal_id=? AND ok_mod=1 ORDER BY filled_at_ms ASC LIMIT 1", args: [signal_id] });
          return fb.rows?.[0]?.fill_price != null ? Number(fb.rows[0].fill_price) : null;
        })();

    // Relabel "SL hit" cases where the SL was actually moved past entry into a
    // profit-taking exit. Direction-aware: for BUY a SL above entry that gets
    // hit means break-even or locked profit, NOT a real stop-loss.
    try {
      const outcomeLower = String(outcome || "").toLowerCase();
      if (outcomeLower.includes("sl") && Number.isFinite(entry) && entry > 0) {
        const finalSl = sig.sl != null ? Number(sig.sl) : NaN;
        const dirUp = String(sig.direction || "").toUpperCase();
        const numResult = Number(String(result || "").replace(/[^0-9.+-]/g, ""));
        const isProfit = Number.isFinite(numResult) && numResult > 0;
        const slPastEntry =
          (dirUp === "BUY" && Number.isFinite(finalSl) && finalSl >= entry) ||
          (dirUp === "SELL" && Number.isFinite(finalSl) && finalSl <= entry);
        if (slPastEntry) {
          // Break-even (within $1 of entry) → "Break-even", further past → "Locked Profit"
          const slDist = Math.abs(finalSl - entry);
          if (isProfit && slDist > 1.0) outcome = "Locked Profit";
          else outcome = "Break-even";
        }
      }
    } catch { /* leave outcome as-is on failure */ }

    const chatId = process.env.TELEGRAM_CHAT_ID || "-1003611276978";

    // Only broadcast closed notification if this request comes from master account,
    // OR if no account info is provided (backwards compat — EA doesn't always send it).
    const reqLogin = String(body?.account_login ?? "").trim();
    const reqServer = String(body?.server ?? "").trim();
    const hasAccountInfo = !!(reqLogin && reqServer);
    if (hasAccountInfo && (reqLogin !== masterLogin || reqServer !== masterServer)) {
      // Non-master accounts (copy/follower) trade with different lot sizes, so their
      // DEAL_PROFIT is not the value the public Live Results page should display.
      // Mark the signal closed but never overwrite master's close_result/close_outcome.
      await db.execute({
        sql: "UPDATE signals SET status='closed', closed_at_ms=COALESCE(closed_at_ms,?), close_outcome=COALESCE(close_outcome,?), close_result=COALESCE(close_result,?) WHERE id=?",
        args: [closed_at_ms, outcome, result, signal_id],
      });
      // Close-sync ledger: record that this account has now closed its copy
      // so /ea/close-pending no longer asks it to close (idempotent INSERT).
      try {
        await db.execute({
          sql: "INSERT OR IGNORE INTO signal_close2 (signal_id, account_login, server, closed_at_ms) VALUES (?,?,?,?)",
          args: [signal_id, reqLogin, reqServer, closed_at_ms],
        });
      } catch { /* table missing on old DBs — boot-time alter creates it */ }
      return res.json({ ok: true, signal_id, posted: false, reason: "non_master_account" });
    }

    const canBroadcast = true;

    // Close-sync: stamp master_closed_at_ms so /ea/close-pending can tell
    // customer EAs to close their copies of this trade. Only the master path
    // reaches here (non-master returned above). COALESCE preserves the first
    // value if the master EA fires multiple times for the same close.
    try {
      await db.execute({
        sql: "UPDATE signals SET master_closed_at_ms=COALESCE(master_closed_at_ms,?) WHERE id=?",
        args: [closed_at_ms, signal_id],
      });
    } catch { /* column might be missing on very old DBs; alter-table at boot fixes that */ }

    // De-dupe CLOSED posting across multiple EA accounts (DB + in-memory).
    // Only one request should do Telegram side-effects (edit open + post closed card + streak).
    if (_closedPostLock.has(signal_id)) {
      await db.execute({
        sql: "UPDATE signals SET status='closed', closed_at_ms=?, close_outcome=?, close_result=? WHERE id=?",
        args: [closed_at_ms, outcome, result, signal_id],
      });
      return res.json({ ok: true, signal_id, posted: false, dedup: "memory_lock" });
    }
    _closedPostLock.add(signal_id);
    setTimeout(() => _closedPostLock.delete(signal_id), 60000); // cleanup na 60s

    const closeClaim = await claimSignalPostOnce({ db, signalId: signal_id, kind: "tg_closed" });
    if (!closeClaim.claimed) {
      // Still update DB metadata (idempotent) and return.
      await db.execute({
        sql: "UPDATE signals SET status='closed', closed_at_ms=?, close_outcome=?, close_result=? WHERE id=?",
        args: [closed_at_ms, outcome, result, signal_id],
      });
      return res.json({ ok: true, signal_id, posted: false, dedup: true });
    }

    // Update consecutive-loss counter (used by autoScalpRunHandler guard)
    try {
      const riskTz = String(process.env.RISK_TZ || "Europe/Prague");
      bumpConsecutiveLosses({ symbol: dbSymbol, tz: riskTz, signalId: signal_id, outcome });
    } catch {
      // ignore
    }

    // 1) Edit the original OPEN teaser (best effort)
    const openChatId = sig.tg_open_chat_id != null ? String(sig.tg_open_chat_id) : null;
    const openMsgId = sig.tg_open_message_id != null ? Number(sig.tg_open_message_id) : null;
    if (canBroadcast && openChatId && openMsgId) {
      const editedText =
        `✅ SIGNAL CLOSED (#${signal_id})\n` +
        `${String(sig.symbol).toUpperCase()} ${String(sig.direction).toUpperCase()}\n` +
        `Outcome: ${outcome || "-"} | Result: ${result || "-"}\n` +
        `\n` +
        `(Full details posted below)`;
      try {
        await tgEditMessageText({ chatId: openChatId, messageId: openMsgId, text: editedText });
      } catch {
        // ignore edit failures
      }
    }

    // If EA includes direction on close and it differs from stored direction, correct it.
    if (closedDirection && ["BUY", "SELL"].includes(closedDirection) && sig?.direction != null) {
      const storedDir2 = String(sig.direction).toUpperCase();
      if (storedDir2 && storedDir2 !== closedDirection) {
        try {
          await db.execute({
            sql: "UPDATE signals SET direction=? WHERE id=?",
            args: [closedDirection, signal_id],
          });
          sig.direction = closedDirection;
        } catch {
          // best effort
        }
      }
    }

    // 2) Post a NEW CLOSED recap as an IMAGE card (preferred)
    const closedPayload = {
      id: signal_id,
      symbol: String(sig.symbol),
      direction: String(sig.direction),
      entry: entry != null && Number.isFinite(entry) ? entry : "market",
      sl: sig.sl != null ? Number(sig.sl) : null,
      tp,
      outcome,
      result,
    };

    const closedText = formatSignalClosedText(closedPayload);

    // Try PNG card first, fallback to text.
    // Add a human-style recap line on SL hits (rotate variants).
    const slVariants = [
      "Stoploss hit. Part of the plan. Risk managed, on to the next one.",
      "SL hit. All according to plan, risk under control. Staying consistent.",
      "Stoploss taken. No emotion, just business. Next opportunity is coming.",
      "Stoploss hit. Risk controlled, process intact.",
      "SL taken. Capital protected, focus stays sharp.",
      "Stoploss. Part of the game. No stress.",
      "One against us. Structure remains solid.",
      "SL hit team. All according to plan — waiting for the next setup.",
      "Stoploss hit. Risk managed. We'll catch the next one together.",
      "Losses are part of the game. We keep building.",
      "Loss taken within the rules. Everything under control.",
      "SL hit. Daily risk safe.",
      "SL hit, rules followed. That's what counts.",
      "Capital first, profits follow.",
      "Stoploss is not a mistake, it's protection. On to the next one.",
      "SL hit. This is why we have risk management.",
      "We follow rules, not emotions.",
      "This is why we work with fixed risk.",
      "SL prevents major damage. No SL, no long-term success.",
      "Control over risk = control over emotion. Drawdown managed.",
    ];

    // Decide caption + mascot based on ACTUAL P/L, not on the SL/TP label.
    // A stop that was moved above entry and got hit is still a winning trade
    // — we shouldn't post the "loss managed" message in green-pnl cases.
    const out2 = String(outcome || "").toLowerCase();
    const labelIsSl = out2.includes("sl");
    const resultNum = Number(String(result || "").replace(/[^0-9.+-]/g, ""));
    const isProfit = Number.isFinite(resultNum) && resultNum > 0;
    const isLoss = Number.isFinite(resultNum) && resultNum < 0;
    // Only use the loss-recap line when SL was hit AND the P/L is actually negative.
    const slMsg = (() => {
      if (!labelIsSl || !isLoss) return null;
      const seed = `${signal_id}:${closed_at_ms}`;
      let h = 0;
      for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) | 0;
      const idx = Math.abs(h) % slVariants.length;
      return slVariants[idx];
    })();

    if (canBroadcast) {
      try {
        const svg = createClosedCardSvgV3(closedPayload);
        const pngBuf = renderSvgToPngBuffer(svg);
        // Caption should be short; avoid full internal IDs in public posts.
        const ref8 = String(signal_id || "").slice(-8);
        const outLabel = String(outcome || "CLOSED");
        const caption = slMsg ? `❌ ${slMsg}` : `✅ ${outLabel}${ref8 ? ` (Ref ${ref8})` : ""}`;
        await tgSendPhoto({ chatId, photo: pngBuf, caption });
      } catch (e) {
        const msg = String(e?.message || e);
        console.error("tg_closed_send_failed", msg, { signal_id, chatId });
        await tgSendMessage({ chatId, text: slMsg ? `❌ ${slMsg}\n\n${closedText}` : closedText });
      }

      // 3) TP streak message (persistent; safe across restarts / multiple instances)
      try {
        const sym2 = String(sig.symbol || "XAUUSD").toUpperCase();

        const out = String(outcome || "").toLowerCase();
        const rawNum = Number(String(result || "").replace(/[^0-9.+-]/g, ""));
        const hasNum = Number.isFinite(rawNum);

        // Treat TP as either explicit "tp" outcome OR positive numeric result (more robust)
        const isTp = out.includes("tp") || (hasNum && rawNum > 0);
        const isSl = out.includes("sl") || (hasNum && rawNum < 0);

        // Load current state from DB
        const stRow = await db.execute({
          sql: "SELECT streak,last_signal_id FROM tp_streak WHERE symbol=? LIMIT 1",
          args: [sym2],
        });
        const curStreak = stRow.rows?.[0]?.streak != null ? Number(stRow.rows[0].streak) : 0;
        const lastSignalId = stRow.rows?.[0]?.last_signal_id != null ? String(stRow.rows[0].last_signal_id) : "";

        // de-dupe per signal
        if (String(lastSignalId) !== String(signal_id)) {
          let next = Number.isFinite(curStreak) ? Math.max(0, curStreak) : 0;
          if (isTp) next = next + 1;
          else if (isSl) next = 0;

          await db.execute({
            sql: "INSERT OR REPLACE INTO tp_streak (symbol,streak,last_signal_id,updated_at_ms) VALUES (?,?,?,?)",
            args: [sym2, next, String(signal_id), Date.now()],
          });

          // TP / trade-closed one-liners (no link; rotate variants)
          const tpLines = [
            "🔥 Take Profit hit — next move?",
            "✅ TP secured — clean.",
            "🎯 TP reached — nicely done.",
            "💥 TP hit — well played.",
            "🚀 TP taken — on to the next one.",
          ];
          const pickTpLine = () => {
            const last = globalThis.__flexbotLastTpLine || "";
            const pool = tpLines.filter((x) => x !== last);
            const arr = pool.length ? pool : tpLines;
            const chosen = arr[Math.floor(Math.random() * arr.length)];
            globalThis.__flexbotLastTpLine = chosen;
            return chosen;
          };

          if (isTp && next >= 1) {
            const line = pickTpLine();

            if (next === 2) {
              await tgSendMessage({ chatId, text: `🔥🔥 Double Win!\n\n${line}` });
            } else if (next === 3) {
              await tgSendMessage({ chatId, text: `🔥🔥🔥 3 Wins in a Row!\n\n${line}` });
            } else if (next > 3) {
              await tgSendMessage({ chatId, text: `🔥🔥🔥 ${next} Wins in a Row!\n\n${line}` });
            } else {
              await tgSendMessage({ chatId, text: line });
            }
          }
        }
      } catch (streakErr) {
        console.error("streak_notification_failed", streakErr?.message || streakErr, {
          signal_id,
          outcome,
          result,
          symbol: sig?.symbol,
        });
      }
    }

    // Update DB
    await db.execute({
      sql: "UPDATE signals SET status='closed', closed_at_ms=?, close_outcome=?, close_result=? WHERE id=?",
      args: [closed_at_ms, outcome, result, signal_id],
    });

    // Mirror copier race fix: when a master broadcast closes (id format
    // "m-<master_login>-<master_ticket>"), also remove that ticket from
    // ea_positions.tickets_json for the master row. Without this, Mirror EAs
    // polling /copier/master-state see the stale ticket for up to one full
    // /ea/status throttle interval (~2.5 min) and re-open a duplicate
    // micro-position right after their local TP/SL fill.
    try {
      const m = /^m-(\d+)-(\d+)$/.exec(signal_id);
      if (m) {
        const closedMasterLogin = m[1];
        const closedTicket = m[2];
        const posRow = await db.execute({
          sql: "SELECT server, magic, tickets_json, equity, balance FROM ea_positions WHERE account_login=? AND symbol=? ORDER BY updated_at_ms DESC LIMIT 1",
          args: [closedMasterLogin, dbSymbol],
        });
        const pr = posRow.rows?.[0];
        if (pr) {
          let tickets = [];
          try { tickets = JSON.parse(String(pr.tickets_json || "[]")); } catch { tickets = []; }
          if (Array.isArray(tickets) && tickets.length > 0) {
            const before = tickets.length;
            tickets = tickets.filter((t) => {
              const tk = t && typeof t === "object" ? t.ticket : t;
              return String(tk) !== String(closedTicket);
            });
            if (tickets.length !== before) {
              await db.execute({
                sql: "UPDATE ea_positions SET tickets_json=?, has_position=?, updated_at_ms=? WHERE account_login=? AND server=? AND magic=? AND symbol=?",
                args: [
                  JSON.stringify(tickets),
                  tickets.length > 0 ? 1 : 0,
                  Date.now(),
                  closedMasterLogin,
                  String(pr.server || ""),
                  pr.magic != null ? Number(pr.magic) : 0,
                  dbSymbol,
                ],
              });
            }
          }
        }
      }
    } catch (eaPosErr) {
      console.error("ea_positions_evict_on_close_failed", eaPosErr?.message || eaPosErr, { signal_id });
    }

    return res.json({ ok: true, signal_id, posted: canBroadcast });
  } catch (e) {
    return res.status(500).json({ ok: false, error: "signal_closed_failed", message: String(e?.message || e) });
  }
});

// Lightweight poll-log so we can debug 'why didn't customer X get a signal' cases
// without asking them for screenshots. Auto-prunes anything older than 48 hours.
let _pollLogTableReady = false;
async function _ensurePollLogTable(db) {
  if (_pollLogTableReady) return;
  try {
    await db.execute(
      "CREATE TABLE IF NOT EXISTS ea_polls (" +
      "ts_ms INTEGER NOT NULL," +
      "account_login TEXT NOT NULL," +
      "server TEXT NOT NULL," +
      "symbol TEXT NOT NULL," +
      "since_ms INTEGER," +
      "returned_signal_id TEXT," +
      "result TEXT" +
      ")"
    );
    await db.execute("CREATE INDEX IF NOT EXISTS idx_ea_polls_account ON ea_polls(account_login, ts_ms DESC)");
    _pollLogTableReady = true;
  } catch { /* ignore */ }
}
async function _logPoll(db, account_login, server, symbol, since_ms, returned_signal_id, result) {
  // Only log NON-trivial events to keep DB load low: signal returned/canceled.
  // The empty "no_signal" case fires every 30s per customer × N customers,
  // which was saturating the Turso connection pool.
  if (!returned_signal_id) return;
  try {
    await db.execute({
      sql: "INSERT INTO ea_polls (ts_ms, account_login, server, symbol, since_ms, returned_signal_id, result) VALUES (?,?,?,?,?,?,?)",
      args: [Date.now(), String(account_login || ""), String(server || ""), String(symbol || ""), Number(since_ms) || 0, returned_signal_id || null, result || null],
    });
    // Prune anything older than 48h. Sparse cleanup (5% chance per call to avoid pile-up).
    if (Math.random() < 0.05) {
      await db.execute({ sql: "DELETE FROM ea_polls WHERE ts_ms < ?", args: [Date.now() - 48 * 60 * 60 * 1000] });
    }
  } catch { /* never let logging break the poll */ }
}

// Per-(account+server+symbol) cache for /signal/next responses. Tiny TTL so
// freshness stays acceptable but DB load drops dramatically. The cache is
// busted explicitly whenever a new signal is created or a mod is recorded,
// so customers never miss a fresh broadcast.
const _nextSignalCache = new Map(); // key -> { result, ts }
const NEXT_CACHE_TTL_MS = 5000;
function _invalidateNextSignalCache(symbol) {
  if (!symbol) { _nextSignalCache.clear(); return; }
  const sym = String(symbol).toUpperCase();
  for (const k of [..._nextSignalCache.keys()]) {
    if (k.startsWith(sym + ":")) _nextSignalCache.delete(k);
  }
}

app.get("/signal/next", async (req, res) => {
  try {
    const rawSymbol = req.query.symbol ? String(req.query.symbol).toUpperCase() : "XAUUSD";
    // Normalize broker-specific symbol suffixes. Some FTMO/Vantage builds
    // expose XAUUSD as XAUUSD.PI, XAUUSD.x, XAUUSD#, etc. Master signals are
    // always stored under the base symbol (XAUUSD), so we strip the suffix
    // for the lookup and echo the caller's original symbol back so trade
    // execution stays on the EA's local chart symbol.
    const symbol = rawSymbol.replace(/\.[A-Z0-9]+$|[#@]+$/i, "");

    // NEW: identify requester account (required for broadcast)
    const account_login = req.query.account_login != null ? String(req.query.account_login).trim() : "";
    const server = req.query.server != null ? String(req.query.server).trim() : "";
    if (!account_login || !server) {
      return res.status(400).json({ ok: false, error: "missing_account_identity" });
    }

    const sinceRaw = req.query.since_ms != null ? String(req.query.since_ms) : null;
    const sinceMs = sinceRaw && /^\d+$/.test(sinceRaw) ? Number(sinceRaw) : 0;
    const sinceMsSafe = Number.isFinite(sinceMs) && sinceMs > 0 ? sinceMs : 0;

    // Cache check
    const cacheKey = `${symbol}:${account_login}@${server}:${sinceMsSafe}`;
    const cached = _nextSignalCache.get(cacheKey);
    if (cached && (Date.now() - cached.ts) < NEXT_CACHE_TTL_MS) {
      return res.json(cached.result);
    }

    // TTL guard: never serve very old pending signals (prevents stale/ghost backlog).
    // Env: SIGNAL_TTL_MIN (default 120 minutes). Set to 0 to disable.
    const ttlMinRaw = Number(process.env.SIGNAL_TTL_MIN || 120);
    const ttlMin = Number.isFinite(ttlMinRaw) && ttlMinRaw > 0 ? ttlMinRaw : 0;
    const ttlMs = ttlMin > 0 ? ttlMin * 60 * 1000 : 0;
    const minByTtl = ttlMs > 0 ? (Date.now() - ttlMs) : 0;
    const minCreatedAtMs = Math.max(sinceMsSafe, minByTtl);

    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_required" });
    await _ensurePollLogTable(db);

    // We may need to skip/cancel stale/invalid signals (e.g., SELL signal where current price already crossed below SL).
    // To avoid the EA looping forever on an impossible signal, we cancel it server-side and try the next one.
    const MAX_SKIP = 5;
    for (let attempt = 0; attempt < MAX_SKIP; attempt++) {
      const rows = await db.execute({
        sql:
          "SELECT id,symbol,direction,sl,tp_json,risk_pct,comment,status,created_at_ms,created_at_mt5,master_lot,master_equity " +
          "FROM signals " +
          "WHERE symbol=? AND status IN ('new','active') AND created_at_ms >= ? " +
          "AND NOT EXISTS (" +
          "  SELECT 1 FROM signal_exec2 e " +
          "  WHERE e.signal_id = signals.id " +
          "    AND e.account_login = ? " +
          "    AND e.server = ? " +
          "    AND e.ok_mod = 1" +
          ") " +
          "ORDER BY created_at_ms ASC LIMIT 1",
        args: [symbol, minCreatedAtMs, account_login, server],
      });

      const r = rows.rows?.[0];
      if (!r) {
        const result = { ok: true, signal: null };
        _nextSignalCache.set(cacheKey, { result, ts: Date.now() });
        await _logPoll(db, account_login, server, symbol, sinceMsSafe, null, "no_signal");
        return res.json(result);
      }

      // If we have a fresh local price for this symbol, validate SL vs current price.
      // If not available, serve the signal as-is (best effort).
      let curMid = NaN;
      try {
        if (last && String(last.symbol || "").toUpperCase() === symbol) {
          const age = last.ts != null ? Date.now() - Number(last.ts) : Infinity;
          if (Number.isFinite(age) && age <= 10 * 60 * 1000) {
            const bid = Number(last.bid);
            const ask = Number(last.ask);
            if (Number.isFinite(bid) && Number.isFinite(ask)) curMid = (bid + ask) / 2;
          }
        }
      } catch {
        curMid = NaN;
      }

      const dir = String(r.direction || "").toUpperCase();
      const sl = Number(r.sl);
      const slOk = Number.isFinite(sl) && sl > 0;

      // Manual master broadcasts (id starts with 'm-') are already filled on the
      // master account — never auto-cancel them on transient price moves. The
      // customer's broker will reject the order itself if SL is truly past
      // price, and the next poll cycle can succeed when price retraces.
      const isManualBroadcast = String(r.id || "").startsWith("m-");

      const invalidByPrice =
        !isManualBroadcast &&
        Number.isFinite(curMid) && slOk &&
        ((dir === "SELL" && curMid >= sl) || (dir === "BUY" && curMid <= sl));

      if (invalidByPrice) {
        // Cancel signal so EA won't keep re-fetching it.
        const nowMs2 = Date.now();
        await db.execute({
          sql: "UPDATE signals SET status='canceled', closed_at_ms=?, close_outcome=?, close_result=? WHERE id=?",
          args: [nowMs2, "CANCEL", `invalid_sl (cur=${curMid.toFixed(2)} sl=${sl})`, String(r.id)],
        });
        await _logPoll(db, account_login, server, symbol, sinceMsSafe, String(r.id), `canceled_invalid_price(cur=${curMid.toFixed(2)},sl=${sl})`);
        continue;
      }

      let tp = [];
      try {
        tp = JSON.parse(String(r.tp_json || "[]"));
      } catch {
        tp = [];
      }

      await _logPoll(db, account_login, server, symbol, sinceMsSafe, String(r.id), "returned");

      const result = {
        ok: true,
        signal: {
          id: String(r.id),
          // Echo the caller's local symbol (e.g. XAUUSD.PI) so the EA places
          // the trade on its own broker symbol even though the DB row stores
          // the base symbol (XAUUSD).
          symbol: rawSymbol,
          direction: String(r.direction),
          sl: Number(r.sl),
          tp,
          risk_pct: Number(r.risk_pct),
          created_at_ms: Number(r.created_at_ms),
          created_at: String(r.created_at_mt5),
          comment: r.comment != null ? String(r.comment) : null,
          // Equity-proportional copy hints. When both are present, customer
          // EAs scale: customer_lot = master_lot × customer_equity / master_equity.
          master_lot: r.master_lot != null ? Number(r.master_lot) : null,
          master_equity: r.master_equity != null ? Number(r.master_equity) : null,
        },
      };
      _nextSignalCache.set(cacheKey, { result, ts: Date.now() });
      return res.json(result);
    }

    // If we skipped too many, fail safe.
    return res.json({ ok: true, signal: null, skipped: true });
  } catch {
    return res.status(500).json({ ok: false, error: "error" });
  }
});

// GET /debug/signal?id=...&secret=...
// Returns signal row + last execution callback (raw_json) for troubleshooting.
app.get("/debug/signal", async (req, res) => {
  try {
    const secret = (req.query.secret != null ? String(req.query.secret) : "").trim();
    const expected = process.env.SIGNAL_SECRET ? String(process.env.SIGNAL_SECRET) : "";
    if (!expected || secret !== expected) return res.status(401).json({ ok: false, error: "unauthorized" });

    const id = req.query.id != null ? String(req.query.id) : "";
    if (!id) return res.status(400).json({ ok: false, error: "missing_id" });

    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_required" });

    const sigRow = await db.execute({
      sql: "SELECT * FROM signals WHERE id=? LIMIT 1",
      args: [id],
    });
    const sig = sigRow.rows?.[0] || null;

    const exRow = await db.execute({
      sql: "SELECT signal_id,account_login,server,ticket,fill_price,filled_at_ms,filled_at_mt5,ok_mod,raw_json FROM signal_exec2 WHERE signal_id=? ORDER BY filled_at_ms ASC LIMIT 1",
      args: [id],
    });
    const ex = exRow.rows?.[0] || null;

    let exJson = null;
    try { exJson = ex?.raw_json != null ? JSON.parse(String(ex.raw_json)) : null; } catch { exJson = { raw: ex?.raw_json }; }

    const okModRaw = exJson?.ok_mod ?? exJson?.okMod ?? exJson?.okmod;
    const ok_mod = okModRaw === true || okModRaw === 1 || okModRaw === "1" || okModRaw === "true";

    return res.json({ ok: true, signal: sig, exec: ex, exec_json: exJson, ok_mod });
  } catch (e) {
    return res.status(500).json({ ok: false, error: "debug_failed", message: String(e?.message || e) });
  }
});

// GET /debug/signal/ref?ref=775571e5&secret=...
// Lookup by the last 8 chars shown on the card ("Ref XXXXXXXX"). Returns up to a few matches.
app.get("/debug/signal/ref", async (req, res) => {
  try {
    const secret = (req.query.secret != null ? String(req.query.secret) : "").trim();
    const expected = process.env.SIGNAL_SECRET ? String(process.env.SIGNAL_SECRET) : "";
    if (!expected || secret !== expected) return res.status(401).json({ ok: false, error: "unauthorized" });

    const ref = req.query.ref != null ? String(req.query.ref).trim() : "";
    if (!ref || ref.length < 4) return res.status(400).json({ ok: false, error: "bad_ref" });

    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_required" });

    const like = `%${ref}`;
    const rows = await db.execute({
      sql: "SELECT * FROM signals WHERE id LIKE ? ORDER BY created_at_ms DESC LIMIT 5",
      args: [like],
    });

    const list = rows.rows || [];

    // Also attach exec rows when unique.
    let exec = null;
    if (list.length === 1) {
      const id = String(list[0].id);
      const exRow = await db.execute({
        sql: "SELECT signal_id,account_login,server,ticket,fill_price,filled_at_ms,filled_at_mt5,ok_mod,raw_json FROM signal_exec2 WHERE signal_id=? ORDER BY filled_at_ms ASC LIMIT 1",
        args: [id],
      });
      exec = exRow.rows?.[0] || null;
    }

    return res.json({ ok: true, ref, matches: list.length, signals: list, exec });
  } catch (e) {
    return res.status(500).json({ ok: false, error: "debug_failed", message: String(e?.message || e) });
  }
});

// GET /debug/broadcast?secret=...
// Shows master broadcast config and recent exec2 entries so you can verify account matching.
app.get("/debug/broadcast", async (req, res) => {
  try {
    const secret = (req.query.secret != null ? String(req.query.secret) : "").trim();
    const expected = process.env.SIGNAL_SECRET ? String(process.env.SIGNAL_SECRET) : "";
    if (!expected || secret !== expected) return res.status(401).json({ ok: false, error: "unauthorized" });

    const masterLogin = String(process.env.MASTER_LOGIN || "").trim();
    const mainAccountLogin = String(process.env.MAIN_ACCOUNT_LOGIN || "").trim();
    const masterServer = String(process.env.MASTER_SERVER || "").trim();
    const mainAccountServer = String(process.env.MAIN_ACCOUNT_SERVER || "").trim();

    const resolvedLogin = masterLogin || mainAccountLogin || "511253083";
    const resolvedServer = masterServer || mainAccountServer || "FTMO-Server";

    let recentExecs = [];
    try {
      const db = await getDb();
      if (db) {
        const rows = await db.execute({
          sql: "SELECT signal_id,account_login,server,ok_mod,filled_at_ms FROM signal_exec2 ORDER BY filled_at_ms DESC LIMIT 10",
          args: [],
        });
        recentExecs = rows.rows || [];
      }
    } catch { /* best effort */ }

    return res.json({
      ok: true,
      env: {
        MASTER_LOGIN: masterLogin || "(not set)",
        MAIN_ACCOUNT_LOGIN: mainAccountLogin || "(not set)",
        MASTER_SERVER: masterServer || "(not set)",
        MAIN_ACCOUNT_SERVER: mainAccountServer || "(not set)",
      },
      resolved: {
        masterLogin: resolvedLogin,
        masterServer: resolvedServer,
      },
      telegram_bot_token_set: !!process.env.TELEGRAM_BOT_TOKEN,
      telegram_chat_id: process.env.TELEGRAM_CHAT_ID || "-1003611276978",
      recent_executions: recentExecs,
    });
  } catch (e) {
    return res.status(500).json({ ok: false, error: "debug_failed", message: String(e?.message || e) });
  }
});

// GET /debug/streak?secret=...
// Shows current TP streak state from the database.
app.get("/debug/streak", async (req, res) => {
  try {
    const secret = (req.query.secret != null ? String(req.query.secret) : "").trim();
    const expected = process.env.SIGNAL_SECRET ? String(process.env.SIGNAL_SECRET) : "";
    if (!expected || secret !== expected) return res.status(401).json({ ok: false, error: "unauthorized" });

    const db = await getDb();
    const rows = await db.execute("SELECT * FROM tp_streak ORDER BY updated_at_ms DESC");
    return res.json({ ok: true, streaks: rows.rows || [] });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// POST /signal/executed
// Body (JSON): { signal_id, ticket, fill_price, time?:string|ms, ok_mod?:boolean|0|1 }
// NOTE: We only start server-side cooldown + Telegram posting when ok_mod is true (EA confirms it actually placed/modified).
app.post("/signal/executed", async (req, res) => {
  try {
    let body = req.body;
    if (typeof body === "string") body = JSON.parse(firstJsonObject(body) || body);

    const signal_id = body?.signal_id ? String(body.signal_id) : "";
    const ticket = body?.ticket != null ? String(body.ticket) : null;
    const fill_price = body?.fill_price != null ? Number(body.fill_price) : null;
    const execDirection = body?.direction != null ? String(body.direction).toUpperCase() : null;

    // NEW: which account executed it (broadcast support)
    const account_login = body?.account_login != null ? String(body.account_login).trim() : "";
    const server = body?.server != null ? String(body.server).trim() : "";
    if (!account_login || !server) {
      return res.status(400).json({ ok: false, error: "missing_account_identity" });
    }

    const okModRaw = body?.ok_mod ?? body?.okMod ?? body?.okmod;
    const ok_mod = okModRaw === true || okModRaw === 1 || okModRaw === "1" || okModRaw === "true";

    const tsMs = body?.time != null ? parseTimeToMs(body.time) : Date.now();
    const executed_at_ms = Number.isFinite(tsMs) ? tsMs : Date.now();
    const executed_at_mt5 = formatMt5(executed_at_ms);

    if (!signal_id) return res.status(400).json({ ok: false, error: "bad_signal_id" });

    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_required" });

    // NEW: record per-account execution callback (broadcast support)
    await db.execute({
      sql: "INSERT OR REPLACE INTO signal_exec2 (signal_id,account_login,server,ticket,fill_price,filled_at_ms,filled_at_mt5,ok_mod,raw_json) VALUES (?,?,?,?,?,?,?,?,?)",
      args: [
        signal_id,
        account_login,
        server,
        ticket,
        fill_price,
        executed_at_ms,
        executed_at_mt5,
        ok_mod ? 1 : 0,
        JSON.stringify(body),
      ],
    });

    // IMPORTANT: keep signal available for OTHER accounts until they execute too.
    // Use status='active' to represent "open / in-flight".
    await db.execute({
      sql: "UPDATE signals SET status='active' WHERE id=?",
      args: [signal_id],
    });

    // Update EA cooldown state ONLY when EA confirms success.
    // Prefer symbol from signals table (authoritative)
    const sigRow = await db.execute({
      sql: "SELECT symbol,direction,sl,tp_json,risk_pct,comment,tg_open_chat_id,tg_open_message_id FROM signals WHERE id=? LIMIT 1",
      args: [signal_id],
    });
    const sig = sigRow.rows?.[0] || null;
    const sym = sig?.symbol != null ? String(sig.symbol).toUpperCase() : null;

    // If EA reports the executed direction and it differs from stored direction, correct it.
    if (execDirection && ["BUY", "SELL"].includes(execDirection) && sig?.direction != null) {
      const storedDir = String(sig.direction).toUpperCase();
      if (storedDir && storedDir !== execDirection) {
        try {
          await db.execute({
            sql: "UPDATE signals SET direction=? WHERE id=?",
            args: [execDirection, signal_id],
          });
          // keep local copy consistent for this request
          sig.direction = execDirection;
        } catch {
          // best effort
        }
      }
    }

    if (sym) {
      // Update EA cooldown state only when EA confirms success.
      if (ok_mod) {
        await db.execute({
          sql: "INSERT OR REPLACE INTO ea_state (symbol,last_executed_ms,last_signal_id,last_ticket) VALUES (?,?,?,?)",
          args: [sym, executed_at_ms, signal_id, ticket],
        });
      }

      // Telegram OPEN teaser
      // - Default: post only when ok_mod=true (execution-confirmed)
      // - Migration override: FORCE_TG_OPEN_ON_EXEC=1 will post even if ok_mod parsing fails.
      const forceOpen = ["1", "true", "yes", "on"].includes(String(process.env.FORCE_TG_OPEN_ON_EXEC || "").toLowerCase());
      if (ok_mod || forceOpen) {
        const openChatIdExisting = sig?.tg_open_chat_id != null ? String(sig.tg_open_chat_id) : null;
        const openMsgIdExisting = sig?.tg_open_message_id != null ? Number(sig.tg_open_message_id) : null;

        if (forceOpen || !openChatIdExisting || !openMsgIdExisting) {
          const chatId = process.env.TELEGRAM_CHAT_ID || "-1003611276978";
          const canBroadcast = isMasterBroadcaster(body);

          if (canBroadcast) {
            // Global lock (Boss: "Globaal"): if there is already an open trade signal for this symbol,
            // suppress additional OPEN teasers to avoid group spam from multiple connected accounts.
            const sup = await shouldSuppressOpenTeaserDueToGlobalLock({ db, symbol: sym, chatId, currentSignalId: signal_id });
            if (sup.suppress) {
              // best-effort: do nothing (trade is already open; teaser already posted or another account is leading)
              return res.json({ ok: true, signal_id, ticket, fill_price, executed_at: executed_at_mt5, ok_mod, tg_open_suppressed: true, tg_open_reason: sup.reason, locked_by: sup.locked_by || null });
            }

            // Fetch current win streak for badge on chart
            let winStreak = 0;
            try {
              const stRow = await db.execute({ sql: "SELECT streak FROM tp_streak WHERE symbol=? LIMIT 1", args: [sym] });
              winStreak = stRow.rows?.[0]?.streak != null ? Number(stRow.rows[0].streak) : 0;
            } catch { /* best-effort */ }

            // Render chart as binary PNG buffer (bypass Telegram URL caching)
            let chartBuf = null;
            try {
              const chartUrl = `http://127.0.0.1:${process.env.PORT || 10000}/chart.png?symbol=${encodeURIComponent(sym)}&interval=1m&hours=3&streak=${winStreak}&t=${Date.now()}`;
              const chartResp = await fetchFn(chartUrl);
              if (chartResp.ok) chartBuf = Buffer.from(await chartResp.arrayBuffer());
            } catch (e) { console.error("chart_render_fetch_failed", e?.message); }
            // NOTE: do NOT include entry/sl/tp on public group chart (prevents free-riding)

            const dir = sig?.direction != null ? String(sig.direction).toUpperCase() : null;
            const riskPct = sig?.risk_pct != null ? Number(sig.risk_pct) : 0.5;
            const comment = sig?.comment != null ? String(sig.comment) : null;

            if (dir && ["BUY", "SELL"].includes(dir)) {
              // Hard de-dupe across multiple EA accounts: only 1 request may post the OPEN teaser.
              const claim = await claimSignalPostOnce({ db, signalId: signal_id, kind: "tg_open" });
              if (!claim.claimed) {
                return res.json({ ok: true, signal_id, ticket, fill_price, executed_at: executed_at_mt5, ok_mod, tg_open_dedup: true });
              }

              try {
                const caption = formatSignalCaption({ id: signal_id, symbol: sym, direction: dir, riskPct, comment });
                const photo = chartBuf || `${BASE_URL}/chart.png?symbol=${encodeURIComponent(sym)}&interval=1m&hours=3&t=${Date.now()}`;
                const tgPosted = await tgSendPhoto({ chatId, photo, caption });
                const mid = tgPosted?.result?.message_id;
                if (mid != null) {
                  await db.execute({
                    sql: "UPDATE signals SET tg_open_chat_id=?, tg_open_message_id=? WHERE id=?",
                    args: [String(chatId), Number(mid), String(signal_id)],
                  });
                }
              } catch (e) {
                const msg = String(e?.message || e);
                console.error("tg_open_send_failed", msg, { signal_id, sym, chatId });
                // Fallback: at least send a text notice so the group sees it.
                try {
                  const caption2 = formatSignalCaption({ id: signal_id, symbol: sym, direction: dir, riskPct, comment });
                  await tgSendMessage({ chatId, text: caption2 });
                } catch {
                  // best effort
                }
              }
            }
          }
        }
      }
    }

    return res.json({ ok: true, signal_id, ticket, fill_price, executed_at: executed_at_mt5, ok_mod, account_login, server });
  } catch {
    return res.status(400).json({ ok: false, error: "bad_json" });
  }
});

// POST /signal/reject
// Header: X-API-Key: <EA_API_KEY>
// Body (JSON): { signal_id:string, reason?:string, meta?:object }
// Purpose: let EA permanently skip impossible signals (e.g. invalid SL) so /signal/next won't keep returning them.
app.post("/signal/reject", async (req, res) => {
  try {
    const apiKey = req.header("x-api-key");
    if (!(await isAuthorizedEaApiKey(apiKey))) {
      return res.status(401).json({ ok: false, error: "unauthorized" });
    }

    let body = req.body;
    if (typeof body === "string") body = JSON.parse(firstJsonObject(body) || body);

    const signal_id = body?.signal_id ? String(body.signal_id) : "";
    const reason = body?.reason != null ? String(body.reason) : "rejected";
    const meta = body?.meta != null ? body.meta : null;
    if (!signal_id) return res.status(400).json({ ok: false, error: "bad_signal_id" });

    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_required" });

    const nowMs = Date.now();
    await db.execute({
      sql: "UPDATE signals SET status='rejected', closed_at_ms=?, close_outcome=?, close_result=? WHERE id=?",
      args: [nowMs, "REJECT", reason, signal_id],
    });

    // best-effort: store meta into signal_exec2 for debugging (as a non-ok_mod row)
    try {
      await db.execute({
        sql: "INSERT OR REPLACE INTO signal_exec2 (signal_id,account_login,server,ticket,fill_price,filled_at_ms,filled_at_mt5,ok_mod,raw_json) VALUES (?,?,?,?,?,?,?,?,?)",
        args: [
          signal_id,
          "reject",
          "reject",
          null,
          null,
          nowMs,
          formatMt5(nowMs),
          0,
          JSON.stringify({ kind: "reject", reason, meta }),
        ],
      });
    } catch {
      // ignore
    }

    return res.json({ ok: true, signal_id, status: "rejected" });
  } catch {
    return res.status(400).json({ ok: false, error: "bad_json" });
  }
});

// GET /ea/cooldown/status?symbol=XAUUSD&cooldown_min=15
// Returns remaining time based on last executed trade.
app.get("/ea/cooldown/status", async (req, res) => {
  try {
    const symbol = req.query.symbol ? String(req.query.symbol).toUpperCase() : "XAUUSD";
    const cooldownMinRaw = req.query.cooldown_min != null ? Number(req.query.cooldown_min) : 15;
    const cooldownMin = Number.isFinite(cooldownMinRaw) && cooldownMinRaw > 0 ? cooldownMinRaw : 15;

    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_required" });

    // Prefer ea_state (fast), fall back to signal_exec join
    let refMs = NaN;
    const st = await db.execute({
      sql: "SELECT last_executed_ms FROM ea_state WHERE symbol=? LIMIT 1",
      args: [symbol],
    });
    if (st.rows?.[0]?.last_executed_ms != null) refMs = Number(st.rows[0].last_executed_ms);

    if (!Number.isFinite(refMs)) {
      const latest = await db.execute({
        sql:
          "SELECT se.filled_at_ms AS filled_at_ms " +
          "FROM signal_exec2 se JOIN signals s ON s.id = se.signal_id " +
          "WHERE s.symbol=? AND se.filled_at_ms IS NOT NULL AND se.ok_mod=1 " +
          "ORDER BY se.filled_at_ms DESC LIMIT 1", 
        args: [symbol],
      });
      refMs = latest.rows?.[0]?.filled_at_ms != null ? Number(latest.rows[0].filled_at_ms) : NaN;
    }

    if (!Number.isFinite(refMs)) {
      return res.json({ ok: true, symbol, cooldown_min: cooldownMin, has_last_trade: false });
    }

    const now = Date.now();
    const cooldownMs = cooldownMin * 60 * 1000;
    const remainingMs = cooldownMs - (now - refMs);

    return res.json({
      ok: true,
      symbol,
      cooldown_min: cooldownMin,
      has_last_trade: true,
      last_executed_ms: refMs,
      last_executed: formatMt5(refMs),
      now_ms: now,
      now: formatMt5(now),
      cooldown_until_ms: refMs + cooldownMs,
      cooldown_until: formatMt5(refMs + cooldownMs),
      remaining_ms: remainingMs,
      remaining_min: Math.max(0, Math.round(remainingMs / 60000)),
      cooldown_active: remainingMs > 0,
    });
  } catch {
    return res.status(500).json({ ok: false, error: "error" });
  }
});

// GET /ea/cooldown/claim5m?symbol=XAUUSD&cooldown_min=30
// Returns notify=true once per cooldown when ~5 minutes remain.
// GET /ea/auto/claim?symbol=XAUUSD&kind=auto_trade&ref_ms=<number>
// Generic de-dupe claim helper for automations (returns notify=true only once per (symbol,kind,ref_ms)).
app.get("/ea/auto/claim", async (req, res) => {
  try {
    const symbol = req.query.symbol ? String(req.query.symbol).toUpperCase() : "XAUUSD";
    const kind = req.query.kind ? String(req.query.kind) : "auto";
    const refRaw = req.query.ref_ms != null ? Number(req.query.ref_ms) : NaN;
    const refMs = Number.isFinite(refRaw) ? Math.floor(refRaw) : NaN;

    if (!Number.isFinite(refMs) || refMs <= 0) return res.status(400).json({ ok: false, error: "bad_ref_ms" });

    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_required" });

    const now = Date.now();
    await db.execute({
      sql: "INSERT OR IGNORE INTO ea_notifs (symbol,kind,ref_ms,created_at_ms) VALUES (?,?,?,?)",
      args: [symbol, kind, refMs, now],
    });

    const chk = await db.execute({
      sql: "SELECT created_at_ms FROM ea_notifs WHERE symbol=? AND kind=? AND ref_ms=?",
      args: [symbol, kind, refMs],
    });

    const createdAt = chk.rows?.[0]?.created_at_ms != null ? Number(chk.rows[0].created_at_ms) : NaN;
    const notify = Number.isFinite(createdAt) && createdAt === now;

    return res.json({ ok: true, notify, symbol, kind, ref_ms: refMs });
  } catch {
    return res.status(500).json({ ok: false, error: "error" });
  }
});

// GET /ea/cooldown/claim5m?symbol=XAUUSD&cooldown_min=30
// Returns notify=true once per cooldown when ~5 minutes remain.
app.get("/ea/cooldown/claim5m", async (req, res) => {
  try {
    const symbol = req.query.symbol ? String(req.query.symbol).toUpperCase() : "XAUUSD";
    const cooldownMinRaw = req.query.cooldown_min != null ? Number(req.query.cooldown_min) : 15;
    const cooldownMin = Number.isFinite(cooldownMinRaw) && cooldownMinRaw > 0 ? cooldownMinRaw : 15;

    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_required" });

    const latest = await db.execute({
      sql:
        "SELECT se.filled_at_ms AS filled_at_ms " +
        "FROM signal_exec2 se JOIN signals s ON s.id = se.signal_id " +
        "WHERE s.symbol=? AND se.filled_at_ms IS NOT NULL AND se.ok_mod=1 " +
        "ORDER BY se.filled_at_ms DESC LIMIT 1",
      args: [symbol],
    });

    const refMs = latest.rows?.[0]?.filled_at_ms != null ? Number(latest.rows[0].filled_at_ms) : NaN;
    if (!Number.isFinite(refMs)) {
      return res.json({ ok: true, notify: false, reason: "no_last_trade" });
    }

    const now = Date.now();
    const cooldownMs = cooldownMin * 60 * 1000;
    const remainingMs = cooldownMs - (now - refMs);

    // Only fire in a ~70s window around exactly 5 minutes remaining.
    const target = 5 * 60 * 1000;
    const windowMs = 70 * 1000;
    const inWindow = remainingMs <= target && remainingMs >= target - windowMs;
    if (!inWindow) {
      return res.json({
        ok: true,
        notify: false,
        remaining_ms: remainingMs,
        remaining_min: Math.max(0, Math.round(remainingMs / 60000)),
      });
    }

    // De-dupe: only one notify per (symbol, kind, refMs)
    const kind = "cooldown_5m";
    const insertedAt = now;

    await db.execute({
      sql: "INSERT OR IGNORE INTO ea_notifs (symbol,kind,ref_ms,created_at_ms) VALUES (?,?,?,?)",
      args: [symbol, kind, refMs, insertedAt],
    });

    const chk = await db.execute({
      sql: "SELECT created_at_ms FROM ea_notifs WHERE symbol=? AND kind=? AND ref_ms=?",
      args: [symbol, kind, refMs],
    });

    const createdAt = chk.rows?.[0]?.created_at_ms != null ? Number(chk.rows[0].created_at_ms) : NaN;
    const notify = Number.isFinite(createdAt) && createdAt === insertedAt;

    if (!notify) {
      return res.json({ ok: true, notify: false, reason: "already_notified" });
    }

    const variants = [
      "⏳ 5 min left… then the EA can take a new trade ✅",
      "👀 5 minutes to go — EA is almost ready ✅",
      "Chill… 5 min cooldown left and then we're back 🔥",
      "⏱️ Cooldown almost done: 5 min left, then the EA can trade again ✅",
    ];
    const idx = Math.abs(Math.floor(refMs / 1000)) % variants.length;
    const message = variants[idx];

    return res.json({ ok: true, notify: true, message, symbol, remaining_ms: remainingMs });
  } catch {
    return res.status(500).json({ ok: false, error: "error" });
  }
});

// --- EA live status (has open trade) ---
// POST /ea/status
// Header: X-API-Key: <EA_API_KEY>
// Body JSON: { account_login, server, magic, symbol, has_position, tickets?:[], equity?:number, balance?:number, time?:ms|string }
app.post("/ea/status", async (req, res) => {
  try {
    const apiKey = req.header("x-api-key");
    if (!(await isAuthorizedEaApiKey(apiKey))) {
      return res.status(401).json({ ok: false, error: "unauthorized" });
    }

    let body = req.body;
    if (typeof body === "string") body = JSON.parse(firstJsonObject(body) || body);

    const account_login = body?.account_login != null ? String(body.account_login) : "";
    const server = body?.server != null ? String(body.server) : "";
    const magicRaw = body?.magic != null ? Number(body.magic) : 0;
    const magic = Number.isFinite(magicRaw) ? Math.floor(magicRaw) : 0;
    const symbol = body?.symbol != null ? String(body.symbol).toUpperCase() : "";

    const has_position = body?.has_position === true || body?.has_position === 1 || body?.has_position === "1";
    // Preserve rich ticket objects ({ticket,dir,lot,entry,sl,tp,profit,magic}) sent
    // by master EA. Old EAs sent ["12345"] strings — those still pass through.
    const tickets = Array.isArray(body?.tickets)
      ? body.tickets.map((x) => (x && typeof x === "object" ? x : { ticket: String(x) }))
      : [];
    const equity = body?.equity != null ? Number(body.equity) : null;
    const balance = body?.balance != null ? Number(body.balance) : null;

    // Track daily start BALANCE for PnL % calculations (Amsterdam day)
    try {
      if (Number.isFinite(balance) && balance > 0) {
        getAndUpdateDailyBalanceStart({ symbol, tz: "Europe/Amsterdam", balanceUsd: balance });
      }
    } catch {
      // ignore
    }

    // Track daily start equity — only for master account to avoid wrong startEquity
    try {
      const masterLogin = String(process.env.MASTER_LOGIN || process.env.MAIN_ACCOUNT_LOGIN || "511253083").trim();
      if (Number.isFinite(equity) && equity > 0 && String(account_login) === masterLogin) {
        getAndUpdateDailyEquityStart({ symbol, tz: "Europe/Amsterdam", equityUsd: equity });
      }
    } catch {
      // ignore
    }

    const tsMs = body?.time != null ? parseTimeToMs(body.time) : Date.now();
    const updated_at_ms = Number.isFinite(tsMs) ? tsMs : Date.now();

    if (!account_login || !server || !symbol) {
      return res.status(400).json({ ok: false, error: "missing_fields" });
    }

    const db = await getDb();
    if (db) {
      await db.execute({
        sql:
          "INSERT OR REPLACE INTO ea_positions (account_login,server,magic,symbol,has_position,tickets_json,equity,balance,updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?)",
        args: [
          account_login,
          server,
          magic,
          symbol,
          has_position ? 1 : 0,
          JSON.stringify(tickets),
          Number.isFinite(equity) ? equity : null,
          Number.isFinite(balance) ? balance : null,
          updated_at_ms,
        ],
      });
    } else {
      // fallback: memory only
      globalThis.eaPositions = globalThis.eaPositions || new Map();
      const key = `${account_login}@${server}:${magic}:${symbol}`;
      globalThis.eaPositions.set(key, {
        account_login,
        server,
        magic,
        symbol,
        has_position,
        tickets,
        equity: Number.isFinite(equity) ? equity : null,
        balance: Number.isFinite(balance) ? balance : null,
        updated_at_ms,
        updated_at: formatMt5(updated_at_ms),
      });
    }

    // --- Auto-close: if EA reports no position but there's an active signal, close it ---
    // Only the account that OWNS the signal (i.e. the master that created it) can
    // auto-close it via its own has_position=false. A follower account reporting
    // has_position=false is normal (they haven't copied yet) and must NEVER kill
    // the master's broadcast — that bug made every signal die ~30s after open.
    let auto_closed = null;
    if (!has_position && db) {
      try {
        const activeRows = await db.execute({
          sql: `SELECT id, symbol, direction, created_at_ms FROM signals
                WHERE status = 'active' AND symbol = ? AND account_login = ?
                ORDER BY created_at_ms DESC LIMIT 1`,
          args: [symbol || "XAUUSD", String(account_login)],
        });
        const activeSignal = activeRows.rows?.[0];
        if (activeSignal && (Date.now() - Number(activeSignal.created_at_ms || 0)) < 30000) {
          // Skip auto-close — signal too young, likely status/open race
        } else if (activeSignal) {
          // Get previous balance from the last ea_positions record to calculate P/L
          const prevRows = await db.execute({
            sql: `SELECT balance FROM ea_positions WHERE account_login=? AND server=? AND symbol=? AND has_position=1 ORDER BY updated_at_ms DESC LIMIT 1`,
            args: [String(account_login), String(server), String(symbol || "XAUUSD")],
          });
          const prevBalance = prevRows.rows?.[0]?.balance;
          let pnl = null;
          let outcome = "closed";
          let resultStr = null;
          if (Number.isFinite(prevBalance) && Number.isFinite(balance)) {
            pnl = balance - prevBalance;
            outcome = pnl >= 0 ? "TP hit" : "SL hit";
            resultStr = `${pnl >= 0 ? "" : "-"}${Math.abs(pnl).toFixed(2)} USD`;
          }
          await db.execute({
            sql: `UPDATE signals SET status='closed', closed_at_ms=?, close_outcome=?, close_result=? WHERE id=?`,
            args: [Date.now(), String(outcome), resultStr != null ? String(resultStr) : "", String(activeSignal.id)],
          });
          auto_closed = { signal_id: activeSignal.id, outcome, result: resultStr };
          console.log(`[auto-close] Signal ${activeSignal.id} closed: ${outcome} ${resultStr}`);
        }
      } catch (e) {
        console.error("[auto-close] Error:", e?.message || e);
      }
    }

    return res.json({ ok: true, stored_at: formatMt5(Date.now()), auto_closed });
  } catch {
    return res.status(400).json({ ok: false, error: "bad_json" });
  }
});

// GET /ea/status?account_login=...&server=...&magic=0&symbol=XAUUSD
app.get("/ea/status", async (req, res) => {
  try {
    const account_login = req.query.account_login != null ? String(req.query.account_login) : "";
    const server = req.query.server != null ? String(req.query.server) : "";
    const magicRaw = req.query.magic != null ? Number(req.query.magic) : 0;
    const magic = Number.isFinite(magicRaw) ? Math.floor(magicRaw) : 0;
    const symbol = req.query.symbol != null ? String(req.query.symbol).toUpperCase() : "XAUUSD";

    if (!account_login || !server) {
      return res.status(400).json({ ok: false, error: "missing_fields" });
    }

    const db = await getDb();
    if (db) {
      const rows = await db.execute({
        sql:
          "SELECT has_position,tickets_json,equity,updated_at_ms FROM ea_positions WHERE account_login=? AND server=? AND magic=? AND symbol=? LIMIT 1",
        args: [account_login, server, magic, symbol],
      });
      const r = rows.rows?.[0];
      if (!r) return res.json({ ok: true, status: null });

      let tickets = [];
      try {
        tickets = JSON.parse(String(r.tickets_json || "[]"));
      } catch {
        tickets = [];
      }

      const updatedAtMs = r.updated_at_ms != null ? Number(r.updated_at_ms) : null;

      return res.json({
        ok: true,
        status: {
          account_login,
          server,
          magic,
          symbol,
          has_position: Number(r.has_position) === 1,
          tickets,
          equity: r.equity != null ? Number(r.equity) : null,
          updated_at_ms: updatedAtMs,
          updated_at: updatedAtMs != null ? formatMt5(updatedAtMs) : null,
        },
      });
    }

    const key = `${account_login}@${server}:${magic}:${symbol}`;
    const s = globalThis.eaPositions?.get(key) || null;
    return res.json({ ok: true, status: s });
  } catch {
    return res.status(500).json({ ok: false, error: "error" });
  }
});

// --- EA explicit cooldown state ---
// POST /ea/cooldown
// Header: X-API-Key: <EA_API_KEY>
// Body JSON: { symbol:"XAUUSD", active:true|false, until?:ms|sec|string, reason?:string }
app.post("/ea/cooldown", async (req, res) => {
  try {
    const apiKey = req.header("x-api-key");
    if (!(await isAuthorizedEaApiKey(apiKey))) {
      return res.status(401).json({ ok: false, error: "unauthorized" });
    }

    let body = req.body;
    if (typeof body === "string") body = JSON.parse(firstJsonObject(body) || body);

    const symbol = body?.symbol != null ? String(body.symbol).toUpperCase() : "";
    const active = body?.active === true || body?.active === 1 || body?.active === "1";

    // until can be: unix seconds, unix ms, ISO string
    let untilMs = 0;
    if (body?.until != null) {
      const parsed = parseTimeToMs(body.until);
      if (Number.isFinite(parsed)) untilMs = parsed;
    }

    const reason = body?.reason != null ? String(body.reason) : null;
    const updated_at_ms = Date.now();

    if (!symbol) return res.status(400).json({ ok: false, error: "missing_symbol" });

    const db = await getDb();
    if (db) {
      await db.execute({
        sql: "INSERT OR REPLACE INTO ea_cooldown (symbol,active,until_ms,updated_at_ms,reason) VALUES (?,?,?,?,?)",
        args: [symbol, active ? 1 : 0, Number(untilMs) || 0, updated_at_ms, reason],
      });
    } else {
      globalThis.eaCooldown = globalThis.eaCooldown || new Map();
      globalThis.eaCooldown.set(symbol, { symbol, active, until_ms: Number(untilMs) || 0, updated_at_ms, reason });
    }

    return res.json({ ok: true, symbol, active, until_ms: Number(untilMs) || 0, updated_at_ms });
  } catch {
    return res.status(400).json({ ok: false, error: "bad_json" });
  }
});

// POST /ea/daily-stop
// Auth: X-API-Key
// Body: { account_login, server, symbol, magic, active, ddPctEquity?, ddPctBalance?, limitPct?, equity?, balance? }
// Master account broadcasts to Telegram group when daily DD limit is hit (active=true)
// or when a new day resets the guard (active=false).
app.post("/ea/daily-stop", async (req, res) => {
  try {
    const apiKey = req.header("x-api-key");
    if (!(await isAuthorizedEaApiKey(apiKey))) {
      return res.status(401).json({ ok: false, error: "unauthorized" });
    }

    let body = req.body;
    if (typeof body === "string") body = JSON.parse(firstJsonObject(body) || body);

    if (!isMasterBroadcaster(body)) {
      return res.json({ ok: true, broadcast: false, reason: "not_master" });
    }

    const active = body?.active === true || body?.active === 1 || body?.active === "1";
    const ddEq = Number(body?.ddPctEquity);
    const ddBal = Number(body?.ddPctBalance);
    const limitPct = Number.isFinite(Number(body?.limitPct)) ? Number(body.limitPct) : 4.0;
    const equity = Number(body?.equity);
    const balance = Number(body?.balance);

    const chatId = process.env.TELEGRAM_CHAT_ID || "-1003611276978";

    let text;
    if (active) {
      const lines = [];
      lines.push("🛑 DAILY STOP — limit reached");
      lines.push("");
      if (Number.isFinite(ddEq)) lines.push(`Drawdown: ${ddEq.toFixed(2)}% (limit ${limitPct.toFixed(1)}%)`);
      if (Number.isFinite(ddBal) && Math.abs(ddBal - ddEq) > 0.05) lines.push(`Balance DD: ${ddBal.toFixed(2)}%`);
      if (Number.isFinite(equity)) lines.push(`Equity: $${equity.toFixed(2)}`);
      if (Number.isFinite(balance)) lines.push(`Balance: $${balance.toFixed(2)}`);
      lines.push("");
      lines.push("All positions closed. New trades paused until midnight (NL time).");
      text = lines.join("\n");
    } else {
      text = "✅ Trading resumed — new day, daily-loss guard reset.";
    }

    try {
      await tgSendMessage({ chatId, text });
    } catch (e) {
      console.error("tg_daily_stop_send_failed", e?.message);
    }

    return res.json({ ok: true, broadcast: true, active });
  } catch {
    return res.status(400).json({ ok: false, error: "bad_json" });
  }
});

// GET /ea/close-pending?account_login=X&server=Y[&symbol=XAUUSD]
// Returns signals where the master EA reported close but this customer
// account hasn't yet closed its copy. Customer EAs poll this every cycle
// and close their matching positions (looked up by signal_id in position
// comment, set at open time). Idempotent: once the EA closes its position
// and posts /signal/closed for itself, this endpoint stops returning the
// signal for that account.
app.get("/ea/close-pending", async (req, res) => {
  try {
    const account_login = req.query.account_login != null ? String(req.query.account_login).trim() : "";
    const server = req.query.server != null ? String(req.query.server).trim() : "";
    const symbol = req.query.symbol != null ? String(req.query.symbol).toUpperCase() : null;
    if (!account_login || !server) {
      return res.status(400).json({ ok: false, error: "missing_account_identity" });
    }

    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_unavailable" });

    // Stamp this caller as a v4-active account (only v4 EAs poll this
    // endpoint). The kopers_dashboard surfaces last_poll_ms to show install
    // status per customer.
    try {
      await db.execute({
        sql: "INSERT OR REPLACE INTO v4_pollers (account_login, server, last_poll_ms) VALUES (?,?,?)",
        args: [account_login, server, Date.now()],
      });
    } catch { /* table missing on old DBs; boot alter creates it */ }

    // Window: only signals master closed in the last 24h. Anything older is
    // either already handled or stale.
    const since = Date.now() - 24 * 60 * 60 * 1000;

    // Signals where:
    //  - master_closed_at_ms is set (master closed)
    //  - this account executed it (signal_exec2 row with ok_mod=1)
    //  - no /signal/closed has been posted by this account yet (signal_close2 row missing)
    // The signal_close2 table is created lazily on first close-by-account.
    await db.execute({
      sql:
        "CREATE TABLE IF NOT EXISTS signal_close2 (" +
        " signal_id TEXT NOT NULL," +
        " account_login TEXT NOT NULL," +
        " server TEXT NOT NULL," +
        " closed_at_ms INTEGER NOT NULL," +
        " PRIMARY KEY(signal_id, account_login, server)" +
        ")",
    });

    const args = [account_login, server, account_login, server, since];
    let sql =
      "SELECT s.id, s.symbol, s.direction, s.master_closed_at_ms " +
      "FROM signals s " +
      "JOIN signal_exec2 e ON e.signal_id = s.id " +
      " AND e.account_login = ? AND e.server = ? AND e.ok_mod = 1 " +
      "LEFT JOIN signal_close2 c ON c.signal_id = s.id " +
      " AND c.account_login = ? AND c.server = ? " +
      "WHERE s.master_closed_at_ms IS NOT NULL " +
      " AND s.master_closed_at_ms >= ? " +
      " AND c.signal_id IS NULL ";
    if (symbol) {
      sql += " AND s.symbol = ? ";
      args.push(symbol);
    }
    sql += "ORDER BY s.master_closed_at_ms ASC LIMIT 20";

    const rows = await db.execute({ sql, args });
    const closes = (rows.rows || []).map((r) => ({
      signal_id: String(r.id),
      symbol: String(r.symbol),
      direction: String(r.direction),
      master_closed_at_ms: Number(r.master_closed_at_ms),
    }));

    res.setHeader("Access-Control-Allow-Origin", "*");
    return res.json({ ok: true, count: closes.length, closes });
  } catch (e) {
    return res.status(500).json({ ok: false, error: "close_pending_failed", message: String(e?.message || e) });
  }
});

// GET /copier/master-state?symbol=XAUUSD
//
// Mirror-mode endpoint. Returns the master account's current open positions
// (rich tickets) + equity/balance. The customer EA polls this every few seconds
// and mirrors the master's positions 1:1 (lot scaled to customer equity).
//
// No "signal" lifecycle, no TTL, no auto-close — the customer just reflects
// whatever the master currently has open. If a position is in the list, hold
// it; if it disappears, close it.
//
// Auth: customer EA sends X-API-Key (their license api_key). Master EA also
// allowed via the global EA_API_KEY so internal tooling can call it.
app.get("/copier/master-state", async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  try {
    const apiKey = req.header("x-api-key") || "";
    if (!(await isAuthorizedEaApiKey(apiKey))) {
      return res.status(401).json({ ok: false, error: "unauthorized" });
    }

    const symbol = req.query.symbol != null
      ? String(req.query.symbol).toUpperCase()
      : "XAUUSD";

    const masterLogin = String(
      process.env.MASTER_LOGIN || process.env.MAIN_ACCOUNT_LOGIN || "25330788"
    ).trim();

    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_unavailable" });

    const rows = await db.execute({
      sql:
        "SELECT account_login, server, magic, symbol, has_position, tickets_json," +
        " equity, balance, updated_at_ms" +
        " FROM ea_positions" +
        " WHERE account_login = ? AND symbol = ?" +
        " ORDER BY updated_at_ms DESC LIMIT 1",
      args: [masterLogin, symbol],
    });
    const r = rows.rows?.[0];
    if (!r) {
      return res.json({
        ok: true,
        master_login: masterLogin,
        symbol,
        has_position: false,
        equity: null,
        balance: null,
        positions: [],
        updated_at_ms: null,
        stale: true,
      });
    }

    let ticketsRaw = [];
    try { ticketsRaw = JSON.parse(String(r.tickets_json || "[]")); } catch {}
    const positions = (Array.isArray(ticketsRaw) ? ticketsRaw : [])
      .map((t) => (t && typeof t === "object" ? t : { ticket: String(t) }))
      .map((t) => ({
        ticket: t.ticket != null ? String(t.ticket) : null,
        dir: t.dir != null ? String(t.dir).toUpperCase() : null,
        lot: t.lot != null && Number.isFinite(Number(t.lot)) ? Number(t.lot) : null,
        entry: t.entry != null && Number.isFinite(Number(t.entry)) ? Number(t.entry) : null,
        sl: t.sl != null && Number.isFinite(Number(t.sl)) ? Number(t.sl) : null,
        tp: t.tp != null && Number.isFinite(Number(t.tp)) ? Number(t.tp) : null,
      }))
      .filter((p) => p.ticket && p.dir && p.lot && p.lot > 0);

    const now = Date.now();
    const updMs = r.updated_at_ms != null ? Number(r.updated_at_ms) : 0;
    const stale = !updMs || (now - updMs) > 60 * 1000;

    return res.json({
      ok: true,
      master_login: masterLogin,
      server: String(r.server || ""),
      symbol,
      has_position: Number(r.has_position) === 1,
      equity: r.equity != null ? Number(r.equity) : null,
      balance: r.balance != null ? Number(r.balance) : null,
      positions,
      updated_at_ms: updMs || null,
      stale,
      now_ms: now,
    });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// GET /ea/cooldown?symbol=XAUUSD
app.get("/ea/cooldown", async (req, res) => {
  try {
    const symbol = req.query.symbol != null ? String(req.query.symbol).toUpperCase() : "XAUUSD";

    const db = await getDb();
    let cd = null;

    if (db) {
      const rows = await db.execute({
        sql: "SELECT active,until_ms,updated_at_ms,reason FROM ea_cooldown WHERE symbol=? LIMIT 1",
        args: [symbol],
      });
      cd = rows.rows?.[0] || null;
    } else {
      cd = globalThis.eaCooldown?.get(symbol) || null;
    }

    const nowMs = Date.now();
    const active = cd ? Number(cd.active) === 1 || cd.active === true : false;
    const untilMs = cd && cd.until_ms != null ? Number(cd.until_ms) : 0;
    const remainingSec = active && untilMs > nowMs ? Math.ceil((untilMs - nowMs) / 1000) : 0;

    return res.json({
      ok: true,
      symbol,
      active: !!(active && untilMs > nowMs),
      until_ms: untilMs,
      until: untilMs ? formatMt5(untilMs) : null,
      remaining_sec: remainingSec,
      updated_at_ms: cd && cd.updated_at_ms != null ? Number(cd.updated_at_ms) : null,
      reason: cd && cd.reason != null ? String(cd.reason) : null,
    });
  } catch {
    return res.status(500).json({ ok: false, error: "error" });
  }
});

app.post("/price", (req, res) => {
  try {
    const jsonStr = firstJsonObject(req.body);
    if (!jsonStr) return res.status(400).send("bad");

    const parsed = JSON.parse(jsonStr);
    const { symbol, bid, ask, time, ts } = parsed;

    if (!symbol || bid == null || ask == null) return res.status(400).send("bad");

    const bidNum = Number(bid);
    const askNum = Number(ask);
    if (!Number.isFinite(bidNum) || !Number.isFinite(askNum)) return res.status(400).send("bad");

    const now = Date.now();
    const MAX_DRIFT_MS = 5 * 60 * 1000;

    let tsCandidate = NaN;
    if (ts != null) {
      const n = Number(ts);
      if (Number.isFinite(n)) tsCandidate = n;
    }
    if (!Number.isFinite(tsCandidate) && time != null) {
      tsCandidate = parseTimeToMs(time);
    }

    const tsMs =
      Number.isFinite(tsCandidate) && Math.abs(tsCandidate - now) <= MAX_DRIFT_MS
        ? tsCandidate
        : now;

    const used_feed_time = Number.isFinite(tsCandidate) && Math.abs(tsCandidate - now) <= MAX_DRIFT_MS;

    last = {
      symbol: String(symbol),
      bid: bidNum,
      ask: askNum,
      // Return MT5 server time everywhere by default
      time: formatMt5(tsMs),
      time_utc: new Date(tsMs).toISOString(),
      ts: tsMs,
      raw_time: time ?? null,
      raw_ts: ts ?? null,
      // true when we used the timestamp coming from MT5/EA (or its time string) instead of local server time
      used_server_time: used_feed_time,
      tz: MT5_TZ,
    };

    const mid = (bidNum + askNum) / 2;
    updateCandle({ symbol: last.symbol, interval: "1m", price: mid, tsMs });
    updateCandle({ symbol: last.symbol, interval: "5m", price: mid, tsMs });
    updateCandle({ symbol: last.symbol, interval: "15m", price: mid, tsMs });

    return res.send("ok");
  } catch {
    return res.status(400).send("bad_json");
  }
});

app.get("/price", (req, res) => {
  if (!last) return res.status(404).json({ ok: false });
  return res.json({ ok: true, ...last });
});

// /candles supports: limit, hours, since, until, include_gap
app.get("/candles", async (req, res) => {
  const symbol = req.query.symbol ? String(req.query.symbol) : "";
  const interval = req.query.interval ? String(req.query.interval) : "15m";

  const includeGap =
    req.query.include_gap == null
      ? true
      : !["0", "false", "no"].includes(String(req.query.include_gap).toLowerCase());

  const hours = req.query.hours != null ? Number(req.query.hours) : null;
  const sinceRaw = req.query.since != null ? String(req.query.since) : null;
  const untilRaw = req.query.until != null ? String(req.query.until) : null;
  const limitRaw = req.query.limit != null ? Number(req.query.limit) : null;

  if (!symbol) return res.status(400).json({ ok: false, error: "symbol_required" });
  if (!INTERVALS[interval]) return res.status(400).json({ ok: false, error: "unsupported_interval" });

  // If DB is configured, prefer DB for history (survives restarts)
  const db = await getDb();
  if (db) {
    let sinceMsDb = NaN;
    let untilMsDb = NaN;

    if (Number.isFinite(hours) && hours > 0) {
      sinceMsDb = Date.now() - hours * 60 * 60 * 1000;
    }
    if (sinceRaw) {
      const ms = /^\d+$/.test(sinceRaw) ? Number(sinceRaw) : Date.parse(sinceRaw);
      if (Number.isFinite(ms)) sinceMsDb = ms;
    }
    if (untilRaw) {
      const ms = /^\d+$/.test(untilRaw) ? Number(untilRaw) : Date.parse(untilRaw);
      if (Number.isFinite(ms)) untilMsDb = ms;
    }

    const intervalMs = INTERVALS[interval];
    let hardCap;

    if (Number.isFinite(limitRaw) && limitRaw > 0) {
      hardCap = Math.min(Math.max(limitRaw, 10), 5000);
    } else if (Number.isFinite(sinceMsDb) || Number.isFinite(untilMsDb)) {
      const a = Number.isFinite(sinceMsDb) ? sinceMsDb : Date.now() - 24 * 60 * 60 * 1000;
      const b = Number.isFinite(untilMsDb) ? untilMsDb : Date.now();
      const span = Math.max(0, b - a);
      const needed = Math.ceil(span / intervalMs) + 5;
      hardCap = Math.min(Math.max(needed, 200), 5000);
    } else {
      hardCap = 200;
    }

    const baseSql =
      "SELECT start_ms,end_ms,start_iso,end_iso,open,high,low,close,last_ts,gap,seeded " +
      "FROM candles WHERE symbol=? AND interval=?";

    const args = [symbol, interval];

    let where = "";
    if (Number.isFinite(sinceMsDb)) {
      where += (where ? " AND " : " AND ") + "start_ms >= ?";
      args.push(sinceMsDb);
    }
    if (Number.isFinite(untilMsDb)) {
      where += (where ? " AND " : " AND ") + "start_ms <= ?";
      args.push(untilMsDb);
    }

    const sql = `${baseSql}${where} ORDER BY start_ms DESC LIMIT ?`;
    args.push(hardCap);

    const rows = await db.execute({ sql, args });
    let candles = (rows.rows || [])
      .map((r) => ({
        symbol,
        interval,
        start: String(r.start_iso),
        end: String(r.end_iso),
        open: Number(r.open),
        high: Number(r.high),
        low: Number(r.low),
        close: Number(r.close),
        lastTs: r.last_ts != null ? Number(r.last_ts) : null,
        gap: Number(r.gap) === 1,
        seeded: Number(r.seeded) === 1,
      }))
      .filter((c) => [c.open, c.high, c.low, c.close].every(Number.isFinite))
      .reverse();

    if (!includeGap) candles = candles.filter((c) => !c.gap);

    const candlesOut = candles.map((c) => {
      const startMs = Date.parse(c.start);
      const endMs = c.end ? Date.parse(c.end) : NaN;
      return {
        ...c,
        start_mt5: Number.isFinite(startMs) ? formatMt5(startMs) : null,
        end_mt5: Number.isFinite(endMs) ? formatMt5(endMs) : null,
      };
    });

    return res.json({
      ok: true,
      symbol,
      interval,
      tz: MT5_TZ,
      server_time: formatMt5(Date.now()),
      persistence: "turso",
      count: candlesOut.length,
      candles: candlesOut,
    });
  }

  const store = getStoreIfExists(symbol, interval);
  if (!store) return res.json({ ok: true, symbol, interval, persistence: "memory", candles: [] });

  const all = store.current ? [...store.history, store.current] : [...store.history];

  let sinceMs = NaN;
  let untilMs = NaN;

  if (Number.isFinite(hours) && hours > 0) {
    sinceMs = Date.now() - hours * 60 * 60 * 1000;
  }
  if (sinceRaw) {
    const ms = /^\d+$/.test(sinceRaw) ? Number(sinceRaw) : Date.parse(sinceRaw);
    if (Number.isFinite(ms)) sinceMs = ms;
  }
  if (untilRaw) {
    const ms = /^\d+$/.test(untilRaw) ? Number(untilRaw) : Date.parse(untilRaw);
    if (Number.isFinite(ms)) untilMs = ms;
  }

  const intervalMs = INTERVALS[interval];
  let hardCap;

  if (Number.isFinite(limitRaw) && limitRaw > 0) {
    hardCap = Math.min(Math.max(limitRaw, 10), 5000);
  } else if (Number.isFinite(sinceMs) || Number.isFinite(untilMs)) {
    const a = Number.isFinite(sinceMs) ? sinceMs : Date.now() - 24 * 60 * 60 * 1000;
    const b = Number.isFinite(untilMs) ? untilMs : Date.now();
    const span = Math.max(0, b - a);
    const needed = Math.ceil(span / intervalMs) + 5;
    hardCap = Math.min(Math.max(needed, 200), 5000);
  } else {
    hardCap = 200;
  }

  let candles = all.slice(Math.max(0, all.length - hardCap));

  if (!includeGap) candles = candles.filter((c) => !c.gap);
  if (Number.isFinite(sinceMs)) candles = candles.filter((c) => Date.parse(c.start) >= sinceMs);
  if (Number.isFinite(untilMs)) candles = candles.filter((c) => Date.parse(c.start) <= untilMs);

  const candlesOut = candles.map((c) => {
    const startMs = Date.parse(c.start);
    const endMs = c.end ? Date.parse(c.end) : NaN;
    return {
      ...c,
      start_mt5: Number.isFinite(startMs) ? formatMt5(startMs) : null,
      end_mt5: Number.isFinite(endMs) ? formatMt5(endMs) : null,
    };
  });

  return res.json({
    ok: true,
    symbol,
    interval,
    tz: MT5_TZ,
    server_time: formatMt5(Date.now()),
    persistence: "memory",
    count: candlesOut.length,
    candles: candlesOut,
  });
});

// ✅ FIXED /seed: parse JSON even if req.body is a string
app.post("/seed", (req, res) => {
  try {
    let payload = req.body;

    if (typeof payload === "string") {
      const jsonStr = firstJsonObject(payload) || payload;
      payload = JSON.parse(String(jsonStr).trim());
    }

    const { symbol, interval, candles } = payload || {};
    if (!symbol || !INTERVALS[interval] || !Array.isArray(candles)) {
      return res.status(400).json({ ok: false, error: "bad_seed" });
    }

    const store = getOrCreateStore(symbol, interval);

    const map = new Map();
    for (const c of store.history) map.set(c.start, c);

    for (const c of candles) {
      if (!c || !c.start) continue;

      const start = String(c.start);
      const end = c.end ? String(c.end) : "";

      const open = Number(c.open);
      const high = Number(c.high);
      const low = Number(c.low);
      const close = Number(c.close);

      if (![open, high, low, close].every(Number.isFinite)) continue;

      map.set(start, {
        symbol: String(symbol),
        interval: String(interval),
        start,
        end,
        open,
        high,
        low,
        close,
        seeded: true,
      });
    }

    const merged = Array.from(map.values()).sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
    store.history = merged.slice(Math.max(0, merged.length - MAX_HISTORY_PER_SYMBOL));

    // persist seeded candles best-effort
    for (const c of store.history) persistCandle(c);

    return res.json({
      ok: true,
      symbol: String(symbol),
      interval: String(interval),
      got: candles.length,
      stored: store.history.length,
    });
  } catch {
    return res.status(400).json({ ok: false, error: "bad_seed_json" });
  }
});

// TradingView-ish chart rendering (png/jpg) + green/red candles
async function renderChart(req, res, format /* "png" | "jpg" */) {
  const symbol = req.query.symbol ? String(req.query.symbol) : "XAUUSD";

  // interval can be 1m/5m/15m for direct stores. For longer ranges use ?hours=...
  const requestedInterval = req.query.interval ? String(req.query.interval) : "15m";

  const reqLimit = req.query.limit ? Number(req.query.limit) : 200;
  const limit = Number.isFinite(reqLimit) ? reqLimit : 200;

  const hours = req.query.hours != null ? Number(req.query.hours) : null;

  const MIN_GOOD = 30;
  const MIN_MIN = 3;

  // Helper: aggregate base candles (sorted ascending) into larger interval.
  function aggregateCandles(baseCandles, intervalMs) {
    const out = [];
    let cur = null;
    let curStart = null;

    for (const c of baseCandles) {
      const startMs = Date.parse(c.start);
      if (!Number.isFinite(startMs)) continue;
      const bucket = floorToBucketStart(startMs, intervalMs);
      const bucketEnd = bucket + intervalMs;

      if (!cur || bucket !== curStart) {
        if (cur) out.push(cur);
        curStart = bucket;
        cur = {
          symbol: String(symbol),
          interval: "agg",
          start: new Date(bucket).toISOString(),
          end: new Date(bucketEnd).toISOString(),
          open: c.open,
          high: c.high,
          low: c.low,
          close: c.close,
          lastTs: c.lastTs ?? startMs,
        };
        continue;
      }

      cur.high = Math.max(cur.high, c.high);
      cur.low = Math.min(cur.low, c.low);
      cur.close = c.close;
      cur.lastTs = c.lastTs ?? startMs;
    }

    if (cur) out.push(cur);
    return out;
  }

  // Load candles either from DB (preferred), in-memory store, or Binance (crypto fallback).
  async function loadCandlesForChart(baseInterval, sinceMs) {
    // 1) Try local DB
    const db = await getDb();
    if (db) {
      const rows = await db.execute({
        sql:
          "SELECT start_iso,end_iso,open,high,low,close,last_ts,gap,seeded FROM candles WHERE symbol=? AND interval=? AND start_ms >= ? ORDER BY start_ms ASC LIMIT ?",
        args: [symbol, baseInterval, sinceMs, 200000],
      });
      const local = (rows.rows || [])
        .map((r) => ({
          symbol,
          interval: baseInterval,
          start: String(r.start_iso),
          end: String(r.end_iso),
          open: Number(r.open),
          high: Number(r.high),
          low: Number(r.low),
          close: Number(r.close),
          lastTs: r.last_ts != null ? Number(r.last_ts) : null,
          gap: Number(r.gap) === 1,
          seeded: Number(r.seeded) === 1,
        }))
        .filter((c) => [c.open, c.high, c.low, c.close].every(Number.isFinite) && !c.gap);
      if (local.length >= 10) return local;
    }

    // 2) Try in-memory store
    const s = getStoreIfExists(symbol, baseInterval);
    if (s) {
      const all = s.current ? [...s.history, s.current] : [...s.history];
      const mem = all.filter((c) => !c.gap).filter((c) => {
        const ms = Date.parse(c.start);
        return Number.isFinite(ms) && ms >= sinceMs;
      });
      if (mem.length >= 10) return mem;
    }

    // 3) Crypto fallback: fetch from Binance
    const cryptoMap = { BTCUSD: "BTCUSDT", BTCUSDT: "BTCUSDT", ETHUSD: "ETHUSDT", ETHUSDT: "ETHUSDT" };
    const binSymbol = cryptoMap[String(symbol).toUpperCase()];
    if (binSymbol) {
      try {
        const ivMap = { "1m": "1m", "5m": "5m", "15m": "15m", "30m": "30m", "1h": "1h", "4h": "4h", "1d": "1d" };
        const binInterval = ivMap[baseInterval] || "1m";
        const binLimit = 200;
        const binUrl = `https://api.binance.com/api/v3/klines?symbol=${binSymbol}&interval=${binInterval}&limit=${binLimit}`;
        console.log("binance_chart_fetch", binUrl);
        const binResp = await fetchFn(binUrl);
        console.log("binance_chart_resp", binResp.status, binResp.ok);
        if (binResp.ok) {
          const klines = JSON.parse(await binResp.text());
          console.log("binance_chart_klines", klines.length);
          return klines.map((k) => ({
            symbol,
            interval: baseInterval,
            start: new Date(k[0]).toISOString(),
            end: new Date(k[6]).toISOString(),
            open: Number(k[1]),
            high: Number(k[2]),
            low: Number(k[3]),
            close: Number(k[4]),
            lastTs: k[6],
            gap: false,
            seeded: false,
          })).filter((c) => [c.open, c.high, c.low, c.close].every(Number.isFinite));
        }
      } catch (e) {
        console.error("binance_chart_fallback_failed", e?.message, e?.stack);
      }
    } else {
      console.log("binance_chart_skip: no mapping for symbol", symbol);
    }

    return [];
  }

  // Decide interval and range.
  const now = Date.now();
  const spanMs = Number.isFinite(hours) && hours > 0 ? hours * 60 * 60 * 1000 : null;
  const sinceMs = spanMs ? now - spanMs : null;

  // If hours is provided, auto-pick an interval to keep <= ~480 candles.
  const candidates = [
    { k: "1m", ms: 60 * 1000 },
    { k: "5m", ms: 5 * 60 * 1000 },
    { k: "15m", ms: 15 * 60 * 1000 },
    { k: "30m", ms: 30 * 60 * 1000 },
    { k: "1h", ms: 60 * 60 * 1000 },
    { k: "4h", ms: 4 * 60 * 60 * 1000 },
    { k: "1d", ms: 24 * 60 * 60 * 1000 },
  ];

  let chosenInterval = null;
  let chosenIntervalMs = null;

  if (spanMs) {
    // For multi-day ranges, keep point count smaller to avoid QuickChart payload/render limits.
    const targetMax = spanMs >= 24 * 60 * 60 * 1000 ? 240 : 480;
    for (const c of candidates) {
      const need = Math.ceil(spanMs / c.ms);
      if (need <= targetMax) {
        chosenInterval = c.k;
        chosenIntervalMs = c.ms;
        break;
      }
    }
    if (!chosenInterval) {
      chosenInterval = "1d";
      chosenIntervalMs = 24 * 60 * 60 * 1000;
    }
  } else {
    chosenInterval = INTERVALS[requestedInterval] ? requestedInterval : "15m";
    chosenIntervalMs = INTERVALS[chosenInterval];
  }

  // Get base data (always from 1m store) and aggregate when needed.
  let candles = [];
  let quality = "good";

  if (spanMs) {
    const base = await loadCandlesForChart("1m", sinceMs);
    if (base.length < MIN_MIN) return res.status(404).send("no_data");

    if (chosenInterval === "1m") {
      candles = base;
    } else {
      candles = aggregateCandles(base, chosenIntervalMs);
      candles.forEach((c) => (c.interval = chosenInterval));
    }
  } else {
    // No hours: use existing store matching requested interval as before.
    const tryIntervals = [];
    if (INTERVALS[requestedInterval]) tryIntervals.push(requestedInterval);
    if (!tryIntervals.includes("15m")) tryIntervals.push("15m");
    if (!tryIntervals.includes("5m")) tryIntervals.push("5m");
    if (!tryIntervals.includes("1m")) tryIntervals.push("1m");

    let store = null;

    for (const iv of tryIntervals) {
      const s = getStoreIfExists(symbol, iv);
      const count = s ? (s.current ? s.history.length + 1 : s.history.length) : 0;
      if (s && count >= MIN_GOOD) {
        chosenInterval = iv;
        chosenIntervalMs = INTERVALS[iv];
        store = s;
        quality = "good";
        break;
      }
    }

    if (!store) {
      for (const iv of tryIntervals) {
        const s = getStoreIfExists(symbol, iv);
        const count = s ? (s.current ? s.history.length + 1 : s.history.length) : 0;
        if (s && count >= MIN_MIN) {
          chosenInterval = iv;
          chosenIntervalMs = INTERVALS[iv];
          store = s;
          quality = "low";
          break;
        }
      }
    }

    if (!store) return res.status(404).send("no_data");

    const all = store.current ? [...store.history, store.current] : [...store.history];
    const hardCap = Math.min(Math.max(limit, 120), 500);
    candles = all.slice(Math.max(0, all.length - hardCap)).filter((c) => !c.gap);
  }

  if (!candles.length) return res.status(404).send("no_data");

  // cap to 500 for QuickChart
  if (candles.length > 500) candles = candles.slice(candles.length - 500);

  // gap candles eruit = mooier
  candles = candles.filter((c) => !c.gap);
  if (candles.length < MIN_MIN) candles = all.slice(Math.max(0, all.length - hardCap));
  if (candles.length < MIN_MIN) return res.status(404).send("too_few_candles");

  // y-scale
  let minL = Infinity;
  let maxH = -Infinity;
  for (const c of candles) {
    if (Number.isFinite(c.low)) minL = Math.min(minL, c.low);
    if (Number.isFinite(c.high)) maxH = Math.max(maxH, c.high);
  }
  if (!Number.isFinite(minL) || !Number.isFinite(maxH) || minL === maxH) {
    minL = Number.isFinite(minL) ? minL - 1 : 0;
    maxH = Number.isFinite(maxH) ? maxH + 1 : 1;
  }
  const range = maxH - minL;
  const pad = Math.max(range * 0.03, maxH * 0.0005);
  const yMin = minL - pad;
  const yMax = maxH + pad;

  // QuickChart/Chart.js time-scale renders in UTC/local. To force MT5 server-time labels,
  // we render the X axis as category labels ourselves.
  const longLabels =
    (spanMs != null && Number.isFinite(spanMs) && spanMs >= 24 * 60 * 60 * 1000) ||
    (chosenIntervalMs != null && Number.isFinite(chosenIntervalMs) && candles.length * chosenIntervalMs >= 24 * 60 * 60 * 1000);

  const labels = candles.map((c) => {
    const ms = Date.parse(c.start);
    const mt5 = Number.isFinite(ms) ? formatMt5(ms) : String(c.start);

    // HH:MM for short ranges; include MM-DD for multi-day charts to prevent duplicate category labels.
    if (!mt5 || String(mt5).length < 16) return String(c.start);
    return longLabels ? String(mt5).slice(5, 16) : String(mt5).slice(11, 16);
  });

  const data = candles.map((c, i) => ({
    x: labels[i],
    o: c.open,
    h: c.high,
    l: c.low,
    c: c.close,
  }));

  // Win streak badge
  const streak = req.query.streak != null ? Number(req.query.streak) : 0;

  // Optional horizontal levels for trade visualization
  const entry = req.query.entry != null ? Number(req.query.entry) : NaN;
  const sl = req.query.sl != null ? Number(req.query.sl) : NaN;
  const tps = String(req.query.tp || "")
    .split(",")
    .map((x) => Number(String(x).trim()))
    .filter((n) => Number.isFinite(n));

  const fmt = (n) => {
    if (!Number.isFinite(n)) return "";
    const s = Number(n).toFixed(2);
    return s.replace(/\.00$/, "").replace(/(\.\d)0$/, "$1");
  };

  // Build levels array for SVG renderer
  const levels = [];
  if (Number.isFinite(entry)) levels.push({ price: entry, label: `ENTRY ${fmt(entry)}`, color: "#f7c948", dash: false, type: "entry" });
  if (Number.isFinite(sl)) levels.push({ price: sl, label: `SL ${fmt(sl)}`, color: "#ff4d4d", dash: false, type: "sl" });
  tps.forEach((tp, i) => levels.push({ price: tp, label: `TP${i + 1} ${fmt(tp)}`, color: "#4ade80", dash: true, type: "tp" }));

  const width = 1280;
  const height = 720;

  // ---- Premium SVG Chart Builder (Flexbot style) ----
  const CL = 68, CT = 110, CW = 1090, CH = 520;
  const CB = CT + CH, CR = CL + CW;
  const yRange = yMax - yMin;
  const priceToY = (p) => CT + CH * (1 - (p - yMin) / yRange);
  const candleW = Math.max(3, Math.floor(CW / data.length * 0.7));
  const wickW = Math.max(1, Math.round(candleW * 0.18));
  const useGlow = data.length <= 200;

  function niceScale(lo, hi, target) {
    const range = hi - lo;
    const rough = range / target;
    const mag = Math.pow(10, Math.floor(Math.log10(rough)));
    const norm = rough / mag;
    let step = norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10;
    step *= mag;
    const ticks = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) ticks.push(Number(v.toFixed(6)));
    return ticks;
  }
  const yTicks = niceScale(yMin, yMax, 8);
  const xSkip = Math.max(1, Math.ceil(labels.length / 12));

  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  // Legend for header
  const legendDefs = [];
  if (Number.isFinite(entry)) legendDefs.push({ color: "#f7c948", label: `ENTRY ${fmt(entry)}` });
  if (Number.isFinite(sl)) legendDefs.push({ color: "#ff4d4d", label: `SL ${fmt(sl)}` });
  tps.forEach((tp, i) => legendDefs.push({ color: "#4ade80", label: `TP${i + 1} ${fmt(tp)}` }));

  let svgParts = [];
  svgParts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`);

  // ===== DEFS (Flexbot win card style) =====
  svgParts.push(`<defs>`);
  svgParts.push(`<linearGradient id="bgGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#0e1520"/><stop offset="1" stop-color="#080b14"/></linearGradient>`);
  svgParts.push(`<linearGradient id="accentBar" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f7c948"/><stop offset="0.5" stop-color="#e6b820"/><stop offset="1" stop-color="#c9960c"/></linearGradient>`);
  svgParts.push(`<linearGradient id="headerFade" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#1a1508"/><stop offset="0.5" stop-color="#111620" stop-opacity="0.7"/><stop offset="1" stop-color="#080b14" stop-opacity="0"/></linearGradient>`);
  svgParts.push(`<pattern id="dots" x="0" y="0" width="32" height="32" patternUnits="userSpaceOnUse"><circle cx="16" cy="16" r="1.5" fill="rgba(255,255,255,0.06)"/></pattern>`);
  svgParts.push(`<filter id="glowGold" x="-30%" y="-50%" width="160%" height="200%"><feGaussianBlur stdDeviation="8" result="b"/><feColorMatrix in="b" type="matrix" values="2.5 1.5 0 0 0  1.5 1 0 0 0  0 0 0 0 0  0 0 0 0.65 0" result="g"/><feMerge><feMergeNode in="g"/><feMergeNode in="SourceGraphic"/></feMerge></filter>`);
  svgParts.push(`<filter id="glowCyan" x="-60%" y="-60%" width="220%" height="220%"><feGaussianBlur in="SourceGraphic" stdDeviation="2.5" result="b"/><feFlood flood-color="#00e5ff" flood-opacity="0.4"/><feComposite in2="b" operator="in" result="g"/><feMerge><feMergeNode in="g"/><feMergeNode in="SourceGraphic"/></feMerge></filter>`);
  svgParts.push(`<filter id="glowRed" x="-60%" y="-60%" width="220%" height="220%"><feGaussianBlur in="SourceGraphic" stdDeviation="2.5" result="b"/><feFlood flood-color="#ff4d4d" flood-opacity="0.4"/><feComposite in2="b" operator="in" result="g"/><feMerge><feMergeNode in="g"/><feMergeNode in="SourceGraphic"/></feMerge></filter>`);
  svgParts.push(`<filter id="glowLine" x="-10%" y="-300%" width="120%" height="700%"><feGaussianBlur in="SourceGraphic" stdDeviation="3" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>`);
  svgParts.push(`<clipPath id="chartClip"><rect x="${CL}" y="${CT}" width="${CW}" height="${CH}"/></clipPath>`);
  if (streak >= 2) {
    svgParts.push(`<filter id="glowFire" x="-40%" y="-40%" width="180%" height="180%"><feGaussianBlur in="SourceGraphic" stdDeviation="4" result="b"/><feFlood flood-color="#ff6600" flood-opacity="0.5"/><feComposite in2="b" operator="in" result="g"/><feMerge><feMergeNode in="g"/><feMergeNode in="SourceGraphic"/></feMerge></filter>`);
  }
  svgParts.push(`</defs>`);

  // ===== BACKGROUND =====
  svgParts.push(`<rect width="${width}" height="${height}" fill="url(#bgGrad)"/>`);
  svgParts.push(`<rect width="${width}" height="${height}" fill="url(#dots)"/>`);
  svgParts.push(`<rect x="0" y="0" width="6" height="${height}" fill="url(#accentBar)"/>`);
  svgParts.push(`<rect x="0" y="0" width="${width}" height="100" fill="url(#headerFade)"/>`);

  // ===== HEADER =====
  svgParts.push(`<text x="30" y="40" font-family="Inter,Segoe UI,Arial" font-size="18" font-weight="900" fill="#f7c948" letter-spacing="6" filter="url(#glowGold)">FLEXBOT</text>`);
  svgParts.push(`<text x="30" y="75" font-family="Inter,Segoe UI,Arial" font-size="32" font-weight="900" fill="#ffffff" letter-spacing="1">SCALP TRADE</text>`);
  svgParts.push(`<text x="310" y="75" font-family="Inter,Segoe UI,Arial" font-size="32" font-weight="900" fill="rgba(255,255,255,0.5)">${esc(symbol)}</text>`);
  svgParts.push(`<rect x="520" y="55" width="50" height="28" rx="6" fill="rgba(255,255,255,0.08)" stroke="rgba(255,255,255,0.12)" stroke-width="1"/>`);
  svgParts.push(`<text x="545" y="74" text-anchor="middle" dominant-baseline="central" font-family="Inter,Segoe UI,Arial" font-size="14" font-weight="700" fill="rgba(255,255,255,0.6)">${esc(chosenInterval)}</text>`);
  svgParts.push(`<line x1="30" y1="92" x2="${width - 30}" y2="92" stroke="#f7c948" stroke-width="1" stroke-opacity="0.2"/>`);

  // Legend (right side of header)
  let legendX = width - 40;
  for (let li = legendDefs.length - 1; li >= 0; li--) {
    const it = legendDefs[li];
    const tw = it.label.length * 7.5;
    legendX -= tw;
    svgParts.push(`<text x="${legendX}" y="40" font-family="Inter,Segoe UI,Arial" font-size="13" font-weight="600" fill="rgba(255,255,255,0.7)">${esc(it.label)}</text>`);
    legendX -= 18;
    svgParts.push(`<rect x="${legendX}" y="29" width="12" height="12" rx="2" fill="${it.color}" opacity="0.85"/>`);
    legendX -= 16;
  }

  // ===== WIN STREAK BADGE (top-right, fire style) =====
  if (streak >= 2) {
    const flamePath = "M12 2c0 0-4 6-4 10a4 4 0 0 0 8 0c0-4-4-10-4-10z";
    const flameInner = "M12 6c0 0-2 3.5-2 6a2 2 0 0 0 4 0c0-2.5-2-6-2-6z";
    const fireCount = streak >= 5 ? 3 : streak >= 3 ? 2 : 1;
    const label = `${streak} WIN STREAK`;
    const lblW = label.length * 10.5 + 32 + fireCount * 22;
    const stX = Math.max(600, width - lblW - 40);
    const stY = 52;
    const stH = 34;
    svgParts.push(`<rect x="${stX}" y="${stY}" width="${lblW}" height="${stH}" rx="17" fill="rgba(255,77,0,0.2)" stroke="rgba(255,140,0,0.7)" stroke-width="1.5" filter="url(#glowFire)"/>`);
    for (let fi = 0; fi < fireCount; fi++) {
      const fx = stX + 10 + fi * 20;
      const fy = stY + 4;
      svgParts.push(`<g transform="translate(${fx},${fy}) scale(1.08)"><path d="${flamePath}" fill="#ff6600"/><path d="${flameInner}" fill="#ffaa00"/></g>`);
    }
    const textX = stX + 14 + fireCount * 22;
    svgParts.push(`<text x="${textX}" y="${stY + 23}" font-family="Inter,Segoe UI,Arial" font-size="15" font-weight="900" fill="#ff8c00" letter-spacing="1.5">${esc(label)}</text>`);
  }

  // ===== GRID =====
  for (const tick of yTicks) {
    const ty = priceToY(tick);
    if (ty < CT || ty > CB) continue;
    svgParts.push(`<line x1="${CL}" y1="${ty.toFixed(1)}" x2="${CR}" y2="${ty.toFixed(1)}" stroke="rgba(255,255,255,0.04)" stroke-width="1"/>`);
  }
  for (let i = 0; i < labels.length; i++) {
    if (i % xSkip !== 0) continue;
    const cx = CL + (i + 0.5) * (CW / data.length);
    svgParts.push(`<line x1="${cx.toFixed(1)}" y1="${CT}" x2="${cx.toFixed(1)}" y2="${CB}" stroke="rgba(255,255,255,0.03)" stroke-width="1"/>`);
  }

  // ===== CHART CLIPPED GROUP =====
  svgParts.push(`<g clip-path="url(#chartClip)">`);

  // --- Trade level LINES first (behind candles) ---
  for (const lv of levels) {
    const ly = priceToY(lv.price);
    if (ly < CT - 30 || ly > CB + 30) continue;
    const dashAttr = lv.dash ? ` stroke-dasharray="10,6"` : "";
    svgParts.push(`<line x1="${CL}" y1="${ly.toFixed(1)}" x2="${CR}" y2="${ly.toFixed(1)}" stroke="${lv.color}" stroke-width="2"${dashAttr} filter="url(#glowLine)" opacity="0.7"/>`);
  }

  // --- Candlesticks (on top of level lines) ---
  for (let i = 0; i < data.length; i++) {
    const d = data[i];
    const cx = CL + (i + 0.5) * (CW / data.length);
    const yO = priceToY(d.o);
    const yC = priceToY(d.c);
    const yH = priceToY(d.h);
    const yL = priceToY(d.l);
    const bull = d.c >= d.o;
    const bodyTop = Math.min(yO, yC);
    const bodyH = Math.max(1, Math.abs(yO - yC));
    const color = bull ? "#00d4e8" : "#ff4d4d";
    const filterAttr = useGlow ? ` filter="url(#${bull ? "glowCyan" : "glowRed"})"` : "";
    svgParts.push(`<line x1="${cx.toFixed(1)}" y1="${yH.toFixed(1)}" x2="${cx.toFixed(1)}" y2="${yL.toFixed(1)}" stroke="${color}" stroke-width="${wickW}" opacity="0.8"${filterAttr}/>`);
    svgParts.push(`<rect x="${(cx - candleW / 2).toFixed(1)}" y="${bodyTop.toFixed(1)}" width="${candleW}" height="${bodyH.toFixed(1)}" rx="1" fill="${color}" opacity="0.92"${filterAttr}/>`);
  }

  // --- Trade level LABELS (on top of candles) ---
  for (const lv of levels) {
    const ly = priceToY(lv.price);
    if (ly < CT - 30 || ly > CB + 30) continue;
    const lblW = lv.label.length * 9 + 24;
    const lblH = 28;
    let lblX;
    if (lv.type === "tp") { lblX = CR - lblW - 12; }
    else { lblX = CL + 12; }
    const lblY = ly - lblH / 2;
    svgParts.push(`<rect x="${lblX.toFixed(1)}" y="${lblY.toFixed(1)}" width="${lblW.toFixed(1)}" height="${lblH}" rx="6" fill="rgba(14,21,32,0.85)" stroke="${lv.color}" stroke-width="1.5" stroke-opacity="0.6"/>`);
    svgParts.push(`<text x="${(lblX + lblW / 2).toFixed(1)}" y="${(ly + 5).toFixed(1)}" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="13" font-weight="700" fill="${lv.color}">${esc(lv.label)}</text>`);
  }

  svgParts.push(`</g>`); // end chart clip

  // ===== Y-AXIS =====
  for (const tick of yTicks) {
    const ty = priceToY(tick);
    if (ty < CT || ty > CB) continue;
    svgParts.push(`<text x="${CR + 10}" y="${(ty + 4).toFixed(1)}" font-family="Inter,Segoe UI,Arial" font-size="12" fill="rgba(255,255,255,0.4)">${fmt(tick)}</text>`);
  }

  // ===== X-AXIS =====
  for (let i = 0; i < labels.length; i++) {
    if (i % xSkip !== 0) continue;
    const cx = CL + (i + 0.5) * (CW / data.length);
    svgParts.push(`<text x="${cx.toFixed(1)}" y="${CB + 22}" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="11" fill="rgba(255,255,255,0.35)">${esc(labels[i])}</text>`);
  }

  // ===== BOTTOM BAR =====
  svgParts.push(`<rect x="0" y="${height - 50}" width="${width}" height="50" fill="rgba(0,0,0,0.4)"/>`);
  svgParts.push(`<line x1="0" y1="${height - 50}" x2="${width}" y2="${height - 50}" stroke="#f7c948" stroke-width="1" stroke-opacity="0.18"/>`);
  svgParts.push(`<text x="30" y="${height - 18}" font-family="Inter,Segoe UI,Arial" font-size="16" font-weight="900" fill="#f7c948" letter-spacing="5" filter="url(#glowGold)">FLEXBOT</text>`);
  svgParts.push(`<text x="${width - 30}" y="${height - 18}" text-anchor="end" font-family="Inter,Segoe UI,Arial" font-size="13" fill="rgba(255,255,255,0.25)">MT5 · ${esc(chosenInterval)} · LIVE</text>`);

  svgParts.push(`</svg>`);
  const svgString = svgParts.join("\n");

  // Render SVG -> PNG via resvg (already in dependencies)
  const { Resvg } = require("@resvg/resvg-js");
  const resvg = new Resvg(svgString, {
    fitTo: { mode: "width", value: 1280 },
    font: { loadSystemFonts: true },
  });
  let buf = Buffer.from(resvg.render().asPng());

  // JPG conversion if requested
  if (format === "jpg") {
    const { PNG } = require("pngjs");
    const jpegJs = require("jpeg-js");
    const img = PNG.sync.read(buf);
    buf = jpegJs.encode({ data: img.data, width: img.width, height: img.height }, 85).data;
  }

  const mime = format === "jpg" ? "image/jpeg" : "image/png";
  const ext = format === "jpg" ? "jpg" : "png";
  const cacheKey = `${symbol}|${chosenInterval}|${format}`;

  lastChartBuf.set(cacheKey, { buf, tsMs: Date.now(), mime });

  setNoCacheImageHeaders(res, mime, symbol, chosenInterval, ext);
  res.setHeader("X-Chart-Fallback", "0");
  res.setHeader("X-Chart-Interval-Used", chosenInterval);
  res.setHeader("X-Chart-Quality", quality);
  res.setHeader("X-Chart-Count", String(candles.length));
  return res.end(buf);
}

app.get("/chart.png", async (req, res) => {
  try {
    return await renderChart(req, res, "png");
  } catch {
    return res.status(500).send("error");
  }
});

app.get("/chart.jpg", async (req, res) => {
  try {
    return await renderChart(req, res, "jpg");
  } catch {
    return res.status(500).send("error");
  }
});

// Helper: returns a ready-to-send Telegram photo URL + caption (no need to paste the URL in chat)
// Default interval is 1m for signal visibility on Telegram screenshots.
app.get("/chartshare", (req, res) => {
  const symbol = req.query.symbol ? String(req.query.symbol) : "XAUUSD";
  const interval = req.query.interval ? String(req.query.interval) : "1m";
  const limit = req.query.limit ? Number(req.query.limit) : 80;
  const hours = req.query.hours != null ? Number(req.query.hours) : null;

  const entry = req.query.entry != null ? String(req.query.entry) : null;
  const sl = req.query.sl != null ? String(req.query.sl) : null;
  const tp = req.query.tp != null ? String(req.query.tp) : null;

  const t = Date.now();

  const u = new URL("https://flexbot-qpf2.onrender.com/chart.png");
  u.searchParams.set("symbol", symbol);
  if (hours && Number.isFinite(hours) && hours > 0) u.searchParams.set("hours", String(hours));
  else {
    u.searchParams.set("interval", interval);
    u.searchParams.set("limit", String(Number.isFinite(limit) ? limit : 80));
  }

  // enforced size + cache bust
  u.searchParams.set("w", "1080");
  u.searchParams.set("h", "1200");
  u.searchParams.set("t", String(t));

  if (entry) u.searchParams.set("entry", entry);
  if (sl) u.searchParams.set("sl", sl);
  if (tp) u.searchParams.set("tp", tp);

  const caption = hours && Number.isFinite(hours) && hours > 0 ? `${symbol} chart (${hours}h)` : `${symbol} ${interval} chart`;

  return res.json({ ok: true, media: u.toString(), caption });
});

app.get("/ff/red", async (req, res) => {
  try {
    const { currency, events } = await getRedNews(req);
    return res.json({
      ok: true,
      source: "forexfactory_json",
      currency,
      tz: MT5_TZ,
      server_time: formatMt5(Date.now()),
      count: events.length,
      events,
    });
  } catch {
    return res.status(502).json({ ok: false, error: "ff_unavailable" });
  }
});

app.get("/news", async (req, res) => {
  try {
    const { currency, events } = await getRedNews(req);
    return res.json({
      ok: true,
      source: "forexfactory_json",
      currency,
      tz: MT5_TZ,
      server_time: formatMt5(Date.now()),
      count: events.length,
      events,
    });
  } catch {
    return res.status(502).json({ ok: false, error: "ff_unavailable" });
  }
});

// News blackout helper for automations
// GET /news/blackout?currency=USD&impact=high&window_min=15
app.get("/news/blackout", async (req, res) => {
  try {
    const currency = req.query.currency ? String(req.query.currency).toUpperCase() : "USD";
    const impact = req.query.impact ? String(req.query.impact).toLowerCase() : "high";
    const windowMinRaw = req.query.window_min != null ? Number(req.query.window_min) : NEWS_BLACKOUT_MIN_DEFAULT;
    const windowMin = Number.isFinite(windowMinRaw) && windowMinRaw > 0 ? windowMinRaw : NEWS_BLACKOUT_MIN_DEFAULT;

    const all = await getFfEvents();
    let events = all;
    if (impact) events = events.filter((e) => String(e.impact) === impact);
    if (currency) events = events.filter((e) => String(e.currency) === currency);

    const now = Date.now();
    const { blackout, next_event, blackout_end_ms } = computeBlackout(events, now, windowMin);

    return res.json({
      ok: true,
      blackout,
      blackout_end_ms: blackout_end_ms || null,
      window_min: windowMin,
      currency,
      impact,
      server_time: formatMt5(now),
      now_ms: now,
      next_event,
    });
  } catch (e) {
    return res.status(502).json({ ok: false, error: "ff_unavailable" });
  }
});

app.get("/news.txt", async (req, res) => {
  try {
    const { currency, events } = await getRedNews(req);
    const text = formatNewsText(events, currency);
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    return res.send(text);
  } catch {
    return res.status(502).send("ff_unavailable");
  }
});

// ---- Telegram helpers (to remove OpenClaw/LLM from posting) ----
async function tgSendMessage({ chatId, text }) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error("missing_TELEGRAM_BOT_TOKEN");
  if (!chatId) throw new Error("missing_chatId");

  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  const r = await fetchFn(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text }),
  });

  const bodyText = await r.text();
  let json = null;
  try {
    json = JSON.parse(bodyText);
  } catch {
    json = { ok: false, raw: bodyText };
  }
  if (!r.ok || !json?.ok) throw new Error(json?.description || `telegram_http_${r.status}`);
  return json;
}

async function tgEditMessageText({ chatId, messageId, text }) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error("missing_TELEGRAM_BOT_TOKEN");
  if (!chatId) throw new Error("missing_chatId");
  if (!messageId) throw new Error("missing_messageId");

  const url = `https://api.telegram.org/bot${token}/editMessageText`;
  const r = await fetchFn(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, message_id: messageId, text }),
  });

  const bodyText = await r.text();
  let json = null;
  try {
    json = JSON.parse(bodyText);
  } catch {
    json = { ok: false, raw: bodyText };
  }

  if (!r.ok || !json?.ok) {
    // If the message is too old or can't be edited, don't hard-fail the whole close flow.
    const err = json?.description || `telegram_http_${r.status}`;
    const e = new Error(err);
    e.details = json;
    throw e;
  }

  return json;
}

async function tgEditMessageCaption({ chatId, messageId, caption }) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error("missing_TELEGRAM_BOT_TOKEN");
  if (!chatId) throw new Error("missing_chatId");
  if (!messageId) throw new Error("missing_messageId");

  const url = `https://api.telegram.org/bot${token}/editMessageCaption`;
  const r = await fetchFn(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, message_id: messageId, caption }),
  });

  const bodyText = await r.text();
  let json = null;
  try { json = JSON.parse(bodyText); } catch { json = { ok: false, raw: bodyText }; }

  if (!r.ok || !json?.ok) {
    const err = json?.description || `telegram_http_${r.status}`;
    const e = new Error(err);
    e.details = json;
    throw e;
  }
  return json;
}

// --- Telegram inbound (webhook) ---
// Minimal auto-replies in the community group (no FAQ engine).
// Configure:
// - TELEGRAM_BOT_TOKEN
// - TELEGRAM_CHAT_ID (group id, e.g. -100...)
// - PUBLIC_BASE_URL (for webhook set)
// - TELEGRAM_WEBHOOK_SECRET (recommended)
const tgReplyCooldown = new Map(); // key -> lastMs
function tgCooldownOk(key, ms) {
  const now = Date.now();
  const last = tgReplyCooldown.get(key) || 0;
  if (now - last < ms) return false;
  tgReplyCooldown.set(key, now);
  return true;
}

function isWeekendAmsterdam(tsMs = Date.now()) {
  const { weekday } = inAmsterdamParts(tsMs);
  return weekday.startsWith("za") || weekday.startsWith("zo");
}

function buildAutoReply(text, lang = "en") {
  const t = String(text || "").toLowerCase();
  const weekend = isWeekendAmsterdam();
  const isNL = String(lang).toLowerCase().startsWith("nl");

  // Weekend / market closed
  if (weekend && (t.includes("knallen") || t.includes("trade") || t.includes("signaal") || t.includes("open") || t.includes("gaan we") || t.includes("vandaag"))) {
    return "Market is closed (weekend) — Flexbot won't open new trades. We're back on Monday.";
  }

  // Unlock / members
  if (t.includes("unlock") || t.includes("member") || t.includes("members") || t.includes("betaal") || t.includes("paid")) {
    return "For members: DM the bot with /unlock.";
  }

  // EA not trading / disconnected
  if (t.includes("disconnected") || t.includes("geen trades") || t.includes("werkt niet") || t.includes("pakte niet") || t.includes("opent niet")) {
    return "Check the EA banner + Toolbox→Experts. If it says DISCONNECTED: Tools→Options→EA→Allow WebRequest + make sure BaseUrl is correct. Otherwise send a screenshot of Experts + banner.";
  }

  // Greetings
  if (/^(yo|hey|hi|hello)\b/.test(t.trim())) {
    return "Yo — tell me.";
  }

  // Daily stop
  if (t.includes("daily stop") || t.includes("daily") || t.includes("drawdown") || t.includes("dd")) {
    return "See DAILY STOP on the banner? Flexbot stops opening new trades until the next trading day (protection).";
  }

  // News (data-driven; avoids hallucinations)
  // Include both EN + NL keywords so common questions like "is er morgen nieuws?" trigger.
  if (
    t.includes("news") ||
    t.includes("nieuws") ||
    t.includes("rood") ||
    t.includes("red") ||
    t.includes("impact") ||
    t.includes("calendar") ||
    t.includes("kalender")
  ) {
    return "NEWS_CHECK";
  }

  // Myfxbook trophy case
  if (t.includes("myfxbook") || t.includes("fxbook")) {
    return "TROPHY_LIST";
  }

  // Default: no reply
  return null;
}

async function tgSetWebhook() {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error("missing_TELEGRAM_BOT_TOKEN");
  const secret = (process.env.TELEGRAM_WEBHOOK_SECRET || "").trim();
  const base = (process.env.PUBLIC_BASE_URL || BASE_URL).trim().replace(/\/$/, "");
  const hookPath = secret ? `/telegram/webhook/${encodeURIComponent(secret)}` : "/telegram/webhook";
  const url = `${base}${hookPath}`;

  const api = `https://api.telegram.org/bot${token}/setWebhook`;
  const r = await fetchFn(api, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url }),
  });
  const txt = await r.text();
  let json = null;
  try { json = JSON.parse(txt); } catch { json = { ok: false, raw: txt }; }
  return { httpOk: r.ok, json, url };
}

// Call once after deploy: GET /telegram/webhook/set?key=<ADMIN_KEY>
app.get("/telegram/webhook/set", async (req, res) => {
  try {
    const adminKey = (process.env.ADMIN_KEY || "").trim();
    if (adminKey && String(req.query.key || "") !== adminKey) return res.status(401).json({ ok: false, error: "unauthorized" });
    const out = await tgSetWebhook();
    return res.json({ ok: true, ...out });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

async function handleTelegramUpdate(req, res) {
  try {
    const update = req.body || {};
    const msg = update.message || update.edited_message || null;
    if (!msg) return res.json({ ok: true });

    const chatId = String(msg.chat?.id || "");
    const targetChatId = String(process.env.TELEGRAM_CHAT_ID || "");
    if (targetChatId && chatId !== targetChatId) return res.json({ ok: true });

    // ignore other bots
    if (msg.from?.is_bot) return res.json({ ok: true });

    const text = msg.text || msg.caption || "";

    const userId = String(msg.from?.id || "");
    const ownerIds = (process.env.TELEGRAM_OWNER_IDS || "8210317741,1404483922")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const isOwner = ownerIds.includes(userId);

    const t = String(text || "").toLowerCase();
    const wantsTrophy = t.includes("myfxbook") || t.includes("fxbook");

    // Language: English in the configured group, Dutch in DMs/other chats.
    const isGroupTarget = !!targetChatId && chatId === targetChatId;
    const lang = isGroupTarget ? "en" : "nl";

    // Determine auto-reply intent early so we can allow certain keywords without requiring a '?' (boss request)
    const auto = buildAutoReply(text, lang);
    const wantsNews = auto === "NEWS_CHECK";

    // For the owner: reply to ANY message (still with cooldown) so it feels responsive.
    // For others: reply in the target group without requiring an @mention.
    // We still avoid spam by only replying when:
    // - it's a question (contains '?'), OR
    // - it matches an auto-reply intent (keywords like setup/news/myfxbook/etc).
    const isQuestion = String(text).includes("?");
    if (!isOwner && !wantsTrophy && !wantsNews && !auto && !isQuestion) return res.json({ ok: true });

    // Cooldown: per-user and per-group
    if (!tgCooldownOk(`u:${userId}`, isOwner ? 30 * 1000 : 10 * 60 * 1000)) return res.json({ ok: true });
    if (!tgCooldownOk(`g:${chatId}`, 2 * 60 * 1000)) return res.json({ ok: true });

    let reply = auto || (isOwner ? "Yo — tell me." : null);
    if (!reply) return res.json({ ok: true });

    // Trophy case (Myfxbook)
    if (reply === "TROPHY_LIST") {
      try {
        const dir = path.join(__dirname, "state");
        const fp = path.join(dir, "trophies.json");
        let trophies = [];
        try {
          const raw = fs.readFileSync(fp, "utf8");
          const json = JSON.parse(raw);
          trophies = Array.isArray(json?.trophies) ? json.trophies : [];
        } catch {
          trophies = [];
        }

        // Seed with env default if empty
        if (!trophies.length) {
          trophies = [
            {
              title: "FTMO 100K — Phase ✅",
              url: "https://www.myfxbook.com/members/FlexbotAI/flexbot-ftmo-100k-challenge-phase/11935332",
            },
          ];
        }

        const max = 10;
        const lines = ["🏛 FLEXBOT TROPHY CASE (Myfxbook)"];
        trophies.slice(0, max).forEach((x, i) => {
          const title = String(x?.title || `Challenge #${i + 1}`).trim();
          const url = String(x?.url || "").trim().replace(/>+$/, "");
          if (!url) return;
          lines.push(`${i + 1}) ${title}`);
          lines.push(`<${url}>`);
        });
        const caption = lines.join("\n");

        // Send as photo with caption
        const bannerPath = path.join(__dirname, "assets", "trophy_banner.png");
        const buf = fs.existsSync(bannerPath) ? fs.readFileSync(bannerPath) : null;
        if (buf) {
          await tgSendPhoto({ chatId, photo: buf, caption });
          return res.json({ ok: true });
        }

        // Fallback: text only
        await tgSendMessage({ chatId, text: caption });
        return res.json({ ok: true });
      } catch {
        await tgSendMessage({ chatId, text: "Myfxbook list is currently unavailable." });
        return res.json({ ok: true });
      }
    }

    // Owner commands: /trophy add <url> | <title>
    if (isOwner && /^\/trophy\b/i.test(String(text || "").trim())) {
      const raw = String(text || "").trim();
      const mAdd = raw.match(/^\/trophy\s+add\s+([^\s|]+)\s*(?:\|\s*(.+))?$/i);
      const mList = raw.match(/^\/trophy\s+list\b/i);
      if (mAdd) {
        const url = String(mAdd[1] || "").trim().replace(/>+$/, "");
        const title = String(mAdd[2] || "Challenge ✅").trim();
        if (!url.startsWith("http")) {
          await tgSendMessage({ chatId, text: "Usage: /trophy add <link> | <title>" });
          return res.json({ ok: true });
        }
        const dir = path.join(__dirname, "state");
        const fp = path.join(dir, "trophies.json");
        try { fs.mkdirSync(dir, { recursive: true }); } catch {}
        let trophies = [];
        try {
          const raw2 = fs.readFileSync(fp, "utf8");
          const json = JSON.parse(raw2);
          trophies = Array.isArray(json?.trophies) ? json.trophies : [];
        } catch {
          trophies = [];
        }
        trophies.unshift({ title, url });
        trophies = trophies.slice(0, 25);
        try {
          fs.writeFileSync(fp, JSON.stringify({ trophies, updatedAt: new Date().toISOString() }, null, 2), "utf8");
        } catch {}

        await tgSendMessage({ chatId, text: `✅ Added trophy: ${title}\n<${url}>` });
        return res.json({ ok: true });
      }
      if (mList) {
        const dir = path.join(__dirname, "state");
        const fp = path.join(dir, "trophies.json");
        let trophies = [];
        try {
          const raw2 = fs.readFileSync(fp, "utf8");
          const json = JSON.parse(raw2);
          trophies = Array.isArray(json?.trophies) ? json.trophies : [];
        } catch {
          trophies = [];
        }
        if (!trophies.length) {
          await tgSendMessage({ chatId, text: "No trophies saved yet." });
          return res.json({ ok: true });
        }
        const lines = ["🏛 Trophy list:"];
        trophies.slice(0, 20).forEach((x, i) => {
          const title = String(x?.title || `#${i + 1}`).trim();
          const url = String(x?.url || "").trim();
          lines.push(`${i + 1}) ${title} — <${url}>`);
        });
        await tgSendMessage({ chatId, text: lines.join("\n") });
        return res.json({ ok: true });
      }
    }

    // Data-driven news reply (boss format)
    if (reply === "NEWS_CHECK") {
      try {
        const all = await getFfEvents();
        const now = Date.now();
        const curList = String(process.env.NEWS_REPLY_CURRENCIES || "USD")
          .toUpperCase()
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);

        const t = String(text || "").toLowerCase();
        const wantsTomorrow = t.includes("morgen") || t.includes("tomorrow") || t.includes("tmr");

        const fmtDayLabel = (tsMs) => {
          // Example: Friday (Fri 20 Feb)
          const d = new Date(tsMs);
          const full = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Amsterdam", weekday: "long" }).format(d);
          const wd = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Amsterdam", weekday: "short" }).format(d);
          const day = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Amsterdam", day: "2-digit" }).format(d);
          const mon = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Amsterdam", month: "short" }).format(d).replace(".", "");
          return `${full} (${wd} ${day} ${mon})`;
        };

        // YYYY-MM-DD bucket for Europe/Amsterdam
        const amsYmd = (tsMs) => {
          const parts = new Intl.DateTimeFormat("en-CA", {
            timeZone: "Europe/Amsterdam",
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
          }).formatToParts(new Date(tsMs));
          const get = (k) => parts.find((p) => p.type === k)?.value;
          return `${get("year")}-${get("month")}-${get("day")}`;
        };

        const ymdToday = amsYmd(now);
        const ymdTomorrow = amsYmd(now + 24 * 60 * 60 * 1000);

        const hi = all
          .filter((e) => String(e.impact) === "high")
          .filter((e) => (curList.length ? curList.includes(String(e.currency || "").toUpperCase()) : true))
          .filter((e) => Number.isFinite(e.ts))
          .sort((a, b) => a.ts - b.ts);

        let ymdPick = wantsTomorrow ? ymdTomorrow : ymdToday;

        // If user didn't explicitly ask tomorrow, but today has no upcoming HIGH events, fall forward to tomorrow.
        if (!wantsTomorrow) {
          const todayUpcoming = hi.filter((e) => amsYmd(e.ts) === ymdToday && e.ts >= now);
          if (!todayUpcoming.length) ymdPick = ymdTomorrow;
        }

        const list = hi
          .filter((e) => amsYmd(e.ts) === ymdPick)
          .filter((e) => wantsTomorrow ? true : (e.ts >= now - 5 * 60 * 1000))
          .slice(0, 12);

        if (!list.length) {
          reply = `${fmtDayLabel(now)} No 🟥 HIGH news for ${curList.join(", ")} according to the feed.`;
        } else {
          const dayLabel = fmtDayLabel(list[0].ts);

          // Combine same-time events into "A + B + C"
          const byTime = new Map();
          for (const e of list) {
            const time = String(e.mt5_time || "?").trim();
            const cur = String(e.currency || "").toUpperCase().trim();
            const title = String(e.title || e.event || "").trim();
            const key = `${time}__${cur}`;
            const prev = byTime.get(key);
            if (!prev) byTime.set(key, { time, cur, titles: [title].filter(Boolean) });
            else prev.titles.push(title);
          }

          const parts = [dayLabel];
          for (const v of byTime.values()) {
            const joined = v.titles.join(" + ");
            parts.push(`🟥 ${v.time} ${joined} (${v.cur || curList[0] || "USD"})`);
          }
          reply = parts.join(" ");
        }
      } catch {
        reply = "Could not read news feed (temporarily unavailable).";
      }
    }

    await tgSendMessage({ chatId, text: reply });
    return res.json({ ok: true });
  } catch (e) {
    // Always ack webhook to avoid Telegram retry storms
    return res.json({ ok: true, error: String(e?.message || e) });
  }
}

app.post("/telegram/webhook", (req, res, next) => {
  if (typeof req.body === "string") { try { req.body = JSON.parse(req.body); } catch {} }
  next();
}, handleTelegramUpdate);
app.post("/telegram/webhook/:secret", (req, res, next) => {
  if (typeof req.body === "string") { try { req.body = JSON.parse(req.body); } catch {} }
  next();
}, (req, res) => {
  const secret = String(req.params.secret || "");
  const expected = (process.env.TELEGRAM_WEBHOOK_SECRET || "").trim();
  if (expected && secret !== expected) return res.status(401).json({ ok: false });
  return handleTelegramUpdate(req, res);
});

// Cache voor supportvragen
const supportCache = new Map();

async function supportAnswerSupportQuestion(question) {
  if(supportCache.has(question)) {
    return supportCache.get(question);
  }
  // Vraag GPT indien niet in cache.
  const answer = await fetchFn(`https://api.openai.com/v1/chat/completions`, {
    method: "POST",
    headers: { "Authorization": `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "openai/gpt-5.2",
      messages: [
        { role: "system", content: "You are Flexbot's support assistant in a Telegram trading group. Always reply in English. Keep answers short (1-2 sentences max). You help with questions about the Flexbot gold (XAUUSD) trading EA, MetaTrader 5 setup, and trading in general." },
        { role: "user", content: question }
      ],
      max_tokens: 60,
    }),
  });
  const text = answer?.choices?.[0]?.message?.content || "(No answer)";
  supportCache.set(question, text);
  return text;
}

// Gebruik supportAnswerSupportQuestion(question) in je support handler

async function tgSendPhoto({ chatId, photo, caption }) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error("missing_TELEGRAM_BOT_TOKEN");
  if (!chatId) throw new Error("missing_chatId");

  const url = `https://api.telegram.org/bot${token}/sendPhoto`;

  // Telegram sendPhoto supports:
  // - photo as file_id / URL (JSON)
  // - photo as multipart/form-data upload (Buffer/Uint8Array)
  const isBinary =
    (typeof Buffer !== "undefined" && Buffer.isBuffer(photo)) ||
    photo instanceof Uint8Array;

  let r;
  if (isBinary) {
    const form = new FormData();
    form.append("chat_id", String(chatId));
    if (caption) form.append("caption", String(caption));

    const buf = Buffer.isBuffer(photo) ? photo : Buffer.from(photo);
    const blob = new Blob([buf], { type: "image/png" });
    form.append("photo", blob, "closed.png");

    r = await fetchFn(url, { method: "POST", body: form });
  } else {
    r = await fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, photo, caption }),
    });
  }

  const text = await r.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { ok: false, raw: text };
  }

  if (!r.ok || !json?.ok) {
    const err = json?.description || json?.error || `telegram_http_${r.status}`;
    const e = new Error(err);
    e.details = json;
    throw e;
  }

  return json;
}

async function tgSendVideo({ chatId, video, caption }) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error("missing_TELEGRAM_BOT_TOKEN");
  if (!chatId) throw new Error("missing_chatId");

  const url = `https://api.telegram.org/bot${token}/sendVideo`;

  // Telegram sendVideo supports:
  // - video as file_id / URL (JSON)
  // - video as multipart/form-data upload (Buffer/Uint8Array)
  const isBinary =
    (typeof Buffer !== "undefined" && Buffer.isBuffer(video)) ||
    video instanceof Uint8Array;

  let r;
  if (isBinary) {
    const form = new FormData();
    form.append("chat_id", String(chatId));
    if (caption) form.append("caption", String(caption));

    const buf = Buffer.isBuffer(video) ? video : Buffer.from(video);
    const blob = new Blob([buf], { type: "video/mp4" });
    form.append("video", blob, "streak_tp2.mp4");

    r = await fetchFn(url, { method: "POST", body: form });
  } else {
    r = await fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, video, caption }),
    });
  }

  const text = await r.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { ok: false, raw: text };
  }

  if (!r.ok || !json?.ok) {
    const err = json?.description || json?.error || `telegram_http_${r.status}`;
    const e = new Error(err);
    e.details = json;
    throw e;
  }

  return json;
}

async function fetchJson(url, timeoutMs) {
  const opts = {};
  if (timeoutMs) {
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), timeoutMs);
    opts.signal = ctrl.signal;
  }
  const r = await fetchFn(url, opts);
  if (!r.ok) {
    const text = await r.text().catch(() => "");
    throw new Error(`http_${r.status}: ${text}`);
  }
  return r.json();
}

// Builds the live PnL block: progress bar between SL and TP, current price,
// trade age, and last-updated timestamp. Returns null if any required field
// is missing or invalid (caller skips the block in that case).
function buildLivePnlBlock({ direction, sl, tp, currentPrice, openedAtMs, entry }) {
  const slN = Number(sl);
  const tpN = Number(tp);
  const cur = Number(currentPrice);
  const dir = String(direction || "").toUpperCase();
  if (!Number.isFinite(slN) || !Number.isFinite(tpN) || !Number.isFinite(cur)) return null;
  if (slN === tpN) return null;
  if (dir !== "BUY" && dir !== "SELL") return null;

  // Progress 0..1 along SL→TP axis (clamped). For BUY: SL<TP. For SELL: SL>TP.
  const lo = dir === "BUY" ? slN : tpN;
  const hi = dir === "BUY" ? tpN : slN;
  const ratioRaw = (cur - lo) / (hi - lo);
  const ratio = Math.max(0, Math.min(1, ratioRaw));
  const progressFromSl = dir === "BUY" ? ratio : 1 - ratio;
  const pctSl = Math.round(progressFromSl * 100);

  // Bar with two markers: 📍 = entry, 🔴/🔵 = current price.
  // Cursor color reflects PnL vs entry (blue = in profit, red = in loss).
  //   🛑━━📍━━🔴━━━━━━🎯 24%
  // If markers collide we show the cursor (more dynamic info).
  const BAR_LEN = 12;
  const entryN = Number(entry);

  const cursorIdx = Math.max(0, Math.min(BAR_LEN, Math.round(progressFromSl * BAR_LEN)));

  let entryIdx = -1;
  if (Number.isFinite(entryN)) {
    const entryRatioRaw = (entryN - lo) / (hi - lo);
    const entryRatio = Math.max(0, Math.min(1, entryRatioRaw));
    const entryProgressFromSl = dir === "BUY" ? entryRatio : 1 - entryRatio;
    entryIdx = Math.max(0, Math.min(BAR_LEN, Math.round(entryProgressFromSl * BAR_LEN)));
  }

  // Cursor color: in profit (cur past entry toward TP) = green, otherwise red.
  let cursorMarker = "🔴";
  if (Number.isFinite(entryN)) {
    const inProfit = dir === "BUY" ? cur > entryN : cur < entryN;
    cursorMarker = inProfit ? "🔵" : "🔴";
  } else {
    cursorMarker = progressFromSl >= 0.5 ? "🔵" : "🔴";
  }

  let bar = "🛑";
  for (let i = 0; i <= BAR_LEN; i++) {
    if (i === cursorIdx) bar += cursorMarker;
    else if (i === entryIdx) bar += "📍";
    else bar += "━";
  }
  bar += "🎯";
  const barLine = `${bar} ${pctSl}%`;

  const live = `📊 Now: ${cur.toFixed(2)}`;

  let ageStr = "";
  if (Number.isFinite(Number(openedAtMs))) {
    const ageMs = Date.now() - Number(openedAtMs);
    const mins = Math.max(0, Math.floor(ageMs / 60000));
    if (mins < 60) ageStr = ` · open ${mins}m`;
    else ageStr = ` · open ${Math.floor(mins / 60)}h${mins % 60}m`;
  }
  const updUtc = new Date().toISOString().slice(11, 19);

  return barLine + "\n" + live + ageStr + ` · upd ${updUtc} UTC`;
}

function formatSignalCaption({ id, symbol, direction, comment, live }) {
  const sym = String(symbol || "").toUpperCase();
  const dir = String(direction || "").toUpperCase();

  // Public group teaser caption (NO entry/SL/TP)
  const kind = String(comment || "").toLowerCase().includes("scalp") ? "SCALP" : "SETUP";

  const ref = String(id || "");
  const shortRef = ref ? ref.slice(-8) : "";

  const liveBlock = live ? buildLivePnlBlock(live) : null;

  return (
    `🚨 LIVE SIGNAL OPEN${shortRef ? ` (Ref ${shortRef})` : ""}\n` +
    `${kind}: ${sym} ${dir}\n` +
    `\n` +
    `🚀 Start Flexbot: www.fxflexbot.com\n` +
    (liveBlock ? `\n${liveBlock}\n` : "\n") +
    `❗ Not Financial Advice.`
  );
}

// Mascot variants
// - WIN: random pick from assets/mascot_win*.(png|jpg|jpeg|webp)
// - LOSS: random pick from assets/mascot_loss*.(png|jpg|jpeg|webp)
// - Fallback: assets/mascot.jpg (legacy)
let _mascotCache = null;
function _guessMimeByExt(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".webp") return "image/webp";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  return "application/octet-stream";
}
function _loadMascotCache() {
  if (_mascotCache) return _mascotCache;
  const dir = path.join(__dirname, "assets");
  let files = [];
  try {
    files = fs.readdirSync(dir);
  } catch {
    files = [];
  }

  const isImage = (f) => /\.(png|jpg|jpeg|webp)$/i.test(f);
  const isTransparentPreferred = (f) => /\.(png|webp)$/i.test(f);

  // Prefer transparent formats (png/webp). Only fall back to jpg/jpeg if no transparent variants exist.
  // Keep ordering stable so round-robin rotation is deterministic.
  // Boss: use the new "custom" win set if present.
  let win = files.filter((f) => isImage(f) && /^mascot_win/i.test(f));
  const winCustom = win.filter((f) => /^mascot_win_custom/i.test(f));
  if (winCustom.length) win = winCustom;
  const winT = win.filter(isTransparentPreferred);
  if (winT.length) win = winT;
  win = win.map((f) => path.join(dir, f)).sort((a, b) => a.localeCompare(b));

  let loss = files.filter((f) => isImage(f) && /^mascot_loss/i.test(f));
  const lossT = loss.filter(isTransparentPreferred);
  if (lossT.length) loss = lossT;
  loss = loss.map((f) => path.join(dir, f)).sort((a, b) => a.localeCompare(b));
  const legacyPng = path.join(dir, "mascot.png");
  const legacyJpg = path.join(dir, "mascot.jpg");

  // Optional: if present, ALWAYS use this transparent loss mascot on losses
  // (Boss request: always show the astronaut overlay on loss cards)
  const forceLossPng = path.join(dir, "mascot_loss_force.png");

  _mascotCache = { win, loss, legacyPng, legacyJpg, forceLossPng };
  return _mascotCache;
}
let _lastMascotPick = { win: null, loss: null };

// Round-robin mascot rotation (WIN only), persisted in /state so it survives restarts.
function _mascotRrStatePath(key) {
  return path.join(__dirname, "state", `mascot-rr-${String(key || "default")}.json`);
}
function _pickRoundRobin(pool, key) {
  if (!Array.isArray(pool) || pool.length === 0) return null;

  // Use random pick instead of round-robin to avoid repeats after Render deploys
  // (state file is lost on each deploy, causing index to reset to 0 every time)
  const fp = _mascotRrStatePath(key);
  const st = readJsonFileSafe(fp, { last: null });

  let idx = Math.floor(Math.random() * pool.length);
  let chosen = pool[idx];

  // Avoid consecutive repeats
  if (pool.length > 1 && st?.last && path.basename(chosen) === path.basename(String(st.last))) {
    idx = (idx + 1) % pool.length;
    chosen = pool[idx];
  }

  writeJsonFileSafe(fp, { last: chosen, updatedAtMs: Date.now() });
  return chosen;
}

function getMascotPick({ outcome, result }) {
  const cache = _loadMascotCache();

  // Determine win/loss using the same logic as the card colors
  const outcomeStr = String(outcome || "").toLowerCase();
  const resultStr = String(result || "").trim();
  const isWin = outcomeStr.includes("tp") || (resultStr && !resultStr.startsWith("-"));

  // Boss request: always use the dedicated loss overlay if it exists.
  if (!isWin && cache.forceLossPng && fs.existsSync(cache.forceLossPng)) {
    try {
      const buf = fs.readFileSync(cache.forceLossPng);
      const mime = _guessMimeByExt(cache.forceLossPng);
      return { dataUri: `data:${mime};base64,${buf.toString("base64")}`, filePath: cache.forceLossPng, fileName: path.basename(cache.forceLossPng), isWin };
    } catch {
      // fall through to normal pool
    }
  }

  let pool = isWin ? cache.win : cache.loss;
  const key = isWin ? "win" : "loss";

  if (!pool || pool.length === 0) {
    // Fallback to legacy mascot.png (preferred, supports transparency), else mascot.jpg
    const fb = fs.existsSync(cache.legacyPng) ? cache.legacyPng : cache.legacyJpg;
    pool = [fb];
  }

  let chosen = pool[0];
  try {
    if (pool.length <= 1) {
      chosen = pool[0];
    } else if (isWin) {
      // Optional: force a specific WIN mascot (used for deterministic local previews).
      // Accepts either a basename (e.g. mascot_win_custom4.png) or full path.
      const forced = String(process?.env?.FLEXBOT_FORCE_WIN_MASCOT || "").trim();
      const forcedBase = forced ? path.basename(forced) : "";
      const forcedPick = forced ? (pool.find((p) => p === forced || path.basename(p) === forcedBase) || null) : null;

      if (forcedPick) {
        chosen = forcedPick;
      } else {
        // Boss request: WIN mascot must rotate round-robin (no random, no repeats).
        const rr = _pickRoundRobin(pool, "win");
        chosen = rr || pool[0];
      }
    } else {
      // Loss: keep random, but avoid repeating the same image twice in a row.
      const last = _lastMascotPick[key];
      let attempt = 0;
      do {
        chosen = pool[crypto.randomInt(0, pool.length)];
        attempt++;
      } while (chosen === last && attempt < 6);
      _lastMascotPick[key] = chosen;
    }
  } catch {
    chosen = pool[0];
  }

  try {
    const buf = fs.readFileSync(chosen);
    const mime = _guessMimeByExt(chosen);
    return { dataUri: `data:${mime};base64,${buf.toString("base64")}`, filePath: chosen, fileName: path.basename(chosen), isWin };
  } catch {
    return { dataUri: null, filePath: null, fileName: null, isWin };
  }
}

// Back-compat helper
function getMascotDataUri({ outcome, result }) {
  return getMascotPick({ outcome, result })?.dataUri || null;
}

function clamp(n, a, b) { return Math.max(a, Math.min(b, n)); }
function fitFontByChars(text, base, min, targetChars) {
  const len = String(text || "").length;
  if (len <= targetChars) return base;
  const ratio = targetChars / Math.max(1, len);
  return clamp(Math.floor(base * ratio), min, base);
}
function chunkString(s, n) {
  const str = String(s || "");
  const out = [];
  for (let i = 0; i < str.length; i += n) out.push(str.slice(i, i + n));
  return out;
}

function fmtTsISO(ts = new Date()) { return ts.toISOString().slice(0, 19).replace("T", " "); }

function createClosedCardSvgV1({ id, symbol, direction, outcome, result, entry, sl, tp }) {
  const W = 1080;
  const H = 1080;

  const sym = String(symbol || "").toUpperCase();
  const dir = String(direction || "").toUpperCase();

  const tpList = Array.isArray(tp) ? tp : [];
  const tp1 = tpList.length ? tpList[0] : null;

  const outcomeStr = outcome || "-";
  const resultStr = result || "-";

  const isTp = String(outcomeStr).toLowerCase().includes("tp");
  const isSl = String(outcomeStr).toLowerCase().includes("sl");

  const accent = "#7c3aed";
  const outcomeColor = isTp ? "#22c55e" : (isSl ? "#ff4d4d" : "#f59e0b");

  // Match the reference: positive numbers show without '+'
  const rawNum = Number(String(resultStr).replace(/[^0-9.+-]/g, ""));
  const prettyNum = Number.isFinite(rawNum) ? Math.abs(rawNum).toFixed(2) : null;
  // Keep original reference format: big result lives inside the levels panel
  const resultBig = prettyNum ? `${prettyNum} USD` : String(resultStr);
  const resultBigFont = fitFontByChars(resultBig, 66, 46, 12);
  const resultColor = (String(resultStr).trim().startsWith("-") || isSl) ? "#ff4d4d" : "#22c55e";

  // Full-body mascot (best effort: we reuse the existing mascot data uri)
  const mascotDataUri = getMascotDataUri({ outcome: outcomeStr, result: resultStr });

  const ref8 = String(id || "").slice(-8);
  const ts = new Date().toISOString().slice(0, 19).replace("T", " ");

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<defs>
  <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="#06010f"/>
    <stop offset="0.55" stop-color="#13052a"/>
    <stop offset="1" stop-color="#040006"/>
  </linearGradient>

  <radialGradient id="nebula" cx="55%" cy="35%" r="75%">
    <stop offset="0" stop-color="#a855f7" stop-opacity="0.35"/>
    <stop offset="0.45" stop-color="#7c3aed" stop-opacity="0.22"/>
    <stop offset="1" stop-color="#000" stop-opacity="0"/>
  </radialGradient>

  <radialGradient id="ring" cx="50%" cy="50%" r="60%">
    <stop offset="0" stop-color="#c084fc" stop-opacity="0.15"/>
    <stop offset="0.7" stop-color="#7c3aed" stop-opacity="0.65"/>
    <stop offset="1" stop-color="#7c3aed" stop-opacity="0"/>
  </radialGradient>

  <filter id="shadow" x="-50%" y="-50%" width="200%" height="200%">
    <feDropShadow dx="0" dy="18" stdDeviation="22" flood-color="#000" flood-opacity="0.65"/>
  </filter>

  <filter id="softGlow" x="-50%" y="-50%" width="200%" height="200%">
    <feGaussianBlur stdDeviation="10" result="b"/>
    <feColorMatrix in="b" type="matrix" values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 0.38 0" result="g"/>
    <feMerge><feMergeNode in="g"/><feMergeNode in="SourceGraphic"/></feMerge>
  </filter>

  <linearGradient id="panel" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="rgba(255,255,255,0.06)"/>
    <stop offset="1" stop-color="rgba(255,255,255,0.03)"/>
  </linearGradient>
</defs>

<!-- Background -->
<rect width="${W}" height="${H}" fill="url(#bg)"/>
<rect width="${W}" height="${H}" fill="url(#nebula)"/>

<!-- Outer frame -->
<rect x="42" y="42" width="996" height="996" rx="54" fill="rgba(255,255,255,0.02)" stroke="rgba(255,255,255,0.14)" stroke-width="2"/>

<!-- Header strip (TRADE CLOSED) -->
<path d="M140 88 H940 L900 128 H180 Z" fill="rgba(124,58,237,0.14)" stroke="rgba(124,58,237,0.35)" stroke-width="2"/>
<text x="540" y="118" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="38" fill="rgba(255,255,255,0.82)" letter-spacing="6">TRADE CLOSED</text>

<!-- Left ring -->
<circle cx="310" cy="500" r="265" fill="url(#ring)"/>
<circle cx="310" cy="500" r="240" fill="rgba(124,58,237,0.12)" stroke="rgba(192,132,252,0.55)" stroke-width="6"/>

<!-- Mascot (full body best-effort) -->
${mascotDataUri ? `<g filter="url(#shadow)">
  <image x="130" y="260" width="360" height="520" href="${mascotDataUri}" preserveAspectRatio="xMidYMid meet"/>
</g>` : ``}

<!-- Right titles -->
<text x="560" y="245" font-family="Inter,Segoe UI,Arial" font-size="30" fill="rgba(255,255,255,0.70)" letter-spacing="4">FLEXBOT</text>
<text x="560" y="300" font-family="Inter,Segoe UI,Arial" font-size="42" fill="#fff" font-weight="800">${sym} ${dir}</text>
<text x="560" y="350" font-family="Inter,Segoe UI,Arial" font-size="30" fill="rgba(255,255,255,0.70)">Outcome: <tspan fill="${outcomeColor}" font-weight="800">${outcomeStr}</tspan></text>

<!-- Big result (inside the levels panel, like reference) -->

<!-- Levels panel -->
<g filter="url(#shadow)">
  <rect x="560" y="430" width="440" height="400" rx="26" fill="url(#panel)" stroke="rgba(255,255,255,0.14)"/>

  <line x1="560" y1="520" x2="1000" y2="520" stroke="rgba(255,255,255,0.10)"/>
  <line x1="560" y1="610" x2="1000" y2="610" stroke="rgba(255,255,255,0.10)"/>
  <line x1="560" y1="700" x2="1000" y2="700" stroke="rgba(255,255,255,0.10)"/>

  <text x="610" y="495" font-family="Inter,Segoe UI,Arial" font-size="34" fill="rgba(255,255,255,0.70)">Entry</text>
  <text x="970" y="495" text-anchor="end" font-family="Inter,Segoe UI,Arial" font-size="34" fill="#fff" font-weight="800">${entry ?? "market"}</text>

  <text x="610" y="585" font-family="Inter,Segoe UI,Arial" font-size="34" fill="rgba(255,255,255,0.70)">SL</text>
  <text x="970" y="585" text-anchor="end" font-family="Inter,Segoe UI,Arial" font-size="34" fill="#fff" font-weight="800">${sl ?? "-"}</text>

  <text x="610" y="675" font-family="Inter,Segoe UI,Arial" font-size="34" fill="rgba(255,255,255,0.70)">TP</text>
  <text x="970" y="675" text-anchor="end" font-family="Inter,Segoe UI,Arial" font-size="34" fill="#fff" font-weight="800">${tp1 ?? "-"}</text>

  <text x="600" y="790" font-family="Inter,Segoe UI,Arial" font-size="${resultBigFont}" fill="${resultColor}" font-weight="900" filter="url(#softGlow)" textLength="340" lengthAdjust="spacingAndGlyphs">${resultBig}</text>
</g>

</svg>`;
}

// V3 card (premium refresh)
function createClosedCardSvgV3({ id, symbol, direction, outcome, result, entry, sl, tp }) {
  const fmtLevel = (v) => {
    if (v == null) return "-";
    if (typeof v === "string") return v;
    const n = Number(v);
    if (!Number.isFinite(n)) return "-";
    // XAUUSD formatting: 2 decimals.
    return n.toFixed(2);
  };
  // Premium Glass V4 (clean, minimal)
  const W = 1080;
  const H = 1080;

  // Optional: use Boss-provided LOSS template background (exact look)
  const lossTplPath = path.join(__dirname, "assets", "loss_card_template.png");
  const lossTplDataUri = (() => {
    try {
      if (!fs.existsSync(lossTplPath)) return null;
      const buf = fs.readFileSync(lossTplPath);
      return `data:image/png;base64,${buf.toString("base64")}`;
    } catch {
      return null;
    }
  })();

  const sym = String(symbol || "").toUpperCase();
  const dir = String(direction || "").toUpperCase();

  const tpList = Array.isArray(tp) ? tp : [];
  const tp1 = tpList.length ? tpList[0] : (tp ?? null);

  const outcomeStr = outcome || "-";
  const resultStr = result || "-";

  // Determine win/loss by ACTUAL P/L sign, not by SL/TP label — a stop that was
  // moved above entry (BUY) and got hit is still a profitable trade.
  const rawNum = Number(String(resultStr).replace(/[^0-9.+-]/g, ""));
  const hasResultNum = Number.isFinite(rawNum);
  const prettyNum = hasResultNum ? Math.abs(rawNum).toFixed(2) : null;
  const isNeg = hasResultNum
    ? rawNum < 0
    : (String(resultStr).trim().startsWith("-") || String(outcomeStr).toLowerCase().includes("sl"));
  const pnlColor = isNeg ? "#ff4d4d" : "#22c55e";

  // Outcome badge color: green if P/L is positive (even on SL-trigger), red if negative.
  // Falls back to SL/TP label only when no numeric result is available.
  const isTp = String(outcomeStr).toLowerCase().includes("tp");
  const isSl = String(outcomeStr).toLowerCase().includes("sl");
  const outcomeColor = hasResultNum
    ? (isNeg ? "#ff4d4d" : "#22c55e")
    : (isTp ? "#22c55e" : (isSl ? "#ff4d4d" : "#f59e0b"));

  const resultBig = prettyNum ? `${prettyNum} USD` : String(resultStr);
  const resultBigFont = fitFontByChars(resultBig, 74, 48, 12);

  // Mascot: on losses we still want to show the dedicated loss overlay if configured.
  const mascotPick = getMascotPick({ outcome: outcomeStr, result: resultStr });
  const mascotDataUri = mascotPick?.dataUri || null;
  const mascotName = String(mascotPick?.fileName || "");

  const ref8 = (String(id || "").slice(-8) || "--------");
  const ts = fmtTsISO(new Date());

  // Layout constants
  const pad = 56;
  const ringCx = 300;
  const ringCy = 760;

  // Default mascot placement (fallback)
  let mascotX = -160;
  let mascotY = 400;
  let mascotW = 840;
  let mascotH = 940;

  // Per-file overrides: tweak each mascot independently (offset + scale).
  // Add entries like: "mascot_win_custom8.png": { x:-180, y:420, w:820, h:920 }
  const mascotOverrides = {
    // win
    "mascot_win_custom1.png": { x: -125, w: 900, h: 1000 },
    // Custom2: slightly smaller + boost whites.
    "mascot_win_custom2.png": { x: -60, w: 660, h: 760, filter: "boost" },

    // Custom4: a bit smaller
    "mascot_win_custom4.png": { x: -100, y: 480, w: 680, h: 780 },

    // Custom5: move up
    "mascot_win_custom5.png": { y: -200 },

    // Custom6: move further left + slightly smaller so it never covers the title block
    "mascot_win_custom6.png": { x: 40, y: 520, w: 600, h: 680 },

    // Custom7: a bit more to the right + smaller
    "mascot_win_custom7.png": { x: 0, y: 430, w: 580, h: 680 },

    // Custom9: move right
    "mascot_win_custom9.png": { x: -120 },

    // Custom10: smaller
    "mascot_win_custom10.png": { x: -100, w: 720, h: 820 },

    // Custom11: soldier astronaut
    "mascot_win_custom11.png": { x: -100, y: 360 },

    // Custom12: champagne astronaut
    "mascot_win_custom12.png": { x: -15, y: 390, w: 640, h: 740 },

    // Custom13: trophy astronaut
    "mascot_win_custom13.png": { x: -25, y: 360, w: 660, h: 760 },

    // Custom14: cash astronaut (same placement as custom13)
    "mascot_win_custom14.png": { x: -25, y: 360, w: 660, h: 760 },

    // Custom15: burning cash astronaut (same placement as custom13)
    "mascot_win_custom15.png": { x: -25, y: 360, w: 660, h: 760 },

    // Custom16: gun astronaut (same placement as custom13)
    "mascot_win_custom16.png": { x: -25, y: 360, w: 660, h: 760 },

    // loss
    // Match the reference screenshot: smaller mascot bottom-left
    "mascot_loss_force.png": { x: 40, y: 520, w: 560, h: 560 },
  };
  const ov = mascotOverrides[mascotName];
  let mascotFilter = null;
  if (ov) {
    if (ov.x != null) mascotX = Number(ov.x);
    if (ov.y != null) mascotY = Number(ov.y);
    if (ov.w != null) mascotW = Number(ov.w);
    if (ov.h != null) mascotH = Number(ov.h);
    if (ov.filter != null) mascotFilter = String(ov.filter);
  }

  const mascotFilterAttr = mascotFilter === "boost" ? "url(#mascotBoost)" : null;

  // Layout
  const panelX = 560;
  const panelY = 310; // moved down (Boss request)
  const panelW = 480;
  const panelH = 450;

  const pnlSign = isNeg ? "-" : "+";
  const pnlDisplay = prettyNum ? `${pnlSign}${resultBig}` : resultBig;
  const pnlFs = Math.min(resultBigFont, Math.max(28, Math.floor((panelW - 88) / (pnlDisplay.length * 0.60))));
  const badgeW = Math.max(110, outcomeStr.length * 24 + 44);
  const badgeCenterX = 80 + Math.round(badgeW / 2);
  const symDirText = `${sym} ${dir}`;
  const symDirFs = Math.min(68, Math.max(36, Math.floor((panelX - 80 - 20) / (symDirText.length * 0.70))));

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<defs>
  <linearGradient id="bgGrad" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#0e1520"/>
    <stop offset="1" stop-color="#080b14"/>
  </linearGradient>
  <linearGradient id="accentBar" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#f7c948"/>
    <stop offset="0.5" stop-color="#e6b820"/>
    <stop offset="1" stop-color="#c9960c"/>
  </linearGradient>
  <linearGradient id="headerFade" x1="0" y1="0" x2="1" y2="0">
    <stop offset="0" stop-color="#1a1508"/>
    <stop offset="0.5" stop-color="#111620" stop-opacity="0.7"/>
    <stop offset="1" stop-color="#080b14" stop-opacity="0"/>
  </linearGradient>
  <linearGradient id="glassPanel" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="rgba(255,255,255,0.07)"/>
    <stop offset="1" stop-color="rgba(255,255,255,0.02)"/>
  </linearGradient>
  <linearGradient id="goldBorder" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#f7c948" stop-opacity="0.5"/>
    <stop offset="1" stop-color="#c9960c" stop-opacity="0.15"/>
  </linearGradient>
  <pattern id="dots" x="0" y="0" width="32" height="32" patternUnits="userSpaceOnUse">
    <circle cx="16" cy="16" r="1.5" fill="rgba(255,255,255,0.06)"/>
  </pattern>
  <filter id="glowGold" x="-30%" y="-50%" width="160%" height="200%">
    <feGaussianBlur stdDeviation="8" result="b"/>
    <feColorMatrix in="b" type="matrix" values="2.5 1.5 0 0 0  1.5 1 0 0 0  0 0 0 0 0  0 0 0 0.65 0" result="g"/>
    <feMerge><feMergeNode in="g"/><feMergeNode in="SourceGraphic"/></feMerge>
  </filter>
  <filter id="glowGreen" x="-30%" y="-50%" width="160%" height="200%">
    <feGaussianBlur stdDeviation="10" result="b"/>
    <feColorMatrix in="b" type="matrix" values="0 0 0 0 0.1  0 3 0 0 0.4  0 0 0 0 0.15  0 0 0 0.6 0" result="g"/>
    <feMerge><feMergeNode in="g"/><feMergeNode in="SourceGraphic"/></feMerge>
  </filter>
  <filter id="glowRed" x="-30%" y="-50%" width="160%" height="200%">
    <feGaussianBlur stdDeviation="10" result="b"/>
    <feColorMatrix in="b" type="matrix" values="3 0 0 0 0.4  0 0 0 0 0.05  0 0 0 0 0.05  0 0 0 0.6 0" result="g"/>
    <feMerge><feMergeNode in="g"/><feMergeNode in="SourceGraphic"/></feMerge>
  </filter>
  <filter id="shadow" x="-50%" y="-50%" width="200%" height="200%">
    <feDropShadow dx="0" dy="18" stdDeviation="22" flood-color="#000" flood-opacity="0.65"/>
  </filter>
  <filter id="mascotBoost" color-interpolation-filters="sRGB">
    <feComponentTransfer>
      <feFuncR type="gamma" amplitude="1" exponent="0.92" offset="0"/>
      <feFuncG type="gamma" amplitude="1" exponent="0.92" offset="0"/>
      <feFuncB type="gamma" amplitude="1" exponent="0.92" offset="0"/>
    </feComponentTransfer>
  </filter>
</defs>

<!-- Background -->
<rect width="${W}" height="${H}" fill="url(#bgGrad)"/>
<rect width="${W}" height="${H}" fill="url(#dots)"/>

<!-- Left gold accent bar -->
<rect x="0" y="0" width="8" height="${H}" fill="url(#accentBar)"/>

<!-- Header glow strip -->
<rect x="0" y="0" width="${W}" height="200" fill="url(#headerFade)"/>

<!-- FLEXBOT gold -->
<text x="80" y="88" font-family="Inter,Segoe UI,Arial" font-size="30" font-weight="900" fill="#f7c948" letter-spacing="8" filter="url(#glowGold)">FLEXBOT</text>
<!-- TRADE CLOSED -->
<text x="80" y="156" font-family="Inter,Segoe UI,Arial" font-size="62" font-weight="900" fill="#ffffff" letter-spacing="2">TRADE CLOSED</text>
<!-- Gold divider -->
<line x1="80" y1="184" x2="${W - 60}" y2="184" stroke="#f7c948" stroke-width="1.5" stroke-opacity="0.3"/>

<!-- Symbol + Direction -->
<text x="80" y="270" font-family="Inter,Segoe UI,Arial" font-size="${symDirFs}" font-weight="900" fill="#ffffff">${sym} <tspan fill="rgba(255,255,255,0.70)">${dir}</tspan></text>

<!-- Outcome badge -->
<rect x="80" y="290" width="${badgeW}" height="50" rx="25" fill="${isTp ? "rgba(34,197,94,0.15)" : (isSl ? "rgba(255,77,77,0.15)" : "rgba(245,158,11,0.15)")}"/>
<rect x="80" y="290" width="${badgeW}" height="50" rx="25" fill="none" stroke="${outcomeColor}" stroke-width="1.5"/>
<text x="${badgeCenterX}" y="322" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="26" font-weight="700" fill="${outcomeColor}">${outcomeStr}</text>

<!-- Left mascot -->
${mascotDataUri ? `<g filter="url(#shadow)">
  <image x="${mascotX}" y="${mascotY}" width="${mascotW}" height="${mascotH}" href="${mascotDataUri}" preserveAspectRatio="xMidYMid meet" ${mascotFilterAttr ? `filter="${mascotFilterAttr}"` : ``}/>
</g>` : ``}

<!-- Levels panel (right) -->
<g filter="url(#shadow)">
  <rect x="${panelX}" y="${panelY}" width="${panelW}" height="${panelH}" rx="22" fill="url(#glassPanel)" stroke="url(#goldBorder)" stroke-width="1.5"/>

  <line x1="${panelX + 28}" y1="${panelY + 100}" x2="${panelX + panelW - 28}" y2="${panelY + 100}" stroke="rgba(255,255,255,0.08)"/>
  <text x="${panelX + 44}" y="${panelY + 66}" font-family="Inter,Segoe UI,Arial" font-size="27" fill="rgba(255,255,255,0.50)" letter-spacing="1">Entry</text>
  <text x="${panelX + panelW - 44}" y="${panelY + 66}" text-anchor="end" font-family="Inter,Segoe UI,Arial" font-size="36" fill="#ffffff" font-weight="700">${entry === "market" ? "market" : fmtLevel(entry)}</text>

  <line x1="${panelX + 28}" y1="${panelY + 195}" x2="${panelX + panelW - 28}" y2="${panelY + 195}" stroke="rgba(255,255,255,0.08)"/>
  <text x="${panelX + 44}" y="${panelY + 156}" font-family="Inter,Segoe UI,Arial" font-size="27" fill="rgba(255,255,255,0.50)" letter-spacing="1">SL</text>
  <text x="${panelX + panelW - 44}" y="${panelY + 156}" text-anchor="end" font-family="Inter,Segoe UI,Arial" font-size="36" fill="#ff6b6b" font-weight="700">${fmtLevel(sl)}</text>

  <line x1="${panelX + 28}" y1="${panelY + 290}" x2="${panelX + panelW - 28}" y2="${panelY + 290}" stroke="rgba(255,255,255,0.08)"/>
  <text x="${panelX + 44}" y="${panelY + 252}" font-family="Inter,Segoe UI,Arial" font-size="27" fill="rgba(255,255,255,0.50)" letter-spacing="1">TP</text>
  <text x="${panelX + panelW - 44}" y="${panelY + 252}" text-anchor="end" font-family="Inter,Segoe UI,Arial" font-size="36" fill="#4ade80" font-weight="700">${fmtLevel(tp1)}</text>

  <!-- PnL result with glow -->
  <text x="${panelX + 44}" y="${panelY + 396}" font-family="Inter,Segoe UI,Arial" font-size="${pnlFs}" fill="${pnlColor}" font-weight="900" filter="url(${isNeg ? "#glowRed" : "#glowGreen"})" textLength="${panelW - 88}" lengthAdjust="spacingAndGlyphs">${pnlDisplay}</text>
</g>

<!-- Bottom bar -->
<rect x="0" y="${H - 76}" width="${W}" height="76" fill="rgba(0,0,0,0.45)"/>
<line x1="0" y1="${H - 76}" x2="${W}" y2="${H - 76}" stroke="#f7c948" stroke-width="1" stroke-opacity="0.22"/>
<text x="80" y="${H - 28}" font-family="Inter,Segoe UI,Arial" font-size="26" font-weight="900" fill="#f7c948" letter-spacing="5" filter="url(#glowGold)">FLEXBOT</text>
<text x="${W - 60}" y="${H - 28}" text-anchor="end" font-family="Inter,Segoe UI,Arial" font-size="21" fill="rgba(255,255,255,0.32)">#${ref8} · ${ts}</text>

</svg>`;
}

function formatSignalClosedText({ id, symbol, direction, entry, sl, tp, outcome, result }) {
  const sym = String(symbol || "").toUpperCase();
  const dir = String(direction || "").toUpperCase();

  // Keep it compact: only show the first TP in public recap (boss request)
  const tpList = Array.isArray(tp) ? tp : [];
  const tp1 = tpList.length ? tpList[0] : null;
  const tpLine = tp1 != null ? `TP: ${tp1}` : "TP: -";

  return (
    `✅ CLOSED (#${id})\n` +
    `${sym} ${dir}\n` +
    `\n` +
    `Outcome: ${outcome || "-"}\n` +
    `Result: ${result || "-"}\n` +
    `\n` +
    `Trade was:\n` +
    `Entry: ${entry ?? "-"}\n` +
    `SL: ${sl ?? "-"}\n` +
    `${tpLine}`
  );
}

function createDailyRecapSvg({ symbol, dayLabel, closedCount, totalUsdStr, totalPctStr, lines, page, pages }) {
  const W = 1080, H = 1080, pad = 52;
  const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  // Optional corner mascot (Boss request)
  const cornerPath = path.join(__dirname, "assets", "recap_corner.png");
  const cornerDataUri = (() => {
    try {
      if (!fs.existsSync(cornerPath)) return null;
      const buf = fs.readFileSync(cornerPath);
      return `data:image/png;base64,${buf.toString("base64")}`;
    } catch {
      return null;
    }
  })();

  const sym = String(symbol || "XAUUSD").toUpperCase();
  const sub = String(dayLabel || "").trim();
  const pageLabel = pages && pages > 1 ? `${page}/${pages}` : "";

  const isNeg = String(totalUsdStr || "").trim().startsWith("-");
  const pnlColor = isNeg ? "#ff4757" : "#00d084";
  const borderColor = isNeg ? "rgba(255,71,87,0.25)" : "rgba(0,208,132,0.25)";
  const usdNum = String(totalUsdStr || "-").replace(/\s*USD\s*/i, "").trim();
  const pnlBig = esc(usdNum || "-");
  const pnlPct = totalPctStr ? esc(String(totalPctStr)) : "";
  const pnlFs = pnlBig.length >= 13 ? 40 : pnlBig.length >= 11 ? 46 : pnlBig.length >= 9 ? 54 : 62;

  const safeLines = Array.isArray(lines) ? lines : [];
  const twoCols = safeLines.length > 10;
  const linesPerCol = 9;
  const showLines = safeLines.slice(0, twoCols ? linesPerCol * 2 : 12);

  const logoDataUri = (() => {
    try {
      const p = path.join(__dirname, "assets", "recap_flexbot_logo.png");
      if (!fs.existsSync(p)) return null;
      return `data:image/png;base64,${fs.readFileSync(p).toString("base64")}`;
    } catch { return null; }
  })();

  const showCorner = false;

  const normalizeOut = v => {
    const s = String(v || "").trim().toLowerCase();
    if (s === "sl hit" || s === "sl") return "SL";
    if (s === "tp hit" || s === "tp") return "TP";
    // Compact 2-char abbreviations so the fixed-width outcome badge never
    // overflows into the PnL column (was visible in 2026-05-13 recap).
    if (s === "locked profit") return "LP";
    if (s === "break-even" || s === "breakeven" || s === "be") return "BE";
    if (s === "admin_close" || s === "admin close") return "AC";
    if (s === "closed" || s === "manual" || s === "manual close" || s === "early") return "CLOSED";
    // Fallback: ensure anything else still fits — take first 6 chars.
    const raw = String(v || "").trim();
    return raw.length > 6 ? raw.slice(0, 6).toUpperCase() : raw;
  };
  const colOut = out => {
    const s = String(out || "").toLowerCase();
    if (s === "tp" || s.includes("tp")) return "#00d084";
    if (s === "sl" || s.includes("sl")) return "#ff4757";
    if (s === "lp") return "#00d084"; // Locked Profit = green (it's a win)
    if (s === "be" || s === "ac") return "rgba(255,255,255,0.78)";
    if (s.includes("closed")) return "rgba(255,255,255,0.78)";
    return "rgba(255,255,255,0.88)";
  };
  const colPnl = (res, out) => {
    const s = String(res || "");
    if (s.includes("-")) return "#ff4757";
    if (s.includes("+")) return "#00d084";
    if (String(out || "").toLowerCase().includes("tp")) return "#00d084";
    return "rgba(255,255,255,0.88)";
  };
  const textForLine = t => {
    if (t && typeof t === "object") return t.text != null ? String(t.text) : "";
    return String(t || "");
  };

  const listStartY = 450;
  const lineH = twoCols ? 46 : 62;
  const colW = twoCols ? 488 : W - pad * 2;
  const col1X = pad + 8;
  const col2X = twoCols ? col1X + 504 : col1X;
  const textFs = twoCols ? 22 : 26;

  // Layout offsets for aligned columns
  const numW = twoCols ? 30 : 36;
  const dirBadgeX = twoCols ? 44 : 56;
  const dirBadgeW = twoCols ? 68 : 82;
  const outBadgeX = twoCols ? 132 : 158;
  const outBadgeW = twoCols ? 80 : 96;
  const resOffX = twoCols ? 224 : 268;
  const badgeH = twoCols ? 26 : 30;
  const badgeR = twoCols ? 6 : 7;

  const linesSvg = showLines.map((t, i) => {
    const col = twoCols ? (i >= linesPerCol ? 1 : 0) : 0;
    const row = twoCols ? (i % linesPerCol) : i;
    const baseX = col === 1 ? col2X : col1X;
    const rowY = listStartY + row * lineH;
    const textY = rowY + lineH * 0.72;
    const badgeY = rowY + (lineH - badgeH) / 2 - 1;
    const raw = textForLine(t);
    const parts = raw.split("|").map(x => x.trim());
    const leftRaw = parts[0] || raw;
    const outRaw = parts[1] || "";
    const res = parts[2] || "";
    const out = normalizeOut(outRaw);
    const outFill = colOut(out);
    const resFill = colPnl(res, out);
    const rowBg = row % 2 === 0 ? "rgba(255,255,255,0.028)" : "transparent";
    const isResNeg = String(res).includes("-");

    // Parse number and direction from left part (e.g. "1) BUY")
    const leftMatch = leftRaw.match(/^(\d+)\)\s*(BUY|SELL)/i);
    const num = leftMatch ? leftMatch[1] : "";
    const dir = leftMatch ? leftMatch[2].toUpperCase() : leftRaw;
    const dirColor = dir === "BUY" ? "#00d084" : dir === "SELL" ? "#ff4757" : "#ffffff";
    const outBg = out === "TP" ? "rgba(0,208,132,0.12)" : out === "SL" ? "rgba(255,71,87,0.12)" : out === "CLOSED" ? "rgba(255,255,255,0.07)" : "rgba(255,255,255,0.05)";
    const outStroke = out === "TP" ? "rgba(0,208,132,0.30)" : out === "SL" ? "rgba(255,71,87,0.30)" : out === "CLOSED" ? "rgba(255,255,255,0.18)" : "rgba(255,255,255,0.10)";
    const dirBg = dir === "BUY" ? "rgba(0,208,132,0.12)" : dir === "SELL" ? "rgba(255,71,87,0.12)" : "rgba(255,255,255,0.05)";
    const dirStroke = dir === "BUY" ? "rgba(0,208,132,0.30)" : dir === "SELL" ? "rgba(255,71,87,0.30)" : "rgba(255,255,255,0.10)";

    return [
      // Row bg + colored left accent
      `<rect x="${baseX - 8}" y="${rowY}" width="${colW}" height="${lineH - 2}" rx="6" fill="${rowBg}"/>`,
      `<rect x="${baseX - 8}" y="${rowY + 4}" width="2.5" height="${lineH - 10}" rx="1.25" fill="${dirColor}" opacity="0.3"/>`,
      // Trade number (subtle)
      `<text x="${baseX + numW}" y="${textY}" text-anchor="end" font-family="JetBrains Mono,Consolas,monospace" font-size="${textFs - 6}" fill="rgba(255,255,255,0.22)" font-weight="600">${esc(num)}</text>`,
      // Direction badge
      `<rect x="${baseX + dirBadgeX}" y="${badgeY}" width="${dirBadgeW}" height="${badgeH}" rx="${badgeR}" fill="${dirBg}" stroke="${dirStroke}" stroke-width="1"/>`,
      `<text x="${baseX + dirBadgeX + dirBadgeW / 2}" y="${textY}" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="${textFs - 2}" fill="${dirColor}" font-weight="900" letter-spacing="1">${esc(dir)}</text>`,
      // Outcome badge
      outRaw ? `<rect x="${baseX + outBadgeX}" y="${badgeY}" width="${outBadgeW}" height="${badgeH}" rx="${badgeR}" fill="${outBg}" stroke="${outStroke}" stroke-width="1"/>` : "",
      outRaw ? `<text x="${baseX + outBadgeX + outBadgeW / 2}" y="${textY}" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="${textFs - 2}" fill="${outFill}" font-weight="900">${esc(out)}</text>` : "",
      // PnL amount with subtle glow. Only render when res parses as a numeric
      // amount; non-numeric strings (e.g. "test cleanup" from ADMIN_CLOSE) get
      // a single "—" so they don't overflow into the badge column.
      res ? (() => {
        const resMatch = res.match(/^([+-]?)([\d.]+)\s*(.*)/);
        const unitX = baseX + resOffX + (twoCols ? 116 : 128);
        if (!resMatch) {
          return `<text x="${unitX}" y="${textY}" text-anchor="end" font-family="JetBrains Mono,Consolas,monospace" font-size="${textFs}" fill="rgba(255,255,255,0.35)" font-weight="700">—</text>`;
        }
        const sign = resMatch[1];
        const amt = resMatch[2];
        const unit = resMatch[3];
        return [
          `<text x="${unitX}" y="${textY}" text-anchor="end" font-family="JetBrains Mono,Consolas,monospace" font-size="${textFs}" fill="${resFill}" font-weight="700" style="font-variant-numeric: tabular-nums;">${esc(sign + amt)}</text>`,
          unit ? `<text x="${unitX + 6}" y="${textY}" font-family="Inter,Segoe UI,Arial" font-size="${textFs - 6}" fill="rgba(255,255,255,0.25)" font-weight="500" letter-spacing="0.5">${esc(unit)}</text>` : "",
        ].join("\n");
      })() : "",
      // Subtle row separator
      `<line x1="${baseX}" y1="${rowY + lineH - 2}" x2="${baseX + colW - 24}" y2="${rowY + lineH - 2}" stroke="rgba(255,255,255,0.025)" stroke-width="0.5"/>`,
    ].filter(Boolean).join("\n");
  }).join("\n");

  // Stat card layout
  const statsY = 160;
  const statsH = 152;
  const stat1W = 270;
  const stat2W = pnlPct ? W - pad * 2 - stat1W * 2 - 24 : W - pad * 2 - stat1W - 12;
  const stat1X = pad;
  const stat2X = pad + stat1W + 12;
  const stat3X = pad + stat1W + stat2W + 24;

  // Dynamic font size: fit number inside card width (0.58 = avg char width ratio for bold Inter)
  const fitFs = (text, availW, max, min) => Math.min(max, Math.max(min, Math.floor(availW / (String(text).length * 0.58))));

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<defs>
  <linearGradient id="bg" x1="0" y1="0" x2="0.3" y2="1">
    <stop offset="0" stop-color="#0c1018"/>
    <stop offset="0.4" stop-color="#080c14"/>
    <stop offset="1" stop-color="#04060c"/>
  </linearGradient>
  <radialGradient id="auraGold" cx="5%" cy="0%" r="55%">
    <stop offset="0" stop-color="#f0a030" stop-opacity="0.10"/>
    <stop offset="0.6" stop-color="#f0a030" stop-opacity="0.03"/>
    <stop offset="1" stop-color="#f0a030" stop-opacity="0"/>
  </radialGradient>
  <radialGradient id="auraPnl" cx="50%" cy="25%" r="55%">
    <stop offset="0" stop-color="${pnlColor}" stop-opacity="0.06"/>
    <stop offset="1" stop-color="${pnlColor}" stop-opacity="0"/>
  </radialGradient>
  <linearGradient id="glass" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="rgba(255,255,255,0.08)"/>
    <stop offset="1" stop-color="rgba(255,255,255,0.02)"/>
  </linearGradient>
  <linearGradient id="glassPnl" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="rgba(255,255,255,0.06)"/>
    <stop offset="0.5" stop-color="${pnlColor}08"/>
    <stop offset="1" stop-color="rgba(255,255,255,0.01)"/>
  </linearGradient>
  <linearGradient id="goldBar" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#ffd06000"/>
    <stop offset="0.15" stop-color="#ffd060"/>
    <stop offset="0.5" stop-color="#e8a020"/>
    <stop offset="0.85" stop-color="#c97d10"/>
    <stop offset="1" stop-color="#c97d1000"/>
  </linearGradient>
  <linearGradient id="headerLine" x1="0" y1="0" x2="1" y2="0">
    <stop offset="0" stop-color="#f0a030" stop-opacity="0.40"/>
    <stop offset="0.5" stop-color="#f0a030" stop-opacity="0.12"/>
    <stop offset="1" stop-color="#f0a030" stop-opacity="0"/>
  </linearGradient>
  <linearGradient id="footerFade" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#00000000"/>
    <stop offset="1" stop-color="rgba(0,0,0,0.55)"/>
  </linearGradient>
  <pattern id="grid" width="48" height="48" patternUnits="userSpaceOnUse">
    <circle cx="24" cy="24" r="0.6" fill="rgba(255,255,255,0.04)"/>
  </pattern>
  <filter id="sh" x="-20%" y="-20%" width="140%" height="140%">
    <feDropShadow dx="0" dy="8" stdDeviation="16" flood-color="#000" flood-opacity="0.70"/>
  </filter>
  <filter id="shSm" x="-10%" y="-10%" width="120%" height="120%">
    <feDropShadow dx="0" dy="3" stdDeviation="6" flood-color="#000" flood-opacity="0.50"/>
  </filter>
  <filter id="glowPnl" x="-40%" y="-40%" width="180%" height="180%">
    <feGaussianBlur stdDeviation="8" result="b"/>
    <feColorMatrix in="b" type="matrix" values="${isNeg ? "1.2 0 0 0 0.4  0 0 0 0 0  0 0 0 0 0.05  0 0 0 0.45 0" : "0 0 0 0 0  1.2 0 0 0 0.4  0 0 0 0 0.2  0 0 0 0.45 0"}" result="g"/>
    <feMerge><feMergeNode in="g"/><feMergeNode in="SourceGraphic"/></feMerge>
  </filter>
  <filter id="glowGold" x="-40%" y="-40%" width="180%" height="180%">
    <feGaussianBlur stdDeviation="6" result="b"/>
    <feColorMatrix in="b" type="matrix" values="1.2 0 0 0 0.35  0.6 0 0 0 0.2  0 0 0 0 0  0 0 0 0.4 0" result="g"/>
    <feMerge><feMergeNode in="g"/><feMergeNode in="SourceGraphic"/></feMerge>
  </filter>
</defs>

<!-- Background layers -->
<rect width="${W}" height="${H}" fill="url(#bg)"/>
<rect width="${W}" height="${H}" fill="url(#grid)"/>
<rect width="${W}" height="${H}" fill="url(#auraGold)"/>
<rect width="${W}" height="${H}" fill="url(#auraPnl)"/>

<!-- Left gold accent bar -->
<rect x="0" y="0" width="4" height="${H}" fill="url(#goldBar)"/>

<!-- Outer frame -->
<rect x="18" y="18" width="${W - 36}" height="${H - 36}" rx="28" fill="none" stroke="rgba(255,255,255,0.045)" stroke-width="1"/>
<rect x="19" y="19" width="${W - 38}" height="${H - 38}" rx="27" fill="none" stroke="rgba(240,160,48,0.06)" stroke-width="0.5"/>

<!-- Header -->
<text x="${pad}" y="76" font-family="Inter,Segoe UI,Arial" font-size="38" fill="#f0a030" font-weight="900" letter-spacing="2" filter="url(#glowGold)">FLEXBOT</text>
<text x="${W - pad}" y="76" text-anchor="end" font-family="Inter,Segoe UI,Arial" font-size="14" fill="rgba(255,255,255,0.30)" font-weight="600" letter-spacing="5">DAILY RECAP</text>
<line x1="${pad}" y1="98" x2="${W - pad}" y2="98" stroke="url(#headerLine)" stroke-width="1"/>
${sub ? `<text x="${W / 2}" y="132" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="26" fill="rgba(255,255,255,0.65)" font-weight="600" letter-spacing="2">${esc(sub)}</text>` : ""}

<!-- Stat cards -->
<g filter="url(#sh)">
  <rect x="${stat1X}" y="${statsY}" width="${stat1W}" height="${statsH}" rx="16" fill="url(#glass)" stroke="rgba(255,255,255,0.08)" stroke-width="1"/>
  <text x="${stat1X + stat1W / 2}" y="${statsY + 40}" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="14" fill="rgba(255,255,255,0.35)" letter-spacing="3" font-weight="600">TRADES</text>
  <text x="${stat1X + stat1W / 2}" y="${statsY + 115}" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="72" fill="#ffffff" font-weight="900" style="font-variant-numeric: tabular-nums;">${esc(String(closedCount ?? "-"))}</text>

  <rect x="${stat2X}" y="${statsY}" width="${stat2W}" height="${statsH}" rx="16" fill="url(#glassPnl)" stroke="${borderColor}" stroke-width="1.5"/>
  <text x="${stat2X + stat2W / 2}" y="${statsY + 40}" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="14" fill="rgba(255,255,255,0.35)" letter-spacing="3" font-weight="600">TOTAL P&amp;L</text>
  <text x="${stat2X + stat2W / 2}" y="${statsY + 117}" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="${fitFs(pnlBig, stat2W - 40, 58, 26)}" fill="${pnlColor}" font-weight="900" filter="url(#glowPnl)" style="font-variant-numeric: tabular-nums;">${pnlBig}<tspan font-size="14" fill="rgba(255,255,255,0.30)" font-weight="400"> USD</tspan></text>

  ${pnlPct ? `<rect x="${stat3X}" y="${statsY}" width="${stat1W}" height="${statsH}" rx="16" fill="url(#glassPnl)" stroke="${borderColor}" stroke-width="1"/>
  <text x="${stat3X + stat1W / 2}" y="${statsY + 40}" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="14" fill="rgba(255,255,255,0.35)" letter-spacing="3" font-weight="600">CHANGE</text>
  <text x="${stat3X + stat1W / 2}" y="${statsY + 117}" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="${fitFs(pnlPct, stat1W - 32, 58, 26)}" fill="${pnlColor}" font-weight="900" filter="url(#glowPnl)" style="font-variant-numeric: tabular-nums;">${esc(pnlPct)}</text>` : ""}
</g>

<!-- Trades section divider -->
<line x1="${pad}" y1="${statsY + statsH + 32}" x2="${pad + 50}" y2="${statsY + statsH + 32}" stroke="rgba(240,160,48,0.25)" stroke-width="1"/>
<text x="${pad + 62}" y="${statsY + statsH + 37}" font-family="Inter,Segoe UI,Arial" font-size="11" fill="rgba(240,160,48,0.45)" letter-spacing="4" font-weight="700">TRADES</text>
<line x1="${pad + 138}" y1="${statsY + statsH + 32}" x2="${W - pad}" y2="${statsY + statsH + 32}" stroke="rgba(255,255,255,0.04)" stroke-width="0.5"/>

<!-- Column headers (two-col mode) -->
${twoCols ? `<text x="${col1X}" y="${listStartY - 14}" font-family="Inter,Segoe UI,Arial" font-size="13" fill="rgba(240,160,48,0.40)" font-weight="700" letter-spacing="2">#1 – ${linesPerCol}</text>
<text x="${col2X}" y="${listStartY - 14}" font-family="Inter,Segoe UI,Arial" font-size="13" fill="rgba(240,160,48,0.40)" font-weight="700" letter-spacing="2">#${linesPerCol + 1} – ${showLines.length}</text>` : ""}

<!-- Trade rows -->
${linesSvg}

<!-- Footer -->
<rect x="0" y="${H - 70}" width="${W}" height="70" fill="url(#footerFade)"/>
<line x1="4" y1="${H - 70}" x2="${W}" y2="${H - 70}" stroke="rgba(240,160,48,0.12)" stroke-width="0.5"/>
${logoDataUri
  ? `<g opacity="0.85"><image x="${(W - 180) / 2}" y="${H - 54}" width="180" height="38" href="${logoDataUri}" preserveAspectRatio="xMidYMid meet"/></g>`
  : `<text x="${W / 2}" y="${H - 22}" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="18" fill="rgba(240,160,48,0.65)" letter-spacing="10" font-weight="900">FLEXBOT</text>`}
${pageLabel ? `<text x="${W - pad}" y="${H - 22}" text-anchor="end" font-family="Inter,Segoe UI,Arial" font-size="15" fill="rgba(255,255,255,0.25)">${esc(pageLabel)}</text>` : ""}
</svg>`;
}

function createTopTradesSvg({ symbol, dayLabel, items }) {
  const W = 1080, H = 1080, pad = 52;
  const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const sub = String(dayLabel || "").trim();

  const logoDataUri = (() => {
    try {
      const p = path.join(__dirname, "assets", "toptrades_flexbot_logo.png");
      if (!fs.existsSync(p)) return null;
      return `data:image/png;base64,${fs.readFileSync(p).toString("base64")}`;
    } catch { return null; }
  })();

  const list = Array.isArray(items) ? items.slice(0, 3) : [];
  const rankColors = ["#ffd700", "#c0c0c0", "#cd7f32"];

  const rowY0 = 338;
  const rowH = 188;

  const cardsSvg = list.map((it, i) => {
    const y = rowY0 + i * rowH;
    const rank = esc(String(it?.rank ?? (i + 1)));
    const dir = esc(String(it?.dir ?? "-").toUpperCase());
    const out = esc(String(it?.out ?? ""));
    const usdStr = esc(String(it?.usdStr ?? "-"));
    const rankColor = rankColors[i] || "#ffffff";
    const dirColor = dir === "BUY" ? "#00d084" : dir === "SELL" ? "#ff4757" : "#ffffff";
    const outColor = String(it?.out || "").toLowerCase().includes("sl") ? "#ff4757" : "#00d084";
    const isPositive = !String(it?.usdStr || "").includes("-");
    const glowFilter = isPositive ? "url(#glowGreen)" : "url(#glowRed)";
    const amtColor = isPositive ? "#00d084" : "#ff4757";
    const cardH = rowH - 16;
    // Amount column starts after badges (~380px), ends at W-pad-32. Fit font to available space.
    const amtAvailW = W - pad - 32 - (pad + 380);
    const amtFs = Math.min(54, Math.max(26, Math.floor(amtAvailW / (usdStr.length * 0.62))));
    return `<g filter="url(#sh)">
  <rect x="${pad}" y="${y}" width="${W - pad * 2}" height="${cardH}" rx="20" fill="url(#glass)" stroke="${rankColor}18" stroke-width="1.5"/>
  <rect x="${pad}" y="${y}" width="5" height="${cardH}" rx="2.5" fill="${rankColor}" opacity="0.80"/>
  <text x="${pad + 64}" y="${y + cardH / 2 + 22}" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="72" fill="${rankColor}" font-weight="900" opacity="0.88">${rank}</text>
  <line x1="${pad + 114}" y1="${y + 22}" x2="${pad + 114}" y2="${y + cardH - 22}" stroke="rgba(255,255,255,0.07)" stroke-width="1"/>
  <rect x="${pad + 134}" y="${y + 38}" width="114" height="48" rx="11" fill="${dirColor}1a" stroke="${dirColor}40" stroke-width="1.5"/>
  <text x="${pad + 191}" y="${y + 71}" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="28" fill="${dirColor}" font-weight="900" letter-spacing="1">${dir}</text>
  ${out ? `<rect x="${pad + 262}" y="${y + 38}" width="90" height="48" rx="11" fill="${outColor}1a" stroke="${outColor}40" stroke-width="1.5"/>
  <text x="${pad + 307}" y="${y + 71}" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="28" fill="${outColor}" font-weight="900">${out}</text>` : ""}
  <text x="${W - pad - 32}" y="${y + cardH / 2 + amtFs * 0.38}" text-anchor="end" font-family="JetBrains Mono,Consolas,monospace" font-size="${amtFs}" fill="${amtColor}" font-weight="900" filter="${glowFilter}" style="font-variant-numeric: tabular-nums;">${usdStr}</text>
</g>`;
  }).join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<defs>
  <linearGradient id="bg" x1="0" y1="0" x2="0.5" y2="1">
    <stop offset="0" stop-color="#080b14"/>
    <stop offset="1" stop-color="#04060c"/>
  </linearGradient>
  <radialGradient id="aura" cx="15%" cy="10%" r="65%">
    <stop offset="0" stop-color="#f0a030" stop-opacity="0.09"/>
    <stop offset="1" stop-color="#f0a030" stop-opacity="0"/>
  </radialGradient>
  <radialGradient id="topAura" cx="50%" cy="30%" r="55%">
    <stop offset="0" stop-color="#ffd700" stop-opacity="0.06"/>
    <stop offset="1" stop-color="#ffd700" stop-opacity="0"/>
  </radialGradient>
  <linearGradient id="glass" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="rgba(255,255,255,0.07)"/>
    <stop offset="1" stop-color="rgba(255,255,255,0.02)"/>
  </linearGradient>
  <linearGradient id="goldLine" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#ffd060"/>
    <stop offset="0.5" stop-color="#f0a030"/>
    <stop offset="1" stop-color="#c97d10"/>
  </linearGradient>
  <pattern id="dots" width="40" height="40" patternUnits="userSpaceOnUse">
    <circle cx="20" cy="20" r="0.9" fill="rgba(255,255,255,0.06)"/>
  </pattern>
  <filter id="sh" x="-20%" y="-20%" width="140%" height="140%">
    <feDropShadow dx="0" dy="6" stdDeviation="14" flood-color="#000" flood-opacity="0.75"/>
  </filter>
  <filter id="glowGold" x="-40%" y="-40%" width="180%" height="180%">
    <feGaussianBlur stdDeviation="6" result="b"/>
    <feColorMatrix in="b" type="matrix" values="1 0 0 0 0.4  0.5 0 0 0 0.25  0 0 0 0 0  0 0 0 0.35 0" result="g"/>
    <feMerge><feMergeNode in="g"/><feMergeNode in="SourceGraphic"/></feMerge>
  </filter>
  <filter id="glowGreen" x="-40%" y="-40%" width="180%" height="180%">
    <feGaussianBlur stdDeviation="6" result="b"/>
    <feColorMatrix in="b" type="matrix" values="0 0 0 0 0  1 0 0 0 0.4  0 0 0 0 0.2  0 0 0 0.4 0" result="g"/>
    <feMerge><feMergeNode in="g"/><feMergeNode in="SourceGraphic"/></feMerge>
  </filter>
  <filter id="glowRed" x="-40%" y="-40%" width="180%" height="180%">
    <feGaussianBlur stdDeviation="6" result="b"/>
    <feColorMatrix in="b" type="matrix" values="1 0 0 0 0.5  0 0 0 0 0  0 0 0 0 0.1  0 0 0 0.4 0" result="g"/>
    <feMerge><feMergeNode in="g"/><feMergeNode in="SourceGraphic"/></feMerge>
  </filter>
</defs>

<rect width="${W}" height="${H}" fill="url(#bg)"/>
<rect width="${W}" height="${H}" fill="url(#dots)"/>
<rect width="${W}" height="${H}" fill="url(#aura)"/>
<rect width="${W}" height="${H}" fill="url(#topAura)"/>
<rect x="0" y="0" width="5" height="${H}" fill="url(#goldLine)"/>
<rect x="22" y="22" width="${W - 44}" height="${H - 44}" rx="26" fill="none" stroke="rgba(255,255,255,0.055)" stroke-width="1.5"/>

<text x="50" y="78" font-family="Inter,Segoe UI,Arial" font-size="42" fill="#f0a030" font-weight="900" letter-spacing="1.5" filter="url(#glowGold)">FLEXBOT</text>
<text x="${W - 50}" y="78" text-anchor="end" font-family="Inter,Segoe UI,Arial" font-size="22" fill="rgba(255,255,255,0.40)" font-weight="600" letter-spacing="4">TOP TRADES</text>
<line x1="50" y1="96" x2="${W - 50}" y2="96" stroke="rgba(240,160,48,0.15)" stroke-width="1"/>

<text x="${W / 2}" y="170" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="46" fill="#ffffff" font-weight="900">TOP 3 TRADES OF THE DAY</text>
${sub ? `<text x="${W / 2}" y="216" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="26" fill="rgba(255,255,255,0.50)" font-weight="500">${esc(sub)}</text>` : ""}

<circle cx="${W / 2}" cy="278" r="26" fill="rgba(255,215,0,0.07)" stroke="rgba(255,215,0,0.18)" stroke-width="1.5"/>
<text x="${W / 2}" y="288" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="26" fill="rgba(255,215,0,0.65)" font-weight="900">★</text>

${cardsSvg}

<rect x="0" y="${H - 60}" width="${W}" height="60" fill="rgba(0,0,0,0.40)"/>
<line x1="5" y1="${H - 60}" x2="${W}" y2="${H - 60}" stroke="rgba(240,160,48,0.18)" stroke-width="1"/>
${logoDataUri
  ? `<g opacity="0.90"><image x="${(W - 200) / 2}" y="${H - 52}" width="200" height="44" href="${logoDataUri}" preserveAspectRatio="xMidYMid meet"/></g>`
  : `<text x="${W / 2}" y="${H - 18}" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="22" fill="rgba(240,160,48,0.80)" letter-spacing="8" font-weight="900">FLEXBOT</text>`}
</svg>`;
}

function createWeeklyRecapSvg({ symbol, weekLabel, totalTrades, totalUsdStr, totalPctStr, days }) {
  const W = 1080, H = 1080, pad = 52;
  const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const sub = String(weekLabel || "").trim();
  const isNeg = String(totalUsdStr || "").trim().startsWith("-");
  const pnlColor = isNeg ? "#ff4757" : "#00d084";

  const dayRows = Array.isArray(days) ? days : [];
  const pnlTot = esc(String(totalUsdStr || "-"));
  const pctTot = totalPctStr ? esc(String(totalPctStr)) : "";
  // Summary card: PnL spans center area (~320px wide), fit font dynamically
  const totFs = Math.min(48, Math.max(26, Math.floor(300 / (pnlTot.length * 0.58))));
  const borderColor = isNeg ? "rgba(255,71,87,0.25)" : "rgba(0,208,132,0.25)";

  const logoDataUri = (() => {
    try {
      const p = path.join(__dirname, "assets", "recap_flexbot_logo.png");
      if (!fs.existsSync(p)) return null;
      return `data:image/png;base64,${fs.readFileSync(p).toString("base64")}`;
    } catch { return null; }
  })();

  const colorPnl = usdStr => {
    const s = String(usdStr || "");
    if (s.includes("-")) return "#ff4757";
    if (s.includes("+")) return "#00d084";
    return "rgba(255,255,255,0.85)";
  };

  const rowY0 = 276;
  const rowH = 104;
  const rowRectH = 90;
  const summaryY = rowY0 + 5 * rowH + 32;

  const colsSvg = `<text x="${pad + 204}" y="${rowY0 - 16}" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="17" fill="rgba(255,255,255,0.35)" letter-spacing="2">TRADES</text>
<text x="${W / 2}" y="${rowY0 - 16}" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="17" fill="rgba(255,255,255,0.35)" letter-spacing="2">PnL</text>
<text x="${W - pad - 64}" y="${rowY0 - 16}" text-anchor="end" font-family="Inter,Segoe UI,Arial" font-size="17" fill="rgba(255,255,255,0.35)" letter-spacing="2">%</text>`;

  const rowsSvg = dayRows.slice(0, 5).map((d, i) => {
    const y = rowY0 + i * rowH;
    const label = esc(d?.label ?? "-");
    const trades = esc(String(d?.trades ?? "-"));
    const usdStr = esc(String(d?.usdStr ?? "-"));
    const pctStr = esc(String(d?.pctStr ?? ""));
    const fill = colorPnl(d?.usdStr);
    const alt = i % 2 === 0 ? "rgba(255,255,255,0.025)" : "transparent";
    const hasData = d?.trades && String(d.trades) !== "0" && String(d.trades) !== "-";
    // PnL column spans center (~250px available), % column spans right side (~200px)
    const rowPnlFs = Math.min(36, Math.max(20, Math.floor(240 / (usdStr.length * 0.58))));
    const rowPctFs = Math.min(32, Math.max(18, Math.floor(180 / (pctStr.length * 0.60))));
    return `<g>
  <rect x="${pad}" y="${y}" width="${W - pad * 2}" height="${rowRectH}" rx="16" fill="${alt}" stroke="rgba(255,255,255,0.06)" stroke-width="1"/>
  <rect x="${pad}" y="${y}" width="4" height="${rowRectH}" rx="2" fill="${hasData ? fill : "rgba(255,255,255,0.15)"}" opacity="${hasData ? 0.7 : 0.3}"/>
  <text x="${pad + 30}" y="${y + 57}" font-family="Inter,Segoe UI,Arial" font-size="36" fill="${hasData ? "#ffffff" : "rgba(255,255,255,0.38)"}" font-weight="900">${label}</text>
  <text x="${pad + 204}" y="${y + 62}" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="36" fill="${hasData ? "#ffffff" : "rgba(255,255,255,0.30)"}" font-weight="900" style="font-variant-numeric: tabular-nums;">${trades}</text>
  <text x="${W / 2}" y="${y + 62}" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="${rowPnlFs}" fill="${hasData ? fill : "rgba(255,255,255,0.25)"}" font-weight="900" style="font-variant-numeric: tabular-nums;">${usdStr}</text>
  ${pctStr ? `<text x="${W - pad - 52}" y="${y + 58}" text-anchor="end" font-family="Inter,Segoe UI,Arial" font-size="${rowPctFs}" fill="${hasData ? fill : "rgba(255,255,255,0.25)"}" font-weight="900" style="font-variant-numeric: tabular-nums;">${pctStr}</text>` : ""}
</g>`;
  }).join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<defs>
  <linearGradient id="bg" x1="0" y1="0" x2="0.5" y2="1">
    <stop offset="0" stop-color="#080b14"/>
    <stop offset="1" stop-color="#04060c"/>
  </linearGradient>
  <radialGradient id="aura" cx="15%" cy="10%" r="65%">
    <stop offset="0" stop-color="#f0a030" stop-opacity="0.09"/>
    <stop offset="1" stop-color="#f0a030" stop-opacity="0"/>
  </radialGradient>
  <radialGradient id="pnlAura" cx="62%" cy="78%" r="45%">
    <stop offset="0" stop-color="${pnlColor}" stop-opacity="0.07"/>
    <stop offset="1" stop-color="${pnlColor}" stop-opacity="0"/>
  </radialGradient>
  <linearGradient id="glass" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="rgba(255,255,255,0.07)"/>
    <stop offset="1" stop-color="rgba(255,255,255,0.02)"/>
  </linearGradient>
  <linearGradient id="goldLine" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#ffd060"/>
    <stop offset="0.5" stop-color="#f0a030"/>
    <stop offset="1" stop-color="#c97d10"/>
  </linearGradient>
  <pattern id="dots" width="40" height="40" patternUnits="userSpaceOnUse">
    <circle cx="20" cy="20" r="0.9" fill="rgba(255,255,255,0.06)"/>
  </pattern>
  <filter id="sh" x="-20%" y="-20%" width="140%" height="140%">
    <feDropShadow dx="0" dy="6" stdDeviation="14" flood-color="#000" flood-opacity="0.75"/>
  </filter>
  <filter id="glowPnl" x="-40%" y="-40%" width="180%" height="180%">
    <feGaussianBlur stdDeviation="7" result="b"/>
    <feColorMatrix in="b" type="matrix" values="${isNeg ? "1 0 0 0 0.45  0 0 0 0 0  0 0 0 0 0.05  0 0 0 0.4 0" : "0 0 0 0 0  1 0 0 0 0.45  0 0 0 0 0.25  0 0 0 0.4 0"}" result="g"/>
    <feMerge><feMergeNode in="g"/><feMergeNode in="SourceGraphic"/></feMerge>
  </filter>
  <filter id="glowGold" x="-40%" y="-40%" width="180%" height="180%">
    <feGaussianBlur stdDeviation="5" result="b"/>
    <feColorMatrix in="b" type="matrix" values="1 0 0 0 0.4  0.5 0 0 0 0.25  0 0 0 0 0  0 0 0 0.35 0" result="g"/>
    <feMerge><feMergeNode in="g"/><feMergeNode in="SourceGraphic"/></feMerge>
  </filter>
</defs>

<rect width="${W}" height="${H}" fill="url(#bg)"/>
<rect width="${W}" height="${H}" fill="url(#dots)"/>
<rect width="${W}" height="${H}" fill="url(#aura)"/>
<rect width="${W}" height="${H}" fill="url(#pnlAura)"/>
<rect x="0" y="0" width="5" height="${H}" fill="url(#goldLine)"/>
<rect x="22" y="22" width="${W - 44}" height="${H - 44}" rx="26" fill="none" stroke="rgba(255,255,255,0.055)" stroke-width="1.5"/>

<text x="50" y="78" font-family="Inter,Segoe UI,Arial" font-size="42" fill="#f0a030" font-weight="900" letter-spacing="1.5" filter="url(#glowGold)">FLEXBOT</text>
<text x="${W - 50}" y="78" text-anchor="end" font-family="Inter,Segoe UI,Arial" font-size="22" fill="rgba(255,255,255,0.40)" font-weight="600" letter-spacing="4">WEEKLY RECAP</text>
<line x1="50" y1="96" x2="${W - 50}" y2="96" stroke="rgba(240,160,48,0.15)" stroke-width="1"/>

${sub ? `<text x="${W / 2}" y="144" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="27" fill="rgba(255,255,255,0.58)" font-weight="600">${esc(sub)}</text>` : ""}

<line x1="${pad}" y1="${rowY0 - 32}" x2="${W - pad}" y2="${rowY0 - 32}" stroke="rgba(240,160,48,0.08)" stroke-width="1"/>
${colsSvg}

${rowsSvg}

<g filter="url(#sh)">
  <rect x="${pad}" y="${summaryY}" width="${W - pad * 2}" height="120" rx="20" fill="url(#glass)" stroke="${borderColor}" stroke-width="1.5"/>
  <rect x="${pad}" y="${summaryY}" width="4" height="120" rx="2" fill="${pnlColor}" opacity="0.70"/>
  <text x="${pad + 200}" y="${summaryY + 42}" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="17" fill="rgba(255,255,255,0.40)" letter-spacing="2">TOTAL TRADES</text>
  <text x="${pad + 200}" y="${summaryY + 96}" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="56" fill="#ffffff" font-weight="900" style="font-variant-numeric: tabular-nums;">${esc(String(totalTrades ?? "-"))}</text>
  <text x="${W / 2}" y="${summaryY + 42}" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="17" fill="rgba(255,255,255,0.40)" letter-spacing="2">TOTAL PnL</text>
  <text x="${W / 2}" y="${summaryY + 96}" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="${totFs}" fill="${pnlColor}" font-weight="900" filter="url(#glowPnl)" style="font-variant-numeric: tabular-nums;">${pnlTot}</text>
  ${pctTot ? `<text x="${W - pad - 60}" y="${summaryY + 42}" text-anchor="end" font-family="Inter,Segoe UI,Arial" font-size="17" fill="rgba(255,255,255,0.40)" letter-spacing="2">CHANGE</text>
  <text x="${W - pad - 60}" y="${summaryY + 96}" text-anchor="end" font-family="Inter,Segoe UI,Arial" font-size="${totFs}" fill="${pnlColor}" font-weight="900" filter="url(#glowPnl)" style="font-variant-numeric: tabular-nums;">${pctTot}</text>` : ""}
</g>

<rect x="0" y="${H - 60}" width="${W}" height="60" fill="rgba(0,0,0,0.40)"/>
<line x1="5" y1="${H - 60}" x2="${W}" y2="${H - 60}" stroke="rgba(240,160,48,0.18)" stroke-width="1"/>
${logoDataUri
  ? `<g opacity="0.88"><image x="${(W - 200) / 2}" y="${H - 52}" width="200" height="44" href="${logoDataUri}" preserveAspectRatio="xMidYMid meet"/></g>`
  : `<text x="${W / 2}" y="${H - 18}" text-anchor="middle" font-family="Inter,Segoe UI,Arial" font-size="22" fill="rgba(240,160,48,0.80)" letter-spacing="8" font-weight="900">FLEXBOT</text>`}
</svg>`;
}

// Track last auto/scalp/run call for MC dashboard — persisted to disk
const CRON_STATE_FILE = path.join(__dirname, "state", "last_cron.json");
let lastAutoScalpRun = { ts: 0, symbol: null, result: null, cooldown_min: 0 };
try {
  if (fs.existsSync(CRON_STATE_FILE)) {
    const saved = JSON.parse(fs.readFileSync(CRON_STATE_FILE, "utf8"));
    if (saved && saved.ts) lastAutoScalpRun = saved;
  }
} catch (_) {}

// POST /auto/scalp/run?symbol=XAUUSD
// Fully server-side: blackout + cooldown + claim + create signal + post ONE telegram photo.
async function autoScalpRunHandler(req, res) {
  try {
    // Boss kill switch (2026-05-15): auto-scalp signals are disabled by
    // default. They were generating trades moham didn't authorize. Re-enable
    // by setting AUTO_SCALP_ENABLED=1 on Render env if ever needed.
    const enabled = String(process.env.AUTO_SCALP_ENABLED || "0").toLowerCase();
    if (!["1", "true", "yes", "on"].includes(enabled)) {
      return res.json({ ok: true, acted: false, reason: "auto_scalp_disabled" });
    }

    const symbol = req.query.symbol ? String(req.query.symbol).toUpperCase() : "XAUUSD";
    const cooldownMin = req.query.cooldown_min != null ? Number(req.query.cooldown_min) : 15;

    // Track this call — result is saved via wrapper below
    lastAutoScalpRun.ts = Date.now();
    lastAutoScalpRun.symbol = symbol;
    lastAutoScalpRun.cooldown_min = cooldownMin;

    // Intercept res.json to capture the result for MC dashboard
    const origJson = res.json.bind(res);
    res.json = (body) => {
      lastAutoScalpRun.result = body?.acted ? "acted" : (body?.reason || "unknown");
      lastAutoScalpRun.acted = !!body?.acted;
      lastAutoScalpRun.direction = body?.direction || null;
      lastAutoScalpRun.diag = body?.diag || null;
      // Persist to disk so countdown survives restarts
      try { fs.mkdirSync(path.dirname(CRON_STATE_FILE), { recursive: true }); fs.writeFileSync(CRON_STATE_FILE, JSON.stringify(lastAutoScalpRun)); } catch (_) {}
      return origJson(body);
    };

    // Risk/strategy env
    const riskTz = String(process.env.RISK_TZ || "Europe/Prague");
    const maxDailyLossPctRaw = Number(process.env.MAX_DAILY_LOSS_PCT || 15);
    const maxDailyLossPct = Number.isFinite(maxDailyLossPctRaw) && maxDailyLossPctRaw > 0 ? maxDailyLossPctRaw : 3.8;
    const maxConsecLossRaw = Number(process.env.MAX_CONSEC_LOSSES || 3);
    const maxConsecLosses = Number.isFinite(maxConsecLossRaw) && maxConsecLossRaw > 0 ? Math.floor(maxConsecLossRaw) : 3;

    // 0) market close guard
    const m = marketBlockedNow();
    if (m.blocked) return res.json({ ok: true, acted: false, reason: m.reason });

    // 0b) main account open-position lock (no new signals while main has a trade open)
    const lock = await isMainAccountLocked(symbol);
    if (lock.ok && lock.locked) return res.json({ ok: true, acted: false, reason: lock.reason });

    // 1) blackout
    const blackoutR = await fetchJson(`${INTERNAL_BASE}/news/blackout?currency=USD&impact=high&window_min=30`);
    if (!blackoutR?.ok) return res.status(502).json({ ok: false, error: "blackout_check_failed" });
    if (blackoutR.blackout) return res.json({ ok: true, acted: false, reason: "blackout" });

    // 2) cooldown
    const cd = await fetchJson(`${INTERNAL_BASE}/ea/cooldown/status?symbol=${encodeURIComponent(symbol)}&cooldown_min=${encodeURIComponent(String(cooldownMin))}`);
    if (!cd?.ok) return res.status(502).json({ ok: false, error: "cooldown_status_failed" });
    if (!cd.has_last_trade) return res.json({ ok: true, acted: false, reason: "no_last_trade" });
    if (cd.remaining_ms > 0) return res.json({ ok: true, acted: false, reason: "cooldown" });

    // Use a rolling time bucket as claim key so we can retry periodically even if a prior attempt failed.
    // Cooldown gate above still prevents rapid re-entries.
    const scalpBucketMs = 5 * 60 * 1000;
    const refMs = Math.floor(Date.now() / scalpBucketMs) * scalpBucketMs;

    // 3) claim lock (once per bucket)
    const claim = await fetchJson(`${INTERNAL_BASE}/ea/auto/claim?symbol=${encodeURIComponent(symbol)}&kind=auto_scalp_v1&ref_ms=${encodeURIComponent(String(refMs))}`);
    if (!claim?.ok) return res.status(502).json({ ok: false, error: "claim_failed" });
    if (!claim.notify) return res.json({ ok: true, acted: false, reason: "claimed" });

    // 4) candles (15m) — fetch enough for MA69, ATR14, pivots, lookback, HTF
    const candles = await fetchJson(`${INTERNAL_BASE}/candles?symbol=${encodeURIComponent(symbol)}&interval=15m&limit=800`);
    if (!candles?.ok || !Array.isArray(candles?.candles)) return res.status(502).json({ ok: false, error: "candles_failed" });
    const arr = candles.candles.filter((c) => !c.gap);
    if (arr.length < 200) return res.status(502).json({ ok: false, error: "candles_insufficient" });

    const entry = Number(arr[arr.length - 1].close);

    // ──────────── STRATEGY: Echo (MA20/69 + Candle Pattern + Pivot + HTF) ────────────
    // Backtested 13 months XAUUSD M15:
    // 123 trades, 62.6% WR, +93.8% gain, 4.07% DD, PF 2.51
    // Filters: Stochastic 25-75 + HTF(2H) ADX>10 + direction match

    const closes = arr.map((c) => Number(c.close));
    const currATR = atr(arr, 14);
    if (!Number.isFinite(currATR) || currATR <= 0) return res.json({ ok: true, acted: false, reason: "no_atr" });

    const slDist = currATR * 1.9;
    if (slDist < 2 || slDist > 40) return res.json({ ok: true, acted: false, reason: "atr_out_of_range", atr: currATR, slDist });

    let direction = null;
    let strategyName = "";
    const _diag = {};

    // --- Session & day filter ---
    const nowParts = inAmsterdamParts();
    const utcHour = new Date().getUTCHours();
    const utcDay = new Date().getUTCDay(); // 0=Sun..6=Sat
    const inLondon = utcHour >= 7 && utcHour < 16;
    const inNY = utcHour >= 12 && utcHour < 21;
    const inSession = inLondon || inNY;

    _diag.session = { utcHour, utcDay, inSession, inLondon, inNY };

    if (!inSession) return res.json({ ok: true, acted: false, reason: "outside_session", diag: _diag });
    if (utcDay === 3) return res.json({ ok: true, acted: false, reason: "no_wednesday", diag: _diag }); // Wed blocked

    // --- SMA 20/69 ---
    const sma20 = (() => { const s = closes.slice(-20); return s.reduce((a, b) => a + b, 0) / s.length; })();
    const sma69 = (() => { const s = closes.slice(-69); return s.reduce((a, b) => a + b, 0) / s.length; })();

    let bias = null;
    if (sma20 > sma69 && entry > sma20) bias = "BUY";
    else if (sma20 < sma69 && entry < sma20) bias = "SELL";

    _diag.ma = { sma20: +sma20.toFixed(2), sma69: +sma69.toFixed(2), price: +entry.toFixed(2), bias };

    if (!bias) return res.json({ ok: true, acted: false, reason: "no_ma_bias", diag: _diag });

    // --- Entry candle pattern (Hammer / Inverted Hammer / Spinning Top) ---
    const lastC = arr[arr.length - 1];
    const cBody = Math.abs(lastC.close - lastC.open);
    const cRange = lastC.high - lastC.low;
    const cLW = Math.min(lastC.open, lastC.close) - lastC.low;
    const cUW = lastC.high - Math.max(lastC.open, lastC.close);
    let isEntryCandle = false;
    let candleType = "";

    if (cRange >= 0.5) {
      if (cLW >= cBody * 2 && cUW <= cBody * 0.5 && cBody <= cRange * 0.35) { isEntryCandle = true; candleType = "hammer"; }
      else if (cUW >= cBody * 2 && cLW <= cBody * 0.5 && cBody <= cRange * 0.35) { isEntryCandle = true; candleType = "inv_hammer"; }
      else if (cBody <= cRange * 0.30 && cLW >= cBody * 0.8 && cUW >= cBody * 0.8) { isEntryCandle = true; candleType = "spinning_top"; }
    }

    _diag.candle = { type: candleType || "none", body: +cBody.toFixed(2), range: +cRange.toFixed(2), isEntry: isEntryCandle };

    if (!isEntryCandle) return res.json({ ok: true, acted: false, reason: "no_entry_candle", diag: _diag });

    // --- Pivot support (Left 44, Right 9) ---
    const leftBars = 44, rightBars = 9;
    const lookback = bias === "BUY" ? 126 : 50;
    let hasPivot = false;

    if (bias === "BUY") {
      // Need a pivot low within lookback range, confirmed by rightBars
      for (let pi = arr.length - 1 - rightBars; pi >= Math.max(0, arr.length - lookback); pi--) {
        if (pi < leftBars) break;
        let isLow = true;
        const pivL = Number(arr[pi].low);
        for (let j = pi - leftBars; j < pi; j++) if (Number(arr[j].low) <= pivL) { isLow = false; break; }
        if (!isLow) continue;
        for (let j = pi + 1; j <= pi + rightBars && j < arr.length; j++) if (Number(arr[j].low) <= pivL) { isLow = false; break; }
        if (isLow && pivL < entry) { hasPivot = true; break; }
      }
    } else {
      // Need a pivot high within lookback range
      for (let pi = arr.length - 1 - rightBars; pi >= Math.max(0, arr.length - lookback); pi--) {
        if (pi < leftBars) break;
        let isHigh = true;
        const pivH = Number(arr[pi].high);
        for (let j = pi - leftBars; j < pi; j++) if (Number(arr[j].high) >= pivH) { isHigh = false; break; }
        if (!isHigh) continue;
        for (let j = pi + 1; j <= pi + rightBars && j < arr.length; j++) if (Number(arr[j].high) >= pivH) { isHigh = false; break; }
        if (isHigh && pivH > entry) { hasPivot = true; break; }
      }
    }

    _diag.pivot = { hasPivot, lookback };

    if (!hasPivot) return res.json({ ok: true, acted: false, reason: "no_pivot", diag: _diag });

    // --- Filter 1: Stochastic 25-75 ---
    const stochSlice = arr.slice(-14);
    const stochHH = Math.max(...stochSlice.map((c) => Number(c.high)));
    const stochLL = Math.min(...stochSlice.map((c) => Number(c.low)));
    const stochRange = stochHH - stochLL;
    const stochK = stochRange > 0 ? ((entry - stochLL) / stochRange) * 100 : 50;

    _diag.stoch = { k: +stochK.toFixed(1), pass: stochK > 25 && stochK < 75 };

    if (!(stochK > 25 && stochK < 75)) return res.json({ ok: true, acted: false, reason: "stoch_extreme", diag: _diag });

    // --- Filter 2: HTF (2H = 8x M15) ADX > 10 + direction match ---
    const htfRatio = 8;
    const htfBars = [];
    for (let hi = 0; hi + htfRatio <= arr.length; hi += htfRatio) {
      let hh = -Infinity, hl = Infinity;
      for (let j = hi; j < hi + htfRatio; j++) { hh = Math.max(hh, Number(arr[j].high)); hl = Math.min(hl, Number(arr[j].low)); }
      htfBars.push({ high: hh, low: hl, open: Number(arr[hi].open), close: Number(arr[hi + htfRatio - 1].close) });
    }

    // HTF MA bias
    const htfCloses = htfBars.map((b) => b.close);
    const htfSma20 = htfCloses.length >= 20 ? htfCloses.slice(-20).reduce((a, b) => a + b, 0) / 20 : null;
    const htfSma69 = htfCloses.length >= 69 ? htfCloses.slice(-69).reduce((a, b) => a + b, 0) / 69 : null;
    const htfBias = htfSma20 != null && htfSma69 != null ? (htfSma20 > htfSma69 ? "BUY" : "SELL") : null;

    // HTF ADX + DI direction
    let htfAdxVal = NaN, htfPdi = 0, htfMdi = 0;
    if (htfBars.length >= 30) {
      const adxP = 14;
      const pdm = [], mdm = [], trs = [];
      for (let j = 1; j < htfBars.length; j++) {
        const h = htfBars[j].high, l = htfBars[j].low, ph = htfBars[j - 1].high, pl = htfBars[j - 1].low, pc = htfBars[j - 1].close;
        const up = h - ph, dn = pl - l;
        pdm.push(up > dn && up > 0 ? up : 0);
        mdm.push(dn > up && dn > 0 ? dn : 0);
        trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
      }
      if (trs.length >= adxP * 2) {
        let sTR = 0, sPDM = 0, sMDM = 0;
        for (let j = 0; j < adxP; j++) { sTR += trs[j]; sPDM += pdm[j]; sMDM += mdm[j]; }
        const dxArr = [];
        for (let j = adxP; j < trs.length; j++) {
          if (j > adxP) { sTR = sTR - sTR / adxP + trs[j]; sPDM = sPDM - sPDM / adxP + pdm[j]; sMDM = sMDM - sMDM / adxP + mdm[j]; }
          htfPdi = sTR > 0 ? (sPDM / sTR) * 100 : 0;
          htfMdi = sTR > 0 ? (sMDM / sTR) * 100 : 0;
          const dx = (htfPdi + htfMdi) > 0 ? Math.abs(htfPdi - htfMdi) / (htfPdi + htfMdi) * 100 : 0;
          dxArr.push(dx);
        }
        if (dxArr.length >= adxP) {
          htfAdxVal = dxArr.slice(-adxP).reduce((a, b) => a + b, 0) / adxP;
        }
      }
    }

    const htfDirMatch = bias === "BUY" ? htfPdi > htfMdi : htfMdi > htfPdi;
    const htfPass = htfBias === bias && Number.isFinite(htfAdxVal) && htfAdxVal > 10 && htfDirMatch;

    _diag.htf = { sma20: htfSma20 ? +htfSma20.toFixed(2) : null, sma69: htfSma69 ? +htfSma69.toFixed(2) : null, bias: htfBias, adx: Number.isFinite(htfAdxVal) ? +htfAdxVal.toFixed(1) : null, pdi: +htfPdi.toFixed(1), mdi: +htfMdi.toFixed(1), dirMatch: htfDirMatch, pass: htfPass };

    if (!htfPass) return res.json({ ok: true, acted: false, reason: "htf_filter", diag: _diag });

    // --- All filters passed → set direction ---
    direction = bias;
    strategyName = `echo_${candleType} stoch=${stochK.toFixed(0)} htfAdx=${Number.isFinite(htfAdxVal) ? htfAdxVal.toFixed(0) : "?"}`;
    _diag.signal = { direction, strategy: strategyName };

    // SL/TP: 1.9x ATR, RR 3.3
    const fixedRr = 3.3;
    const sl = direction === "SELL" ? entry + slDist : entry - slDist;
    const tp = direction === "SELL" ? entry - slDist * fixedRr : entry + slDist * fixedRr;

    // Equity source for risk model
    const usdPer1PricePerLotRaw = Number(process.env.XAUUSD_USD_PER_1PRICE_PER_LOT || 100);
    const usdPer1PricePerLot = Number.isFinite(usdPer1PricePerLotRaw) && usdPer1PricePerLotRaw > 0 ? usdPer1PricePerLotRaw : 100;

    let equityUsd = NaN;
    try {
      const db = await getDb();
      if (db) {
        const account_login = String(process.env.EA_GATE_ACCOUNT_LOGIN || "").trim();
        const server = String(process.env.EA_GATE_SERVER || "").trim();
        const magic = Number.isFinite(Number(process.env.EA_GATE_MAGIC)) ? Math.floor(Number(process.env.EA_GATE_MAGIC)) : 0;
        const maxAgeRaw = Number(process.env.EA_STATUS_MAX_AGE_MS || 0);
        const maxAgeMs = Number.isFinite(maxAgeRaw) && maxAgeRaw > 0 ? maxAgeRaw : 5 * 60 * 1000;

        if (account_login && server) {
          const rows = await db.execute({
            sql: "SELECT equity,updated_at_ms FROM ea_positions WHERE account_login=? AND server=? AND magic=? AND symbol=? LIMIT 1",
            args: [account_login, server, magic, symbol],
          });
          const r = rows.rows?.[0] || null;
          if (r && r.updated_at_ms != null) {
            const updatedAt = Number(r.updated_at_ms);
            const fresh = Number.isFinite(updatedAt) ? Date.now() - updatedAt <= maxAgeMs : false;
            const eq = r.equity != null ? Number(r.equity) : NaN;
            if (fresh && Number.isFinite(eq) && eq > 0) equityUsd = eq;
          }
        }
      }
    } catch {
      // best effort
    }

    if (!Number.isFinite(equityUsd)) {
      const eqEnv = Number(process.env.AUTO_SCALP_EQUITY_USD || 100000);
      equityUsd = Number.isFinite(eqEnv) && eqEnv > 0 ? eqEnv : 100000;
    }

    // Daily equity-loss guard (equity snapshot at 00:00 in RISK_TZ)
    const dayState = getAndUpdateDailyEquityStart({ symbol, tz: riskTz, equityUsd });
    const startEq = Number(dayState?.startEquity);
    if (Number.isFinite(startEq) && startEq > 0) {
      const ddPct = ((startEq - equityUsd) / startEq) * 100.0;
      if (Number.isFinite(ddPct) && ddPct >= maxDailyLossPct) {
        return res.json({ ok: true, acted: false, reason: "daily_loss_limit", dd_pct: Number(ddPct.toFixed(2)), max_daily_loss_pct: maxDailyLossPct });
      }
    }

    // Consecutive-loss guard (tracked from /signal/closed outcomes)
    const consec = getConsecutiveLosses({ symbol, tz: riskTz });
    const losses = Number(consec?.losses || 0);
    if (Number.isFinite(losses) && losses >= maxConsecLosses) {
      return res.json({ ok: true, acted: false, reason: "max_consecutive_losses", losses, max_consecutive_losses: maxConsecLosses });
    }

    // Risk for auto scalp signals (default 1%); also respect SIGNAL_MAX_RISK_PCT.
    const autoRiskEnv = Number(process.env.AUTO_SCALP_RISK_PCT || 1.0);
    const maxRiskEnv2 = Number(process.env.SIGNAL_MAX_RISK_PCT || 0.5);
    const maxRiskPct2 = Number.isFinite(maxRiskEnv2) && maxRiskEnv2 > 0 ? maxRiskEnv2 : 0.5;
    let riskPct2 = Number.isFinite(autoRiskEnv) && autoRiskEnv > 0 ? autoRiskEnv : 0.5;
    riskPct2 = Math.min(riskPct2, maxRiskPct2);

    const pointRaw = Number(process.env.XAUUSD_POINT || 0.01);
    const point = Number.isFinite(pointRaw) && pointRaw > 0 ? pointRaw : 0.01;

    // Hard consistency guard
    if (direction === "BUY" && !(sl < entry && tp > entry)) {
      return res.json({ ok: true, acted: false, reason: "invalid_levels_buy", entry, sl, tp });
    }
    if (direction === "SELL" && !(sl > entry && tp < entry)) {
      return res.json({ ok: true, acted: false, reason: "invalid_levels_sell", entry, sl, tp });
    }

    const slDist2 = Math.abs(entry - sl);
    const tpDist = Math.abs(entry - tp);
    const slDistPts = slDist2 / point;
    const tpDistPts = tpDist / point;
    const rr = slDist2 > 0 ? tpDist / slDist2 : Infinity;

    // Safety guards (with fixed SL/TP these should always pass, but protect against NaN)
    const minTpPts = Number(process.env.AUTO_SCALP_MIN_TP_PTS || 200);
    const maxRr = Number(process.env.AUTO_SCALP_MAX_RR || 5);
    if (tpDistPts < minTpPts) {
      return res.json({ ok: true, acted: false, reason: "tp_too_close", tpDistPts, minTpPts });
    }
    if (rr > maxRr) {
      return res.json({ ok: true, acted: false, reason: "rr_too_high", rr, maxRr });
    }

    // 6) create signal
    const token = process.env.AUTO_SIGNAL_TOKEN;
    if (!token) return res.status(500).json({ ok: false, error: "missing_AUTO_SIGNAL_TOKEN" });

    const createUrl = new URL(`${BASE_URL}/signal/auto/create`);
    createUrl.searchParams.set("token", token);
    createUrl.searchParams.set("symbol", symbol);
    createUrl.searchParams.set("direction", direction);
    createUrl.searchParams.set("sl", String(Number(sl.toFixed(3))));
    createUrl.searchParams.set("tp", String(Number(tp.toFixed(3))));
    createUrl.searchParams.set("risk_pct", String(riskPct2));
    createUrl.searchParams.set("comment", strategyName || "auto_v2");

    const created = await fetchJson(createUrl.toString());
    if (!created?.ok) return res.status(502).json({ ok: false, error: "signal_create_failed", details: created });

    // 7) Telegram OPEN post is execution-confirmed.
    // We intentionally do NOT post here to avoid ghost signals.
    // Posting happens in POST /signal/executed when ok_mod=true.

    return res.json({ ok: true, acted: true, symbol, direction, sl, tp, ref_ms: refMs, posted: false, signal_id: created.id });
  } catch (e) {
    return res.status(500).json({ ok: false, error: "auto_scalp_failed", message: String(e?.message || e) });
  }
}

// Support BOTH POST (Render/secure webhooks) and GET (cron-job.org free tier)
app.post("/auto/scalp/run", autoScalpRunHandler);
app.get("/auto/scalp/run", autoScalpRunHandler);

// GET/POST /auto/cooldown/5m/run?symbol=XAUUSD&cooldown_min=30
async function autoCooldown5mHandler(req, res) {
  try {
    const symbol = req.query.symbol ? String(req.query.symbol).toUpperCase() : "XAUUSD";
    const cooldownMin = req.query.cooldown_min != null ? Number(req.query.cooldown_min) : 15;
    const r = await fetchJson(
      `${BASE_URL}/ea/cooldown/claim5m?symbol=${encodeURIComponent(symbol)}&cooldown_min=${encodeURIComponent(String(cooldownMin))}`
    );
    if (!r?.ok) return res.status(502).json({ ok: false, error: "claim5m_failed" });
    if (!r.notify || !r.message) return res.json({ ok: true, acted: false, reason: r.reason || "no_notify" });

    const chatId = process.env.TELEGRAM_CHAT_ID || "-1003611276978";
    await tgSendMessage({ chatId, text: String(r.message) });
    return res.json({ ok: true, acted: true });
  } catch (e) {
    return res.status(500).json({ ok: false, error: "auto_cooldown_5m_failed", message: String(e?.message || e) });
  }
}
app.post("/auto/cooldown/5m/run", autoCooldown5mHandler);
app.get("/auto/cooldown/5m/run", autoCooldown5mHandler);

// Core news-pause check, callable from HTTP handler OR internal scheduler.
async function _runNewsPauseCheck(db) {
  if (!db) return { ok: false, error: "db_required" };

  const all = await getFfEvents();
  const curList = String(process.env.NEWS_ALERT_CURRENCIES || "USD").toUpperCase().split(",").map((s) => s.trim()).filter(Boolean);
  const events = all
    .filter((e) => String(e.impact) === "high")
    .filter((e) => curList.length ? curList.includes(String(e.currency || "").toUpperCase()) : true);

  const now = Date.now();
  const upcoming = events
    .map((e) => ({ e, ts: e.ts }))
    .filter((x) => Number.isFinite(x.ts) && x.ts > now && x.ts <= now + 30 * 60 * 1000)
    .sort((a, b) => a.ts - b.ts)[0];

  if (!upcoming) return { ok: true, acted: false, reason: "no_upcoming" };

  const minutes = Math.max(0, Math.round((upcoming.ts - now) / 60000));
  const title = String(upcoming.e.title || upcoming.e.event || "High News");

  // de-dupe: once per event within 60m
  const refMs = upcoming.ts;
  const kind = "news_pause";
  const insertedAt = now;
  const dedupSym = String(upcoming.e.currency || "NEWS").toUpperCase();
  await db.execute({
    sql: "INSERT OR IGNORE INTO ea_notifs (symbol,kind,ref_ms,created_at_ms) VALUES (?,?,?,?)",
    args: [dedupSym, kind, refMs, insertedAt],
  });
  const chk = await db.execute({
    sql: "SELECT created_at_ms FROM ea_notifs WHERE symbol=? AND kind=? AND ref_ms=?",
    args: [dedupSym, kind, refMs],
  });
  const createdAt = chk.rows?.[0]?.created_at_ms != null ? Number(chk.rows[0].created_at_ms) : NaN;
  const notify = Number.isFinite(createdAt) && createdAt === insertedAt;
  if (!notify) return { ok: true, acted: false, reason: "dedup" };

  const flags = { USD: "🇺🇸", EUR: "🇪🇺", GBP: "🇬🇧", JPY: "🇯🇵", CHF: "🇨🇭", AUD: "🇦🇺", CAD: "🇨🇦", NZD: "🇳🇿", CNY: "🇨🇳" };
  const cur = String(upcoming.e.currency || "USD").toUpperCase();
  const flag = flags[cur] || "🌐";
  const eventDate = new Date(upcoming.ts);
  const hhUtc = String(eventDate.getUTCHours()).padStart(2, "0");
  const mmUtc = String(eventDate.getUTCMinutes()).padStart(2, "0");
  const nlDate = new Date(upcoming.ts + 2 * 3600 * 1000);
  const hhNl = String(nlDate.getUTCHours()).padStart(2, "0");
  const mmNl = String(nlDate.getUTCMinutes()).padStart(2, "0");

  const urgent = minutes < 10;
  const header = urgent ? "🚨 NEWS IMMINENT 🚨" : "⚠️ NEWS ALERT ⚠️";

  const msg =
    `${header}\n` +
    `━━━━━━━━━━━━━━━━━━━\n` +
    `${flag} ${cur} · High Impact\n` +
    `📰 ${title}\n` +
    `\n` +
    `⏰ Releases in ${minutes} min\n` +
    `🕐 ${hhUtc}:${mmUtc} UTC · ${hhNl}:${mmNl} NL\n` +
    `━━━━━━━━━━━━━━━━━━━\n` +
    `🛑 Trading auto-paused during the news window\n` +
    `🛡️ Risk protected — back after release`;

  const chatId = process.env.TELEGRAM_CHAT_ID || "-1003611276978";
  await tgSendMessage({ chatId, text: msg });
  return { ok: true, acted: true, event: title, currency: cur, minutes };
}

async function autoNewsPauseHandler(req, res) {
  try {
    const db = await getDb();
    const result = await _runNewsPauseCheck(db);
    if (!result.ok) return res.status(503).json(result);
    return res.json(result);
  } catch (e) {
    return res.status(500).json({ ok: false, error: "auto_news_pause_failed", message: String(e?.message || e) });
  }
}
app.post("/auto/news/pause/run", autoNewsPauseHandler);
app.get("/auto/news/pause/run", autoNewsPauseHandler);

// GET/POST /auto/news/actuals/run
async function autoNewsActualsHandler(req, res) {
  try {
    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_required" });

    const all = await getFfEvents();
    const now = Date.now();

    const candidates = all
      .filter((e) => String(e.currency || "").toUpperCase() === "USD")
      .filter((e) => String(e.impact) === "high")
      .map((e) => ({ e, ts: e.ts }))
      .filter((x) => Number.isFinite(x.ts) && x.ts <= now && now - x.ts <= 20 * 60 * 1000)
      .filter((x) => x.e.actual != null && x.e.forecast != null)
      .sort((a, b) => b.ts - a.ts);

    const pick = candidates[0];
    if (!pick) return res.json({ ok: true, acted: false, reason: "no_actuals" });

    const title = String(pick.e.title || pick.e.event || "USD High");
    const actual = String(pick.e.actual);
    const forecast = String(pick.e.forecast);
    const prev = pick.e.previous != null ? String(pick.e.previous) : null;

    const refMs = pick.ts;
    const kind = "news_actuals";
    const insertedAt = now;
    await db.execute({
      sql: "INSERT OR IGNORE INTO ea_notifs (symbol,kind,ref_ms,created_at_ms) VALUES (?,?,?,?)",
      args: ["USD", kind, refMs, insertedAt],
    });
    const chk = await db.execute({
      sql: "SELECT created_at_ms FROM ea_notifs WHERE symbol=? AND kind=? AND ref_ms=?",
      args: ["USD", kind, refMs],
    });
    const createdAt = chk.rows?.[0]?.created_at_ms != null ? Number(chk.rows[0].created_at_ms) : NaN;
    const notify = Number.isFinite(createdAt) && createdAt === insertedAt;
    if (!notify) return res.json({ ok: true, acted: false, reason: "dedup" });

    const msg = prev
      ? `🟦 #NEWS USD High: ${title} | Actual ${actual} vs Forecast ${forecast} (Prev ${prev})`
      : `🟦 #NEWS USD High: ${title} | Actual ${actual} vs Forecast ${forecast}`;

    const chatId = process.env.TELEGRAM_CHAT_ID || "-1003611276978";
    await tgSendMessage({ chatId, text: msg });
    return res.json({ ok: true, acted: true });
  } catch (e) {
    return res.status(500).json({ ok: false, error: "auto_news_actuals_failed", message: String(e?.message || e) });
  }
}
app.post("/auto/news/actuals/run", autoNewsActualsHandler);
app.get("/auto/news/actuals/run", autoNewsActualsHandler);

// GET/POST /auto/news/preview/run
// Sends a Telegram heads-up 30 min before each USD high-impact event.
// Designed to be called by the same cron that calls /auto/scalp/run (every 15 min).
async function autoNewsPreviewHandler(req, res) {
  try {
    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_required" });

    const windowMinRaw = req.query.window_min != null ? Number(req.query.window_min) : 30;
    const windowMin = Number.isFinite(windowMinRaw) && windowMinRaw > 0 ? windowMinRaw : 30;
    const windowMs = windowMin * 60 * 1000;

    const all = await getFfEvents();
    const now = Date.now();

    // Find USD high-impact events coming up within the window (not yet happened)
    const upcoming = all
      .filter((e) => String(e.currency || "").toUpperCase() === "USD")
      .filter((e) => String(e.impact) === "high")
      .map((e) => ({ e, ts: e.ts }))
      .filter((x) => Number.isFinite(x.ts) && x.ts > now && x.ts - now <= windowMs)
      .sort((a, b) => a.ts - b.ts);

    if (upcoming.length === 0) return res.json({ ok: true, acted: false, reason: "no_upcoming" });

    const chatId = process.env.TELEGRAM_CHAT_ID || "-1003611276978";
    let posted = 0;

    for (const item of upcoming) {
      const refMs = item.ts;
      const kind = "news_preview";

      // De-dupe: only post once per event
      const insertedAt = now;
      await db.execute({
        sql: "INSERT OR IGNORE INTO ea_notifs (symbol,kind,ref_ms,created_at_ms) VALUES (?,?,?,?)",
        args: ["USD", kind, refMs, insertedAt],
      });
      const chk = await db.execute({
        sql: "SELECT created_at_ms FROM ea_notifs WHERE symbol=? AND kind=? AND ref_ms=?",
        args: ["USD", kind, refMs],
      });
      const createdAt = chk.rows?.[0]?.created_at_ms != null ? Number(chk.rows[0].created_at_ms) : NaN;
      if (!(Number.isFinite(createdAt) && createdAt === insertedAt)) continue;

      const minsLeft = Math.max(1, Math.round((item.ts - now) / 60000));
      const title = String(item.e.title || item.e.event || "USD High Impact");
      const forecast = item.e.forecast != null ? String(item.e.forecast) : "—";
      const prev = item.e.previous != null ? String(item.e.previous) : null;

      // Format event time in UTC for the group
      const eventDate = new Date(item.ts);
      const utcTime = eventDate.toISOString().slice(11, 16) + " UTC";

      let msg = `⚠️ #NEWS in ${minsLeft} min: ${title} (USD High)\n`;
      msg += `🕐 ${utcTime}\n`;
      msg += prev
        ? `📊 Forecast: ${forecast} | Previous: ${prev}\n`
        : `📊 Forecast: ${forecast}\n`;
      msg += `⏸ Trading paused until release`;

      await tgSendMessage({ chatId, text: msg });
      posted++;
    }

    return res.json({ ok: true, acted: posted > 0, posted, upcoming: upcoming.length });
  } catch (e) {
    return res.status(500).json({ ok: false, error: "auto_news_preview_failed", message: String(e?.message || e) });
  }
}
app.post("/auto/news/preview/run", autoNewsPreviewHandler);
app.get("/auto/news/preview/run", autoNewsPreviewHandler);

// Re-renders the Telegram OPEN message of every active signal with a live
// PnL progress block. Returns { ok, acted, updated, errors, total, reason? }.
// Called by both /auto/signal/live-update/run and the internal interval.
async function _runLivePnlUpdate() {
  const db = await getDb();
  if (!db) return { ok: false, error: "db_unavailable" };

  // Active signals (last 24h) that have a Telegram open-message we can edit.
  // Older orphans are skipped: their TG messages are usually deleted/expired.
  const since = Date.now() - 24 * 60 * 60 * 1000;
  const rows = await db.execute({
    sql:
      "SELECT id,symbol,direction,sl,tp_json,risk_pct,comment,created_at_ms," +
      "tg_open_chat_id,tg_open_message_id " +
      "FROM signals " +
      "WHERE status IN ('new','active') " +
      "AND created_at_ms >= ? " +
      "AND tg_open_chat_id IS NOT NULL AND tg_open_message_id IS NOT NULL " +
      "ORDER BY created_at_ms DESC LIMIT 20",
    args: [since],
  });

  if (!last || !Number.isFinite(Number(last.bid)) || !Number.isFinite(Number(last.ask))) {
    return { ok: true, acted: false, reason: "no_price_yet", updated: 0, total: (rows.rows || []).length };
  }
  const bid = Number(last.bid);
  const ask = Number(last.ask);

  const masterLogin = String(process.env.MASTER_LOGIN || process.env.MAIN_ACCOUNT_LOGIN || "511253083").trim();

  let updated = 0;
  const errors = [];
  for (const r of rows.rows || []) {
      try {
        const dir = String(r.direction || "").toUpperCase();
        // For BUY we exit at bid; for SELL we exit at ask. Use as current "mark".
        const cur = dir === "BUY" ? bid : ask;

        let tpArr = [];
        try { tpArr = JSON.parse(String(r.tp_json || "[]")); } catch {}
        const tp = Array.isArray(tpArr) && tpArr.length ? Number(tpArr[0]) : null;
        const sl = Number(r.sl);
        if (!Number.isFinite(sl) || !Number.isFinite(tp)) continue;

        // Master's fill price = the public "entry" we show. If master hasn't
        // executed yet, leave undefined so the block omits the Entry line.
        let entry = null;
        try {
          const ex = await db.execute({
            sql: "SELECT fill_price FROM signal_exec2 WHERE signal_id=? AND account_login=? LIMIT 1",
            args: [String(r.id), masterLogin],
          });
          const fp = ex.rows?.[0]?.fill_price;
          if (fp != null && Number.isFinite(Number(fp))) entry = Number(fp);
        } catch { /* signal_exec2 missing or query fails — skip entry */ }

        const text = formatSignalCaption({
          id: r.id,
          symbol: r.symbol,
          direction: dir,
          riskPct: r.risk_pct,
          comment: r.comment,
          live: {
            direction: dir,
            sl,
            tp,
            currentPrice: cur,
            openedAtMs: Number(r.created_at_ms) || null,
            entry,
          },
        });

        // Signal open messages are sent as photo+caption (mascot image), so
        // editMessageText fails with "no text in the message to edit". Try
        // text first (for older text-only sends), fall back to caption.
        try {
          await tgEditMessageText({
            chatId: r.tg_open_chat_id,
            messageId: r.tg_open_message_id,
            text,
          });
        } catch (e1) {
          const m = String(e1?.message || e1);
          if (/no text in the message|message to edit not found/i.test(m)) {
            if (/not found/i.test(m)) throw e1;
            await tgEditMessageCaption({
              chatId: r.tg_open_chat_id,
              messageId: r.tg_open_message_id,
              caption: text,
            });
          } else {
            throw e1;
          }
        }
        updated++;
      } catch (e) {
        const msg = String(e?.message || e);
        // Telegram returns "message is not modified" when text is identical to
        // the previous edit — that's a no-op, not an error worth flagging.
        if (!/not modified/i.test(msg)) errors.push({ id: r.id, error: msg });
      }
    }

  return { ok: true, acted: updated > 0, updated, errors, total: (rows.rows || []).length };
}

// GET/POST /auto/signal/live-update/run — external cron entrypoint.
// Also runs internally every 20s (see bootstrap setInterval).
async function autoSignalLiveUpdateHandler(req, res) {
  try {
    const result = await _runLivePnlUpdate();
    return res.json(result);
  } catch (e) {
    return res.status(500).json({ ok: false, error: "auto_signal_live_update_failed", message: String(e?.message || e) });
  }
}
app.post("/auto/signal/live-update/run", autoSignalLiveUpdateHandler);
app.get("/auto/signal/live-update/run", autoSignalLiveUpdateHandler);

// GET/POST /auto/daily/plan/run (simple no-LLM plan)
async function autoDailyPlanHandler(req, res) {
  try {
    const symbol = req.query.symbol ? String(req.query.symbol).toUpperCase() : "XAUUSD";

    // if USD high-impact within 30m => NEWS PAUSE
    const all = await getFfEvents();
    const now = Date.now();
    const soon = all
      .filter((e) => String(e.currency || "").toUpperCase() === "USD")
      .filter((e) => String(e.impact) === "high")
      .map((e) => e.ts)
      .filter((ts) => Number.isFinite(ts) && ts > now && ts <= now + 30 * 60 * 1000)[0];
    if (soon) {
      const chatId = process.env.TELEGRAM_CHAT_ID || "-1003611276978";
      await tgSendMessage({ chatId, text: "#UPDATE: NEWS PAUSE" });
      return res.json({ ok: true, acted: true, reason: "news_pause" });
    }

    // De-dupe: only post once per 2h window per symbol (prevents spam if cron hits too often).
    const planWindowMs = 2 * 60 * 60 * 1000;
    const planBucketMs = Math.floor(Date.now() / planWindowMs) * planWindowMs;

    // Prefer persistent de-dupe when DB is available; otherwise best-effort in-memory.
    const db = await getDb();
    if (db) {
      const kind = "daily_plan";
      const insertedAt = Date.now();
      await db.execute({
        sql: "INSERT OR IGNORE INTO ea_notifs (symbol,kind,ref_ms,created_at_ms) VALUES (?,?,?,?)",
        args: [symbol, kind, planBucketMs, insertedAt],
      });
      const chk = await db.execute({
        sql: "SELECT created_at_ms FROM ea_notifs WHERE symbol=? AND kind=? AND ref_ms=?",
        args: [symbol, kind, planBucketMs],
      });
      const createdAt = chk.rows?.[0]?.created_at_ms != null ? Number(chk.rows[0].created_at_ms) : NaN;
      const notify = Number.isFinite(createdAt) && createdAt === insertedAt;
      if (!notify) {
        return res.json({ ok: true, acted: false, reason: "dedup_2h" });
      }
    } else {
      // In-memory fallback
      if (!globalThis.__flexbotPlanLast) globalThis.__flexbotPlanLast = new Map();
      const last = globalThis.__flexbotPlanLast.get(symbol) || 0;
      if (Date.now() - last < planWindowMs) {
        return res.json({ ok: true, acted: false, reason: "dedup_2h_mem" });
      }
      globalThis.__flexbotPlanLast.set(symbol, Date.now());
    }

    const p = await fetchJson(`${INTERNAL_BASE}/price?symbol=${encodeURIComponent(symbol)}`);
    const c15 = await fetchJson(`${INTERNAL_BASE}/candles?symbol=${encodeURIComponent(symbol)}&interval=15m&limit=192`);
    if (!p?.ok || !c15?.ok || !Array.isArray(c15?.candles) || c15.candles.length < 32)
      return res.status(502).json({ ok: false, error: "data_failed" });

    const price = Number(p.bid != null ? p.bid : p.price);
    const candles = c15.candles;

    // Compute levels from recent range; if feed is flat/buggy, expand window.
    function rangeFromLast(n) {
      const slice = candles.slice(-n);
      const highs = slice.map((x) => Number(x.high)).filter((v) => Number.isFinite(v));
      const lows = slice.map((x) => Number(x.low)).filter((v) => Number.isFinite(v));
      if (highs.length === 0 || lows.length === 0) return null;
      const hi = Math.max(...highs);
      const lo = Math.min(...lows);
      if (!Number.isFinite(hi) || !Number.isFinite(lo)) return null;
      return { hi, lo, mid: (hi + lo) / 2 };
    }

    let r = rangeFromLast(32) || rangeFromLast(64) || rangeFromLast(192);
    if (!r) return res.status(502).json({ ok: false, error: "range_failed" });

    // If the range is too tight (or identical), expand window; if still flat, fallback around current price.
    if (Math.abs(r.hi - r.lo) < 0.5) {
      r = rangeFromLast(192) || r;
    }
    if (Math.abs(r.hi - r.lo) < 0.5) {
      // fallback: simple bands around current price
      const p0 = Number.isFinite(price) ? price : r.mid;
      r = { hi: p0 + 5, mid: p0, lo: p0 - 5 };
    }

    const lvl1 = Number(r.hi.toFixed(2));
    const lvl2 = Number(r.mid.toFixed(2));
    const lvl3 = Number(r.lo.toFixed(2));

    const riskPct = 0.5;

    const msg =
      `#PLAN ${symbol}\n` +
      `Levels: ${lvl1} / ${lvl2} / ${lvl3}\n` +
      `BUY | Entry ${lvl2} | SL ${lvl3} | TP1–TP3 RR | Invalidation < ${lvl3} | Risk ${riskPct}% | Bounce / reclaim\n` +
      `SELL | Entry ${lvl2} | SL ${lvl1} | TP1–TP3 RR | Invalidation > ${lvl1} | Risk ${riskPct}% | Reject / breakdown`;

    const chatId = process.env.TELEGRAM_CHAT_ID || "-1003611276978";
    await tgSendMessage({ chatId, text: msg });
    return res.json({ ok: true, acted: true });
  } catch (e) {
    return res.status(500).json({ ok: false, error: "auto_daily_plan_failed", message: String(e?.message || e) });
  }
}
app.post("/auto/daily/plan/run", autoDailyPlanHandler);
app.get("/auto/daily/plan/run", autoDailyPlanHandler);

// Hype "market is opening" announcement for the Telegram group: nudges people
// to (re)enable their EA and—if they're not in yet—to join before the action
// starts. Fired automatically by the internal scheduler at the weekly open
// (Monday morning, Amsterdam) and also reachable via /auto/market/open/run.
//
// De-duped per Amsterdam calendar day so it posts at most once a day, no matter
// how often the scheduler or an external cron pokes it (unless force=true).
async function _runMarketOpenAnnouncement({ symbol = "XAUUSD", chatId, force = false } = {}) {
  const targetChat = chatId || process.env.TELEGRAM_CHAT_ID || "-1003611276978";

  if (!force) {
    const dayBucketMs = startOfDayMsInTz("Europe/Amsterdam");
    const db = await getDb();
    if (db && Number.isFinite(dayBucketMs)) {
      const kind = "market_open";
      const insertedAt = Date.now();
      await db.execute({
        sql: "INSERT OR IGNORE INTO ea_notifs (symbol,kind,ref_ms,created_at_ms) VALUES (?,?,?,?)",
        args: [symbol, kind, dayBucketMs, insertedAt],
      });
      const chk = await db.execute({
        sql: "SELECT created_at_ms FROM ea_notifs WHERE symbol=? AND kind=? AND ref_ms=?",
        args: [symbol, kind, dayBucketMs],
      });
      const createdAt = chk.rows?.[0]?.created_at_ms != null ? Number(chk.rows[0].created_at_ms) : NaN;
      const notify = Number.isFinite(createdAt) && createdAt === insertedAt;
      if (!notify) return { ok: true, acted: false, reason: "dedup_day" };
    } else {
      // In-memory fallback when DB is unavailable: once per ~12h.
      if (!globalThis.__flexbotOpenLast) globalThis.__flexbotOpenLast = new Map();
      const last = globalThis.__flexbotOpenLast.get(symbol) || 0;
      if (Date.now() - last < 12 * 60 * 60 * 1000) {
        return { ok: true, acted: false, reason: "dedup_day_mem" };
      }
      globalThis.__flexbotOpenLast.set(symbol, Date.now());
    }
  }

  // Public site for the "join now" CTA (overridable via env).
  const joinUrl = (process.env.TELEGRAM_JOIN_URL || process.env.TELEGRAM_GROUP_LINK || "https://www.fxflexbot.com").trim();

  const lines = [
    `🟢 MARKET IS OPENING! 🟢`,
    ``,
    `The wait is over — Flexbot is locked and loaded 🚀`,
    ``,
    `⏰ EA on, VPS running? Perfect.`,
    `📈 The first setups roll in as soon as the market moves.`,
    ``,
    `Not in yet? Jump in now before the action starts 👇`,
    `👉 ${joinUrl}`,
  ];

  await tgSendMessage({ chatId: targetChat, text: lines.join("\n") });
  return { ok: true, acted: true };
}

// GET/POST /auto/market/open/run
//   ?chat_id=...  override target chat (debug / DM preview)
//   ?force=1      skip the per-day de-dupe (manual test)
async function autoMarketOpenHandler(req, res) {
  try {
    const symbol = req.query.symbol ? String(req.query.symbol).toUpperCase() : "XAUUSD";
    const chatId = req.query.chat_id != null ? String(req.query.chat_id).trim() : "";
    const force = String(req.query.force || "") === "1" || String(req.query.force || "").toLowerCase() === "true";
    const r = await _runMarketOpenAnnouncement({ symbol, chatId, force });
    return res.json(r);
  } catch (e) {
    return res.status(500).json({ ok: false, error: "auto_market_open_failed", message: String(e?.message || e) });
  }
}
app.post("/auto/market/open/run", autoMarketOpenHandler);
app.get("/auto/market/open/run", autoMarketOpenHandler);

// GET/POST /auto/daily/recap/run (simple no-LLM recap)
async function autoDailyRecapHandler(req, res) {
  try {
    const db = await getDb();
    // Optional ?chat_id= override for debugging: lets the owner trigger a
    // recap to their own DM (e.g. 8210317741) instead of the public group.
    const chatIdOverride = req.query.chat_id != null ? String(req.query.chat_id).trim() : "";
    const chatId = chatIdOverride || process.env.TELEGRAM_CHAT_ID || "-1003611276978";

    if (!db) {
      await tgSendMessage({ chatId, text: "#RECAP XAUUSD\nNo data." });
      return res.json({ ok: true, acted: true, reason: "no_db" });
    }

    const symbol = req.query.symbol ? String(req.query.symbol).toUpperCase() : "XAUUSD";

    // Use Amsterdam start-of-day (rollover expectation).
    const startMs = startOfDayMsInTz("Europe/Amsterdam");
    const startMsSafe = Number.isFinite(startMs)
      ? startMs
      : (() => {
          const s = new Date();
          s.setHours(0, 0, 0, 0);
          return s.getTime();
        })();

    // Closed trades only.
    const q = await db.execute({
      sql:
        "SELECT id,direction,close_outcome,close_result,closed_at_ms FROM signals " +
        "WHERE symbol=? AND status='closed' AND closed_at_ms IS NOT NULL AND closed_at_ms >= ? " +
        "ORDER BY closed_at_ms ASC",
      args: [symbol, startMsSafe],
    });

    const rows = q.rows || [];

    const parseUsd = (s) => {
      const raw = String(s ?? "");
      const n = Number(raw.replace(/[^0-9.+-]/g, ""));
      return Number.isFinite(n) ? n : 0;
    };

    const items = rows.map((r) => {
      const dir = r.direction != null ? String(r.direction).toUpperCase() : "-";
      const out = r.close_outcome != null ? String(r.close_outcome) : "-";
      const resu = r.close_result != null ? String(r.close_result) : "-";
      const usd = parseUsd(resu);
      return { dir, out, resu, usd };
    });

    const totalUsd = items.reduce((a, x) => a + (Number.isFinite(x.usd) ? x.usd : 0), 0);

    // Percent: use stored daily start BALANCE (written by /ea/status) if available.
    let startBalance = null;
    try {
      const fp = riskStatePath("balance-day", symbol);
      const st = readJsonFileSafe(fp, null);
      if (st && Number.isFinite(Number(st.startBalance)) && Number(st.startBalance) > 0) {
        startBalance = Number(st.startBalance);
      }
    } catch {
      startBalance = null;
    }
    if (startBalance == null) {
      const envBal = Number(process.env.DAILY_START_BALANCE_USD || process.env.START_BALANCE_USD || 0);
      if (Number.isFinite(envBal) && envBal > 0) startBalance = envBal;
    }

    const pct = startBalance ? (totalUsd / startBalance) * 100 : null;

    const sign = (n) => (n > 0 ? "+" : n < 0 ? "-" : "");
    const fmtNum = (n) => {
      const v = Math.abs(Number(n) || 0);
      try {
        return new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(v);
      } catch {
        return v.toFixed(2);
      }
    };
    const fmtUsd = (n) => `${sign(n)}${fmtNum(n)} USD`;
    const fmtPct = (n) => `${sign(n)}${fmtNum(n)}%`;

    if (!items.length) {
      await tgSendMessage({ chatId, text: `#RECAP ${symbol}\nNo closed trades today.` });
      return res.json({ ok: true, acted: true, closed: 0, totalUsd: 0, start_ms: startMsSafe });
    }

    const lines = items.map((x, i) => {
      let outShort = String(x.out || "-").replace(/\s+/g, " ").trim();
      // Shorten: "SL hit" -> "SL" (Boss request)
      if (outShort.toLowerCase() === "sl hit") outShort = "SL";

      const resShort = String(x.resu || "-").replace(/\s+/g, " ").trim();
      return `${i + 1}) ${x.dir} | ${outShort} | ${resShort}`;
    });

    const dayLabel = (() => {
      try {
        const dk = dayKeyInTz("Europe/Amsterdam");
        return `Day: ${dk}`;
      } catch {
        return "";
      }
    })();

    const totalUsdStr = fmtUsd(totalUsd);
    const totalPctStr = pct != null ? fmtPct(pct) : null;

    // Render recap as PNG pages.
    // Keep in sync with createDailyRecapSvg layout constants.
    const perPage = lines.length > 10 ? 18 : 12;
    const pages = Math.max(1, Math.ceil(lines.length / perPage));
    for (let p = 0; p < pages; p++) {
      const chunk = lines.slice(p * perPage, (p + 1) * perPage);
      const svg = createDailyRecapSvg({
        symbol,
        dayLabel,
        closedCount: items.length,
        totalUsdStr,
        totalPctStr,
        lines: chunk,
        page: p + 1,
        pages,
      });
      const pngBuf = renderSvgToPngBuffer(svg);
      await tgSendPhoto({ chatId, photo: pngBuf, caption: p === 0 ? `#RECAP ${symbol}` : undefined });
    }

    // Post TOP 3 trades of the day (by +USD) after the recap.
    const top = items
      .filter((x) => Number.isFinite(x.usd) && x.usd > 0)
      .slice()
      .sort((a, b) => (b.usd || 0) - (a.usd || 0))
      .slice(0, 3)
      .map((x, i) => ({
        rank: i + 1,
        dir: x.dir,
        out: String(x.out || "").toUpperCase().includes("TP") ? "TP" : "",
        usdStr: fmtUsd(x.usd),
      }));
    if (top.length) {
      const svgTop = createTopTradesSvg({ symbol, dayLabel, items: top });
      const pngTop = renderSvgToPngBuffer(svgTop);
      await tgSendPhoto({ chatId, photo: pngTop, caption: "TOP TRADES" });
    }

    return res.json({ ok: true, acted: true, closed: items.length, totalUsd, pct, startBalance, start_ms: startMsSafe, pages, top_trades_posted: top.length });
  } catch (e) {
    return res.status(500).json({ ok: false, error: "auto_daily_recap_failed", message: String(e?.message || e) });
  }
}
app.post("/auto/daily/recap/run", autoDailyRecapHandler);
app.get("/auto/daily/recap/run", autoDailyRecapHandler);

// GET/POST /auto/daily/toptrades/run (posts TOP 3 by +USD)
async function autoDailyTopTradesHandler(req, res) {
  try {
    const db = await getDb();
    const chatId = process.env.TELEGRAM_CHAT_ID || "-1003611276978";

    if (!db) {
      await tgSendMessage({ chatId, text: "TOP TRADES\nNo data." });
      return res.json({ ok: true, acted: true, reason: "no_db" });
    }

    const symbol = req.query.symbol ? String(req.query.symbol).toUpperCase() : "XAUUSD";
    const startMs = startOfDayMsInTz("Europe/Amsterdam");

    const q = await db.execute({
      sql:
        "SELECT direction,close_outcome,close_result,closed_at_ms FROM signals " +
        "WHERE symbol=? AND status='closed' AND closed_at_ms IS NOT NULL AND closed_at_ms >= ? " +
        "ORDER BY closed_at_ms ASC",
      args: [symbol, startMs],
    });

    const rows = q.rows || [];

    const parseUsd = (s) => {
      const raw = String(s ?? "");
      const n = Number(raw.replace(/[^0-9.+-]/g, ""));
      return Number.isFinite(n) ? n : 0;
    };

    const items = rows.map((r) => {
      const dir = r.direction != null ? String(r.direction).toUpperCase() : "-";
      const out = r.close_outcome != null ? String(r.close_outcome) : "-";
      const resu = r.close_result != null ? String(r.close_result) : "-";
      const usd = parseUsd(resu);
      return { dir, out, resu, usd };
    });

    const sign = (n) => (n > 0 ? "+" : n < 0 ? "-" : "");
    const fmtNum = (n) => {
      const v = Math.abs(Number(n) || 0);
      try {
        return new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(v);
      } catch {
        return v.toFixed(2);
      }
    };
    const fmtUsd = (n) => `${sign(n)}${fmtNum(n)} USD`;

    const dayLabel = (() => {
      try {
        const dk = dayKeyInTz("Europe/Amsterdam");
        return `Day: ${dk}`;
      } catch {
        return "";
      }
    })();

    const top = items
      .filter((x) => Number.isFinite(x.usd) && x.usd > 0)
      .slice()
      .sort((a, b) => (b.usd || 0) - (a.usd || 0))
      .slice(0, 3)
      .map((x, i) => ({
        rank: i + 1,
        dir: x.dir,
        out: String(x.out || "").toUpperCase().includes("TP") ? "TP" : "",
        usdStr: fmtUsd(x.usd),
      }));

    if (!top.length) {
      await tgSendMessage({ chatId, text: "TOP TRADES\nNo winning trades today." });
      return res.json({ ok: true, acted: true, posted: 0 });
    }

    const svg = createTopTradesSvg({ symbol, dayLabel, items: top });
    const pngBuf = renderSvgToPngBuffer(svg);
    await tgSendPhoto({ chatId, photo: pngBuf, caption: "TOP TRADES" });

    return res.json({ ok: true, acted: true, posted: top.length, symbol, startMs });
  } catch (e) {
    return res.status(500).json({ ok: false, error: "auto_daily_toptrades_failed", message: String(e?.message || e) });
  }
}
app.post("/auto/daily/toptrades/run", autoDailyTopTradesHandler);
app.get("/auto/daily/toptrades/run", autoDailyTopTradesHandler);

// GET/POST /auto/weekly/recap/run (Mon–Fri mini overview, posts 1 PNG)
async function autoWeeklyRecapHandler(req, res) {
  try {
    const db = await getDb();
    const chatId = process.env.TELEGRAM_CHAT_ID || "-1003611276978";

    if (!db) {
      await tgSendMessage({ chatId, text: "WEEKLY RECAP\nNo data." });
      return res.json({ ok: true, acted: true, reason: "no_db" });
    }

    const symbol = req.query.symbol ? String(req.query.symbol).toUpperCase() : "XAUUSD";

    // Range: Monday 00:00 → Saturday 00:00 (Amsterdam) — covers full Mon–Fri closes.
    const nowMs = Date.now();
    const parts = inAmsterdamParts(nowMs);
    const d = new Date(Date.UTC(parts.y, parts.m - 1, parts.d, 0, 0, 0, 0));
    // JS: 0=Sun..6=Sat; we want Monday as 1
    const dow = d.getUTCDay();
    const mondayOffset = (dow + 6) % 7; // Mon->0, Tue->1, ... Sun->6
    const monday = new Date(d);
    monday.setUTCDate(d.getUTCDate() - mondayOffset);
    const startMs = monday.getTime();
    const endMs = startMs + 5 * 24 * 60 * 60 * 1000; // Sat 00:00 (includes Friday)

    const q = await db.execute({
      sql:
        "SELECT direction,close_outcome,close_result,closed_at_ms FROM signals " +
        "WHERE symbol=? AND status='closed' AND closed_at_ms IS NOT NULL AND closed_at_ms >= ? AND closed_at_ms < ? " +
        "ORDER BY closed_at_ms ASC",
      args: [symbol, startMs, endMs],
    });

    const rows = q.rows || [];

    const parseUsd = (s) => {
      const raw = String(s ?? "");
      const n = Number(raw.replace(/[^0-9.+-]/g, ""));
      return Number.isFinite(n) ? n : 0;
    };

    // Use stored daily start equity (same as daily recap) for pct approximation.
    let startEquity = null;
    try {
      const fp = riskStatePath("risk-day", symbol);
      const st = readJsonFileSafe(fp, null);
      if (st && Number.isFinite(Number(st.startEquity)) && Number(st.startEquity) > 0) {
        startEquity = Number(st.startEquity);
      }
    } catch {
      startEquity = null;
    }
    if (startEquity == null) {
      const envEq = Number(process.env.DAILY_START_EQUITY_USD || process.env.START_EQUITY_USD || 0);
      if (Number.isFinite(envEq) && envEq > 0) startEquity = envEq;
    }

    const sign = (n) => (n > 0 ? "+" : n < 0 ? "-" : "");
    const fmtNum = (n) => {
      const v = Math.abs(Number(n) || 0);
      try {
        return new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(v);
      } catch {
        return v.toFixed(2);
      }
    };
    const fmtUsd = (n) => `${sign(n)}${fmtNum(n)} USD`;
    const fmtPct = (n) => `${sign(n)}${fmtNum(n)}%`;

    const dayKey = (tsMs) => {
      const p = inAmsterdamParts(tsMs);
      return `${p.y}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
    };

    // Prepare buckets for Mon–Fri
    const days = [];
    const labels = ["Mon", "Tue", "Wed", "Thu", "Fri"];
    for (let i = 0; i < 5; i++) {
      const t0 = startMs + i * 24 * 60 * 60 * 1000;
      days.push({
        label: labels[i],
        key: dayKey(t0),
        trades: 0,
        usd: 0,
      });
    }

    for (const r of rows) {
      const ts = Number(r.closed_at_ms);
      if (!Number.isFinite(ts)) continue;
      const k = dayKey(ts);
      const idx = days.findIndex((d) => d.key === k);
      if (idx < 0) continue;
      days[idx].trades += 1;
      days[idx].usd += parseUsd(r.close_result);
    }

    const totalTrades = days.reduce((a, d) => a + d.trades, 0);
    const totalUsd = days.reduce((a, d) => a + d.usd, 0);
    const totalPct = startEquity ? (totalUsd / startEquity) * 100 : null;

    const weekLabel = (() => {
      const p0 = inAmsterdamParts(startMs);
      const p1 = inAmsterdamParts(endMs - 1);
      const a = `${p0.y}-${String(p0.m).padStart(2, "0")}-${String(p0.d).padStart(2, "0")}`;
      const b = `${p1.y}-${String(p1.m).padStart(2, "0")}-${String(p1.d).padStart(2, "0")}`;
      return `Week: ${a} → ${b}`;
    })();

    const dayOut = days.map((d) => ({
      label: d.label,
      trades: d.trades,
      usdStr: d.trades ? fmtUsd(d.usd) : "0.00 USD",
      pctStr: startEquity && d.trades ? fmtPct((d.usd / startEquity) * 100) : "",
    }));

    const svgInput = {
      symbol,
      weekLabel,
      totalTrades,
      totalUsdStr: fmtUsd(totalUsd),
      totalPctStr: totalPct != null ? fmtPct(totalPct) : "",
      days: dayOut,
    };
    if (String(req.query.debug || "") === "1") {
      return res.json({ ok: true, debug: true, svgInput, startEquity, rowCount: rows.length });
    }
    const svg = createWeeklyRecapSvg(svgInput);

    let pngBuf;
    try {
      pngBuf = renderSvgToPngBuffer(svg);
    } catch (renderErr) {
      console.error("weekly_recap_render_failed", renderErr?.message, { svgInput });
      throw renderErr;
    }

    // Preview mode: return PNG directly without posting to Telegram
    if (String(req.query.preview || "") === "1") {
      res.setHeader("Content-Type", "image/png");
      res.setHeader("Content-Length", pngBuf.length);
      return res.end(pngBuf);
    }

    await tgSendPhoto({ chatId, photo: pngBuf, caption: "WEEKLY RECAP" });

    return res.json({ ok: true, acted: true, symbol, startMs, endMs, totalTrades, totalUsd, totalPct, startEquity });
  } catch (e) {
    return res.status(500).json({ ok: false, error: "auto_weekly_recap_failed", message: String(e?.message || e) });
  }
}
app.post("/auto/weekly/recap/run", autoWeeklyRecapHandler);
app.get("/auto/weekly/recap/run", autoWeeklyRecapHandler);

app.get("/", (_, res) => res.send("ok"));

app.get("/debug/persistence", async (req, res) => {
  const url = process.env.TURSO_DATABASE_URL || process.env.DATABASE_URL || null;
  const authToken = process.env.TURSO_AUTH_TOKEN || process.env.DATABASE_AUTH_TOKEN || null;
  const enabled = Boolean(url && authToken);

  let urlHost = null;
  if (url) {
    try {
      // libsql://host
      const m = String(url).match(/^\w+:\/\/([^/]+)/);
      urlHost = m ? m[1] : null;
    } catch {
      urlHost = null;
    }
  }

  return res.json({
    ok: true,
    persistence_enabled: enabled,
    url_host: urlHost,
    tz: MT5_TZ,
    server_time: formatMt5(Date.now()),
  });
});

async function warmLoadFromDb() {
  const db = await getDb();
  if (!db) return;

  // Load last candles for any known symbols/intervals.
  const symRows = await db.execute("SELECT DISTINCT symbol FROM candles");
  const symbols = (symRows.rows || []).map((r) => String(r.symbol)).filter(Boolean);
  if (!symbols.length) return;

  const intervals = Object.keys(INTERVALS);

  for (const symbol of symbols) {
    for (const interval of intervals) {
      const rows = await db.execute({
        sql:
          "SELECT start_iso,end_iso,open,high,low,close,last_ts,gap,seeded FROM candles WHERE symbol=? AND interval=? ORDER BY start_ms DESC LIMIT ?",
        args: [symbol, interval, MAX_HISTORY_PER_SYMBOL],
      });

      const list = (rows.rows || [])
        .map((r) => ({
          symbol,
          interval,
          start: String(r.start_iso),
          end: String(r.end_iso),
          open: Number(r.open),
          high: Number(r.high),
          low: Number(r.low),
          close: Number(r.close),
          lastTs: r.last_ts != null ? Number(r.last_ts) : null,
          gap: Number(r.gap) === 1,
          seeded: Number(r.seeded) === 1,
        }))
        .filter((c) => [c.open, c.high, c.low, c.close].every(Number.isFinite))
        .reverse();

      if (!list.length) continue;

      const store = getOrCreateStore(symbol, interval);
      store.current = null;
      store.history = list.slice(Math.max(0, list.length - MAX_HISTORY_PER_SYMBOL));
    }
  }
}

// ============================================================
// MISSION CONTROL
// ============================================================

function mcAuthDashboard(req, res) {
  const key = req.query.key ? String(req.query.key) : "";
  const expected = process.env.DASHBOARD_KEY ? String(process.env.DASHBOARD_KEY) : "";
  if (!expected || !key || key !== expected) {
    res.status(401).json({ ok: false, error: "unauthorized" });
    return false;
  }
  return true;
}

function mcAuthBot(req, res) {
  const apiKey = req.header("x-api-key") || req.query.key || "";
  // BOT_API_KEY voor OpenClaw bots; valt terug op EA_API_KEY voor backwards compat
  const expected = String(process.env.BOT_API_KEY || process.env.EA_API_KEY || "");
  const dashKey = String(process.env.DASHBOARD_KEY || "");
  if ((!expected || apiKey !== expected) && (!dashKey || apiKey !== dashKey)) {
    res.status(401).json({ ok: false, error: "unauthorized" });
    return false;
  }
  return true;
}

// POST /api/mc/bot/heartbeat  (X-API-Key: EA_API_KEY)
// GET  /api/mc/bot/heartbeat?bot_id=...&status=...&last_action=...  (X-API-Key: EA_API_KEY)
async function mcHeartbeatHandler(req, res) {
  if (!mcAuthBot(req, res)) return;
  try {
    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_unavailable" });

    let body = {};
    try { body = JSON.parse(typeof req.body === "string" ? req.body : JSON.stringify(req.body)); } catch { /* ignore */ }

    const bot_id = String(body.bot_id || req.query.bot_id || "").trim();
    const name = String(body.name || req.query.name || body.bot_id || req.query.bot_id || "").trim();
    const status = String(body.status || req.query.status || "online").trim();
    const last_action = String(body.last_action || req.query.last_action || "").trim();

    if (!bot_id) return res.status(400).json({ ok: false, error: "bot_id_required" });

    await db.execute({
      sql: "INSERT OR REPLACE INTO bot_heartbeats (bot_id, name, status, last_action, updated_at_ms) VALUES (?,?,?,?,?)",
      args: [bot_id, name, status, last_action, Date.now()],
    });

    return res.json({ ok: true, bot_id });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
}
app.post("/api/mc/bot/heartbeat", mcHeartbeatHandler);
app.get("/api/mc/bot/heartbeat", mcHeartbeatHandler);

// GET /api/mc/bot/commands  (X-API-Key: EA_API_KEY)
app.get("/api/mc/bot/commands", async (req, res) => {
  if (!mcAuthBot(req, res)) return;
  try {
    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_unavailable" });

    const bot_id = req.query.bot_id ? String(req.query.bot_id).trim() : "";
    if (!bot_id) return res.status(400).json({ ok: false, error: "bot_id_required" });

    const rows = await db.execute({
      sql: "SELECT id, command, created_at_ms FROM bot_commands WHERE bot_id=? AND executed_at_ms IS NULL ORDER BY id ASC LIMIT 10",
      args: [bot_id],
    });

    const commands = (rows.rows || []).map((r) => ({
      id: Number(r.id),
      command: String(r.command),
      created_at_ms: Number(r.created_at_ms),
    }));

    // Mark fetched commands as executed
    if (commands.length > 0) {
      const ids = commands.map((c) => c.id);
      for (const id of ids) {
        await db.execute({
          sql: "UPDATE bot_commands SET executed_at_ms=? WHERE id=?",
          args: [Date.now(), id],
        });
      }
    }

    return res.json({ ok: true, bot_id, commands });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// POST /api/mc/bot/command  (?key=DASHBOARD_KEY)
app.post("/api/mc/bot/command", async (req, res) => {
  if (!mcAuthDashboard(req, res)) return;
  try {
    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_unavailable" });

    let body = {};
    try { body = JSON.parse(typeof req.body === "string" ? req.body : JSON.stringify(req.body)); } catch { /* ignore */ }

    const bot_id = String(body.bot_id || req.query.bot_id || "").trim();
    const command = String(body.command || req.query.command || "").trim();

    if (!bot_id) return res.status(400).json({ ok: false, error: "bot_id_required" });
    if (!["start", "stop", "restart"].includes(command)) {
      return res.status(400).json({ ok: false, error: "invalid_command", allowed: ["start", "stop", "restart"] });
    }

    await db.execute({
      sql: "INSERT INTO bot_commands (bot_id, command, created_at_ms) VALUES (?,?,?)",
      args: [bot_id, command, Date.now()],
    });

    return res.json({ ok: true, bot_id, command });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// DELETE /api/mc/ea  (?key=DASHBOARD_KEY&account_login=...&server=...&symbol=...)
app.delete("/api/mc/ea", async (req, res) => {
  if (!mcAuthDashboard(req, res)) return;
  try {
    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_unavailable" });
    const account_login = String(req.query.account_login || "").trim();
    const server = String(req.query.server || "").trim();
    const symbol = String(req.query.symbol || "XAUUSD").toUpperCase();
    if (!account_login) return res.status(400).json({ ok: false, error: "account_login_required" });
    await db.execute({
      sql: "DELETE FROM ea_positions WHERE account_login=? AND server=? AND symbol=?",
      args: [account_login, server, symbol],
    });
    return res.json({ ok: true, deleted: { account_login, server, symbol } });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// GET /api/mc/state  (?key=DASHBOARD_KEY)
app.get("/api/mc/state", async (req, res) => {
  if (!mcAuthDashboard(req, res)) return;
  try {
    const db = await getDb();

    // Market status
    const market = marketBlockedNow();

    // EA positions — alleen Flexbot test account
    const mcLogin = String(process.env.MC_GATE_ACCOUNT_LOGIN || process.env.MAIN_ACCOUNT_LOGIN || "511253083").trim();
    const mcServer = String(process.env.MC_GATE_SERVER || process.env.MAIN_ACCOUNT_SERVER || "FTMO-Server").trim();
    let eaPositions = [];
    if (db) {
      try {
        const rows = await db.execute({
          sql: "SELECT account_login, server, magic, symbol, has_position, equity, balance, updated_at_ms FROM ea_positions WHERE account_login=? AND server=? ORDER BY updated_at_ms DESC",
          args: [mcLogin, mcServer],
        });
        eaPositions = (rows.rows || []).map((r) => ({
          account_login: String(r.account_login),
          server: String(r.server),
          magic: Number(r.magic),
          symbol: String(r.symbol),
          has_position: Number(r.has_position) === 1,
          equity: r.equity != null ? Number(r.equity) : null,
          balance: r.balance != null ? Number(r.balance) : null,
          updated_at_ms: Number(r.updated_at_ms),
        }));
      } catch { /* ignore */ }
    }

    // Bot heartbeats
    let bots = [];
    let gateway = null;
    if (db) {
      try {
        const rows = await db.execute(
          "SELECT bot_id, name, status, last_action, updated_at_ms FROM bot_heartbeats ORDER BY bot_id ASC"
        );
        const nowMs = Date.now();
        for (const r of (rows.rows || [])) {
          const updMs = r.updated_at_ms != null ? Number(r.updated_at_ms) : 0;
          const ageMins = (nowMs - updMs) / 60000;
          const reported = String(r.status || "offline");
          // Heartbeat vers (<15 min) → gerapporteerde status; anders offline
          const status = ageMins < 15 ? reported : "offline";
          const entry = {
            bot_id: String(r.bot_id),
            name: String(r.name || r.bot_id),
            status,
            last_action: String(r.last_action || ""),
            updated_at_ms: updMs,
            age_mins: Math.round(ageMins),
          };
          if (r.bot_id === "_gateway") {
            gateway = entry;
          } else {
            bots.push(entry);
          }
        }
      } catch { /* ignore */ }
    }

    // Recent signals (last 10)
    let signals = [];
    if (db) {
      try {
        const rows = await db.execute(
          "SELECT id, symbol, direction, sl, tp_json, status, created_at_ms, closed_at_ms, close_outcome, close_result FROM signals ORDER BY created_at_ms DESC LIMIT 10"
        );
        signals = (rows.rows || []).map((r) => ({
          id: String(r.id),
          symbol: String(r.symbol),
          direction: String(r.direction),
          sl: r.sl != null ? Number(r.sl) : null,
          tp: (() => { try { return JSON.parse(String(r.tp_json))[0]; } catch { return null; } })(),
          status: String(r.status),
          created_at_ms: Number(r.created_at_ms),
          closed_at_ms: r.closed_at_ms != null ? Number(r.closed_at_ms) : null,
          close_outcome: r.close_outcome != null ? String(r.close_outcome) : null,
          close_result: r.close_result != null ? String(r.close_result) : null,
        }));
      } catch { /* ignore */ }
    }

    // ── Trade Gates evaluatie ──
    const symbol = "XAUUSD";
    const riskTz = String(process.env.RISK_TZ || "Europe/Prague");
    const maxDailyLossPct = 5;
    const maxConsecLossRaw = Number(process.env.MAX_CONSEC_LOSSES || 3);
    const maxConsecLosses = Number.isFinite(maxConsecLossRaw) && maxConsecLossRaw > 0 ? Math.floor(maxConsecLossRaw) : 3;

    const trade_gates = {
      market:          { pass: !market.blocked, reason: market.reason || null },
      news_blackout:   { pass: true, next_event: null },
      open_trade_lock: { pass: true, reason: null },
      cooldown:        { pass: true, remaining_min: 0 },
      daily_loss:      { pass: true, dd_pct: 0, max: maxDailyLossPct },
      consec_losses:   { pass: true, losses: 0, max: maxConsecLosses },
      trend_bias:      { pass: true, bias: "none" },
      verdict:         "ready",
      block_reason:    null,
      account:         mcLogin,
    };

    // Helper: zet eerste blokkerende gate
    function setBlocked(gateName) {
      if (!trade_gates.block_reason) {
        trade_gates.verdict = "blocked";
        trade_gates.block_reason = gateName;
      }
    }
    if (market.blocked) setBlocked("market");

    // News blackout
    try {
      const blackoutR = await fetchJson(`${INTERNAL_BASE}/news/blackout?currency=USD&impact=high&window_min=30`, 5000);
      if (blackoutR?.ok && blackoutR.blackout) {
        trade_gates.news_blackout.pass = false;
        trade_gates.news_blackout.next_event = blackoutR.next_event || null;
        trade_gates.news_blackout.end_ms = blackoutR.blackout_end_ms || null;
        setBlocked("news_blackout");
      }
    } catch { /* best effort */ }

    // Open trade lock (check Flexbot test account positie)
    try {
      const mcEa = eaPositions.find(ea => ea.account_login === mcLogin && ea.server === mcServer && ea.symbol === symbol);
      if (mcEa && mcEa.has_position) {
        const updAge = mcEa.updated_at_ms ? Date.now() - mcEa.updated_at_ms : Infinity;
        if (updAge <= 5 * 60 * 1000) { // alleen als status vers is (<5 min)
          trade_gates.open_trade_lock.pass = false;
          trade_gates.open_trade_lock.reason = "open_position_lock";
          setBlocked("open_trade_lock");
        }
      }
    } catch { /* best effort */ }

    // Cooldown
    let cooldownHasLastTrade = true;
    try {
      const cooldownMin = Number(process.env.AUTO_SCALP_COOLDOWN_MIN || 15);
      const cd = await fetchJson(`${INTERNAL_BASE}/ea/cooldown/status?symbol=${encodeURIComponent(symbol)}&cooldown_min=${encodeURIComponent(String(cooldownMin))}`, 5000);
      if (cd?.ok) {
        if (!cd.has_last_trade) cooldownHasLastTrade = false;
        if (cd.remaining_ms > 0) {
          trade_gates.cooldown.pass = false;
          trade_gates.cooldown.remaining_min = Math.ceil(cd.remaining_ms / 60000);
          setBlocked("cooldown");
        }
      }
    } catch { /* best effort */ }

    // Daily loss — lees state bestand (wordt bijgewerkt door EA /ea/status POST)
    try {
      const latestEa = eaPositions.find(ea => ea.account_login === mcLogin && ea.server === mcServer && ea.symbol === symbol && ea.equity != null);
      const currentEq = latestEa ? latestEa.equity : NaN;
      if (Number.isFinite(currentEq) && currentEq > 0) {
        const fp = riskStatePath("risk-day", symbol);
        const dayKey = dayKeyInTz(riskTz);
        const st = readJsonFileSafe(fp, { dayKey: "", startEquity: null });
        const startEq = Number(st?.startEquity);
        const valid = Number.isFinite(startEq) && startEq > 0 && st.dayKey === dayKey;
        if (valid) {
          const ddPct = Math.max(0, ((startEq - currentEq) / startEq) * 100.0);
          trade_gates.daily_loss.dd_pct = Number(ddPct.toFixed(2));
          trade_gates.daily_loss.start_equity = Number(startEq.toFixed(2));
          trade_gates.daily_loss.current_equity = Number(currentEq.toFixed(2));
          trade_gates.daily_loss.max = maxDailyLossPct;
          if (ddPct >= maxDailyLossPct) {
            trade_gates.daily_loss.pass = false;
            setBlocked("daily_loss");
          }
        } else {
          // Geen data van vandaag — toon huidige equity, geen drawdown
          trade_gates.daily_loss.dd_pct = 0;
          trade_gates.daily_loss.start_equity = null;
          trade_gates.daily_loss.current_equity = Number(currentEq.toFixed(2));
          trade_gates.daily_loss.max = maxDailyLossPct;
        }
      }
    } catch { /* best effort */ }

    // Consecutive losses (read-only)
    try {
      const consec = getConsecutiveLosses({ symbol, tz: riskTz });
      const losses = Number(consec?.losses || 0);
      trade_gates.consec_losses.losses = losses;
      if (losses >= maxConsecLosses) {
        trade_gates.consec_losses.pass = false;
        setBlocked("consec_losses");
      }
    } catch { /* best effort */ }

    // Trend bias + signal preparation data
    let signal_prep = { available: false };
    try {
      const candlesR = await fetchJson(`${INTERNAL_BASE}/candles?symbol=${encodeURIComponent(symbol)}&interval=5m&limit=120`, 5000);
      if (candlesR?.ok && Array.isArray(candlesR?.candles)) {
        // Use EMA 10/30 for trend bias — same as auto/scalp/run
        const biasR = trendBiasFromCandles(candlesR.candles, 10, 30);
        trade_gates.trend_bias.bias = biasR.bias || "none";
        if (!biasR.ok) {
          trade_gates.trend_bias.pass = false;
          setBlocked("trend_bias");
        }

        // Signal preparation: EMA values, price, computed SL/TP
        const arr = candlesR.candles;
        const closes = arr.map((c) => Number(c.close)).filter((x) => Number.isFinite(x));
        const emaFast = closes.length >= 12 ? ema(closes.slice(-Math.max(30, 32)), 10) : NaN;
        const emaSlow = closes.length >= 32 ? ema(closes.slice(-Math.max(90, 32)), 30) : NaN;
        const lastClose = closes.length > 0 ? closes[closes.length - 1] : NaN;
        const last12 = arr.slice(-12);
        const rangeHigh = Math.max(...last12.map((c) => Number(c.high)));
        const rangeLow = Math.min(...last12.map((c) => Number(c.low)));

        // Compute what auto/scalp would do (biasR is already EMA 10/30)
        const scalpBias = biasR;
        const pointRaw = Number(process.env.XAUUSD_POINT || 0.01);
        const point = Number.isFinite(pointRaw) && pointRaw > 0 ? pointRaw : 0.01;
        const fixedSlPts = Number(process.env.AUTO_SCALP_FIXED_SL_POINTS || 1000);
        const fixedRr = 1.5;
        const slDist = fixedSlPts * point;
        const direction = scalpBias.ok ? scalpBias.bias : "?";
        const prepEntry = lastClose;
        const prepSl = direction === "SELL" ? prepEntry + slDist : direction === "BUY" ? prepEntry - slDist : null;
        const prepTp = direction === "SELL" ? prepEntry - slDist * fixedRr : direction === "BUY" ? prepEntry + slDist * fixedRr : null;

        // Check which gates block (matching auto/scalp logic exactly)
        // auto/scalp checks: market → open_position_lock → blackout → cooldown (incl no_last_trade) → claim → candles → EMA 10/30 → daily_loss → consec_losses
        const blockers = [];
        if (trade_gates.market && !trade_gates.market.pass) blockers.push("Market gesloten");
        if (trade_gates.open_trade_lock && !trade_gates.open_trade_lock.pass) blockers.push("Open positie");
        if (trade_gates.news_blackout && !trade_gates.news_blackout.pass) blockers.push("News blackout");
        if (!cooldownHasLastTrade) blockers.push("Nog geen eerste trade (no_last_trade)");
        if (trade_gates.cooldown && !trade_gates.cooldown.pass) blockers.push(`Cooldown (${trade_gates.cooldown.remaining_min}m)`);
        if (arr.length < 12) blockers.push("Te weinig candles (" + arr.length + "/12)");
        if (!scalpBias.ok) blockers.push("Geen trend bias (EMA 10/30)");
        if (trade_gates.daily_loss && !trade_gates.daily_loss.pass) blockers.push("Daily loss limiet");
        if (trade_gates.consec_losses && !trade_gates.consec_losses.pass) blockers.push("Max verliezen op rij");

        // Latest signal status
        const latestSig = signals.length > 0 ? signals[0] : null;
        const sigStatus = latestSig ? latestSig.status : "none";
        const sigAge = latestSig ? Math.round((Date.now() - latestSig.created_at_ms) / 60000) : null;

        signal_prep = {
          available: true,
          symbol,
          price: Number.isFinite(lastClose) ? Number(lastClose.toFixed(3)) : null,
          ema_fast_10: Number.isFinite(emaFast) ? Number(emaFast.toFixed(3)) : null,
          ema_slow_30: Number.isFinite(emaSlow) ? Number(emaSlow.toFixed(3)) : null,
          trend: direction,
          trend_strength: scalpBias.strength ? Number(scalpBias.strength.toFixed(4)) : 0,
          gate_trend_bias: biasR.ok ? biasR.bias : "?",
          range_high: Number.isFinite(rangeHigh) ? Number(rangeHigh.toFixed(3)) : null,
          range_low: Number.isFinite(rangeLow) ? Number(rangeLow.toFixed(3)) : null,
          next_entry: Number.isFinite(prepEntry) ? Number(prepEntry.toFixed(3)) : null,
          next_sl: prepSl != null && Number.isFinite(prepSl) ? Number(prepSl.toFixed(3)) : null,
          next_tp: prepTp != null && Number.isFinite(prepTp) ? Number(prepTp.toFixed(3)) : null,
          sl_distance_pts: fixedSlPts,
          rr: fixedRr,
          blockers,
          ready: blockers.length === 0,
          latest_signal_status: sigStatus,
          latest_signal_age_min: sigAge,
          candle_count: arr.length,
          cron: {
            last_call_ms: lastAutoScalpRun.ts || 0,
            last_result: lastAutoScalpRun.result || null,
            last_acted: lastAutoScalpRun.acted || false,
            last_direction: lastAutoScalpRun.direction || null,
            cooldown_min: lastAutoScalpRun.cooldown_min || 30,
            interval_min: 15,
            diag: lastAutoScalpRun.diag || null,
          },
        };
      }
    } catch { /* best effort */ }

    // ── Performance P/L (dag / week / maand) ──
    const performance = { day: null, week: null, month: null };
    if (db) {
      try {
        const parseUsdVal = (s) => { const n = Number(String(s ?? "").replace(/[^0-9.+-]/g, "")); return Number.isFinite(n) ? n : 0; };
        const tz = "Europe/Amsterdam";
        const nowMs = Date.now();

        // Start balance (voor percentage berekening)
        let startBal = null;
        try {
          const fp = riskStatePath("balance-day", symbol);
          const st = readJsonFileSafe(fp, null);
          if (st && Number.isFinite(Number(st.startBalance)) && Number(st.startBalance) > 0) startBal = Number(st.startBalance);
        } catch {}
        // Fallback naar equity
        if (!startBal) {
          const latestEa = eaPositions.find(ea => ea.account_login === mcLogin && ea.server === mcServer && ea.symbol === symbol && ea.balance != null);
          if (latestEa && latestEa.balance > 0) startBal = latestEa.balance;
        }

        // ─ DAG ─
        const dayStartMs = startOfDayMsInTz(tz, nowMs);
        if (Number.isFinite(dayStartMs)) {
          const dq = await db.execute({ sql: "SELECT close_result FROM signals WHERE symbol=? AND status='closed' AND closed_at_ms IS NOT NULL AND closed_at_ms >= ? ORDER BY closed_at_ms ASC", args: [symbol, dayStartMs] });
          const dayUsd = (dq.rows || []).reduce((a, r) => a + parseUsdVal(r.close_result), 0);
          const dayTrades = (dq.rows || []).length;
          performance.day = { usd: Number(dayUsd.toFixed(2)), pct: startBal ? Number(((dayUsd / startBal) * 100).toFixed(2)) : null, trades: dayTrades };
        }

        // ─ WEEK (maandag 00:00 Amsterdam) ─
        const dNow = new Date(nowMs);
        const ap = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(dNow);
        const gp = (t) => ap.find(p => p.type === t)?.value;
        const todayUtc = new Date(Date.UTC(Number(gp("year")), Number(gp("month")) - 1, Number(gp("day"))));
        const dow = todayUtc.getUTCDay();
        const monOffset = (dow + 6) % 7;
        const mondayUtc = new Date(todayUtc); mondayUtc.setUTCDate(todayUtc.getUTCDate() - monOffset);
        const weekStartMs = startOfDayMsInTz(tz, mondayUtc.getTime());
        if (Number.isFinite(weekStartMs)) {
          const wq = await db.execute({ sql: "SELECT close_result FROM signals WHERE symbol=? AND status='closed' AND closed_at_ms IS NOT NULL AND closed_at_ms >= ? ORDER BY closed_at_ms ASC", args: [symbol, weekStartMs] });
          const weekUsd = (wq.rows || []).reduce((a, r) => a + parseUsdVal(r.close_result), 0);
          const weekTrades = (wq.rows || []).length;
          performance.week = { usd: Number(weekUsd.toFixed(2)), pct: startBal ? Number(((weekUsd / startBal) * 100).toFixed(2)) : null, trades: weekTrades };
        }

        // ─ MAAND (1e van de maand 00:00 Amsterdam) ─
        const monthFirstUtc = new Date(Date.UTC(Number(gp("year")), Number(gp("month")) - 1, 1));
        const monthStartMs = startOfDayMsInTz(tz, monthFirstUtc.getTime());
        if (Number.isFinite(monthStartMs)) {
          const mq = await db.execute({ sql: "SELECT close_result FROM signals WHERE symbol=? AND status='closed' AND closed_at_ms IS NOT NULL AND closed_at_ms >= ? ORDER BY closed_at_ms ASC", args: [symbol, monthStartMs] });
          const monthUsd = (mq.rows || []).reduce((a, r) => a + parseUsdVal(r.close_result), 0);
          const monthTrades = (mq.rows || []).length;
          performance.month = { usd: Number(monthUsd.toFixed(2)), pct: startBal ? Number(((monthUsd / startBal) * 100).toFixed(2)) : null, trades: monthTrades };
        }
      } catch { /* best effort */ }
    }

    return res.json({
      ok: true,
      server_time_ms: Date.now(),
      market,
      gateway,
      ea_positions: eaPositions,
      bots,
      signals,
      trade_gates,
      signal_prep,
      performance,
    });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// POST /api/mc/reset-daily  (?key=DASHBOARD_KEY[&start_equity=N][&symbol=XAUUSD])
// Reset daily loss state. If start_equity is provided, sets it explicitly for today's
// dayKey (Europe/Prague); otherwise clears the file so the next /ea/status post recaptures.
app.post("/api/mc/reset-daily", (req, res) => {
  if (!mcAuthDashboard(req, res)) return;
  try {
    const symbol = String(req.query.symbol || "XAUUSD");
    const fp = riskStatePath("risk-day", symbol);
    const startEquityRaw = req.query.start_equity != null ? Number(req.query.start_equity) : null;

    if (Number.isFinite(startEquityRaw) && startEquityRaw > 0) {
      const tz = String(process.env.RISK_TZ || "Europe/Prague");
      const dayKey = dayKeyInTz(tz);
      const next = { dayKey, tz, startEquity: startEquityRaw, updatedAtMs: Date.now() };
      writeJsonFileSafe(fp, next);
      return res.json({ ok: true, set: next, file: fp });
    }

    writeJsonFileSafe(fp, { dayKey: "", startEquity: null, updatedAtMs: 0 });
    return res.json({ ok: true, reset: fp });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// TEMP: insert/update trade — remove after use
app.post("/api/mc/insert-trade", async (req, res) => {
  try {
    const key = req.query.key || req.body?.key;
    if (key !== (process.env.DASHBOARD_KEY || "Tanger2026@")) return res.status(401).json({ ok: false });
    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false });
    let b = req.body;
    if (typeof b === "string") try { b = JSON.parse(b); } catch { b = {}; }
    // Update existing signal by id
    if (b.update_id) {
      await db.execute({
        sql: `UPDATE signals SET close_outcome=?, close_result=?, closed_at_ms=? WHERE id=?`,
        args: [String(b.outcome || "closed"), String(b.result || "0 USD"), Number(b.closed_at_ms) || Date.now(), String(b.update_id)],
      });
      return res.json({ ok: true, updated: b.update_id });
    }
    const id = b.id || crypto.randomUUID();
    await db.execute({
      sql: `INSERT OR IGNORE INTO signals (id, symbol, direction, sl, tp_json, status, created_at_ms, closed_at_ms, close_outcome, close_result)
            VALUES (?, ?, ?, ?, ?, 'closed', ?, ?, ?, ?)`,
      args: [String(id), String(b.symbol || "XAUUSD"), String(b.direction || "BUY"), Number(b.sl) || 0, JSON.stringify(b.tp ? [Number(b.tp)] : []), Number(b.opened_at_ms) || Date.now(), Number(b.closed_at_ms) || Date.now(), String(b.outcome || "closed"), String(b.result || "0 USD")],
    });
    if (b.entry_price) {
      await db.execute({
        sql: `INSERT OR IGNORE INTO signal_exec2 (signal_id, account_login, server, fill_price, filled_at_ms, ok_mod) VALUES (?, '511253083', 'FTMO-Server', ?, ?, 1)`,
        args: [String(id), Number(b.entry_price), Number(b.opened_at_ms) || Date.now()],
      });
    }
    return res.json({ ok: true, id });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// GET /api/mc/trades  (?key=DASHBOARD_KEY&offset=0&limit=25) — paginated trade history
app.get("/api/mc/trades", async (req, res) => {
  if (!mcAuthDashboard(req, res)) return;
  const db = await getDb();
  if (!db) return res.json({ ok: true, trades: [], total: 0 });
  try {
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
    const countRow = await db.execute("SELECT COUNT(*) as cnt FROM signals");
    const total = Number(countRow.rows?.[0]?.cnt || 0);
    const rows = await db.execute({
      sql: "SELECT id, symbol, direction, sl, tp_json, comment, status, created_at_ms, closed_at_ms, close_outcome, close_result FROM signals ORDER BY created_at_ms DESC LIMIT ? OFFSET ?",
      args: [limit, offset],
    });
    const trades = (rows.rows || []).map((r) => ({
      id: String(r.id),
      symbol: String(r.symbol),
      direction: String(r.direction),
      sl: r.sl != null ? Number(r.sl) : null,
      tp: (() => { try { return JSON.parse(String(r.tp_json))[0]; } catch { return null; } })(),
      status: String(r.status),
      created_at_ms: Number(r.created_at_ms),
      closed_at_ms: r.closed_at_ms != null ? Number(r.closed_at_ms) : null,
      close_outcome: r.close_outcome != null ? String(r.close_outcome) : null,
      close_result: r.close_result != null ? String(r.close_result) : null,
      comment: r.comment != null ? String(r.comment) : null,
    }));
    return res.json({ ok: true, trades, total, offset, limit });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// GET /api/trades  — public endpoint for closed trades (website Live Results)
// Public endpoint for current active signal (no auth, CORS)
app.get("/api/active-signal", async (req, res) => {
  try {
    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_unavailable" });
    const symbol = (req.query.symbol ? String(req.query.symbol) : "XAUUSD").toUpperCase();
    const rows = await db.execute({
      sql: `SELECT s.id, s.symbol, s.direction, s.sl, s.tp_json, s.created_at_ms,
                   e.fill_price as entry_price
            FROM signals s
            LEFT JOIN signal_exec2 e ON e.signal_id = s.id AND e.ok_mod = 1
            WHERE s.status = 'active' AND s.symbol = ?
            ORDER BY s.created_at_ms DESC LIMIT 1`,
      args: [symbol],
    });
    const r = rows.rows?.[0];
    let signal = null;
    if (r) {
      let tp = null;
      try { tp = JSON.parse(String(r.tp_json || "[]"))[0] || null; } catch {}
      signal = {
        id: String(r.id),
        symbol: String(r.symbol),
        direction: String(r.direction),
        entry_price: r.entry_price != null ? Number(r.entry_price) : null,
        sl: r.sl != null ? Number(r.sl) : null,
        tp: tp != null ? Number(tp) : null,
        opened_at: Number(r.created_at_ms || 0),
      };
    }
    res.setHeader("Access-Control-Allow-Origin", "*");
    return res.json({ ok: true, signal });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// GET /api/risk-status — public daily-loss guard status (no equity amounts exposed)
app.get("/api/risk-status", async (req, res) => {
  try {
    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_unavailable" });

    const symbol = (req.query.symbol ? String(req.query.symbol) : "XAUUSD").toUpperCase();
    const mcLogin = String(process.env.MC_GATE_ACCOUNT_LOGIN || process.env.MAIN_ACCOUNT_LOGIN || "511253083").trim();
    const mcServer = String(process.env.MC_GATE_SERVER || process.env.MAIN_ACCOUNT_SERVER || "FTMO-Server").trim();
    const riskTz = String(process.env.RISK_TZ || "Europe/Prague");
    const maxDailyLossPct = 5;

    const eaRows = await db.execute({
      sql: "SELECT equity, updated_at_ms FROM ea_positions WHERE account_login=? AND server=? AND symbol=? AND equity IS NOT NULL ORDER BY updated_at_ms DESC LIMIT 1",
      args: [mcLogin, mcServer, symbol],
    });
    const latest = eaRows.rows?.[0];
    const currentEq = latest?.equity != null ? Number(latest.equity) : null;
    const updatedAtMs = latest?.updated_at_ms != null ? Number(latest.updated_at_ms) : null;

    let ddPct = 0;
    let hasDayData = false;
    if (Number.isFinite(currentEq) && currentEq > 0) {
      const fp = riskStatePath("risk-day", symbol);
      const dayKey = dayKeyInTz(riskTz);
      const st = readJsonFileSafe(fp, { dayKey: "", startEquity: null });
      const startEq = Number(st?.startEquity);
      if (Number.isFinite(startEq) && startEq > 0 && st.dayKey === dayKey) {
        ddPct = Math.max(0, ((startEq - currentEq) / startEq) * 100.0);
        hasDayData = true;
      }
    }

    const pass = ddPct < maxDailyLossPct;
    const status = !hasDayData ? "no_data" : !pass ? "halted" : ddPct >= maxDailyLossPct * 0.6 ? "warning" : "safe";

    res.setHeader("Access-Control-Allow-Origin", "*");
    return res.json({
      ok: true,
      daily_dd_pct: Number(ddPct.toFixed(2)),
      daily_dd_max_pct: maxDailyLossPct,
      pass,
      status,
      has_day_data: hasDayData,
      ea_updated_at_ms: updatedAtMs,
      as_of_ms: Date.now(),
    });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

app.get("/api/trades", async (req, res) => {
  try {
    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_unavailable" });

    const limit = Math.min(Number(req.query.limit) || 50, 2000);

    const rows = await db.execute({
      sql: `SELECT s.id, s.symbol, s.direction, s.sl, s.tp_json, s.status,
                   s.created_at_ms, s.closed_at_ms, s.close_outcome, s.close_result,
                   e.fill_price as entry_price
            FROM signals s
            LEFT JOIN signal_exec2 e ON e.signal_id = s.id AND e.ok_mod = 1
            WHERE s.status = 'closed' AND s.close_outcome IS NOT NULL
            ORDER BY s.closed_at_ms DESC
            LIMIT ?`,
      args: [limit],
    });

    const trades = (rows.rows || []).map((r) => ({
      id: String(r.id),
      symbol: String(r.symbol || "XAUUSD"),
      direction: String(r.direction || "BUY"),
      entry_price: r.entry_price != null ? Number(r.entry_price) : null,
      sl: r.sl != null ? Number(r.sl) : null,
      tp: (() => { try { return JSON.parse(String(r.tp_json || "[]"))[0]; } catch { return null; } })(),
      outcome: r.close_outcome != null ? String(r.close_outcome) : null,
      result: r.close_result != null ? String(r.close_result) : null,
      opened_at: Number(r.created_at_ms || 0),
      closed_at: Number(r.closed_at_ms || 0),
    }));

    const mcLogin = String(process.env.MC_GATE_ACCOUNT_LOGIN || process.env.MAIN_ACCOUNT_LOGIN || "511253083").trim();
    const mcServer = String(process.env.MC_GATE_SERVER || process.env.MAIN_ACCOUNT_SERVER || "FTMO-Server").trim();
    let account = null;
    try {
      const eaRows = await db.execute({
        sql: "SELECT equity, balance, updated_at_ms FROM ea_positions WHERE account_login=? AND server=? ORDER BY updated_at_ms DESC LIMIT 1",
        args: [mcLogin, mcServer],
      });
      if (eaRows.rows?.[0]) {
        account = {
          login: mcLogin,
          server: mcServer,
          equity: Number(eaRows.rows[0].equity),
          balance: Number(eaRows.rows[0].balance),
        };
      }
    } catch { /* ignore */ }

    res.setHeader("Access-Control-Allow-Origin", "*");
    return res.json({ ok: true, trades, account, count: trades.length });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// ============================================================
// LICENSE WIZARD — admin-only license creation, EA validation,
// installer download. Manual flow: you receive crypto on MetaMask,
// then create a license via /admin/licenses to email/share with user.
// ============================================================

// Generate a random hex string of N bytes (for api_key).
function genApiKey(bytes = 24) {
  const buf = crypto.randomBytes(bytes);
  return "fb_" + buf.toString("hex");
}

// Short, URL-safe referral code (base36, 6 chars). Avoid ambiguous chars.
// Uniqueness checked across both `licenses.short_code` and `inviters.short_code`
// so the two namespaces share a single key space.
async function genUniqueShortCode(db) {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789"; // no o/0/i/l/1 ambiguity
  for (let i = 0; i < 12; i++) {
    let code = "";
    for (let j = 0; j < 6; j++) {
      code += alphabet[Math.floor(Math.random() * alphabet.length)];
    }
    try {
      const inLic = await db.execute({ sql: "SELECT 1 FROM licenses WHERE short_code=? LIMIT 1", args: [code] });
      if (inLic.rows?.length) continue;
      const inInv = await db.execute({ sql: "SELECT 1 FROM inviters WHERE short_code=? LIMIT 1", args: [code] });
      if (!inInv.rows?.length) return code;
    } catch { return code; }
  }
  throw new Error("could not allocate unique short_code");
}

// Generate a unique magic number (avoid 0 and the reserved master magic).
async function genUniqueMagic(db) {
  for (let i = 0; i < 10; i++) {
    // Random uint32 in [10_000_000, 4_000_000_000]
    const m = 10_000_000 + Math.floor(Math.random() * (4_000_000_000 - 10_000_000));
    if (m === 8210317741 || m === 8210317742) continue; // reserved
    const exist = await db.execute({ sql: "SELECT 1 FROM licenses WHERE magic=? LIMIT 1", args: [m] });
    if (!exist.rows?.length) return m;
  }
  throw new Error("could not allocate unique magic");
}

// POST /admin/license/create  (?key=DASHBOARD_KEY)
// Body: { email?, expires_at_ms?, notes?, ref? }
//   ref = short_code of the inviting customer (for referral tracking)
// Returns: { ok, license_id, api_key, magic, short_code, download_url, ref_link }
app.post("/admin/license/create", async (req, res) => {
  if (!mcAuthDashboard(req, res)) return;
  try {
    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_unavailable" });

    let body = req.body;
    if (typeof body === "string") body = JSON.parse(firstJsonObject(body) || body);

    const email = body?.email != null ? String(body.email).trim() : null;
    const notes = body?.notes != null ? String(body.notes).trim() : null;
    const expiresAtMs = body?.expires_at_ms != null ? Number(body.expires_at_ms) : null;
    const refRaw = body?.ref != null ? String(body.ref).trim().toLowerCase() : (req.query.ref != null ? String(req.query.ref).trim().toLowerCase() : "");
    let referredBy = null;
    if (refRaw) {
      const refRow = await db.execute({ sql: "SELECT short_code FROM licenses WHERE short_code=? LIMIT 1", args: [refRaw] });
      if (refRow.rows?.[0]) referredBy = refRaw;
    }

    const id = crypto.randomUUID();
    const apiKey = genApiKey();
    const magic = await genUniqueMagic(db);
    const shortCode = await genUniqueShortCode(db);
    const nowMs = Date.now();

    await db.execute({
      sql: "INSERT INTO licenses (id,email,api_key,magic,status,notes,created_at_ms,expires_at_ms,short_code,referred_by_short_code,referred_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      args: [id, email, apiKey, magic, "active", notes, nowMs, Number.isFinite(expiresAtMs) ? expiresAtMs : null, shortCode, referredBy, referredBy ? nowMs : null],
    });

    const baseUrl = String(process.env.PUBLIC_BASE_URL || "https://flexbot-qpf2.onrender.com").trim().replace(/\/+$/, "");
    const publicSite = String(process.env.PUBLIC_SITE_URL || "https://www.fxflexbot.com").trim().replace(/\/+$/, "");
    return res.json({
      ok: true,
      license_id: id,
      api_key: apiKey,
      magic,
      short_code: shortCode,
      referred_by: referredBy,
      download_url: `${baseUrl}/download/${id}`,
      ref_link: `${publicSite}/r/${shortCode}`,
    });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// ============================================================
// REFERRAL PROGRAM
// ============================================================

// GET /r/:code — public short-link. Redirects to landing page with ?ref=code.
app.get("/r/:code", async (req, res) => {
  const raw = String(req.params.code || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const dest = String(process.env.PUBLIC_SITE_URL || "https://www.fxflexbot.com").trim().replace(/\/+$/, "");
  if (!raw) return res.redirect(302, dest);
  // Track the click (best effort, no auth needed).
  try {
    const db = await getDb();
    if (db) {
      await db.execute(
        "CREATE TABLE IF NOT EXISTS ref_clicks (short_code TEXT NOT NULL, ts_ms INTEGER NOT NULL, ip TEXT, ua TEXT)"
      );
      await db.execute({
        sql: "INSERT INTO ref_clicks (short_code, ts_ms, ip, ua) VALUES (?,?,?,?)",
        args: [raw, Date.now(), String(req.ip || "").slice(0, 64), String(req.headers["user-agent"] || "").slice(0, 200)],
      });
    }
  } catch { /* ignore */ }
  return res.redirect(302, `${dest}/?ref=${encodeURIComponent(raw)}`);
});

// GET /leaderboard — visual HTML page of current month's referral standings.
app.get("/leaderboard", async (req, res) => {
  try {
    const db = await getDb();
    if (!db) return res.status(503).send("DB unavailable");

    const now = new Date();
    const startMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0);
    const endMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0);
    const monthLabel = now.toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
    const daysLeft = Math.ceil((endMs - Date.now()) / (24 * 60 * 60 * 1000));

    const rows = await db.execute({
      sql:
        "SELECT l.referred_by_short_code AS code, COUNT(*) AS cnt " +
        "FROM licenses l " +
        "WHERE l.referred_by_short_code IS NOT NULL " +
        "  AND l.referred_at_ms >= ? AND l.referred_at_ms < ? " +
        "GROUP BY l.referred_by_short_code " +
        "ORDER BY cnt DESC LIMIT 20",
      args: [startMs, endMs],
    });

    const codes = (rows.rows || []).map((r) => String(r.code));
    let names = {};
    if (codes.length > 0) {
      const ph = codes.map(() => "?").join(",");
      const lookup = await db.execute({
        sql: `SELECT short_code, notes, email FROM licenses WHERE short_code IN (${ph})`,
        args: codes,
      });
      for (const row of lookup.rows || []) {
        const code = String(row.short_code);
        const m = String(row.notes || "").match(/@([A-Za-z0-9_]+)/);
        names[code] = m ? "@" + m[1] : (row.email || code);
      }
    }

    const escapeHtml = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    const medals = ["🥇", "🥈", "🥉"];
    const rowsHtml = (rows.rows || []).map((r, i) => {
      const rank = i + 1;
      const badge = rank <= 3 ? medals[rank - 1] : `<span class="rank-num">${rank}</span>`;
      const name = names[String(r.code)] || String(r.code);
      const tier = rank === 1 ? "tier-gold" : rank === 2 ? "tier-silver" : rank === 3 ? "tier-bronze" : "";
      return `<tr class="${tier}"><td class="rank">${badge}</td><td class="name">${escapeHtml(name)}</td><td class="invites">${r.cnt}</td></tr>`;
    }).join("");

    const empty = !rowsHtml ? `<tr><td colspan="3" class="empty">No invites yet this month — be the first 🚀</td></tr>` : "";

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>FlexBot — Referral Leaderboard</title>
<style>
  :root { --bg:#0a0a0c; --card:#15151a; --border:#26262d; --text:#e7e7eb; --muted:#7a7a85; --gold:#fbbf24; --silver:#cfcfcf; --bronze:#cd7f32; }
  * { box-sizing:border-box; margin:0; padding:0; }
  body { background:var(--bg); color:var(--text); font:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; min-height:100vh; padding:24px 16px; }
  .wrap { max-width:760px; margin:0 auto; }
  header { text-align:center; padding:30px 20px 36px; }
  header .brand { font-size:13px; font-weight:700; letter-spacing:3px; color:var(--gold); margin-bottom:8px; }
  header h1 { font-size:36px; font-weight:800; letter-spacing:-1px; margin-bottom:6px; }
  header .sub { color:var(--muted); font-size:14px; }
  .summary { display:grid; grid-template-columns:1fr 1fr; gap:12px; margin-bottom:28px; }
  .stat { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:18px; text-align:center; }
  .stat .lbl { color:var(--muted); font-size:11px; text-transform:uppercase; letter-spacing:1.5px; margin-bottom:8px; }
  .stat .val { font-size:24px; font-weight:700; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:12px; overflow:hidden; }
  table { width:100%; border-collapse:collapse; font-size:15px; }
  th, td { padding:14px 18px; text-align:left; border-bottom:1px solid var(--border); }
  th { background:#0a0a0c; font-size:11px; text-transform:uppercase; letter-spacing:1.5px; color:var(--muted); }
  tr:last-child td { border-bottom:none; }
  td.rank { width:60px; font-size:22px; font-weight:700; }
  .rank-num { color:var(--muted); font-size:16px; font-weight:600; margin-left:6px; }
  td.invites { text-align:right; font-weight:700; font-size:18px; width:90px; font-variant-numeric:tabular-nums; }
  tr.tier-gold td.name { color:var(--gold); font-weight:700; }
  tr.tier-silver td.name { color:var(--silver); font-weight:600; }
  tr.tier-bronze td.name { color:var(--bronze); font-weight:600; }
  td.empty { text-align:center; padding:40px 20px; color:var(--muted); }
  .prize { background:linear-gradient(135deg,rgba(251,191,36,.12),rgba(251,191,36,.04)); border:1px solid rgba(251,191,36,.3); border-radius:10px; padding:18px; margin-top:24px; text-align:center; }
  .prize .ttl { color:var(--gold); font-size:11px; text-transform:uppercase; letter-spacing:2px; margin-bottom:6px; font-weight:700; }
  .prize .body { font-size:14px; color:#d4d4d8; }
  footer { text-align:center; margin-top:32px; color:var(--muted); font-size:12px; }
  footer a { color:var(--gold); text-decoration:none; }
  @media (max-width:480px) { header h1 { font-size:28px; } th,td { padding:12px 12px; } }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div class="brand">FLEXBOT</div>
    <h1>🏆 Referral Leaderboard</h1>
    <div class="sub">${monthLabel} · Top inviters this month</div>
  </header>

  <div class="summary">
    <div class="stat"><div class="lbl">Inviters</div><div class="val">${rows.rows?.length || 0}</div></div>
    <div class="stat"><div class="lbl">Days remaining</div><div class="val">${daysLeft}</div></div>
  </div>

  <div class="card">
    <table>
      <thead><tr><th>Rank</th><th>Name</th><th style="text-align:right">Invites</th></tr></thead>
      <tbody>${rowsHtml}${empty}</tbody>
    </table>
  </div>

  <div class="prize">
    <div class="ttl">🎁 Monthly Prize</div>
    <div class="body">#1 at the end of the month wins <b>+30 days free</b> on their Flexbot license.<br>Auto-applied · Announced in the community group.</div>
  </div>

  <footer>
    Get your invite link in the community group: <code>/myref</code> · <a href="https://www.fxflexbot.com">www.fxflexbot.com</a>
  </footer>
</div>
</body>
</html>`;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.send(html);
  } catch (e) {
    return res.status(500).send("error: " + String(e?.message || e));
  }
});

// Weight configuration for combined leaderboard scoring.
// Paid customer = 10 points by default, verified group join = 1 point.
const REF_WEIGHT_PAID = Math.max(1, Number(process.env.REFERRAL_PAID_WEIGHT) || 10);
const REF_WEIGHT_GROUP = Math.max(0, Number(process.env.REFERRAL_GROUP_WEIGHT) || 1);

// Helper: aggregate paid invites + verified telegram joins per inviter for
// a given UTC window, returned as a Map<code, { paid, group, points }>.
async function _aggregateReferralScores(db, startMs, endMs) {
  const map = new Map();
  const paid = await db.execute({
    sql:
      "SELECT referred_by_short_code AS code, COUNT(*) AS cnt FROM licenses " +
      "WHERE referred_by_short_code IS NOT NULL " +
      "  AND referred_at_ms >= ? AND referred_at_ms < ? " +
      "GROUP BY referred_by_short_code",
    args: [startMs, endMs],
  });
  for (const r of paid.rows || []) {
    const code = String(r.code);
    const cnt = Number(r.cnt);
    const e = map.get(code) || { paid: 0, group: 0, points: 0 };
    e.paid += cnt;
    map.set(code, e);
  }
  const grp = await db.execute({
    sql:
      "SELECT inviter_short_code AS code, COUNT(*) AS cnt FROM telegram_invites " +
      "WHERE verified_at_ms IS NOT NULL " +
      "  AND verified_at_ms >= ? AND verified_at_ms < ? " +
      "GROUP BY inviter_short_code",
    args: [startMs, endMs],
  });
  for (const r of grp.rows || []) {
    const code = String(r.code);
    const cnt = Number(r.cnt);
    const e = map.get(code) || { paid: 0, group: 0, points: 0 };
    e.group += cnt;
    map.set(code, e);
  }
  for (const v of map.values()) v.points = v.paid * REF_WEIGHT_PAID + v.group * REF_WEIGHT_GROUP;
  return map;
}

// Resolve short_codes to display names from BOTH the licenses (paid customers)
// and inviters (free community members) tables. Returns Map<code, name>.
async function _resolveShortCodeNames(db, codes) {
  const out = {};
  if (!codes || codes.length === 0) return out;
  const placeholders = codes.map(() => "?").join(",");
  try {
    const licRows = await db.execute({
      sql: `SELECT short_code, notes, email FROM licenses WHERE short_code IN (${placeholders})`,
      args: codes,
    });
    for (const row of licRows.rows || []) {
      const code = String(row.short_code);
      const m = String(row.notes || "").match(/@([A-Za-z0-9_]+)/);
      out[code] = m ? "@" + m[1] : (row.email || code);
    }
  } catch { /* best-effort */ }
  // Inviters are non-customer community members; fall back to their username.
  try {
    const invRows = await db.execute({
      sql: `SELECT short_code, username FROM inviters WHERE short_code IN (${placeholders})`,
      args: codes,
    });
    for (const row of invRows.rows || []) {
      const code = String(row.short_code);
      if (out[code]) continue; // license already supplied a name
      const u = String(row.username || "").replace(/^@+/, "");
      out[code] = u ? "@" + u : code;
    }
  } catch { /* best-effort */ }
  return out;
}

// Get-or-create an `inviters` row for a Telegram user, including their
// personal Telegram chat-invite link. Idempotent: if the row already exists
// (or the link is cached), it's returned unchanged. The bot must be admin
// in TELEGRAM_CHAT_ID with "can_invite_users" permission.
async function _getOrCreateInviter(db, telegramUserId, username) {
  const uid = Number(telegramUserId);
  if (!Number.isFinite(uid) || uid <= 0) throw new Error("bad_telegram_user_id");

  // First check if this telegram user is already a paying customer; if so we
  // reuse their license short_code instead of issuing a duplicate one.
  try {
    const licByUid = await db.execute({
      sql: "SELECT id, short_code, telegram_invite_link FROM licenses WHERE notes LIKE ? LIMIT 1",
      args: [`%tg:${uid}%`],
    });
    const lic = licByUid.rows?.[0];
    if (lic && lic.short_code) {
      return {
        source: "license",
        license_id: String(lic.id),
        short_code: String(lic.short_code),
        telegram_invite_link: lic.telegram_invite_link || null,
        new: false,
      };
    }
  } catch { /* best-effort */ }

  const existing = await db.execute({
    sql: "SELECT short_code, telegram_invite_link FROM inviters WHERE telegram_user_id=? LIMIT 1",
    args: [uid],
  });
  let code, link;
  let isNew = false;
  if (existing.rows?.length) {
    code = String(existing.rows[0].short_code);
    link = existing.rows[0].telegram_invite_link || null;
  } else {
    code = await genUniqueShortCode(db);
    await db.execute({
      sql: "INSERT INTO inviters (telegram_user_id, short_code, username, created_at_ms) VALUES (?,?,?,?)",
      args: [uid, code, username ? String(username).slice(0, 64) : null, Date.now()],
    });
    isNew = true;
  }

  // Create the Telegram invite link lazily on first request.
  if (!link) {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    const chatId = process.env.TELEGRAM_CHAT_ID || "-1003611276978";
    if (token) {
      try {
        const r = await tgApiPost("createChatInviteLink", {
          chat_id: chatId, name: `ref:${code}`, creates_join_request: false,
        });
        if (r.json?.ok && r.json.result?.invite_link) {
          link = String(r.json.result.invite_link);
          await db.execute({
            sql: "UPDATE inviters SET telegram_invite_link=? WHERE telegram_user_id=?",
            args: [link, uid],
          });
        } else {
          console.error("[inviter] telegram_createChatInviteLink_failed",
            r.json ? JSON.stringify(r.json).slice(0, 400) : `status=${r.status} raw=${String(r.raw||"").slice(0,200)}`);
        }
      } catch (e) {
        console.error("[inviter] telegram_https_error", String(e?.message || e));
      }
    }
  }

  // Update username if we got a fresher one.
  if (username) {
    try {
      await db.execute({
        sql: "UPDATE inviters SET username=? WHERE telegram_user_id=? AND (username IS NULL OR username != ?)",
        args: [String(username).slice(0, 64), uid, String(username).slice(0, 64)],
      });
    } catch { /* best-effort */ }
  }

  return { source: "inviter", short_code: code, telegram_invite_link: link, new: isNew };
}

// GET /api/leaderboard  (?month=YYYY-MM optional)
// Public referral leaderboard for the current calendar month (UTC).
// Combined score: paid invite = REF_WEIGHT_PAID (10), group join = REF_WEIGHT_GROUP (1).
app.get("/api/leaderboard", async (req, res) => {
  try {
    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_unavailable" });

    const now = new Date();
    const monthRaw = String(req.query.month || "").trim();
    let startMs, endMs, label;
    if (/^\d{4}-\d{2}$/.test(monthRaw)) {
      const [y, m] = monthRaw.split("-").map(Number);
      startMs = Date.UTC(y, m - 1, 1, 0, 0, 0);
      endMs = Date.UTC(y, m, 1, 0, 0, 0);
      label = monthRaw;
    } else {
      startMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0);
      endMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0);
      label = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
    }

    const scoreMap = await _aggregateReferralScores(db, startMs, endMs);
    const ranked = [...scoreMap.entries()]
      .map(([code, v]) => ({ code, paid: v.paid, group: v.group, points: v.points }))
      .sort((a, b) => b.points - a.points || b.paid - a.paid || b.group - a.group)
      .slice(0, 20);

    // Enrich with referrer's display name (paid customers via licenses, free
    // community members via inviters).
    const names = await _resolveShortCodeNames(db, ranked.map((r) => r.code));

    const list = ranked.map((r, i) => ({
      rank: i + 1,
      code: r.code,
      name: names[r.code] || r.code,
      points: r.points,
      paid_invites: r.paid,
      group_invites: r.group,
      // Back-compat: existing leaderboard.html displays `invites` — surface total points there.
      invites: r.points,
    }));

    return res.json({
      ok: true,
      month: label,
      weights: { paid: REF_WEIGHT_PAID, group: REF_WEIGHT_GROUP },
      leaderboard: list,
    });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// GET /api/myref?api_key=...  OR  /api/myref?telegram_user_id=...[&username=...]
// Returns the caller's referral stats. Customers identify via api_key (10pt/paid
// signups available). Non-customers identify via their Telegram user_id and get
// a lightweight inviter short_code auto-issued so they can compete on the
// leaderboard for the lifetime prize.
app.get("/api/myref", async (req, res) => {
  try {
    const apiKey = String(req.query.api_key || "").trim();
    const tgUidRaw = String(req.query.telegram_user_id || "").trim();
    const tgUid = tgUidRaw ? Number(tgUidRaw) : null;
    const tgUsername = String(req.query.username || "").trim() || null;
    if (!apiKey && (!Number.isFinite(tgUid) || tgUid <= 0)) {
      return res.status(400).json({ ok: false, error: "missing_api_key_or_telegram_user_id" });
    }
    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_unavailable" });

    let me = null;
    let isInviter = false;
    let inviterTgLink = null;

    if (apiKey) {
      const licR = await db.execute({
        sql: "SELECT id,short_code,notes,telegram_invite_link FROM licenses WHERE api_key=? LIMIT 1",
        args: [apiKey],
      });
      me = licR.rows?.[0];
      if (!me) return res.status(404).json({ ok: false, error: "unknown_api_key" });
    } else {
      // Non-customer: get-or-create inviter row (also lazily mints the Telegram invite link).
      const inv = await _getOrCreateInviter(db, tgUid, tgUsername);
      me = { short_code: inv.short_code, telegram_invite_link: inv.telegram_invite_link };
      inviterTgLink = inv.telegram_invite_link;
      isInviter = inv.source !== "license";
    }

    const code = String(me.short_code || "").toLowerCase();
    if (!code) return res.json({
      ok: true, short_code: null,
      points_this_month: 0, invites_this_month: 0,
      paid_invites_this_month: 0, group_invites_this_month: 0,
      total_invites: 0, total_paid_invites: 0, total_group_invites: 0,
      weights: { paid: REF_WEIGHT_PAID, group: REF_WEIGHT_GROUP },
    });

    const now = new Date();
    const startMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0);
    const endMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0);

    const scoreMap = await _aggregateReferralScores(db, startMs, endMs);
    const mine = scoreMap.get(code) || { paid: 0, group: 0, points: 0 };

    // Total invites all-time (paid + verified group joins).
    const totalPaid = await db.execute({
      sql: "SELECT COUNT(*) AS cnt FROM licenses WHERE referred_by_short_code=?",
      args: [code],
    });
    const totalGroup = await db.execute({
      sql: "SELECT COUNT(*) AS cnt FROM telegram_invites WHERE inviter_short_code=? AND verified_at_ms IS NOT NULL",
      args: [code],
    });

    // Rank = number of inviters strictly ahead of us on points, +1.
    let ahead = 0;
    for (const [c, v] of scoreMap.entries()) {
      if (c !== code && v.points > mine.points) ahead++;
    }

    const publicSite = String(process.env.PUBLIC_SITE_URL || "https://www.fxflexbot.com").trim().replace(/\/+$/, "");
    return res.json({
      ok: true,
      short_code: code,
      is_customer: !isInviter,
      ref_link: `${publicSite}/r/${code}`,
      telegram_invite_link: me.telegram_invite_link || inviterTgLink || null,
      weights: { paid: REF_WEIGHT_PAID, group: REF_WEIGHT_GROUP },
      // New canonical fields:
      paid_invites_this_month: mine.paid,
      group_invites_this_month: mine.group,
      points_this_month: mine.points,
      // Back-compat: existing clients read invites_this_month — give them total points.
      invites_this_month: mine.points,
      total_paid_invites: Number(totalPaid.rows?.[0]?.cnt || 0),
      total_group_invites: Number(totalGroup.rows?.[0]?.cnt || 0),
      total_invites: Number(totalPaid.rows?.[0]?.cnt || 0) + Number(totalGroup.rows?.[0]?.cnt || 0),
      rank_this_month: ahead + 1,
    });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// POST /admin/backfill-short-codes?key=DASHBOARD_KEY
// One-shot: assign a short_code to any existing license that's still NULL.
app.post("/admin/backfill-short-codes", async (req, res) => {
  if (!mcAuthDashboard(req, res)) return;
  try {
    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_unavailable" });
    const rows = await db.execute({
      sql: "SELECT id, notes, email FROM licenses WHERE short_code IS NULL OR short_code='' ORDER BY created_at_ms ASC",
    });
    const list = rows.rows || [];
    const updated = [];
    for (const r of list) {
      const code = await genUniqueShortCode(db);
      await db.execute({ sql: "UPDATE licenses SET short_code=? WHERE id=?", args: [code, String(r.id)] });
      const m = String(r.notes || "").match(/@([A-Za-z0-9_]+)/);
      const name = m ? "@" + m[1] : (r.email || String(r.id).slice(0, 8));
      updated.push({ id: String(r.id), name, short_code: code });
    }
    return res.json({ ok: true, updated });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// POST /admin/license/:id/extend?key=DASHBOARD_KEY&days=N
// Extend a license's expiry by N days (used by monthly winner reward).
app.post("/admin/license/:id/extend", async (req, res) => {
  if (!mcAuthDashboard(req, res)) return;
  try {
    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_unavailable" });
    const id = String(req.params.id);
    const days = Math.max(1, Math.min(366, Number(req.query.days) || 30));
    const row = await db.execute({ sql: "SELECT expires_at_ms FROM licenses WHERE id=? LIMIT 1", args: [id] });
    if (!row.rows?.[0]) return res.status(404).json({ ok: false, error: "license_not_found" });
    const cur = row.rows[0].expires_at_ms != null ? Number(row.rows[0].expires_at_ms) : null;
    // Extend from now if already expired, else from current expiry.
    const base = cur && cur > Date.now() ? cur : Date.now();
    const next = base + days * 24 * 60 * 60 * 1000;
    await db.execute({ sql: "UPDATE licenses SET expires_at_ms=?, status='active' WHERE id=?", args: [next, id] });
    return res.json({ ok: true, license_id: id, days_added: days, new_expiry_ms: next, new_expiry: new Date(next).toISOString() });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// Monthly winner cron: find the top referrer of the just-finished month,
// extend their license by 30 days, announce in Telegram. Idempotent via a
// completion marker stored in ea_notifs.
async function _runMonthlyReferralWinnerJob(db, opts) {
  if (!db) return { ok: false, error: "db_required" };
  const force = opts && opts.force;
  const now = new Date();
  // Previous calendar month in UTC
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth(); // 0-based; we want previous = m-1
  const prevMonthStart = Date.UTC(y, m - 1, 1, 0, 0, 0);
  const prevMonthEnd = Date.UTC(y, m, 1, 0, 0, 0);
  const monthLabel = `${new Date(prevMonthStart).getUTCFullYear()}-${String(new Date(prevMonthStart).getUTCMonth() + 1).padStart(2, "0")}`;

  // De-dupe: only run once per month.
  await db.execute(
    "CREATE TABLE IF NOT EXISTS ea_notifs (symbol TEXT NOT NULL, kind TEXT NOT NULL, ref_ms INTEGER NOT NULL, created_at_ms INTEGER NOT NULL)"
  );
  const dedupKey = "REFERRAL_WINNER:" + monthLabel;
  if (!force) {
    const ex = await db.execute({ sql: "SELECT 1 FROM ea_notifs WHERE symbol=? AND kind=? LIMIT 1", args: [dedupKey, "month"] });
    if (ex.rows?.length) return { ok: true, skipped: "already_announced", month: monthLabel };
  }

  // Find top NON-CUSTOMER referrer of previous month. Existing customers
  // can show up on the leaderboard for clout but they are NOT eligible for
  // the prize — only fresh community members compete for the LIFETIME license.
  const scoreMap = await _aggregateReferralScores(db, prevMonthStart, prevMonthEnd);

  // Pre-resolve which short_codes belong to existing customers so we can skip them.
  const allCodes = [...scoreMap.keys()];
  const customerCodes = new Set();
  if (allCodes.length > 0) {
    const ph = allCodes.map(() => "?").join(",");
    try {
      const licCodes = await db.execute({
        sql: `SELECT short_code FROM licenses WHERE short_code IN (${ph})`,
        args: allCodes,
      });
      for (const r of licCodes.rows || []) customerCodes.add(String(r.short_code));
    } catch { /* best-effort */ }
  }

  let winner = null;
  for (const [c, v] of scoreMap.entries()) {
    if (customerCodes.has(c)) continue; // customers ineligible for prize
    if (!winner || v.points > winner.points) winner = { code: c, points: v.points, paid: v.paid, group: v.group };
  }
  if (!winner || winner.points <= 0) return { ok: true, skipped: "no_eligible_non_customer_inviter", month: monthLabel };

  const code = String(winner.code);
  const cnt = Number(winner.points);
  const paidCnt = Number(winner.paid);
  const groupCnt = Number(winner.group);

  // Look up the winner — first as a paying customer (licenses), else as a
  // free community inviter. Non-customers win a fresh LIFETIME license.
  const licRow = await db.execute({
    sql: "SELECT id, notes, email FROM licenses WHERE short_code=? LIMIT 1",
    args: [code],
  });
  let lic = licRow.rows?.[0] || null;
  let prizeKind = "extend_30d";  // default: existing customer gets +30d
  let newExp = null;
  let displayName;

  if (lic) {
    const m2 = String(lic.notes || "").match(/@([A-Za-z0-9_]+)/);
    displayName = m2 ? "@" + m2[1] : (lic.email || code);

    const baseExp = await db.execute({ sql: "SELECT expires_at_ms FROM licenses WHERE id=?", args: [String(lic.id)] });
    const curExp = baseExp.rows?.[0]?.expires_at_ms != null ? Number(baseExp.rows[0].expires_at_ms) : null;
    const base = curExp && curExp > Date.now() ? curExp : Date.now();
    newExp = base + 30 * 24 * 60 * 60 * 1000;
    await db.execute({ sql: "UPDATE licenses SET expires_at_ms=?, status='active' WHERE id=?", args: [newExp, String(lic.id)] });
  } else {
    // Non-customer winner — issue a lifetime license tied to their telegram_user_id.
    const invRow = await db.execute({
      sql: "SELECT telegram_user_id, username FROM inviters WHERE short_code=? LIMIT 1",
      args: [code],
    });
    const inv = invRow.rows?.[0];
    if (!inv) return { ok: true, skipped: "winner_not_found_in_licenses_or_inviters", month: monthLabel, code };

    const tgUid = Number(inv.telegram_user_id);
    const username = inv.username ? String(inv.username).replace(/^@+/, "") : null;
    displayName = username ? "@" + username : `tg:${tgUid}`;

    const newId = crypto.randomUUID();
    const newApiKey = genApiKey();
    const newMagic = await genUniqueMagic(db);
    const notes = `LIFETIME prize ${monthLabel} | tg:${tgUid}${username ? " | @" + username : ""}`;
    await db.execute({
      sql: "INSERT INTO licenses (id,email,api_key,magic,status,notes,created_at_ms,expires_at_ms,short_code,referred_by_short_code,referred_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      args: [newId, null, newApiKey, newMagic, "active", notes, Date.now(), null, code, null, null],
    });
    // Hand the short_code over: future invites for this code should attribute
    // to the customer record, not the inviter row (otherwise duplicate name).
    try { await db.execute({ sql: "DELETE FROM inviters WHERE short_code=?", args: [code] }); } catch {}
    lic = { id: newId, notes, email: null };
    prizeKind = "lifetime_new_license";
    newExp = null; // lifetime
  }

  // Telegram announcement (community group).
  try {
    const chatId = process.env.TELEGRAM_CHAT_ID || "-1003611276978";
    const breakdown =
      `(${paidCnt} paid × ${REF_WEIGHT_PAID}pt + ${groupCnt} group × ${REF_WEIGHT_GROUP}pt)`;
    const prizeLine =
      `You've earned a **LIFETIME Flexbot license** 🚀\n` +
      `Admin will DM you your api_key + install steps shortly.`;
    const text =
      `🏆 *Monthly Referral Winner — ${monthLabel}*\n\n` +
      `Congrats *${displayName}* — ${cnt} points 🎉\n` +
      `${breakdown}\n\n` +
      `${prizeLine}\n\n` +
      `Want next month's prize? Share your invite link.\n` +
      `Use /myref to get yours, /toprefs to see the board.`;
    await tgSendMessage({ chatId, text });
  } catch { /* announcement is best-effort */ }

  await db.execute({
    sql: "INSERT INTO ea_notifs (symbol, kind, ref_ms, created_at_ms) VALUES (?,?,?,?)",
    args: [dedupKey, "month", prevMonthStart, Date.now()],
  });

  return {
    ok: true,
    month: monthLabel,
    winner_code: code,
    winner_name: displayName,
    points: cnt,
    paid_invites: paidCnt,
    group_invites: groupCnt,
    weights: { paid: REF_WEIGHT_PAID, group: REF_WEIGHT_GROUP },
    prize_kind: prizeKind,
    new_expiry_ms: newExp,
    winner_license_id: lic?.id ? String(lic.id) : null,
  };
}

// POST/GET /admin/cron/referral-winner?key=DASHBOARD_KEY[&force=1]
// Hit daily — only acts on the 1st of each month (or with force=1).
app.all("/admin/cron/referral-winner", async (req, res) => {
  if (!mcAuthDashboard(req, res)) return;
  try {
    const force = String(req.query.force || "") === "1";
    const db = await getDb();
    // Only run automatically on day-of-month 1 (UTC); manual override with ?force=1.
    if (!force) {
      const d = new Date();
      if (d.getUTCDate() !== 1) return res.json({ ok: true, skipped: "not_first_of_month", today_utc_day: d.getUTCDate() });
    }
    const result = await _runMonthlyReferralWinnerJob(db, { force });
    return res.json(result);
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// POST /admin/license/:id/telegram-invite?key=DASHBOARD_KEY
// Creates (or reuses) a unique Telegram chat invite link for this license's
// short_code via Telegram createChatInviteLink. The bot must already be an
// admin in the target chat with "can_invite_users" permission. The invite
// link's `name` field encodes "ref:<short_code>" so chat_member events can
// attribute new joiners back to the inviter.
app.post("/admin/license/:id/telegram-invite", async (req, res) => {
  if (!mcAuthDashboard(req, res)) return;
  try {
    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_unavailable" });
    const id = String(req.params.id);
    const row = await db.execute({
      sql: "SELECT short_code, telegram_invite_link FROM licenses WHERE id=? LIMIT 1",
      args: [id],
    });
    const lic = row.rows?.[0];
    if (!lic) return res.status(404).json({ ok: false, error: "license_not_found" });
    let code = String(lic.short_code || "").trim().toLowerCase();
    if (!code) {
      code = await genUniqueShortCode(db);
      await db.execute({ sql: "UPDATE licenses SET short_code=? WHERE id=?", args: [code, id] });
    }
    // Reuse if we've already generated one for this license.
    if (lic.telegram_invite_link && !String(req.query.force || "").length) {
      return res.json({ ok: true, license_id: id, short_code: code, invite_link: lic.telegram_invite_link, reused: true });
    }
    const token = process.env.TELEGRAM_BOT_TOKEN;
    const chatId = process.env.TELEGRAM_CHAT_ID || "-1003611276978";
    if (!token) return res.status(500).json({ ok: false, error: "missing_TELEGRAM_BOT_TOKEN" });
    let tgJson;
    try {
      const r = await tgApiPost("createChatInviteLink", {
        chat_id: chatId,
        name: `ref:${code}`,
        creates_join_request: false,
      });
      tgJson = r.json;
      if (!tgJson) return res.status(502).json({ ok: false, error: "telegram_non_json", status: r.status, raw: String(r.raw || "").slice(0, 400) });
    } catch (e) {
      console.error("[admin/telegram-invite] https_error", String(e?.message || e));
      return res.status(502).json({ ok: false, error: "telegram_https_error", message: String(e?.message || e) });
    }
    if (!tgJson.ok) return res.status(502).json({ ok: false, error: "telegram_api_failed", detail: tgJson });
    const link = String(tgJson.result?.invite_link || "");
    if (!link) return res.status(502).json({ ok: false, error: "no_invite_link_returned", detail: tgJson });
    await db.execute({ sql: "UPDATE licenses SET telegram_invite_link=? WHERE id=?", args: [link, id] });
    return res.json({ ok: true, license_id: id, short_code: code, invite_link: link, reused: false });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// POST /api/telegram-join?key=DASHBOARD_KEY
// Called by the community Telegram bot whenever a new member joins the group.
// Body: { telegram_user_id, username?, inviter_short_code, joined_at_ms? }
// Inserts the attribution row (unverified). Score only counts after the user
// passes the anti-bot captcha (see /api/telegram-verify below).
app.post("/api/telegram-join", async (req, res) => {
  if (!mcAuthDashboard(req, res)) return;
  try {
    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_unavailable" });
    const body = req.body || {};
    const userId = Number(body.telegram_user_id);
    let code = String(body.inviter_short_code || "").trim().toLowerCase();
    if (!Number.isFinite(userId) || userId <= 0) return res.status(400).json({ ok: false, error: "missing_telegram_user_id" });
    if (!code) return res.status(400).json({ ok: false, error: "missing_inviter_short_code" });
    // Optional safety: drop the "ref:" prefix if the bot forwarded the raw invite-link name.
    if (code.startsWith("ref:")) code = code.slice(4);
    // Verify the code maps to an existing license — otherwise the row is junk.
    const ok = await db.execute({ sql: "SELECT 1 FROM licenses WHERE short_code=? LIMIT 1", args: [code] });
    if (!ok.rows?.length) return res.status(404).json({ ok: false, error: "unknown_short_code" });
    const joinedMs = Number(body.joined_at_ms) || Date.now();
    const username = body.username ? String(body.username).slice(0, 64) : null;
    // ON CONFLICT: keep first attribution (a user can't switch inviters by rejoining).
    await db.execute({
      sql:
        "INSERT INTO telegram_invites (telegram_user_id, inviter_short_code, joined_at_ms, username) VALUES (?,?,?,?) " +
        "ON CONFLICT(telegram_user_id) DO NOTHING",
      args: [userId, code, joinedMs, username],
    });
    return res.json({ ok: true, telegram_user_id: userId, inviter_short_code: code });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// POST /api/telegram-verify?key=DASHBOARD_KEY
// Called by the bot after the new joiner passes the anti-bot captcha. Sets
// verified_at_ms — only verified joins count toward the leaderboard.
// Body: { telegram_user_id, verified_at_ms? }
app.post("/api/telegram-verify", async (req, res) => {
  if (!mcAuthDashboard(req, res)) return;
  try {
    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_unavailable" });
    const userId = Number((req.body || {}).telegram_user_id);
    if (!Number.isFinite(userId) || userId <= 0) return res.status(400).json({ ok: false, error: "missing_telegram_user_id" });
    const ts = Number((req.body || {}).verified_at_ms) || Date.now();
    const r = await db.execute({
      sql: "UPDATE telegram_invites SET verified_at_ms=? WHERE telegram_user_id=? AND verified_at_ms IS NULL",
      args: [ts, userId],
    });
    return res.json({ ok: true, telegram_user_id: userId, updated: r.rowsAffected || 0 });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// POST /admin/license/:id/revoke  (?key=DASHBOARD_KEY)
app.post("/admin/license/:id/revoke", async (req, res) => {
  if (!mcAuthDashboard(req, res)) return;
  try {
    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_unavailable" });
    const id = String(req.params.id);
    await db.execute({ sql: "UPDATE licenses SET status='revoked' WHERE id=?", args: [id] });
    return res.json({ ok: true });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// GET /admin/render-test/closed  (?key=DASHBOARD_KEY&signal_id=...)
// Renders the closed-card PNG for a specific signal and returns it directly.
// Used to debug why the Telegram closed message fell back to plain text.
app.get("/admin/render-test/closed", async (req, res) => {
  if (!mcAuthDashboard(req, res)) return;
  try {
    const db = await getDb();
    if (!db) return res.status(503).send("db_unavailable");
    const id = String(req.query.signal_id || "");
    if (!id) return res.status(400).send("missing signal_id");
    const sigRow = await db.execute({
      sql: "SELECT id,symbol,direction,sl,tp_json,close_outcome,close_result FROM signals WHERE id=? LIMIT 1",
      args: [id],
    });
    const sig = sigRow.rows?.[0];
    if (!sig) return res.status(404).send("not_found");

    const exRow = await db.execute({
      sql: "SELECT fill_price FROM signal_exec2 WHERE signal_id=? AND ok_mod=1 LIMIT 1",
      args: [id],
    });
    const entry = exRow.rows?.[0]?.fill_price != null ? Number(exRow.rows[0].fill_price) : null;
    let tp = [];
    try { tp = JSON.parse(String(sig.tp_json || "[]")); } catch { tp = []; }

    const payload = {
      id, symbol: sig.symbol, direction: sig.direction,
      entry, sl: sig.sl != null ? Number(sig.sl) : null, tp,
      outcome: sig.close_outcome, result: sig.close_result,
    };
    try {
      const svg = createClosedCardSvgV3(payload);
      const png = renderSvgToPngBuffer(svg);
      res.setHeader("Content-Type", "image/png");
      return res.send(png);
    } catch (e) {
      return res.status(500).json({
        ok: false,
        error: String(e?.message || e),
        stack: String(e?.stack || "").split("\n").slice(0, 5),
        payload,
      });
    }
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// GET /admin/positions/all?key=DASHBOARD_KEY
// Per-account snapshot: latest equity + balance + computed drawdowns. We define
// drawdown two ways: (1) total = (balance - equity) shown as USD + % of balance,
// for an instant "are they currently underwater on open positions" view, and
// (2) starting = optional ?start_balance=100000 for FTMO-style total DD vs the
// challenge starting capital. Stale rows (updated >24h ago) are flagged.
// GET /admin/customers — combined view for the kopers dashboard.
// Returns every active license (so pending customers without an EA yet show
// up) joined with their latest ea_positions row (live equity, tickets) and
// v4 poll info. Drives the customer table in kopers_dashboard.html.
app.get("/admin/customers", async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (!mcAuthDashboard(req, res)) return;
  try {
    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_unavailable" });

    const rows = await db.execute({
      sql:
        "SELECT l.id AS license_id, l.magic, l.status AS license_status, " +
        "l.expires_at_ms AS license_expires_at_ms, l.notes AS license_notes, " +
        "l.created_at_ms AS license_created_at_ms, l.last_seen_account_login, " +
        "l.last_seen_server, " +
        "p.account_login, p.server, p.symbol, p.has_position, p.tickets_json, " +
        "p.equity, p.balance, p.updated_at_ms, " +
        "v.last_poll_ms AS v4_last_poll_ms " +
        "FROM licenses l " +
        "LEFT JOIN ea_positions p ON p.magic = l.magic AND p.symbol = 'XAUUSD' " +
        "LEFT JOIN v4_pollers v ON v.account_login = COALESCE(p.account_login, l.last_seen_account_login) " +
        "AND v.server = COALESCE(p.server, l.last_seen_server) " +
        "WHERE l.status = 'active' " +
        "ORDER BY l.created_at_ms ASC",
    });

    const now = Date.now();
    const customers = (rows.rows || []).map((r) => {
      const eq = r.equity != null ? Number(r.equity) : null;
      const bal = r.balance != null ? Number(r.balance) : null;
      const updMs = r.updated_at_ms != null ? Number(r.updated_at_ms) : 0;
      const ageMs = updMs ? now - updMs : null;
      const floating = (eq != null && bal != null) ? eq - bal : null;
      const floatingPct = (floating != null && bal > 0) ? (floating / bal) * 100 : null;

      let ticketsRaw = [];
      try { ticketsRaw = JSON.parse(String(r.tickets_json || "[]")); } catch {}
      const tickets = (Array.isArray(ticketsRaw) ? ticketsRaw : []).map((t) => {
        if (t && typeof t === "object") {
          return {
            ticket: t.ticket != null ? String(t.ticket) : null,
            dir: t.dir != null ? String(t.dir) : null,
            lot: t.lot != null ? Number(t.lot) : null,
            entry: t.entry != null ? Number(t.entry) : null,
            sl: t.sl != null ? Number(t.sl) : null,
            tp: t.tp != null ? Number(t.tp) : null,
            profit: t.profit != null ? Number(t.profit) : null,
          };
        }
        return { ticket: String(t), dir: null, lot: null, entry: null, sl: null, tp: null, profit: null };
      });

      const v4PollMs = r.v4_last_poll_ms != null ? Number(r.v4_last_poll_ms) : null;
      const licExpMs = r.license_expires_at_ms != null ? Number(r.license_expires_at_ms) : null;
      const licDaysLeft = licExpMs ? Math.ceil((licExpMs - now) / (24 * 60 * 60 * 1000)) : null;

      // Pending = license exists but EA never reported status yet.
      const everReported = r.account_login != null;

      return {
        license_id: String(r.license_id),
        magic: Number(r.magic),
        license_status: r.license_status != null ? String(r.license_status) : null,
        license_expires_at_ms: licExpMs,
        license_days_left: licDaysLeft,
        license_notes: r.license_notes != null ? String(r.license_notes) : null,
        license_created_at_ms: r.license_created_at_ms != null ? Number(r.license_created_at_ms) : null,
        account_login: r.account_login != null ? String(r.account_login) : null,
        server: r.server != null ? String(r.server) : null,
        symbol: r.symbol != null ? String(r.symbol) : "XAUUSD",
        has_position: Number(r.has_position) === 1,
        open_tickets: tickets.length,
        tickets,
        balance: bal,
        equity: eq,
        floating_usd: floating != null ? Number(floating.toFixed(2)) : null,
        floating_pct: floatingPct != null ? Number(floatingPct.toFixed(3)) : null,
        age_sec: ageMs != null ? Math.round(ageMs / 1000) : null,
        stale: ageMs != null && ageMs > 24 * 60 * 60 * 1000,
        updated_at_ms: updMs || null,
        v4_last_poll_ms: v4PollMs,
        v4_active: v4PollMs != null && (now - v4PollMs) < 5 * 60 * 1000,
        pending: !everReported,
      };
    });

    return res.json({ ok: true, count: customers.length, customers });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

app.get("/admin/positions/all", async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (!mcAuthDashboard(req, res)) return;
  try {
    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_unavailable" });
    const startBalance = Number(req.query.start_balance) || null;

    const rows = await db.execute({
      sql:
        "SELECT p.account_login, p.server, p.magic, p.symbol, p.has_position, p.tickets_json, " +
        "p.equity, p.balance, p.updated_at_ms, " +
        "v.last_poll_ms AS v4_last_poll_ms, " +
        "l.expires_at_ms AS license_expires_at_ms, " +
        "l.status AS license_status, " +
        "l.notes AS license_notes " +
        "FROM ea_positions p " +
        "LEFT JOIN v4_pollers v ON v.account_login = p.account_login AND v.server = p.server " +
        "LEFT JOIN licenses l ON l.magic = p.magic " +
        "ORDER BY p.updated_at_ms DESC",
    });

    const now = Date.now();
    const accounts = (rows.rows || []).map((r) => {
      const eq = r.equity != null ? Number(r.equity) : null;
      const bal = r.balance != null ? Number(r.balance) : null;
      const updMs = r.updated_at_ms != null ? Number(r.updated_at_ms) : 0;
      const ageMs = updMs ? now - updMs : null;

      // Floating P/L on currently-open positions: eq - bal (negative = drawdown)
      const floating = (eq != null && bal != null) ? eq - bal : null;
      const floatingPct = (floating != null && bal > 0) ? (floating / bal) * 100 : null;

      // Total drawdown vs an optional challenge starting balance.
      const fromStart = (eq != null && startBalance) ? eq - startBalance : null;
      const fromStartPct = (fromStart != null && startBalance > 0) ? (fromStart / startBalance) * 100 : null;

      let ticketsRaw = [];
      try { ticketsRaw = JSON.parse(String(r.tickets_json || "[]")); } catch {}
      // Accept both old (["123","456"]) and new ([{ticket,dir,lot,entry,...}])
      // EA push formats. Always emit the rich shape so the dashboard can
      // render lot/SL/TP/PnL per ticket where available.
      const tickets = (Array.isArray(ticketsRaw) ? ticketsRaw : []).map((t) => {
        if (t && typeof t === "object") {
          return {
            ticket: t.ticket != null ? String(t.ticket) : null,
            dir: t.dir != null ? String(t.dir) : null,
            magic: t.magic != null ? Number(t.magic) : null,
            lot: t.lot != null && Number.isFinite(Number(t.lot)) ? Number(t.lot) : null,
            entry: t.entry != null && Number.isFinite(Number(t.entry)) ? Number(t.entry) : null,
            sl: t.sl != null && Number.isFinite(Number(t.sl)) ? Number(t.sl) : null,
            tp: t.tp != null && Number.isFinite(Number(t.tp)) ? Number(t.tp) : null,
            profit: t.profit != null && Number.isFinite(Number(t.profit)) ? Number(t.profit) : null,
          };
        }
        return { ticket: String(t), dir: null, magic: null, lot: null, entry: null, sl: null, tp: null, profit: null };
      });

      const v4PollMs = r.v4_last_poll_ms != null ? Number(r.v4_last_poll_ms) : null;
      const licExpMs = r.license_expires_at_ms != null ? Number(r.license_expires_at_ms) : null;
      const licDaysLeft = licExpMs ? Math.ceil((licExpMs - Date.now()) / (24 * 60 * 60 * 1000)) : null;
      return {
        account_login: String(r.account_login),
        server: String(r.server),
        magic: Number(r.magic),
        symbol: String(r.symbol),
        has_position: Number(r.has_position) === 1,
        open_tickets: tickets.length,
        tickets,
        license_expires_at_ms: licExpMs,
        license_days_left: licDaysLeft,
        license_status: r.license_status != null ? String(r.license_status) : null,
        balance: bal,
        equity: eq,
        floating_usd: floating != null ? Number(floating.toFixed(2)) : null,
        floating_pct: floatingPct != null ? Number(floatingPct.toFixed(3)) : null,
        from_start_usd: fromStart != null ? Number(fromStart.toFixed(2)) : null,
        from_start_pct: fromStartPct != null ? Number(fromStartPct.toFixed(3)) : null,
        age_sec: ageMs != null ? Math.round(ageMs / 1000) : null,
        stale: ageMs != null && ageMs > 24 * 60 * 60 * 1000,
        updated_at_ms: updMs,
        // v4 install detection: only v4 EAs poll /ea/close-pending, so a
        // fresh last_poll_ms (within a few minutes) is proof the EA on this
        // account is running v4.
        v4_last_poll_ms: v4PollMs,
        v4_active: v4PollMs != null && (Date.now() - v4PollMs) < 5 * 60 * 1000,
      };
    });

    return res.json({ ok: true, count: accounts.length, start_balance: startBalance, accounts });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// GET /admin/mod-pollers?key=DASHBOARD_KEY — who's calling /signal/mods?
app.get("/admin/mod-pollers", (req, res) => {
  if (!mcAuthDashboard(req, res)) return;
  const now = Date.now();
  const list = [...(_modPollerStats?.entries?.() || [])].map(([key, v]) => ({
    key, count: v.count, last_ago_sec: Math.round((now - v.lastTs) / 1000),
  })).sort((a, b) => a.last_ago_sec - b.last_ago_sec);
  return res.json({ ok: true, pollers: list });
});

// POST /signal/modify
// Auth: master EA_API_KEY or any active license key (via X-API-Key header),
//   OR DASHBOARD_KEY in query string for admin/Claude-side modify.
// Body: { signal_id, sl?, tp?:number|number[]|string }
// Records an SL/TP change on a live signal. Customer EAs that have already
// executed this signal will pick up the change via /signal/mods on their next
// poll and apply it to their broker position.
async function _recordSignalMod(db, signal_id, sl, tpArr) {
  const ts = Date.now();
  await db.execute({
    sql: "INSERT INTO signal_mods (signal_id, ts_ms, sl, tp_json) VALUES (?,?,?,?)",
    args: [signal_id, ts, Number.isFinite(sl) ? Number(sl) : null, JSON.stringify(tpArr || [])],
  });
  await db.execute({
    sql: "UPDATE signals SET sl=COALESCE(?,sl), tp_json=COALESCE(?,tp_json) WHERE id=?",
    args: [Number.isFinite(sl) ? Number(sl) : null, (tpArr && tpArr.length) ? JSON.stringify(tpArr) : null, signal_id],
  });
  return ts;
}
function _parseTp(raw) {
  if (raw == null) return [];
  if (typeof raw === "number") return [raw];
  if (Array.isArray(raw)) return raw.map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0);
  return String(raw).split(",").map((x) => Number(String(x).trim())).filter((n) => Number.isFinite(n) && n > 0);
}

app.post("/signal/modify", async (req, res) => {
  try {
    // Accept either X-API-Key (EA call) or ?key=DASHBOARD_KEY (admin).
    const apiKey = req.header("x-api-key");
    const dashKey = String(req.query.key || "");
    const expectedDash = process.env.DASHBOARD_KEY ? String(process.env.DASHBOARD_KEY).trim() : "";
    let authed = false;
    if (expectedDash && dashKey === expectedDash) authed = true;
    if (!authed && apiKey) authed = await isAuthorizedEaApiKey(apiKey);
    if (!authed) return res.status(401).json({ ok: false, error: "unauthorized" });

    let body = req.body;
    if (typeof body === "string") body = JSON.parse(firstJsonObject(body) || body);

    const signal_id = body?.signal_id ? String(body.signal_id) : "";
    const sl = body?.sl != null ? Number(body.sl) : null;
    const tpArr = _parseTp(body?.tp);
    if (!signal_id) return res.status(400).json({ ok: false, error: "bad_signal_id" });
    if ((sl == null || !Number.isFinite(sl)) && tpArr.length === 0) {
      return res.status(400).json({ ok: false, error: "nothing_to_modify" });
    }

    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_required" });
    const sigRow = await db.execute({ sql: "SELECT id,status FROM signals WHERE id=? LIMIT 1", args: [signal_id] });
    if (!sigRow.rows?.[0]) return res.status(404).json({ ok: false, error: "signal_not_found" });
    if (!["new", "active"].includes(String(sigRow.rows[0].status))) {
      return res.status(409).json({ ok: false, error: "signal_not_open", status: sigRow.rows[0].status });
    }

    const ts = await _recordSignalMod(db, signal_id, sl, tpArr);
    return res.json({ ok: true, signal_id, sl, tp: tpArr, ts_ms: ts });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// GET /signal/mods?account_login=...&server=...&since_ms=...
// Customer EAs poll this every few seconds to fetch SL/TP changes for signals
// they have already executed. Returns mods newer than since_ms, scoped to
// signals this account actually has a successful execution on.
// Lightweight counter of who's polling /signal/mods — helps diagnose whether
// a customer is on the new EA version (which polls this) or the old one.
const _modPollerStats = new Map(); // key=`${account}@${server}` -> { count, lastTs }
// Per-account result cache so polling every 5s only hits the DB once per ~10s.
const _modPollCache = new Map(); // key=`${account}@${server}@${since_ms}` -> { result, ts }
const MOD_POLL_CACHE_MS = 10000;
app.get("/signal/mods", async (req, res) => {
  try {
    const account_login = req.query.account_login != null ? String(req.query.account_login).trim() : "";
    const server = req.query.server != null ? String(req.query.server).trim() : "";
    const since_ms = Number(req.query.since_ms || 0);
    if (!account_login || !server) return res.status(400).json({ ok: false, error: "missing_account_identity" });

    // Track who's polling.
    const key = `${account_login}@${server}`;
    const cur = _modPollerStats.get(key) || { count: 0, lastTs: 0 };
    cur.count++;
    cur.lastTs = Date.now();
    _modPollerStats.set(key, cur);

    // Cache hit? Return last DB result without hitting DB again.
    const cacheKey = `${key}@${since_ms}`;
    const cached = _modPollCache.get(cacheKey);
    if (cached && (Date.now() - cached.ts) < MOD_POLL_CACHE_MS) {
      return res.json(cached.result);
    }

    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_required" });

    // Sparse cleanup: drop mods older than 24h.
    if (Math.random() < 0.02) {
      try { await db.execute({ sql: "DELETE FROM signal_mods WHERE ts_ms < ?", args: [Date.now() - 86400000] }); } catch {}
    }

    const rows = await db.execute({
      sql:
        "SELECT m.id, m.signal_id, m.ts_ms, m.sl, m.tp_json " +
        "FROM signal_mods m " +
        "INNER JOIN signal_exec2 e ON e.signal_id = m.signal_id AND e.account_login = ? AND e.server = ? AND e.ok_mod = 1 " +
        "WHERE m.ts_ms > ? " +
        "ORDER BY m.ts_ms ASC LIMIT 50",
      args: [account_login, server, Number.isFinite(since_ms) ? since_ms : 0],
    });

    const mods = (rows.rows || []).map((r) => {
      let tp = [];
      try { tp = JSON.parse(String(r.tp_json || "[]")); } catch { tp = []; }
      return {
        signal_id: String(r.signal_id),
        ts_ms: Number(r.ts_ms),
        sl: r.sl != null ? Number(r.sl) : null,
        tp,
      };
    });

    const result = { ok: true, mods, server_now_ms: Date.now() };
    _modPollCache.set(cacheKey, { result, ts: Date.now() });
    // Sparse cache cleanup
    if (Math.random() < 0.02 && _modPollCache.size > 500) {
      const cutoff = Date.now() - 60000;
      for (const [k, v] of _modPollCache) if (v.ts < cutoff) _modPollCache.delete(k);
    }
    return res.json(result);
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// POST /admin/signal/create  (?key=DASHBOARD_KEY)
// Body: { symbol, direction, sl, tp, risk_pct?, comment? }
// Creates a new server-side signal that BOTH the master EA AND all customer EAs
// will pick up via /signal/next on their next poll. Use this for admin-initiated
// broadcasts when you want the trade opened on every connected account.
app.post("/admin/signal/create", async (req, res) => {
  if (!mcAuthDashboard(req, res)) return;
  try {
    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_unavailable" });

    let body = req.body;
    if (typeof body === "string") body = JSON.parse(firstJsonObject(body) || body);

    const symbol = body?.symbol ? String(body.symbol).toUpperCase() : "XAUUSD";
    const direction = body?.direction ? String(body.direction).toUpperCase() : "";
    const sl = Number(body?.sl);
    let risk_pct = body?.risk_pct != null ? Number(body.risk_pct) : 0.5;
    if (!Number.isFinite(risk_pct) || risk_pct <= 0) risk_pct = 0.5;
    const comment = body?.comment != null ? String(body.comment) : "admin";

    let tp = body?.tp;
    if (typeof tp === "number") tp = [tp];
    if (typeof tp === "string") {
      tp = tp.split(",").map((x) => Number(String(x).trim())).filter((n) => Number.isFinite(n) && n > 0);
    }
    if (!Array.isArray(tp)) tp = [];

    if (!["BUY", "SELL"].includes(direction)) return res.status(400).json({ ok: false, error: "bad_direction" });
    if (!Number.isFinite(sl) || sl <= 0) return res.status(400).json({ ok: false, error: "bad_sl" });
    if (!tp.length) return res.status(400).json({ ok: false, error: "bad_tp" });

    const id = `admin-${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`;
    const nowMs = Date.now();
    const created_at_mt5 = formatMt5(nowMs);

    await db.execute({
      sql: "INSERT OR REPLACE INTO signals (id,symbol,direction,sl,tp_json,risk_pct,comment,status,created_at_ms,created_at_mt5) VALUES (?,?,?,?,?,?,?,?,?,?)",
      args: [id, symbol, direction, sl, JSON.stringify(tp), risk_pct, comment, "new", nowMs, created_at_mt5],
    });
    try { _invalidateNextSignalCache(symbol); } catch {}

    return res.json({ ok: true, id, symbol, direction, sl, tp, risk_pct, created_at_ms: nowMs });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// POST /admin/signal/:id/simulate-close  (?key=DASHBOARD_KEY)
// Calls the same close logic /signal/closed runs (including the spurious-close
// guard), but authed by DASHBOARD_KEY so test harness can exercise it without
// the SIGNAL_SECRET. Returns whatever /signal/closed would return.
app.post("/admin/signal/:id/simulate-close", async (req, res) => {
  if (!mcAuthDashboard(req, res)) return;
  try {
    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_unavailable" });
    const id = String(req.params.id);
    const sigRow = await db.execute({
      sql: "SELECT id,status,created_at_ms FROM signals WHERE id=? LIMIT 1",
      args: [id],
    });
    const sig = sigRow.rows?.[0];
    if (!sig) return res.status(404).json({ ok: false, error: "signal_not_found" });

    const createdAtMs = sig.created_at_ms != null ? Number(sig.created_at_ms) : 0;
    const ageMsServer = createdAtMs ? Date.now() - createdAtMs : Infinity;
    const statusStr = String(sig.status);
    const dbg = { current_status: statusStr, status_type: typeof sig.status, created_at_ms: createdAtMs, age_ms_server: ageMsServer };
    if (createdAtMs && ageMsServer < 30000 && statusStr === "active") {
      return res.json({ ok: true, ignored: "too_soon_after_open", debug: dbg });
    }

    await db.execute({
      sql: "UPDATE signals SET status='closed', closed_at_ms=?, close_outcome=?, close_result=? WHERE id=?",
      args: [Date.now(), "SIM_CLOSE", "test simulation", id],
    });
    return res.json({ ok: true, closed: id, debug: dbg });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// POST /admin/signal/:id/close  (?key=DASHBOARD_KEY)
// Admin-only forced close (bypasses guard) — used by test harness for cleanup.
app.post("/admin/signal/:id/close", async (req, res) => {
  if (!mcAuthDashboard(req, res)) return;
  try {
    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_unavailable" });
    const id = String(req.params.id);
    await db.execute({
      sql: "UPDATE signals SET status='closed', closed_at_ms=?, close_outcome=?, close_result=? WHERE id=?",
      args: [Date.now(), "ADMIN_CLOSE", "test cleanup", id],
    });
    return res.json({ ok: true, closed: id });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// GET /admin/customer/:login  (?key=DASHBOARD_KEY)
// One-stop diagnostic for a specific customer. Shows last seen, balance/equity,
// executions, and recent broadcast signals with a per-signal "took/missed" flag.
// Use this instead of asking the customer for screenshots.
app.get("/admin/customer/:login", async (req, res) => {
  if (!mcAuthDashboard(req, res)) return;
  try {
    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_unavailable" });
    const login = String(req.params.login);

    // 1) Last seen + balance/equity from ea_positions
    const posRows = await db.execute({
      sql: "SELECT account_login,server,magic,symbol,has_position,tickets_json,equity,balance,updated_at_ms FROM ea_positions WHERE account_login=? ORDER BY updated_at_ms DESC",
      args: [login],
    });
    const positions = posRows.rows || [];
    const lastSeen = positions[0]?.updated_at_ms ? Number(positions[0].updated_at_ms) : null;

    // 2) License info (by login)
    const licRows = await db.execute({
      sql: "SELECT id,api_key,magic,status,notes,expires_at_ms,last_seen_ms,last_seen_account_login,last_seen_server FROM licenses WHERE last_seen_account_login=? ORDER BY created_at_ms DESC LIMIT 1",
      args: [login],
    });
    const license = licRows.rows?.[0] || null;

    // 3) Recent broadcast signals (last 24h)
    const since24h = Date.now() - 24 * 60 * 60 * 1000;
    const sigRows = await db.execute({
      sql: "SELECT id,symbol,direction,sl,tp_json,status,created_at_ms,closed_at_ms,close_outcome,close_result FROM signals WHERE created_at_ms >= ? ORDER BY created_at_ms DESC LIMIT 50",
      args: [since24h],
    });
    const signals = sigRows.rows || [];

    // 4) Customer's executions (last 24h)
    const execRows = await db.execute({
      sql: "SELECT signal_id,ticket,fill_price,filled_at_ms,ok_mod FROM signal_exec2 WHERE account_login=? AND filled_at_ms >= ? ORDER BY filled_at_ms DESC LIMIT 50",
      args: [login, since24h],
    });
    const executedIds = new Set((execRows.rows || []).map((r) => String(r.signal_id)));

    // 5) Enrich signals with took/missed flag
    const sigDiagnostic = signals.map((s) => ({
      id: String(s.id),
      symbol: s.symbol,
      direction: s.direction,
      status: s.status,
      created_at_ms: Number(s.created_at_ms),
      closed_at_ms: s.closed_at_ms ? Number(s.closed_at_ms) : null,
      close_outcome: s.close_outcome,
      close_result: s.close_result,
      took: executedIds.has(String(s.id)),
      is_manual_broadcast: String(s.id).startsWith("m-"),
      // Was this signal originally from this account? (i.e. master)
      from_this_account: String(s.id).startsWith(`m-${login}-`),
    }));

    const tookCount = sigDiagnostic.filter((s) => s.took && !s.from_this_account).length;
    const missedCount = sigDiagnostic.filter((s) => !s.took && !s.from_this_account).length;

    // 6) Recent polls (last 24h)
    let polls = [];
    try {
      const pollRows = await db.execute({
        sql: "SELECT ts_ms,server,symbol,since_ms,returned_signal_id,result FROM ea_polls WHERE account_login=? AND ts_ms >= ? ORDER BY ts_ms DESC LIMIT 100",
        args: [login, since24h],
      });
      polls = pollRows.rows || [];
    } catch { /* table might not exist yet */ }

    const lastPollMs = polls[0]?.ts_ms ? Number(polls[0].ts_ms) : null;
    const pollsWithSignal = polls.filter((p) => p.returned_signal_id != null);

    return res.json({
      ok: true,
      login,
      license: license ? {
        id: license.id,
        status: license.status,
        notes: license.notes,
        expires_at_ms: license.expires_at_ms,
        license_last_seen_ms: license.last_seen_ms,
        last_seen_server: license.last_seen_server,
      } : null,
      last_status_post_ms: lastSeen,
      last_status_age_minutes: lastSeen ? Math.round((Date.now() - lastSeen) / 60000) : null,
      last_poll_ms: lastPollMs,
      last_poll_age_minutes: lastPollMs ? Math.round((Date.now() - lastPollMs) / 60000) : null,
      polls_24h_total: polls.length,
      polls_24h_with_signal: pollsWithSignal.length,
      polls_recent: polls.slice(0, 20),
      positions: positions.map((p) => ({
        server: p.server,
        magic: p.magic,
        symbol: p.symbol,
        has_position: !!p.has_position,
        equity: p.equity,
        balance: p.balance,
        updated_at_ms: p.updated_at_ms,
        tickets: (() => { try { return JSON.parse(String(p.tickets_json || "[]")); } catch { return []; } })(),
      })),
      summary_24h: {
        broadcast_signals: sigDiagnostic.filter((s) => !s.from_this_account).length,
        took: tookCount,
        missed: missedCount,
      },
      signals_24h: sigDiagnostic,
      executions_24h: execRows.rows || [],
    });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// GET /admin/signals/recent  (?key=DASHBOARD_KEY[&limit=20][&symbol=XAUUSD])
// Returns recent signals with their full status + execution history per account.
// Built for debugging "why didn't customer X get this signal" cases.
app.get("/admin/signals/recent", async (req, res) => {
  if (!mcAuthDashboard(req, res)) return;
  try {
    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_unavailable" });
    const limit = Math.min(Number(req.query.limit) || 20, 100);
    const symbol = req.query.symbol ? String(req.query.symbol).toUpperCase() : null;

    const sql = symbol
      ? "SELECT id,symbol,direction,sl,tp_json,status,comment,created_at_ms,closed_at_ms,close_outcome,close_result FROM signals WHERE symbol=? ORDER BY created_at_ms DESC LIMIT ?"
      : "SELECT id,symbol,direction,sl,tp_json,status,comment,created_at_ms,closed_at_ms,close_outcome,close_result FROM signals ORDER BY created_at_ms DESC LIMIT ?";
    const args = symbol ? [symbol, limit] : [limit];
    const sigRows = await db.execute({ sql, args });
    const signals = sigRows.rows || [];

    // Fetch all exec entries for these signals in one query
    const ids = signals.map((s) => String(s.id));
    let execMap = {};
    if (ids.length > 0) {
      const placeholders = ids.map(() => "?").join(",");
      const execRows = await db.execute({
        sql: `SELECT signal_id,account_login,server,ticket,fill_price,filled_at_ms,ok_mod FROM signal_exec2 WHERE signal_id IN (${placeholders}) ORDER BY filled_at_ms ASC`,
        args: ids,
      });
      for (const row of execRows.rows || []) {
        const sid = String(row.signal_id);
        if (!execMap[sid]) execMap[sid] = [];
        execMap[sid].push(row);
      }
    }

    const enriched = signals.map((s) => ({
      id: String(s.id),
      symbol: s.symbol,
      direction: s.direction,
      sl: s.sl,
      tp: (() => { try { return JSON.parse(String(s.tp_json || "[]")); } catch { return []; } })(),
      status: s.status,
      comment: s.comment,
      created_at_ms: s.created_at_ms,
      closed_at_ms: s.closed_at_ms,
      close_outcome: s.close_outcome,
      close_result: s.close_result,
      executions: execMap[String(s.id)] || [],
    }));

    return res.json({ ok: true, count: enriched.length, signals: enriched });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// GET/POST /api/cron/license-reminders  (?key=DASHBOARD_KEY)
// Daily cron: DM the admin a list of licenses expiring within 3 days or already
// expired. Schedule via cron-job.org at 09:00 local time.
async function _runLicenseReminderJob(db) {
  const nowMs = Date.now();
  const threshMs = nowMs + 3 * 24 * 60 * 60 * 1000;
  const rows = await db.execute({
    sql: "SELECT id,email,magic,status,notes,expires_at_ms FROM licenses WHERE status='active' AND expires_at_ms IS NOT NULL AND expires_at_ms <= ? ORDER BY expires_at_ms ASC",
    args: [threshMs],
  });
  const list = rows.rows || [];
  if (list.length === 0) return { ok: true, sent: 0, count: 0 };

  const fmt = (ms) => new Date(Number(ms)).toISOString().slice(0, 16).replace("T", " ");
  const extractTg = (notes) => {
    const m = String(notes || "").match(/@([A-Za-z0-9_]+)/);
    return m ? "@" + m[1] : null;
  };

  const lines = list.map((l) => {
    const tg = extractTg(l.notes) || l.email || "—";
    const diffMs = Number(l.expires_at_ms) - nowMs;
    const status = diffMs <= 0
      ? `❌ EXPIRED`
      : `⚠️ ${Math.ceil(diffMs / (24 * 60 * 60 * 1000))}d left`;
    return `• ${tg} — ${status} (${fmt(l.expires_at_ms)} UTC, magic ${l.magic})`;
  });

  const text =
    `🔔 License Renewal Reminder\n` +
    `${list.length} license(s) need attention:\n\n` +
    lines.join("\n") +
    `\n\nSend 30 USDC renewal to extend, or revoke via admin panel.`;

  const adminChatId = String(process.env.ADMIN_CHAT_ID || "8210317741");
  await tgSendMessage({ chatId: adminChatId, text });
  return { ok: true, sent: 1, count: list.length };
}

app.post("/api/cron/license-reminders", async (req, res) => {
  if (!mcAuthDashboard(req, res)) return;
  try {
    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_unavailable" });
    const result = await _runLicenseReminderJob(db);
    return res.json(result);
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});
app.get("/api/cron/license-reminders", async (req, res) => {
  if (!mcAuthDashboard(req, res)) return;
  try {
    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_unavailable" });
    const result = await _runLicenseReminderJob(db);
    return res.json(result);
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// GET /download/:license_id
// Public download of a per-user installer zip containing:
//   - The EA .mq5 source
//   - install.ps1 with the user's api_key + magic embedded
//   - README.txt with simple install instructions
app.get("/download/:license_id", async (req, res) => {
  try {
    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_unavailable" });

    const id = String(req.params.license_id || "");
    const rows = await db.execute({
      sql: "SELECT id,api_key,magic,status,expires_at_ms FROM licenses WHERE id=? LIMIT 1",
      args: [id],
    });
    const lic = rows.rows?.[0];
    if (!lic) return res.status(404).json({ ok: false, error: "unknown_license" });
    if (String(lic.status) !== "active") return res.status(403).json({ ok: false, error: `license_${String(lic.status)}` });

    const expiresAt = lic.expires_at_ms != null ? Number(lic.expires_at_ms) : null;
    if (Number.isFinite(expiresAt) && expiresAt > 0 && Date.now() > expiresAt) {
      return res.status(403).json({ ok: false, error: "license_expired" });
    }

    let eaSource;
    try {
      eaSource = require("fs").readFileSync(__dirname + "/mt5/FlexbotEA_ReadyToUse_MasterBroadcast_v3_AllInOne.mq5", "utf8");
    } catch (e) {
      return res.status(500).json({ ok: false, error: "ea_source_missing" });
    }

    const apiKey = String(lic.api_key);
    const magic = String(lic.magic);
    const baseUrl = String(process.env.PUBLIC_BASE_URL || "https://flexbot-qpf2.onrender.com").trim().replace(/\/+$/, "");
    const eaName = "FlexbotEA_ReadyToUse_MasterBroadcast_v3_AllInOne";

    // PowerShell installer — detects MT5, installs EA, writes .set file with
    // pre-filled inputs, adds WebRequest URL allowlist. User then drags the
    // EA on a chart in MT5.
    const installPs1 = `#requires -Version 5.1
$ErrorActionPreference = 'Stop'

$ApiKey = '${apiKey}'
$Magic  = '${magic}'
$Server = '${baseUrl}'
$EaName = '${eaName}'

# Helpers for pretty output
function Write-Banner {
  # Use UTF-8 for the console so box-drawing chars render correctly.
  try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

  Write-Host ''
  Write-Host '                                                                          ' -BackgroundColor Black
  Write-Host '      ███████╗██╗     ███████╗██╗  ██╗██████╗  ██████╗ ████████╗     ' -ForegroundColor Yellow -BackgroundColor Black
  Write-Host '      ██╔════╝██║     ██╔════╝╚██╗██╔╝██╔══██╗██╔═══██╗╚══██╔══╝     ' -ForegroundColor Yellow -BackgroundColor Black
  Write-Host '      █████╗  ██║     █████╗   ╚███╔╝ ██████╔╝██║   ██║   ██║        ' -ForegroundColor Yellow -BackgroundColor Black
  Write-Host '      ██╔══╝  ██║     ██╔══╝   ██╔██╗ ██╔══██╗██║   ██║   ██║        ' -ForegroundColor Yellow -BackgroundColor Black
  Write-Host '      ██║     ███████╗███████╗██╔╝ ██╗██████╔╝╚██████╔╝   ██║        ' -ForegroundColor Yellow -BackgroundColor Black
  Write-Host '      ╚═╝     ╚══════╝╚══════╝╚═╝  ╚═╝╚═════╝  ╚═════╝    ╚═╝        ' -ForegroundColor Yellow -BackgroundColor Black
  Write-Host '                                                                          ' -BackgroundColor Black
  Write-Host '              Automated XAUUSD Trading  ·  Installer v2              ' -ForegroundColor White -BackgroundColor Black
  Write-Host '                       www.fxflexbot.com                             ' -ForegroundColor DarkGray -BackgroundColor Black
  Write-Host '                                                                          ' -BackgroundColor Black
  Write-Host ''
}
function Write-Step($num, $total, $label) {
  Write-Host ''
  Write-Host (" [" + $num + "/" + $total + "] ") -ForegroundColor Cyan -NoNewline
  Write-Host $label -ForegroundColor White
}
function Write-Ok($msg)   { Write-Host "       OK  " -ForegroundColor Green -NoNewline; Write-Host $msg -ForegroundColor Gray }
function Write-Warn($msg) { Write-Host "       !   " -ForegroundColor Yellow -NoNewline; Write-Host $msg -ForegroundColor Yellow }
function Write-Fail($msg) { Write-Host "       X   " -ForegroundColor Red -NoNewline; Write-Host $msg -ForegroundColor Red }
function Write-Info($msg) { Write-Host "       -   " -ForegroundColor DarkGray -NoNewline; Write-Host $msg -ForegroundColor Gray }

try {

Clear-Host
Write-Banner
Write-Host '   Welcome! This installer will set up Flexbot on your MT5.' -ForegroundColor White
Write-Host '   No technical knowledge needed - just follow the prompts.' -ForegroundColor DarkGray
Start-Sleep -Milliseconds 600

# ============ STEP 1/5: detect MT5 ============
Write-Step 1 5 'Looking for your MetaTrader 5...'
$terminals = Get-ChildItem -Path "$env:APPDATA\\MetaQuotes\\Terminal" -Directory -ErrorAction SilentlyContinue |
  Where-Object { Test-Path "$($_.FullName)\\MQL5\\Experts" }

if (-not $terminals -or $terminals.Count -eq 0) {
  Write-Fail 'No MT5 installation found on this PC.'
  Write-Host ''
  Write-Host '   What to do:' -ForegroundColor Yellow
  Write-Host '     1. Install MT5 from your broker (e.g. FTMO, Vantage)' -ForegroundColor White
  Write-Host '     2. Open MT5 at least once and log in' -ForegroundColor White
  Write-Host '     3. Run this installer again' -ForegroundColor White
  Write-Host ''
  Read-Host '   Press Enter to close'
  exit 1
}

if ($terminals.Count -gt 1) {
  Write-Info ("Found " + $terminals.Count + " MT5 installations - pick which one to use:")
  Write-Host ''
  for ($i=0; $i -lt $terminals.Count; $i++) {
    $name = $terminals[$i].Name
    Write-Host ("         [" + $i + "] ") -ForegroundColor Cyan -NoNewline
    Write-Host $name -ForegroundColor White
  }
  Write-Host ''
  $idx = Read-Host '       Type the number and press Enter'
  $terminal = $terminals[[int]$idx]
} else {
  $terminal = $terminals[0]
}
Write-Ok ("Using terminal: " + $terminal.Name)

$expertsDir = Join-Path $terminal.FullName 'MQL5\\Experts'
$presetsDir = Join-Path $terminal.FullName 'MQL5\\Presets'
$configDir  = Join-Path $terminal.FullName 'config'
New-Item -Path $expertsDir -ItemType Directory -Force | Out-Null
New-Item -Path $presetsDir -ItemType Directory -Force | Out-Null

# ============ STEP 2/5: copy EA + clear old cache ============
Write-Step 2 5 'Installing the EA file...'
$eaTarget = Join-Path $expertsDir "$EaName.mq5"
Copy-Item -Path (Join-Path $PSScriptRoot "$EaName.mq5") -Destination $eaTarget -Force
Write-Ok 'EA source copied'
$oldEx5 = Join-Path $expertsDir "$EaName.ex5"
if (Test-Path $oldEx5) {
  Remove-Item -Path $oldEx5 -Force
  Write-Ok 'Old compiled version cleared (so MT5 picks up the new one)'
}

# ============ STEP 3/5: compile ============
Write-Step 3 5 'Compiling the EA so MT5 can load it...'
$metaEditor = $null
foreach ($cand in @('terminal64.exe','terminal.exe')) {
  $exe = Get-ChildItem -Path 'C:\\Program Files' -Recurse -Filter $cand -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($exe) {
    $editor = Join-Path (Split-Path $exe.FullName) 'metaeditor64.exe'
    if (Test-Path $editor) { $metaEditor = $editor; break }
  }
}
if ($metaEditor) {
  & $metaEditor /compile:"$eaTarget" /log | Out-Null
  Start-Sleep -Milliseconds 800
  $newEx5 = Join-Path $expertsDir "$EaName.ex5"
  if (Test-Path $newEx5) {
    Write-Ok 'Compiled successfully'
  } else {
    Write-Warn 'Auto-compile did not produce .ex5 - MT5 will compile on its own at startup.'
  }
} else {
  Write-Warn 'MetaEditor not found - MT5 will auto-compile when it starts (no action needed).'
}

# ============ STEP 4/5: write preset ============
Write-Step 4 5 'Saving your personal license preset...'
$setContent = @"
; FlexBot preset - pre-filled for this license
InpEaApiKey=$ApiKey
InpSignalSecret=$ApiKey
InpMagic=$Magic
InpSymbol=XAUUSD
InpBaseUrl=$Server
InpMaxDailyLossPercent=4.0
InpDailyLossCloseAllOnAccount=true
InpDailyResetGmtOffsetHours=2
"@
$setPath = Join-Path $presetsDir "$EaName.set"
Set-Content -Path $setPath -Value $setContent -Encoding ASCII
Write-Ok 'Preset saved (your unique API key is baked in)'

# ============ STEP 5/5: WebRequest allowlist ============
Write-Step 5 5 'Allowing MT5 to talk to the Flexbot server...'
$terminalIni = Join-Path $configDir 'terminal.ini'
if (Test-Path $terminalIni) {
  $iniRaw = Get-Content $terminalIni -Raw -Encoding Unicode
  if ($iniRaw -notlike "*$Server*") {
    $crlf = [string][char]13 + [string][char]10
    if ($iniRaw -match '(?im)^WebRequest=') {
      $replacement = '$1' + $crlf + 'WebRequest=' + $Server
      $iniRaw = $iniRaw -replace '(?im)^(WebRequest=.*)', $replacement
    } else {
      $iniRaw += $crlf + '[Experts]' + $crlf + 'WebRequest=' + $Server + $crlf
    }
    Set-Content -Path $terminalIni -Value $iniRaw -Encoding Unicode
    Write-Ok 'Server URL whitelisted in MT5 settings'
  } else {
    Write-Ok 'Server URL was already whitelisted'
  }
} else {
  Write-Warn 'MT5 config file not found yet.'
  Write-Info ('Add this URL manually in MT5 -> Tools -> Options -> Expert Advisors:')
  Write-Info ("   " + $Server)
}

# ============ DONE ============
Write-Host ''
Write-Host ''
Write-Host '   ============================================================' -ForegroundColor Green
Write-Host '                                                            ' -BackgroundColor Black
Write-Host '             INSTALLATION COMPLETE                          ' -ForegroundColor Green -BackgroundColor Black
Write-Host '             You are ready to trade.                        ' -ForegroundColor White -BackgroundColor Black
Write-Host '                                                            ' -BackgroundColor Black
Write-Host '   ============================================================' -ForegroundColor Green
Write-Host ''
Write-Host '   NEXT STEPS in MT5:' -ForegroundColor Cyan
Write-Host ''
Write-Host '     1. ' -ForegroundColor Cyan -NoNewline
Write-Host 'Restart MT5 if it is open right now (File -> Exit, reopen).' -ForegroundColor White
Write-Host '     2. ' -ForegroundColor Cyan -NoNewline
Write-Host 'Open an XAUUSD chart (any timeframe).' -ForegroundColor White
Write-Host '     3. ' -ForegroundColor Cyan -NoNewline
Write-Host 'Drag the EA from Navigator onto the chart.' -ForegroundColor White
Write-Host '     4. ' -ForegroundColor Cyan -NoNewline
Write-Host 'In the dialog: Inputs tab -> Load -> pick the preset -> OK.' -ForegroundColor White
Write-Host '     5. ' -ForegroundColor Cyan -NoNewline
Write-Host 'Make sure AutoTrading is ON (green button top toolbar).' -ForegroundColor White
Write-Host ''
Write-Host '   You will see a smiley/blue hat icon top-right of the chart.' -ForegroundColor DarkGray
Write-Host '   That means the bot is live and watching the market.' -ForegroundColor DarkGray
Write-Host ''
Write-Host '   Questions? Reply to the message you received the link in.' -ForegroundColor DarkGray
Write-Host ''

} catch {
  Write-Host ''
  Write-Host '======================================' -ForegroundColor Red
  Write-Host '  Installer hit an error' -ForegroundColor Red
  Write-Host '======================================' -ForegroundColor Red
  Write-Host ''
  Write-Host $_.Exception.Message -ForegroundColor Yellow
  Write-Host ''
  Write-Host 'Please screenshot this and send it to support.' -ForegroundColor Yellow
  Write-Host ''
}

Read-Host 'Press Enter to close this window'
`;

    // Tiny .bat wrapper so right-click → double-click works even when PowerShell
    // execution policy is restricted. Keeps the window open after completion.
    const installBat = `@echo off\r\ntitle FlexBot Installer\r\npowershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"\r\nif errorlevel 1 (\r\n  echo.\r\n  echo Installer exited with an error. Screenshot the message above and send to support.\r\n)\r\necho.\r\npause\r\n`;

    // Pre-baked preset (same content the installer writes). Shipped in the zip
    // so the customer always has a fallback they can drop into MQL5\Presets
    // manually if the installer fails.
    const presetSet = `; FlexBot preset — pre-filled for this license\r\nInpEaApiKey=${apiKey}\r\nInpSignalSecret=${apiKey}\r\nInpMagic=${magic}\r\nInpSymbol=XAUUSD\r\nInpBaseUrl=${baseUrl}\r\nInpMaxDailyLossPercent=4.0\r\nInpDailyLossCloseAllOnAccount=true\r\nInpDailyResetGmtOffsetHours=2\r\n`;

    const readme = `FlexBot Installer\n\nQuick start (easiest):\n1. Double-click  install.bat\n2. A black window opens, the installer runs, you press Enter at the end.\n3. Restart MT5, drag the EA onto a XAUUSD M1 chart, click Load preset.\n4. Enable AutoTrading. Done.\n\nIf Windows SmartScreen warns "Windows protected your PC":\n  Click "More info" -> "Run anyway".\n\nMANUAL INSTALL (if the installer won't run):\n1. In MT5: File -> Open Data Folder.\n2. Copy  ${eaName}.mq5  into  MQL5\\Experts.\n3. Copy  ${eaName}.set  into  MQL5\\Presets.\n4. In MT5: Tools -> Options -> Expert Advisors -> tick "Allow WebRequest for listed URL"\n   and add:  ${baseUrl}\n5. Restart MT5, drag EA on a XAUUSD chart, Load preset, enable AutoTrading.\n\nNeed help? Reply to the message you received this from.\n\nLicense: ${id}\nMagic:   ${magic}\n`;

    const archiver = require("archiver");
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="FlexBot-Installer-${id.slice(0, 8)}.zip"`);
    const zip = archiver("zip", { zlib: { level: 9 } });
    zip.on("error", (err) => {
      console.error("zip_error", err?.message);
      try { res.status(500).end(); } catch {}
    });
    zip.pipe(res);
    zip.append(eaSource, { name: `${eaName}.mq5` });
    zip.append(presetSet, { name: `${eaName}.set` });
    // Prepend a UTF-8 BOM so Windows PowerShell 5.1 reads box-drawing /
    // emoji / accented chars correctly. Without this they get mangled.
    const utf8Bom = Buffer.from([0xEF, 0xBB, 0xBF]);
    const installPs1Buffer = Buffer.concat([utf8Bom, Buffer.from(installPs1, "utf8")]);
    zip.append(installPs1Buffer, { name: "install.ps1" });
    zip.append(installBat, { name: "install.bat" });
    zip.append(readme, { name: "README.txt" });
    await zip.finalize();
  } catch (e) {
    console.error("download_error", e?.message);
    if (!res.headersSent) return res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// POST /license/validate
// Body: { api_key, magic, account_login?, server? }
// Public (the EA calls this from end-user machines, no shared secret).
app.post("/license/validate", async (req, res) => {
  try {
    const db = await getDb();
    if (!db) return res.status(503).json({ ok: false, error: "db_unavailable" });

    let body = req.body;
    if (typeof body === "string") body = JSON.parse(firstJsonObject(body) || body);

    const apiKey = body?.api_key != null ? String(body.api_key).trim() : "";
    const magic = body?.magic != null ? Number(body.magic) : 0;
    if (!apiKey) return res.status(400).json({ ok: false, status: "missing_key" });

    // Master EA uses the global EA_API_KEY env var, not a license — treat it as
    // a permanent unlimited license.
    const masterKey = process.env.EA_API_KEY ? String(process.env.EA_API_KEY).trim() : "";
    if (masterKey && apiKey === masterKey) {
      return res.json({ ok: true, status: "active", magic: magic || 8210317741, is_master: true });
    }

    const rows = await db.execute({
      sql: "SELECT id,status,magic,expires_at_ms FROM licenses WHERE api_key=? LIMIT 1",
      args: [apiKey],
    });
    const lic = rows.rows?.[0];
    if (!lic) return res.json({ ok: false, status: "unknown_key" });

    if (String(lic.status) === "revoked") return res.json({ ok: false, status: "revoked" });

    const expiresAt = lic.expires_at_ms != null ? Number(lic.expires_at_ms) : null;
    if (Number.isFinite(expiresAt) && expiresAt > 0 && Date.now() > expiresAt) {
      // Auto-flag as expired so the admin sees it.
      await db.execute({ sql: "UPDATE licenses SET status='expired' WHERE id=?", args: [String(lic.id)] });
      return res.json({ ok: false, status: "expired" });
    }

    if (magic && Number(lic.magic) !== magic) {
      return res.json({ ok: false, status: "magic_mismatch", expected_magic: Number(lic.magic) });
    }

    // Track last seen
    const accLogin = body?.account_login != null ? String(body.account_login) : null;
    const accServer = body?.server != null ? String(body.server) : null;
    await db.execute({
      sql: "UPDATE licenses SET last_seen_ms=?, last_seen_account_login=?, last_seen_server=? WHERE id=?",
      args: [Date.now(), accLogin, accServer, String(lic.id)],
    });

    return res.json({ ok: true, status: "active", magic: Number(lic.magic) });
  } catch (e) {
    return res.status(500).json({ ok: false, status: "error", error: String(e?.message || e) });
  }
});

// GET /admin/licenses  (?key=DASHBOARD_KEY) — HTML admin panel for licenses
app.get("/admin/licenses", async (req, res) => {
  if (!mcAuthDashboard(req, res)) return;
  const key = String(req.query.key || "");
  const db = await getDb();
  let licenses = [];
  if (db) {
    try {
      const rows = await db.execute({
        sql: "SELECT id,email,api_key,magic,status,notes,created_at_ms,expires_at_ms,last_seen_ms,last_seen_account_login FROM licenses ORDER BY CASE WHEN expires_at_ms IS NULL THEN 1 ELSE 0 END, expires_at_ms ASC LIMIT 500",
      });
      licenses = rows.rows || [];
    } catch { /* ignore */ }
  }

  const fmtTs = (ms) => {
    if (!ms) return "—";
    const d = new Date(Number(ms));
    return d.toISOString().slice(0, 16).replace("T", " ");
  };
  const escape = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const baseUrl = String(process.env.PUBLIC_BASE_URL || "https://flexbot-qpf2.onrender.com").trim().replace(/\/+$/, "");

  const nowMs = Date.now();
  const DAY_MS = 24 * 60 * 60 * 1000;
  const extractTg = (notes) => {
    const m = String(notes || "").match(/@([A-Za-z0-9_]+)/);
    return m ? "@" + m[1] : null;
  };

  const rowsHtml = licenses.map((l) => {
    const expires = l.expires_at_ms ? fmtTs(l.expires_at_ms) : "never";
    const lastSeen = l.last_seen_ms ? fmtTs(l.last_seen_ms) : "—";
    const dl = `${baseUrl}/download/${l.id}`;
    const stClass = l.status === "active" ? "ok" : "bad";
    const tg = extractTg(l.notes);
    const contact = tg || l.email || "—";

    let daysLeft = "—";
    let rowClass = "";
    if (l.expires_at_ms && l.status === "active") {
      const diffMs = Number(l.expires_at_ms) - nowMs;
      const d = Math.ceil(diffMs / DAY_MS);
      if (diffMs <= 0) {
        daysLeft = `<span class="status bad">EXPIRED</span>`;
        rowClass = " class=\"expired\"";
      } else if (d <= 3) {
        daysLeft = `<span class="status warn">${d}d left</span>`;
        rowClass = " class=\"warn\"";
      } else if (d <= 7) {
        daysLeft = `<span class="days-soon">${d}d</span>`;
      } else {
        daysLeft = `${d}d`;
      }
    } else if (!l.expires_at_ms) {
      daysLeft = "∞";
    }

    return `
      <tr${rowClass}>
        <td><strong>${escape(contact)}</strong></td>
        <td><span class="status ${stClass}">${escape(l.status)}</span></td>
        <td>${daysLeft}</td>
        <td>${escape(expires)}</td>
        <td><code>${escape(l.magic)}</code></td>
        <td>${escape(fmtTs(l.created_at_ms))}</td>
        <td>${escape(lastSeen)}<br><small>${escape(l.last_seen_account_login || "")}</small></td>
        <td>
          <button onclick="copyText('${escape(dl)}')">Copy link</button>
          <button onclick="copyText('${escape(l.api_key)}')">Copy key</button>
          ${l.status === "active" ? `<button class="danger" onclick="revoke('${escape(l.id)}')">Revoke</button>` : ""}
        </td>
      </tr>`;
  }).join("");

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>FlexBot — License Admin</title>
<style>
  :root { --bg:#0a0a0c; --card:#15151a; --muted:#7a7a85; --text:#e7e7eb; --acc:#5b9dff; --ok:#22c55e; --bad:#ef4444; --warn:#f59e0b; --border:#26262d; }
  * { box-sizing:border-box; }
  body { background:var(--bg); color:var(--text); font:14px/1.5 -apple-system,Segoe UI,Roboto,sans-serif; margin:0; padding:24px; }
  h1 { margin:0 0 16px; font-size:20px; }
  h2 { margin:24px 0 8px; font-size:14px; text-transform:uppercase; letter-spacing:.06em; color:var(--muted); }
  .card { background:var(--card); border:1px solid var(--border); border-radius:8px; padding:16px; margin-bottom:16px; }
  form { display:flex; gap:8px; flex-wrap:wrap; align-items:center; }
  input, button { background:#0a0a0c; color:var(--text); border:1px solid var(--border); padding:8px 12px; border-radius:6px; font:inherit; }
  input { min-width:180px; }
  button { cursor:pointer; }
  button:hover { border-color:var(--acc); }
  button.danger { color:var(--bad); border-color:#3a1f22; }
  button.danger:hover { border-color:var(--bad); }
  table { width:100%; border-collapse:collapse; }
  th, td { padding:8px 10px; text-align:left; border-bottom:1px solid var(--border); }
  th { font-size:11px; text-transform:uppercase; color:var(--muted); letter-spacing:.06em; }
  tr:last-child td { border-bottom:none; }
  code { background:#0a0a0c; padding:2px 6px; border-radius:4px; font-family:Menlo,Consolas,monospace; font-size:12px; }
  small { color:var(--muted); }
  .status { padding:2px 8px; border-radius:999px; font-size:11px; text-transform:uppercase; letter-spacing:.05em; }
  .status.ok { background:rgba(34,197,94,.12); color:var(--ok); }
  .status.bad { background:rgba(239,68,68,.12); color:var(--bad); }
  .status.warn { background:rgba(245,158,11,.15); color:var(--warn); }
  .days-soon { color:var(--warn); font-weight:600; }
  tr.warn td { background:rgba(245,158,11,.06); }
  tr.expired td { background:rgba(239,68,68,.06); opacity:.7; }
  #toast { position:fixed; bottom:20px; right:20px; background:var(--card); border:1px solid var(--acc); padding:10px 16px; border-radius:6px; opacity:0; transition:opacity .2s; pointer-events:none; }
  #toast.show { opacity:1; }
  #result { margin-top:12px; padding:12px; background:#0a0a0c; border:1px solid var(--ok); border-radius:6px; display:none; }
  #result code { display:block; padding:8px; margin-top:6px; word-break:break-all; }
</style>
</head>
<body>
  <h1>FlexBot — License Admin</h1>

  <div class="card">
    <h2>Create new license</h2>
    <form id="createForm" onsubmit="createLicense(event)">
      <input name="email" type="email" placeholder="user@example.com (optional)">
      <input name="days" type="number" placeholder="days (blank = forever)" min="1">
      <input name="notes" type="text" placeholder="notes (e.g. tx hash)">
      <button type="submit">Generate</button>
    </form>
    <div id="result"></div>
  </div>

  <div class="card">
    <h2>Licenses (${licenses.length})</h2>
    <table>
      <thead>
        <tr><th>Contact</th><th>Status</th><th>Renewal</th><th>Expires</th><th>Magic</th><th>Created</th><th>Last seen</th><th>Actions</th></tr>
      </thead>
      <tbody>
        ${rowsHtml || '<tr><td colspan="7" style="color:var(--muted);text-align:center;padding:24px">No licenses yet — create one above.</td></tr>'}
      </tbody>
    </table>
  </div>

  <div id="toast"></div>

<script>
const KEY = ${JSON.stringify(key)};
function showToast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.add('show');
  setTimeout(() => t.classList.remove('show'), 1800);
}
function copyText(s) {
  navigator.clipboard.writeText(s).then(() => showToast('Copied'));
}
async function createLicense(ev) {
  ev.preventDefault();
  const f = ev.target;
  const email = f.email.value.trim() || null;
  const days = Number(f.days.value);
  const notes = f.notes.value.trim() || null;
  const expires_at_ms = Number.isFinite(days) && days > 0 ? Date.now() + days * 86400000 : null;
  const r = await fetch('/admin/license/create?key=' + encodeURIComponent(KEY), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, expires_at_ms, notes }),
  });
  const j = await r.json();
  if (!j.ok) { alert('Failed: ' + (j.error || 'unknown')); return; }
  const el = document.getElementById('result');
  el.style.display = 'block';
  el.innerHTML = '<strong>License created.</strong> Send this link to the user:<code>' + j.download_url + '</code>API key: <code>' + j.api_key + '</code>Magic: <code>' + j.magic + '</code>';
  setTimeout(() => location.reload(), 2000);
}
async function revoke(id) {
  if (!confirm('Revoke this license? The EA will stop working immediately.')) return;
  const r = await fetch('/admin/license/' + encodeURIComponent(id) + '/revoke?key=' + encodeURIComponent(KEY), { method: 'POST' });
  const j = await r.json();
  if (!j.ok) { alert('Failed: ' + (j.error || 'unknown')); return; }
  location.reload();
}
</script>
</body>
</html>`;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  return res.send(html);
});

// GET /mc  (?key=DASHBOARD_KEY) — HTML dashboard
app.get("/mc", async (req, res) => {
  if (!mcAuthDashboard(req, res)) return;
  const key = String(req.query.key || "");
  const html = `<!DOCTYPE html>
<html lang="nl">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>⚡ Mission Control — OpenClaw</title>
<style>
  :root{
    --bg:#07090f;--surface:#0d1117;--surface2:#111827;--border:#1e2535;
    --cyan:#22d3ee;--green:#4ade80;--orange:#fb923c;--red:#f87171;--blue:#60a5fa;--purple:#a78bfa;--yellow:#fbbf24;
    --text:#e2e8f0;--muted:#64748b;--muted2:#94a3b8;
  }
  *{box-sizing:border-box;margin:0;padding:0}
  body{background:var(--bg);color:var(--text);font-family:'Segoe UI',system-ui,sans-serif;min-height:100vh;position:relative}
  body::after{content:'';position:fixed;inset:0;background:repeating-linear-gradient(0deg,transparent,transparent 2px,rgba(0,0,0,.03) 2px,rgba(0,0,0,.03) 4px);pointer-events:none;z-index:9999}

  /* ── Navbar ── */
  .navbar{background:#080b12;border-bottom:1px solid var(--border);display:flex;align-items:center;gap:0;padding:0 24px;position:sticky;top:0;z-index:200}
  .nav-tab{padding:10px 18px;font-size:.75rem;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--muted);text-decoration:none;border-bottom:2px solid transparent;transition:all .2s}
  .nav-tab:hover{color:var(--text);background:rgba(255,255,255,.03)}
  .nav-tab.active{color:var(--cyan);border-bottom-color:var(--cyan)}
  .nav-tab .nav-icon{margin-right:6px;font-size:.8rem}

  /* ── Header ── */
  header{background:var(--surface);border-bottom:1px solid var(--border);padding:12px 24px;display:flex;align-items:center;justify-content:space-between;position:sticky;top:36px;z-index:100;backdrop-filter:blur(8px)}
  .hdr-left{display:flex;align-items:center;gap:12px}
  .hdr-logo{font-size:1.3rem;font-weight:800;letter-spacing:.04em;color:#fff;text-transform:uppercase}
  .hdr-logo span{color:var(--cyan)}
  .hdr-live{background:#450a0a;color:var(--red);border:1px solid #7f1d1d;font-size:.65rem;font-weight:800;padding:2px 7px;border-radius:4px;letter-spacing:.1em;animation:livePulse 1.5s ease-in-out infinite}
  @keyframes livePulse{0%,100%{opacity:1}50%{opacity:.6}}
  .hdr-chip{display:flex;align-items:center;gap:5px;background:var(--surface2);border:1px solid var(--border);border-radius:99px;padding:3px 9px;font-size:.65rem;font-weight:700;letter-spacing:.04em;transition:all .3s}
  #mkt-chip.open{border-color:#166534;color:var(--green)}
  #mkt-chip.closed{border-color:#7f1d1d;color:var(--red)}
  #gw-chip.online{border-color:#166534;color:var(--green)}
  #gw-chip.idle{border-color:#92400e;color:var(--orange)}
  #gw-chip.offline{border-color:#7f1d1d;color:var(--red);animation:livePulse 1.5s ease-in-out infinite}
  #gw-chip.unknown{border-color:#334155;color:var(--muted)}
  .chip-dot{width:7px;height:7px;border-radius:50%;flex-shrink:0}
  #mkt-chip.open .chip-dot{background:var(--green);animation:dotPulse 1.5s ease-in-out infinite}
  #mkt-chip.closed .chip-dot{background:var(--red)}
  #gw-chip.online .chip-dot{background:var(--green);animation:dotPulse 1.5s ease-in-out infinite}
  #gw-chip.idle .chip-dot{background:var(--orange)}
  #gw-chip.offline .chip-dot{background:var(--red)}
  #gw-chip.unknown .chip-dot{background:var(--muted)}
  .hdr-right{text-align:right}
  #live-clock{font-size:1.1rem;font-weight:700;color:var(--cyan);font-variant-numeric:tabular-nums;letter-spacing:.05em}
  #refresh-time{font-size:.65rem;color:var(--muted);margin-top:1px}

  /* ── Layout ── */
  .page{padding:18px 22px;display:flex;flex-direction:column;gap:14px}
  .row-2{display:grid;grid-template-columns:1fr 1fr;gap:14px}
  @media(max-width:800px){.row-2{grid-template-columns:1fr}}

  /* ── Cards ── */
  .card{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:18px;position:relative;overflow:hidden}
  .card::before{content:'';position:absolute;top:0;left:0;right:0;height:2px;background:linear-gradient(90deg,transparent,var(--cyan),transparent);opacity:.4}
  .card-title{font-size:.7rem;font-weight:700;text-transform:uppercase;letter-spacing:.1em;color:var(--muted);margin-bottom:14px;display:flex;align-items:center;gap:6px}
  .card-title-icon{font-size:.85rem}

  /* ── Badges ── */
  .badge{display:inline-flex;align-items:center;gap:4px;padding:2px 9px;border-radius:99px;font-size:.68rem;font-weight:700;letter-spacing:.03em}
  .badge-green{background:#052e16;color:var(--green);border:1px solid #166534}
  .badge-orange{background:#1c0a00;color:var(--orange);border:1px solid #7c2d12}
  .badge-red{background:#1c0505;color:var(--red);border:1px solid #7f1d1d}
  .badge-blue{background:#0c1a2e;color:var(--blue);border:1px solid #1d4ed8}
  .badge-gray{background:#0f172a;color:var(--muted2);border:1px solid #334155}
  .badge-cyan{background:#042028;color:var(--cyan);border:1px solid #0e7490}

  /* ── Error ── */
  #error-banner{display:none;background:#1c0505;color:#fca5a5;padding:10px 18px;border-radius:8px;border:1px solid #7f1d1d;font-size:.8rem}

  /* ── Market card ── */
  .mkt-body{display:flex;align-items:center;gap:20px}
  .mkt-ring{position:relative;width:70px;height:70px;flex-shrink:0}
  .mkt-ring svg{width:70px;height:70px;transform:rotate(-90deg)}
  .mkt-ring-center{position:absolute;inset:0;display:flex;align-items:center;justify-content:center}
  .mkt-dot{width:12px;height:12px;border-radius:50%}
  .mkt-dot.open{background:var(--green);box-shadow:0 0 10px var(--green);animation:dotPulse 1.5s ease-in-out infinite}
  .mkt-dot.closed{background:var(--red)}
  @keyframes dotPulse{0%,100%{box-shadow:0 0 6px var(--green)}50%{box-shadow:0 0 18px var(--green)}}
  @keyframes pulse-dot{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.5;transform:scale(.8)}}
  .mkt-info{}
  .mkt-status{font-size:1.5rem;font-weight:800;letter-spacing:.04em}
  .mkt-status.open{color:var(--green)}
  .mkt-status.closed{color:var(--red)}
  .mkt-reason{font-size:.78rem;color:var(--muted2);margin-top:3px}

  /* ── EA cards ── */
  .ea-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:10px}
  .ea-card{background:var(--surface2);border:1px solid var(--border);border-left:3px solid var(--border);border-radius:8px;padding:13px}
  .ea-card.has-pos{border-left-color:var(--orange)}
  .ea-card.fresh{border-left-color:var(--green)}
  .ea-name{font-weight:700;font-size:.9rem;color:#fff;margin-bottom:8px}
  .ea-equity{font-size:1.4rem;font-weight:800;color:var(--cyan);margin-bottom:8px;letter-spacing:.02em}
  .ea-row{display:flex;justify-content:space-between;align-items:center;font-size:.75rem;color:var(--muted2);margin-top:5px}
  .ea-row span:last-child{color:var(--text)}

  /* ── Bot office (pixel art) ── */
  .office-room{background:linear-gradient(180deg,#1a1a2e 0%,#16213e 40%,#0f3460 100%);border-radius:14px;overflow:hidden;border:1px solid #1a2440;position:relative}
  /* Stars / particles on ceiling */
  .office-room::before{content:'';position:absolute;inset:0;background:
    radial-gradient(1px 1px at 10% 8%,rgba(255,255,255,.4),transparent),
    radial-gradient(1px 1px at 25% 15%,rgba(255,255,255,.3),transparent),
    radial-gradient(1px 1px at 42% 5%,rgba(255,255,255,.5),transparent),
    radial-gradient(1px 1px at 58% 12%,rgba(255,255,255,.3),transparent),
    radial-gradient(1px 1px at 73% 7%,rgba(255,255,255,.4),transparent),
    radial-gradient(1px 1px at 88% 18%,rgba(255,255,255,.2),transparent),
    radial-gradient(1px 1px at 15% 22%,rgba(255,255,255,.15),transparent),
    radial-gradient(1px 1px at 65% 20%,rgba(255,255,255,.2),transparent);
    pointer-events:none;z-index:0;animation:twinkle 4s ease-in-out infinite alternate}
  @keyframes twinkle{0%{opacity:.6}100%{opacity:1}}
  /* Neon ceiling strip */
  .office-ceiling{height:4px;background:linear-gradient(90deg,transparent 5%,rgba(34,211,238,.5) 20%,rgba(34,211,238,.8) 50%,rgba(34,211,238,.5) 80%,transparent 95%);box-shadow:0 2px 20px rgba(34,211,238,.3),0 4px 40px rgba(34,211,238,.1);position:relative;z-index:2}
  /* Floor with reflection */
  .office-floor{height:12px;background:linear-gradient(180deg,#0a0a18 0%,#050510 100%);border-top:1px solid rgba(34,211,238,.08);position:relative;z-index:2}
  .office-floor::before{content:'';position:absolute;top:0;left:5%;right:5%;height:1px;background:linear-gradient(90deg,transparent,rgba(34,211,238,.15),rgba(74,222,128,.1),rgba(251,191,36,.08),transparent)}
  .office-floor::after{content:'';position:absolute;top:2px;left:0;right:0;bottom:0;background:repeating-linear-gradient(90deg,rgba(255,255,255,.01) 0px,rgba(255,255,255,.01) 1px,transparent 1px,transparent 20px);pointer-events:none}
  /* Wall — darker, with window and poster deco */
  .px-wall{display:flex;align-items:flex-end;justify-content:center;gap:8px;padding:14px 20px 0;background:linear-gradient(180deg,#0d1117 0%,#161b22 60%,#1c2333 100%);border-bottom:2px solid #1a2440;position:relative;z-index:1;min-height:86px}
  /* Subtle brick texture */
  .px-wall::before{content:'';position:absolute;inset:0;background:
    repeating-linear-gradient(90deg,rgba(255,255,255,.012) 0px,rgba(255,255,255,.012) 1px,transparent 1px,transparent 52px),
    repeating-linear-gradient(0deg,rgba(255,255,255,.008) 0px,rgba(255,255,255,.008) 1px,transparent 1px,transparent 26px);pointer-events:none}
  /* Neon accent on wall bottom */
  .px-wall::after{content:'';position:absolute;bottom:0;left:10%;right:10%;height:2px;background:linear-gradient(90deg,transparent,rgba(34,211,238,.2),transparent);pointer-events:none}
  .px-wall-item{image-rendering:pixelated;image-rendering:-moz-crisp-edges;image-rendering:crisp-edges;flex-shrink:0;transition:all .4s;filter:brightness(.85) drop-shadow(0 2px 4px rgba(0,0,0,.5))}
  .px-wall-item:hover{filter:brightness(1.15) drop-shadow(0 2px 8px rgba(34,211,238,.3));transform:scale(1.08)}
  /* Office floor area with workstations */
  .px-office-wrap{display:flex;align-items:flex-end;background:linear-gradient(180deg,rgba(13,17,23,.6),rgba(10,10,24,.8));position:relative;z-index:2;padding:0 10px}
  .px-side-deco{flex-shrink:0;image-rendering:pixelated;image-rendering:-moz-crisp-edges;image-rendering:crisp-edges;align-self:flex-end;margin-bottom:6px;opacity:.8;transition:all .5s;filter:drop-shadow(0 2px 6px rgba(0,0,0,.6))}
  .office-room:hover .px-side-deco{opacity:1;filter:drop-shadow(0 2px 8px rgba(34,211,238,.15))}
  .px-office{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;padding:18px 10px 10px;flex:1;min-width:0}
  @media(max-width:700px){.px-office{grid-template-columns:repeat(2,1fr);gap:12px}}
  /* Workstation */
  .px-station{display:flex;flex-direction:column;align-items:center;position:relative;padding:10px 6px 12px;border-radius:12px;transition:all .4s ease;border:1px solid transparent}
  .px-station:hover{transform:translateY(-3px)}
  /* Glow per status */
  .px-station.st-online{background:radial-gradient(ellipse at 50% 60%,rgba(74,222,128,.07),transparent 70%);border-color:rgba(74,222,128,.1);box-shadow:0 6px 30px rgba(74,222,128,.08)}
  .px-station.st-idle{background:radial-gradient(ellipse at 50% 60%,rgba(251,191,36,.05),transparent 70%);border-color:rgba(251,191,36,.08);box-shadow:0 4px 20px rgba(251,191,36,.05)}
  .px-station.st-offline{opacity:.4;filter:grayscale(.5) brightness(.7)}
  .px-station.st-offline:hover{opacity:.65;filter:grayscale(.2) brightness(.85)}
  /* Pixel scene */
  .px-scene{position:relative;width:140px;height:130px;margin:0 auto}
  .px-sprite{image-rendering:pixelated;image-rendering:-moz-crisp-edges;image-rendering:crisp-edges;position:absolute}
  .px-desk{width:128px;height:128px;bottom:0;left:6px;filter:drop-shadow(0 4px 8px rgba(0,0,0,.6))}
  .px-pc{width:96px;height:96px;bottom:38px;left:22px;z-index:3;filter:drop-shadow(0 2px 4px rgba(0,0,0,.4))}
  /* Monitor screen glow */
  .st-online .px-pc{filter:drop-shadow(0 0 8px rgba(74,222,128,.4)) drop-shadow(0 0 20px rgba(74,222,128,.15));animation:screenGlow 3s ease-in-out infinite alternate}
  .st-idle .px-pc{filter:drop-shadow(0 0 6px rgba(251,191,36,.3)) drop-shadow(0 0 15px rgba(251,191,36,.1));animation:screenGlowIdle 4s ease-in-out infinite alternate}
  @keyframes screenGlow{0%{filter:drop-shadow(0 0 6px rgba(74,222,128,.3)) drop-shadow(0 0 15px rgba(74,222,128,.1))}100%{filter:drop-shadow(0 0 12px rgba(74,222,128,.5)) drop-shadow(0 0 25px rgba(74,222,128,.2))}}
  @keyframes screenGlowIdle{0%{filter:drop-shadow(0 0 4px rgba(251,191,36,.2)) drop-shadow(0 0 10px rgba(251,191,36,.05))}100%{filter:drop-shadow(0 0 8px rgba(251,191,36,.35)) drop-shadow(0 0 18px rgba(251,191,36,.12))}}
  .px-chair{width:64px;height:64px;bottom:2px;left:38px;z-index:1;transform:scaleX(-1)}
  .px-char{width:64px;height:64px;bottom:12px;left:38px;z-index:2;background-size:448px 384px;transition:opacity .3s;transform:scaleX(-1)}
  .px-plant-sm{width:48px;height:96px;position:absolute;right:-6px;bottom:0;z-index:4;image-rendering:pixelated;image-rendering:crisp-edges;animation:plantSway 5s ease-in-out infinite alternate;filter:drop-shadow(0 2px 4px rgba(0,0,0,.5))}
  @keyframes plantSway{0%{transform:rotate(-1deg)}50%{transform:rotate(1.5deg)}100%{transform:rotate(-0.5deg)}}
  /* Character animations */
  .px-char.walk{background-position:0 0;animation:pxWalk .6s steps(4) infinite}
  .px-char.idle-char{background-position:0 0;animation:charBreathe 3s ease-in-out infinite}
  .px-char.seated-back{background-position:0 -192px;animation:charBreathe 3s ease-in-out infinite}
  @keyframes pxWalk{from{background-position:0 0}to{background-position:-256px 0}}
  @keyframes charBreathe{0%,100%{transform:translateY(0)}50%{transform:translateY(-1.5px)}}
  /* Nameplate */
  .ws-nameplate{margin-top:10px;text-align:center;padding:5px 14px;border-radius:8px;backdrop-filter:blur(6px);transition:all .3s}
  .st-online .ws-nameplate{background:rgba(74,222,128,.08);border:1px solid rgba(74,222,128,.18);box-shadow:0 0 12px rgba(74,222,128,.05)}
  .st-idle .ws-nameplate{background:rgba(251,191,36,.06);border:1px solid rgba(251,191,36,.14);box-shadow:0 0 10px rgba(251,191,36,.04)}
  .st-offline .ws-nameplate{background:rgba(255,255,255,.02);border:1px solid rgba(255,255,255,.04)}
  .ws-name{font-size:.68rem;color:#e8eaed;font-family:'Segoe UI',system-ui,sans-serif;font-weight:700;letter-spacing:.08em;text-transform:uppercase;text-shadow:0 1px 3px rgba(0,0,0,.5)}
  .ws-stat{font-size:.5rem;font-weight:800;letter-spacing:.12em;margin-top:2px}
  .ws-stat.online{color:var(--green);text-shadow:0 0 8px rgba(74,222,128,.4)}
  .ws-stat.idle{color:var(--orange);text-shadow:0 0 6px rgba(251,191,36,.3)}
  .ws-stat.offline{color:#2d3748}
  /* Status LED */
  .ws-led{display:inline-block;width:6px;height:6px;border-radius:50%;margin-right:4px;vertical-align:middle}
  .ws-led.online{background:var(--green);box-shadow:0 0 4px var(--green),0 0 10px var(--green);animation:ledPulse 2s ease-in-out infinite}
  .ws-led.idle{background:var(--orange);box-shadow:0 0 4px var(--orange),0 0 8px var(--orange);animation:ledPulse 3s ease-in-out infinite}
  .ws-led.offline{background:#2d3748}
  @keyframes ledPulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.5;transform:scale(.8)}}
  /* Control buttons */
  .ws-btns{display:flex;gap:4px;margin-top:8px;justify-content:center;opacity:0;transition:opacity .3s}
  .px-station:hover .ws-btns{opacity:1}
  .btn{border:none;border-radius:6px;padding:5px 11px;font-size:.68rem;cursor:pointer;font-weight:700;transition:all .2s;letter-spacing:.03em}
  .btn-start{background:#052e16;color:var(--green);border:1px solid #166534}
  .btn-stop{background:#1c0505;color:var(--red);border:1px solid #7f1d1d}
  .btn-restart{background:#0c1a2e;color:var(--blue);border:1px solid #1d4ed8}
  .btn:hover{filter:brightness(1.4);transform:translateY(-1px);box-shadow:0 2px 8px rgba(0,0,0,.3)}

  /* ── Trade Gates ── */
  .gates-row{display:flex;flex-direction:column;gap:3px}
  .gate-chip{display:flex;align-items:center;gap:6px;padding:5px 10px;border-radius:6px;font-size:.65rem;font-weight:700;letter-spacing:.02em;transition:all .3s}
  .gate-chip .gate-dot{width:6px;height:6px;border-radius:50%;flex-shrink:0}
  .gate-pass{background:rgba(74,222,128,.05);color:var(--green)}
  .gate-pass .gate-dot{background:var(--green);box-shadow:0 0 4px var(--green)}
  .gate-fail{background:rgba(248,113,113,.05);color:var(--red)}
  .gate-fail .gate-dot{background:var(--red);box-shadow:0 0 4px var(--red)}
  .gate-detail{font-size:.55rem;color:var(--muted2);font-weight:400;margin-left:auto;text-align:right}
  .verdict-bar{margin-top:8px;padding:6px 10px;border-radius:6px;font-size:.68rem;font-weight:800;letter-spacing:.04em;display:flex;align-items:center;gap:6px}
  .verdict-ready{background:#052e16;color:var(--green);border:1px solid #166534}
  .verdict-blocked{background:#1c0505;color:var(--red);border:1px solid #7f1d1d}

  /* ── Performance card ── */
  .perf-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}
  @media(max-width:600px){.perf-grid{grid-template-columns:1fr}}
  .perf-block{background:var(--surface2);border:1px solid var(--border);border-radius:10px;padding:16px;text-align:center;position:relative;overflow:hidden}
  .perf-block::before{content:'';position:absolute;top:0;left:0;right:0;height:2px;border-radius:2px 2px 0 0}
  .perf-block.pos::before{background:var(--green)}
  .perf-block.neg::before{background:var(--red)}
  .perf-block.neutral::before{background:var(--muted)}
  .perf-label{font-size:.65rem;font-weight:700;text-transform:uppercase;letter-spacing:.1em;color:var(--muted);margin-bottom:8px}
  .perf-pct{font-size:1.6rem;font-weight:800;letter-spacing:.02em;font-variant-numeric:tabular-nums}
  .perf-pct.pos{color:var(--green)}
  .perf-pct.neg{color:var(--red)}
  .perf-pct.neutral{color:var(--muted2)}
  .perf-usd{font-size:.75rem;color:var(--muted2);margin-top:4px;font-variant-numeric:tabular-nums}
  .perf-trades{font-size:.6rem;color:var(--muted);margin-top:6px;letter-spacing:.04em}

  /* ── Signals table ── */
  .signals-wrap{overflow-x:auto}
  table{width:100%;border-collapse:collapse;font-size:.78rem}
  thead tr{border-bottom:1px solid var(--border)}
  th{text-align:left;padding:8px 12px;color:var(--muted);font-weight:600;font-size:.65rem;text-transform:uppercase;letter-spacing:.08em}
  td{padding:9px 12px;border-bottom:1px solid #0f1520;color:var(--muted2)}
  td:first-child{color:var(--text);font-variant-numeric:tabular-nums}
  tbody tr:hover{background:rgba(255,255,255,.02)}
  tbody tr:last-child td{border-bottom:none}
</style>
</head>
<body>
<nav class="navbar">
  <a href="/mc?key=${key}" class="nav-tab active"><span class="nav-icon">⚡</span>Mission Control</a>
  <a href="/fxcopy?key=${key}" class="nav-tab"><span class="nav-icon">📡</span>FxCopy</a>
</nav>
<header>
  <div class="hdr-left">
    <div class="hdr-logo">Mission <span>Control</span></div>
    <div class="hdr-live">LIVE</div>
    <div id="mkt-chip" class="hdr-chip"><div class="chip-dot"></div><span id="mkt-label">laden...</span></div>
    <div id="gw-chip" class="hdr-chip unknown"><div class="chip-dot"></div><span id="gw-label">Gateway...</span></div>
  </div>
  <div class="hdr-right">
    <div id="live-clock">--:--:--</div>
    <div id="refresh-time">nog niet geladen</div>
  </div>
</header>
<div class="page">
  <div id="error-banner"></div>
  <div class="row-2">
    <div class="card" id="card-ea">
      <div class="card-title"><span class="card-title-icon">&#128268;</span> EA Verbindingen</div>
      <div class="ea-grid" id="ea-body"><span style="color:var(--muted);font-size:.8rem">laden...</span></div>
    </div>
    <div class="card">
      <div class="card-title"><span class="card-title-icon">&#127970;</span> Agent Office</div>
      <div class="office-room">
        <div class="office-ceiling"></div>
        <div id="bots-body"><div style="color:var(--muted);font-size:.8rem;padding:20px 12px">laden...</div></div>
        <div class="office-floor"></div>
      </div>
    </div>
  </div>
  <div class="row-2">
    <div class="card">
      <div class="card-title"><span class="card-title-icon">&#128679;</span> Trade Gates</div>
      <div class="gates-row" id="gates-body"><span style="color:var(--muted);font-size:.8rem">laden...</span></div>
      <div id="gates-verdict"></div>
    </div>
    <div class="card" id="card-prep">
      <div class="card-title"><span class="card-title-icon">&#128301;</span> Signaal Voorbereiding</div>
      <div id="prep-body"><span style="color:var(--muted);font-size:.8rem">laden...</span></div>
    </div>
  </div>
  <div class="card">
    <div class="card-title"><span class="card-title-icon">&#128176;</span> Performance</div>
    <div class="perf-grid" id="perf-body">
      <div class="perf-block neutral"><div class="perf-label">laden...</div></div>
    </div>
  </div>
  <div class="card">
    <div class="card-title"><span class="card-title-icon">&#128200;</span> Trade History <span id="trade-count" style="font-size:.7rem;color:var(--muted);font-weight:400;margin-left:8px"></span></div>
    <div class="signals-wrap" style="max-height:420px;overflow-y:auto"><table><thead><tr><th>Datum</th><th>Tijd</th><th>Richting</th><th>SL</th><th>TP</th><th>Status</th><th>P/L</th></tr></thead><tbody id="signals-tbody"><tr><td colspan="7">laden...</td></tr></tbody></table></div>
    <div style="text-align:center;padding:8px 0"><button id="load-more-btn" onclick="loadMoreTrades()" style="display:none;background:rgba(0,212,232,0.12);color:var(--cyan);border:1px solid rgba(0,212,232,0.3);padding:6px 20px;border-radius:8px;cursor:pointer;font-size:.8rem;font-weight:600">Meer trades laden</button></div>
  </div>
</div>
<script>
const KEY = ${JSON.stringify(key)};
const BASE = window.location.origin;

function tick(){
  document.getElementById('live-clock').textContent=new Date().toLocaleTimeString('nl-NL',{hour:'2-digit',minute:'2-digit',second:'2-digit'});
}
tick();setInterval(tick,1000);

function fmtTime(ms){
  if(!ms)return'—';
  return new Date(ms).toLocaleTimeString('nl-NL',{hour:'2-digit',minute:'2-digit',second:'2-digit'});
}
function fmtDate(ms){
  if(!ms)return'—';
  const d=new Date(ms);
  return d.toLocaleDateString('nl-NL',{day:'2-digit',month:'2-digit'})+' '+fmtTime(ms);
}
function ageFmt(ms){
  const mins=Math.round((Date.now()-ms)/60000);
  if(mins<1)return'nu net';
  if(mins<60)return mins+'m';
  return Math.round(mins/60)+'u';
}

async function sendCommand(botId, cmd){
  try{
    const r=await fetch(BASE+'/api/mc/bot/command?key='+encodeURIComponent(KEY),{
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({bot_id:botId,command:cmd})
    });
    const d=await r.json();
    if(d.ok) alert('Commando '+cmd+' verstuurd naar '+botId);
    else alert('Error: '+(d.error||JSON.stringify(d)));
  }catch(e){alert('Error: '+e.message);}
}

// Pixel art sprites (base64)
const PX_SPRITES={
  chars:[
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAHAAAABgCAYAAADFNvbQAAAACXBIWXMAAAsTAAALEwEAmpwYAAAGbmlUWHRYTUw6Y29tLmFkb2JlLnhtcAAAAAAAPD94cGFja2V0IGJlZ2luPSLvu78iIGlkPSJXNU0wTXBDZWhpSHpyZVN6TlRjemtjOWQiPz4gPHg6eG1wbWV0YSB4bWxuczp4PSJhZG9iZTpuczptZXRhLyIgeDp4bXB0az0iQWRvYmUgWE1QIENvcmUgNS42LWMxNDUgNzkuMTYzNDk5LCAyMDE4LzA4LzEzLTE2OjQwOjIyICAgICAgICAiPiA8cmRmOlJERiB4bWxuczpyZGY9Imh0dHA6Ly93d3cudzMub3JnLzE5OTkvMDIvMjItcmRmLXN5bnRheC1ucyMiPiA8cmRmOkRlc2NyaXB0aW9uIHJkZjphYm91dD0iIiB4bWxuczp4bXA9Imh0dHA6Ly9ucy5hZG9iZS5jb20veGFwLzEuMC8iIHhtbG5zOmRjPSJodHRwOi8vcHVybC5vcmcvZGMvZWxlbWVudHMvMS4xLyIgeG1sbnM6cGhvdG9zaG9wPSJodHRwOi8vbnMuYWRvYmUuY29tL3Bob3Rvc2hvcC8xLjAvIiB4bWxuczp4bXBNTT0iaHR0cDovL25zLmFkb2JlLmNvbS94YXAvMS4wL21tLyIgeG1sbnM6c3RFdnQ9Imh0dHA6Ly9ucy5hZG9iZS5jb20veGFwLzEuMC9zVHlwZS9SZXNvdXJjZUV2ZW50IyIgeG1wOkNyZWF0b3JUb29sPSJBZG9iZSBQaG90b3Nob3AgQ0MgMjAxOSAoV2luZG93cykiIHhtcDpDcmVhdGVEYXRlPSIyMDI2LTAyLTE2VDExOjM0OjQxWiIgeG1wOk1vZGlmeURhdGU9IjIwMjYtMDItMTZUMTM6MTg6MzVaIiB4bXA6TWV0YWRhdGFEYXRlPSIyMDI2LTAyLTE2VDEzOjE4OjM1WiIgZGM6Zm9ybWF0PSJpbWFnZS9wbmciIHBob3Rvc2hvcDpDb2xvck1vZGU9IjMiIHBob3Rvc2hvcDpJQ0NQcm9maWxlPSJzUkdCIElFQzYxOTY2LTIuMSIgeG1wTU06SW5zdGFuY2VJRD0ieG1wLmlpZDowZjE1NzQ1Ny1jZWZlLWJkNDMtOGRjNC0wODM5NmM0MjI5MTQiIHhtcE1NOkRvY3VtZW50SUQ9InhtcC5kaWQ6MGYxNTc0NTctY2VmZS1iZDQzLThkYzQtMDgzOTZjNDIyOTE0IiB4bXBNTTpPcmlnaW5hbERvY3VtZW50SUQ9InhtcC5kaWQ6MGYxNTc0NTctY2VmZS1iZDQzLThkYzQtMDgzOTZjNDIyOTE0Ij4gPHBob3Rvc2hvcDpEb2N1bWVudEFuY2VzdG9ycz4gPHJkZjpCYWc+IDxyZGY6bGk+YWRvYmU6ZG9jaWQ6cGhvdG9zaG9wOjI5YWFmNzNjLTViOGMtOWE0MC1hYjk2LWNhZWQ3YjU4MmZmYTwvcmRmOmxpPiA8cmRmOmxpPmFkb2JlOmRvY2lkOnBob3Rvc2hvcDo1ZTRlNTM3Ni0yMjg0LWM3NDEtOTNmMC05ODQ0ZDZiY2U2OGI8L3JkZjpsaT4gPHJkZjpsaT54bXAuZGlkOjIwYjUxYTRhLWIwYjktNDc0Mi1iZTQ2LTQyN2Y4NGFkYmQ0MjwvcmRmOmxpPiA8cmRmOmxpPnhtcC5kaWQ6ZDUyN2YxZjUtOWE1MC0wMTQ3LTkxNzAtN2VjOGY3N2I5YzJmPC9yZGY6bGk+IDwvcmRmOkJhZz4gPC9waG90b3Nob3A6RG9jdW1lbnRBbmNlc3RvcnM+IDx4bXBNTTpIaXN0b3J5PiA8cmRmOlNlcT4gPHJkZjpsaSBzdEV2dDphY3Rpb249ImNyZWF0ZWQiIHN0RXZ0Omluc3RhbmNlSUQ9InhtcC5paWQ6MGYxNTc0NTctY2VmZS1iZDQzLThkYzQtMDgzOTZjNDIyOTE0IiBzdEV2dDp3aGVuPSIyMDI2LTAyLTE2VDExOjM0OjQxWiIgc3RFdnQ6c29mdHdhcmVBZ2VudD0iQWRvYmUgUGhvdG9zaG9wIENDIDIwMTkgKFdpbmRvd3MpIi8+IDwvcmRmOlNlcT4gPC94bXBNTTpIaXN0b3J5PiA8L3JkZjpEZXNjcmlwdGlvbj4gPC9yZGY6UkRGPiA8L3g6eG1wbWV0YT4gPD94cGFja2V0IGVuZD0iciI/Pu5QeR4AAAisSURBVHja7V3LbuVEELVgBhSkkLloeCRDeGl4CAGLERkxSIxGbFDYRELKIvtZIQHb+YAREiuWsIsEK9gg+AFW/ANbYDXfwOKSMi6r3K6ufpXdbqctlXJj3+Nq16ku+97USTfb7bapVq7VIKyBQLrd2j/c2qwxNrVBZPa/GgIhSL9+fdzbt/fvtIGDn1988sYomFoEpPqvBHbBgyChYdDef/mVPpj0OLxfi4BU/5eeQAgSBAUDBfbVp2+3Bq9pENFgnxYBqf6LJyGhglkDiCRQIig5NICpBKT61yrhufExFcwaQNPwRFMQkOpf6x6eEx9bwSYjcE68xj08Jz6lgq2CwClKeG68bwUbnIBmiVkKcBBgeEJtAjT9p5bw3Hjf+I0CiJmDtRrBcxCQ6n9NFSSIQDxIA/fox4etma/B4H2aBGj5v7QE0sdfCBQ8IIFh4Ojvf3zz5egpKpWAVP9rITCmgg0eg4/vfrD99/fvtv8fGQYQNjgG7+E+x6QQkOpfs4TnxodWsFEAIWCwnZycbLd//tZa+/pig2M2AlMTIMW/5j08Bz6lgo2+SYAA/f39gzbYCITXsI8GT5OAVP+pJTw3nlYwrFZcBQMzK9gggE+++N52c/+nNlBgDz/7sDX8HY7Be7QJ0PCfWsK18KEEkOtvj2MFg6THfTgB4Bg51/APuhi8zfGD1mC78sTV1mDD/RhE7ktZXwIkbIx/zRKegI8iILWCDQOIQbIEELfz8/OtJgFg3TkHvlj8hUkEpt7Dc+JpIthmMPvXCBrAvXufswHEweEgWAIdCWAjAIw5/wgPY+MSiJZgVwmH93Q2wON+H3x3vax/FwHcLQDP51vBBr7NAMIbMFAcgVDDTQLp7LElACWAIwHOCec2EYhYGJuYgJ1FcAWgC74I/90/EgiG0BSQWAQQ/1LFii2go0CaCOQDkyaPDU8JcBGAr1QG96VQFIABP/N8UsBtCUg4u48d1M0WwWKxY8CSAmgGwaQewChs8eHQI4EeiGSfJ4FcBJr+zfGHJgBNIAjyX/88Go0f9sExVwUIxZs1vCH3CNauPPMS+zGAlimXAXgjN+8hcG6Xfxij6T8kgWz+ufH7JiBNIAwynTU//PxLv89VAULxLIF4H6MG++CaH9vZkz7HRRGAW3duq38J70sA3rtMPFcBfBOAJhCdJeaGBEgVIBTPzgAMID5VHR0dbc/OztjH2JAEcBGIu8EX+MSnNoq3VQBKgCuBXATG4JFYOoNg5uAswn2uChCKZ2cABO/g4KAN4FO71/rPJoeHh2JTDpcAvgTg1vkY+IaxIKE+FSA2gTTwrnuYNt45Axphs5VAmgAhBNjcxFYALoFCCIzBu54itfHiDNhsNk0IgZYE8CaA27oxeFcAVwJJFaBEvHpjKk2A3d3dBsxFgJZ/rABSAkkVoET86jqbYxKoZHwViFR9YLVF6QND+vunKIE5/K9GXoaG/R3YKkAbdGgQtQhYgv+c+GQCub5+CBbXbYV9/ZoE5Pa/BHxsAvRdVbRjCoNn9vjjMbMtLpWA3P5z41MSYBBAdEAdm33+tr7GFAKW4j8XPiUB2AGYPYzm4KYmIJf/3PiYBFANYMXPn4A1gIXjR+IMOn3pzZNTnmpeQG7/xRNonsDs66e1eA4C5vafG59MIAbIx9CJJgG5/efGxybA4HOIT/C4/7KQSkBu/0vAxybAqDUcGmZsjrGZxvZNRCwBS/CfE5+SAGwAuSDifpc2IJaAJfnPgY9NAFYedvTOm33A0GCfjz4whYDc/peCD0kAVp9ndmSZfflTEZDbf268tgxKeFleJgUvQB84CVbRfxcI2pjbywpix596/bF4qzxMMh91TehFzOb/wqC72dQmwD4v/57qornwVn0gZzZ9ngYBKf4R6+sf5XK0tT0UbyZA6PVr4a36QFtnMicN4/SBEgE2faCPf07ZRMUhLv/cOUxpnYSXxCn4HgmPFUALb5WXxQbQJwG4JHAF0SUvM9VJEl7SJvqM3yVPmxNv1edNFUBJH+gTQFtTlC8BXfs8d91e2ghfedpc+Mn0gaEXkKIP5ORhrgRYC381+kD0L0nEcKatCb8KfWDtCy1cH1gJLFwfWAksXB9YxS2F6wMrgdUqgdUqgdUqgZXAapeVwKqwzUxgKgEUFypw1PJfMl6FwBQCqMYtVOColQCl46MVuhoE0O7iUIGjhv/S8bEJoEYA1biZ+jaXOkfTf6n42ASYhIBQeZWm/9LxUQpdTQIqft4ErgEsHK86ANS4hQocK4FKBGoRwA1CEjhq+S8drzYDYwkwb7gUB4Z/F4SuNCpw1PJfOj4mAdQIkDRuuHwNbPv7+/0iUtoJsES8se5Rb1oJrEYA3Tg8LgoFrRVcZ7aG/1LwmAQaCaBKAHcOWDQK8WB0HUHtBCgFzxEYmwBqBNiW5AE5FGAQZ1tyRzMBSsADplsPIjoBAC92htkI8Pk2nerdcEHFkH/6Guq/NDxZocWWAD2eSwDEBxEgzSBJL+hDoEvwuAR88PVb/NOVWGwESv4pPogAaek4E0s1g/Aa1iDyDeK927dGgseUBNLA4wqcPtcv+efIS8GLBFBFKBIgLR1H8eaKnL4EcuSFBnBKvO/1S/5DyZPwjbQWH65oCSdAAnyzz1yRU4vA1ADG4kNm8Jzjdy7miCdwEcAplMwVOX21DVMEUIMAc/XpJYzf+vjfr/nq+SBCCdx5/aORxg2wp6enjS+BpkQt5EFoSrwvgXON31zJudl562NWYAjgd2/fbXyaerhVwK4++5pVHOMjEqXfQqDopuINAq/feLWR/lODzwBsOkGqC5QIvHbjJjsGkKhRmVooHs+xNrx5gl7bRwlrSfMcgE0nSHWBjhk8wNEMNGVqHB5/vyz4EYFU24ezhq5r5xpAiFDURiDFPf70863/vesvjGRqUgDQEH+RgKvED04giTs5oaVEoI9QlMPHCExrZ3a1Yu0/NyeuDtm11pIAAAAASUVORK5CYII=',
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAHAAAABgCAYAAADFNvbQAAAACXBIWXMAAAsTAAALEwEAmpwYAAALDWlUWHRYTUw6Y29tLmFkb2JlLnhtcAAAAAAAPD94cGFja2V0IGJlZ2luPSLvu78iIGlkPSJXNU0wTXBDZWhpSHpyZVN6TlRjemtjOWQiPz4gPHg6eG1wbWV0YSB4bWxuczp4PSJhZG9iZTpuczptZXRhLyIgeDp4bXB0az0iQWRvYmUgWE1QIENvcmUgNS42LWMxNDUgNzkuMTYzNDk5LCAyMDE4LzA4LzEzLTE2OjQwOjIyICAgICAgICAiPiA8cmRmOlJERiB4bWxuczpyZGY9Imh0dHA6Ly93d3cudzMub3JnLzE5OTkvMDIvMjItcmRmLXN5bnRheC1ucyMiPiA8cmRmOkRlc2NyaXB0aW9uIHJkZjphYm91dD0iIiB4bWxuczp4bXA9Imh0dHA6Ly9ucy5hZG9iZS5jb20veGFwLzEuMC8iIHhtbG5zOmRjPSJodHRwOi8vcHVybC5vcmcvZGMvZWxlbWVudHMvMS4xLyIgeG1sbnM6cGhvdG9zaG9wPSJodHRwOi8vbnMuYWRvYmUuY29tL3Bob3Rvc2hvcC8xLjAvIiB4bWxuczp4bXBNTT0iaHR0cDovL25zLmFkb2JlLmNvbS94YXAvMS4wL21tLyIgeG1sbnM6c3RFdnQ9Imh0dHA6Ly9ucy5hZG9iZS5jb20veGFwLzEuMC9zVHlwZS9SZXNvdXJjZUV2ZW50IyIgeG1sbnM6c3RSZWY9Imh0dHA6Ly9ucy5hZG9iZS5jb20veGFwLzEuMC9zVHlwZS9SZXNvdXJjZVJlZiMiIHhtcDpDcmVhdG9yVG9vbD0iQWRvYmUgUGhvdG9zaG9wIENDIDIwMTkgKFdpbmRvd3MpIiB4bXA6Q3JlYXRlRGF0ZT0iMjAyNi0wMi0xNlQxMTozNDo0MVoiIHhtcDpNb2RpZnlEYXRlPSIyMDI2LTAyLTE2VDIwOjA0OjA0WiIgeG1wOk1ldGFkYXRhRGF0ZT0iMjAyNi0wMi0xNlQyMDowNDowNFoiIGRjOmZvcm1hdD0iaW1hZ2UvcG5nIiBwaG90b3Nob3A6Q29sb3JNb2RlPSIzIiBwaG90b3Nob3A6SUNDUHJvZmlsZT0ic1JHQiBJRUM2MTk2Ni0yLjEiIHhtcE1NOkluc3RhbmNlSUQ9InhtcC5paWQ6MzYxODRhNjktNmYzOC1hYTQyLThkMTUtMDRmMDhlNDllYjZiIiB4bXBNTTpEb2N1bWVudElEPSJhZG9iZTpkb2NpZDpwaG90b3Nob3A6OGZkYTg1NzktZDZjOC0xZTQ3LWE2YjAtYzFmYzExNWIzZDUzIiB4bXBNTTpPcmlnaW5hbERvY3VtZW50SUQ9InhtcC5kaWQ6N2EzMGIwYWEtZmE1NS1hYzRlLWFkODItNjEwNTRiMzllMWUzIj4gPHBob3Rvc2hvcDpEb2N1bWVudEFuY2VzdG9ycz4gPHJkZjpCYWc+IDxyZGY6bGk+YWRvYmU6ZG9jaWQ6cGhvdG9zaG9wOjI5YWFmNzNjLTViOGMtOWE0MC1hYjk2LWNhZWQ3YjU4MmZmYTwvcmRmOmxpPiA8cmRmOmxpPmFkb2JlOmRvY2lkOnBob3Rvc2hvcDo1ZTRlNTM3Ni0yMjg0LWM3NDEtOTNmMC05ODQ0ZDZiY2U2OGI8L3JkZjpsaT4gPHJkZjpsaT54bXAuZGlkOjIwYjUxYTRhLWIwYjktNDc0Mi1iZTQ2LTQyN2Y4NGFkYmQ0MjwvcmRmOmxpPiA8cmRmOmxpPnhtcC5kaWQ6N2EzMGIwYWEtZmE1NS1hYzRlLWFkODItNjEwNTRiMzllMWUzPC9yZGY6bGk+IDxyZGY6bGk+eG1wLmRpZDpkNTI3ZjFmNS05YTUwLTAxNDctOTE3MC03ZWM4Zjc3YjljMmY8L3JkZjpsaT4gPC9yZGY6QmFnPiA8L3Bob3Rvc2hvcDpEb2N1bWVudEFuY2VzdG9ycz4gPHhtcE1NOkhpc3Rvcnk+IDxyZGY6U2VxPiA8cmRmOmxpIHN0RXZ0OmFjdGlvbj0iY3JlYXRlZCIgc3RFdnQ6aW5zdGFuY2VJRD0ieG1wLmlpZDo3YTMwYjBhYS1mYTU1LWFjNGUtYWQ4Mi02MTA1NGIzOWUxZTMiIHN0RXZ0OndoZW49IjIwMjYtMDItMTZUMTE6MzQ6NDFaIiBzdEV2dDpzb2Z0d2FyZUFnZW50PSJBZG9iZSBQaG90b3Nob3AgQ0MgMjAxOSAoV2luZG93cykiLz4gPHJkZjpsaSBzdEV2dDphY3Rpb249InNhdmVkIiBzdEV2dDppbnN0YW5jZUlEPSJ4bXAuaWlkOmVkOWJmNTQ3LTYwZGItNTg0Ny05MTVhLTVmYzU3NmJhMDgyMSIgc3RFdnQ6d2hlbj0iMjAyNi0wMi0xNlQxMzo1NzoyN1oiIHN0RXZ0OnNvZnR3YXJlQWdlbnQ9IkFkb2JlIFBob3Rvc2hvcCBDQyAyMDE5IChXaW5kb3dzKSIgc3RFdnQ6Y2hhbmdlZD0iLyIvPiA8cmRmOmxpIHN0RXZ0OmFjdGlvbj0ic2F2ZWQiIHN0RXZ0Omluc3RhbmNlSUQ9InhtcC5paWQ6YWNiOWJjNWEtMmQ2Ni01ZDRhLTlhZjMtYmM4YjRjMDE2NWE4IiBzdEV2dDp3aGVuPSIyMDI2LTAyLTE2VDIwOjA0OjA0WiIgc3RFdnQ6c29mdHdhcmVBZ2VudD0iQWRvYmUgUGhvdG9zaG9wIENDIDIwMTkgKFdpbmRvd3MpIiBzdEV2dDpjaGFuZ2VkPSIvIi8+IDxyZGY6bGkgc3RFdnQ6YWN0aW9uPSJjb252ZXJ0ZWQiIHN0RXZ0OnBhcmFtZXRlcnM9ImZyb20gYXBwbGljYXRpb24vdm5kLmFkb2JlLnBob3Rvc2hvcCB0byBpbWFnZS9wbmciLz4gPHJkZjpsaSBzdEV2dDphY3Rpb249ImRlcml2ZWQiIHN0RXZ0OnBhcmFtZXRlcnM9ImNvbnZlcnRlZCBmcm9tIGFwcGxpY2F0aW9uL3ZuZC5hZG9iZS5waG90b3Nob3AgdG8gaW1hZ2UvcG5nIi8+IDxyZGY6bGkgc3RFdnQ6YWN0aW9uPSJzYXZlZCIgc3RFdnQ6aW5zdGFuY2VJRD0ieG1wLmlpZDozNjE4NGE2OS02ZjM4LWFhNDItOGQxNS0wNGYwOGU0OWViNmIiIHN0RXZ0OndoZW49IjIwMjYtMDItMTZUMjA6MDQ6MDRaIiBzdEV2dDpzb2Z0d2FyZUFnZW50PSJBZG9iZSBQaG90b3Nob3AgQ0MgMjAxOSAoV2luZG93cykiIHN0RXZ0OmNoYW5nZWQ9Ii8iLz4gPC9yZGY6U2VxPiA8L3htcE1NOkhpc3Rvcnk+IDx4bXBNTTpEZXJpdmVkRnJvbSBzdFJlZjppbnN0YW5jZUlEPSJ4bXAuaWlkOmFjYjliYzVhLTJkNjYtNWQ0YS05YWYzLWJjOGI0YzAxNjVhOCIgc3RSZWY6ZG9jdW1lbnRJRD0ieG1wLmRpZDo3YTMwYjBhYS1mYTU1LWFjNGUtYWQ4Mi02MTA1NGIzOWUxZTMiIHN0UmVmOm9yaWdpbmFsRG9jdW1lbnRJRD0ieG1wLmRpZDo3YTMwYjBhYS1mYTU1LWFjNGUtYWQ4Mi02MTA1NGIzOWUxZTMiLz4gPC9yZGY6RGVzY3JpcHRpb24+IDwvcmRmOlJERj4gPC94OnhtcG1ldGE+IDw/eHBhY2tldCBlbmQ9InIiPz4sS3FpAAAIN0lEQVR42u1dPY8kRQytn7IR0m7MBqfNSICEACIE0opwCYiJSCFCBJfwCyBDOjISJHI+Ev4DKVx0ITFBs26tR263XR+2e6p7rkYq3cx0v3aN36uu2hu/qTRNUxrtuG0k4egEfv3RM6lNSlud6+1A7/iXRuCcqJc/fDq3f/94Pjd8L5dIKwHe+INAkrzfvvyAJ2rR4BickyHDIwBT/EGgMGoqCJiiCPDGHwSS5NcSoJDgEYA5/iBQmLMqCZgiCPDGVxZG1jnYO4effRHWnYDIERiwCOuNbxbAxYzAiDm4M94kgIsZgRGLsN54iwCyQ5Z2oDCkQwXQEp+OPk/8znizAFYdgOevfnw+NzyZvo4mwBtfWrRY7gC98VYBrIJDolJKc+OvaVJJIK8AXPEvZASaBZD4vTXN/789nRKGCcT3SvdqgwBc8ccIJCfgAXjc399P01+/zG1+/viomVw9ArDEHyNQuPA/3381/ff7dycC4Dm8V+qoVwCW+Lk/3Fvm4N74sDnw6upq+vC9d+b26zefzw1fw7FoArzx+Qi0LsJ6460CWFzgz2+/mO7u7qbb29vp5uZm0eA9OAZkMAV5BXC6Bly7FB/6mItvmYMj8XiuhMf3IheBp79DIMG0gVLDBMK50t8wNQIQCDjFp3gtPvSRxXfPwRF4ShJOIfgapxB6TpQA0mNy51ZKIBzHDwTPEQf9ev/tt6oFgAQgncan1y8JCHERc3A0/kTkE54nX5qCrAJYJRBuc9IIwuM8gXBdJB+OlwiUrkEFRASyGsHQNy6giDm4N94jAJVASgQ+x7mMJh4JxM5qAqAEcBJoH3D0SfE1Ar2LsN54zwBWCYQgmHDa4L2nY0kiEEdPTgBIgDQCsZXiSwJyLsK8i6gF/t433sy20iKwhFdHICavdAvkJNI5sEYA0ij2xkcRORZhnkXUCQ/ihCT//fLVxB/wHhzDO4i0CEQB5PBcQNnkUfVpSUQCrQRExKd3gdZFmHcRxedwSDI86Kh58dPPp/dyeBRAC36RQN5Z2ugxiUArARHx+TwsLYK0RVrtIqpWAEiA9KAjMAq/SmJNk26hVgIi4ksE1i7CahdRNQTyEQgjB0dRDYEWfKpQYso1fgttJaDUSiOH1sRo82/NLbxmCtAWcnQxV5rDAA/nRuHn5POGSpSO8YYEUiwVACeg5pot/aHkeW/hEfjSKjIaH1KbWEp4DQHW5p1Dj44/fGGrdw49On5YtIY/cLThDxz+wHh/IP1GGGs0zukP7BT/sN6I8NJwAwG94+8Bb/ZGrCqDCx3Y3B/YI/6evBG1AtisNLyRgN7xd4EP80ZUdmDTushzx9+bN6JWABdDgDd+b7ynLjTReoyaDmyl4N7x91SZXSuAxQWkDtALsHvwRP6OcxPQO/4e8O4RiAewGpjW5eOF6Xk0gREE9IzfG28VwOoC9GSeOPo8moA9xO+JtwpgVdlML8KHLBu+UQT0jr8bvEUAiQ5ZKVH4nL/WStMNBOwifke8SwCJnlhKmtTJKAJ6x++NtwpgoSCJfa4A/n4UAb3j98ZbBbD6kQAKkJrkzfMQ0Dv+XvBWAawKY0u1/1ic9HgB8TdaWgnYQ/yeeK8AmkvTsbScfy/lIWAv8XvhPQJY1V/mEoid1ApTvf5AvHbJnsbtbVEC2AO+JADEowBWCSz5A6WCX8TWmEPwPOkaudJ4LKcrlcbXmlsuBS/ay7TS8prkW/2BvCBYs6dp1eIlg2oJzz9/rcG0Fe+Nz/FN/jzNWxDlDyTXbyprl+4gWnyprJ3ejkv4nLexBi/Vs3rwbn8eT/65/YFeg6rXYNqKzwnIgg/zBvTyB3KDC6pYaWpVN71ODV4bQefGh9b29/QHvrZ1oVG1/b39gYNAoz8w0tzh9Qe+lgR6/YEStoc/cJhbgryB5/YHDgJHEgaBow0CRxsEDgK7mDQHCQEEegnwWKQ2iH84fDSBHgKaLVIbCODo+CYBRBPQbJGKjn9wfLMAIgkwGTSiBXB0fKsAIglYGTSw8zmLVHT8A+NNAkiRBPBy8B4CODq+VQApmgBa13huARwdbxFAiiRAMmicUwBHx1sEkCIJ4Coq3cPZfwSECODo+FYBpGgCqMcNGq8qxu8JERcZ/+h4iwBCCaArJ6kcHDew0PDe+EfHWwQQSgC3SdFO4ZYy19fXi5/u3yL+nvB0uxy2vU6KuINFEbC4d+PuI/Q6EBgeDw8Pi70TthDA3vFUBF4BRBGw8nDDcb6dGjS4Lt34Ijr+EfAlAlsEUEUA/FtDAO8AdRohju9aEhn/SHjAPW0nYBYA4KMIWP3vOXcbPW38lJSvY0IEcBT8IwGJbPBhEgDiswRgeSCaVrQPoNVz4g5cxLMglpNrO4FSX2JBAJvi6aYhtQKW4mO+6UYeNQJAPManePX7KEoAEkhHVM5jgMGYHU3d/YzH/uyTj0VzaSGBi/ci8ZAHKmbhFlodn5PXKiCOFwngo48SIG0AqREo4SUC6Wsgj3rktARqeGrRisLTfJQ+f018Sp4Xv7oATTy1POf278uNQLobmJVAbwK9eD6Cc/3fIn4OLxLIE58zpUibb/APnfPoaQLI3QJrExiJx88PFq8e8TW8SABPfC0B1JxI1cufc3tYibwWAeQIuER8KAHUHqw1yd8XFV/bxYw+5y7XVjw83wMeceEEtFrMouIzhy62Uzw0lhLXlAvvjR+FDyWg8LMhqq04Ir6SgEUimO3NhffGj8IvEpgzd+b2kdcsZjW+wNIiSvkVi+wtSEsEWQgkTmAr3hs/Ci8mMPc7KFICLcZMjcBSH4ZDd5hbLqr9DxcCtoNy5xOOAAAAAElFTkSuQmCC',
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAHAAAABgCAYAAADFNvbQAAAACXBIWXMAAAsTAAALEwEAmpwYAAALDWlUWHRYTUw6Y29tLmFkb2JlLnhtcAAAAAAAPD94cGFja2V0IGJlZ2luPSLvu78iIGlkPSJXNU0wTXBDZWhpSHpyZVN6TlRjemtjOWQiPz4gPHg6eG1wbWV0YSB4bWxuczp4PSJhZG9iZTpuczptZXRhLyIgeDp4bXB0az0iQWRvYmUgWE1QIENvcmUgNS42LWMxNDUgNzkuMTYzNDk5LCAyMDE4LzA4LzEzLTE2OjQwOjIyICAgICAgICAiPiA8cmRmOlJERiB4bWxuczpyZGY9Imh0dHA6Ly93d3cudzMub3JnLzE5OTkvMDIvMjItcmRmLXN5bnRheC1ucyMiPiA8cmRmOkRlc2NyaXB0aW9uIHJkZjphYm91dD0iIiB4bWxuczp4bXA9Imh0dHA6Ly9ucy5hZG9iZS5jb20veGFwLzEuMC8iIHhtbG5zOmRjPSJodHRwOi8vcHVybC5vcmcvZGMvZWxlbWVudHMvMS4xLyIgeG1sbnM6cGhvdG9zaG9wPSJodHRwOi8vbnMuYWRvYmUuY29tL3Bob3Rvc2hvcC8xLjAvIiB4bWxuczp4bXBNTT0iaHR0cDovL25zLmFkb2JlLmNvbS94YXAvMS4wL21tLyIgeG1sbnM6c3RFdnQ9Imh0dHA6Ly9ucy5hZG9iZS5jb20veGFwLzEuMC9zVHlwZS9SZXNvdXJjZUV2ZW50IyIgeG1sbnM6c3RSZWY9Imh0dHA6Ly9ucy5hZG9iZS5jb20veGFwLzEuMC9zVHlwZS9SZXNvdXJjZVJlZiMiIHhtcDpDcmVhdG9yVG9vbD0iQWRvYmUgUGhvdG9zaG9wIENDIDIwMTkgKFdpbmRvd3MpIiB4bXA6Q3JlYXRlRGF0ZT0iMjAyNi0wMi0xNlQxMTozNDo0MVoiIHhtcDpNb2RpZnlEYXRlPSIyMDI2LTAyLTE2VDE0OjU5OjAzWiIgeG1wOk1ldGFkYXRhRGF0ZT0iMjAyNi0wMi0xNlQxNDo1OTowM1oiIGRjOmZvcm1hdD0iaW1hZ2UvcG5nIiBwaG90b3Nob3A6Q29sb3JNb2RlPSIzIiBwaG90b3Nob3A6SUNDUHJvZmlsZT0ic1JHQiBJRUM2MTk2Ni0yLjEiIHhtcE1NOkluc3RhbmNlSUQ9InhtcC5paWQ6MmY1ZjlhYjAtN2QzNC02NTQ5LWI2OTgtYWE4N2JkOTk5NTY5IiB4bXBNTTpEb2N1bWVudElEPSJhZG9iZTpkb2NpZDpwaG90b3Nob3A6ZjlmMmJhYzUtODBiYy1lODQ2LTljYTItY2YxMDRmYzIzYTQ0IiB4bXBNTTpPcmlnaW5hbERvY3VtZW50SUQ9InhtcC5kaWQ6N2EzMGIwYWEtZmE1NS1hYzRlLWFkODItNjEwNTRiMzllMWUzIj4gPHBob3Rvc2hvcDpEb2N1bWVudEFuY2VzdG9ycz4gPHJkZjpCYWc+IDxyZGY6bGk+YWRvYmU6ZG9jaWQ6cGhvdG9zaG9wOjI5YWFmNzNjLTViOGMtOWE0MC1hYjk2LWNhZWQ3YjU4MmZmYTwvcmRmOmxpPiA8cmRmOmxpPmFkb2JlOmRvY2lkOnBob3Rvc2hvcDo1ZTRlNTM3Ni0yMjg0LWM3NDEtOTNmMC05ODQ0ZDZiY2U2OGI8L3JkZjpsaT4gPHJkZjpsaT54bXAuZGlkOjIwYjUxYTRhLWIwYjktNDc0Mi1iZTQ2LTQyN2Y4NGFkYmQ0MjwvcmRmOmxpPiA8cmRmOmxpPnhtcC5kaWQ6N2EzMGIwYWEtZmE1NS1hYzRlLWFkODItNjEwNTRiMzllMWUzPC9yZGY6bGk+IDxyZGY6bGk+eG1wLmRpZDpkNTI3ZjFmNS05YTUwLTAxNDctOTE3MC03ZWM4Zjc3YjljMmY8L3JkZjpsaT4gPC9yZGY6QmFnPiA8L3Bob3Rvc2hvcDpEb2N1bWVudEFuY2VzdG9ycz4gPHhtcE1NOkhpc3Rvcnk+IDxyZGY6U2VxPiA8cmRmOmxpIHN0RXZ0OmFjdGlvbj0iY3JlYXRlZCIgc3RFdnQ6aW5zdGFuY2VJRD0ieG1wLmlpZDo3YTMwYjBhYS1mYTU1LWFjNGUtYWQ4Mi02MTA1NGIzOWUxZTMiIHN0RXZ0OndoZW49IjIwMjYtMDItMTZUMTE6MzQ6NDFaIiBzdEV2dDpzb2Z0d2FyZUFnZW50PSJBZG9iZSBQaG90b3Nob3AgQ0MgMjAxOSAoV2luZG93cykiLz4gPHJkZjpsaSBzdEV2dDphY3Rpb249InNhdmVkIiBzdEV2dDppbnN0YW5jZUlEPSJ4bXAuaWlkOmVkOWJmNTQ3LTYwZGItNTg0Ny05MTVhLTVmYzU3NmJhMDgyMSIgc3RFdnQ6d2hlbj0iMjAyNi0wMi0xNlQxMzo1NzoyN1oiIHN0RXZ0OnNvZnR3YXJlQWdlbnQ9IkFkb2JlIFBob3Rvc2hvcCBDQyAyMDE5IChXaW5kb3dzKSIgc3RFdnQ6Y2hhbmdlZD0iLyIvPiA8cmRmOmxpIHN0RXZ0OmFjdGlvbj0ic2F2ZWQiIHN0RXZ0Omluc3RhbmNlSUQ9InhtcC5paWQ6ZjM3MjFmNDYtODJlMy1jNzQ4LTlmYjYtOWUyMTg5ODM2Y2VlIiBzdEV2dDp3aGVuPSIyMDI2LTAyLTE2VDE0OjU5OjAzWiIgc3RFdnQ6c29mdHdhcmVBZ2VudD0iQWRvYmUgUGhvdG9zaG9wIENDIDIwMTkgKFdpbmRvd3MpIiBzdEV2dDpjaGFuZ2VkPSIvIi8+IDxyZGY6bGkgc3RFdnQ6YWN0aW9uPSJjb252ZXJ0ZWQiIHN0RXZ0OnBhcmFtZXRlcnM9ImZyb20gYXBwbGljYXRpb24vdm5kLmFkb2JlLnBob3Rvc2hvcCB0byBpbWFnZS9wbmciLz4gPHJkZjpsaSBzdEV2dDphY3Rpb249ImRlcml2ZWQiIHN0RXZ0OnBhcmFtZXRlcnM9ImNvbnZlcnRlZCBmcm9tIGFwcGxpY2F0aW9uL3ZuZC5hZG9iZS5waG90b3Nob3AgdG8gaW1hZ2UvcG5nIi8+IDxyZGY6bGkgc3RFdnQ6YWN0aW9uPSJzYXZlZCIgc3RFdnQ6aW5zdGFuY2VJRD0ieG1wLmlpZDoyZjVmOWFiMC03ZDM0LTY1NDktYjY5OC1hYTg3YmQ5OTk1NjkiIHN0RXZ0OndoZW49IjIwMjYtMDItMTZUMTQ6NTk6MDNaIiBzdEV2dDpzb2Z0d2FyZUFnZW50PSJBZG9iZSBQaG90b3Nob3AgQ0MgMjAxOSAoV2luZG93cykiIHN0RXZ0OmNoYW5nZWQ9Ii8iLz4gPC9yZGY6U2VxPiA8L3htcE1NOkhpc3Rvcnk+IDx4bXBNTTpEZXJpdmVkRnJvbSBzdFJlZjppbnN0YW5jZUlEPSJ4bXAuaWlkOmYzNzIxZjQ2LTgyZTMtYzc0OC05ZmI2LTllMjE4OTgzNmNlZSIgc3RSZWY6ZG9jdW1lbnRJRD0ieG1wLmRpZDo3YTMwYjBhYS1mYTU1LWFjNGUtYWQ4Mi02MTA1NGIzOWUxZTMiIHN0UmVmOm9yaWdpbmFsRG9jdW1lbnRJRD0ieG1wLmRpZDo3YTMwYjBhYS1mYTU1LWFjNGUtYWQ4Mi02MTA1NGIzOWUxZTMiLz4gPC9yZGY6RGVzY3JpcHRpb24+IDwvcmRmOlJERj4gPC94OnhtcG1ldGE+IDw/eHBhY2tldCBlbmQ9InIiPz4tZNjoAAAI/klEQVR42u1dzW4cRRAeCQyWAigmxD+bxDh2kI2IImMBEiBLcIwUZIQEkjnAAfEAROEIEhLikrfgBhdexa8QcQGJEweuw9bYtaqpruru6eqZ2d7tkSqZnZmvq7u+6u1xUp+7quu6KpavlSAsA4H02N7crDWr2JGsEyP7XxoCabD2d3fro3sH9VtHhzPjgUxFgNV/IfAqeBAkCBwYfIYA4mcMKBgGMRUBVv+FwAQEjolfeQJp8N64u9cYBhA/00DibEpFgNV/IZAESyOA3uMBtBJg9U/NsgZb1/AxXsJaAaRBlq71RYDVv0RezEvY2PiYBJgLIAfdmuzMrC8CrP75t0Bua7glAVoBhL+//vikZVIwUxNg9b8MBMbivQGUgonPpiIghX/rGjwmfqEJHBJvXYPHxMcmQCsDHp4cNoECcsEwcPQzPCP9GGAhIJX/FGvwmPiYBGgtoge7d+rvPz2tL++0AwgH3INntH9JiSXA6j/lS9jY+K4JMBdACBgcZ2dn9S9fPWoMzuGAexqB1gSw+O9zDR4SH5MAcz+HQIDOP7zfBBs7AedwjQYvJQFW/8uyhsckQCuAX2y8Uv/15FYTKLCfP/ugMfwM9+CZ1ARY/S8zgT5808A0KE3wfruzXf/3w14TqCdbN1oG1+AePAPPAgY7MA1u9d3NjWACrp6d4a3+MQiWNTgVHp+V8GCpXwLnAvh0snkZxMeX52BwDtfgXCPQQoDVP+mHeQ024JvnEA/LBl7DJQTuETKTJEBwAHF9w3VMIzCGADjn7ccSaH0JGxEflQBzAYTguAiEDMBO0MDh14+PQNoGHQBtQyMQ+iYlECcxdg22ruGUCG0GpX4JnAugRiBcw7WMd4DOHhceCcCOSAMAc+GlBCIz2fQSZsF38U8x3L8vAbj/uQD6CDi+/nIlEYizJ4RAaQbCAW378FICYfBSrMFW/Pub95wm4ZG8LniRwP3XtquNm0f1O6df1gdvflI//PzH5m8wuAb39q6tSwTOZk8IAXwG4QFtU/+0D+gf+ugiMHYNToWHID/78++aH3BNI9CCb/44Pz+fGQYQAgf26nPr9fR6fXFxgeezZymB01nVGE8AToCEp9fAB/gCn3CObbjwIQS6XsKsL1EUD0GGg86aX3//Y3bN578rXiUQgg7nGND63386EYiBDyGAEwi+MGEA40sAug7HvIRZX6IoHgmQDrjHlw8r3jsD8BonL2QGwnkIAbxd6i/kG4CuwyqB0z5oa6j1JQrP4TqdQTBzcBbhNU6eFe+dATy4PgJ5AoQQ4PIR8g1ASeQJxNdw6SWMvkTxNZgnoJYAeO5bwySMBd/8MQ1QyzDw/Do3jUCaAJwACe/zo/VH+jkQnoNg0wSCz2BwLr2E0ZcoXwJKL1GcAJeFENgFn6S07eottDE4cOA4UP45dWm86xskZAbnjF+K4lY6KD5j6Zo6nYVV1zVYam+R8KU8vegDiy2UPrBLdXAf+sAY/7njk+sDaTWwVKvRVwCs/nPHx8Sv9R+KWDjKi0mx1JsW1KQegNV/7vjY+JUAZo4XdQW0QhgboBXCWml47ACs/nPHJyeQVgHzBmin+gqA1X/u+C7xUxvQOkCv9TkAi//c8V3i5+0AgmkjQwbA6j93vC9+3gZcjQ4xAKv/3PG++LUKS2kdvsv6GIDVf+542Ph17oCrNHyIAFj9547n8Wu9xoY2oJWGxw7A6j93vCV+cyUFvgZc+kBLAKz+c8fHxq8EMHO8WFr+7v3DpngHQXAO10L0gZYBWP3njseiKhfeSSBUXUEV1rPHl5VZ1OAa3AvRB8YOwOp/FfFiZbKrAa2wFfWBIR1w6QNj/a8qvgRwWQjEwlhfA1jYmnoAof5dpelD4LXxj9X/Vmk3lqbDw/XTt2dgOOfaAUmdFBoATR/Ykp4x/4B3VUZTvNT/ULw2frimjT8Ub/Uv4UV5mUSAT+BJ9YGuDmj6QK5NkBLAVRpP8VoChZTWa+NHAjUCQvBW/xK+1cDplT5Pa8Al8KT6QFcHXPpAbN+FP3WUxlvxseMPxVv9S3ivPpBrA9bWX6i0GRCaQVoGQ9tc2xCiD0yFt4w/FG/1z/FJ9IGaPG0ofSC/hqoowVrPd8VPk3Dh8En0ga4EGEofuNKFvVZ9oCsBhtIHFgIN+kBXAgypD1xZAq36QI4dUx9YxC0JtA1D6wMLgcUKgcUKgcUKgYXA0USaxYwELopIs6h0jQSOKdIsKt2ITbCKSDJvlW6yDrg0bojtUyS6qvhkBGgaN2kHkq4ixxj/ueGTE5iCALoPXleJldV/7vjQBKhSEiDt/2PRyFkSIHd8aAJUKQmgCptYvNV/zviYBKhSE0B1EFC8BL+un+4+QjvnkliNlUBj47smQNUXAYjHajW+hYy2/1Fq/7nikxEYSoCmcaN43PvAtYVc6gTIHe9LgGQE0IPi6e4ncOzs7LT2IErpfxHxbNeWmUlbqMckQFIC6L8mcDxuKQP1MVp5eir/i47HJOD/GRCTAL0QQGv9+VcA34OoD/+LjtcIjEmAXgg4P6yqn/ZfqnC/IMAgLnADKZP/HPD4C84tCQB4tQPYiRgCgMCpNVIyMDhHSZlW2JTSfw54ssFHVAIg3ksAbgbFdQ3aAK6wIoHf3LhecRJd/qm2oksCpMZ3Gb/LP91aADfy0AikeJ4AFC8S8O3Bmkgg18c5CKw5gSiv9hEI+I/eO6ljAzgrFk6Mh3GEjN/nXyLPglcJQDUtNoAEUH2ci0Au2AwlEMnD7d5iAtgn3jf+EP+cPAte3UUSDOXQlMDAr9CaCzZTEWgNYCy+ywwesv8igXObORICQ74CcfrTnSu74mMD2Bd+Ufuv/q4XKnMOGQAXpaC4UpOWcYFK3wFcVnyrgRdvP6iuPXjUCj4l4Hjr9er22vOdCHSRJxF4fHdL9Y8ai8lkou9AtmL4OQJQDuZqIEQi1pVAaeYyvChTo3j6UoDaxGXHtxrgWj7cti20A1zXp+kCXQQKuNqlE+R4EoCZLTN+jkBNTOnrgKTp03SBksYvRNAZ8g2gBWBZ8WIAtRnj6oB0aLpA3xrq6oM2g4s2oliW9j8kRDdt5u6b4wAAAABJRU5ErkJggg==',
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAHAAAABgCAYAAADFNvbQAAAACXBIWXMAAAsTAAALEwEAmpwYAAALDWlUWHRYTUw6Y29tLmFkb2JlLnhtcAAAAAAAPD94cGFja2V0IGJlZ2luPSLvu78iIGlkPSJXNU0wTXBDZWhpSHpyZVN6TlRjemtjOWQiPz4gPHg6eG1wbWV0YSB4bWxuczp4PSJhZG9iZTpuczptZXRhLyIgeDp4bXB0az0iQWRvYmUgWE1QIENvcmUgNS42LWMxNDUgNzkuMTYzNDk5LCAyMDE4LzA4LzEzLTE2OjQwOjIyICAgICAgICAiPiA8cmRmOlJERiB4bWxuczpyZGY9Imh0dHA6Ly93d3cudzMub3JnLzE5OTkvMDIvMjItcmRmLXN5bnRheC1ucyMiPiA8cmRmOkRlc2NyaXB0aW9uIHJkZjphYm91dD0iIiB4bWxuczp4bXA9Imh0dHA6Ly9ucy5hZG9iZS5jb20veGFwLzEuMC8iIHhtbG5zOmRjPSJodHRwOi8vcHVybC5vcmcvZGMvZWxlbWVudHMvMS4xLyIgeG1sbnM6cGhvdG9zaG9wPSJodHRwOi8vbnMuYWRvYmUuY29tL3Bob3Rvc2hvcC8xLjAvIiB4bWxuczp4bXBNTT0iaHR0cDovL25zLmFkb2JlLmNvbS94YXAvMS4wL21tLyIgeG1sbnM6c3RFdnQ9Imh0dHA6Ly9ucy5hZG9iZS5jb20veGFwLzEuMC9zVHlwZS9SZXNvdXJjZUV2ZW50IyIgeG1sbnM6c3RSZWY9Imh0dHA6Ly9ucy5hZG9iZS5jb20veGFwLzEuMC9zVHlwZS9SZXNvdXJjZVJlZiMiIHhtcDpDcmVhdG9yVG9vbD0iQWRvYmUgUGhvdG9zaG9wIENDIDIwMTkgKFdpbmRvd3MpIiB4bXA6Q3JlYXRlRGF0ZT0iMjAyNi0wMi0xNlQxMTozNDo0MVoiIHhtcDpNb2RpZnlEYXRlPSIyMDI2LTAyLTE2VDE0OjU4OjQ4WiIgeG1wOk1ldGFkYXRhRGF0ZT0iMjAyNi0wMi0xNlQxNDo1ODo0OFoiIGRjOmZvcm1hdD0iaW1hZ2UvcG5nIiBwaG90b3Nob3A6Q29sb3JNb2RlPSIzIiBwaG90b3Nob3A6SUNDUHJvZmlsZT0ic1JHQiBJRUM2MTk2Ni0yLjEiIHhtcE1NOkluc3RhbmNlSUQ9InhtcC5paWQ6YWVmMjk3YTItMTk5OS0xZTQ5LWJjMjMtZGZiMGI5NGNkOGQ4IiB4bXBNTTpEb2N1bWVudElEPSJhZG9iZTpkb2NpZDpwaG90b3Nob3A6ZmRhMjdhYWQtNzc0NC1iZDRjLWI1OTktN2QyNGFhZDI5MmQwIiB4bXBNTTpPcmlnaW5hbERvY3VtZW50SUQ9InhtcC5kaWQ6N2EzMGIwYWEtZmE1NS1hYzRlLWFkODItNjEwNTRiMzllMWUzIj4gPHBob3Rvc2hvcDpEb2N1bWVudEFuY2VzdG9ycz4gPHJkZjpCYWc+IDxyZGY6bGk+YWRvYmU6ZG9jaWQ6cGhvdG9zaG9wOjI5YWFmNzNjLTViOGMtOWE0MC1hYjk2LWNhZWQ3YjU4MmZmYTwvcmRmOmxpPiA8cmRmOmxpPmFkb2JlOmRvY2lkOnBob3Rvc2hvcDo1ZTRlNTM3Ni0yMjg0LWM3NDEtOTNmMC05ODQ0ZDZiY2U2OGI8L3JkZjpsaT4gPHJkZjpsaT54bXAuZGlkOjIwYjUxYTRhLWIwYjktNDc0Mi1iZTQ2LTQyN2Y4NGFkYmQ0MjwvcmRmOmxpPiA8cmRmOmxpPnhtcC5kaWQ6N2EzMGIwYWEtZmE1NS1hYzRlLWFkODItNjEwNTRiMzllMWUzPC9yZGY6bGk+IDxyZGY6bGk+eG1wLmRpZDpkNTI3ZjFmNS05YTUwLTAxNDctOTE3MC03ZWM4Zjc3YjljMmY8L3JkZjpsaT4gPC9yZGY6QmFnPiA8L3Bob3Rvc2hvcDpEb2N1bWVudEFuY2VzdG9ycz4gPHhtcE1NOkhpc3Rvcnk+IDxyZGY6U2VxPiA8cmRmOmxpIHN0RXZ0OmFjdGlvbj0iY3JlYXRlZCIgc3RFdnQ6aW5zdGFuY2VJRD0ieG1wLmlpZDo3YTMwYjBhYS1mYTU1LWFjNGUtYWQ4Mi02MTA1NGIzOWUxZTMiIHN0RXZ0OndoZW49IjIwMjYtMDItMTZUMTE6MzQ6NDFaIiBzdEV2dDpzb2Z0d2FyZUFnZW50PSJBZG9iZSBQaG90b3Nob3AgQ0MgMjAxOSAoV2luZG93cykiLz4gPHJkZjpsaSBzdEV2dDphY3Rpb249InNhdmVkIiBzdEV2dDppbnN0YW5jZUlEPSJ4bXAuaWlkOmVkOWJmNTQ3LTYwZGItNTg0Ny05MTVhLTVmYzU3NmJhMDgyMSIgc3RFdnQ6d2hlbj0iMjAyNi0wMi0xNlQxMzo1NzoyN1oiIHN0RXZ0OnNvZnR3YXJlQWdlbnQ9IkFkb2JlIFBob3Rvc2hvcCBDQyAyMDE5IChXaW5kb3dzKSIgc3RFdnQ6Y2hhbmdlZD0iLyIvPiA8cmRmOmxpIHN0RXZ0OmFjdGlvbj0ic2F2ZWQiIHN0RXZ0Omluc3RhbmNlSUQ9InhtcC5paWQ6Y2YyNGIwNTctZjBiMi02NTRmLWEyNmQtYTc1YjFiZTZkOWUwIiBzdEV2dDp3aGVuPSIyMDI2LTAyLTE2VDE0OjU4OjQ4WiIgc3RFdnQ6c29mdHdhcmVBZ2VudD0iQWRvYmUgUGhvdG9zaG9wIENDIDIwMTkgKFdpbmRvd3MpIiBzdEV2dDpjaGFuZ2VkPSIvIi8+IDxyZGY6bGkgc3RFdnQ6YWN0aW9uPSJjb252ZXJ0ZWQiIHN0RXZ0OnBhcmFtZXRlcnM9ImZyb20gYXBwbGljYXRpb24vdm5kLmFkb2JlLnBob3Rvc2hvcCB0byBpbWFnZS9wbmciLz4gPHJkZjpsaSBzdEV2dDphY3Rpb249ImRlcml2ZWQiIHN0RXZ0OnBhcmFtZXRlcnM9ImNvbnZlcnRlZCBmcm9tIGFwcGxpY2F0aW9uL3ZuZC5hZG9iZS5waG90b3Nob3AgdG8gaW1hZ2UvcG5nIi8+IDxyZGY6bGkgc3RFdnQ6YWN0aW9uPSJzYXZlZCIgc3RFdnQ6aW5zdGFuY2VJRD0ieG1wLmlpZDphZWYyOTdhMi0xOTk5LTFlNDktYmMyMy1kZmIwYjk0Y2Q4ZDgiIHN0RXZ0OndoZW49IjIwMjYtMDItMTZUMTQ6NTg6NDhaIiBzdEV2dDpzb2Z0d2FyZUFnZW50PSJBZG9iZSBQaG90b3Nob3AgQ0MgMjAxOSAoV2luZG93cykiIHN0RXZ0OmNoYW5nZWQ9Ii8iLz4gPC9yZGY6U2VxPiA8L3htcE1NOkhpc3Rvcnk+IDx4bXBNTTpEZXJpdmVkRnJvbSBzdFJlZjppbnN0YW5jZUlEPSJ4bXAuaWlkOmNmMjRiMDU3LWYwYjItNjU0Zi1hMjZkLWE3NWIxYmU2ZDllMCIgc3RSZWY6ZG9jdW1lbnRJRD0ieG1wLmRpZDo3YTMwYjBhYS1mYTU1LWFjNGUtYWQ4Mi02MTA1NGIzOWUxZTMiIHN0UmVmOm9yaWdpbmFsRG9jdW1lbnRJRD0ieG1wLmRpZDo3YTMwYjBhYS1mYTU1LWFjNGUtYWQ4Mi02MTA1NGIzOWUxZTMiLz4gPC9yZGY6RGVzY3JpcHRpb24+IDwvcmRmOlJERj4gPC94OnhtcG1ldGE+IDw/eHBhY2tldCBlbmQ9InIiPz4BE02oAAAH20lEQVR42u1dv6skRRDev0J4uWBi4sEpiqCYmDx4cJEvMzAwNxKMxFDFv0HBAzk4QbnsYSwYyQPBQDyMDuT54x8Yt8atpbamqn9V9cz0bA/UvdnZ+aZ6vq96une36no3DMOuW7vWSdiCgHT79uuvBs12bHNrxML+NyMgJevXn34c/n762zD889fROJFeAlj9dwEP5AFJQBwYvAYC8TUSCoYkeglg9d8FdBBwSfzZC0jJe/bL7WhIIL6mRGJv8hLA6r8LSMjSBKDvcQKtAlj9e43BS+HdBKQkS8dqCWD17zUJWxpfEgATAjnohyffHa2WAFb/rY/hlgA4IRD+PvngwYlJZHoLYPW/BQFL8VECJTLxXC8BPPxbx+Al8asWcE68dQxeEl8aACcR8Ok7b4xEgbhgSBx9DedIHwMsAnj59xiDl8SXBMDJIPrWK/eG/3kZJgTiscM54jcppQJY/XtOwpbG5wbAhEAgDLarq6thePjRaOP+foP3NAGtAWDxX3MMnhNfEgCTzyFA0KP33x5+/+y9YyNgH45R8jwFsPrfyhheEgAnBF5eXg53d3cjUWCfPHhtNHwN78E53gJY/W9ZwBj+SCCSd3t7O9zc3IgG71ESvQTw8G8dg73weK6EB/OeBIoEhkwj0CqA1b/XGGzAH0XCIQRf4xBCz/EKAFUAThyOb3Qc8xSAX5/jUp4AHpMwj0ncUcgDnh7zDoAJgSgEFRH28X2IAC4gF08KAHoMReAC4iMM9rl/xGgB5DEGL40vCQBVQKnn4FjGG0B7jxYAVAAUQboBHCu1nhsS0DoJs+BpIMfwFMPxsQDg+AmBcELIpAiivScUACgA9mIpgmP+tUeQ5xhswb/63PNB88ZPCHz9pavh5+8/Hz58d6/6Fx8P8Br24Rjsa48AjLIUAUKPQOof9qENKf49J2EWPJD89I9nA9/gWKqAOXiVQCAObPj3z+H6+nq00DN836tG4wGQKgB9CqA/8I3XyBGwZBJmnUQhHkiGjfaaL955fDwW85+Lj/YAIJJPXlIEROJTBaAC4uMYfOc8AUonYR6TKMSjANIG78X85+JFAnmk8slLag+E/VQBeBuob96eFAFzJmEekyicC9AeBD0HexEew7HfCz/+g+SD8Uik73GTBOSE89cSPuSD9xzNv2US5jGJwv3YGCZhLHiRQCQ+RGxIQBoAKQLE/GjtiU2CciZh1kkUFSBkKQLm4N1rG6RHbuwR7OFf+kgjBVCMwNbw20huJRvvsfu/SWO4RIKA5dez4K3+1bTCbr0+sNta6gNzsoNrPAJL/LeOd68PpNnAUq5GLQKs/lvHl/B38oMiJo7yZFJM9aYJNd43YPXfOr6Uv05g4/hJZjBNJAXDC9AMYS01vPQGrP5bx7sLSLOA+QVoo2oRYPXfOj6HP/UCWgPosZo3YPHfOj6Hv2gDEEwvMicBVv+t42P8RS8QuugcN2D13zo+xt9JYinNww9ZjRuw+m8dX8pfdgNCqeFzEGD13zqe83cyjU29gJYaXnoDVv+t4y38TX7Rjl0gVB9oIcDqv3V8KX+dwMbxYlLT/RdfGH8BRhDsw7GU1HDLDVj9nyNeTC3XMpNT6wNLb8Dq/xzxruVdlhtYS2Z1a/hO4BYFDJWHzXEDVv/nhJ+kdsdS06XMZK/6QHp9LbU9lJoeqmtIwWv3z+srLHir/2BqPWY2Sz0pVFvgUR/I8yG1nqvNYunNhXp+bBofepKEBEjFW/1HP0aklobVqA9MKVGLfYyx4EvvPwdPz/fAb6Y+sAZeun9Itl0T3q0+UGvAXPWB9Bji0bBKam+7FDyez69zyPJeFd6tPlALgDnqA3tir0N9oBYAc9QHnr2A1vpAqZ5vzvrALqCxPjAUAHPUB/bilsbrA7uA3bqA3bqA3bqAXcDFijS7GQVcS5Fmr9I1CrhkkWav0i1YBKsXSbZdpevWgFCNG2JrFomeK95NAK3GTVqBJLfIscR/a/gSAUcRawpA18HLLbGy+m8dnxoAO08BpPV/LDVylgBoHZ8aADtPAWiFTSne6r9lfEkA7LwFoHUQ8BMS/G/rdPUR2rhQidVSAbQ0PjcAdrUEQDz+NsiXkNHWP/L23yo+RcCdpwBajRvFh1YvqRUAreNjAeAmAN0onq8/dHFxMS5kIaUWWv2vEc+Wy6HL65x8JVYaAK4C0G8TOB7XJMIstxDe6n/teAwC/mNASQBUEYBmk/FHAF9DqIb/teM1AUsCoIoA9BqQVg8YxKXklnr4Xzse/4NzSwAAvpoAkEaPdRFSXULtAFg7nizwURQAiM8SgFf31BSQ4nll71L40gDm5XR0IY8QXgsAis8SAPZTFjKm5yNeI1HCv/nyvaGUQFqz6IVHkzLEc/1L4lnwwfoESQBeI6EJyDOyUwXk4pUQWBMfu/8U/1w8C15dhpQ2ViuQjAlIM7S9BLQSWIrP6cFztl8UUKqUzXkEYgPwhkvxJQTWwkOF1WFoWFX71UcoL1XOEYBWKWGpGa9Myr2B0gDA8jYvfK6A3v6TCMTK1lBtX6qAIfFy/adG8Dnh1THQ0gCLgFrj6WehlFkgFqduHa8uQwqGj8CUBmh1fbE6w9AkCguL6fGUScCBgNH2+N2W8cFlSKVvBrQG5BRmxgQMtSH1cxwnYKv4iQCh4k7pvdhXSVJdYMh/ToFpL/LsxS3N239+7VbDOZpVPgAAAABJRU5ErkJggg=='
  ],
  desk:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAv0lEQVR4Ae3BIa7CQBSG0a83N4iaZyAhxWARbIV9vDzNKtCEfbCiMTMhaU3NiBqYklnD/Oadg1pHcfvdvhG4PqbOqXY/W1oa54mVU+2HDS2NM1+GmCHmFCFmINFSiJmVUxwPPefTQFsJyBhihpghZogZYk71SgsKTrUfNrQ0znwZYoaYIWaIGWJOEWIGEi2FmFk5xfHQcz4NtJWAjCFmiDnVKy0oONU4Tyg4RYiZ1f2ZOxr4u/RvKkPMEDP+iX0ABRgsZWvI5xIAAAAASUVORK5CYII=',
  fullPcCoffeeOn:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAACPUlEQVR4Ae3BMUsbUQDA8f8L9wUKbYZM5XiLcJSCHcwUh4AgFApp2i5FyBQdHJzcNLSDU0AHzRRwK54BQQgIN+Q69DJIB7mtj9dSykFPof0GrzmIcIQkNklxaX4//nuiVK4aZtByG4IZWPScnhyR+P4jZhJbWzvMyop8j3anyzQi32NWFn2nH3+xW1mkdm6wXzxCn10zTmnhK/9ChpTauSGhz665LxlSdp4LEnsrB9yXDCm1c0Ni+2KT+2KRsrdywPbFJtMqlauGlJbbENzBImX7YpNplcpVU9lYY3V5iUS706XHtNyGYAyLFHP9mb+28IBBq8tLvHy1TuL05Ijm4TGlctW03IZgBIu+3coikwiVZpjI90jbX/8NVE3LbQiGsHKFIu9fv2UauUIRXEUi8j3anS6ffn4h0e50iXyPq6ePifxLRhEMyGelyRWKJCobaySah8ckIt8jiJVgiHxWGvfDM9LKby5JBLESjGAxIFcoUtlYw5E2t+r1GqHSNOlxFaNcBTc8yT8kcRXckAhiJRjDYojm4TGTCmIl3u1j2P/GrSBWgrk7CFLyWWlyhSLjRL5HECtBX6lcNfS03IZgChYpuUKRer1GqDSOtAmVxpE2odI40iZUmiY9riJRKldNvV4jVJoe03IbggllGBAqjSNtQqVxpE2oNI60CZXGkTaDQqWZRYYBjrQJlSYRKo0jbUKlcaRNqDRpke9xK/I9piFIyWelyRWKjBP5HkGsBH35rDT0BLESzM3NzU3hD5xb3OrEH1kvAAAAAElFTkSuQmCC',
  fullPcCoffeeOff:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAACEUlEQVR4Ae3BMWsaUQDA8f+T+wjFwakcbzxKhw5xMoNTVmPSJQQymYyZAyU0s5DFOgmSJenV1ekG39CeQ7qEt/XxKKU86JGh3+DVAwOHGIMastTfj/+eaDRbnjUM4q5gDQETXz5/Ivfrd8YyTk8/sK7AqYThaMwqnEpYV8DUxf4Byzi7ueI5BBSc3VyR63X6OJXwEkrM6HX6OJXwUkoU9Dp9nEp4SQEFTiWso9FseQoGcVfwhIBn0mi2/NHJITvbW+SGozETfhB3BQuUeEY721vs7h2zu3fMzvYWuUaz5VkgYOr6+1eWoY1lHqcSii6P/wItP4i7gjmCSq3Oxf4Bq6jU6hAbck4lDEdjvv35QW44GuNUwt3b1zh1y2MEM6pl6Su1Ormjk0NyvU6fnFMJaWYEc1TL0sfX7yhqvr8ll2ZG8IiAGZVanaOTQyIZ8qDdPkcbS4+J2PCYu/SeN9VX5O7Se3JpZgQLBMzR6/RZVpoZ8fESz+VPHqSZEWw8QVBQLUtfqdVZxKmENDOCqUaz5ZkYxF3BCgIKKrU67fY52lgiGaKNJZIh2lgiGaKNpcdEbMg1mi3fbp+jjWXCD+KuYEklZmhjiWSINpZIhmhjiWSINpZIhszSxrKOEjMiGaKNJaeNJZIh2lgiGaKNpcyphAdOJaxCUFAtS1+p1VnEqYQ0M4Kpall6JtLMCDY2NjZW8A+NStHHd0gqbQAAAABJRU5ErkJggg==',
  chairBack:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAABEklEQVR4AcXBv2rCQADA4V9CnsElU0CIQydd6kM4iJAMvcVXEFw76KIE8gou5xChZOhD6KKTQw6ETFl8CRvhjlxL/QMd+n38OwfLeDK98IRVmjhoHtp4Mr1EsSAMfO5RZUXtskoTh5qLJQx8HgkDH5vHD6qsuCcMfGweWiFzVCwwNpnEFsWCK1VWFDLHcLmhkDlRLIhiQSFzbvHQOmLIbDDCtskkxmwwwuiIIds04crDsj7uMN5eXrGtjzuM+WKJ4fJHLlohc1RZ8YgqKwqZY3hYNpnklvliyW8cGt1+q73nCdvzqQccqDk0umj9Vnv//vlBGPhcqbJiNhixPZ96NA7UHL7roo0n0z2WVZr0aBzQvgALH1OPfJHIAwAAAABJRU5ErkJggg==',
  fullBookshelfTall:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAgCAYAAAAbifjMAAABs0lEQVR4Ae3BsWrbQACA4V/yPYAzKLSUbjHcJEM0+HLbjRm1mSCwnU7FpQaD9nTKEDDEUDzWDvIsQ1dDtiQdumSJIH2CklcILhekVJjSKmjt9/Fffc5gHG/IfZmcOVQwGMcbcs5gHG9G/R7n8wUvMer3OJ8vEOSM0viyRRW32T0Fl5pcahKU7Ox4VHNPQWRJyq3SXN5cUdXlzRVWlqQIclmSkiUpVRmlsVxKZBRiyeEUOZxiNeIOjbiDJaMQGYWUudTk8geOt4/j7WMtuxOW3QkFozRlgn84vbvgbwQ5GYUYpRn1e8ADT9Yrnq0PKcgopCDIZUlKlqRUZZTGcimRUYiMQiwdNNFBE0sHTXTQxHr36g1lLjW5bDFKY/ltD7/tYfltD7/tYXXevqbMpSZBTkYhRml82WK2XlGYHfFsdgSPgJwvKAhyWZKSJSlVGaWxBCUyCtmWJSmNuMPj2TfkcIqVff5IwaUmly1GaYzSGKUxSmMtuxOsk+OAk+OAMkEFp3cXWJ++btgmKDFK48sWZbP1iifrQ+AB6z2/CUpmH2JeyjnY3duQu/75I6CCg9297+R+AQ2xb+um94kUAAAAAElFTkSuQmCC',
  windowDoubleWhite:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAABZElEQVR4Ae3BMWobQRSA4d+rvcNr1L0TvFNsuUXYAwg1KSIdQMiVhQ6QBJIm7AFECpcGNz7BgCqBGHAVGNzoBglbDAzKjnYbV97vYzKZTCYf3h2JT83nv7yz34efdyRKrtzff+G9PDx851rJlePpzOPhiTHqpuLx8MQYdVPRpyRjsdliKjgfiEyFaL1cES02WyJToeN8IGr3O3IKMkwF5wORqRA5H+hjKnScD4xVkOF8IDIVIucDfUyFjvOBlKlwS8EAUyFyPtDHVOg4H0iZCkNKMtr9jk7LsPVyRZ+WYSUZX399I3I+kDIV1ssV0WKzJWUqRM4H2v2OnIIBzgdSpsItpkLkfGBIwQ3OB1KmQsf5QB9TIXI+MEZBhvOBlKnQcT7Qx1SInA+MVZIxn11Ivb1e6Mxn/Gc+u/D2eiGazxitpEfdVBxPZ26pm4pO3VQcT2duqZuKnJLEn5dnfrw8M5l8KP8AhMBwbPAxjnoAAAAASUVORK5CYII=',
  chartSm1:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAABYElEQVR4Ae3BsUsbURzA8W/k9xdU3buE3uQcMimvw0Pe0ExSiMSOugiCi1goOApCpro1oQeO1+ENb/Dh1nZ2Ogj5E/RfUE4UnkfuEskli/f5UKvVau9eg8C3o+MHluDXxXmDZ0LO4V6PReoPhoSEQBon3LbaLFIaJ4SECW7+/2URtlpt8oQCh3s9qtQfDJlEKLD+8RPLsEIJ7yx5l+MDLscHTOKdxTuLd5aMdxbvLGWECiltCCltmEaYw/f4jsxZd5WMdxalDd5ZQkobiggzuP+6S+bD1W/KKG3IKG2YlVAh7ywhpQ3eWZQ2FBEqpLQhT2lDGWEK7yz0dnjiLE22yfiRZXONJ96B0gbvLBmlDbMSSihteAulDW8lFDj9ccIyCBNstdq82IiahG7TEVUSAlG3w0bUJLT/+Quhn9d/mEfU7fDv4pwXQiCNE/q8FnU7hPqDIfNI44SQkJPGCbV35RHF7V83pDi+ZgAAAABJRU5ErkJggg==',
  chartSm2:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAABbUlEQVR4Ae3BoUsDUQDA4Z/jVdMwWYQhXjJva3KGAy+4OLihtmkRBIs4EM4mqCvT5gaXLGd44QUfNmc2HYjR6P4F5cDB87h5UzeL933kcrncvzeDYWtv/40/cHV6MsMHQcLu5gbT1O72MAkMURDyWK4yTVEQYhKkuHu4ZxpWylWSBCPsbm4wSe1ujzSCEeYWljAN6g1iZ2vnxHyvyCQUGMOg3iCpFbxi0kqilSSmlUQriVaSLIIMg3qDUVrBK75XJGY7LkO24zIuwYRoJUljOy5fEWS4Pp7lkz6pbMflJwp803ylRRqtJFpJtJJoJYlpJckiyNAsdbh83sE0X2nx0vfxvSJDtuOSZDsuWQqMoVnqkOR7RUxaSbSSfJdgTM1Sh6/YjstPCEY4PDrgLwhSrJSrDC1bi5geoycmSWCwvBrL1iKm7dV1TBe3N/yG5dXon54wJDBEQUibzyyvhqnd7fEbURBiEiREQUjuX3kHkIBkZqncyO4AAAAASUVORK5CYII=',
  clockWall:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAgCAYAAAAbifjMAAABN0lEQVR4Ae3BsUoCcQDA4d9fe4ZTalUJrrtbKlCIa2gRTDpoMQKFRGjyBRx08h3i3KIgiECC5iYHhTvE0SXIwyTCBCEIuRAMjuOkpfG+j1Ao9D8Ea5iq7uJT7j8LfAQBTFV3jXwWv4f2E+X+s8Ajio+p6q6Rz+JYNtNqmZmcYianmF/fsX94QGr6XW+/vTRYieBhqrpr5LM4ls2iWUNTZC6PTtAUmUWzhmPZGPkspqq7rETwaI1HOJbNollDU2S8NEVm0azhWDat8YhfEQJoikwQTZHxi/CH7XODTCxJJpYkyAYBBrkCO4+3LFVLRSgVWRrkCvhF8XidfzTsz6/68dYmk5t7pLNT4jGJeEzi/aLKUqXbozMZClYEAdJSwr3a28Wv0u3RmQwFHoI10lLCxaczGQpCoQA/t7piRtUbUu0AAAAASUVORK5CYII=',
  coffeeMachine:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAgCAYAAAAbifjMAAABCklEQVR4Ae3BsUrDQACA4f+OewafQMHJxSlxyOjoEALOTilkDbhk6uhaSB6hEDM4CnHIoFl06VRo5wwtmEeIOehwhGulZBHp93HyHwgMfhB2HFDkmWBAsOMHYXcX3HLIS/5KkWcCg2QkyUiSkSQjSXaaqsRzXPbxHJemKhlSGNp2i+e42LTtFs0Pwo5ekWeCnmKgqj+wubq8QEuSiJ2uyDMhGUkykEYxmue4eI6LlkYx+ygs0igmxW46naE1VYmmOFKSRGiTqkRTHOnt8xuTZCSFxWT2hCmNYhbLFTYKw2K54jfPjw9o9WYt6AkMztl5R2/+9Y7p/voGrd6sBQOCAT8IOyyKPBOc/FE/flVJ/zUuOdkAAAAASUVORK5CYII=',
  plant2:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAgCAYAAAAbifjMAAACEklEQVR4AaXBQUvbYBzA4d/7LpfchLqdBfUakQrbWgIVhLGLhHwCFQTvsnM/QD+C32HsKgx2GE3oIV3NMUQYPaaW9NZLyn/NaOE1xjHI8ygRoQlNQ5qGNA1pGtI0pGlI05DFmlKKLdfzhbWf374q/kFEKGlq9PotXM8X/oOmxmQ6p9dv4Xq+sOF6vrieL1RYbHx8dyC8wvV82bmEp+uYKo3hzZf3FEFMnthMpnOKIMb1fJGuTZ7Y1NFUWB2H1WBE6ez+lCKIKanhkpLr+eJ6vrChWXM9X6yOgxouMU2mc0pquKRkdRx6/RYmzVoRxPT6LYogZitPbExFENPrt5hM5xRBzJZmLcxS9f3TD87uTymCmK08sbE6DkUQs3vnMJnOebqOCbNUsaExTKZzdu8cTNK12coTmyrNRpil6uk6pmR1HLbUcMnunUNpNRgRZqnCoKnIE5udS1DDJaY8samjMYRZqlaDEXliY8oTm9VgRJiligqN4fbzibAhXRs1XCJdm63bzydChabi5uqQ1WCEaTUYcXN1SB2LNRFBKUVp73ifTntGMBjxVwCd9g57x/vEDzNEBJOFIYgWOEePnF984PyCZ37/eiSIFlRZVMQPM+rEDzPqWBjCLG0THUTUCKIFYZa2qbB4hXP0lq34YcZrLJ4bh1naJjqIgmiBKczSNjCmwuKlcZilbV4aU0OJCE1oGvoD/ynYbmI3ZXEAAAAASUVORK5CYII=',
  plant3:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAgCAYAAAAbifjMAAACB0lEQVR4AaXBMWrbUACA4f+9atEmcDOkQwkks9ygQItA4C1kCUIniIecIHT2AXSE3iHkAIEMAQkNch2N4gWKhwxKjDx1snhFqVwURaaDvk9orRlCMpBkIMlAkoEkA0kGkgxk0BBCsIvnB5rG/c210FqzJfkPzw/0ZDZiMhvRx6DF8wNN4/7mWnh+oCezEYvlitomyugyaHh+oCezEbXFcoVHoDdRxmJpU3u5zIgLJeiQNO5vrsXt6R2L5YqaNeWfMjfZRdISF0q8XGaUuUntw/evlLlJFSbEhRL0kHTEhRJVmFDmJrUqTDBc+5PnB/ueH+zTIekRF0pUYULLE/AEPNFh0OL5gaaxiTJqhmtjTeHL5xF/BRoQNAwanh/oyWxEbbFcscZGA9aUV3e3v6nChC6DxibKuD2Fjz9satYUypxXZW5ShQlxoQQdkkZcKBEXSrxcZpS5yVaZm1RhQlwoQQ9Jh+tYVGFCmZu0XZ2daHpIWq7OTrQ93sN1LKowoVaFCa5jYY/3uDo70XRIOg6OD4nSNW1Ruubg+JA+kh6uY1GrwoSa61hsaa1pM2iJ0jX2+JHzi2+cX/DGr5+PROmaLoOO7OGZPtnDM30MWuJCOaRHKT2idE1cKIcOgx3s8R5b2cMzuxi8NY8L5ZAepVG6pi0ulAPM6TB4bx4XyuG9OT2E1pohJAP9ARUu0EX9Xv9TAAAAAElFTkSuQmCC',
  waterCooler:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAgCAYAAAAbifjMAAACB0lEQVR4AdXBsUsbUQDA4V/ONzgU3mQ6FJLFwPVOMtSIRlwKLhUsBkEQxBYHIVjsEApZhCgOhaBDCAgdDyEgSpwui9CleAVDQSExEBdvdLt/wGsDF/o4zpLg1O/j/xfjCYVKzUdxsL0aI0KMCIVKzS+uZFF9PXE42F6NETJCSKFS84srWSzb5brrcd31uO56bC1N8JiYLjmNs10UIygKlZpfXMli2S6GKRmLjzIWH+Xd1Ess22VraYLHxHTJaZztEtCIYJgSVfPewzAlUTSeSUNxub+DZbtkkpKwTFJi2S6X+zuoBBEs22V9IYHKsl2iCCIYpsSyXVSGKWm3PMI0Atn4uI9ifSHB+kICw5QYpkSVjY/7BDQitFseYe2WRxQNRb5a5rS4gWFKmvcezXuPdsuj3fIwTMlpcQPn4S6GQiMkXy2zt7hMJinJJCWGKTFMyd7iMvlqGeuk7qMQBPS1HGk9xU2nS75a5n16HlW+WqYnrafQ13I4h2V6BCFpPcW/3HS6qAQR8vNLfJvKsHnVpOd16Qe3pTmOLs4J03jC5lWTvtvSHE8RRNDXcgxKEOHzxw8MShBy0+kyDIHi+89LhiVQvJ2ZZRCd4zp9Gs8kUBx9+sKwNALOw90kA3Ie7iYJxPjrDcP5xR+/AeXon2ASSnJ3AAAAAElFTkSuQmCC'
};

function makeWorkstation(charIdx, status, showPlant){
  var charSprite = status!=='offline' ? PX_SPRITES.chars[charIdx] : '';
  var pcSprite = status!=='offline' ? PX_SPRITES.fullPcCoffeeOn : PX_SPRITES.fullPcCoffeeOff;
  var charClass = status==='online' ? 'seated-back' : 'idle-char';
  var html = '<div class="px-scene">';
  html += '<img class="px-sprite px-pc" src="'+pcSprite+'">';
  html += '<img class="px-sprite px-desk" src="'+PX_SPRITES.desk+'">';
  html += '<img class="px-sprite px-chair" src="'+PX_SPRITES.chairBack+'">';
  if(charSprite){
    html += '<div class="px-sprite px-char '+charClass+'" style="background-image:url('+charSprite+')"></div>';
  }
  if(showPlant){
    var plantSrc = charIdx%2===0 ? PX_SPRITES.plant2 : PX_SPRITES.plant3;
    html += '<img class="px-plant-sm" src="'+plantSrc+'">';
  }
  html += '</div>';
  return html;
}

async function load(){
  try{
    const ctrl=new AbortController();
    const timer=setTimeout(()=>ctrl.abort(),15000);
    const r=await fetch(BASE+'/api/mc/state?key='+encodeURIComponent(KEY),{signal:ctrl.signal});
    clearTimeout(timer);
    if(!r.ok){
      const eb=document.getElementById('error-banner');
      const reasons={'401':'🔑 Verkeerde key — controleer de URL','403':'🔑 Geen toegang','500':'💥 Server crash — check Render logs','502':'🔄 Server herstart (Render deploy bezig)','503':'😴 Server slaapt — wacht 30s tot hij opstart','504':'⏱️ Gateway timeout — server te langzaam'};
      eb.textContent=(reasons[String(r.status)]||'Fout')+' (HTTP '+r.status+')';
      eb.style.display='block';
      return;
    }
    document.getElementById('error-banner').style.display='none';
    const d=await r.json();
    document.getElementById('refresh-time').textContent='Vernieuwd '+new Date().toLocaleTimeString('nl-NL',{hour:'2-digit',minute:'2-digit',second:'2-digit'});

    // Market chip
    if(d.market){
      const open=!d.market.blocked;
      const chip=document.getElementById('mkt-chip');
      chip.className='hdr-chip '+(open?'open':'closed');
      document.getElementById('mkt-label').textContent='Forex Market: '+(open?'OPEN':'CLOSED')+(d.market.reason?' ('+d.market.reason+')':'');
    }

    // Gateway chip — probeer eerst direct localhost te pingen (browser → lokale gateway)
    // Gebruikt favicon als image-ping (omzeilt mixed-content blokkade HTTPS→HTTP)
    const gwChip=document.getElementById('gw-chip');
    const gwLbl=document.getElementById('gw-label');
    let gwResolved=false;
    try{
      gwResolved=await new Promise(resolve=>{
        const img=new Image();
        const timer=setTimeout(()=>{img.src='';resolve(false);},2500);
        img.onload=()=>{clearTimeout(timer);resolve(true);};
        img.onerror=()=>{clearTimeout(timer);resolve(false);};
        img.src='http://localhost:18789/favicon-32.png?_t='+Date.now();
      });
      if(gwResolved){
        gwChip.className='hdr-chip online';
        gwLbl.textContent='Gateway: ONLINE (lokaal)';
      }
    }catch(e){/* gateway niet bereikbaar lokaal */}
    if(!gwResolved){
      if(d.gateway){
        const gs=d.gateway.status;
        gwChip.className='hdr-chip '+(gs==='online'?'online':gs==='idle'?'idle':'offline');
        gwLbl.textContent='Gateway: '+(gs==='online'?'ONLINE':gs==='idle'?'IDLE':'DOWN')+(d.gateway.age_mins?', '+d.gateway.age_mins+'m ago':'');
      } else {
        gwChip.className='hdr-chip unknown';
        gwLbl.textContent='Gateway: onbekend';
      }
    }

    // EA positions
    const EA_NAMES={'511253083':'Flexbot FTMO Challenge','24983551':'Flexbot test (legacy)'};
    const eaEl=document.getElementById('ea-body');
    const activeEa=(d.ea_positions||[]).filter(ea=>ea.updated_at_ms&&(Date.now()-ea.updated_at_ms)<24*60*60*1000);
    if(activeEa.length===0){
      eaEl.innerHTML='<span style="color:var(--muted);font-size:.8rem">No active EA connections</span>';
    } else {
      eaEl.innerHTML=activeEa.map(ea=>{
        const fresh=ea.updated_at_ms&&(Date.now()-ea.updated_at_ms)<5*60000;
        const hasPos=ea.has_position;
        const cls=fresh?'fresh':(hasPos?'has-pos':'');
        return '<div class="ea-card '+cls+'">'+
          '<div class="ea-name">'+(EA_NAMES[ea.account_login]||ea.account_login)+'</div>'+
          '<div class="ea-equity">'+(ea.equity!=null?'$'+ea.equity.toFixed(2):'—')+'</div>'+
          '<div class="ea-row"><span>Symbol</span><span>'+ea.symbol+'</span></div>'+
          '<div class="ea-row"><span>Server</span><span style="font-size:.7rem">'+ea.server+'</span></div>'+
          '<div class="ea-row"><span>Position</span><span><span class="badge '+(hasPos?'badge-orange':'badge-gray')+'">'+(hasPos?'&#9650; IN POSITION':'none')+'</span></span></div>'+
          '<div class="ea-row"><span>Update</span><span><span class="badge '+(fresh?'badge-green':'badge-red')+'">'+(ea.updated_at_ms?ageFmt(ea.updated_at_ms)+' ago':'—')+'</span></span></div>'+
          '</div>';
      }).join('');
    }

    // Bots — pixel art office
    const BOT_IDS=['bot-default','bot-affiliate','bot-fxcopie','bot-builder'];
    const BOT_CHAR_IDX={'bot-default':0,'bot-affiliate':1,'bot-fxcopie':2,'bot-builder':3};
    const botMap={};
    (d.bots||[]).forEach(b=>{botMap[b.bot_id]=b;});
    const botsEl=document.getElementById('bots-body');

    // Wall decoration strip
    const wallHtml='<div class="px-wall">'+
      '<img class="px-wall-item" src="'+PX_SPRITES.coffeeMachine+'" style="width:32px;height:64px">'+
      '<img class="px-wall-item" src="'+PX_SPRITES.fullBookshelfTall+'" style="width:32px;height:64px">'+
      '<img class="px-wall-item" src="'+PX_SPRITES.windowDoubleWhite+'" style="width:64px;height:64px">'+
      '<img class="px-wall-item" src="'+PX_SPRITES.chartSm1+'" style="width:64px;height:64px">'+
      '<img class="px-wall-item" src="'+PX_SPRITES.clockWall+'" style="width:32px;height:64px">'+
      '<img class="px-wall-item" src="'+PX_SPRITES.chartSm2+'" style="width:64px;height:64px">'+
      '<img class="px-wall-item" src="'+PX_SPRITES.windowDoubleWhite+'" style="width:64px;height:64px">'+
      '<img class="px-wall-item" src="'+PX_SPRITES.fullBookshelfTall+'" style="width:32px;height:64px">'+
    '</div>';

    // Build workstation grid
    const stationsHtml=BOT_IDS.map((id,idx)=>{
      const b=botMap[id];
      const hbFresh=b&&b.age_mins<15;
      let status='offline';
      if(hbFresh){
        const actMatch=b&&b.last_action?b.last_action.match(/(\\d+)(m|u)\\s*(?:geleden|ago)/):null;
        const actMins=actMatch?(actMatch[2]==='u'?Number(actMatch[1])*60:Number(actMatch[1])):Infinity;
        status=actMins<10?'online':'idle';
      }
      const shortName=id.replace('bot-','');
      const charIdx=BOT_CHAR_IDX[id]||0;
      const showPlant=true;
      return '<div class="px-station st-'+status+'">'+
        makeWorkstation(charIdx,status,showPlant)+
        '<div class="ws-nameplate">'+
          '<div class="ws-name">'+shortName+'</div>'+
          '<div class="ws-stat '+status+'"><span class="ws-led '+status+'"></span>'+status.toUpperCase()+'</div>'+
        '</div>'+
        '<div class="ws-btns">'+
          '<button class="btn btn-start" data-bot="'+id+'" data-cmd="start" onclick="sendCommand(this.dataset.bot,this.dataset.cmd)" title="Start">&#9654;</button>'+
          '<button class="btn btn-stop" data-bot="'+id+'" data-cmd="stop" onclick="sendCommand(this.dataset.bot,this.dataset.cmd)" title="Stop">&#9646;&#9646;</button>'+
          '<button class="btn btn-restart" data-bot="'+id+'" data-cmd="restart" onclick="sendCommand(this.dataset.bot,this.dataset.cmd)" title="Restart">&#8635;</button>'+
        '</div>'+
      '</div>';
    }).join('');

    // Assemble office
    const officeHtml=wallHtml+
      '<div class="px-office-wrap">'+
        '<div style="display:flex;flex-direction:column;align-items:center;justify-content:flex-end;gap:2px">'+
          '<img class="px-side-deco" src="'+PX_SPRITES.plant3+'" style="width:40px;height:80px">'+
          '<img class="px-side-deco" src="'+PX_SPRITES.waterCooler+'" style="width:40px;height:80px">'+
        '</div>'+
        '<div class="px-office">'+stationsHtml+'</div>'+
        '<div style="display:flex;flex-direction:column;align-items:center;justify-content:flex-end;gap:2px">'+
          '<img class="px-side-deco" src="'+PX_SPRITES.coffeeMachine+'" style="width:32px;height:64px">'+
          '<img class="px-side-deco" src="'+PX_SPRITES.plant2+'" style="width:40px;height:80px">'+
        '</div>'+
      '</div>';

    botsEl.innerHTML=officeHtml;

    // Trade Gates
    if(d.trade_gates){
      const g=d.trade_gates;
      const gates=[
        {key:'market',       label:'Market',         detail:g.market.reason||''},
        {key:'news_blackout',label:'News Blackout',   detail:!g.news_blackout.pass?(g.news_blackout.end_ms?'<span id=\"blackout-timer\" data-end=\"'+g.news_blackout.end_ms+'\"></span>':'blackout'):''},
        {key:'open_trade_lock',label:'Open Position', detail:g.open_trade_lock.reason||''},
        {key:'cooldown',     label:'Cooldown',        detail:!g.cooldown.pass?g.cooldown.remaining_min+'m':''},
        {key:'daily_loss',   label:'Daily Loss',      detail:g.daily_loss.start_equity?g.daily_loss.dd_pct+'%':'—'},
        {key:'consec_losses',label:'Opeenv. Verlies', detail:g.consec_losses.losses+'/'+g.consec_losses.max},
        {key:'trend_bias',   label:'Trend Bias',      detail:g.trend_bias.bias},
      ];
      document.getElementById('gates-body').innerHTML=gates.map(gt=>{
        const pass=g[gt.key].pass;
        return '<div class="gate-chip '+(pass?'gate-pass':'gate-fail')+'">'+
          '<div class="gate-dot"></div>'+
          '<span>'+gt.label+'</span>'+
          (gt.detail?'<span class="gate-detail">'+gt.detail+'</span>':'')+
        '</div>';
      }).join('');
      const vEl=document.getElementById('gates-verdict');
      if(g.verdict==='ready'){
        vEl.innerHTML='<div class="verdict-bar verdict-ready">&#9989; READY</div>';
      } else {
        vEl.innerHTML='<div class="verdict-bar verdict-blocked">&#128721; '+g.block_reason+'</div>';
      }
    }

    // Signal Preparation — Half-width card
    if(d.signal_prep&&d.signal_prep.available){
      const p=d.signal_prep;
      const isBuy=p.trend==='BUY',isSell=p.trend==='SELL';
      const dc=isBuy?'#4ade80':isSell?'#f87171':'#64748b';
      const di=isBuy?'&#9650;':isSell?'&#9660;':'&#9679;';
      const emaDiff=p.ema_fast_10&&p.ema_slow_30?Math.abs(p.ema_fast_10-p.ema_slow_30).toFixed(2):'—';
      let h='';
      // Price header
      h+='<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px">';
      h+='<div><div style="font-size:.5rem;color:#64748b;text-transform:uppercase;letter-spacing:.1em">XAUUSD</div><div style="font-size:1.4rem;font-weight:900;font-variant-numeric:tabular-nums;line-height:1">'+(p.price||'—')+'</div></div>';
      h+='<div style="background:'+(isBuy?'rgba(74,222,128,.06)':isSell?'rgba(248,113,113,.06)':'rgba(255,255,255,.03)')+';border:1px solid '+(isBuy?'rgba(74,222,128,.15)':isSell?'rgba(248,113,113,.15)':'rgba(255,255,255,.08)')+';border-radius:6px;padding:4px 12px;text-align:center;line-height:1.1"><span style="font-size:.9rem;color:'+dc+'">'+di+'</span> <span style="font-size:.72rem;font-weight:900;color:'+dc+';letter-spacing:.04em">'+p.trend+'</span></div>';
      h+='</div>';
      // EMA indicators - vertical list like gates
      h+='<div style="display:flex;flex-direction:column;gap:3px;margin-bottom:8px">';
      h+='<div style="display:flex;align-items:center;gap:6px;padding:4px 10px;border-radius:6px;background:rgba(96,165,250,.04);border-left:2px solid #3b82f6"><span style="font-size:.58rem;color:#64748b;flex:1">EMA 10 <span style="color:#3b82f6;font-weight:700">Fast</span></span><span style="font-size:.72rem;font-weight:800;color:#60a5fa;font-variant-numeric:tabular-nums">'+(p.ema_fast_10||'—')+'</span></div>';
      h+='<div style="display:flex;align-items:center;gap:6px;padding:4px 10px;border-radius:6px;background:rgba(251,191,36,.04);border-left:2px solid #d97706"><span style="font-size:.58rem;color:#64748b;flex:1">EMA 30 <span style="color:#d97706;font-weight:700">Slow</span></span><span style="font-size:.72rem;font-weight:800;color:#fbbf24;font-variant-numeric:tabular-nums">'+(p.ema_slow_30||'—')+'</span></div>';
      h+='<div style="display:flex;align-items:center;gap:6px;padding:4px 10px;border-radius:6px;background:rgba(255,255,255,.02)"><span style="font-size:.58rem;color:#64748b;flex:1">EMA Gap</span><span style="font-size:.72rem;font-weight:800;color:'+dc+';font-variant-numeric:tabular-nums">'+emaDiff+'</span></div>';
      h+='</div>';
      // Trade levels grid 2x2
      h+='<div style="display:grid;grid-template-columns:1fr 1fr;gap:3px;margin-bottom:8px">';
      h+='<div style="background:rgba(255,255,255,.03);padding:5px 10px;border-radius:6px;display:flex;align-items:center;justify-content:space-between"><span style="font-size:.5rem;color:#64748b;text-transform:uppercase">Entry</span><span style="font-size:.72rem;font-weight:800;font-variant-numeric:tabular-nums">'+(p.next_entry||'—')+'</span></div>';
      h+='<div style="background:rgba(248,113,113,.04);padding:5px 10px;border-radius:6px;display:flex;align-items:center;justify-content:space-between;border-left:2px solid rgba(248,113,113,.3)"><span style="font-size:.5rem;color:#f87171;text-transform:uppercase;font-weight:700">SL</span><span style="font-size:.72rem;font-weight:800;color:#f87171;font-variant-numeric:tabular-nums">'+(p.next_sl||'—')+'</span></div>';
      h+='<div style="background:rgba(74,222,128,.04);padding:5px 10px;border-radius:6px;display:flex;align-items:center;justify-content:space-between;border-left:2px solid rgba(74,222,128,.3)"><span style="font-size:.5rem;color:#4ade80;text-transform:uppercase;font-weight:700">TP</span><span style="font-size:.72rem;font-weight:800;color:#4ade80;font-variant-numeric:tabular-nums">'+(p.next_tp||'—')+'</span></div>';
      h+='<div style="background:rgba(167,139,250,.04);padding:5px 10px;border-radius:6px;display:flex;align-items:center;justify-content:space-between"><span style="font-size:.5rem;color:#64748b;text-transform:uppercase">R:R</span><span style="font-size:.72rem;font-weight:800;color:#a78bfa">'+p.rr+'x</span></div>';
      h+='</div>';
      // Range bar
      h+='<div style="display:flex;align-items:center;gap:6px;padding:3px 0;margin-bottom:8px;font-size:.52rem;color:#64748b">';
      h+='<span>Range</span>';
      h+='<div style="flex:1;height:2px;background:rgba(255,255,255,.06);border-radius:1px"><div style="height:100%;background:linear-gradient(90deg,#f87171,#fbbf24,#4ade80);border-radius:1px;opacity:.3"></div></div>';
      h+='<span style="color:#94a3b8;font-weight:600;font-variant-numeric:tabular-nums">'+(p.range_low||'—')+' – '+(p.range_high||'—')+'</span>';
      h+='</div>';
      // Status verdict
      const rc=p.ready?'#4ade80':'#f59e0b';
      h+='<div style="background:'+(p.ready?'#052e16':'#1c1005')+';border:1px solid '+(p.ready?'#166534':'#854d0e')+';border-radius:6px;padding:5px 10px;margin-bottom:6px;display:flex;align-items:center;gap:6px">';
      if(p.ready) h+='<div style="width:6px;height:6px;border-radius:50%;background:#4ade80;box-shadow:0 0 4px #4ade80;animation:pulse-dot 2s infinite;flex-shrink:0"></div>';
      else h+='<span style="font-size:.6rem;flex-shrink:0">&#9203;</span>';
      h+='<div style="flex:1"><div style="font-size:.6rem;font-weight:900;color:'+rc+';letter-spacing:.04em">'+(p.ready?'READY':'WACHT')+'</div>';
      if(p.blockers&&p.blockers.length>0) h+='<div style="font-size:.45rem;color:rgba(255,255,255,.28);margin-top:1px;line-height:1.2">'+p.blockers.join(' · ')+'</div>';
      h+='</div></div>';
      // Cron scheduler with live countdown
      if(p.cron){
        cronData.intervalMin=p.cron.interval_min||15;
        const hasCron=p.cron.last_call_ms>0;
        if(hasCron) cronData.lastMs=p.cron.last_call_ms;
        const rl=hasCron?(p.cron.last_acted?'TRADE':(p.cron.last_result||'—').toUpperCase()):'WACHT';
        const rcr=p.cron.last_acted?'#4ade80':p.cron.last_result==='cooldown'?'#f59e0b':'#94a3b8';
        h+='<div style="background:rgba(255,255,255,.02);border:1px solid rgba(255,255,255,.05);border-radius:6px;padding:5px 10px">';
        h+='<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:3px">';
        h+='<span style="font-size:.48rem;color:#64748b;text-transform:uppercase;letter-spacing:.08em">&#9201; Cron '+cronData.intervalMin+'m</span>';
        h+='<span style="font-size:.52rem;font-weight:800;color:'+rcr+'">'+rl+'</span>';
        h+='</div>';
        const cp=hasCron?Math.min(100,Math.round(((Date.now()-p.cron.last_call_ms)/(cronData.intervalMin*60000))*100)):0;
        h+='<div style="height:2px;background:rgba(255,255,255,.06);border-radius:1px;overflow:hidden;margin-bottom:2px"><div id="cron-progress" style="height:100%;width:'+cp+'%;background:linear-gradient(90deg,#3b82f6,#22d3ee);border-radius:1px;transition:width 1s linear"></div></div>';
        if(hasCron){
          const ca=Math.round((Date.now()-p.cron.last_call_ms)/60000);
          h+='<div style="display:flex;align-items:center;justify-content:space-between;font-size:.45rem;color:#64748b"><span id="cron-ago">'+ca+'m geleden</span><span id="cron-countdown" style="color:#22d3ee;font-weight:800;font-size:.65rem;font-variant-numeric:tabular-nums">—</span></div>';
        } else {
          h+='<div style="display:flex;align-items:center;justify-content:space-between;font-size:.45rem;color:#64748b"><span>Server herstart</span><span id="cron-countdown" style="color:#22d3ee;font-weight:800;font-size:.65rem;font-variant-numeric:tabular-nums">≤'+cronData.intervalMin+':00</span></div>';
        }
        h+='</div>';
      }
      // Strategy diagnostics (waarom geen signaal)
      if(p.cron&&p.cron.diag&&p.cron.last_result==='no_signal'){
        const dg=p.cron.diag;
        h+='<div style="background:rgba(251,191,36,.04);border:1px solid rgba(251,191,36,.12);border-radius:6px;padding:6px 10px;margin-top:6px">';
        h+='<div style="font-size:.48rem;color:#fbbf24;font-weight:900;text-transform:uppercase;letter-spacing:.08em;margin-bottom:4px">Waarom geen signaal?</div>';
        // BB Bounce
        if(dg.bb){
          const bb=dg.bb;
          const bbFail=bb.buyFail||bb.sellFail||'onbekend';
          h+='<div style="font-size:.46rem;color:#94a3b8;margin-bottom:2px"><span style="color:#60a5fa;font-weight:700">BB Bounce:</span> '+bbFail+'</div>';
          h+='<div style="font-size:.42rem;color:#475569;margin-bottom:4px">Band: '+bb.lower+' – '+bb.upper+' | Width: '+bb.width+' | Stoch: '+bb.stochK+'</div>';
        }
        // EMA Pullback
        if(dg.ema){
          const em=dg.ema;
          h+='<div style="font-size:.46rem;color:#94a3b8;margin-bottom:2px"><span style="color:#a78bfa;font-weight:700">EMA Pullback:</span> '+(em.fail||'onbekend')+'</div>';
          h+='<div style="font-size:.42rem;color:#475569">EMA20: '+em.ema20+' | EMA50: '+em.ema50+' | ADX: '+(em.adx||'?')+' | Trend: '+em.trend+' | Candle: '+em.candle+'</div>';
        }
        h+='</div>';
      }
      // Footer
      if(p.latest_signal_status&&p.latest_signal_status!=='none'){
        h+='<div style="margin-top:4px;display:flex;align-items:center;gap:4px;font-size:.45rem;color:#475569">';
        h+='<span style="width:4px;height:4px;border-radius:50%;background:'+(p.latest_signal_status==='new'?'#22d3ee':p.latest_signal_status==='active'?'#4ade80':'#64748b')+'"></span>';
        h+=p.latest_signal_status;
        if(p.latest_signal_age_min!=null) h+=' ('+p.latest_signal_age_min+'m)';
        h+=' &bull; '+p.candle_count+' candles</div>';
      }
      document.getElementById('prep-body').innerHTML=h;
    } else {
      document.getElementById('prep-body').innerHTML='<span style="color:#64748b;font-size:.75rem">Geen data</span>';
    }

    // Performance
    if(d.performance){
      const pg=document.getElementById('perf-body');
      const renderBlock=(label,p)=>{
        if(!p)return '<div class="perf-block neutral"><div class="perf-label">'+label+'</div><div class="perf-pct neutral">—</div><div class="perf-trades">geen trades</div></div>';
        const cls=p.usd>0?'pos':p.usd<0?'neg':'neutral';
        const sign=p.usd>0?'+':'';
        const pctStr=p.pct!=null?(sign+p.pct.toFixed(2)+'%'):'—';
        const usdStr=sign+p.usd.toFixed(2)+' USD';
        return '<div class="perf-block '+cls+'"><div class="perf-label">'+label+'</div><div class="perf-pct '+cls+'">'+pctStr+'</div><div class="perf-usd">'+usdStr+'</div><div class="perf-trades">'+p.trades+' trade'+(p.trades!==1?'s':'')+'</div></div>';
      };
      pg.innerHTML=renderBlock('Vandaag',d.performance.day)+renderBlock('Deze week',d.performance.week)+renderBlock('Deze maand',d.performance.month);
    }

    // Signals (initial load from state — replaced by full history load below)
    loadTradeHistory(true);

  }catch(e){
    const eb=document.getElementById('error-banner');
    let msg='';
    if(e.name==='AbortError'){
      msg='⏱️ Timeout: server reageert niet binnen 15s. Render is waarschijnlijk aan het opstarten (cold start). Wacht 30s en probeer opnieuw.';
    } else if(e.message&&e.message.includes('Failed to fetch')){
      msg='🔴 Server niet bereikbaar. Mogelijke oorzaken:\\n• Render server is down of slaapt\\n• Geen internetverbinding\\n• Server wordt opnieuw gedeployed';
    } else if(e.message&&e.message.includes('NetworkError')){
      msg='🌐 Netwerkfout: controleer je internetverbinding.';
    } else {
      msg='❌ Fout: '+e.message;
    }
    eb.innerHTML=msg.replace(/\\n/g,'<br>');
    eb.style.display='block';
    // Toon retry countdown
    let sec=30;
    const countEl=document.createElement('div');
    countEl.style.cssText='margin-top:6px;font-size:.7rem;color:#94a3b8';
    countEl.textContent='Volgende poging over '+sec+'s...';
    eb.appendChild(countEl);
    const ci=setInterval(()=>{sec--;if(sec<=0){clearInterval(ci);countEl.textContent='Opnieuw laden...';}else{countEl.textContent='Volgende poging over '+sec+'s...';}},1000);
  }
}

load();
setInterval(load,30000);

// Live cron countdown timer (updates every second)
let cronData={lastMs:0,intervalMin:15};
setInterval(()=>{
  if(!cronData.lastMs)return;
  const el=document.getElementById('cron-countdown');
  if(!el)return;
  const elapsed=Date.now()-cronData.lastMs;
  const totalMs=cronData.intervalMin*60000;
  const remaining=Math.max(0,totalMs-elapsed);
  const mins=Math.floor(remaining/60000);
  const secs=Math.floor((remaining%60000)/1000);
  el.textContent=mins+':'+(secs<10?'0':'')+secs;
  // Update progress bar
  const bar=document.getElementById('cron-progress');
  if(bar) bar.style.width=Math.min(100,Math.round((elapsed/totalMs)*100))+'%';
  // Update "ago" text
  const agoEl=document.getElementById('cron-ago');
  if(agoEl){const am=Math.floor(elapsed/60000);agoEl.textContent=am+'m geleden';}
  // Blackout countdown timer
  const btEl=document.getElementById('blackout-timer');
  if(btEl){
    const endMs=Number(btEl.dataset.end);
    if(endMs>0){
      const rem=Math.max(0,endMs-Date.now());
      const m=Math.floor(rem/60000);
      const s=Math.floor((rem%60000)/1000);
      btEl.textContent=rem>0?m+':'+(s<10?'0':'')+s+' resterend':'voorbij';
      if(rem<=0)btEl.style.color='var(--green)';
    }
  }
},1000);

// ── Trade History (paginated) ──
let tradeOffset=0;
const TRADE_PAGE=25;
let allTradesLoaded=false;

function renderTradeRow(s){
  const outcome=s.close_outcome||s.status;
  let badge='badge-gray';
  if(outcome==='active')badge='badge-cyan';
  else if(/tp/i.test(outcome))badge='badge-green';
  else if(/sl/i.test(outcome))badge='badge-red';
  const dateStr=s.created_at_ms?new Date(s.created_at_ms).toLocaleDateString('nl-NL',{day:'2-digit',month:'2-digit'}):'—';
  const timeStr=fmtTime(s.created_at_ms);
  let plCell='<td style="color:var(--muted2)">—</td>';
  if(s.close_result){
    const n=parseFloat(s.close_result.replace(/[^0-9.\\-+]/g,""));
    const c=isNaN(n)?"var(--muted2)":n>0?"var(--green)":n<0?"var(--red)":"var(--muted2)";
    plCell='<td style="font-weight:700;font-variant-numeric:tabular-nums;color:'+c+'">'+s.close_result+'</td>';
  }
  return '<tr>'+
    '<td>'+dateStr+'</td>'+
    '<td>'+timeStr+'</td>'+
    '<td><span class="badge '+(s.direction==='BUY'?'badge-green':'badge-orange')+'">'+s.direction+'</span></td>'+
    '<td style="font-variant-numeric:tabular-nums">'+(s.sl!=null?s.sl.toFixed(2):'—')+'</td>'+
    '<td style="font-variant-numeric:tabular-nums">'+(s.tp!=null?s.tp.toFixed(2):'—')+'</td>'+
    '<td><span class="badge '+badge+'">'+outcome+'</span></td>'+
    plCell+
    '</tr>';
}

async function loadTradeHistory(initial){
  try{
    const r=await fetch(BASE+'/api/mc/trades?key='+encodeURIComponent(KEY)+'&offset='+tradeOffset+'&limit='+TRADE_PAGE);
    const d=await r.json();
    if(!d.ok)return;
    const tbody=document.getElementById('signals-tbody');
    const countEl=document.getElementById('trade-count');
    const btn=document.getElementById('load-more-btn');
    if(initial)tbody.innerHTML='';
    if(d.trades.length===0&&initial){
      tbody.innerHTML='<tr><td colspan="7" style="color:var(--muted)">Geen trades gevonden</td></tr>';
    } else {
      tbody.insertAdjacentHTML('beforeend',d.trades.map(renderTradeRow).join(''));
    }
    tradeOffset+=d.trades.length;
    countEl.textContent='('+tradeOffset+' van '+d.total+')';
    if(tradeOffset>=d.total){allTradesLoaded=true;btn.style.display='none';}
    else{btn.style.display='inline-block';}
  }catch(e){console.error('loadTradeHistory',e);}
}

function loadMoreTrades(){loadTradeHistory(false);}
</script>
</body>
</html>`;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(html);
});

// ============================================================
// FXCOPY BRIDGE STATE
// ============================================================

let fxcopyBridgeState = { updated_at: 0 };

app.post("/api/fxcopy/bridge", (req, res) => {
  let body = req.body;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch { body = {}; }
  }
  fxcopyBridgeState = { ...(body || {}), updated_at: Date.now() };
  return res.json({ ok: true });
});

app.get("/api/fxcopy/bridge", (req, res) => {
  if (!mcAuthDashboard(req, res)) return;
  return res.json(fxcopyBridgeState);
});

// ============================================================
// FXCOPY DASHBOARD
// ============================================================

app.get("/fxcopy", async (req, res) => {
  if (!mcAuthDashboard(req, res)) return;
  const key = String(req.query.key || "");
  const html = `<!DOCTYPE html>
<html lang="nl">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>📡 FxCopy — Signal Dashboard</title>
<style>
  :root{
    --bg:#07090f;--surface:#0d1117;--surface2:#111827;--border:#1e2535;
    --cyan:#22d3ee;--green:#4ade80;--orange:#fb923c;--red:#f87171;--blue:#60a5fa;--purple:#a78bfa;--yellow:#fbbf24;
    --text:#e2e8f0;--muted:#64748b;--muted2:#94a3b8;
  }
  *{box-sizing:border-box;margin:0;padding:0}
  body{background:var(--bg);color:var(--text);font-family:'Segoe UI',system-ui,sans-serif;min-height:100vh}

  .navbar{background:#080b12;border-bottom:1px solid var(--border);display:flex;align-items:center;gap:0;padding:0 24px;position:sticky;top:0;z-index:200}
  .nav-tab{padding:10px 18px;font-size:.75rem;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--muted);text-decoration:none;border-bottom:2px solid transparent;transition:all .2s}
  .nav-tab:hover{color:var(--text);background:rgba(255,255,255,.03)}
  .nav-tab.active{color:var(--purple);border-bottom-color:var(--purple)}
  .nav-tab .nav-icon{margin-right:6px;font-size:.8rem}

  header{background:var(--surface);border-bottom:1px solid var(--border);padding:12px 24px;display:flex;align-items:center;justify-content:space-between;position:sticky;top:36px;z-index:100;backdrop-filter:blur(8px)}
  .hdr-left{display:flex;align-items:center;gap:12px}
  .hdr-logo{font-size:1.3rem;font-weight:800;letter-spacing:.04em;color:#fff;text-transform:uppercase}
  .hdr-logo span{color:var(--purple)}
  .hdr-chip{display:flex;align-items:center;gap:5px;background:var(--surface2);border:1px solid var(--border);border-radius:99px;padding:3px 9px;font-size:.65rem;font-weight:700;letter-spacing:.04em;transition:all .3s}
  .chip-dot{width:7px;height:7px;border-radius:50%;flex-shrink:0}
  .chip-online{border-color:#166534;color:var(--green)}
  .chip-online .chip-dot{background:var(--green);animation:dotPulse 1.5s ease-in-out infinite}
  .chip-offline{border-color:#7f1d1d;color:var(--red)}
  .chip-offline .chip-dot{background:var(--red)}
  @keyframes dotPulse{0%,100%{box-shadow:0 0 6px var(--green)}50%{box-shadow:0 0 18px var(--green)}}
  .hdr-right{text-align:right}
  #live-clock{font-size:1.1rem;font-weight:700;color:var(--purple);font-variant-numeric:tabular-nums;letter-spacing:.05em}
  #refresh-time{font-size:.65rem;color:var(--muted);margin-top:1px}
  .page{padding:18px 22px;display:flex;flex-direction:column;gap:14px}
  .row-2{display:grid;grid-template-columns:1fr 1fr;gap:14px}
  @media(max-width:800px){.row-2{grid-template-columns:1fr}}

  .card{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:18px;position:relative;overflow:hidden}
  .card::before{content:'';position:absolute;top:0;left:0;right:0;height:2px;background:linear-gradient(90deg,transparent,var(--purple),transparent);opacity:.4}
  .card-title{font-size:.7rem;font-weight:700;text-transform:uppercase;letter-spacing:.1em;color:var(--muted);margin-bottom:14px;display:flex;align-items:center;gap:6px}
  .card-title-icon{font-size:.85rem}

  .badge{display:inline-flex;align-items:center;gap:4px;padding:2px 9px;border-radius:99px;font-size:.68rem;font-weight:700;letter-spacing:.03em}
  .badge-green{background:#052e16;color:var(--green);border:1px solid #166534}
  .badge-red{background:#1c0505;color:var(--red);border:1px solid #7f1d1d}
  .badge-blue{background:#0c1a2e;color:var(--blue);border:1px solid #1d4ed8}
  .badge-orange{background:#1c0a00;color:var(--orange);border:1px solid #7c2d12}
  .badge-gray{background:#0f172a;color:var(--muted2);border:1px solid #334155}
  .badge-purple{background:#1a0a2e;color:var(--purple);border:1px solid #6d28d9}

  #error-banner{display:none;background:#1c0505;color:#fca5a5;padding:10px 18px;border-radius:8px;border:1px solid #7f1d1d;font-size:.8rem}

  /* Latest signal card */
  .sig-big{text-align:center;padding:20px}
  .sig-dir{font-size:2.2rem;font-weight:900;letter-spacing:.05em}
  .sig-dir.BUY{color:var(--green)}
  .sig-dir.SELL{color:var(--red)}
  .sig-symbol{font-size:1rem;color:var(--muted2);font-weight:600;margin-bottom:4px}
  .sig-entry{font-size:1.6rem;font-weight:800;color:var(--cyan);margin:6px 0}
  .sig-levels{display:flex;justify-content:center;gap:20px;margin-top:10px;font-size:.85rem}
  .sig-sl{color:var(--red);font-weight:700}
  .sig-tp{color:var(--green);font-weight:700}
  .sig-time{font-size:.7rem;color:var(--muted);margin-top:12px}
  .sig-none{color:var(--muted);font-size:1rem;padding:30px 0}

  /* EA status card */
  .ea-big{text-align:center}
  .ea-equity{font-size:2rem;font-weight:900;color:var(--cyan);letter-spacing:.02em}
  .ea-balance{font-size:.85rem;color:var(--muted2);margin-top:4px}
  .ea-pos{margin-top:12px;font-size:.9rem;font-weight:700}

  /* Signal history table */
  .signals-wrap{overflow-x:auto}
  table{width:100%;border-collapse:collapse;font-size:.78rem}
  thead tr{border-bottom:1px solid var(--border)}
  th{text-align:left;padding:8px 12px;color:var(--muted);font-weight:600;font-size:.65rem;text-transform:uppercase;letter-spacing:.08em}
  td{padding:9px 12px;border-bottom:1px solid #0f1520;color:var(--muted2)}
  tr:hover td{background:rgba(255,255,255,.02)}
  .dir-buy{color:var(--green);font-weight:700}
  .dir-sell{color:var(--red);font-weight:700}

  /* Trade history */
  .trade-row{display:flex;align-items:center;gap:12px;padding:10px 14px;border-radius:8px;background:var(--surface2);border:1px solid var(--border);margin-bottom:8px}
  .trade-icon{font-size:1.2rem;flex-shrink:0}
  .trade-info{flex:1}
  .trade-pair{font-weight:700;font-size:.85rem;color:#fff}
  .trade-detail{font-size:.72rem;color:var(--muted2);margin-top:2px}
  .trade-result{text-align:right;font-weight:800;font-size:.85rem}
  .trade-result.tp{color:var(--green)}
  .trade-result.sl{color:var(--red)}
</style>
</head>
<body>
<nav class="navbar">
  <a href="/mc?key=${key}" class="nav-tab"><span class="nav-icon">⚡</span>Mission Control</a>
  <a href="/fxcopy?key=${key}" class="nav-tab active"><span class="nav-icon">📡</span>FxCopy</a>
</nav>
<header>
  <div class="hdr-left">
    <div class="hdr-logo">📡 Fx<span>Copy</span></div>
    <div id="bridge-chip" class="hdr-chip chip-offline"><div class="chip-dot"></div><span id="bridge-label">Bridge: checking...</span></div>
  </div>
  <div class="hdr-right">
    <div id="live-clock">--:--:--</div>
    <div id="refresh-time">nog niet geladen</div>
  </div>
</header>

<div class="page">
  <div id="error-banner"></div>

  <div class="row-2">
    <!-- Latest Signal -->
    <div class="card">
      <div class="card-title"><span class="card-title-icon">📊</span> Laatste Signaal</div>
      <div id="sig-body" class="sig-big">
        <div class="sig-none">Wachten op signaal...</div>
      </div>
    </div>

    <!-- EA Status -->
    <div class="card">
      <div class="card-title"><span class="card-title-icon">🤖</span> EA Status</div>
      <div id="ea-body" class="ea-big">
        <div class="sig-none">Laden...</div>
      </div>
    </div>
  </div>

  <!-- Trade Stats -->
  <div class="card">
    <div class="card-title"><span class="card-title-icon">📈</span> Trade Resultaten</div>
    <div id="stats-body">
      <div class="sig-none" style="text-align:center">Laden...</div>
    </div>
  </div>

  <!-- Signal History -->
  <div class="card">
    <div class="card-title"><span class="card-title-icon">📋</span> Signaal Geschiedenis</div>
    <div class="signals-wrap">
      <table>
        <thead><tr><th>#</th><th>Tijd</th><th>Symbol</th><th>Richting</th><th>Entry</th><th>SL</th><th>TP1</th></tr></thead>
        <tbody id="sig-table">
          <tr><td colspan="7" style="color:var(--muted);text-align:center">Laden...</td></tr>
        </tbody>
      </table>
    </div>
  </div>

  <!-- Trade History -->
  <div class="card">
    <div class="card-title"><span class="card-title-icon">💰</span> Laatste Trades</div>
    <div id="trades-body">
      <div class="sig-none" style="text-align:center">Laden...</div>
    </div>
  </div>

  <!-- Event Log -->
  <div class="card">
    <div class="card-title"><span class="card-title-icon">📝</span> Event Log</div>
    <div id="event-log" style="max-height:300px;overflow-y:auto">
      <div class="sig-none" style="text-align:center">Laden...</div>
    </div>
  </div>
</div>

<script>
const KEY='${key}';
const BASE=location.origin;

// Clock
function tick(){document.getElementById('live-clock').textContent=new Date().toLocaleTimeString('nl-NL',{hour:'2-digit',minute:'2-digit',second:'2-digit',timeZone:'Europe/Amsterdam'});}
tick();setInterval(tick,1000);

function fmtTime(ms){
  if(!ms)return '—';
  const d=new Date(ms>1e12?ms:ms*1000);
  return d.toLocaleString('nl-NL',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit',timeZone:'Europe/Amsterdam'});
}

function ago(ms){
  if(!ms)return '';
  const t=ms>1e12?ms:ms*1000;
  const s=Math.floor((Date.now()-t)/1000);
  if(s<0)return 'net';
  if(s<60)return s+'s geleden';
  if(s<3600)return Math.floor(s/60)+'m geleden';
  return Math.floor(s/3600)+'u geleden';
}

async function loadBridge(){
  const chip=document.getElementById('bridge-chip');
  const lbl=document.getElementById('bridge-label');
  try{
    const r=await fetch(BASE+'/api/fxcopy/bridge?key='+encodeURIComponent(KEY),{signal:AbortSignal.timeout(10000)});
    if(!r.ok)throw new Error('HTTP '+r.status);
    const d=await r.json();

    // Check if bridge data is fresh (< 60s)
    const age=Date.now()-(d.updated_at||0);
    const online=age<60000;

    chip.className='hdr-chip '+(online?'chip-online':'chip-offline');
    lbl.textContent='Bridge: '+(online?'ONLINE':'STALE ('+Math.floor(age/1000)+'s)')+(d.history_count?' ('+d.history_count+' signalen)':'');

    // Latest signal
    const sb=document.getElementById('sig-body');
    const latest=d.latest_signal;
    if(latest&&latest.signal){
      const s=latest.signal;
      const tps=s.tp||[];
      sb.innerHTML=
        '<div class="sig-symbol">'+s.symbol+'</div>'+
        '<div class="sig-dir '+s.side+'">'+s.side+'</div>'+
        '<div class="sig-entry">@ '+s.entry+'</div>'+
        '<div class="sig-levels">'+
          '<span class="sig-sl">SL: '+s.sl+'</span>'+
          (tps.length?'<span class="sig-tp">TP1: '+tps[0]+(tps.length>1?' (+'+( tps.length-1)+')':'')+'</span>':'')+
        '</div>'+
        '<div class="sig-time">'+ago(latest.ts)+' — bron: @'+s.source+'</div>';
    } else {
      sb.innerHTML='<div class="sig-none">Nog geen signaal ontvangen</div>';
    }

    // Signal history
    const hist=d.history||[];
    const tb=document.getElementById('sig-table');
    if(hist.length>0){
      tb.innerHTML=hist.slice().reverse().map((h,i)=>{
        const s=h.signal||{};
        const tps=s.tp||[];
        return '<tr>'+
          '<td>'+(hist.length-i)+'</td>'+
          '<td>'+fmtTime(h.ts)+'</td>'+
          '<td style="color:#fff;font-weight:700">'+s.symbol+'</td>'+
          '<td class="dir-'+(s.side||'').toLowerCase()+'">'+(s.side||'—')+'</td>'+
          '<td>'+(s.entry||'—')+'</td>'+
          '<td style="color:var(--red)">'+(s.sl||'—')+'</td>'+
          '<td style="color:var(--green)">'+(tps[0]||'—')+'</td>'+
          '</tr>';
      }).join('');
    } else {
      tb.innerHTML='<tr><td colspan="7" style="color:var(--muted);text-align:center">Geen signalen</td></tr>';
    }
    // Trade history from bridge
    const trb=document.getElementById('trades-body');
    const trades=d.trades||[];
    if(trades.length>0){
      let th='<table style="width:100%;border-collapse:collapse;font-size:.75rem"><thead><tr><th style="text-align:left;padding:6px 10px;color:var(--muted);font-size:.6rem;text-transform:uppercase;border-bottom:1px solid var(--border)">Tijd</th><th style="text-align:left;padding:6px 10px;color:var(--muted);font-size:.6rem;text-transform:uppercase;border-bottom:1px solid var(--border)">Type</th><th style="text-align:left;padding:6px 10px;color:var(--muted);font-size:.6rem;text-transform:uppercase;border-bottom:1px solid var(--border)">Symbol</th><th style="text-align:left;padding:6px 10px;color:var(--muted);font-size:.6rem;text-transform:uppercase;border-bottom:1px solid var(--border)">Richting</th><th style="text-align:right;padding:6px 10px;color:var(--muted);font-size:.6rem;text-transform:uppercase;border-bottom:1px solid var(--border)">P/L</th><th style="text-align:right;padding:6px 10px;color:var(--muted);font-size:.6rem;text-transform:uppercase;border-bottom:1px solid var(--border)">Equity</th></tr></thead><tbody>';
      trades.slice().reverse().forEach(t=>{
        const isOpen=t.type==='open';
        const emoji=isOpen?'🟢':t.outcome&&t.outcome.includes('TP')?'✅':'❌';
        const plColor=t.pl!=null?(t.pl>=0?'var(--green)':'var(--red)'):'var(--muted)';
        const plText=t.pl!=null?(t.pl>=0?'+':'')+t.pl.toFixed(2):'—';
        th+='<tr style="border-bottom:1px solid rgba(255,255,255,.04)">';
        th+='<td style="padding:6px 10px;font-variant-numeric:tabular-nums">'+fmtTime(t.ts)+'</td>';
        th+='<td style="padding:6px 10px">'+emoji+' '+(isOpen?'Open':'Close')+'</td>';
        th+='<td style="padding:6px 10px;color:#fff;font-weight:700">'+(t.symbol||'—')+'</td>';
        th+='<td style="padding:6px 10px;color:'+(t.direction==='BUY'||t.direction==='SELL'?(t.direction==='BUY'?'var(--green)':'var(--red)'):'var(--muted)')+';font-weight:700">'+(t.direction||'—')+'</td>';
        th+='<td style="padding:6px 10px;text-align:right;color:'+plColor+';font-weight:700">'+plText+'</td>';
        th+='<td style="padding:6px 10px;text-align:right;font-variant-numeric:tabular-nums">'+(t.equity?'€'+Number(t.equity).toLocaleString('nl-NL',{minimumFractionDigits:2}):'—')+'</td>';
        th+='</tr>';
      });
      th+='</tbody></table>';
      if(d.trade_count>trades.length) th+='<div style="text-align:center;padding:6px;font-size:.6rem;color:var(--muted)">Toont '+trades.length+' van '+d.trade_count+' trades</div>';
      trb.innerHTML=th;
    } else {
      trb.innerHTML='<div class="sig-none" style="text-align:center">Nog geen trades geregistreerd</div>';
    }

    // EA status from bridge
    const eb=document.getElementById('ea-body');
    const ea=d.ea;
    if(ea&&ea.equity!=null&&ea.last_update>0){
      const pos=ea.has_position;
      eb.innerHTML=
        '<div class="ea-equity">€'+Number(ea.equity).toLocaleString('nl-NL',{minimumFractionDigits:2})+'</div>'+
        '<div class="ea-balance">Balance: €'+Number(ea.balance||ea.equity).toLocaleString('nl-NL',{minimumFractionDigits:2})+'</div>'+
        '<div class="ea-pos">'+(pos?'<span class="badge badge-orange">⚡ POSITIE OPEN</span>':'<span class="badge badge-gray">Geen positie</span>')+'</div>'+
        '<div style="margin-top:8px;font-size:.7rem;color:var(--muted)">Account: '+(ea.account_login||'?')+' | '+ago(ea.last_update)+'</div>';
    } else {
      eb.innerHTML='<div class="sig-none">Wachten op EA data...</div>';
    }

    // Trade stats
    const stb=document.getElementById('stats-body');
    const st=d.stats;
    if(st&&st.total_trades>0){
      const plColor=st.total_pl>=0?'var(--green)':'var(--red)';
      const plSign=st.total_pl>=0?'+':'';
      const wrColor=st.winrate>=50?'var(--green)':st.winrate>=40?'#ff9800':'var(--red)';
      stb.innerHTML=
        '<div style="display:grid;grid-template-columns:repeat(4,1fr);gap:12px;text-align:center">'+
          '<div><div style="font-size:1.4rem;font-weight:800;color:#fff">'+st.total_trades+'</div><div style="font-size:.65rem;color:var(--muted);text-transform:uppercase">Trades</div></div>'+
          '<div><div style="font-size:1.4rem;font-weight:800;color:var(--green)">'+st.wins+'</div><div style="font-size:.65rem;color:var(--muted);text-transform:uppercase">Wins</div></div>'+
          '<div><div style="font-size:1.4rem;font-weight:800;color:var(--red)">'+st.losses+'</div><div style="font-size:.65rem;color:var(--muted);text-transform:uppercase">Losses</div></div>'+
          '<div><div style="font-size:1.4rem;font-weight:800;color:'+wrColor+'">'+st.winrate+'%</div><div style="font-size:.65rem;color:var(--muted);text-transform:uppercase">Winrate</div></div>'+
        '</div>'+
        '<div style="text-align:center;margin-top:14px;padding-top:12px;border-top:1px solid var(--border)">'+
          '<div style="font-size:.65rem;color:var(--muted);text-transform:uppercase;margin-bottom:4px">Totale P/L</div>'+
          '<div style="font-size:1.6rem;font-weight:800;color:'+plColor+'">'+plSign+'€'+Math.abs(st.total_pl).toLocaleString('nl-NL',{minimumFractionDigits:2})+'</div>'+
        '</div>';
    } else {
      stb.innerHTML='<div class="sig-none" style="text-align:center">Nog geen afgeronde trades</div>';
    }

    // Event log
    const elb=document.getElementById('event-log');
    const evts=d.events||[];
    if(evts.length>0){
      const colors={signal:'var(--green)',open:'var(--green)',close:'#ff9800',warn:'#ff9800',error:'var(--red)',info:'var(--blue,#6ea8fe)'};
      const icons={signal:'📊',open:'🟢',close:'🔴',warn:'⚠️',error:'❌',info:'ℹ️'};
      elb.innerHTML=evts.slice().reverse().map(e=>{
        const c=colors[e.level]||'var(--muted)';
        const ic=icons[e.level]||'•';
        let extra='';
        if(e.pl!=null){const s=e.pl>=0?'+':'';extra=' <span style="color:'+(e.pl>=0?'var(--green)':'var(--red)')+';font-weight:700">'+s+e.pl.toFixed(2)+'</span>';}
        return '<div style="padding:5px 10px;border-bottom:1px solid rgba(255,255,255,.04);font-size:.75rem;display:flex;gap:8px;align-items:baseline">'+
          '<span style="color:var(--muted);font-variant-numeric:tabular-nums;min-width:80px">'+fmtTime(e.ts)+'</span>'+
          '<span>'+ic+'</span>'+
          '<span style="color:'+c+'">'+e.msg+extra+'</span>'+
          '</div>';
      }).join('');
    } else {
      elb.innerHTML='<div class="sig-none" style="text-align:center">Nog geen events</div>';
    }

  }catch(e){
    chip.className='hdr-chip chip-offline';
    lbl.textContent='Bridge: OFFLINE';
    document.getElementById('sig-body').innerHTML='<div class="sig-none">⚠️ Geen bridge data</div>';
    document.getElementById('sig-table').innerHTML='<tr><td colspan="7" style="color:var(--muted);text-align:center">Geen data</td></tr>';
    document.getElementById('ea-body').innerHTML='<div class="sig-none">Geen data</div>';
  }
}

async function loadMC(){
  try{
    const r=await fetch(BASE+'/api/mc/state?key='+encodeURIComponent(KEY),{signal:AbortSignal.timeout(15000)});
    if(!r.ok)return;
    const d=await r.json();
    document.getElementById('refresh-time').textContent='Vernieuwd '+new Date().toLocaleTimeString('nl-NL',{hour:'2-digit',minute:'2-digit',second:'2-digit'});
    document.getElementById('error-banner').style.display='none';
  }catch(e){
    // MC state is non-essential for FxCopy — don't block the page
    console.warn('loadMC error (non-critical):',e.message);
  }
}

async function load(){
  await Promise.all([loadBridge(),loadMC()]);
}

load();
setInterval(load,15000);
</script>
</body>
</html>`;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(html);
});


async function runPreviewRenders() {
  // Dev-only: generate closed card previews without starting the server.
  // Usage (PowerShell):
  //   $env:FLEXBOT_RENDER_PREVIEW="1"; node server.js
  const outDir = path.join(__dirname, "tmp");
  try { fs.mkdirSync(outDir, { recursive: true }); } catch {}

  const samples = [
    {
      name: "closed_win",
      payload: {
        id: "PREVIEW12345678",
        symbol: "XAUUSD",
        direction: "BUY",
        entry: 2034.12,
        sl: 2027.55,
        tp: [2046.9],
        outcome: "TP1",
        result: "+27.50",
      },
    },
    {
      name: "closed_loss",
      payload: {
        id: "PREVIEW87654321",
        symbol: "XAUUSD",
        direction: "SELL",
        entry: 2034.12,
        sl: 2041.55,
        tp: [2022.9],
        outcome: "SL",
        result: "-25.00",
      },
    },
  ];

  for (const s of samples) {
    const svg = createClosedCardSvgV3(s.payload);
    const pngBuf = renderSvgToPngBuffer(svg);
    const outPath = path.join(outDir, `${s.name}.png`);
    fs.writeFileSync(outPath, pngBuf);
    console.log("preview_written", outPath);
  }
}

async function main() {
  // Preview render mode (no server listen)
  if (String(process.env.FLEXBOT_RENDER_PREVIEW || "").trim() === "1") {
    await runPreviewRenders();
    return;
  }

  await warmLoadFromDb();

  // Server-side scheduler — replaces dependence on cron-job.org for the news
  // pause alert. Runs every 3 minutes so we catch any event that just crossed
  // into the 30-minute window. The check itself dedupes per-event so multiple
  // fires for the same release won't spam.
  setInterval(async () => {
    try {
      const db = await getDb();
      if (!db) return;
      const r = await _runNewsPauseCheck(db);
      if (r?.acted) console.log("[cron] news pause alert sent:", r.event, r.minutes + "min");
    } catch (e) {
      console.error("[cron] news pause check failed:", e?.message || e);
    }
  }, 3 * 60 * 1000);
  console.log("[cron] news pause scheduler armed (3 min interval)");

  // Live PnL update — refresh open-signal Telegram messages every 20s so the
  // progress bar reflects the current price without depending on external cron.
  setInterval(async () => {
    try {
      const r = await _runLivePnlUpdate();
      if (r?.errors?.length) console.log("[cron] live-pnl errors:", r.errors.length);
    } catch (e) {
      console.error("[cron] live-pnl update failed:", e?.message || e);
    }
  }, 20 * 1000);
  console.log("[cron] live PnL update scheduler armed (20s interval)");

  // Monthly referral winner — check once per hour, only acts on the 1st of the
  // month (de-duped via ea_notifs).
  setInterval(async () => {
    try {
      const d = new Date();
      if (d.getUTCDate() !== 1) return;
      const db = await getDb();
      if (!db) return;
      const r = await _runMonthlyReferralWinnerJob(db);
      if (r?.winner_code) console.log("[cron] referral winner:", r.winner_name, r.invites + " invites");
    } catch (e) {
      console.error("[cron] referral winner check failed:", e?.message || e);
    }
  }, 60 * 60 * 1000);
  console.log("[cron] referral winner scheduler armed (hourly on day-1 UTC)");

  // Market-open announcement — fires once at the weekly open (Monday morning,
  // Amsterdam) to nudge people to (re)enable their EA and join before the
  // action starts. Checked every 5 min within the 00:10–01:30 window; the
  // post itself is de-duped per Amsterdam day so it only goes out once.
  setInterval(async () => {
    try {
      const { weekday, minutesOfDay } = inAmsterdamParts();
      if (!weekday.startsWith("ma")) return;                 // Monday only
      if (minutesOfDay < 10 || minutesOfDay > 90) return;    // 00:10–01:30 NL
      if (marketBlockedNow().blocked) return;                // safety: only when open
      const r = await _runMarketOpenAnnouncement({});
      if (r?.acted) console.log("[cron] market-open announcement sent");
    } catch (e) {
      console.error("[cron] market-open announcement failed:", e?.message || e);
    }
  }, 5 * 60 * 1000);
  console.log("[cron] market-open scheduler armed (Mon 00:10–01:30 Amsterdam)");

  const port = process.env.PORT || 3000;
  app.listen(port, "0.0.0.0", () => console.log("listening", port));
}

main();
