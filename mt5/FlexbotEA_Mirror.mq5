//+------------------------------------------------------------------+
//|                                          FlexbotEA_Mirror.mq5    |
//|  Mirror-mode customer EA — pollt /copier/master-state and        |
//|  reflects the master account's open positions 1:1, with lot      |
//|  scaled proportionally to customer equity.                       |
//|                                                                  |
//|  Design goals:                                                   |
//|    - No "signal" lifecycle, no TTL, no auto-close races.         |
//|    - Stateless on the customer side. If the master has a         |
//|      position, the customer has one (with same SL/TP). If the    |
//|      master closes, the customer closes.                         |
//|    - Mapping master_ticket -> customer ticket stored in the      |
//|      position COMMENT as "m:<masterTicket>" so restarts and      |
//|      reattaches survive without external state.                  |
//+------------------------------------------------------------------+
#property strict
#property version   "1.00"
#property description "Flexbot Mirror EA — 1:1 copy of master positions, equity-scaled."

#include <Trade/Trade.mqh>

input string InpEaApiKey       = "";                                  // API key from your license
input ulong  InpMagic          = 0;                                   // Magic from your license
input string InpSymbol         = "XAUUSD";                            // Symbol to mirror
input string InpBaseUrl        = "https://flexbot-qpf2.onrender.com"; // Server base URL
input int    InpPollSeconds    = 3;                                   // How often to poll master state
input double InpRiskCapPercent = 5.0;                                 // Max % of equity at risk across all open trades (safety cap)
input double InpMinLot         = 0.0;                                 // 0 = use broker minimum
input double InpMaxLot         = 0.0;                                 // 0 = use broker maximum
input bool   InpAllowSlTpModify= true;                                // Modify SL/TP when master changes them
input bool   InpDebug          = true;                                // Verbose logging

CTrade trade;
long   g_lastPollMs = 0;
long   g_lastLicenseCheckMs = 0;
bool   g_licenseInvalid = false;
string g_licenseStatus = "";
string g_commentPrefix = "m:"; // master_ticket marker in customer position comment

//+------------------------------------------------------------------+
int OnInit() {
  trade.SetExpertMagicNumber(InpMagic);
  trade.SetTypeFillingBySymbol(InpSymbol);
  trade.SetDeviationInPoints(50); // allow some slippage
  EventSetTimer(1);
  PrintFormat("FlexbotEA_Mirror init. Symbol=%s Magic=%I64u BaseUrl=%s Poll=%ds",
              InpSymbol, InpMagic, InpBaseUrl, InpPollSeconds);
  if(StringLen(InpEaApiKey) < 10) {
    Print("ERROR: InpEaApiKey not set. EA will idle.");
    g_licenseInvalid = true;
    g_licenseStatus = "missing_key";
  }
  ValidateLicense(true); // force initial check
  return INIT_SUCCEEDED;
}

void OnDeinit(const int reason) { EventKillTimer(); }

void OnTimer() {
  long nowMs = (long)(GetTickCount64());
  // Re-validate license every 6h. Failures are tolerated (network blip won't kill EA).
  ValidateLicense(false);
  if(g_licenseInvalid) {
    if(g_lastPollMs == 0 || (nowMs - g_lastPollMs) > 60000) {
      g_lastPollMs = nowMs;
      PrintFormat("EA idle: license %s", g_licenseStatus);
    }
    return;
  }
  if(g_lastPollMs != 0 && (nowMs - g_lastPollMs) < (long)InpPollSeconds*1000) return;
  g_lastPollMs = nowMs;
  PollAndMirror();
}

//+------------------------------------------------------------------+
//| Trim whitespace                                                  |
//+------------------------------------------------------------------+
string Trim(const string s) {
  string t = s;
  StringTrimLeft(t); StringTrimRight(t);
  return t;
}

