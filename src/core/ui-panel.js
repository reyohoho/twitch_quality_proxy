// ============================================
// ReYohoho Twitch Proxy - UI Panel
// ============================================

// @include constants.js

// Status pill text; its colored dot comes from CSS (data-status).
function getStatusText(status) {
    switch (status) {
        case 'active': return 'Активен';
        case 'ready': return 'Готов';
        case 'checking': return 'Проверка';
        case 'disabled': return 'Выключен';
        case 'unavailable': return 'Недоступен';
        case 'direct': return 'Напрямую';
        case 'error': return 'Ошибка';
        default: return 'Ожидание';
    }
}

// Compute display state for the IRC proxy section: respects the user toggle,
// the cached availability flag, and the master extension switch.
function getIrcProxyDisplay(extensionEnabled, ircProxy) {
    const enabled = !!(ircProxy && ircProxy.enabled);
    const available = !ircProxy || ircProxy.available !== false;

    let badgeStatus;
    let badgeText;
    if (!extensionEnabled) {
        badgeStatus = 'disabled';
        badgeText = 'Выключен';
    } else if (!enabled) {
        badgeStatus = 'disabled';
        badgeText = 'Выключен';
    } else if (!available) {
        badgeStatus = 'unavailable';
        badgeText = 'Напрямую';
    } else {
        badgeStatus = 'active';
        badgeText = 'Активен';
    }

    return { enabled, available, badgeStatus, badgeText };
}

// One provider health check for the picker: { status: idle|checking|ok|bad, text }.
// Quality is shown only when it was measured on the stream being watched.
function providerCheckView(check, channel) {
    if (!check || check.channel !== channel || check.expires <= Date.now()) return { status: 'idle', text: '' };
    if (check.checking) return { status: 'checking', text: 'Проверка…' };
    const details = [];
    if (check.load) details.push('Занято ' + check.load.inflight + ' из ' + check.load.maxInflight);
    if (check.verifiedAt) details.push('50 КиБ проверены');
    const title = details.join(' · ');
    if (check.stage === 'load') return { status: 'bad', text: 'Перегружен' + (check.load ? ' · ' + check.load.inflight + '/' + check.load.maxInflight : ''), title };
    if (check.stage === 'transfer') {
        const size = (Math.floor((check.received || 0) * 10 / 1024) / 10).toLocaleString('ru-RU');
        const text = check.received === 51200 ? 'Ошибка проверки файла'
            : (check.timeout ? 'Таймаут' : 'Обрыв') + ' · ' + size + ' из 50 КиБ';
        return { status: 'bad', text, title: 'Получено ' + (check.received || 0) + ' из 51 200 байт' };
    }
    if (check.stage === 'error') return { status: 'bad', text: 'Не удалось проверить' };
    if (check.stage === 'channel') return { status: 'channel', text: 'Стрим недоступен · ' + check.code, title: 'На тестовом канале сервер ответил' };
    if (!check.ok) {
        if (check.timeout) return { status: 'bad', text: check.stage === 'status' ? 'Таймаут сервера' : 'Таймаут плейлиста', title };
        const text = check.code === 200 ? 'Некорректный ответ' : check.code ? 'Недоступен · ' + check.code : 'Нет ответа';
        return { status: 'bad', text, title };
    }
    const parts = channel ? [check.country || '—'] : ['Тест', check.country || '—'];
    if (check.quality && channel) parts.push(check.quality);
    parts.push(check.ms + ' мс');
    return { status: 'ok', text: parts.join(' · '), title };
}

// Notice when the playlist comes from a different server: the picked server
// (or, on auto, every ReYohoho one) didn't answer, so name what serves it now.
// '' = nothing to say. `status` = background proxy status, `current` = provider in use.
function fallbackNotice(selected, current, status) {
    let via;
    if (status === 'direct') via = 'напрямую через Twitch';
    else if (status === 'active' && current && current !== selected && (selected.id !== 'auto' || current.live)) via = 'через ' + current.label;
    else return '';
    const who = status === 'direct' ? 'Все прокси недоступны' : selected.id === 'auto' ? 'Серверы ReYohoho недоступны' : selected.label + ' недоступен';
    return who + ' · получаем плейлист ' + via + (status === 'active' && current.live ? ' · Drops не засчитываются' : '');
}

