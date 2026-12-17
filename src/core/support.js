// Fixed links only. Text from the public goal feed is inserted with textContent.
const BOOSTY_PAGE = 'https://boosty.to/sentryward';
const SUPPORT_LINKS = [
    ['boosty', 'Boosty', 'Подписка', BOOSTY_PAGE + '/purchase/3653268?ssource=DIRECT&share=subscription_link',
        '<path fill="currentColor" d="M13 1 4 14h6l-1 9 11-14h-7l2-8z"/>'],
    ['web', 'Tribute', 'На сайте', 'https://web.tribute.tg/s/1fZY',
        '<g fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9.5"/><ellipse cx="12" cy="12" rx="4" ry="9.5"/><path d="M2.5 12h19"/></g>'],
    ['telegram', 'Tribute', 'В Telegram', 'https://t.me/tribute/app?startapp=s1fZY',
        '<path fill="currentColor" d="M21 3 2 10.4c-1.1.5-1.1 1.1-.1 1.4l4.8 1.5L18 6.2c.5-.3.9-.1.5.3L9.3 15l-.4 4.9 2.8-2.7 5.3 3.9c1 .6 1.6.3 1.8-.9L22.3 4c.2-1.1-.4-1.4-1.3-1z"/>']
];

function supportLinks() {
    const [boosty, web, telegram] = SUPPORT_LINKS.map(([kind, name, label, href, icon]) => {
        const text = kind === 'boosty' ? name : kind === 'web' ? 'Сайт' : 'ТГ';
        return `<a class="reyohoho-support-link" data-via="${kind}" href="${href}" target="_blank" rel="noopener noreferrer"
                   aria-label="${name} · ${label}" title="${name} · ${label}">
            <svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg><span>${text}</span>
        </a>`;
    });
    return `${boosty}
        <span class="reyohoho-tribute" role="group" aria-label="Tribute">
            <span class="reyohoho-tribute-label"><svg class="reyohoho-heart-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 14.2 6.9 13.2C3.1 9.8.6 7.5.6 4.7.6 2.4 2.4.6 4.7.6c1.3 0 2.5.6 3.3 1.5C8.8 1.2 10 .6 11.3.6c2.3 0 4.1 1.8 4.1 4.1 0 2.8-2.5 5.1-6.3 8.5L8 14.2z"/></svg>Tribute</span>${web}${telegram}
        </span>`;
}

function placeSupportLinks(panel, top) {
    const links = panel.querySelector('.reyohoho-links');
    const target = top ? panel.querySelector('.reyohoho-support-card') : panel;
    if (links.parentElement !== target) target.appendChild(links);
}

function openBoostyGoal(payload) {
    if (!Array.isArray(payload?.data)) throw Error('Invalid goal feed');
    let best = null;
    for (const goal of payload.data) {
        if (!goal || goal.finishTime != null || !(Number(goal.targetSum) > 0)) continue;
        const priority = Number(goal.priority) || 0;
        const created = Number(goal.createdAt) || 0;
        const target = Number(goal.currencyTargetSums?.RUB ?? goal.targetSum);
        const current = Number(goal.currencyCurrentSums?.RUB ?? goal.currentSum ?? 0);
        if (!Number.isFinite(target) || target <= 0 || !Number.isFinite(current) || current < 0) continue;
        if (best && (priority < best.priority || (priority === best.priority && created <= best.created))) continue;
        const line = String(goal.description || '').trim().split('\n')[0].trim();
        const title = line.replace(/^[a-zA-Z][^/]*\/(?=[А-Яа-яЁё])/, '');
        best = { title: title || 'Поддержать проект', current, target, priority, created };
    }
    return best;
}

let goalCache = null, goalRetryAt = 0, goalRequest = null;
async function loadBoostyGoal() {
    if (Date.now() < goalRetryAt) return goalCache;
    if (goalRequest) return goalRequest;
    goalRequest = (async () => {
        for (const host of ['proxy6', 'proxy4']) {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 3500);
            try {
                const url = 'https://' + host + '.rte.net.ru/proxy/boosty-goals';
                const options = { credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal: ctrl.signal };
                const response = typeof content !== 'undefined' && content.fetch
                    ? await content.fetch(url, options) : await fetch(url, options);
                if (!response.ok) continue;
                goalCache = openBoostyGoal(await response.json());
                goalRetryAt = Date.now() + 15 * 60000;
                return goalCache;
            } catch (_) { /* Try the other Quality origin. */ }
            finally { clearTimeout(timer); }
        }
        goalCache = null;
        goalRetryAt = Date.now() + 60000;
        return null;
    })();
    try { return await goalRequest; }
    finally { goalRequest = null; }
}

function renderSupport(panel, goal) {
    const card = panel.querySelector('.reyohoho-goal');
    placeSupportLinks(panel, !goal);
    card.hidden = !goal;
    panel.querySelector('.reyohoho-support-card').hidden = !!goal;
    if (!goal) return;
    const percent = Math.round(goal.current * 100 / goal.target);
    const rubles = sum => Math.floor(sum).toLocaleString('ru-RU') + ' ₽';
    const name = card.querySelector('.reyohoho-goal-name');
    name.textContent = goal.title;
    name.title = goal.title;
    card.querySelector('progress').value = Math.min(100, 100 * goal.current / goal.target);
    card.querySelector('.reyohoho-goal-percent').textContent = percent + '%';
    card.querySelector('.reyohoho-goal-sums').textContent = rubles(goal.current) + ' из ' + rubles(goal.target);
}

// A response from a previous opening must not change the current panel.
const pendingPromotions = new WeakMap();
async function choosePromotion(panel, adEnabled) {
    pendingPromotions.delete(panel);
    const sponsor = panel.querySelector('.reyohoho-sponsor');
    const support = panel.querySelector('.reyohoho-promo-support');
    if (adEnabled == null) {
        panel.dataset.promo = 'pending';
        sponsor.hidden = support.hidden = true;
        placeSupportLinks(panel, false);
        return;
    }
    panel.dataset.adEnabled = String(adEnabled === true);
    function show(goal) {
        const showSponsor = adEnabled === true && (!goal || Math.random() < 0.5);
        panel.dataset.promo = showSponsor ? 'sponsor' : 'support';
        sponsor.hidden = !showSponsor;
        support.hidden = showSponsor;
        if (showSponsor) placeSupportLinks(panel, false);
        else renderSupport(panel, goal);
    }
    if (Date.now() < goalRetryAt) return show(goalCache);
    show(null);
    pendingPromotions.set(panel, show);
    const goal = await loadBoostyGoal();
    if (pendingPromotions.get(panel) !== show) return;
    pendingPromotions.delete(panel);
    if (goal) show(goal);
}