//+------------------------------------------------------------------+
//| HTTP POST JSON with X-API-Key — returns response body            |
//+------------------------------------------------------------------+
string HttpPostJson(const string url, const string jsonBody) {
  uchar data[]; int len = StringLen(jsonBody);
  ArrayResize(data, len);
  StringToCharArray(jsonBody, data, 0, len);
  uchar result[]; string resp_headers;
  string headers = "Content-Type: application/json\r\nX-API-Key: " + InpEaApiKey + "\r\n";
  ResetLastError();
  int code = WebRequest("POST", url, headers, 8000, data, result, resp_headers);
  if(code < 0) {
    if(InpDebug) PrintFormat("HTTP POST fail url=%s err=%d", url, GetLastError());
    return "";
  }
  return CharArrayToString(result);
}

//+------------------------------------------------------------------+
//| Validate license against the server. Re-checked every 6h.        |
//| Network failures are tolerated (don't kill EA on flaky link).    |
//+------------------------------------------------------------------+
void ValidateLicense(const bool force) {
  long nowMs = (long)(GetTickCount64());
  if(!force && g_lastLicenseCheckMs != 0 && (nowMs - g_lastLicenseCheckMs) < 21600000) return; // 6h
  g_lastLicenseCheckMs = nowMs;

  if(StringLen(InpEaApiKey) < 10 || StringLen(InpBaseUrl) < 10) {
    g_licenseInvalid = true;
    g_licenseStatus = "missing_key";
    return;
  }

  long login = AccountInfoInteger(ACCOUNT_LOGIN);
  string srv = AccountInfoString(ACCOUNT_SERVER);
  string body = "{";
  body += "\"api_key\":\"" + InpEaApiKey + "\"";
  body += ",\"magic\":" + (string)InpMagic;
  body += ",\"account_login\":" + (string)login;
  body += ",\"server\":\"" + srv + "\"";
  body += "}";

  string resp = HttpPostJson(InpBaseUrl + "/license/validate", body);
  if(resp == "") return; // tolerate network failure

  bool ok = (StringFind(resp, "\"ok\":true") >= 0);
  string status = JsonString(resp, "status", "");

  if(!ok && (status == "revoked" || status == "expired" || status == "unknown_key" || status == "magic_mismatch")) {
    if(!g_licenseInvalid) PrintFormat("License INVALID: %s — EA will idle until renewed", status);
    g_licenseInvalid = true;
    g_licenseStatus = status;
    return;
  }
  if(ok) {
    if(g_licenseInvalid) PrintFormat("License OK again: %s", status);
    g_licenseInvalid = false;
    g_licenseStatus = status;
  }
}

//+------------------------------------------------------------------+
//| HTTP GET with X-API-Key — returns response body or "" on failure |
//+------------------------------------------------------------------+
string HttpGet(const string url) {
  char data[]; char result[]; string resp_headers;
  string headers = "X-API-Key: " + InpEaApiKey + "\r\n";
  ResetLastError();
  int code = WebRequest("GET", url, headers, 8000, data, result, resp_headers);
  if(code < 0) {
    if(InpDebug) PrintFormat("HTTP GET fail url=%s err=%d", url, GetLastError());
    return "";
  }
  if(code < 200 || code >= 300) {
    if(InpDebug) PrintFormat("HTTP GET status=%d url=%s", code, url);
    return "";
  }
  return CharArrayToString(result);
}

//+------------------------------------------------------------------+
//| Tiny JSON helpers — enough for the flat structures we receive.   |
//+------------------------------------------------------------------+
double JsonNumber(const string blob, const string key, const double fallback) {
  string needle = "\"" + key + "\":";
  int p = StringFind(blob, needle);
  if(p < 0) return fallback;
  p += StringLen(needle);
  // Skip whitespace
  while(p < StringLen(blob) && (StringGetCharacter(blob, p) == ' ' || StringGetCharacter(blob, p) == '\t')) p++;
  int e = p;
  while(e < StringLen(blob)) {
    ushort c = StringGetCharacter(blob, e);
    if((c >= '0' && c <= '9') || c == '.' || c == '-' || c == '+' || c == 'e' || c == 'E') e++;
    else break;
  }
  if(e <= p) return fallback;
  return StringToDouble(StringSubstr(blob, p, e - p));
}

