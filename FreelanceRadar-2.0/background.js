// ============================================================================
// FreelanceRadar — background.js (service worker)
// Pipeline: DISCOVERED -> NORMALIZED -> DEDUPED -> FILTERED -> AI -> TELEGRAM
// State (orderRecords, pendingTelegram, logs, stats) lives in chrome.storage.local
// so it survives MV3 service-worker restarts — nothing important is kept only
// in memory.
// ============================================================================

const MAX_RECORDS = 500;
const MAX_LOGS = 300;
const MAX_TELEGRAM_RETRIES = 6;
const AI_MODEL_URL = (key) =>
  `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${key}`;

// ---------------------------------------------------------------------------
// Small storage helpers (promisified)
// ---------------------------------------------------------------------------
function storageGet(keys) {
  return new Promise((resolve) => chrome.storage.local.get(keys, resolve));
}
function storageSet(obj) {
  return new Promise((resolve) => chrome.storage.local.set(obj, resolve));
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Logging — structured, capped, never contains secrets
// ---------------------------------------------------------------------------
async function log(level, source, op, msg) {
  const entry = { ts: Date.now(), level, source, op, msg: String(msg).slice(0, 500) };
  const prefix = { info: 'ℹ️', warn: '⚠️', error: '❌' }[level] || 'ℹ️';
  console.log(`[Радар] ${prefix} [${source}/${op}] ${entry.msg}`);
  const { logs = [] } = await storageGet(['logs']);
  logs.push(entry);
  while (logs.length > MAX_LOGS) logs.shift();
  await storageSet({ logs });
}

// ---------------------------------------------------------------------------
// Diagnostics counters (reset daily, kept for the popup "System" tab)
// ---------------------------------------------------------------------------
function todayKey() {
  return new Date().toISOString().slice(0, 10);
}
async function bumpStat(field, by = 1) {
  const { stats = {} } = await storageGet(['stats']);
  const today = todayKey();
  const base = stats.date === today
    ? stats
    : { date: today, scanned: 0, matched: 0, aiOk: 0, aiFailed: 0, sent: 0, failed: 0 };
  base[field] = (base[field] || 0) + by;
  await storageSet({ stats: base });
}
async function markSystemStatus(component, ok, errorMsg) {
  const { systemStatus = {} } = await storageGet(['systemStatus']);
  systemStatus[component] = {
    ok,
    lastCheck: Date.now(),
    lastError: ok ? systemStatus[component]?.lastError : errorMsg || 'unknown error',
  };
  await storageSet({ systemStatus });
}

// ---------------------------------------------------------------------------
// Order records — the single source of truth per order, keyed by id
// ---------------------------------------------------------------------------
async function getRecords() {
  const { orderRecords = {} } = await storageGet(['orderRecords']);
  return orderRecords;
}
async function saveRecords(records) {
  const ids = Object.keys(records);
  if (ids.length > MAX_RECORDS) {
    // Trim oldest *finished* records first (never drop something still pending)
    const finished = ids
      .filter((id) => ['TELEGRAM_SENT', 'TELEGRAM_FAILED', 'FILTERED_OUT'].includes(records[id].status))
      .sort((a, b) => (records[a].discoveredAt || 0) - (records[b].discoveredAt || 0));
    const overflow = ids.length - MAX_RECORDS;
    for (let i = 0; i < overflow && i < finished.length; i++) delete records[finished[i]];
  }
  await storageSet({ orderRecords: records });
}

// One-time migration from the old flat `sentOrders` id array so upgrading
// users don't lose their dedup history.
async function migrateLegacyIfNeeded() {
  const { sentOrders, orderRecords, migratedV2 } = await storageGet(['sentOrders', 'orderRecords', 'migratedV2']);
  if (migratedV2) return;
  const records = orderRecords || {};
  if (Array.isArray(sentOrders)) {
    for (const id of sentOrders) {
      if (!records[id]) {
        records[id] = { id, status: 'TELEGRAM_SENT', discoveredAt: Date.now(), legacy: true };
      }
    }
  }
  await storageSet({ orderRecords: records, migratedV2: true });
}

// ---------------------------------------------------------------------------
// Parsing helpers
// ---------------------------------------------------------------------------
function parsePrice(priceStr) {
  if (!priceStr) return 0;
  const match = priceStr.replace(/\s/g, '').match(/\d+/);
  return match ? parseInt(match[0], 10) : 0;
}

function escapeHtml(str) {
  if (!str) return '';
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function generateOrderId(url, title, sourcePrefix) {
  if (url) {
    const match = url.match(/(\d+)/g);
    if (match) return `${sourcePrefix}_${match.join('_')}`;
  }
  const cleanTitle = (title || '').toLowerCase().replace(/\s+/g, '').slice(0, 60);
  return `${sourcePrefix}_${btoa(unescape(encodeURIComponent(cleanTitle)))}`;
}

function getKeywordsList(rawKeywords) {
  if (!rawKeywords) return ['javascript', 'html', 'css', 'сайт', 'telegram', 'бот', 'верстка', 'js', 'wordpress'];
  const list = Array.isArray(rawKeywords) ? rawKeywords : String(rawKeywords).split(/[,;\n]+/);
  return list.map((k) => k.trim().toLowerCase()).filter((k) => k.length > 0);
}

// FIX: the previous character class was `[^a-zA-яa-zA-Z0-9]`, i.e. a Latin
// "A"-to-Cyrillic-"я" range that accidentally swallows a huge unrelated
// block of code points. Cyrillic letters now have their own explicit range.
function matchKeywordInText(text, keyword) {
  if (!text || !keyword) return false;
  const cleanKeyword = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(`(?:^|[^а-яёА-ЯЁa-zA-Z0-9])${cleanKeyword}(?:$|[^а-яёА-ЯЁa-zA-Z0-9])`, 'i');
  return regex.test(text);
}

function backoffMs(attempt) {
  const base = Math.min(60000 * Math.pow(2, attempt), 30 * 60000); // 1m,2m,4m... capped at 30m
  return base + Math.floor(Math.random() * 5000);
}

// ---------------------------------------------------------------------------
// Init / alarms
// ---------------------------------------------------------------------------
let isCheckBusy = false;

chrome.runtime.onInstalled.addListener(async () => {
  await migrateLegacyIfNeeded();
  await log('info', 'system', 'startup', 'Расширение установлено/обновлено');
  chrome.alarms.create('checkOrdersAlarm', { periodInMinutes: 2 });
  chrome.alarms.create('telegramRetryAlarm', { periodInMinutes: 1 });
  runFullCheck();
});

chrome.runtime.onStartup.addListener(async () => {
  await migrateLegacyIfNeeded();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'checkOrdersAlarm') {
    runFullCheck();
  } else if (alarm.name === 'telegramRetryAlarm') {
    flushPendingTelegram();
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === 'NEW_ORDERS_DETECTED') {
    processOrdersList(message.data, 'Freelance.ru');
  }
  if (message.action === 'CLEAR_HISTORY') {
    storageSet({ orderRecords: {}, sentOrders: [], pendingTelegram: [] }).then(() => {
      log('info', 'system', 'reset', 'История заказов сброшена пользователем');
    });
  }
  if (message.action === 'RUN_CHECK_NOW') {
    runFullCheck().then(() => sendResponse({ ok: true }));
    return true; // async response
  }
});

// ---------------------------------------------------------------------------
// Tab discovery — waits for real page-load instead of a blind setTimeout,
// and can auto-open the marketplace tab if the user closed it, so monitoring
// doesn't silently stop just because no tab is open.
// ---------------------------------------------------------------------------
async function findTab(urlPattern) {
  const tabs = await chrome.tabs.query({ url: urlPattern });
  return tabs && tabs.length > 0 ? tabs[0] : null;
}

async function maybeAutoOpenTab(rootUrl, sourceName) {
  const { settings = {} } = await storageGet(['settings']);
  if (settings.autoOpenTabs === false) {
    await log('warn', 'parser', 'tab_missing', `Вкладка ${sourceName} не найдена, автооткрытие выключено в настройках`);
    return;
  }
  await log('warn', 'parser', 'tab_autoopen', `Вкладка ${sourceName} не найдена — открываю в фоне`);
  chrome.tabs.create({ url: rootUrl, active: false });
  // Intentionally don't wait for it here — it will be picked up on the next
  // alarm tick once it has actually finished loading.
}

function reloadTabAndWaitComplete(tabId, maxWaitMs = 15000) {
  return new Promise((resolve) => {
    let settled = false;
    const listener = (updatedTabId, info) => {
      if (updatedTabId === tabId && info.status === 'complete') {
        settled = true;
        chrome.tabs.onUpdated.removeListener(listener);
        setTimeout(resolve, 1200); // small grace period for client-side render
      }
    };
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.reload(tabId, {}, () => {
      if (chrome.runtime.lastError) { /* tab may have been closed mid-reload — timeout below handles it */ }
    });
    setTimeout(() => {
      if (!settled) {
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }, maxWaitMs);
  });
}

// Content script may not have re-registered its listener the instant the
// page reports "complete", so retry a couple of times instead of a single
// fire-and-hope sendMessage.
async function requestOrdersFromTab(tabId, attempts = 3, delayMs = 1200) {
  for (let i = 0; i < attempts; i++) {
    try {
      const response = await chrome.tabs.sendMessage(tabId, { action: 'getOrders' });
      if (response && response.orders) return response.orders;
    } catch (e) {
      // content script not ready yet — retry
    }
    await sleep(delayMs);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Per-source checks
// ---------------------------------------------------------------------------
async function checkKwork() {
  const tab = await findTab('*://*.kwork.ru/*');
  if (!tab) {
    await maybeAutoOpenTab('https://kwork.ru/projects', 'Kwork');
    return;
  }
  await reloadTabAndWaitComplete(tab.id);
  const orders = await requestOrdersFromTab(tab.id);
  if (!orders) {
    await log('warn', 'parser', 'kwork_empty', 'Не удалось получить заказы с Kwork (страница не ответила)');
    await markSystemStatus('parser', false, 'Kwork не ответил на getOrders');
    return;
  }
  const formatted = orders.map((o) => ({
    id: generateOrderId(o.url, o.title, 'kwork'),
    title: o.title,
    description: o.description,
    price: o.price,
    url: o.url,
    source: 'Kwork',
  }));
  await markSystemStatus('parser', true);
  await processOrdersList(formatted, 'Kwork');
}

async function checkFreelanceRu() {
  const tab = await findTab('*://*.freelance.ru/*');
  if (!tab) {
    await maybeAutoOpenTab('https://freelance.ru/tasks', 'Freelance.ru');
    return;
  }
  const orders = await requestOrdersFromTab(tab.id, 2, 800);
  if (!orders) {
    await log('warn', 'parser', 'freelance_empty', 'Вкладка Freelance.ru не ответила — нажми F5 на бирже');
    await markSystemStatus('parser', false, 'Freelance.ru не ответил на getOrders');
    return;
  }
  const formatted = orders.map((o) => ({
    id: generateOrderId(o.url, o.title, 'freelance_ru'),
    title: o.title,
    description: o.description,
    price: o.price,
    url: o.url,
    source: 'Freelance.ru',
  }));
  await markSystemStatus('parser', true);
  await processOrdersList(formatted, 'Freelance.ru');
}

function withTimeout(promise, ms, name) {
  let timerId;
  const timerPromise = new Promise((resolve) => {
    timerId = setTimeout(() => {
      log('warn', 'system', 'timeout', `${name} остановлена по таймауту (${ms / 1000}с)`);
      resolve();
    }, ms);
  });
  return Promise.race([promise.then((r) => { clearTimeout(timerId); return r; }), timerPromise]);
}

async function runFullCheck() {
  if (isCheckBusy) return;
  isCheckBusy = true;
  try {
    await migrateLegacyIfNeeded();
    await flushPendingTelegram(); // retry anything still owed to the user first
    await withTimeout(checkKwork(), 60000, 'checkKwork');
    await withTimeout(checkFreelanceRu(), 60000, 'checkFreelanceRu');
  } catch (err) {
    await log('error', 'system', 'run_full_check', err?.message || String(err));
  } finally {
    isCheckBusy = false;
  }
}

// ---------------------------------------------------------------------------
// Core pipeline: NORMALIZED -> DEDUPED -> FILTERED -> AI -> TELEGRAM
// ---------------------------------------------------------------------------
async function processOrdersList(orders, sourceName) {
  const { settings = {} } = await storageGet(['settings']);
  if (settings.isMonitoring === false) return;
  if (!orders || orders.length === 0) return;

  const records = await getRecords();
  const keywordsList = getKeywordsList(settings.keywords);
  const minP = settings.minPrice || 0;
  const maxP = settings.maxPrice || 0;

  for (const order of orders) {
    await bumpStat('scanned');
    if (records[order.id]) continue; // DEDUPED — already seen, whatever its status

    const fullText = (order.title + ' ' + (order.description || '')).toLowerCase();
    const matchedKeywords = keywordsList.filter((k) => matchKeywordInText(fullText, k));
    const orderPriceNum = parsePrice(order.price);
    const passMinPrice = orderPriceNum === 0 || orderPriceNum >= minP;
    const passMaxPrice = maxP === 0 || orderPriceNum === 0 || orderPriceNum <= maxP;
    const isMatch = matchedKeywords.length > 0 && passMinPrice && passMaxPrice;

    const record = {
      id: order.id,
      source: sourceName,
      title: order.title,
      description: order.description,
      price: order.price,
      url: order.url,
      matchedKeywords,
      discoveredAt: Date.now(),
      status: isMatch ? 'MATCHED' : 'FILTERED_OUT',
    };
    records[order.id] = record;

    if (!isMatch) continue;
    await bumpStat('matched');
    await log('info', 'parser', 'match', `"${order.title}" (${order.price}) — ${sourceName}`);

    // --- AI ---
    let aiResult = { score: null, response: null };
    if (settings.geminiKey) {
      record.status = 'AI_PENDING';
      aiResult = await generateAIResult(order.title, order.description, settings.geminiKey);
    }
    if (aiResult.response) {
      record.status = 'AI_DONE';
      record.aiScore = aiResult.score;
      record.aiResponse = aiResult.response;
      await bumpStat('aiOk');
      await markSystemStatus('ai', true);
    } else {
      record.status = 'AI_FAILED';
      record.aiResponse = settings.geminiKey
        ? '⚠️ ИИ не смог сгенерировать отклик для этого заказа. Откройте заказ и напишите отклик вручную.'
        : '⚠️ Укажите Gemini API Key в настройках, чтобы получать готовые AI-отклики.';
      await bumpStat('aiFailed');
      await markSystemStatus('ai', false, 'Gemini не вернул валидный ответ');
    }
    chrome.storage.local.set({ lastAiResponse: record.aiResponse });

    // --- Telegram (first attempt now; queued+retried on failure) ---
    record.status = 'TELEGRAM_QUEUED';
    await saveRecords(records);
    const ok = await attemptTelegramSend(record);
    if (ok) {
      record.status = 'TELEGRAM_SENT';
      record.sentAt = Date.now();
      await bumpStat('sent');
      await markSystemStatus('telegram', true);
      await log('info', 'telegram', 'sent', `Отправлено: "${order.title}"`);
    } else {
      record.retryCount = 0;
      record.nextRetryAt = Date.now() + backoffMs(0);
      const { pendingTelegram = [] } = await storageGet(['pendingTelegram']);
      pendingTelegram.push(record.id);
      await storageSet({ pendingTelegram });
      await markSystemStatus('telegram', false, 'Telegram API недоступен или вернул ошибку');
      await log('warn', 'telegram', 'queued_for_retry', `"${order.title}" — будет повторена отправка`);
    }
    records[order.id] = record;
    await saveRecords(records);
    await sleep(3000); // gentle pacing so we don't hammer Gemini/Telegram back-to-back
  }

  await saveRecords(records);
}

// ---------------------------------------------------------------------------
// Retry queue — runs every minute AND at the start of every full check, so a
// Telegram outage never silently loses a matched order.
// ---------------------------------------------------------------------------
async function flushPendingTelegram() {
  const { pendingTelegram = [] } = await storageGet(['pendingTelegram']);
  if (!pendingTelegram.length) return;
  const records = await getRecords();
  const now = Date.now();
  const stillPending = [];

  for (const id of pendingTelegram) {
    const record = records[id];
    if (!record) continue; // record was pruned/cleared — nothing to retry
    if (record.nextRetryAt && record.nextRetryAt > now) {
      stillPending.push(id);
      continue;
    }
    const ok = await attemptTelegramSend(record);
    if (ok) {
      record.status = 'TELEGRAM_SENT';
      record.sentAt = Date.now();
      await bumpStat('sent');
      await markSystemStatus('telegram', true);
      await log('info', 'telegram', 'retry_success', `Доставлено повторной попыткой: "${record.title}"`);
    } else {
      record.retryCount = (record.retryCount || 0) + 1;
      if (record.retryCount >= MAX_TELEGRAM_RETRIES) {
        record.status = 'TELEGRAM_FAILED';
        await bumpStat('failed');
        await log('error', 'telegram', 'retry_exhausted', `Не удалось доставить "${record.title}" после ${record.retryCount} попыток`);
      } else {
        record.nextRetryAt = now + backoffMs(record.retryCount);
        stillPending.push(id);
        await log('warn', 'telegram', 'retry_scheduled', `Повтор №${record.retryCount} для "${record.title}"`);
      }
    }
    records[id] = record;
  }

  await saveRecords(records);
  await storageSet({ pendingTelegram: stillPending });
}

// ---------------------------------------------------------------------------
// AI — asks Gemini for a small structured JSON payload; falls back cleanly
// (never throws into the caller) if the model returns malformed output.
// ---------------------------------------------------------------------------
async function generateAIResult(title, description, apiKey) {
  const prompt = `Ты — профессиональный веб-разработчик, откликающийся на фриланс-заказы.
Заголовок: "${title}"
ТЗ: "${description}"

Верни ОТВЕТ СТРОГО В ФОРМАТЕ JSON, без markdown-разметки и пояснений, вида:
{"score": <целое число 0-100, насколько заказ подходит веб-разработчику>, "response": "<текст отклика заказчику: поздоровайся, покажи понимание задачи, предложи решение, заверши вопросом по проекту, 4-5 предложений, живо, не шаблонно, не придумывай факты о себе>"}`;

  try {
    const res = await fetch(AI_MODEL_URL(apiKey), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
    });

    if (!res.ok) {
      await log('error', 'ai', 'http_error', `Gemini вернул ${res.status}`);
      return { score: null, response: null };
    }

    const data = await res.json();
    const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!rawText) return { score: null, response: null };

    const cleaned = rawText.trim().replace(/^```json/i, '').replace(/^```/, '').replace(/```$/, '').trim();
    try {
      const parsed = JSON.parse(cleaned);
      if (parsed && typeof parsed.response === 'string' && parsed.response.trim()) {
        const score = Number.isFinite(parsed.score) ? Math.max(0, Math.min(100, Math.round(parsed.score))) : null;
        return { score, response: parsed.response.trim() };
      }
    } catch (parseErr) {
      // Model didn't return clean JSON — fall back to using the raw text as
      // the response rather than losing the generation entirely.
      await log('warn', 'ai', 'json_parse_fallback', 'Gemini вернул не-JSON, использую как обычный текст');
      return { score: null, response: rawText.trim() };
    }
    return { score: null, response: null };
  } catch (err) {
    await log('error', 'ai', 'network_error', err?.message || String(err));
    return { score: null, response: null };
  }
}

// ---------------------------------------------------------------------------
// Telegram — single attempt, boolean result. Retry/backoff lives in the
// caller (processOrdersList / flushPendingTelegram) so both the first try
// and every retry share one code path.
// ---------------------------------------------------------------------------
async function attemptTelegramSend(record) {
  const { settings = {} } = await storageGet(['settings']);
  const token = settings.telegramToken;
  const chatId = settings.telegramId;
  if (!token || !chatId) {
    await log('error', 'telegram', 'not_configured', 'Не задан Telegram Bot Token или Chat ID в настройках');
    return false;
  }

  const rawDesc = record.description || 'Без описания';
  const formattedDesc = rawDesc.length > 2500 ? rawDesc.slice(0, 2500) + '...' : rawDesc;
  const scoreLine = Number.isFinite(record.aiScore) ? `🎯 <b>Оценка ИИ:</b> ${record.aiScore}/100\n` : '';

  const messageText =
    `🎯 <b>НАЙДЕН НОВЫЙ ЗАКАЗ (${record.source.toUpperCase()})!</b>\n\n` +
    `📋 <b>Название:</b> ${escapeHtml(record.title)}\n` +
    `💰 <b>Бюджет:</b> ${escapeHtml(record.price)}\n` +
    scoreLine + `\n` +
    `📝 <b>ТЗ заказа:</b>\n${escapeHtml(formattedDesc)}\n\n` +
    `🤖 <b>ИИ-ОТКЛИК (нажми, чтобы скопировать):</b>\n` +
    `<code>${escapeHtml(record.aiResponse || 'Нет отклика')}</code>`;

  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: messageText,
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [[{ text: `🚀 Открыть заказ на ${record.source}`, url: record.url }]] },
      }),
    });
    const data = await res.json().catch(() => null);
    if (res.ok && data && data.ok) return true;
    const errDesc = data?.description || `HTTP ${res.status}`;
    await log('error', 'telegram', 'api_error', errDesc);
    return false;
  } catch (err) {
    await log('error', 'telegram', 'network_error', err?.message || String(err));
    return false;
  }
}
