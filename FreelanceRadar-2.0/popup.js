document.addEventListener('DOMContentLoaded', () => {
  const el = (id) => document.getElementById(id);

  const telegramIdInput = el('telegramId');
  const telegramTokenInput = el('telegramToken');
  const geminiKeyInput = el('geminiKey');
  const minPriceInput = el('minPrice');
  const maxPriceInput = el('maxPrice');
  const keywordsInput = el('keywords');
  const monitorToggle = el('monitorToggle');
  const autoOpenToggle = el('autoOpenToggle');
  const saveBtn = el('saveBtn');
  const runNowBtn = el('runNowBtn');
  const resetBtn = el('resetBtn');
  const clearLogsBtn = el('clearLogsBtn');
  const saveStatus = el('saveStatus');

  const defaultKeywords = "javascript, html, css, сайт под ключ, telegram, бот, верстка, js, wordpress";

  // ---- tabs ----
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      el(`panel-${btn.dataset.tab}`).classList.add('active');
    });
  });

  // ---- load settings (supports both the new `settings` object and legacy flat keys) ----
  chrome.storage.local.get(['settings', 'telegramId', 'geminiKey', 'minPrice', 'maxPrice', 'keywords', 'isMonitoring'], (data) => {
    const s = data.settings || {};
    telegramIdInput.value = s.telegramId ?? data.telegramId ?? '';
    telegramTokenInput.value = s.telegramToken ?? '';
    geminiKeyInput.value = s.geminiKey ?? data.geminiKey ?? '';
    minPriceInput.value = s.minPrice ?? data.minPrice ?? '';
    maxPriceInput.value = s.maxPrice ?? data.maxPrice ?? '';
    keywordsInput.value = s.keywords ?? data.keywords ?? defaultKeywords;
    monitorToggle.checked = (s.isMonitoring ?? data.isMonitoring) !== false;
    autoOpenToggle.checked = s.autoOpenTabs !== false;
  });

  saveBtn.addEventListener('click', () => {
    const settings = {
      telegramId: telegramIdInput.value.trim(),
      telegramToken: telegramTokenInput.value.trim(),
      geminiKey: geminiKeyInput.value.trim(),
      minPrice: minPriceInput.value ? parseInt(minPriceInput.value, 10) : 0,
      maxPrice: maxPriceInput.value ? parseInt(maxPriceInput.value, 10) : 0,
      keywords: keywordsInput.value.trim(),
      isMonitoring: monitorToggle.checked,
      autoOpenTabs: autoOpenToggle.checked,
    };
    chrome.storage.local.set({ settings }, () => {
      saveStatus.innerText = "Настройки сохранены ✓";
      setTimeout(() => { saveStatus.innerText = ""; }, 2000);
    });
  });

  runNowBtn.addEventListener('click', () => {
    saveStatus.innerText = "Проверяю биржи…";
    chrome.runtime.sendMessage({ action: 'RUN_CHECK_NOW' }, () => {
      saveStatus.innerText = "Проверка запущена ✓";
      setTimeout(() => { saveStatus.innerText = ""; refreshAll(); }, 1500);
    });
  });

  resetBtn.addEventListener('click', () => {
    chrome.storage.local.set({ orderRecords: {}, sentOrders: [], pendingTelegram: [] }, () => {
      chrome.runtime.sendMessage({ action: "CLEAR_HISTORY" });
      saveStatus.innerText = "История очищена ✓";
      setTimeout(() => { saveStatus.innerText = ""; }, 2000);
    });
  });

  clearLogsBtn.addEventListener('click', () => {
    chrome.storage.local.set({ logs: [] }, refreshLogs);
  });

  // ---- live panels ----
  function formatTime(ts) {
    const d = new Date(ts);
    return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function refreshStats() {
    chrome.storage.local.get(['stats', 'settings'], (data) => {
      const s = data.stats || {};
      el('statScanned').innerText = s.scanned || 0;
      el('statMatched').innerText = s.matched || 0;
      el('statSent').innerText = s.sent || 0;
      el('statFailed').innerText = s.failed || 0;

      const monitoring = (data.settings || {}).isMonitoring !== false;
      const dot = el('monitorDot');
      dot.className = 'dot ' + (monitoring ? 'on' : 'off');
      el('statusText').innerText = monitoring ? 'мониторинг активен' : 'мониторинг выключен';
    });
  }

  function refreshLogs() {
    chrome.storage.local.get(['logs'], (data) => {
      const logs = (data.logs || []).slice(-40).reverse();
      const list = el('logList');
      if (logs.length === 0) {
        list.innerHTML = '<div class="empty-hint">Пока нет событий</div>';
        return;
      }
      list.innerHTML = logs.map((entry) => `
        <div class="log-row ${entry.level}">
          <span class="log-time">${formatTime(entry.ts)}</span>
          <span class="log-msg">[${entry.source}] ${escapeHtml(entry.msg)}</span>
        </div>
      `).join('');
    });
  }

  function badge(component) {
    if (!component) return '<span class="health-badge unknown">—</span>';
    return component.ok
      ? '<span class="health-badge ok">ONLINE</span>'
      : '<span class="health-badge bad">ERROR</span>';
  }

  function refreshSystem() {
    chrome.storage.local.get(['systemStatus', 'pendingTelegram'], (data) => {
      const st = data.systemStatus || {};
      document.getElementById('healthParser').className = 'health-badge ' + (st.parser ? (st.parser.ok ? 'ok' : 'bad') : 'unknown');
      document.getElementById('healthParser').innerText = st.parser ? (st.parser.ok ? 'ONLINE' : 'ERROR') : '—';
      document.getElementById('healthAi').className = 'health-badge ' + (st.ai ? (st.ai.ok ? 'ok' : 'bad') : 'unknown');
      document.getElementById('healthAi').innerText = st.ai ? (st.ai.ok ? 'ONLINE' : 'ERROR') : '—';
      document.getElementById('healthTelegram').className = 'health-badge ' + (st.telegram ? (st.telegram.ok ? 'ok' : 'bad') : 'unknown');
      document.getElementById('healthTelegram').innerText = st.telegram ? (st.telegram.ok ? 'ONLINE' : 'ERROR') : '—';
      el('pendingCount').innerText = (data.pendingTelegram || []).length;
    });
  }

  function escapeHtml(str) {
    if (!str) return '';
    return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function refreshAll() {
    refreshStats();
    refreshLogs();
    refreshSystem();
  }

  refreshAll();
  const intervalId = setInterval(refreshAll, 3000);
  window.addEventListener('unload', () => clearInterval(intervalId));
});