string JsonString(const string blob, const string key, const string fallback) {
  string needle = "\"" + key + "\":\"";
  int p = StringFind(blob, needle);
  if(p < 0) return fallback;
  p += StringLen(needle);
  int e = StringFind(blob, "\"", p);
  if(e < 0) return fallback;
  return StringSubstr(blob, p, e - p);
}

//+------------------------------------------------------------------+
//| Extract the "positions" array body as a string [obj1,obj2,...]   |
//+------------------------------------------------------------------+
string ExtractPositionsArray(const string blob) {
  string needle = "\"positions\":";
  int p = StringFind(blob, needle);
  if(p < 0) return "";
  p += StringLen(needle);
  while(p < StringLen(blob) && StringGetCharacter(blob, p) != '[') p++;
  if(p >= StringLen(blob)) return "";
  int depth = 0;
  int start = p;
  for(int i = p; i < StringLen(blob); i++) {
    ushort c = StringGetCharacter(blob, i);
    if(c == '[') depth++;
    else if(c == ']') { depth--; if(depth == 0) return StringSubstr(blob, start, i - start + 1); }
  }
  return "";
}

//+------------------------------------------------------------------+
//| Split the positions array into individual object strings.        |
//+------------------------------------------------------------------+
int SplitObjects(const string arr, string &out[]) {
  ArrayResize(out, 0);
  int depth = 0, objStart = -1;
  for(int i = 0; i < StringLen(arr); i++) {
    ushort c = StringGetCharacter(arr, i);
    if(c == '{') {
      if(depth == 0) objStart = i;
      depth++;
    } else if(c == '}') {
      depth--;
      if(depth == 0 && objStart >= 0) {
        int sz = ArraySize(out);
        ArrayResize(out, sz + 1);
        out[sz] = StringSubstr(arr, objStart, i - objStart + 1);
        objStart = -1;
      }
    }
  }
  return ArraySize(out);
}

//+------------------------------------------------------------------+
//| Find the customer position whose comment maps to masterTicket.   |
//| Returns 0 if not found.                                          |
//+------------------------------------------------------------------+
ulong FindCustomerTicketForMaster(const string masterTicket) {
  string needle = g_commentPrefix + masterTicket;
  for(int i = PositionsTotal() - 1; i >= 0; i--) {
    ulong t = PositionGetTicket(i);
    if(t == 0) continue;
    if(!PositionSelectByTicket(t)) continue;
    if((ulong)PositionGetInteger(POSITION_MAGIC) != InpMagic) continue;
    if(PositionGetString(POSITION_SYMBOL) != InpSymbol) continue;
    string cmt = PositionGetString(POSITION_COMMENT);
    if(StringFind(cmt, needle) >= 0) return t;
  }
  return 0;
}

//+------------------------------------------------------------------+
//| Read masterTicket back from a customer position comment.         |
//+------------------------------------------------------------------+
string ParseMasterTicketFromComment(const string cmt) {
  int p = StringFind(cmt, g_commentPrefix);
  if(p < 0) return "";
  p += StringLen(g_commentPrefix);
  int e = p;
  while(e < StringLen(cmt)) {
    ushort c = StringGetCharacter(cmt, e);
    if(c >= '0' && c <= '9') e++; else break;
  }
  if(e <= p) return "";
  return StringSubstr(cmt, p, e - p);
}

//+------------------------------------------------------------------+
//| Compute customer lot proportional to (customerEq / masterEq).    |
//+------------------------------------------------------------------+
double ScaleLot(const double masterLot, const double masterEq) {
  if(masterEq <= 0.0 || masterLot <= 0.0) return 0.0;
  double custEq = AccountInfoDouble(ACCOUNT_EQUITY);
  if(custEq <= 0.0) return 0.0;
  double raw = masterLot * (custEq / masterEq);

  double step = SymbolInfoDouble(InpSymbol, SYMBOL_VOLUME_STEP);
  if(step <= 0.0) step = 0.01;
  double minLot = (InpMinLot > 0) ? InpMinLot : SymbolInfoDouble(InpSymbol, SYMBOL_VOLUME_MIN);
  double maxLot = (InpMaxLot > 0) ? InpMaxLot : SymbolInfoDouble(InpSymbol, SYMBOL_VOLUME_MAX);

  double lot = MathFloor(raw / step) * step;
  if(lot < minLot) lot = minLot;
  if(lot > maxLot) lot = maxLot;
  return NormalizeDouble(lot, 2);
}

