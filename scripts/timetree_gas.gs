/**
 * TimeTree 共用日曆即時同步 API (Google Apps Script)
 * 部署方式：
 * 1. 前往 https://script.google.com/ 點「新專案」
 * 2. 將本程式碼全部貼上，並填入下方您的 TIMETREE_EMAIL 與 TIMETREE_PASSWORD
 * 3. 點右上角「部署」➔「新增部署作業」➔ 類型選「網頁應用程式」
 *    - 執行身分：我
 *    - 誰可以存取：所有人
 * 4. 複製產生的網頁應用程式網址 (結尾為 /exec)，貼到倒數看板「💜 另一半」分頁的「⚙️ 設定」即可！
 */

const CONFIG = {
  TIMETREE_EMAIL: "在這裡填入您的TimeTree信箱",
  TIMETREE_PASSWORD: "在這裡填入您的TimeTree密碼",
  CALENDAR_CODE: "nEkHXNTZ_XIx",
  ACCESS_KEY: "0310"
};

const TT_API_BASE = "https://timetreeapp.com/api/v1";
const TT_USER_AGENT = "web/2.1.0/en";

function doGet(e) {
  try {
    const reqKey = (e && e.parameter && e.parameter.key) ? String(e.parameter.key) : "";
    if (reqKey !== CONFIG.ACCESS_KEY) {
      return jsonResponse({ status: "error", message: "Unauthorized" });
    }

    const forceRelogin = (e && e.parameter && e.parameter.force === "1");
    const result = fetchTimeTreeSharedEvents(forceRelogin);
    return jsonResponse(result);
  } catch (err) {
    return jsonResponse({ status: "error", message: String(err && err.message ? err.message : err) });
  }
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function loginTimeTree() {
  const url = TT_API_BASE + "/auth/email/signin";
  const uuid = Utilities.getUuid().replace(/-/g, "");
  const payload = {
    uid: CONFIG.TIMETREE_EMAIL,
    password: CONFIG.TIMETREE_PASSWORD,
    uuid: uuid
  };

  const res = UrlFetchApp.fetch(url, {
    method: "put",
    contentType: "application/json",
    headers: { "X-Timetreea": TT_USER_AGENT },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });

  if (res.getResponseCode() !== 200) {
    throw new Error("TimeTree 登入失敗 (HTTP " + res.getResponseCode() + "): " + res.getContentText());
  }

  const allHeaders = res.getAllHeaders();
  let setCookies = allHeaders["Set-Cookie"] || allHeaders["set-cookie"] || [];
  if (!Array.isArray(setCookies)) setCookies = [setCookies];

  for (let i = 0; i < setCookies.length; i++) {
    const match = String(setCookies[i]).match(/_session_id=([^;]+)/);
    if (match && match[1]) {
      return match[1];
    }
  }
  throw new Error("無法取得 TimeTree _session_id Cookie");
}

function getSessionId(forceRelogin) {
  const cache = CacheService.getScriptCache();
  if (!forceRelogin) {
    const cached = cache.get("tt_session_id");
    if (cached) return cached;
  }
  const sessionId = loginTimeTree();
  cache.put("tt_session_id", sessionId, 3600); // 快取 1 小時避免頻繁登入被限流
  return sessionId;
}

function ttGet(path, sessionId) {
  const res = UrlFetchApp.fetch(TT_API_BASE + path, {
    method: "get",
    headers: {
      "Content-Type": "application/json",
      "X-Timetreea": TT_USER_AGENT,
      "Cookie": "_session_id=" + sessionId
    },
    muteHttpExceptions: true
  });
  return res;
}

function fetchTimeTreeSharedEvents(forceRelogin) {
  let sessionId = getSessionId(forceRelogin);

  // 1. 取得日曆清單（若 session 過期則自動重登一次）
  let metaRes = ttGet("/calendars?since=0", sessionId);
  if (metaRes.getResponseCode() === 401 || metaRes.getResponseCode() === 403) {
    sessionId = getSessionId(true);
    metaRes = ttGet("/calendars?since=0", sessionId);
  }
  if (metaRes.getResponseCode() !== 200) {
    throw new Error("讀取日曆清單失敗 (HTTP " + metaRes.getResponseCode() + ")");
  }

  const metaJson = JSON.parse(metaRes.getContentText());
  const calendars = (metaJson.calendars || []).filter(c => !c.deactivated_at);
  const target = calendars.find(c => c.alias_code === CONFIG.CALENDAR_CODE) || calendars[0];
  if (!target) {
    throw new Error("找不到代碼為 " + CONFIG.CALENDAR_CODE + " 的日曆");
  }

  // 2. 分頁抓取所有事件
  let allRaw = [];
  let since = 0;
  for (let page = 0; page < 15; page++) {
    const evRes = ttGet("/calendar/" + target.id + "/events/sync?since=" + since, sessionId);
    if (evRes.getResponseCode() !== 200) break;
    const evJson = JSON.parse(evRes.getContentText());
    if (Array.isArray(evJson.events)) {
      allRaw = allRaw.concat(evJson.events);
    }
    if (!evJson.chunk || !evJson.since) break;
    since = evJson.since;
  }

  // 3. 整理最近 30 天至未來所有有效行程
  const nowMs = Date.now();
  const cutoffMs = nowMs - (30 * 24 * 60 * 60 * 1000);
  const seenIds = {};
  const events = [];

  allRaw.forEach(ev => {
    if (!ev || ev.deleted_at || !ev.start_at) return;
    const id = String(ev.id || ev.uuid || ("tt_" + ev.start_at));
    if (seenIds[id]) return;
    seenIds[id] = true;

    const startMs = Number(ev.start_at);
    const endMs = Number(ev.end_at || ev.start_at);
    if (endMs < cutoffMs) return;

    const allDay = Boolean(ev.all_day);
    const startIso = formatTaipeiIso(startMs, allDay);
    const endIso = allDay
      ? formatTaipeiIso(endMs + 24 * 60 * 60 * 1000, true)
      : formatTaipeiIso(endMs, false);

    events.push({
      id: id,
      title: String(ev.title || "(無標題)").trim(),
      startDate: startIso,
      endDate: endIso,
      allDay: allDay,
      dateString: buildDateString(startMs, endMs, allDay),
      location: String(ev.location || "").trim(),
      note: String(ev.note || "").trim()
    });
  });

  events.sort((a, b) => a.startDate.localeCompare(b.startDate));

  return {
    status: "success",
    updatedAt: Utilities.formatDate(new Date(), "GMT+8", "yyyy/MM/dd HH:mm"),
    calendarName: target.name || "共用日曆",
    count: events.length,
    events: events
  };
}

function formatTaipeiIso(ms, allDay) {
  const d = new Date(ms);
  if (allDay) {
    return Utilities.formatDate(d, "GMT+8", "yyyy-MM-dd") + "T00:00:00";
  }
  return Utilities.formatDate(d, "GMT+8", "yyyy-MM-dd'T'HH:mm:ss");
}

function buildDateString(startMs, endMs, allDay) {
  const wdMap = ["日", "一", "二", "三", "四", "五", "六"];
  const sDate = new Date(startMs);
  const eDate = new Date(endMs || startMs);
  const sDay = Utilities.formatDate(sDate, "GMT+8", "yyyy/MM/dd");
  const eDay = Utilities.formatDate(eDate, "GMT+8", "yyyy/MM/dd");
  const eMd = Utilities.formatDate(eDate, "GMT+8", "MM/dd");
  const sWd = wdMap[Number(Utilities.formatDate(sDate, "GMT+8", "u")) % 7];

  if (allDay) {
    if (eDay > sDay) return sDay + " – " + eMd + " (跨日)";
    return sDay + " (" + sWd + ")";
  }
  const sHm = Utilities.formatDate(sDate, "GMT+8", "HH:mm");
  const eHm = Utilities.formatDate(eDate, "GMT+8", "HH:mm");
  if (eDay > sDay) return sDay + " (" + sWd + ") " + sHm + " – " + eMd + " " + eHm;
  if (endMs > startMs) return sDay + " (" + sWd + ") " + sHm + "–" + eHm;
  return sDay + " (" + sWd + ") " + sHm;
}
