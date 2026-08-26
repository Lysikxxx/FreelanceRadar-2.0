console.log("[Радар] Скрипт-парсер Kwork активен.");

// Kwork's listing lazily renders cards as you scroll. A single querySelectorAll
// right after page load only sees whatever is already in the viewport, so a
// few auto-scroll passes are done first to force the rest of the cards to
// mount before we parse — this is one of the main reasons orders were being
// missed.
function autoScrollToLoad(times = 4, delay = 450) {
  return new Promise((resolve) => {
    let i = 0;
    const step = () => {
      window.scrollTo(0, document.body.scrollHeight);
      i++;
      if (i >= times) {
        window.scrollTo(0, 0);
        setTimeout(resolve, 200);
      } else {
        setTimeout(step, delay);
      }
    };
    step();
  });
}

function parseKworkOrders() {
  const orderElements = document.querySelectorAll('.wants-card, .want-card, [class*="wants-card"]');
  const ordersMap = new Map();

  orderElements.forEach(element => {
    const titleElement = element.querySelector('.want-card__header-title a, [class*="header-title"] a, [class*="title"] a, h1 a, h2 a, h3 a');
    const descriptionElement = element.querySelector('.want-card__description-text, .breakwords, [class*="description"]');
    const priceElement = element.querySelector('.want-card__price, [class*="price"]');

    if (titleElement && titleElement.innerText.trim()) {
      const titleText = titleElement.innerText.trim();
      const orderUrl = titleElement.href || window.location.href;

      const uniqueKey = orderUrl.includes('/projects/')
        ? orderUrl.split('/projects/')[1].split('/')[0]
        : titleText;

      if (!ordersMap.has(uniqueKey)) {
        let descriptionText = "";
        if (descriptionElement) {
          descriptionText = (descriptionElement.textContent || descriptionElement.innerText)
            .replace(/Показать полностью|Скрыть/gi, '')
            .replace(/\s+/g, ' ')
            .trim();
        }

        const rawPrice = priceElement ? priceElement.innerText.replace(/Желаемый бюджет:\s*до/i, '').trim() : "Бюджет не указан";

        ordersMap.set(uniqueKey, {
          title: titleText,
          description: descriptionText || titleText,
          price: rawPrice,
          url: orderUrl
        });
      }
    }
  });

  return Array.from(ordersMap.values());
}

if (window.location.href.includes('/projects/') || window.location.href.includes('/view/')) {
  chrome.storage.local.get(['lastAiResponse'], (data) => {
    if (data.lastAiResponse) {
      setTimeout(() => {
        const responseInput = document.querySelector('textarea.js-project-response-text, textarea[name="comment"], textarea');
        if (responseInput && !responseInput.value) {
          responseInput.value = data.lastAiResponse;
          responseInput.dispatchEvent(new Event('input', { bubbles: true }));
          console.log("[Радар] ИИ-отклик автоматически подставлен в поле ввода!");
        }
      }, 1500);
    }
  });
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === "getOrders") {
    (async () => {
      await autoScrollToLoad();
      const orders = parseKworkOrders();
      sendResponse({ orders });
    })();
    return true; // keep the message channel open for the async response above
  }
  return false;
});