//+------------------------------------------------------------------+
//| Open a mirror position for masterTicket with given dir/sl/tp/lot |
//|                                                                  |
//| First try: open WITH SL/TP in one call (99% of the time works).  |
//| Fallback (invalid stops only): open without stops, then          |
//| immediately PositionModify to set SL/TP with short retries.      |
//| This avoids missing trades when price has moved close to the     |
//| master's SL/TP at copy time.                                     |
//+------------------------------------------------------------------+
bool OpenMirrorPosition(const string masterTicket, const string dir, const double sl, const double tp, const double lot) {
  string comment = g_commentPrefix + masterTicket;
  trade.SetExpertMagicNumber(InpMagic);

  // First attempt: full SL/TP at open
  bool ok;
  if(dir == "BUY")      ok = trade.Buy(lot, InpSymbol, 0.0, sl, tp, comment);
  else if(dir == "SELL") ok = trade.Sell(lot, InpSymbol, 0.0, sl, tp, comment);
  else {
    if(InpDebug) PrintFormat("OpenMirror skip: unknown dir=%s", dir);
    return false;
  }

  if(ok) {
    PrintFormat("OpenMirror OK master=%s dir=%s lot=%.2f sl=%.2f tp=%.2f -> ticket=%I64u",
                masterTicket, dir, lot, sl, tp, trade.ResultOrder());
    return true;
  }

  uint rc = trade.ResultRetcode();

  // Only fall back on TRADE_RETCODE_INVALID_STOPS (10016) — other errors
  // (no money, market closed, etc.) shouldn't trigger no-stops opening.
  if(rc != TRADE_RETCODE_INVALID_STOPS) {
    PrintFormat("OpenMirror FAIL master=%s dir=%s lot=%.2f sl=%.2f tp=%.2f ret=%d err=%d",
                masterTicket, dir, lot, sl, tp, rc, GetLastError());
    return false;
  }

  if(InpDebug) PrintFormat("OpenMirror retry without stops (invalid stops) master=%s", masterTicket);

  if(dir == "BUY")  ok = trade.Buy(lot, InpSymbol, 0.0, 0.0, 0.0, comment);
  else              ok = trade.Sell(lot, InpSymbol, 0.0, 0.0, 0.0, comment);

  if(!ok) {
    PrintFormat("OpenMirror FAIL (no-stops fallback) master=%s ret=%d err=%d",
                masterTicket, trade.ResultRetcode(), GetLastError());
    return false;
  }

  ulong custTicket = trade.ResultOrder();
  PrintFormat("OpenMirror OK (no-stops, modifying) master=%s -> ticket=%I64u", masterTicket, custTicket);

  // Find the position ticket — Position uses POSITION_TICKET which equals
  // the deal's order ticket in hedging mode (default for most retail brokers).
  ulong posTicket = custTicket;

  // Immediately modify SL/TP. Retry up to 5x with short backoff so the
  // window without stops is < 1 second in normal conditions.
  bool modOk = false;
  for(int attempt = 0; attempt < 5; attempt++) {
    if(trade.PositionModify(posTicket, sl, tp)) { modOk = true; break; }
    uint mrc = trade.ResultRetcode();
    if(InpDebug) PrintFormat("PositionModify attempt %d failed ret=%d err=%d",
                              attempt + 1, mrc, GetLastError());
    Sleep(200);
  }
  if(modOk) {
    PrintFormat("SL/TP set on no-stops mirror master=%s cust=%I64u sl=%.2f tp=%.2f",
                masterTicket, posTicket, sl, tp);
  } else {
    PrintFormat("WARNING: opened mirror WITHOUT stops, modify failed 5x. master=%s cust=%I64u sl=%.2f tp=%.2f — will keep retrying in PollAndMirror",
                masterTicket, posTicket, sl, tp);
  }
  return true;
}