// Server picker: summary row and list. `state` = callbacks.getProviderState():
// { id, checks, currentId (provider in use), status, channel }.
function renderProviderSection(panel, state) {
    const root = panel.querySelector('.reyohoho-server');
    if (!root || !state) return;
    const selected = getProxyProvider(state.id);
    const refresh = root.querySelector('.reyohoho-refresh');
    const pending = state.scan?.pending.size || 0;
    const unavailable = !state.enabled || state.directChannel;
    refresh.disabled = !!(pending || unavailable);
    refresh.setAttribute('aria-busy', String(pending > 0));
    const channelLabel = root.querySelector('.reyohoho-scan-channel');
    const progress = root.querySelector('.reyohoho-scan-progress');
    const label = state.channel ? '#' + state.channel : 'Тест · ' + PROVIDER_CHECK_CHANNEL;
    const message = !state.enabled ? 'Прокси выключен' : state.directChannel ? 'Напрямую через Twitch'
        : pending ? 'Проверено ' + (state.scan.total - pending) + ' из ' + state.scan.total
        : state.scan?.finishedAt ? 'Готово в ' + new Date(state.scan.finishedAt).toLocaleTimeString('ru-RU')
        : 'Статусы серверов';
    if (channelLabel.textContent !== label) channelLabel.textContent = label;
    if (progress.textContent !== message) progress.textContent = message;
    const help = root.querySelector('.reyohoho-scan-help');
    const hint = !state.channel ? 'Проверяем доступность на тестовом стриме. Качество появится на канале.'
        : selected.id === 'auto' ? 'Авто сравнивает качество и скорость. Новый сервер используется при следующем запросе плейлиста.'
        : 'Если выбранный сервер недоступен, плеер получит плейлист через резервный.';
    if (help.textContent !== hint) help.textContent = hint;
    const current = PROXY_PROVIDERS.find((p) => p.id === state.currentId);
    const shown = selected.id === 'auto' ? current : selected;
    const view = shown ? providerCheckView(state.checks[shown.id], state.channel) : { status: 'idle', text: '' };
    root.querySelector('.reyohoho-server-name').textContent = selected.id === 'auto' && shown ? 'Авто · ' + shown.label : selected.label;
    const notice = root.querySelector('.reyohoho-server-fallback');
    const noticeText = state.directChannel ? 'Для этого канала плейлист загружается напрямую с Twitch'
        : fallbackNotice(selected, current, state.status);
    if (notice && notice.textContent !== noticeText) notice.textContent = noticeText; // unchanged text isn't re-announced
    const meta = root.querySelector('.reyohoho-server-toggle .reyohoho-meta');
    meta.textContent = view.text;
    meta.dataset.status = view.status;
    meta.title = view.title || '';
    root.querySelectorAll('.reyohoho-server-option').forEach((option) => {
        const id = option.dataset.id;
        const v = id === 'auto'
            ? { status: 'idle', text: shown && selected.id === 'auto' ? 'Сейчас ' + shown.label : 'По качеству и задержке' }
            : providerCheckView(state.checks[id], state.channel);
        const optionMeta = option.querySelector('.reyohoho-meta');
        optionMeta.textContent = v.text;
        optionMeta.dataset.status = v.status;
        optionMeta.title = v.title || '';
        option.classList.toggle('reyohoho-in-use', !unavailable && id === current?.id && state.status === 'active');
        option.setAttribute('aria-checked', String(id === selected.id));
        option.tabIndex = id === selected.id ? 0 : -1;
    });
}

function serverOptionsHtml(providers) {
    return providers.map((p) => `
        <button type="button" role="radio" class="reyohoho-server-option" data-id="${p.id}" aria-checked="false" tabindex="-1">
          <span class="reyohoho-radio" aria-hidden="true"></span>
          <span class="reyohoho-server-option-text">
            <span class="reyohoho-server-option-name">${p.label}</span>
            <span class="reyohoho-meta" data-status="idle"></span>
          </span>
        </button>`).join('');
}

