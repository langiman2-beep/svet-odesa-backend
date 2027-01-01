const { notifyScheduleChanges } = require("./push");
const DTEK_URL = "https://www.dtek-oem.com.ua/ua/shutdowns";
const GITHUB_URL =
  "https://raw.githubusercontent.com/uapowerguardkit/outage-data-ua/main/data/odesa.json";
const FALLBACK_TG_URL = "https://t.me/s/dtek_ua";

const GROUPS = [
  "1.1",
  "1.2",
  "2.1",
  "2.2",
  "3.1",
  "3.2",
  "4.1",
  "4.2",
  "5.1",
  "5.2",
  "6.1",
  "6.2",
];

const ONE_MINUTE = 60 * 1000;
const TEN_MINUTES = 10 * 60 * 1000;
const ONE_HOUR = 60 * 60 * 1000;
const STALE_LIMIT = 3 * 60 * 60 * 1000;
const FETCH_TIMEOUT = 15 * 1000;

let state = {
  data: null,
  source: "none",
  dtekError: null,
  lastSuccessAt: null,
  failCount: 0,
  tgNotice: null,
  tgUpdatedAt: null,
};

let workerStarted = false;

function decodeHtmlEntities(str) {
  return str
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#33;/g, "!")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ");
}

function extractJson(html, marker) {
  const i = html.indexOf(marker);
  if (i === -1) return null;
  const start = html.indexOf("{", i);
  if (start === -1) return null;

  let depth = 0;
  let inStr = false;
  let esc = false;

  for (let j = start; j < html.length; j++) {
    const ch = html[j];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, j + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function parseUpdateMs(str) {
  if (typeof str !== "string") return 0;
  const m = str.trim().match(/^(\d{2})\.(\d{2})\.(\d{4})\s+(\d{2}):(\d{2})$/);
  if (!m) return 0;
  return Date.UTC(
    Number(m[3]),
    Number(m[2]) - 1,
    Number(m[1]),
    Number(m[4]),
    Number(m[5]),
  );
}

function formatKyivDateTime(isoStr) {
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return null;
  const parts = new Intl.DateTimeFormat("uk-UA", {
    timeZone: "Europe/Kyiv",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(d);
  const get = (t) => parts.find((p) => p.type === t)?.value || "00";
  return `${get("day")}.${get("month")}.${get("year")} ${get("hour")}:${get("minute")}`;
}

async function fetchDtekDirect() {
  const res = await fetch(DTEK_URL, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
      "Accept-Language": "uk-UA,uk;q=0.9",
    },
    signal: AbortSignal.timeout(FETCH_TIMEOUT),
  });
  if (!res.ok) throw new Error(`DTEK HTTP ${res.status}`);

  const html = await res.text();
  const fact = extractJson(html, "DisconSchedule.fact");
  if (!fact || typeof fact !== "object" || !fact.data) {
    throw new Error("На странице ДТЭК не найден DisconSchedule.fact");
  }

  const preset = extractJson(html, "DisconSchedule.preset");
  return { fact, preset };
}

async function fetchGithubFallback() {
  const res = await fetch(`${GITHUB_URL}?t=${Date.now()}`, {
    headers: { "Cache-Control": "no-cache" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT),
  });
  if (!res.ok) throw new Error(`GitHub HTTP ${res.status}`);

  const rawJson = await res.json();
  if (!rawJson || typeof rawJson !== "object" || !rawJson.fact) {
    throw new Error("Некорректная структура JSON от GitHub");
  }

  if (!rawJson.fact.update && rawJson.lastUpdated) {
    rawJson.fact.update = formatKyivDateTime(rawJson.lastUpdated);
  }
  return rawJson;
}

async function fetchEmergencyNotice() {
  const res = await fetch(FALLBACK_TG_URL, {
    headers: { "User-Agent": "Mozilla/5.0" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT),
  });
  if (!res.ok) throw new Error(`Telegram HTTP ${res.status}`);

  const html = await res.text();
  const matches = [
    ...html.matchAll(
      /<div class="tgme_widget_message_text[^>]*>([\s\S]*?)<\/div>/g,
    ),
  ];

  const odesaPosts = matches
    .slice(-15)
    .map((m) =>
      decodeHtmlEntities(
        m[1]
          .replace(/<br\s*\/?>/gi, " ")
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")
          .trim(),
      ),
    )
    .filter((text) => /одес|одещ/i.test(text));

  const latest = odesaPosts[odesaPosts.length - 1];
  if (!latest) return null;

  if (
    /скасован|повертаємось до графік|знову зі світлом|графіки діють/i.test(
      latest,
    )
  ) {
    return null;
  }

  if (/екстрені|екстрених|аварійні|аварійних|графіки не діють/i.test(latest)) {
    return "За даними ДТЕК (@dtek_ua): в області діють екстрені відключення, графіки тимчасово не застосовуються.";
  }

  return null;
}

async function refreshTelegramNews() {
  try {
    state.tgNotice = await fetchEmergencyNotice();
    state.tgUpdatedAt = Date.now();
  } catch (tgErr) {
    console.warn(`[DTEK] Telegram недоступен: ${tgErr.message}`);
  }
}

async function runScheduleCycle() {
  // 1. Основной источник — GitHub (uapowerguardkit)
  try {
    const ghData = await fetchGithubFallback();
    const curMs = parseUpdateMs(state.data?.fact?.update);
    const ghMs = parseUpdateMs(ghData.fact?.update);

    if (!state.data || ghMs >= curMs) {
      const prevData = state.data;
      state.data = ghData;
      state.source = "github";
      await notifyScheduleChanges(prevData, state.data, GROUPS);
    } else if (!state.data.preset && ghData.preset) {
      state.data.preset = ghData.preset;
    }

    state.dtekError = null;
    state.lastSuccessAt = Date.now();
    state.failCount = 0;

    await refreshTelegramNews();
    setTimeout(runScheduleCycle, TEN_MINUTES);
    return;
  } catch (ghErr) {
    console.warn(`[DTEK] GitHub не ответил: ${ghErr.message}`);
  }

  // 2. Запасной вариант — прямой ДТЭК (дёргаем, только если лёг GitHub)
  try {
    const dtekData = await fetchDtekDirect();
    if (!dtekData.preset && state.data?.preset) {
      dtekData.preset = state.data.preset;
    }

    const prevData = state.data;
    state.data = dtekData;
    state.source = "dtek";
    state.dtekError = null;
    state.lastSuccessAt = Date.now();
    state.failCount = 0;

    await notifyScheduleChanges(prevData, state.data, GROUPS);

    await refreshTelegramNews();
    setTimeout(runScheduleCycle, TEN_MINUTES);
    return;
  } catch (dtekErr) {
    state.dtekError = dtekErr.message;
    state.failCount += 1;
    console.warn(
      `[DTEK] Сбой обоих источников (${state.failCount}/10): ${dtekErr.message}`,
    );
  }

  if (state.failCount < 10) {
    setTimeout(runScheduleCycle, ONE_MINUTE);
    return;
  }

  await refreshTelegramNews();
  if (state.tgNotice) state.source = "telegram";

  state.failCount = 0;
  setTimeout(runScheduleCycle, ONE_HOUR);
}

function startScheduleWorker() {
  if (workerStarted) return;
  workerStarted = true;
  runScheduleCycle();
}

function parseDayHours(hoursObj) {
  if (!hoursObj || typeof hoursObj !== "object") return null;
  const result = [];
  for (let h = 1; h <= 24; h++) {
    const startHour = String(h - 1).padStart(2, "0");
    const endHour = String(h).padStart(2, "0");
    result.push({
      hour: h,
      time: `${startHour}:00 - ${endHour}:00`,
      status: hoursObj[String(h)] || "unknown",
    });
  }
  return result;
}

function getKyivDateStr(ms) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Kyiv",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(ms));
}

function getScheduleResponse(groupInput = "1.1") {
  const group = GROUPS.includes(groupInput) ? groupInput : "1.1";
  const gpvKey = `GPV${group}`;

  let todaySchedule = null;
  let tomorrowSchedule = null;
  let weekSchedule = null;
  let dtekUpdatedAt = null;
  let hasTodayData = false;

  if (state.data) {
    const fact = state.data.fact;
    if (fact && fact.data && typeof fact.data === "object") {
      dtekUpdatedAt = fact.update || null;
      const timestamps = Object.keys(fact.data)
        .map(Number)
        .filter((n) => !Number.isNaN(n))
        .sort((a, b) => a - b);

      const nowKyivDate = getKyivDateStr(Date.now());
      const matchedTodayTs = timestamps.find(
        (ts) => getKyivDateStr(ts * 1000) === nowKyivDate,
      );

      if (matchedTodayTs) {
        hasTodayData = true;
        if (fact.data[String(matchedTodayTs)]?.[gpvKey]) {
          todaySchedule = parseDayHours(
            fact.data[String(matchedTodayTs)][gpvKey],
          );
        }
        const tomorrowTs = timestamps.find((ts) => ts > matchedTodayTs);
        if (tomorrowTs && fact.data[String(tomorrowTs)]?.[gpvKey]) {
          tomorrowSchedule = parseDayHours(
            fact.data[String(tomorrowTs)][gpvKey],
          );
        }
      }
    }

    const preset = state.data.preset;
    if (preset && preset.data?.[gpvKey]) {
      weekSchedule = {};
      for (let d = 1; d <= 7; d++) {
        weekSchedule[d] = parseDayHours(preset.data[gpvKey][String(d)]);
      }
    }
  }

  const serverStale =
    !state.lastSuccessAt || Date.now() - state.lastSuccessAt > STALE_LIMIT;
  const isStale = serverStale || !hasTodayData;

  let warningMessage = null;
  if (serverStale) {
    warningMessage = "Оновлень тимчасово немає з технічних причин";
  } else if (!hasTodayData) {
    warningMessage = dtekUpdatedAt
      ? `Графік на сьогодні ще не оновлено (останні дані від ${dtekUpdatedAt}). Можливі екстрені відключення або день без графіків.`
      : "Графік на сьогодні ще не опубліковано.";
  }

  return {
    region: "Одеська область",
    selectedGroup: group,
    groups: GROUPS,
    source: state.source,
    dtekError: state.dtekError,
    updatedAt: dtekUpdatedAt,
    dtekUpdatedAt,
    lastSuccessAt: state.lastSuccessAt
      ? new Date(state.lastSuccessAt).toISOString()
      : null,
    tgUpdatedAt: state.tgUpdatedAt
      ? new Date(state.tgUpdatedAt).toISOString()
      : null,
    isStale,
    warningMessage,
    tgNotice: state.tgNotice,
    today: todaySchedule,
    tomorrow: tomorrowSchedule,
    week: weekSchedule,
  };
}

module.exports = { startScheduleWorker, getScheduleResponse };