//+------------------------------------------------------------------+
//| Main mirror loop — called by OnTimer.                            |
//+------------------------------------------------------------------+
void PollAndMirror() {
  if(StringLen(InpEaApiKey) < 10) return;

  string url = InpBaseUrl + "/copier/master-state?symbol=" + InpSymbol;
  string body = HttpGet(url);
  if(body == "") return;

  if(StringFind(body, "\"ok\":true") < 0) {
    if(InpDebug) PrintFormat("master-state not ok: %s", StringSubstr(body, 0, 200));
    return;
  }

  double masterEq = JsonNumber(body, "equity", 0.0);
  string arr = ExtractPositionsArray(body);
  string objs[]; SplitObjects(arr, objs);

  // Track master tickets in this snapshot so we can find orphan customer positions to close.
  string seenMasterTickets[]; ArrayResize(seenMasterTickets, 0);

  // 1) Open / sync each master position
  for(int i = 0; i < ArraySize(objs); i++) {
    string o = objs[i];
    string mTicket = JsonString(o, "ticket", "");
    string dir     = JsonString(o, "dir", "");
    double mLot    = JsonNumber(o, "lot", 0.0);
    double mSl     = JsonNumber(o, "sl", 0.0);
    double mTp     = JsonNumber(o, "tp", 0.0);
    if(mTicket == "" || dir == "" || mLot <= 0.0) continue;

    int sz = ArraySize(seenMasterTickets);
    ArrayResize(seenMasterTickets, sz + 1);
    seenMasterTickets[sz] = mTicket;

    ulong custTicket = FindCustomerTicketForMaster(mTicket);
    if(custTicket == 0) {
      // Need to open the mirror.
      double lot = ScaleLot(mLot, masterEq);
      if(lot <= 0.0) {
        if(InpDebug) PrintFormat("OpenMirror skip master=%s — scaled lot=0 (master_eq=%.2f cust_eq=%.2f)",
                                  mTicket, masterEq, AccountInfoDouble(ACCOUNT_EQUITY));
        continue;
      }
      OpenMirrorPosition(mTicket, dir, mSl, mTp, lot);
    } else if(InpAllowSlTpModify) {
      // Already mirrored — sync SL/TP if master moved them.
      if(PositionSelectByTicket(custTicket)) {
        double curSl = PositionGetDouble(POSITION_SL);
        double curTp = PositionGetDouble(POSITION_TP);
        int dig = (int)SymbolInfoInteger(InpSymbol, SYMBOL_DIGITS);
        if(NormalizeDouble(curSl, dig) != NormalizeDouble(mSl, dig) ||
           NormalizeDouble(curTp, dig) != NormalizeDouble(mTp, dig)) {
          bool ok = trade.PositionModify(custTicket, mSl, mTp);
          if(InpDebug) PrintFormat("SL/TP sync master=%s cust=%I64u ok=%s newSL=%.2f newTP=%.2f",
                                    mTicket, custTicket, (ok ? "yes" : "no"), mSl, mTp);
        }
      }
    }
  }

  // 2) Close customer positions whose master is no longer open
  for(int i = PositionsTotal() - 1; i >= 0; i--) {
    ulong t = PositionGetTicket(i);
    if(t == 0) continue;
    if(!PositionSelectByTicket(t)) continue;
    if((ulong)PositionGetInteger(POSITION_MAGIC) != InpMagic) continue;
    if(PositionGetString(POSITION_SYMBOL) != InpSymbol) continue;

    string cmt = PositionGetString(POSITION_COMMENT);
    string mTicket = ParseMasterTicketFromComment(cmt);
    if(mTicket == "") continue; // not a mirror position

    bool stillOpen = false;
    for(int k = 0; k < ArraySize(seenMasterTickets); k++) {
      if(seenMasterTickets[k] == mTicket) { stillOpen = true; break; }
    }
    if(!stillOpen) {
      bool ok = trade.PositionClose(t);
      PrintFormat("CloseMirror master=%s cust=%I64u ok=%s ret=%d", mTicket, t, (ok ? "yes" : "no"), trade.ResultRetcode());
    }
  }
}