function updateProviderInPanels(state) {
    document.querySelectorAll('.reyohoho-proxy-settings').forEach((panel) => renderProviderSection(panel, state));
}

function setPanelCompact(panel, compact) {
    const button = panel.querySelector('.reyohoho-panel-toggle');
    const label = compact ? `Развернуть ReYohoho v${VERSION}` : 'Свернуть ReYohoho';
    panel.classList.toggle('reyohoho-compact', compact);
    button.setAttribute('aria-expanded', String(!compact));
    button.setAttribute('aria-label', label);
    button.title = label;
}

async function setupDiagnosticId(panel, getId) {
    const field = panel.querySelector('.reyohoho-diag-id');
    const button = panel.querySelector('.reyohoho-diag-copy');
    const status = panel.querySelector('.reyohoho-diag-status');
    button.disabled = true;
    let timer, lastMessage = '';
    const copy = async () => {
        let message;
        try {
            await navigator.clipboard.writeText(field.value);
            message = 'Diag ID скопирован';
        } catch (_) {
            field.focus(); field.select();
            message = 'Не удалось скопировать. ID выделен — скопируйте вручную';
        }
        clearTimeout(timer);
        status.textContent = message === lastMessage ? message + ' ' : message;
        lastMessage = status.textContent;
        timer = setTimeout(() => { status.textContent = ''; }, 5000);
    };
    field.id = 'reyohoho-diag-' + createDiagnosticId();
    button.setAttribute('command', '--copy');
    button.setAttribute('commandfor', field.id);
    if ('CommandEvent' in window) field.addEventListener('command', copy);
    else button.addEventListener('click', copy);
    try {
        const id = await getId?.();
        if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)) throw Error('Unavailable ID');
        field.value = id;
        button.disabled = false;
    } catch (_) { field.value = 'Недоступен'; }
}

function createSettingsPanel(extensionEnabled, vaftEnabled, proxyStatus, callbacks, ircProxy, hideAudioOnly, tubernetAdEnabled, stableLive) {
    const { onExtensionToggle, onVaftToggle, onIrcProxyToggle, onHideAudioOnlyToggle, onStableLiveToggle } = callbacks;
    const irc = getIrcProxyDisplay(extensionEnabled, ircProxy);
    const hideAudioOnlyEnabled = hideAudioOnly === true;
    
    const panel = document.createElement('div');
    panel.className = 'reyohoho-proxy-settings';
    panel.innerHTML = `
    <div class="reyohoho-header">
      <svg class="reyohoho-logo" viewBox="0 0 20 20" aria-hidden="true"><rect width="20" height="20" rx="6" fill="#9147ff"/><path d="M8 6.3v7.4c0 .4.44.64.77.42l5.6-3.7a.5.5 0 0 0 0-.84l-5.6-3.7A.5.5 0 0 0 8 6.3z" fill="#fff"/></svg>
      <span class="reyohoho-brand">
        <span class="reyohoho-title">ReYohoho</span>
        <span class="reyohoho-version">v${VERSION}</span>
      </span>
      <span class="reyohoho-proxy-status" data-status="${proxyStatus.status}">${getStatusText(proxyStatus.status)}</span>
      <button type="button" class="reyohoho-help-toggle" aria-pressed="false" aria-label="Пояснения к настройкам" title="Показать пояснения к настройкам">?</button>
      <button type="button" class="reyohoho-panel-toggle">
        <span>Развернуть ReYohoho <small class="reyohoho-version">v${VERSION}</small></span>
        <svg class="reyohoho-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>
    </div>
    <div class="reyohoho-playback-note" ${callbacks.playbackNoteDismissed ? 'hidden' : ''}>
      <span>Через прокси плеер запрашивает только плейлисты. Видео загружается напрямую с Twitch. Если трансляция в России тормозит, обратитесь к своему провайдеру или в РКН.</span>
      <button class="reyohoho-note-dismiss" type="button" aria-label="Закрыть и больше не показывать предупреждение" title="Больше не показывать">
        <svg class="reyohoho-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
      </button>
    </div>
    <div class="reyohoho-promo">
    <a href="${getSponsorUrl()}" target="_blank" rel="noopener noreferrer" class="reyohoho-sponsor" hidden>
      <span class="reyohoho-sponsor-body">
        <img class="reyohoho-sponsor-icon" src="${getSponsorIcon()}" alt="">
        <span class="reyohoho-sponsor-text">
          <span class="reyohoho-sponsor-name">${SPONSOR_NAME} <span class="reyohoho-sponsor-label">Спонсор</span></span>
          <span class="reyohoho-sponsor-desc">${SPONSOR_DESC}</span>
        </span>
        <svg class="reyohoho-sponsor-arrow" viewBox="0 0 16 16" aria-hidden="true"><path d="M5.5 4.5h6v6M11.5 4.5l-7 7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </span>
    </a>
    <div class="reyohoho-promo-support" hidden>
      <a class="reyohoho-goal" href="${BOOSTY_PAGE}" target="_blank" rel="noopener noreferrer" hidden>
        <span class="reyohoho-goal-head">
          <span class="reyohoho-goal-name"></span>
          <svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12l8-8M5 4h7v7"/></svg>
        </span>
        <span class="reyohoho-goal-foot">
          <span>Сбор на Boosty</span>
          <span class="reyohoho-goal-sums"></span>
          <strong class="reyohoho-goal-percent"></strong>
        </span>
        <progress max="100" value="0" aria-label="Прогресс сбора"></progress>
      </a>
      <div class="reyohoho-support-card" hidden></div>
    </div>
    </div>
    <div class="reyohoho-group">
      <div class="reyohoho-row">
        <span class="reyohoho-row-text">
          <span class="reyohoho-row-title">Прокси плейлистов</span>
          <span class="reyohoho-row-desc">Открывает доступ к 1080p и 1440p</span>
        </span>
        <label class="reyohoho-toggle">
          <input type="checkbox" id="reyohoho-ext-toggle" aria-label="Прокси плейлистов" ${extensionEnabled ? 'checked' : ''}>
          <span class="reyohoho-toggle-slider"></span>
        </label>
      </div>
      <div class="reyohoho-row reyohoho-server">
        <button type="button" class="reyohoho-server-toggle" aria-expanded="false" aria-controls="reyohoho-server-picker">
          <span class="reyohoho-row-text">
            <span class="reyohoho-row-title">Сервер плейлистов</span>
            <span class="reyohoho-server-summary">
              <span class="reyohoho-server-name"></span>
              <span class="reyohoho-meta" data-status="idle"></span>
            </span>
          </span>
          <svg class="reyohoho-chevron" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
        <span class="reyohoho-server-fallback" role="status"></span>
        <div class="reyohoho-server-picker" id="reyohoho-server-picker" hidden>
          <div class="reyohoho-server-tools">
            <div class="reyohoho-scan-state">
              <strong class="reyohoho-scan-channel"></strong>
              <span class="reyohoho-scan-progress" role="status" aria-live="polite"></span>
            </div>
            <button type="button" class="reyohoho-refresh" title="Заново проверить все серверы без кэша">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6v5h-5M20 11a8 8 0 1 0-1.6 6"/></svg>
              <span>Обновить все</span>
            </button>
            <button type="button" class="reyohoho-server-close" aria-label="Свернуть список серверов" title="Свернуть список серверов (Esc)">
              <span>Свернуть</span>
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 10 4-4 4 4"/></svg>
            </button>
          </div>
          <div class="reyohoho-scan-help">Авто выбирает лучшее качество для этого канала, затем скорость ответа.</div>
        <div class="reyohoho-server-list" role="radiogroup" aria-label="Сервер плейлистов">
          <span class="reyohoho-server-group">ReYohoho</span>
          ${serverOptionsHtml(PROXY_PROVIDERS.filter((p) => !p.live))}
          <span class="reyohoho-server-group">Сторонние</span>
          ${serverOptionsHtml(PROXY_PROVIDERS.filter((p) => p.live))}
          <span class="reyohoho-server-note">Сторонним уходит только имя канала, без вашего аккаунта. Записи сторонним не уходят.</span>
        </div>
        </div>
      </div>
      <div class="reyohoho-row">
        <span class="reyohoho-row-text">
          <span class="reyohoho-row-title">Скрыть Audio Only</span>
          <span class="reyohoho-row-desc">Убрать «только звук» из списка качества</span>
        </span>
        <label class="reyohoho-toggle">
          <input type="checkbox" id="reyohoho-audio-only-toggle" aria-label="Скрыть Audio Only" ${hideAudioOnlyEnabled ? 'checked' : ''}>
          <span class="reyohoho-toggle-slider"></span>
        </label>
      </div>
      <div class="reyohoho-row">
        <span class="reyohoho-row-text">
          <span class="reyohoho-row-title">Чат через прокси <span class="reyohoho-proxy-status reyohoho-irc-status" data-status="${irc.badgeStatus}">${irc.badgeText}</span></span>
          <span class="reyohoho-row-desc">Если сервер недоступен, чат идёт напрямую</span>
        </span>
        <label class="reyohoho-toggle">
          <input type="checkbox" id="reyohoho-irc-toggle" aria-label="Чат через прокси" ${irc.enabled ? 'checked' : ''}>
          <span class="reyohoho-toggle-slider"></span>
        </label>
      </div>
      <div class="reyohoho-row">
        <span class="reyohoho-row-text">
          <span class="reyohoho-row-title">Стабильный эфир <span class="reyohoho-experiment">Эксперимент</span></span>
          <span class="reyohoho-row-desc" id="reyohoho-stable-live-desc">Не загружать незавершённые сегменты и повторять зависшие загрузки. Может увеличить задержку</span>
        </span>
        <label class="reyohoho-toggle">
          <input type="checkbox" id="reyohoho-stable-live-toggle" aria-label="Стабильный эфир" aria-describedby="reyohoho-stable-live-desc" ${stableLive === true ? 'checked' : ''}>
          <span class="reyohoho-toggle-slider"></span>
        </label>
      </div>
      <div class="reyohoho-row">
        <span class="reyohoho-row-text">
          <span class="reyohoho-row-title">Блокировка рекламы</span>
          <span class="reyohoho-row-desc">VAFT подменяет рекламу чистым потоком</span>
          <!-- @build-vaft-test-button -->
        </span>
        <label class="reyohoho-toggle">
          <input type="checkbox" id="reyohoho-vaft-toggle" aria-label="Блокировка рекламы" ${vaftEnabled ? 'checked' : ''}>
          <span class="reyohoho-toggle-slider"></span>
        </label>
      </div>
    </div>
    <div class="reyohoho-diag">
      <label class="reyohoho-diag-label">Diag ID
        <input class="reyohoho-diag-id" type="text" readonly spellcheck="false" value="Получение…" aria-label="Diag ID для поиска диагностических отчётов">
      </label>
      <button type="button" class="reyohoho-diag-copy" aria-label="Копировать Diag ID" disabled>Копировать</button>
      <span class="reyohoho-row-desc">При обращении в поддержку пришлите этот ID и время проблемы</span>
      <span class="reyohoho-diag-status reyohoho-row-desc" role="status"></span>
    </div>
    <nav class="reyohoho-links" aria-label="Новости и поддержка">
      <span class="reyohoho-support-heading">Поддержать проект</span>
      <a href="https://t.me/reyohoho_twitch_ext" target="_blank" rel="noopener noreferrer" class="reyohoho-tg-link" title="Новости в Telegram">
        <svg class="reyohoho-tg-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z"/></svg>
        <span>Новости</span>
      </a>
      ${supportLinks()}
    </nav>
  `;

    choosePromotion(panel, tubernetAdEnabled);
    setupDiagnosticId(panel, callbacks.getDiagnosticId);
    const help = panel.querySelector('.reyohoho-help-toggle');
    help.addEventListener('click', () => {
        const expanded = panel.classList.toggle('reyohoho-show-help');
        help.setAttribute('aria-pressed', String(expanded));
        help.title = (expanded ? 'Скрыть' : 'Показать') + ' пояснения к настройкам';
    });
    panel.querySelector('.reyohoho-note-dismiss').addEventListener('click', () => {
        panel.querySelector('.reyohoho-playback-note').hidden = true;
        callbacks.onDismissPlaybackNote?.();
        help.focus({ preventScroll: true });
    });
    for (const row of panel.querySelectorAll('.reyohoho-row')) {
        const desc = row.querySelector('.reyohoho-row-desc');
        const input = row.querySelector('input[type="checkbox"]');
        if (!desc || !input) continue;
        desc.id ||= input.id + '-desc';
        input.setAttribute('aria-describedby', desc.id);
        row.title = desc.textContent;
    }
    setPanelCompact(panel, callbacks.panelCompact === true);
    panel.querySelector('.reyohoho-panel-toggle').addEventListener('click', () => {
        const compact = !panel.classList.contains('reyohoho-compact');
        setPanelCompact(panel, compact);
        if (callbacks.onPanelCompactChange) callbacks.onPanelCompactChange(compact);
        if (!compact) {
            if (panel.dataset.promo !== 'pending') choosePromotion(panel, panel.dataset.adEnabled === 'true');
            callbacks.onPanelShown?.();
        }
    });

    // Extension toggle handler
    const extToggle = panel.querySelector('#reyohoho-ext-toggle');
    if (extToggle) {
        extToggle.addEventListener('change', (e) => {
            e.stopPropagation();
            if (onExtensionToggle) onExtensionToggle(e.target.checked);
        });
    }

    // The full check is only requested when the list is expanded.
    const serverRoot = panel.querySelector('.reyohoho-server');
    if (serverRoot) {
        const toggleBtn = serverRoot.querySelector('.reyohoho-server-toggle');
        const picker = serverRoot.querySelector('.reyohoho-server-picker');
        const refresh = picker.querySelector('.reyohoho-refresh');
        const close = picker.querySelector('.reyohoho-server-close');
        const list = picker.querySelector('.reyohoho-server-list');
        refresh.addEventListener('click', event => {
            event.stopPropagation();
            if (refresh.disabled) return;
            callbacks.onProviderCheck?.(true);
            if (refresh.disabled) close.focus({ preventScroll: true });
        });
        const options = () => Array.from(list.querySelectorAll('.reyohoho-server-option'));
        const setOpen = (open) => {
            picker.hidden = !open;
            toggleBtn.setAttribute('aria-expanded', String(open));
            if (open) {
                if (callbacks.onProviderCheck) callbacks.onProviderCheck();
                (list.querySelector('[aria-checked="true"]') || options()[0]).focus();
            } else {
                toggleBtn.focus({ preventScroll: true });
            }
        };
        close.addEventListener('click', () => setOpen(false));
        renderProviderSection(panel, callbacks.getProviderState && callbacks.getProviderState());
        toggleBtn.addEventListener('click', () => setOpen(picker.hidden));
        list.addEventListener('click', (e) => {
            const option = e.target.closest('.reyohoho-server-option');
            if (!option) return;
            if (option.getAttribute('aria-checked') === 'true') {
                setOpen(false);
            } else if (callbacks.onProviderChange) {
                callbacks.onProviderChange(option.dataset.id);
            }
        });
        serverRoot.addEventListener('keydown', (e) => {
            if (picker.hidden || (e.key !== 'Escape' && !list.contains(e.target))) return;
            const all = options();
            const i = all.indexOf(document.activeElement);
            let next = null;
            if (e.key === 'ArrowDown') next = all[(i + 1) % all.length];
            else if (e.key === 'ArrowUp') next = all[(i - 1 + all.length) % all.length];
            else if (e.key === 'Home') next = all[0];
            else if (e.key === 'End') next = all[all.length - 1];
            else if (e.key !== 'Escape') return;
            // Keep the keys from Twitch's menu, which would move its own focus or close.
            e.preventDefault();
            e.stopPropagation();
            if (next) {
                next.focus();
            } else {
                setOpen(false);
            }
        });
    }

    // IRC proxy toggle handler
    const ircToggle = panel.querySelector('#reyohoho-irc-toggle');
    if (ircToggle) {
        ircToggle.addEventListener('change', (e) => {
            e.stopPropagation();
            if (onIrcProxyToggle) onIrcProxyToggle(e.target.checked);
        });
    }

    // Audio Only hide toggle handler
    const audioOnlyToggle = panel.querySelector('#reyohoho-audio-only-toggle');
    if (audioOnlyToggle) {
        audioOnlyToggle.addEventListener('change', (e) => {
            e.stopPropagation();
            if (onHideAudioOnlyToggle) onHideAudioOnlyToggle(e.target.checked);
        });
    }

    panel.querySelector('#reyohoho-stable-live-toggle').addEventListener('change', (e) => {
        e.stopPropagation();
        if (onStableLiveToggle) onStableLiveToggle(e.target.checked);
    });

    // VAFT toggle handler
    const vaftToggle = panel.querySelector('#reyohoho-vaft-toggle');
    const vaftTestBtn = panel.querySelector('#reyohoho-vaft-test');
    
    if (vaftToggle) {
        vaftToggle.addEventListener('change', (e) => {
            e.stopPropagation();
            // Show/hide test button
            if (vaftTestBtn) {
                vaftTestBtn.style.display = e.target.checked ? 'block' : 'none';
            }
            if (onVaftToggle) onVaftToggle(e.target.checked);
        });
    }
    
    // @build-vaft-test-handler

    panel.addEventListener('click', (e) => {
        e.stopPropagation();
    });

    // Userscript fallback: render the sponsor icon via <canvas> to bypass the
    // page CSP (Firefox blocks data: <img>). No-op inside the extensions.
    renderSponsorIconFallback(panel);

    return panel;
}

// Updates all live panels. Each toggle is only touched when the caller
// passed a defined value for it — so a partial update (e.g. only the
// IRC proxy state) won't accidentally flip unrelated toggles to their
// boolean default. This guards against bugs where an `undefined`
// argument would coerce to `false` and visually animate a user-enabled
// toggle (e.g. Audio Only) into the OFF position without actually
// changing any persisted state.
function updateAllPanels(extensionEnabled, vaftEnabled, proxyStatus, ircProxy, hideAudioOnly, tubernetAdEnabled, stableLive) {
    const irc = ircProxy !== undefined
        ? getIrcProxyDisplay(extensionEnabled, ircProxy)
        : null;

    document.querySelectorAll('.reyohoho-proxy-settings').forEach(panel => {
        if (typeof tubernetAdEnabled === 'boolean'
            && (panel.dataset.promo === 'pending' || panel.dataset.adEnabled !== String(tubernetAdEnabled))) {
            choosePromotion(panel, tubernetAdEnabled);
        }
        const extToggle = panel.querySelector('#reyohoho-ext-toggle');
        if (extToggle && typeof extensionEnabled === 'boolean') {
            extToggle.checked = extensionEnabled;
        }
        const stableToggle = panel.querySelector('#reyohoho-stable-live-toggle');
        if (stableToggle && typeof stableLive === 'boolean') stableToggle.checked = stableLive;
        const vaftToggle = panel.querySelector('#reyohoho-vaft-toggle');
        if (vaftToggle && typeof vaftEnabled === 'boolean') {
            vaftToggle.checked = vaftEnabled;
        }
        const ircToggle = panel.querySelector('#reyohoho-irc-toggle');
        if (ircToggle && irc) {
            ircToggle.checked = irc.enabled;
        }
        const audioOnlyToggle = panel.querySelector('#reyohoho-audio-only-toggle');
        if (audioOnlyToggle && typeof hideAudioOnly === 'boolean') {
            audioOnlyToggle.checked = hideAudioOnly;
        }
        const ircStatusEl = panel.querySelector('.reyohoho-irc-status');
        if (ircStatusEl && irc) {
            ircStatusEl.textContent = irc.badgeText;
            ircStatusEl.dataset.status = irc.badgeStatus;
        }
        const statusEl = panel.querySelector('.reyohoho-header .reyohoho-proxy-status');
        if (statusEl && proxyStatus) {
            statusEl.textContent = getStatusText(proxyStatus.status);
            statusEl.dataset.status = proxyStatus.status;
        }
    });
}

function updateProxyStatusInPanels(proxyStatus, ircProxy) {
    document.querySelectorAll('.reyohoho-proxy-settings').forEach(panel => {
        const statusEl = panel.querySelector('.reyohoho-header .reyohoho-proxy-status');
        if (statusEl) {
            statusEl.textContent = getStatusText(proxyStatus.status);
            statusEl.dataset.status = proxyStatus.status;
        }
        if (ircProxy) {
            // Re-derive against the panel's current extension toggle state.
            const extToggle = panel.querySelector('#reyohoho-ext-toggle');
            const extEnabled = extToggle ? extToggle.checked : true;
            const irc = getIrcProxyDisplay(extEnabled, ircProxy);
            const ircStatusEl = panel.querySelector('.reyohoho-irc-status');
            if (ircStatusEl) {
                ircStatusEl.textContent = irc.badgeText;
                ircStatusEl.dataset.status = irc.badgeStatus;
            }
        }
    });
}

function injectIntoElement(container, extensionEnabled, vaftEnabled, proxyStatus, callbacks, ircProxy, hideAudioOnly, tubernetAdEnabled, stableLive) {
    if (!container || container.querySelector('.reyohoho-proxy-settings')) {
        return false;
    }

    const panel = createSettingsPanel(extensionEnabled, vaftEnabled, proxyStatus, callbacks, ircProxy, hideAudioOnly, tubernetAdEnabled, stableLive);
    container.insertBefore(panel, container.firstChild);
    if (!callbacks.panelCompact && callbacks.onPanelShown) callbacks.onPanelShown();
    return true;
}

function tryInjectSettings(extensionEnabled, vaftEnabled, proxyStatus, callbacks, ircProxy, hideAudioOnly, tubernetAdEnabled, stableLive) {
    const settingsMenu = document.querySelector('[data-a-target="player-settings-menu"]');
    // Twitch may keep the same settings element while closing the menu.
    const existing = settingsMenu?.querySelector('.reyohoho-proxy-settings');
    if (existing) {
        const hidden = !!settingsMenu.closest('[hidden], [aria-hidden="true"]');
        if (hidden) existing.dataset.wasHidden = 'true';
        else if (existing.dataset.wasHidden) {
            delete existing.dataset.wasHidden;
            choosePromotion(existing, tubernetAdEnabled);
            if (!callbacks.panelCompact) callbacks.onPanelShown?.();
        }
        return false;
    }

    if (settingsMenu && injectIntoElement(settingsMenu, extensionEnabled, vaftEnabled, proxyStatus, callbacks, ircProxy, hideAudioOnly, tubernetAdEnabled, stableLive)) {
        console.log('[ReYohoho] Injected into player settings menu');
        return true;
    }

    return false;
}

// `getState` is invoked on every relevant mutation so the freshly
// (re)opened settings menu is rendered against the *current* state
// (extension toggle, IRC proxy on/off + availability, etc.) rather than
// the snapshot captured when this observer was first wired up. Without
// this getter, closing and reopening the player settings menu after
// flipping the IRC proxy toggle would re-inject a panel showing the
// stale pre-toggle UI.
function startObserver(getState) {
    const observer = new MutationObserver((mutations) => {
        let shouldCheck = false;

        for (const mutation of mutations) {
            if (mutation.addedNodes.length > 0) {
                shouldCheck = true;
                break;
            }
        }

        if (shouldCheck) {
            const s = getState();
            tryInjectSettings(
                s.extensionEnabled,
                s.vaftEnabled,
                s.proxyStatus,
                s.callbacks,
                s.ircProxy,
                s.hideAudioOnly,
                s.tubernetAdEnabled,
                s.stableLive
            );
        }
    });

    observer.observe(document.body, {
        childList: true,
        subtree: true
    });

    return observer;
}

// Export for different environments
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { 
        getStatusText,
        getIrcProxyDisplay,
        providerCheckView,
        renderProviderSection,
        updateProviderInPanels,
        createSettingsPanel, 
        updateAllPanels,
        updateProxyStatusInPanels,
        injectIntoElement,
        tryInjectSettings,
        startObserver
    };
}
