import {
    chat_metadata,
    setExtensionPrompt,
    extension_prompt_types,
    extension_prompt_roles,
    updateMessageBlock,
    eventSource,
    event_types,
} from '../../../../script.js';

import { getContext } from '../../../st-context.js';

import { collectRebuildMessages, buildRebuildPrompt } from './rebuild.mjs';

import {
    extension_settings,
    renderExtensionTemplateAsync,
    saveMetadataDebounced,
} from '../../../extensions.js';

const MODULE = 'scene_panel';
const EXT_NAME = 'third-party/scene-panel';
const PROMPT_KEY = 'SCENE_PANEL';

// Слово-маркер тега: английское, русское или шведское
const SCENE_WORD = '(?:scene|сцена|scen)';

// Поддерживаем несколько вариантов служебного тега — модели любят своевольничать
const TAG_PATTERNS = [
    new RegExp(`\\[\\[\\s*${SCENE_WORD}\\s*:\\s*([\\s\\S]*?)\\]\\]`, 'i'),        // [[scene: …]] / [[сцена: …]]
    new RegExp(`\\[\\[\\s*${SCENE_WORD}\\s*[=:]\\s*([\\s\\S]*?)\\]\\]`, 'i'),     // [[scene=…]]
    new RegExp(`<\\s*${SCENE_WORD}\\s*>([\\s\\S]*?)<\\s*\\/\\s*${SCENE_WORD}\\s*>`, 'i'), // <scene>…</scene>
    new RegExp(`\\[\\s*${SCENE_WORD}\\s*:\\s*([^\\]\\n]*)\\]`, 'i'),              // [scene: …]
    new RegExp(`\\[\\s*${SCENE_WORD}\\s*[=:]\\s*([^\\]\\n]*)\\]`, 'i'),           // [scene=…]
];
// Обрывок тега без закрывающих скобок — модель не дописала строку (лимит токенов)
const SCENE_RESIDUE = new RegExp(`\\[\\[?\\s*${SCENE_WORD}\\s*[:=][^\\n]*`, 'gi');
// Диагностические счётчики (живут до перезагрузки страницы)
let msgSeen = 0;
let tagSeen = 0;
let lastTagPreview = '';
let lastTagPattern = -1;

// Ищет служебный тег в тексте сообщения (несколько поддерживаемых вариантов)
function findSceneTag(text) {
    if (typeof text !== 'string' || !text) return null;
    for (let i = 0; i < TAG_PATTERNS.length; i += 1) {
        const m = text.match(TAG_PATTERNS[i]);
        if (m && typeof m[1] === 'string') {
            return { index: i, match: m[0], body: m[1] };
        }
    }
    return null;
}

// Удаляет тег и подчищает опустевшие блоки кода / лишние пустые строки
function stripSceneTag(text, tag) {
    let out = text.replace(tag.match, '');
    out = out.replace(/```[a-zA-Z0-9_-]*[ \t]*\n?[ \t]*\n?```/g, '');
    out = out.replace(/[ \t]+\n/g, '\n');
    out = out.replace(/\n{3,}/g, '\n\n');
    return out.trimEnd();
}

/* Чистит тег только из активного текста сообщения (message.mes).
   Неактивные свайпы НЕ трогаем: их теги нужны, чтобы при переключении
   на старый вариант сцена восстановилась по его тегу, а не осталась
   от предыдущего варианта. */
function cleanMessageTags(message) {
    if (!message || typeof message !== 'object') return false;
    const text = message.mes;
    if (typeof text !== 'string') return false;
    // Быстрый отсев: без слова-маркера регулярки не нужны
    if (!/scene|сцена|scen/i.test(text)) return false;
    let out = text;
    let tag = findSceneTag(out);
    while (tag) {
        out = stripSceneTag(out, tag);
        tag = findSceneTag(out);
    }
    // Обрывок тега без закрывающих скобок (ответ обрезало по лимиту токенов)
    const residue = out.replace(SCENE_RESIDUE, '');
    if (residue !== out) {
        out = residue.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trimEnd();
    }
    if (out === text) return false;
    message.mes = out;
    return true;
}

// Чистка уже накопленных тегов при открытии чата и перед генерацией.
// rerender=false — молча вычищаем из контекста, не трогая DOM (дорого при каждом ответе).
function sanitizeChatTags(rerender = true) {
    const chat = getContext().chat;
    if (!Array.isArray(chat)) return;
    let changed = 0;
    chat.forEach((message, id) => {
        if (cleanMessageTags(message)) {
            changed += 1;
            if (rerender) {
                try {
                    updateMessageBlock(id, message, { rerenderMessage: true });
                } catch (e) {
                    /* ignore */
                }
            }
        }
    });
    if (changed > 0 && getSettings().debug) {
        console.debug('[scene-panel] убрано scene-тегов из сообщений:', changed);
    }
    return changed;
}

const MIN_MONTH = 5;
const MAX_MONTH = 60;

const KEY_ALIASES = {
    'день': 'day', 'day': 'day', 'dag': 'day',
    'дата': 'date', 'date': 'date', 'datum': 'date',
    'место': 'place', 'place': 'place', 'где': 'place', 'місце': 'place', 'де': 'place', 'plats': 'place',
    'время': 'timeOfDay', 'time': 'timeOfDay', 'timeofday': 'timeOfDay', 'час': 'timeOfDay', 'tid': 'timeOfDay',
    'погода': 'weather', 'weather': 'weather', 'väder': 'weather', 'vader': 'weather',
    'рядом': 'present', 'present': 'present', 'кто': 'present', 'поруч': 'present', 'хто': 'present',
    'närvarande': 'present', 'narvarande': 'present',
    'висит': 'open', 'open': 'open', 'нити': 'open', 'threads': 'open', 'нитки': 'open',
    'trådar': 'open', 'tradar': 'open',
    'тон': 'mood', 'mood': 'mood', 'ton': 'mood',
};

// Значения, которые понимает Weather Background (setWeatherEffect).
const WEATHER_STATES = {
    'дождь': 'rain', 'ливень': 'rain', 'rain': 'rain', 'shower': 'rain',
    'гроза': 'thunderstorm', 'thunderstorm': 'thunderstorm', 'storm': 'thunderstorm',
    'снег': 'snow', 'snow': 'snow',
    'метель': 'blizzard', 'blizzard': 'blizzard',
    'облачно': 'cloudy', 'пасмурно': 'cloudy', 'cloudy': 'cloudy', 'overcast': 'cloudy',
    'солнечно': 'sunny', 'sunny': 'sunny',
    'град': 'hail', 'hail': 'hail',
    'ясно': 'clear', 'clear': 'clear',
    'нет': 'none', 'none': 'none',
};

// Ленивая загрузка рендерера Weather Background (чтобы не падать, если расширения нет).
let weatherRendererPromise = null;
let weatherRendererFailed = false;

// Версия расширения (дублирует manifest.json для отображения в UI)
const PANEL_VERSION = '0.16.1';

// Встроенная разметка панели. Не зависит от внешнего panel.html и его кэша.
const PANEL_HTML = `<div class="scene-panel-slider" id="scene_panel_slider">
  <div class="scene-panel-track" id="scene_panel_track">
    <div class="scene-panel-slide">
      <div class="scene-panel-settings" id="scene_panel_settings">
    <div class="scene-panel-hint" data-sp-i18n="tagHint"></div>

    <div class="scene-panel-scene-layout">
    <div class="scene-panel-scene-left">
    <div class="scene-cal" id="scene_panel_cal">
        <div class="scene-cal-head">
            <span class="scene-cal-btn scene-cal-prev" data-sp-title="prevMonth">‹</span>
            <span class="scene-cal-title">месяц 1</span>
            <span class="scene-cal-btn scene-cal-next" data-sp-title="nextMonth">›</span>
        </div>
        <div class="scene-cal-grid"></div>
        <div class="scene-cal-actions">
            <div class="menu_button" id="scene_panel_day_minus" data-sp-i18n="dayMinus">− день</div>
            <div class="menu_button" id="scene_panel_day_plus" data-sp-i18n="dayPlus">+ день</div>
        </div>
    </div>

    <div class="scene-panel-row">
        <label class="scene-panel-field">
            <span data-sp-i18n="monthName">Название месяца</span>
            <input type="text" id="scene_panel_month_label" data-sp-ph="monthNamePh" placeholder="Сиреневый">
        </label>
        <label class="scene-panel-field scene-panel-narrow">
            <span data-sp-i18n="daysInMonth">Дней в месяце</span>
            <input type="number" id="scene_panel_month_len" min="5" max="60" step="1" value="30">
        </label>
    </div>

    <div class="scene-panel-field scene-clock-field">
        <div class="scene-clock" id="scene_panel_clock" data-sp-phase="night" data-sp-style="mechanical" role="group" aria-label="Время в игре">
            <div class="scene-clock-face">
                <svg class="scene-clock-svg" viewBox="0 0 100 100" aria-hidden="true">
                    <defs>
                        <radialGradient id="scene_clock_sky" cx="46%" cy="38%" r="68%">
                            <stop offset="0%" stop-color="#3d3d80"/>
                            <stop offset="46%" stop-color="#1f1e4b"/>
                            <stop offset="100%" stop-color="#09091e"/>
                        </radialGradient>
                        <linearGradient id="scene_clock_gold" x1="0" y1="0" x2="1" y2="1">
                            <stop offset="0%" stop-color="#fff2c8"/>
                            <stop offset="48%" stop-color="#e3bd78"/>
                            <stop offset="100%" stop-color="#9a7234"/>
                        </linearGradient>
                        <linearGradient id="scene_clock_silver" x1="0" y1="0" x2="1" y2="1">
                            <stop offset="0%" stop-color="#ffffff"/>
                            <stop offset="55%" stop-color="#dcd5ff"/>
                            <stop offset="100%" stop-color="#9b90d6"/>
                        </linearGradient>
                        <mask id="scene_clock_moon_mask" maskUnits="userSpaceOnUse" x="0" y="0" width="100" height="100">
                            <rect width="100" height="100" fill="#000"/>
                            <circle cx="50" cy="39" r="7.2" fill="#fff"/>
                            <circle cx="53.2" cy="36.5" r="6.35" fill="#000"/>
                        </mask>
                    </defs>
                    <g class="scene-clock-skin skin-analog">
                        <circle cx="50" cy="50" r="46" class="scene-clock-rim"/>
                        <circle cx="50" cy="50" r="39.5" class="scene-clock-dial"/>
                        ${Array.from({ length: 12 }, (_, i) => `<line x1="50" y1="10" x2="50" y2="${i % 3 === 0 ? 15.5 : 12.8}" class="scene-clock-tick${i % 3 === 0 ? ' is-major' : ''}" transform="rotate(${i * 30} 50 50)"/>`).join('')}
                    </g>
                    <g class="scene-clock-skin skin-mechanical">
                        <circle cx="50" cy="50" r="46.5" class="mech-rim"/>
                        <circle cx="50" cy="50" r="43.2" class="mech-bezel"/>
                        <circle cx="50" cy="50" r="39.5" class="mech-dial"/>
                        <circle cx="50" cy="50" r="37.2" class="mech-track"/>
                        ${Array.from({ length: 60 }, (_, i) => `<line x1="50" y1="10.8" x2="50" y2="${i % 5 === 0 ? 15.3 : 12.6}" class="mech-tick${i % 5 === 0 ? ' is-major' : ''}" transform="rotate(${i * 6} 50 50)"/>`).join('')}
                        ${[[23, 44, 0.55], [31, 34, 0.7], [42, 28, 0.5], [58, 27, 0.65], [69, 34, 0.5], [77, 45, 0.6], [80, 57, 0.45], [73, 68, 0.65], [64, 75, 0.5], [52, 82, 0.4], [39, 77, 0.6], [30, 68, 0.45], [20, 57, 0.6], [27, 50, 0.4], [46, 66, 0.5], [59, 64, 0.45]].map(([x, y, o], i) => `<circle cx="${x}" cy="${y}" r="${i % 4 === 0 ? 0.9 : 0.6}" class="mech-star" style="opacity:${o};animation-delay:-${(i * 0.37).toFixed(2)}s"/>`).join('')}
                        <path class="mech-sparkle" d="M33 55 l1 2.4 2.4 1 -2.4 1 -1 2.4 -1-2.4 -2.4-1 2.4-1z"/>
                        <path class="mech-sparkle" d="M65 58 l0.7 1.7 1.7 0.7 -1.7 0.7 -0.7 1.7 -0.7-1.7 -1.7-0.7 1.7-0.7z"/>
                        <circle cx="50" cy="39" r="7.2" class="mech-moon" mask="url(#scene_clock_moon_mask)"/>
                        ${['XII', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI'].map((label, i) => { const a = i * 30 * Math.PI / 180; const x = 50 + 30.6 * Math.sin(a); const y = 50 - 30.6 * Math.cos(a); return `<text x="${x.toFixed(2)}" y="${(y + 0.15).toFixed(2)}" class="mech-num${[0, 3, 6, 9].includes(i) ? ' is-major' : ''}" text-anchor="middle" dominant-baseline="central">${label}</text>`; }).join('')}
                    </g>
                    <g class="scene-clock-hands hands-analog">
                        <line id="scene_panel_clock_hour_hand" class="scene-clock-hand scene-clock-hour scene-clock-hour-hand" x1="50" y1="53.5" x2="50" y2="28"/>
                        <line id="scene_panel_clock_minute_hand" class="scene-clock-hand scene-clock-minute scene-clock-minute-hand" x1="50" y1="54.5" x2="50" y2="18.5"/>
                        <circle cx="50" cy="50" r="2.8" class="scene-clock-pin"/>
                    </g>
                    <g class="scene-clock-hands hands-mechanical">
                        <g class="scene-clock-hour-hand mech-hand mech-hour">
                            <path d="M50 55.2 L46.8 49.6 L48.4 33.8 L50 28.6 L51.6 33.8 L53.2 49.6 Z" fill="url(#scene_clock_gold)"/>
                            <circle cx="50" cy="34.5" r="1.35" fill="#fff6dc" opacity="0.8"/>
                        </g>
                        <g class="scene-clock-minute-hand mech-hand mech-minute">
                            <path d="M50 56 L48.6 50.8 L49.2 23.4 L50 16.4 L50.8 23.4 L51.4 50.8 Z" fill="url(#scene_clock_silver)"/>
                            <circle cx="50" cy="23.8" r="1.05" fill="#ffffff"/>
                        </g>
                        <circle cx="50" cy="50" r="3.2" class="mech-pin"/>
                        <circle cx="50" cy="50" r="1.05" fill="#fff8e7"/>
                    </g>
                </svg>
            </div>
            <div class="scene-clock-info">
                <div class="scene-clock-top">
                    <span class="scene-clock-kicker" data-sp-i18n="clockTitle">🕰 Время в игре</span>
                    <span class="scene-clock-phase" id="scene_panel_clock_phase">🌙 Ночь</span>
                </div>
                <div class="scene-clock-main"><b id="scene_panel_clock_time">00:00</b><span class="scene-clock-day" id="scene_panel_clock_day">день 1</span></div>
                <div class="scene-clock-sub" id="scene_panel_clock_sub">Часы сессии</div>
                <div class="scene-clock-elapsed"><span data-sp-i18n="session">⏱ Сессия:</span> <span id="scene_panel_elapsed_display">день 1, 00:00</span></div>
            </div>
        </div>
        <div class="scene-clock-modes" role="group" aria-label="Вид часов">
            <button type="button" class="scene-clock-mode" data-clock-style="analog" data-sp-i18n="clockAnalog">Аналоговые</button>
            <button type="button" class="scene-clock-mode" data-clock-style="mechanical" data-sp-i18n="clockMechanical">Механические</button>
        </div>
        <div class="scene-panel-actions">
            <div class="menu_button" id="scene_panel_session_minus_hour" data-sp-i18n="minusHour" data-sp-title="minusHour">− час</div>
            <div class="menu_button" id="scene_panel_session_plus_hour" data-sp-i18n="plusHour" data-sp-title="plusHour">+ час</div>
            <div class="menu_button" id="scene_panel_session_minus_day" data-sp-i18n="minusDay" data-sp-title="minusDay">− день</div>
            <div class="menu_button" id="scene_panel_session_plus_day" data-sp-i18n="plusDay" data-sp-title="plusDay">+ день</div>
        </div>
    </div>

    <div class="scene-panel-stats scene-panel-stats-inline" id="scene_panel_stats_inline">
        <div class="scene-panel-stats-title" data-sp-i18n="statsTitle">📊 Статистика</div>
        <div class="scene-panel-stats-body" id="scene_panel_stats_inline_body"></div>
        <div class="scene-panel-actions scene-panel-actions-row">
            <div class="menu_button" id="scene_panel_stats_inline_refresh" data-sp-i18n="statsRefresh">обновить</div>
            <div class="menu_button" id="scene_panel_stats_inline_reset" data-sp-i18n="statsClear">очистить</div>
        </div>
    </div>
    </div>

    <div class="scene-panel-scene-right">
    <label class="scene-panel-field">
        <span data-sp-i18n="date">📅 Дата словами</span>
        <input type="text" data-scene-field="date" data-sp-ph="datePh" placeholder="12-е, месяц Сиреневой Луны">
    </label>
    <label class="scene-panel-field">
        <span><span data-sp-i18n="place">📍 Место</span> <span class="scene-panel-lock" id="scene_panel_lock_place" data-sp-title="lockPlace" role="button" tabindex="0">🔓</span></span>
        <input type="text" data-scene-field="place" data-sp-ph="placePh" placeholder="Дворец Ночи, покои Ризанда">
    </label>
    <div class="scene-panel-row">
        <label class="scene-panel-field">
            <span data-sp-i18n="time">🕐 Время</span>
            <input type="text" data-scene-field="timeOfDay" data-sp-ph="timePh" placeholder="утро">
            <div class="scene-panel-chips" id="scene_panel_time_hints"></div>
        </label>
        <label class="scene-panel-field">
            <span data-sp-i18n="weather">🌦 Погода</span>
            <input type="text" data-scene-field="weather" data-sp-ph="weatherPh" placeholder="ясно, прохладно">
        </label>
    </div>
    <label class="scene-panel-field">
        <span data-sp-i18n="present">👥 Рядом (через запятую)</span>
        <input type="text" data-scene-field="present" data-sp-ph="presentPh" placeholder="Ризанд, Никс">
        <div class="scene-panel-chips" id="scene_panel_char_hints"></div>
    </label>
    <label class="scene-panel-field">
        <span data-sp-i18n="open">⚡ Висит (каждое с новой строки)</span>
        <textarea data-scene-field="open" rows="3" data-sp-ph="openPh" placeholder="Никс ждёт ответа&#10;Фейра назначила разговор"></textarea>
    </label>
    <label class="scene-panel-field">
        <span data-sp-i18n="mood">🌫 Тон</span>
        <input type="text" data-scene-field="mood" data-sp-ph="moodPh" placeholder="хрупкое перемирие">
    </label>

    <label class="scene-panel-field">
        <span data-sp-i18n="custom">🏷 Доп. поля (ключ=значение, каждое с новой строки)</span>
        <textarea id="scene_panel_custom" rows="2" data-sp-ph="customPh" placeholder="сюжет=погоня&#10;напряжение=высокое"></textarea>
    </label>

    <div class="scene-panel-field">
        <span data-sp-i18n="diag">🩺 Диагностика</span>
        <div id="scene_panel_status" class="scene-panel-stats scene-panel-status"></div>
        <div class="scene-panel-actions scene-panel-actions-row">
            <div class="menu_button" id="scene_panel_rebuild" data-sp-i18n="diagRebuild">🧠 восстановить по контексту</div>
            <div class="menu_button" id="scene_panel_diag" data-sp-i18n="diagStepBack">↩ шаг назад</div>
        </div>
        <div class="scene-panel-actions scene-panel-actions-row">
            <div class="menu_button" id="scene_panel_test_tag" data-sp-i18n="testTagBtn">тест: пример тега</div>
            <div class="menu_button" id="scene_panel_copy_prompt" data-sp-i18n="copyBtn">скопировать инструкцию</div>
            <div class="menu_button" id="scene_panel_reset" data-sp-i18n="reset">сбросить</div>
        </div>
        <div id="scene_panel_diag_result" class="scene-panel-hint"></div>
    </div>
    <label class="checkbox_label scene-panel-check">
        <input type="checkbox" id="scene_panel_inject">
        <span data-sp-i18n="inject">вставлять сцену в промпт</span>
    </label>
    <label class="scene-panel-field scene-panel-inline">
        <span data-sp-i18n="role">роль инжекта</span>
        <select id="scene_panel_role">
            <option value="system">system</option>
            <option value="user">user</option>
            <option value="assistant">assistant</option>
        </select>
    </label>
    <label class="scene-panel-field scene-panel-inline">
        <span data-sp-i18n="theme">🎨 тема панели</span>
        <select id="scene_panel_theme">
            <option value="auto" data-sp-i18n="themeAuto">авто</option>
            <option value="dark" data-sp-i18n="themeDark">тёмная</option>
            <option value="light" data-sp-i18n="themeLight">светлая</option>
        </select>
    </label>
    <label class="checkbox_label scene-panel-check">
        <input type="checkbox" id="scene_panel_floating">
        <span data-sp-i18n="floating">плавающая панель в чате</span>
    </label>
    <label class="checkbox_label scene-panel-check">
        <input type="checkbox" id="scene_panel_weather_integration">
        <span data-sp-i18n="wb">🌦 фон погоды (Weather Background)</span>
    </label>
    <label class="checkbox_label scene-panel-check">
        <input type="checkbox" id="scene_panel_aura_integration">
        <span data-sp-i18n="aura">✨ фон сцены (Magic Aura)</span>
    </label>
    <div class="scene-panel-hint scene-panel-aura-state" id="scene_panel_aura_state"></div>
    <div class="scene-panel-hint scene-panel-aura-layers" id="scene_panel_aura_layers"></div>
    <label class="checkbox_label scene-panel-check">
        <input type="checkbox" id="scene_panel_debug">
        <span data-sp-i18n="debug">🐞 отладка в консоль</span>
    </label>
    <label class="checkbox_label scene-panel-check">
        <input type="checkbox" id="scene_panel_day_rollback">
        <span data-sp-i18n="dayRollback">разрешать откат дня назад</span>
    </label>
    <label class="checkbox_label scene-panel-check">
        <input type="checkbox" id="scene_panel_mobile">
        <span data-sp-i18n="mobileMode">📱 мобильный режим (FAB + компактный календарь)</span>
    </label>

    <div class="scene-panel-credit">by ✦ Selena's Tavern ✦</div>
    <div class="scene-panel-version">v${PANEL_VERSION}</div>
    </div>
    </div>
      </div>
    </div>

    <div class="scene-panel-slide scene-panel-slide-stats">
      <div class="scene-panel-settings">
        <div class="scene-panel-hint" data-sp-i18n="statsHint"></div>
        <div id="scene_panel_stats_body" class="scene-panel-stats"></div>
        <div class="scene-panel-actions scene-panel-actions-row">
          <div class="menu_button" id="scene_panel_stats_refresh" data-sp-i18n="statsRefresh">обновить</div>
          <div class="menu_button" id="scene_panel_stats_reset" data-sp-i18n="statsClear">очистить</div>
        </div>
        <div class="scene-panel-credit">by ✦ Selena's Tavern ✦</div>
        <div class="scene-panel-version">v${PANEL_VERSION}</div>
      </div>
    </div>
  </div>

  <div class="scene-panel-pager" id="scene_panel_pager">
    <span class="scene-panel-dot is-active" data-slide="0" data-sp-title="slideScene"></span>
    <span class="scene-panel-dot" data-slide="1" data-sp-title="slideStats"></span>
  </div>
</div>`;

// ---- Локализация интерфейса панели ----

const LANGS = ['ru', 'en', 'uk', 'sv'];

const I18N = {
    ru: {
        tagHint: 'ИИ обновляет состояние тегом в конце сообщения: <code>[[scene: день=+1; место=Дворец Ночи; время=утро; рядом=Ризанд; висит=разговор с Фейрой]]</code> — тег из текста вырезается.',
        month: 'месяц', prevMonth: 'предыдущий месяц', nextMonth: 'следующий месяц',
        floatPrevDay: 'предыдущий день', floatNextDay: 'следующий день', floatCollapse: 'свернуть', floatHide: 'скрыть',
        dayMinus: '− день', dayPlus: '+ день',
        monthName: 'Название месяца', monthNamePh: 'Сиреневый', daysInMonth: 'Дней в месяце',
        date: '📅 Дата словами', datePh: '12-е, месяц Сиреневой Луны',
        place: '📍 Место', placePh: 'Дворец Ночи, покои Ризанда',
        time: '🕐 Время', timePh: 'утро',
        weather: '🌦 Погода', weatherPh: 'ясно, прохладно',
        present: '👥 Рядом (через запятую)', presentPh: 'Ризанд, Никс',
        open: '⚡ Висит (каждое с новой строки)', openPh: 'Никс ждёт ответа\nФейра назначила разговор',
        mood: '🌫 Тон', moodPh: 'хрупкое перемирие',
        session: '⏱ Сессия:',
        minusHour: '− час', plusHour: '+ час', minusDay: '− день', plusDay: '+ день',
        custom: '🏷 Доп. поля (ключ=значение, каждое с новой строки)', customPh: 'сюжет=погоня\nнапряжение=высокое',
        diag: '🩺 Диагностика', diagStepBack: '↩ шаг назад', diagRebuild: '🧠 восстановить по контексту', reset: 'сбросить',
        inject: 'вставлять сцену в промпт', role: 'роль инжекта',
        theme: '🎨 тема панели', themeAuto: 'авто', themeDark: 'тёмная', themeLight: 'светлая',
        floating: 'плавающая панель в чате', wb: '🌦 фон погоды (Weather Background)',
        aura: '✨ фон сцены (Magic Aura)',
        auraLayers: 'Слои:',
        auraAutoLayers: 'Авто-слои:',
        auraOn: 'Magic Aura: синхронизация включена',
        auraOff: 'Magic Aura подключена, но синхронизация из панели выключена',
        auraManual: 'Magic Aura: выбрана своя сцена — синхронизация на паузе (нажмите галочку, чтобы возобновить)',
        auraDisabled: 'Magic Aura выключена',
        auraMissing: 'Magic Aura не установлена — фон сцены недоступен',
        statsHint: '📊 Статистика этого чата. Свайп вправо или кнопка «✕» — вернуться к сцене.',
        statsRefresh: 'обновить', statsClear: 'очистить', statsTitle: '📊 Статистика',
        day: 'день', noThreads: 'нет открытых нитей', addToPresent: 'добавить в «рядом»',
        statsEmpty: 'пока пусто — появится по мере обновления сцены',
        statsUpdates: 'обновлений', statsMaxDay: 'макс. день', statsChars: 'чаще рядом',
        statsPlaces: 'чаще место', statsTimes: 'время', statsWeather: 'погода',
        diagTags: 'Тегов в последних {n} сообщениях: {count}.', diagSnaps: 'Снимков в истории: {count}.',
        diagFromTag: '✅ Восстановлено из тега сообщения #{n}.',
        diagFromSnap: '✅ Восстановлено из снимка ({time}).',
        diagNothing: '⚠️ Нечего восстанавливать: тегов и снимков нет.',
        diagOldest: '⏮ Это самое раннее состояние в истории снимков.',
        diagRebuildBusy: '⏳ читаю последние сообщения…',
        diagRebuildOk: '✅ Пересобрано по {n} сообщениям: {fields}.',
        diagRebuildNoTag: '⚠️ Модель не вернула тег — сцена не изменена.',
        diagRebuildFail: '⚠️ Не удалось пересобрать сцену: {error}. Попробуй «шаг назад».',
        diagRebuildEmpty: '⚠️ В последних сообщениях недостаточно данных.',
        diagRebuildWaiting: '⏳ Дождись конца генерации — потом пересоберу сцену.',
        diagStatus: 'инжект: {inject} · роль: {role} · сообщений: {msgs} · тегов: {tags}',
        stOn: 'вкл', stOff: 'выкл',
        lastTag: 'последний тег: {tag}',
        testTagBtn: 'тест: пример тега', copyBtn: 'скопировать инструкцию',
        testApplied: '✅ Пример тега применён — панель работает.',
        copyOk: '✅ Скопирована только инструкция (без строки состояния) — вставьте в Author\'s Note.',
        dayRollback: 'разрешать откат дня назад',
        mobileMode: '📱 мобильный режим (FAB + компактный календарь)',
        lockPlace: '📍 Закрепить место — тег ИИ не сможет его изменить',
        unlockPlace: '📍 Открепить место — ИИ снова может его менять',
        copyFail: '⚠️ Не удалось скопировать. Текст инструкции выведен в консоль.',
        debug: '🐞 отладка в консоль',
        slideScene: 'сцена', slideStats: 'статистика',
        enabled: 'расширение включено', openPanel: 'открыть панель сцены',
        drawerHint: 'Календарь, место, состав сцены и открытые нити. ИИ обновляет их тегом <code>[[scene: …]]</code> в конце ответа.<br>Свайп влево — статистика. Alt+Shift+S — открыть панель.',
        timePresets: ['рассвет', 'утро', 'день', 'вечер', 'закат', 'ночь'],
        clockTitle: '🕰 Время в игре',
        clockDawn: 'Рассвет',
        clockDay: 'День',
        clockSunset: 'Закат',
        clockDusk: 'Сумерки',
        clockNight: 'Ночь',
        clockBySession: 'Часы сессии',
        clockByText: 'По сцене',
        clockNotSet: 'время не задано — нажми «+ час» или выбери время суток',
        clockAnalog: 'Аналоговые',
        clockMechanical: 'Механические',
        clockStyleAria: 'Вид часов',
    },
    en: {
        tagHint: 'The AI updates the scene with a tag at the end of a message: <code>[[scene: day=+1; place=Night Palace; time=morning; present=Rhysand; open=talk with Feyre]]</code> — the tag is stripped from the text.',
        month: 'month', prevMonth: 'previous month', nextMonth: 'next month',
        floatPrevDay: 'previous day', floatNextDay: 'next day', floatCollapse: 'collapse', floatHide: 'hide',
        dayMinus: '− day', dayPlus: '+ day',
        monthName: 'Month name', monthNamePh: 'Lilac', daysInMonth: 'Days in month',
        date: '📅 Date in words', datePh: '12th, month of the Lilac Moon',
        place: '📍 Place', placePh: "Night Palace, Rhysand's chambers",
        time: '🕐 Time', timePh: 'morning',
        weather: '🌦 Weather', weatherPh: 'clear, cool',
        present: '👥 Present (comma separated)', presentPh: 'Rhysand, Nyx',
        open: '⚡ Open threads (one per line)', openPh: 'Nyx awaits an answer\nFeyre called a meeting',
        mood: '🌫 Mood', moodPh: 'fragile truce',
        session: '⏱ Session:',
        minusHour: '− hour', plusHour: '+ hour', minusDay: '− day', plusDay: '+ day',
        custom: '🏷 Custom fields (key=value, one per line)', customPh: 'plot=chase\ntension=high',
        diag: '🩺 Diagnostics', diagStepBack: '↩ step back', diagRebuild: '🧠 rebuild from context', reset: 'reset',
        inject: 'inject scene into prompt', role: 'injection role',
        theme: '🎨 panel theme', themeAuto: 'auto', themeDark: 'dark', themeLight: 'light',
        floating: 'floating panel in chat', wb: '🌦 weather background (Weather Background)',
        aura: '✨ scene background (Magic Aura)',
        auraLayers: 'Layers:',
        auraAutoLayers: 'Auto layers:',
        auraOn: 'Magic Aura: sync is on',
        auraOff: 'Magic Aura is installed, but panel sync is off',
        auraManual: 'Magic Aura: custom scene chosen — sync is paused (click the checkbox to resume)',
        auraDisabled: 'Magic Aura is off',
        auraMissing: 'Magic Aura is not installed — scene background unavailable',
        statsHint: '📊 Statistics for this chat. Swipe right or press «✕» to return to the scene.',
        statsRefresh: 'refresh', statsClear: 'clear', statsTitle: '📊 Statistics',
        day: 'day', noThreads: 'no open threads', addToPresent: 'add to present',
        statsEmpty: 'empty so far — will fill as the scene updates',
        statsUpdates: 'updates', statsMaxDay: 'max day', statsChars: 'most present',
        statsPlaces: 'top place', statsTimes: 'time', statsWeather: 'weather',
        diagTags: 'Tags in the last {n} messages: {count}.', diagSnaps: 'Snapshots in history: {count}.',
        diagFromTag: '✅ Restored from tag in message #{n}.',
        diagFromSnap: '✅ Restored from snapshot ({time}).',
        diagNothing: '⚠️ Nothing to restore: no tags and no snapshots.',
        diagOldest: '⏮ This is the earliest state in the snapshot history.',
        diagRebuildBusy: '⏳ reading recent messages…',
        diagRebuildOk: '✅ Rebuilt from {n} messages: {fields}.',
        diagRebuildNoTag: '⚠️ The model returned no tag — scene unchanged.',
        diagRebuildFail: '⚠️ Could not rebuild the scene: {error}. Try "step back".',
        diagRebuildEmpty: '⚠️ Not enough data in recent messages.',
        diagRebuildWaiting: '⏳ Wait for the current generation to finish, then I can rebuild the scene.',
        diagStatus: 'inject: {inject} · role: {role} · messages: {msgs} · tags: {tags}',
        stOn: 'on', stOff: 'off',
        lastTag: 'last tag: {tag}',
        testTagBtn: 'test: sample tag', copyBtn: 'copy instruction',
        testApplied: '✅ Sample tag applied — the panel works.',
        copyOk: '✅ Instruction copied (without the state line) — paste it into Author\'s Note.',
        dayRollback: 'allow rolling the day back',
        mobileMode: '📱 mobile mode (FAB + compact calendar)',
        lockPlace: '📍 Lock the place — the AI tag cannot change it',
        unlockPlace: '📍 Unlock the place — the AI can change it again',
        copyFail: '⚠️ Copy failed. The instruction text was printed to the console.',
        debug: '🐞 console debug',
        slideScene: 'scene', slideStats: 'statistics',
        enabled: 'extension enabled', openPanel: 'open scene panel',
        drawerHint: 'Calendar, place, scene cast and open threads. The AI updates them with a <code>[[scene: …]]</code> tag at the end of a reply.<br>Swipe left for statistics. Alt+Shift+S opens the panel.',
        timePresets: ['dawn', 'morning', 'day', 'evening', 'sunset', 'night'],
        clockTitle: '🕰 In-game time',
        clockDawn: 'Dawn',
        clockDay: 'Day',
        clockSunset: 'Sunset',
        clockDusk: 'Dusk',
        clockNight: 'Night',
        clockBySession: 'Session clock',
        clockByText: 'From the scene',
        clockNotSet: 'time not set — press “+ hour” or pick a time of day',
        clockAnalog: 'Analog',
        clockMechanical: 'Mechanical',
        clockStyleAria: 'Clock style',
    },
    uk: {
        tagHint: 'ШІ оновлює стан тегом наприкінці повідомлення: <code>[[scene: день=+1; місце=Палац Ночі; час=ранок; поруч=Ризанд; висить=розмова з Фейрою]]</code> — тег вирізається з тексту.',
        month: 'місяць', prevMonth: 'попередній місяць', nextMonth: 'наступний місяць',
        floatPrevDay: 'попередній день', floatNextDay: 'наступний день', floatCollapse: 'згорнути', floatHide: 'приховати',
        dayMinus: '− день', dayPlus: '+ день',
        monthName: 'Назва місяця', monthNamePh: 'Бузковий', daysInMonth: 'Днів у місяці',
        date: '📅 Дата словами', datePh: '12-е, місяць Бузкового Місяця',
        place: '📍 Місце', placePh: 'Палац Ночі, покої Ризанду',
        time: '🕐 Час', timePh: 'ранок',
        weather: '🌦 Погода', weatherPh: 'ясно, прохолодно',
        present: '👥 Поруч (через кому)', presentPh: 'Ризанд, Нікс',
        open: '⚡ Висить (кожне з нового рядка)', openPh: 'Нікс чекає відповіді\nФейра призначила розмову',
        mood: '🌫 Тон', moodPh: 'крихке перемир\'я',
        session: '⏱ Сесія:',
        minusHour: '− година', plusHour: '+ година', minusDay: '− день', plusDay: '+ день',
        custom: '🏷 Дод. поля (ключ=значення, кожне з нового рядка)', customPh: 'сюжет=погоня\nнапруга=висока',
        diag: '🩺 Діагностика', diagStepBack: '↩ крок назад', diagRebuild: '🧠 відновити за контекстом', reset: 'скинути',
        inject: 'вставляти сцену в промпт', role: 'роль інжекту',
        theme: '🎨 тема панелі', themeAuto: 'авто', themeDark: 'темна', themeLight: 'світла',
        floating: 'плаваюча панель у чаті', wb: '🌦 фон погоди (Weather Background)',
        aura: '✨ фон сцени (Magic Aura)',
        auraLayers: 'Шари:',
        auraAutoLayers: 'Авто-шари:',
        auraOn: 'Magic Aura: синхронізацію увімкнено',
        auraOff: 'Magic Aura встановлена, але синхронізацію з панелі вимкнено',
        auraManual: 'Magic Aura: обрано власну сцену — синхронізація на паузі (натисніть галочку, щоб відновити)',
        auraDisabled: 'Magic Aura вимкнена',
        auraMissing: 'Magic Aura не встановлена — фон сцени недоступний',
        statsHint: '📊 Статистика цього чату. Свайп вправо або кнопка «✕» — повернутися до сцени.',
        statsRefresh: 'оновити', statsClear: 'очистити', statsTitle: '📊 Статистика',
        day: 'день', noThreads: 'немає відкритих ниток', addToPresent: 'додати до «поруч»',
        statsEmpty: 'поки порожньо — з\'явиться в міру оновлення сцени',
        statsUpdates: 'оновлень', statsMaxDay: 'макс. день', statsChars: 'найчастіше поруч',
        statsPlaces: 'часте місце', statsTimes: 'час', statsWeather: 'погода',
        diagTags: 'Тегів в останніх {n} повідомленнях: {count}.', diagSnaps: 'Знімків в історії: {count}.',
        diagFromTag: '✅ Відновлено з тегу повідомлення #{n}.',
        diagFromSnap: '✅ Відновлено зі знімка ({time}).',
        diagNothing: '⚠️ Немає чого відновлювати: тегів і знімків немає.',
        diagOldest: '⏮ Це найраніший стан в історії знімків.',
        diagRebuildBusy: '⏳ читаю останні повідомлення…',
        diagRebuildOk: '✅ Перезібрано за {n} повідомленнями: {fields}.',
        diagRebuildNoTag: '⚠️ Модель не повернула тег — сцену не змінено.',
        diagRebuildFail: '⚠️ Не вдалося перезібрати сцену: {error}. Спробуй «крок назад».',
        diagRebuildEmpty: '⚠️ В останніх повідомленнях недостатньо даних.',
        diagRebuildWaiting: '⏳ Дочекайся кінця генерації — потім перезберу сцену.',
        diagStatus: 'інжект: {inject} · роль: {role} · повідомлень: {msgs} · тегів: {tags}',
        stOn: 'увімк', stOff: 'вимк',
        lastTag: 'останній тег: {tag}',
        testTagBtn: 'тест: приклад тегу', copyBtn: 'скопіювати інструкцію',
        testApplied: '✅ Приклад тегу застосовано — панель працює.',
        copyOk: '✅ Скопійовано лише інструкцію (без рядка стану) — вставте в Author\'s Note.',
        dayRollback: 'дозволяти відкат дня назад',
        mobileMode: '📱 мобільний режим (FAB + компактний календар)',
        lockPlace: '📍 Закріпити місце — тег ШІ не зможе його змінити',
        unlockPlace: '📍 Відкріпити місце — ШІ знову може його змінювати',
        copyFail: '⚠️ Не вдалося скопіювати. Текст інструкції виведено в консоль.',
        debug: '🐞 відлагодження в консоль',
        slideScene: 'сцена', slideStats: 'статистика',
        enabled: 'розширення увімкнено', openPanel: 'відкрити панель сцени',
        drawerHint: 'Календар, місце, склад сцени та відкриті нитки. ШІ оновлює їх тегом <code>[[scene: …]]</code> наприкінці відповіді.<br>Свайп вліво — статистика. Alt+Shift+S — відкрити панель.',
        timePresets: ['світанок', 'ранок', 'день', 'вечір', 'захід', 'ніч'],
        clockTitle: '🕰 Час у грі',
        clockDawn: 'Світанок',
        clockDay: 'День',
        clockSunset: 'Захід',
        clockDusk: 'Сутінки',
        clockNight: 'Ніч',
        clockBySession: 'Годинник сесії',
        clockByText: 'За сценою',
        clockNotSet: 'час не задано — натисни «+ год» або обери час доби',
        clockAnalog: 'Аналогові',
        clockMechanical: 'Механічні',
        clockStyleAria: 'Вигляд годинника',
    },
    sv: {
        tagHint: 'AI:n uppdaterar scenen med en tagg i slutet av ett meddelande: <code>[[scene: dag=+1; plats=Nattpalatset; tid=morgon; närvarande=Rhysand; trådar=samtal med Feyre]]</code> — taggen klipps bort från texten.',
        month: 'månad', prevMonth: 'föregående månad', nextMonth: 'nästa månad',
        floatPrevDay: 'föregående dag', floatNextDay: 'nästa dag', floatCollapse: 'fäll ihop', floatHide: 'dölj',
        dayMinus: '− dag', dayPlus: '+ dag',
        monthName: 'Månadsnamn', monthNamePh: 'Lila', daysInMonth: 'Dagar per månad',
        date: '📅 Datum i ord', datePh: '12:e, Liljemånens månad',
        place: '📍 Plats', placePh: 'Nattpalatset, Rhysands gemak',
        time: '🕐 Tid', timePh: 'morgon',
        weather: '🌦 Väder', weatherPh: 'klart, svalt',
        present: '👥 Närvarande (kommaseparerat)', presentPh: 'Rhysand, Nyx',
        open: '⚡ Öppna trådar (en per rad)', openPh: 'Nyx väntar på svar\nFeyre bokade ett samtal',
        mood: '🌫 Ton', moodPh: 'skör vapenvila',
        session: '⏱ Session:',
        minusHour: '− timme', plusHour: '+ timme', minusDay: '− dag', plusDay: '+ dag',
        custom: '🏷 Egna fält (nyckel=värde, en per rad)', customPh: 'handling=jakt\nspänning=hög',
        diag: '🩺 Diagnostik', diagStepBack: '↩ steg tillbaka', diagRebuild: '🧠 återställ från kontexten', reset: 'nollställ',
        inject: 'injicera scenen i prompten', role: 'injektionsroll',
        theme: '🎨 panelens tema', themeAuto: 'auto', themeDark: 'mörkt', themeLight: 'ljust',
        floating: 'flytande panel i chatten', wb: '🌦 vederbakgrund (Weather Background)',
        aura: '✨ scenbakgrund (Magic Aura)',
        auraLayers: 'Lager:',
        auraAutoLayers: 'Autolager:',
        auraOn: 'Magic Aura: synken är på',
        auraOff: 'Magic Aura är installerad, men panelsynken är av',
        auraManual: 'Magic Aura: egen scen vald — synken är pausad (klicka på kryssrutan för att återuppta)',
        auraDisabled: 'Magic Aura är avstängd',
        auraMissing: 'Magic Aura är inte installerad — scenbakgrunden är otillgänglig',
        statsHint: '📊 Statistik för denna chatt. Svep åt höger eller tryck «✕» för att gå tillbaka.',
        statsRefresh: 'uppdatera', statsClear: 'rensa', statsTitle: '📊 Statistik',
        day: 'dag', noThreads: 'inga öppna trådar', addToPresent: 'lägg till i närvarande',
        statsEmpty: 'tomt än så länge — fylls på när scenen uppdateras',
        statsUpdates: 'uppdateringar', statsMaxDay: 'högsta dag', statsChars: 'vanligast närvarande',
        statsPlaces: 'vanligaste plats', statsTimes: 'tid', statsWeather: 'väder',
        diagTags: 'Taggar i de senaste {n} meddelandena: {count}.', diagSnaps: 'Ögonblicksbilder i historiken: {count}.',
        diagFromTag: '✅ Återställt från tagg i meddelande #{n}.',
        diagFromSnap: '✅ Återställt från ögonblicksbild ({time}).',
        diagNothing: '⚠️ Inget att återställa: inga taggar och inga ögonblicksbilder.',
        diagOldest: '⏮ Det här är det tidigaste tillståndet i historiken.',
        diagRebuildBusy: '⏳ läser de senaste meddelandena…',
        diagRebuildOk: '✅ Återuppbyggd från {n} meddelanden: {fields}.',
        diagRebuildNoTag: '⚠️ Modellen returnerade ingen tagg — scenen är oförändrad.',
        diagRebuildFail: '⚠️ Kunde inte återbygga scenen: {error}. Prova "steg tillbaka".',
        diagRebuildEmpty: '⚠️ För lite data i de senaste meddelandena.',
        diagRebuildWaiting: '⏳ Vänta tills den pågående genereringen är klar, sedan kan jag återbygga scenen.',
        diagStatus: 'injektion: {inject} · roll: {role} · meddelanden: {msgs} · taggar: {tags}',
        stOn: 'på', stOff: 'av',
        lastTag: 'senaste tagg: {tag}',
        testTagBtn: 'test: exempeltagg', copyBtn: 'kopiera instruktionen',
        testApplied: '✅ Exempeltaggen tillämpad — panelen fungerar.',
        copyOk: '✅ Endast instruktionen kopierades (utan tillståndsraden) — klistra in den i Author\'s Note.',
        dayRollback: 'tillåt att dagen går bakåt',
        mobileMode: '📱 mobilläge (FAB + kompakt kalender)',
        lockPlace: '📍 Lås platsen — AI-taggen kan inte ändra den',
        unlockPlace: '📍 Lås upp platsen — AI:n kan ändra den igen',
        copyFail: '⚠️ Kunde inte kopiera. Instruktionstexten skrevs ut i konsolen.',
        debug: '🐞 konsolldebug',
        slideScene: 'scen', slideStats: 'statistik',
        enabled: 'tillägget aktiverat', openPanel: 'öppna scenpanelen',
        drawerHint: 'Kalender, plats, scenens sällskap och öppna trådar. AI:n uppdaterar dem med en <code>[[scene: …]]</code>-tagg i slutet av svaret.<br>Svep vänster för statistik. Alt+Shift+S öppnar panelen.',
        timePresets: ['gryning', 'morgon', 'dag', 'kväll', 'solnedgång', 'natt'],
        clockTitle: '🕰 Tid i spelet',
        clockDawn: 'Gryning',
        clockDay: 'Dag',
        clockSunset: 'Solnedgång',
        clockDusk: 'Skymning',
        clockNight: 'Natt',
        clockBySession: 'Sessionsklocka',
        clockByText: 'Från scenen',
        clockNotSet: 'tid ej satt — tryck ”+ timme” eller välj tid på dagen',
        clockAnalog: 'Analoga',
        clockMechanical: 'Mekaniska',
        clockStyleAria: 'Klockstil',
    },
};

function getLang() {
    const lang = getSettings().lang;
    return LANGS.includes(lang) ? lang : 'ru';
}

function t(key) {
    const dict = I18N[getLang()] || I18N.ru;
    if (dict[key] !== undefined) return dict[key];
    if (I18N.ru[key] !== undefined) return I18N.ru[key];
    return key;
}

function tf(key, vars) {
    let out = String(t(key));
    Object.entries(vars || {}).forEach(([k, v]) => {
        out = out.split('{' + k + '}').join(String(v));
    });
    return out;
}

// Последнее сообщение диагностики храним как ключи/параметры, чтобы перерисовать
// его при смене языка панели.
let lastDiagParts = [];

function renderDiagResult() {
    const $out = $('#scene_panel_diag_result');
    if ($out.length === 0) return;
    const text = lastDiagParts
        .map((p) => {
            if (!p) return '';
            if (p.key) return p.vars ? tf(p.key, p.vars) : t(p.key);
            return String(p.text ?? '');
        })
        .join(' ');
    $out.text(text);
}

function setDiagParts(parts) {
    lastDiagParts = Array.isArray(parts) ? parts : [];
    renderDiagResult();
}

// Безопасная обёртка: ошибка локализации не должна ломать таверну
function applyLanguage() {
    try {
        applyLanguageInner();
    } catch (e) {
        console.warn('[scene-panel] language apply skipped', e);
    }
}

function applyLanguageInner() {
    const dict = I18N[getLang()] || I18N.ru;
    const has = (key) => Object.prototype.hasOwnProperty.call(dict, key);
    const roots = document.querySelectorAll('#scene_panel_modal, #scene_panel_settings_compact, #scene_panel_float');

    roots.forEach((root) => {
        root.querySelectorAll('[data-sp-i18n]').forEach((el) => {
            const key = el.getAttribute('data-sp-i18n');
            if (has(key)) el.innerHTML = dict[key];
        });
        root.querySelectorAll('[data-sp-ph]').forEach((el) => {
            const key = el.getAttribute('data-sp-ph');
            if (has(key)) el.setAttribute('placeholder', dict[key]);
        });
        root.querySelectorAll('[data-sp-title]').forEach((el) => {
            const key = el.getAttribute('data-sp-title');
            if (has(key)) el.setAttribute('title', dict[key]);
        });
    });

    const lang = getLang();
    document.querySelectorAll('#scene_panel_langs .scene-panel-lang').forEach((el) => {
        el.classList.toggle('is-active', el.getAttribute('data-lang') === lang);
    });

    const state = getState();
    $('#scene_panel_day_label').text(t('day') + ' ' + state.day);
    $('#scene_panel_day_compact').text(t('day') + ' ' + state.day);

    renderCalendar('scene_panel_cal');
    renderCalendar('scene_panel_float_cal');
    renderTimeHints();
    renderCharHints();
    renderStats();
    renderFloating();
    renderDiagResult();
}

let saveSettings = () => {};

function emptyState() {
    return {
        day: 1,
        daysInMonth: 30,
        monthLabel: '',
        date: '',
        place: '',
        timeOfDay: '',
        weather: '',
        present: [],
        open: [],
        mood: '',
        sessionDay: 1,
        sessionHour: 0,
        sessionMinute: 0,
        clockSet: false,
        custom: {},
        locked: [],
    };
}

function getSettings() {
    if (!extension_settings[MODULE] || typeof extension_settings[MODULE] !== 'object') {
        extension_settings[MODULE] = { enabled: true, inject: true, role: 'system', floating: true, floatPos: null, floatPosMobile: null, weatherIntegration: true, auraIntegration: true, theme: 'auto', lang: 'ru', debug: false, allowDayRollback: false, mobile: true, floatPeek: true, fabPos: null, clockStyle: 'mechanical' };
    }
    const s = extension_settings[MODULE];
    if (typeof s.enabled !== 'boolean') s.enabled = true;
    if (typeof s.inject !== 'boolean') s.inject = true;
    if (typeof s.floating !== 'boolean') s.floating = true;
    if (typeof s.role !== 'string') s.role = 'system';
    if (typeof s.weatherIntegration !== 'boolean') s.weatherIntegration = true;
    if (typeof s.auraIntegration !== 'boolean') s.auraIntegration = true;
    if (typeof s.theme !== 'string') s.theme = 'auto';
    if (!LANGS.includes(s.lang)) s.lang = 'ru';
    if (typeof s.debug !== 'boolean') s.debug = false;
    if (typeof s.allowDayRollback !== 'boolean') s.allowDayRollback = false;
    if (typeof s.mobile !== 'boolean') s.mobile = true;
    if (typeof s.floatPeek !== 'boolean') s.floatPeek = true;
    if (s.clockStyle !== 'analog' && s.clockStyle !== 'mechanical') s.clockStyle = 'mechanical';
    if (s.fabPos && (typeof s.fabPos.x !== 'number' || typeof s.fabPos.y !== 'number')) s.fabPos = null;
    if (s.floatPosMobile && (typeof s.floatPosMobile.x !== 'number' || typeof s.floatPosMobile.y !== 'number')) s.floatPosMobile = null;
    if (s.floatPos && (typeof s.floatPos.x !== 'number' || typeof s.floatPos.y !== 'number')) s.floatPos = null;
    return s;
}

function isEnabled() {
    return getSettings().enabled !== false;
}

function getState() {
    if (!chat_metadata[MODULE] || typeof chat_metadata[MODULE] !== 'object') {
        chat_metadata[MODULE] = emptyState();
    }
    const s = chat_metadata[MODULE];
    const day = Number(s.day);
    s.day = Number.isFinite(day) && day > 0 ? Math.round(day) : 1;
    const dim = Number(s.daysInMonth);
    s.daysInMonth = Number.isFinite(dim) && dim >= MIN_MONTH && dim <= MAX_MONTH ? Math.round(dim) : 30;
    if (typeof s.monthLabel !== 'string') s.monthLabel = '';
    for (const k of ['date', 'place', 'timeOfDay', 'weather', 'mood']) {
        if (typeof s[k] !== 'string') s[k] = '';
    }
    if (!Array.isArray(s.present)) s.present = [];
    if (!Array.isArray(s.open)) s.open = [];
    s.present = s.present.filter((x) => typeof x === 'string' && x.trim().length > 0);
    s.open = s.open.filter((x) => typeof x === 'string' && x.trim().length > 0);
    const sd = Number(s.sessionDay);
    s.sessionDay = Number.isFinite(sd) && sd > 0 ? Math.round(sd) : 1;
    const sh = Number(s.sessionHour);
    s.sessionHour = Number.isFinite(sh) && sh >= 0 && sh <= 23 ? Math.round(sh) : 0;
    const sm = Number(s.sessionMinute);
    s.sessionMinute = Number.isFinite(sm) && sm >= 0 && sm <= 59 ? Math.round(sm) : 0;
    // Часы сессии заданы пользователем вручную (а не просто значение 00:00 по умолчанию).
    // Нужен Magic Aura, чтобы dayCycle не брал полночь вместо текста «вечер».
    if (typeof s.clockSet !== 'boolean') s.clockSet = false;
    if (!s.custom || typeof s.custom !== 'object' || Array.isArray(s.custom)) s.custom = {};
    if (!Array.isArray(s.locked)) s.locked = [];
    s.locked = s.locked.filter((x) => x === 'place');
    return s;
}

// Поле, которое тег ИИ не имеет права менять (закреплено пользователем)
function isLocked(field) {
    return getState().locked.includes(field);
}

// Выкидывает из патча закреплённые поля — и для тегов ИИ, и для пересборки
function respectLocks(patch) {
    for (const field of getState().locked) delete patch[field];
    return patch;
}

function monthIndex(state) {
    return Math.floor((state.day - 1) / state.daysInMonth) + 1;
}

function dayOfMonth(state) {
    return ((state.day - 1) % state.daysInMonth) + 1;
}

function absoluteDay(state, month, dom) {
    return (month - 1) * state.daysInMonth + dom;
}

function monthTitle(state) {
    const idx = monthIndex(state);
    const label = state.monthLabel.trim();
    return label ? label + ' · ' + idx : t('month') + ' ' + idx;
}

// Часы:минуты с ведущими нулями
function pad2(n) {
    return String(n).padStart(2, '0');
}

// Счётчик времени сессии: день + часы:минуты
function elapsedTimeString(state) {
    return t('day') + ' ' + state.sessionDay + ', ' + pad2(state.sessionHour) + ':' + pad2(state.sessionMinute);
}

/* ---- визуальные часы времени в игре ---- */

// Те же фазы и границы, что у освещения Magic Aura 0.17.0, чтобы стрелки
// часов, подпись фазы и свет в Aura говорили об одном и том же времени.
const SP_CLOCK_PHASES = [
    { id: 'dawn', labelKey: 'clockDawn', icon: '🌅', from: 4.5, to: 8, hour: 6, minute: 0 },
    { id: 'day', labelKey: 'clockDay', icon: '☀️', from: 8, to: 17, hour: 12, minute: 30 },
    { id: 'sunset', labelKey: 'clockSunset', icon: '🌇', from: 17, to: 19.5, hour: 18, minute: 15 },
    { id: 'dusk', labelKey: 'clockDusk', icon: '🌆', from: 19.5, to: 22, hour: 20, minute: 30 },
    { id: 'night', labelKey: 'clockNight', icon: '🌙', from: 22, to: 4.5, hour: 23, minute: 30 },
];

function spClockPhaseForHour(hour) {
    const h = ((((Number(hour) || 0) % 24) + 24) % 24);
    for (const p of SP_CLOCK_PHASES) {
        if (p.from <= p.to ? h >= p.from && h < p.to : h >= p.from || h < p.to) return p.id;
    }
    return 'night';
}

function spClockTextPhase(text) {
    const s = String(text || '').toLowerCase();
    if (!s) return null;
    if (/сумерк|сутінки|dusk|twilight|skymning/.test(s)) return 'dusk';
    if (/рассвет|утр|світанок|ранок|dawn|morning|gryning|morgon/.test(s)) return 'dawn';
    if (/закат|вечер|захід|вечір|sunset|evening|solnedgång|kväll/.test(s)) return 'sunset';
    if (/ноч|ніч|night|natt/.test(s)) return 'night';
    if (/день|полдень|day|noon|dag/.test(s)) return 'day';
    return null;
}

/**
 * Что показывают часы:
 *  - clockSet=true — точное время сессии (sessionHour:sessionMinute);
 *  - clockSet=false, но timeOfDay — «утро/вечер/сумерки/ночь…» — примерное
 *    время этой фазы (как в Magic Aura: 06:00, 12:30, 18:15, 20:30, 23:30);
 *  - иначе — время сессии (обычно 00:00) и подсказка, что время не задано.
 */
function sceneClockInfo(state) {
    let hour = ((((Number(state.sessionHour) || 0) % 24) + 24) % 24);
    let minute = ((((Number(state.sessionMinute) || 0) % 60) + 60) % 60);
    const txt = String(state.timeOfDay || '').trim();
    const textPhase = spClockTextPhase(txt);
    let approximate = false;
    let source = 'session';
    const approxPhase = !state.clockSet && textPhase ? textPhase : null;
    let phaseId = spClockPhaseForHour(hour + minute / 60);
    if (approxPhase) {
        const p = SP_CLOCK_PHASES.find((x) => x.id === approxPhase);
        if (p) {
            hour = p.hour;
            minute = p.minute;
            phaseId = p.id;
            approximate = true;
            source = 'text';
        }
    }
    const phase = SP_CLOCK_PHASES.find((x) => x.id === phaseId) || SP_CLOCK_PHASES[SP_CLOCK_PHASES.length - 1];
    let sub;
    if (source === 'text') sub = t('clockByText') + ' · ' + txt;
    else if (state.clockSet) sub = t('clockBySession');
    else sub = t('clockNotSet');
    return {
        hour,
        minute,
        phaseId: phase.id,
        phaseIcon: phase.icon,
        phaseLabel: t(phase.labelKey),
        timeText: pad2(Math.floor(hour)) + ':' + pad2(minute),
        dayText: t('day') + ' ' + state.sessionDay,
        approximate,
        source,
        sub,
    };
}

function renderSceneClock(state) {
    const $clock = $('#scene_panel_clock');
    if ($clock.length === 0) return;
    const info = sceneClockInfo(state);
    const style = getSettings().clockStyle === 'analog' ? 'analog' : 'mechanical';
    $clock.attr('data-sp-phase', info.phaseId);
    $clock.attr('data-sp-style', style);
    $clock.attr('aria-label', t('clockTitle') + ': ' + info.timeText + ', ' + info.dayText + ', ' + info.phaseLabel);
    const $time = $('#scene_panel_clock_time');
    $time.text((info.approximate ? '≈' : '') + info.timeText).toggleClass('is-approx', info.approximate);
    $('#scene_panel_clock_day').text(info.dayText);
    $('#scene_panel_clock_phase').text(info.phaseIcon + ' ' + info.phaseLabel);
    $('#scene_panel_clock_sub').text(info.sub);
    $clock.closest('.scene-clock-field').find('.scene-clock-mode').each(function () {
        const on = $(this).attr('data-clock-style') === style;
        $(this).toggleClass('is-active', on).attr('aria-pressed', on ? 'true' : 'false');
    });
    const minAngle = info.minute * 6;
    const hourAngle = (info.hour % 12) * 30 + info.minute * 0.5;
    $clock.find('.scene-clock-minute-hand').attr('transform', 'rotate(' + minAngle + ' 50 50)');
    $clock.find('.scene-clock-hour-hand').attr('transform', 'rotate(' + hourAngle + ' 50 50)');
}

// Сдвиг часов сессии (с переносом через сутки, не ниже day 1 / 00:00)
function shiftSessionHour(delta) {
    const state = getState();
    const info = sceneClockInfo(state);
    // Если точное время ещё не задано, а есть только текстовое описание
    // («вечер» → ≈18:15), отсчитываем час от примерного времени фазы, а не от 00:00.
    const fromText = !state.clockSet && info.source === 'text';
    const baseHour = fromText ? info.hour : Number(state.sessionHour) || 0;
    const baseMinute = fromText ? info.minute : Number(state.sessionMinute) || 0;
    let total = state.sessionDay * 1440 + baseHour * 60 + baseMinute + delta * 60;
    const minTotal = 1440; // day 1, 00:00
    if (total < minTotal) total = minTotal;
    state.sessionDay = Math.floor(total / 1440);
    const rest = total % 1440;
    state.sessionHour = Math.floor(rest / 60);
    state.sessionMinute = rest % 60;
    state.clockSet = true;
    commit();
    recordSnapshot();
    syncPrompt();
    refresh();
    applyAuraEffect();
}

// Сдвиг дней сессии (не ниже 1)
function shiftSessionDay(delta) {
    const state = getState();
    state.sessionDay = Math.max(1, state.sessionDay + delta);
    state.clockSet = true;
    commit();
    recordSnapshot();
    syncPrompt();
    refresh();
    applyAuraEffect();
}

function commit() {
    try {
        saveMetadataDebounced();
    } catch (e) {
        console.warn('[scene-panel] metadata save failed', e);
    }
    renderFloating();
}

function sceneText(state) {
    const parts = [];
    const dom = dayOfMonth(state);
    parts.push('Сцена: день ' + state.day + ' (месяц ' + monthIndex(state) + ', ' + dom + '-е)');
    if (state.monthLabel.trim()) parts.push('месяц: ' + state.monthLabel.trim());
    if (state.date) parts.push('дата: ' + state.date);
    if (state.place) parts.push('место: ' + state.place);
    const when = [state.timeOfDay, state.weather].filter(Boolean).join(', ');
    if (when) parts.push('обстановка: ' + when);
    if (state.present.length > 0) parts.push('рядом: ' + state.present.join(', '));
    if (state.open.length > 0) parts.push('не закрыто: ' + state.open.join('; '));
    if (state.mood) parts.push('тон: ' + state.mood);
    const customKeys = Object.keys(state.custom || {});
    if (customKeys.length > 0) {
        parts.push('доп: ' + customKeys.map((k) => k + '=' + state.custom[k]).join('; '));
    }
    const lockNote = isLocked('place')
        ? ' Место закреплено пользователем: не меняй его, даже если в истории есть другие локации.'
        : '';
    return parts.join('. ') + '. Это текущее состояние сцены. Продолжай именно эту сцену — не начинай её заново в другом месте, не пересказывай прошлые сцены и не отвечай на старые события, если они не следуют из последних сообщений. Место меняется только тогда, когда в ответе прямо описан переход.' + lockNote + ' ' + sceneInstructionText();
}

// Только требование к формату — без состояния сцены (для Author's Note)
function sceneInstructionText() {
    /* Если Magic Aura на месте, разрешаем модели назвать конкретный фон.
       Без неё поле было бы мусором в промпте, поэтому подсказка условная. */
    const auraHint = auraApi() && getSettings().auraIntegration
        ? ' При желании добавь необязательное поле аура=… — слово сцены Magic Aura (сакура, магия, гроза, пустыня, торт).'
        : '';
    return 'ОБЯЗАТЕЛЬНО: в самом конце КАЖДОГО ответа добавляй ровно одну служебную строку формата ' +
        '[[scene: день=…; место=…; время=…; рядом=…; висит=…; тон=…; погода=…]], подставив актуальные значения. ' +
        'В поле «день» указывай +1, если по сюжету наступил следующий день, или итоговый номер дня; если день не сменился — повтори текущий номер дня. ' +
        'Если ничего не изменилось — просто повтори текущие значения.' +
        auraHint +
        ' Не упоминай эту строку в тексте ответа и не оборачивай её в блок кода.';
}

function injectionRole() {
    const role = getSettings().role;
    if (role === 'user') return extension_prompt_roles.USER;
    if (role === 'assistant') return extension_prompt_roles.ASSISTANT;
    return extension_prompt_roles.SYSTEM;
}

function syncPrompt() {
    const settings = getSettings();
    if (!settings.inject || !isEnabled()) {
        setExtensionPrompt(PROMPT_KEY, '', extension_prompt_types.NONE, 0, false, extension_prompt_roles.SYSTEM);
        return;
    }
    setExtensionPrompt(PROMPT_KEY, sceneText(getState()), extension_prompt_types.IN_PROMPT, 0, false, injectionRole());
}

function renderCalendar(targetId) {
    const $root = $('#' + targetId);
    if ($root.length === 0) return;
    const state = getState();
    const dom = dayOfMonth(state);

    $root.find('.scene-cal-title').text(monthTitle(state));
    const $grid = $root.find('.scene-cal-grid').empty();
    for (let d = 1; d <= state.daysInMonth; d++) {
        const classes = ['scene-cal-day'];
        if (d === dom) classes.push('is-today');
        if (d > dom) classes.push('is-future');
        $grid.append(
            $('<div>')
                .addClass(classes.join(' '))
                .attr('data-cal-day', String(d))
                .text(String(d)),
        );
    }
}

function renderFloating() {
    const $float = $('#scene_panel_float');
    if ($float.length === 0) return;
    if (!isEnabled() || !getSettings().floating) {
        $float.hide();
        return;
    }
    $float.show();
    applyFloatPos();
    const state = getState();
    $float.find('#scene_panel_float_day').text(t('day') + ' ' + state.day);
    $float.find('#scene_panel_float_place').text(state.place || '—');
    $float.find('#scene_panel_float_when').text([state.timeOfDay, state.weather].filter(Boolean).join(' · '));
    $float.find('#scene_panel_float_present').text(state.present.length > 0 ? state.present.join(' · ') : '—');
    $float.find('#scene_panel_float_mood').text(state.mood || '');
    const $open = $float.find('#scene_panel_float_open').empty();
    if (state.open.length === 0) {
        $open.append($('<div>').addClass('scene-panel-float-empty').text(t('noThreads')));
    } else {
        state.open.forEach((line) => $open.append($('<div>').addClass('scene-panel-float-thread').text('✦ ' + line)));
    }
}

function refresh() {
    const state = getState();
    const $panel = $('#scene_panel_settings');
    if ($panel.length > 0) {
        $panel.find('[data-scene-field]').each(function () {
            // Не перезаписываем поле, в котором сейчас печатают: иначе пробел/Enter
            // обрезаются нормализацией и каретка прыгает в конец.
            if (document.activeElement === this) return;
            const field = $(this).attr('data-scene-field');
            const value = state[field];
            if ($(this).is('textarea') || $(this).is('input')) {
                const text = Array.isArray(value) ? value.join(field === 'open' ? '\n' : ', ') : String(value ?? '');
                if ($(this).val() !== text) $(this).val(text);
            }
        });
        $('#scene_panel_day_label').text(t('day') + ' ' + state.day);
        $('#scene_panel_day_compact').text(t('day') + ' ' + state.day);
        const locked = isLocked('place');
        const lockKey = locked ? 'unlockPlace' : 'lockPlace';
        $('#scene_panel_lock_place')
            .text(locked ? '🔒' : '🔓')
            .toggleClass('is-locked', locked)
            .attr('data-sp-title', lockKey)
            .attr('title', t(lockKey));
        $('#scene_panel_enabled').prop('checked', isEnabled());
        $('#scene_panel_topbtn').toggle(isEnabled());
        $panel.find('#scene_panel_month_label').val(state.monthLabel);
        $panel.find('#scene_panel_month_len').val(String(state.daysInMonth));
        $panel.find('#scene_panel_inject').prop('checked', getSettings().inject);
        $panel.find('#scene_panel_floating').prop('checked', getSettings().floating);
        $panel.find('#scene_panel_role').val(getSettings().role);
        $panel.find('#scene_panel_weather_integration').prop('checked', getSettings().weatherIntegration);
        refreshAuraUi();
        $panel.find('#scene_panel_debug').prop('checked', !!getSettings().debug);
        $panel.find('#scene_panel_day_rollback').prop('checked', !!getSettings().allowDayRollback);
        $panel.find('#scene_panel_mobile').prop('checked', !!getSettings().mobile);
        $panel.find('#scene_panel_theme').val(getSettings().theme);
        $panel.find('#scene_panel_elapsed_display').text(elapsedTimeString(state));
        renderSceneClock(state);
        const customText = Object.entries(state.custom || {}).map(([k, v]) => k + '=' + v).join('\n');
        const $custom = $panel.find('#scene_panel_custom');
        if (document.activeElement !== $custom[0]) $custom.val(customText);
        renderCalendar('scene_panel_cal');
        renderStats();
        renderStatus();
        renderCharHints();
        renderTimeHints();
    }
    applyTheme();
    applyMobileMode();
    renderFloating();
    renderCalendar('scene_panel_float_cal');
    renderFabBadge();
}

function readForm() {
    const state = getState();
    // Ручная правка главнее свайпов: базовую копию больше не откатываем.
    delete chat_metadata[BEFORE_KEY];
    const customBefore = JSON.stringify(state.custom || {});
    const read = (field) => {
        const $el = $('#scene_panel_settings [data-scene-field="' + field + '"]');
        return $el.length > 0 ? String($el.val() ?? '') : '';
    };
    const split = (raw, re) => raw.split(re).map((x) => x.trim()).filter(Boolean);
    state.date = read('date');
    state.place = read('place');
    state.timeOfDay = read('timeOfDay');
    state.weather = read('weather');
    state.mood = read('mood');
    state.present = split(read('present'), /[,\n]/);
    state.open = split(read('open'), /\n/);
    // Произвольные поля: строки "ключ=значение"
    const customRaw = $('#scene_panel_settings #scene_panel_custom').val();
    if (typeof customRaw === 'string') {
        const custom = {};
        customRaw.split('\n').forEach((line) => {
            const s = line.trim();
            if (!s) return;
            const i = s.indexOf('=');
            if (i <= 0) return;
            custom[s.slice(0, i).trim()] = s.slice(i + 1).trim();
        });
        state.custom = custom;
    }
    const customChanged = customBefore !== JSON.stringify(state.custom || {});
    commit();
    recordSnapshot();
    scheduleStats();
    syncPrompt();
    refresh();
    applyWeatherEffect();
    applyAuraEffect(false, customChanged && hasAuraField(state.custom));
}

function shiftDay(delta) {
    const state = getState();
    state.day = Math.max(1, state.day + delta);
    commit();
    recordSnapshot();
    syncPrompt();
    refresh();
    applyAuraEffect();
}

function setDayOfMonth(dom) {
    const state = getState();
    state.day = absoluteDay(state, monthIndex(state), dom);
    commit();
    recordSnapshot();
    syncPrompt();
    refresh();
    applyAuraEffect();
}

function shiftMonth(delta) {
    const state = getState();
    const target = Math.max(1, monthIndex(state) + delta);
    state.day = absoluteDay(state, target, Math.min(dayOfMonth(state), state.daysInMonth));
    commit();
    recordSnapshot();
    syncPrompt();
    refresh();
    applyAuraEffect();
}

// Значение-заглушка вида «…» или «...» — его нельзя записывать в сцену
function isPlaceholderValue(value) {
    return /^[.\u2026\s]+$/.test(value);
}

function parseTag(body) {
    const out = {};
    const state = getState();
    for (const rawChunk of body.split(';')) {
        const chunk = rawChunk.trim();
        if (!chunk) continue;
        const eq = chunk.indexOf('=');
        const colon = chunk.indexOf(':');
        let sep = -1;
        if (eq >= 0 && (colon < 0 || eq < colon)) sep = eq;
        else sep = colon;
        if (sep < 0) continue;
        const keyRaw = chunk.slice(0, sep).trim();
        const key = keyRaw.toLowerCase();
        const value = chunk.slice(sep + 1).trim();
        // Модель скопировала шаблон и оставила «…» — пропускаем такое значение
        if (isPlaceholderValue(value)) continue;
        const field = KEY_ALIASES[key];
        if (!field) {
            // Произвольные поля: сохраняем как есть (кроме служебного времени сессии)
            if (key === 'время_сессии' || key === 'time_session') continue;
            if (!out.custom) out.custom = {};
            out.custom[keyRaw] = value;
            continue;
        }
        if (field === 'day') {
            if (value === '+1' || value === 'следующий' || value === 'наступний' || value === 'nästa' || value === 'nasta') {
                out.day = state.day + 1;
            } else {
                const n = parseInt(value, 10);
                if (Number.isFinite(n) && n > 0) {
                    // Защита от отката дня назад из устаревшего Author's Note
                    if (n < state.day && !getSettings().allowDayRollback) {
                        if (getSettings().debug) {
                            console.debug('[scene-panel] откат дня проигнорирован:', n, '<', state.day);
                        }
                    } else {
                        out.day = n;
                    }
                }
            }
            continue;
        }
        if (field === 'present') {
            out.present = value.split(',').map((x) => x.trim()).filter(Boolean);
            continue;
        }
        if (field === 'open') {
            out.open = value.split(/[;|]/).map((x) => x.trim()).filter(Boolean);
            continue;
        }
        out[field] = value;
    }
    return out;
}

function handleMessage(messageId) {
    try {
        if (!isEnabled()) return;
        const message = getContext().chat?.[messageId];
        if (!message || typeof message.mes !== 'string') return;

        msgSeen += 1;
        renderStatus();

        // Свайп: возвращаем состояние к тому, что было до этого сообщения,
        // иначе правки отклонённых вариантов остаются в сцене.
        const restored = restoreBaseline(messageId);

        const tag = findSceneTag(message.mes);
        if (!tag) {
            if (restored) {
                commit();
                syncPrompt();
                refresh();
                applyWeatherEffect();
                applyAuraEffect();
            }
            if (getSettings().debug) {
                console.debug('[scene-panel] тег не найден в сообщении #' + messageId, {
                    length: message.mes.length,
                    tail: message.mes.slice(-160),
                });
            }
            return;
        }

        tagSeen += 1;
        lastTagPreview = tag.body.slice(0, 120);
        lastTagPattern = tag.index;

        const patch = parseTag(tag.body);
        const auraFresh = Boolean(patch && patch.custom && hasAuraField(patch.custom));
        if (patch && patch.custom) {
            Object.assign(getState().custom, patch.custom);
            delete patch.custom;
        }
        respectLocks(patch);
        if (Object.keys(patch).length > 0) {
            Object.assign(getState(), patch);
        }

        if (getSettings().debug) {
            console.debug('[scene-panel] тег найден', { pattern: tag.index, patch });
        }

        message.mes = stripSceneTag(message.mes, tag);
        cleanMessageTags(message);
        try {
            updateMessageBlock(messageId, message, { rerenderMessage: true });
        } catch (renderError) {
            // Сообщение могло ещё не отрисоваться в DOM — сцену это не должно ломать.
            console.warn('[scene-panel] message rerender skipped', renderError);
        }
        commit();
        recordSnapshot();
        trackStats(getState());
        syncPrompt();
        refresh();
        applyWeatherEffect();
        applyAuraEffect(false, auraFresh);
    } catch (e) {
        console.error('[scene-panel] tag handling failed', e);
    }
}

// ---- Подсказки из контекста чата ----

// Имена персонажей, известные таверне (плюс имя пользователя-персоны)
function collectCharacterNames() {
    const ctx = getContext();
    const names = [];
    try {
        (ctx.characters || []).forEach((c) => {
            if (c && typeof c.name === 'string') names.push(c.name);
        });
    } catch (e) {
        /* ignore */
    }
    if (typeof ctx.name1 === 'string') names.push(ctx.name1);
    if (typeof ctx.name2 === 'string') names.push(ctx.name2);
    const seen = new Set();
    return names
        .map((n) => n.trim())
        .filter((n) => n && !seen.has(n.toLowerCase()) && seen.add(n.toLowerCase()));
}

// Чипы «＋ Имя» для поля «Рядом» — только те, кто реально упомянут недавно
function renderCharHints() {
    const $box = $('#scene_panel_char_hints');
    if ($box.length === 0) return;
    const state = getState();
    const chat = getContext().chat ?? [];
    const recent = chat
        .slice(Math.max(0, chat.length - 10))
        .map((m) => (typeof m?.mes === 'string' ? m.mes : ''))
        .join('\n');
    const present = new Set((state.present || []).map((p) => p.toLowerCase()));
    const candidates = collectCharacterNames()
        .filter((n) => !present.has(n.toLowerCase()) && recent.includes(n))
        .slice(0, 8);

    $box.empty();
    candidates.forEach((name) => {
        $box.append(
            $('<span>')
                .addClass('scene-panel-chip')
                .attr('title', t('addToPresent'))
                .text('＋ ' + name)
                .on('click', () => {
                    const st = getState();
                    if (!st.present.some((p) => p.toLowerCase() === name.toLowerCase())) {
                        st.present.push(name);
                        commit();
                        recordSnapshot();
                        syncPrompt();
                        refresh();
                        applyAuraEffect();
                    }
                }),
        );
    });
    $box.toggle(candidates.length > 0);
}

// Быстрые чипы времени суток
function renderTimeHints() {
    const $box = $('#scene_panel_time_hints');
    if ($box.length === 0) return;
    const presets = Array.isArray(t('timePresets')) ? t('timePresets') : I18N.ru.timePresets;
    const current = (getState().timeOfDay || '').trim().toLowerCase();
    $box.empty();
    presets.forEach((label) => {
        $box.append(
            $('<span>')
                .addClass('scene-panel-chip')
                .toggleClass('is-active', current === label)
                .text(label)
                .on('click', () => {
                    const st = getState();
                    st.timeOfDay = current === label ? '' : label;
                    commit();
                    recordSnapshot();
                    syncPrompt();
                    refresh();
                    applyAuraEffect();
                }),
        );
    });
}

// ---- История снимков сцены и диагностика ----

const HISTORY_KEY = MODULE + '_history';
const MAX_SNAPSHOTS = 20;
const DIAG_SCAN = 12;
const STATS_KEY = MODULE + '_stats';
const BEFORE_KEY = MODULE + '_before';

// Состояние до генерации последнего сообщения. Нужно для свайпов:
// каждый вариант считается от состояния «до этого сообщения», иначе теги
// отклонённых свайпов накапливаются, и сцена уползает сама по себе.
function saveBaseline(id) {
    const before = chat_metadata[BEFORE_KEY];
    if (before && before.id === id) return;
    chat_metadata[BEFORE_KEY] = { id, state: JSON.parse(JSON.stringify(getState())) };
}

function restoreBaseline(id) {
    const before = chat_metadata[BEFORE_KEY];
    if (!before || before.id !== id || !before.state) return false;
    const locked = getState().locked;
    Object.assign(getState(), JSON.parse(JSON.stringify(before.state)));
    getState().locked = locked;
    return true;
}

// ---- Статистика сессии ----

function getStats() {
    if (!chat_metadata[STATS_KEY] || typeof chat_metadata[STATS_KEY] !== 'object') {
        chat_metadata[STATS_KEY] = {
            updates: 0,
            firstTs: 0,
            lastTs: 0,
            maxDay: 1,
            places: {},
            times: {},
            weather: {},
            chars: {},
        };
    }
    const st = chat_metadata[STATS_KEY];
    for (const k of ['places', 'times', 'weather', 'chars']) {
        if (!st[k] || typeof st[k] !== 'object' || Array.isArray(st[k])) st[k] = {};
    }
    if (!Number.isFinite(Number(st.updates))) st.updates = 0;
    if (!Number.isFinite(Number(st.maxDay))) st.maxDay = 1;
    return st;
}

function bump(obj, key) {
    if (typeof key !== 'string') return;
    const k = key.trim();
    if (!k) return;
    obj[k] = (obj[k] || 0) + 1;
}

// Считает статистику по текущему состоянию сцены
function trackStats(state) {
    try {
        const st = getStats();
        st.updates += 1;
        st.lastTs = Date.now();
        if (!st.firstTs) st.firstTs = st.lastTs;
        st.maxDay = Math.max(st.maxDay || 1, Number(state.day) || 1);
        bump(st.places, state.place);
        bump(st.times, state.timeOfDay);
        bump(st.weather, state.weather);
        (state.present || []).forEach((c) => bump(st.chars, c));
    } catch (e) {
        console.warn('[scene-panel] stats failed', e);
    }
}

// Дебаунс: при наборе текста считаем один раз
let statsTimer = null;
function scheduleStats() {
    if (statsTimer) clearTimeout(statsTimer);
    statsTimer = setTimeout(() => {
        statsTimer = null;
        trackStats(getState());
        renderStats();
    }, 900);
}

function topList(obj, limit = 3) {
    return Object.entries(obj || {})
        .filter(([, v]) => Number(v) > 0)
        .sort((a, b) => b[1] - a[1])
        .slice(0, limit);
}

// Короткий статус: включён ли инжект, сколько сообщений видели, сколько тегов поймали
function renderStatus() {
    const $box = $('#scene_panel_status');
    if ($box.length === 0) return;
    const s = getSettings();
    const last = lastTagPreview ? tf('lastTag', { tag: lastTagPreview }) : tf('lastTag', { tag: '—' });
    $box.empty();
    $box.append($('<div>').text(tf('diagStatus', {
        inject: s.inject ? t('stOn') : t('stOff'),
        role: s.role,
        msgs: msgSeen,
        tags: tagSeen,
    })));
    $box.append($('<div>').text(last));
}

// Одна категория: заголовок + строки с полосками (доля от максимума)
function statBlock(title, list) {
    const block = document.createElement('div');
    block.className = 'sp-stat-block';
    const head = document.createElement('div');
    head.className = 'sp-stat-title';
    head.textContent = title;
    block.append(head);

    const max = list[0][1] || 1;
    for (const [name, value] of list) {
        const row = document.createElement('div');
        row.className = 'sp-stat-row';

        const line = document.createElement('div');
        line.className = 'sp-stat-line';
        const label = document.createElement('span');
        label.className = 'sp-stat-name';
        label.textContent = name;
        label.title = name;
        const count = document.createElement('span');
        count.className = 'sp-stat-val';
        count.textContent = value;
        line.append(label, count);

        const track = document.createElement('div');
        track.className = 'sp-stat-track';
        const fill = document.createElement('i');
        fill.style.width = Math.max(6, Math.round((value / max) * 100)) + '%';
        track.append(fill);

        row.append(line, track);
        block.append(row);
    }
    return block;
}

function renderStats() {
    const $bodies = $('#scene_panel_stats_body, #scene_panel_stats_inline_body');
    if ($bodies.length === 0) return;
    const st = getStats();
    $bodies.empty();
    if (!st.updates) {
        $bodies.each(function () {
            $(this).append($('<div>').addClass('scene-panel-hint').text(t('statsEmpty')));
        });
        return;
    }

    const root = document.createElement('div');
    root.className = 'sp-stats';

    const kpis = document.createElement('div');
    kpis.className = 'sp-stat-kpis';
    for (const [value, label] of [[st.updates, t('statsUpdates')], [st.maxDay, t('statsMaxDay')]]) {
        const kpi = document.createElement('div');
        kpi.className = 'sp-stat-kpi';
        const num = document.createElement('b');
        num.textContent = value;
        const cap = document.createElement('span');
        cap.textContent = label;
        kpi.append(num, cap);
        kpis.append(kpi);
    }
    root.append(kpis);

    const sections = [
        ['📍 ' + t('statsPlaces'), topList(st.places, 4)],
        ['👥 ' + t('statsChars'), topList(st.chars, 4)],
        ['🕐 ' + t('statsTimes'), topList(st.times, 4)],
        ['☁️ ' + t('statsWeather'), topList(st.weather, 3)],
    ];
    for (const [title, list] of sections) {
        if (list.length) root.append(statBlock(title, list));
    }

    $bodies.each(function () {
        this.append(root.cloneNode(true));
    });
}

// ---- Тема панели ----

function resolveTheme() {
    const mode = getSettings().theme;
    if (mode === 'dark' || mode === 'light') return mode;
    try {
        const bg = getComputedStyle(document.body).backgroundColor || '';
        const nums = bg.match(/\d+/g);
        if (nums && nums.length >= 3) {
            const [r, g, b] = nums.slice(0, 3).map(Number);
            const lum = 0.299 * r + 0.587 * g + 0.114 * b;
            return lum > 140 ? 'light' : 'dark';
        }
    } catch (e) {
        /* fallback below */
    }
    return 'dark';
}

function applyTheme() {
    const theme = resolveTheme();
    $('#scene_panel_modal').attr('data-sp-theme', theme);
    $('#scene_panel_float').attr('data-sp-theme', theme);
    $('#scene_panel_fab').attr('data-sp-theme', theme);
}

// ---- Мобильный режим: FAB, компактный календарь, safe-area ----

function isNarrow() {
    return window.innerWidth <= 768;
}

function isMobileUi() {
    if (!getSettings().mobile) return false;
    // узкий экран ИЛИ сенсорный ввод (планшеты, телефоны)
    if (isNarrow()) return true;
    try {
        return window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
    } catch (e) {
        return false;
    }
}

// Показывать FAB только в мобильном режиме
function mountFab() {
    if ($('#scene_panel_fab').length > 0) return;
    const $fab = $('<div>')
        .attr('id', 'scene_panel_fab')
        .addClass('scene-panel-fab')
        .attr('title', 'Scene Panel')
        .attr('role', 'button')
        .attr('aria-label', 'Scene Panel')
        .append($('<span>').addClass('scene-panel-fab-icon').text('☾'))
        .append($('<span>').addClass('scene-panel-fab-badge').attr('id', 'scene_panel_fab_badge').text('1'));
    $('body').append($fab);
}

function renderFabBadge() {
    $('#scene_panel_fab_badge').text(String(getState().day));
}

function applyMessFabPos() {
    const $fab = $('#scene_panel_fab');
    if ($fab.length === 0) return;
    const pos = getSettings().fabPos;
    const { w: vw, h: vh } = viewportSize();
    const size = $fab.outerWidth() || 50;
    const height = $fab.outerHeight() || 50;
    if (pos && typeof pos.x === 'number' && typeof pos.y === 'number') {
        const x = Math.max(6, Math.min(vw - size - 6, pos.x));
        const y = Math.max(6, Math.min(vh - height - 6, pos.y));
        $fab.css({ left: x + 'px', top: y + 'px', right: 'auto', bottom: 'auto' });
    } else {
        // Не используем bottom/right: на мобильном ST html имеет transform и нулевую
        // высоту, поэтому fixed с bottom уезжает за экран.
        const narrow = isNarrow();
        const right = narrow ? 10 : 14;
        const bottom = narrow ? 84 : 92;
        const x = Math.max(6, vw - size - right);
        const y = Math.max(6, vh - height - bottom);
        $fab.css({ left: x + 'px', top: y + 'px', right: 'auto', bottom: 'auto' });
    }
}

// Применяет/снимает мобильные классы
function applyMobileMode() {
    const on = isMobileUi();
    document.body.classList.toggle('sp-mobile', on);
    // НЕ .toggle(): он пишет inline display и ломает CSS (flex-центрирование)
    const $fab = $('#scene_panel_fab');
    if ($fab.length) {
        $fab.attr('aria-hidden', on ? 'false' : 'true');
        $fab.css('display', on ? 'flex' : 'none');
    }
    const $float = $('#scene_panel_float');
    if ($float.length) {
        if (on) {
            const peek = floatPeekSession === null ? true : floatPeekSession;
            $float.toggleClass('is-peek', peek);
        } else {
            $float.removeClass('is-peek');
        }
    }
    if (on) {
        applyMessFabPos();
        renderFabBadge();
    }
}

// Свайпы/тап по FAB
function initFab() {
    const el = document.getElementById('scene_panel_fab');
    if (!el) return;

    let startX = 0;
    let startY = 0;
    let origX = 0;
    let origY = 0;
    let dx = 0;
    let dy = 0;
    let dragging = false;
    let moved = false;
    let t0 = 0;

    el.addEventListener('pointerdown', (e) => {
        if (typeof e.button === 'number' && e.button !== 0) return;
        const rect = el.getBoundingClientRect();
        startX = e.clientX;
        startY = e.clientY;
        origX = rect.left;
        origY = rect.top;
        dx = 0;
        dy = 0;
        moved = false;
        dragging = true;
        t0 = Date.now();
        try {
            el.setPointerCapture(e.pointerId);
        } catch (err) {
            /* ignore */
        }
    });

    el.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        dx = e.clientX - startX;
        dy = e.clientY - startY;
        if (Math.abs(dx) > 10 || Math.abs(dy) > 10) moved = true;
        if (!moved) return;
        const size = el.offsetWidth || 48;
        const height = el.offsetHeight || 48;
        const { w: vw, h: vh } = viewportSize();
        const x = Math.max(6, Math.min(vw - size - 6, origX + dx));
        const y = Math.max(6, Math.min(vh - height - 6, origY + dy));
        el.style.left = x + 'px';
        el.style.top = y + 'px';
        el.style.right = 'auto';
        el.style.bottom = 'auto';
        e.preventDefault();
    });

    const finish = (e) => {
        if (!dragging) return;
        dragging = false;
        try {
            el.releasePointerCapture(e.pointerId);
        } catch (err) {
            /* ignore */
        }

        const dt = Date.now() - t0;

        if (!moved) {
            openModal();
            setPanelPage(0);
            return;
        }

        const horiz = Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.5;
        const vert = Math.abs(dy) > 45 && Math.abs(dy) > Math.abs(dx) * 1.5 && dt < 600;

        if (horiz) {
            openModal();
            if (dx < 0) {
                setPanelPage(1);
            } else {
                setPanelPage(0);
                runDiagnostics();
            }
            return;
        }

        if (vert && dy < 0) {
            openModal();
            setPanelPage(0);
            return;
        }

        // иначе — прилипание к ближайшему краю
        const rect = el.getBoundingClientRect();
        const center = rect.left + rect.width / 2;
        const { w: vw, h: vh } = viewportSize();
        const snapX = center < vw / 2 ? 8 : vw - rect.width - 8;
        const snapY = Math.max(6, Math.min(vh - rect.height - 6, rect.top));
        el.style.left = snapX + 'px';
        el.style.top = snapY + 'px';
        getSettings().fabPos = { x: Math.round(snapX), y: Math.round(snapY) };
        try {
            saveSettings();
        } catch (err) {
            /* ignore */
        }
    };

    el.addEventListener('pointerup', finish);
    el.addEventListener('pointercancel', finish);
}

// Скрыть плавающие элементы, когда открыта экранная клавиатура
function initKeyboardGuard() {
    const vv = window.visualViewport;
    if (!vv) return;
    const update = () => {
        const hidden = window.innerHeight - vv.height > 150;
        document.body.classList.toggle('sp-kb-open', hidden);
        applyFloatPos();
        applyMessFabPos();
    };
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
}

// ---- Страницы панели: сцена ⇄ статистика ----

let panelPage = 0;

// На широком экране статистика живёт под календарём, вторая страница не нужна.
function isDesktopLayout() {
    return window.innerWidth >= 900;
}

function setPanelPage(idx) {
    panelPage = isDesktopLayout() ? 0 : Math.max(0, Math.min(1, idx));
    const $track = $('#scene_panel_track');
    if ($track.length === 0) return;
    $track.toggleClass('is-stats', panelPage === 1);
    $('#scene_panel_pager .scene-panel-dot').each(function () {
        $(this).toggleClass('is-active', Number($(this).attr('data-slide')) === panelPage);
    });
    if (panelPage === 1) renderStats();
}

function initPanelSlider() {
    const el = document.getElementById('scene_panel_slider');
    const track = document.getElementById('scene_panel_track');
    if (!el || !track) return;

    let startX = 0;
    let startY = 0;
    let dx = 0;
    let active = false;
    let locked = null;

    el.addEventListener('pointerdown', (e) => {
        if (typeof e.button === 'number' && e.button !== 0) return;
        if (e.target.closest('input, textarea, select, button, a, label, [role="button"], .menu_button, .scene-cal-day, .scene-cal-btn, .scene-panel-dot, .scene-panel-chip, .scene-panel-lock')) return;
        startX = e.clientX;
        startY = e.clientY;
        dx = 0;
        locked = null;
        active = true;
        track.classList.add('is-dragging');
        try {
            el.setPointerCapture(e.pointerId);
        } catch (err) {
            /* pointer capture may be unavailable */
        }
    });

    el.addEventListener('pointermove', (e) => {
        if (!active) return;
        const mx = e.clientX - startX;
        const my = e.clientY - startY;
        if (locked === null) {
            if (Math.abs(mx) > 8 || Math.abs(my) > 8) {
                locked = Math.abs(mx) > Math.abs(my) ? 'x' : 'y';
            }
        }
        if (locked !== 'x') return;
        dx = mx;
        const base = panelPage === 1 ? -50 : 0;
        const shift = (dx / Math.max(1, el.clientWidth)) * 50;
        const pos = Math.max(-50, Math.min(0, base + shift));
        track.style.transform = 'translateX(' + pos + '%)';
        e.preventDefault();
    });

    const end = () => {
        if (!active) return;
        active = false;
        track.classList.remove('is-dragging');
        track.style.transform = '';
        if (locked === 'x') {
            if (dx < -40) setPanelPage(1);
            else if (dx > 40) setPanelPage(0);
            else setPanelPage(panelPage);
        }
        dx = 0;
        locked = null;
    };

    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
}

function snapshotKey(state) {
    return JSON.stringify({
        day: state.day,
        date: state.date,
        place: state.place,
        timeOfDay: state.timeOfDay,
        weather: state.weather,
        present: state.present,
        open: state.open,
        mood: state.mood,
        custom: state.custom,
        sessionDay: state.sessionDay,
        sessionHour: state.sessionHour,
        sessionMinute: state.sessionMinute,
        clockSet: !!state.clockSet,
        daysInMonth: state.daysInMonth,
        monthLabel: state.monthLabel,
    });
}

// Сохраняет снимок текущего состояния (не чаще, чем меняется состояние)
function recordSnapshot() {
    try {
        const state = getState();
        const key = snapshotKey(state);
        if (!Array.isArray(chat_metadata[HISTORY_KEY])) chat_metadata[HISTORY_KEY] = [];
        const hist = chat_metadata[HISTORY_KEY];
        const last = hist[hist.length - 1];
        if (last && last.key === key) return;
        hist.push({ ts: Date.now(), key, state: JSON.parse(JSON.stringify(state)) });
        while (hist.length > MAX_SNAPSHOTS) hist.shift();
    } catch (e) {
        console.warn('[scene-panel] snapshot failed', e);
    }
}

// Собирает scene-теги из последних N сообщений (от новых к старым)
function collectTagsFromRecent(limit) {
    const chat = getContext().chat ?? [];
    const found = [];
    const start = Math.max(0, chat.length - limit);
    for (let i = chat.length - 1; i >= start; i -= 1) {
        const mes = chat[i]?.mes;
        if (typeof mes !== 'string') continue;
        const tag = findSceneTag(mes);
        if (!tag) continue;
        const patch = parseTag(tag.body);
        if (patch && Object.keys(patch).length > 0) found.push({ index: i, patch });
    }
    return found;
}

// Восстановление состояния из снимка
function restoreStateFrom(obj) {
    const st = getState();
    for (const k of ['day', 'daysInMonth', 'monthLabel', 'date', 'place', 'timeOfDay', 'weather', 'mood']) {
        if (obj[k] !== undefined) st[k] = obj[k];
    }
    if (Array.isArray(obj.present)) st.present = obj.present.slice();
    if (Array.isArray(obj.open)) st.open = obj.open.slice();
    if (obj.custom && typeof obj.custom === 'object') st.custom = JSON.parse(JSON.stringify(obj.custom));
    if (Number.isFinite(Number(obj.sessionDay))) st.sessionDay = Math.max(1, Math.round(Number(obj.sessionDay)));
    if (Number.isFinite(Number(obj.sessionHour))) st.sessionHour = Math.min(23, Math.max(0, Math.round(Number(obj.sessionHour))));
    if (Number.isFinite(Number(obj.sessionMinute))) st.sessionMinute = Math.min(59, Math.max(0, Math.round(Number(obj.sessionMinute))));
    st.clockSet = obj.clockSet === true;
    commit();
    syncPrompt();
    refresh();
    applyWeatherEffect();
    applyAuraEffect(true);
}

// Диагностика: откатывает сцену на предыдущее состояние из истории снимков.
// Тег больше не приоритетнее снимков: свежий тег почти всегда совпадает с текущим
// состоянием, поэтому кнопка «проверить и восстановить» раньше ничего не меняла.
function runDiagnostics() {
    const tags = collectTagsFromRecent(DIAG_SCAN);
    const hist = Array.isArray(chat_metadata[HISTORY_KEY]) ? chat_metadata[HISTORY_KEY] : [];
    const lines = [];
    lines.push({ key: 'diagTags', vars: { n: DIAG_SCAN, count: tags.length } });
    lines.push({ key: 'diagSnaps', vars: { count: hist.length } });

    const cur = snapshotKey(getState());
    let curIndex = -1;
    for (let i = hist.length - 1; i >= 0; i -= 1) {
        if (hist[i].key === cur) {
            curIndex = i;
            break;
        }
    }

    // 1) предыдущий снимок — обычный «шаг назад»;
    // 2) если текущего состояния в истории нет — самый свежий отличающийся;
    // 3) иначе — самый свежий тег (старое поведение).
    let snap = null;
    if (curIndex > 0) {
        snap = hist[curIndex - 1];
    } else if (curIndex === -1) {
        for (let i = hist.length - 1; i >= 0; i -= 1) {
            if (hist[i].key !== cur) {
                snap = hist[i];
                break;
            }
        }
    }

    if (snap) {
        restoreStateFrom(snap.state);
        lines.push({ key: 'diagFromSnap', vars: { time: new Date(snap.ts).toLocaleTimeString() } });
    } else if (curIndex === 0) {
        lines.push({ key: 'diagOldest' });
    } else if (tags.length > 0 && curIndex === -1) {
        const latest = tags[0];
        const patch = { ...latest.patch };
        if (patch.custom) {
            Object.assign(getState().custom, patch.custom);
            delete patch.custom;
        }
        respectLocks(patch);
        Object.assign(getState(), patch);
        commit();
        syncPrompt();
        refresh();
        applyWeatherEffect();
        applyAuraEffect(true);
        lines.push({ key: 'diagFromTag', vars: { n: latest.index + 1 } });
    } else {
        lines.push({ key: 'diagNothing' });
    }

    setDiagParts(lines);
    renderStatus();
}

// Компактная строка текущего состояния для промпта восстановления.
function stateLineForRebuild(state) {
    const parts = ['день=' + state.day];
    if (state.date) parts.push('дата=' + state.date);
    if (state.place) parts.push('место=' + state.place);
    if (state.timeOfDay) parts.push('время=' + state.timeOfDay);
    if (state.weather) parts.push('погода=' + state.weather);
    if (state.present.length > 0) parts.push('рядом=' + state.present.join(', '));
    if (state.open.length > 0) parts.push('висит=' + state.open.join('; '));
    if (state.mood) parts.push('тон=' + state.mood);
    const extra = Object.entries(state.custom || {}).map(([k, v]) => k + '=' + v);
    if (extra.length > 0) parts.push('доп: ' + extra.join('; '));
    return parts.join('; ');
}

// Тихая генерация совместимо с 1.12 и 1.13+: новый API принимает объект,
// старый — позиционные аргументы. getContext() есть в обеих ветках.
async function quietGenerate(prompt, systemPrompt) {
    const ctx = getContext();
    if (typeof ctx.generateRaw === 'function') {
        return ctx.generateRaw({ prompt, systemPrompt });
    }
    const mod = await import('../../../../script.js');
    if (typeof mod.generateRaw === 'function') {
        return mod.generateRaw(prompt, null, false, false, systemPrompt, 220);
    }
    throw new Error('generateRaw недоступен');
}

let rebuildBusy = false;

// Тихая генерация: модель читает последние сообщения и возвращает тег.
// В чат ничего не пишется, сообщения не меняются.
async function rebuildSceneFromContext() {
    if (rebuildBusy) return;
    const $out = $('#scene_panel_diag_result');
    const $btn = $('#scene_panel_rebuild');

    if (document.body.dataset.generating === 'true') {
        setDiagParts([{ key: 'diagRebuildWaiting' }]);
        return;
    }

    sanitizeChatTags(false);
    const messages = collectRebuildMessages(getContext().chat ?? []);
    if (messages.length === 0) {
        setDiagParts([{ key: 'diagRebuildEmpty' }]);
        return;
    }

    rebuildBusy = true;
    $btn.addClass('is-busy').text(t('diagRebuildBusy'));
    try {
        const { system, prompt } = buildRebuildPrompt(messages, stateLineForRebuild(getState()));
        const raw = await quietGenerate(prompt, system);
        const tag = findSceneTag(typeof raw === 'string' ? raw : '');
        if (!tag) {
            setDiagParts([{ key: 'diagRebuildNoTag' }]);
            return;
        }

        const patch = parseTag(tag.body);
        const custom = patch.custom;
        delete patch.custom;
        if (Object.keys(patch).length === 0 && !custom) {
            setDiagParts([{ key: 'diagRebuildNoTag' }]);
            return;
        }
        // Для сообщения берём названия полей как их вернула модель (место, время…)
        const fields = tag.body
            .split(';')
            .map((part) => part.split('=')[0].trim())
            .filter(Boolean)
            .join(', ');

        recordSnapshot();
        const state = getState();
        if (custom) Object.assign(state.custom, custom);
        respectLocks(patch);
        Object.assign(state, patch);
        commit();
        recordSnapshot();
        syncPrompt();
        refresh();
        applyWeatherEffect();
        applyAuraEffect(true, Boolean(custom && hasAuraField(custom)));
        setDiagParts([{ key: 'diagRebuildOk', vars: { n: messages.length, fields } }]);
    } catch (e) {
        console.warn('[scene-panel] rebuild failed', e);
        setDiagParts([{ key: 'diagRebuildFail', vars: { error: e?.message || String(e) } }]);
    } finally {
        rebuildBusy = false;
        $btn.removeClass('is-busy').text(t('diagRebuild'));
        renderStatus();
    }
}


// Переводит свободный текст погоды в состояние Weather Background.
function mapWeatherToState(value) {
    if (typeof value !== 'string') return null;
    const raw = value.trim().toLowerCase();
    if (!raw) return null;
    if (WEATHER_STATES[raw]) return WEATHER_STATES[raw];
    for (const [key, state] of Object.entries(WEATHER_STATES)) {
        if (key.length > 2 && raw.includes(key)) return state;
    }
    return null;
}

// Применяет погоду сцены к фону Weather Background (если расширение установлено).
// force=true — принудительно очищает эффект (например, при сбросе сцены).
async function applyWeatherEffect(force = false) {
    const settings = getSettings();
    if (!isEnabled() || !settings.weatherIntegration) return;
    if (weatherRendererFailed) return;

    const state = force ? 'clear' : mapWeatherToState(getState().weather);
    if (!state) return;

    const wb = extension_settings?.['weather_background'];
    // Weather Background не установлен/не инициализирован — не дёргаем 404-импорт на каждое изменение.
    if (!wb) return;
    if (wb.enabled === false) return;
    const mobileMode = Boolean(wb?.mobileMode);

    try {
        if (!weatherRendererPromise) {
            weatherRendererPromise = import('../sillytavern-weather-background/src/background-renderer.js');
        }
        const mod = await weatherRendererPromise;
        if (mod && typeof mod.setWeatherEffect === 'function') {
            mod.setWeatherEffect(state, { mobileMode });
        }
    } catch (e) {
        weatherRendererPromise = null;
        weatherRendererFailed = true;
        console.warn('[scene-panel] Weather Background недоступен, эффект пропущен', e);
    }
}

// ---- Magic Aura ----
// Панель остаётся источником состояния, а облик рисует Magic Aura.
// Связь мягкая: CustomEvent на window, чтобы не импортировать чужой модуль
// (иначе его код инициализировался бы дважды). Если у Magic Aura есть публичное
// API (window.MagicAura), зовём его напрямую — так сцена меняется мгновенно,
// не дожидаясь её собственного опроса метаданных.
const AURA_EVENT = 'scene-panel:update';
const AURA_FIELD_RE = /^(аура|aura|аура сцены|aura scene|сцена ауры)$/i;

function auraApi() {
    const aura = window.MagicAura;
    return aura && typeof aura === 'object' ? aura : null;
}

// Есть ли в доп. полях указание конкретной сцены Magic Aura (аура=…)
function hasAuraField(obj) {
    return Object.keys(obj || {}).some((key) => AURA_FIELD_RE.test(String(key).trim()));
}

// Передаёт сцену в Magic Aura.
// force=true — перечитать без ожидания изменений (сброс сцены, смена чата);
// fresh=true — сцену назвали только что (тег аура=… или правка поля), и её
// нужно применить даже если значение не изменилось.
function applyAuraEffect(force = false, fresh = false) {
    if (!isEnabled() || !getSettings().auraIntegration) return;
    const state = getState();

    try {
        window.dispatchEvent(
            new CustomEvent(AURA_EVENT, {
                detail: { state, force, fresh, source: 'scene-panel', version: PANEL_VERSION },
            }),
        );
    } catch (e) {
        console.warn('[scene-panel] Magic Aura event failed', e);
    }

    const aura = auraApi();
    if (aura && typeof aura.sync === 'function') {
        try {
            aura.sync(force, fresh);
        } catch (e) {
            console.warn('[scene-panel] Magic Aura sync failed', e);
        }
    }
}

// Строка состояния под галочкой: установлена ли Magic Aura и слушает ли она панель.
function auraStatusText() {
    const aura = auraApi();
    if (!aura) return t('auraMissing');
    if (!getSettings().auraIntegration) return t('auraOff');
    let s = null;
    try {
        s = typeof aura.getState === 'function' ? aura.getState() : null;
    } catch (e) {
        /* чужое API не должно ломать панель */
    }
    if (s && s.enabled === false) return t('auraDisabled');
    if (s && s.syncPanel === false) return t('auraManual');
    return t('auraOn');
}

// Галочка отражает фактическую синхронизацию: при ручной сцене в Aura она снята,
// клик по ней возобновляет синхронизацию (setSyncPanel(true)).
function auraSyncOn() {
    const aura = auraApi();
    if (!aura) return !!getSettings().auraIntegration;
    try {
        const s = typeof aura.getState === 'function' ? aura.getState() : null;
        return !!(s && s.syncPanel !== false);
    } catch (e) {
        return !!getSettings().auraIntegration;
    }
}

function auraLayersText() {
    const aura = auraApi();
    if (!aura) return '';
    let s = null;
    try {
        s = typeof aura.getState === 'function' ? aura.getState() : null;
    } catch (e) {
        return '';
    }
    const comp = s?.composition;
    if (!comp) return '';
    const parts = [];
    const base = comp.base?.label;
    let head = `${comp.icon || '✨'} ${comp.name || comp.id || ''}`.trim();
    if (base && base !== comp.name) head += ' (' + base + ')';
    parts.push(head);
    (comp.overlays || []).forEach((ov) => {
        if (!ov || !ov.label || ov.label === comp.name) return;
        parts.push('🖼 ' + ov.label);
    });
    const seen = new Set();
    (comp.effects || []).forEach((fx) => {
        if (!fx || seen.has(fx.id)) return;
        seen.add(fx.id);
        parts.push(`${fx.icon || '✨'} ${fx.label || fx.id}`);
    });
    if (Array.isArray(comp.sounds) && comp.sounds.length > 0) {
        parts.push('♪ ' + comp.sounds.map((x) => x.name).join(', '));
    }
    return t(comp.composed ? 'auraAutoLayers' : 'auraLayers') + ' ' + parts.join(' · ');
}

function refreshAuraUi() {
    $('#scene_panel_aura_integration').prop('checked', !!getSettings().auraIntegration && auraSyncOn());
    $('#scene_panel_aura_state').text(auraStatusText());
    const layers = auraLayersText();
    const $layers = $('#scene_panel_aura_layers');
    $layers.text(layers).toggle(!!layers);
}

// Размер видимой области: visualViewport точнее innerHeight на телефоне,
// а ST на мобильном оставляет у <html> transform/нулевую высоту, из-за чего
// position:fixed с bottom/right уезжает за экран — поэтому считаем top/left сами.
function viewportSize() {
    const vv = window.visualViewport;
    return {
        w: (vv && vv.width) || window.innerWidth || 0,
        h: (vv && vv.height) || window.innerHeight || 0,
    };
}

// Magic Aura может загрузиться позже панели: по её событиям обновляем строку
// состояния и отдаём сцену, когда она готова.
function bindAuraBridge() {
    window.addEventListener('magic-aura:ready', () => {
        refresh();
        syncPrompt();
        applyAuraEffect(true);
    });
    window.addEventListener('magic-aura:state', () => {
        refreshAuraUi();
    });
}

function applyFloatPos() {
    const $f = $('#scene_panel_float');
    if ($f.length === 0) return;
    // Позиция с ПК не должна управлять карточкой на телефоне
    const mobile = isMobileUi();
    const pos = mobile ? getSettings().floatPosMobile : getSettings().floatPos;
    const { w: vw, h: vh } = viewportSize();
    const w = $f.outerWidth() || 214;
    const h = $f.outerHeight() || 44;
    if (!pos) {
        const right = mobile ? 8 : 14;
        const bottom = mobile ? 78 : 96;
        const x = Math.max(4, vw - w - right);
        const y = Math.max(4, vh - h - bottom);
        $f.css({ left: x + 'px', top: y + 'px', right: 'auto', bottom: 'auto' });
        return;
    }
    const x = Math.min(Math.max(4, pos.x), Math.max(4, vw - w - 4));
    const y = Math.min(Math.max(4, pos.y), Math.max(4, vh - h - 4));
    $f.css({ left: x + 'px', top: y + 'px', right: 'auto', bottom: 'auto' });
}

// Состояние peek на телефоне живёт только в сессии: на ПК оно не нужно,
// а сохранённое на одном устройстве ломало вид на другом.
let floatPeekSession = null;

let floatDragDist = 0;

function enableDrag() {
    const el = document.getElementById('scene_panel_float');
    if (!el) return;
    const head = el.querySelector('.scene-panel-float-head');
    if (!head) return;
    let startX = 0;
    let startY = 0;
    let origX = 0;
    let origY = 0;
    let dragging = false;

    head.addEventListener('pointerdown', (e) => {
        if (e.target.closest('.scene-panel-float-btn')) return;
        const rect = el.getBoundingClientRect();
        startX = e.clientX;
        startY = e.clientY;
        origX = rect.left;
        origY = rect.top;
        dragging = true;
        floatDragDist = 0;
        try {
            head.setPointerCapture(e.pointerId);
        } catch (err) {
            /* pointer capture may be unavailable */
        }
    });

    head.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        floatDragDist = Math.max(floatDragDist, Math.abs(e.clientX - startX) + Math.abs(e.clientY - startY));
        const w = el.offsetWidth;
        const h = el.offsetHeight;
        const x = Math.max(0, Math.min(window.innerWidth - w - 4, origX + (e.clientX - startX)));
        const y = Math.max(0, Math.min(window.innerHeight - h - 4, origY + (e.clientY - startY)));
        el.style.left = x + 'px';
        el.style.top = y + 'px';
        el.style.right = 'auto';
        el.style.bottom = 'auto';
        e.preventDefault();
    });

    const stop = (e) => {
        if (!dragging) return;
        dragging = false;
        const rect = el.getBoundingClientRect();
        let left = rect.left;
        // на телефоне прилипаем к ближайшему краю
        if (isMobileUi()) {
            if (floatDragDist > 10) {
                left = rect.left + rect.width / 2 < window.innerWidth / 2 ? 4 : window.innerWidth - rect.width - 4;
                el.style.left = left + 'px';
            }
            getSettings().floatPosMobile = { x: Math.round(left), y: Math.round(rect.top) };
        } else {
            getSettings().floatPos = { x: Math.round(left), y: Math.round(rect.top) };
        }
        try {
            saveSettings();
        } catch (err) {
            /* settings save is best-effort */
        }
        try {
            head.releasePointerCapture(e.pointerId);
        } catch (err) {
            /* already released */
        }
    };

    head.addEventListener('pointerup', stop);
    head.addEventListener('pointercancel', stop);
}

function mountModal(panelHtml) {
    const modal = [
        '<div id="scene_panel_modal" class="scene-panel-modal" aria-hidden="true">',
        '  <div class="scene-panel-modal-card" role="dialog" aria-label="Scene Panel">',
        '    <div class="scene-panel-modal-head">',
        '      <span class="scene-panel-modal-title">✦ SCENE PANEL ✦</span>',
        '      <span class="scene-panel-modal-page" id="scene_panel_page_btn" title="сцена / статистика">📊</span>',
        '      <span class="scene-panel-modal-day" id="scene_panel_day_label">день 1</span>',
        '      <span class="scene-panel-langs" id="scene_panel_langs">',
        '        <span class="scene-panel-lang" data-lang="ru" title="Русский">RU</span>',
        '        <span class="scene-panel-lang" data-lang="en" title="English">EN</span>',
        '        <span class="scene-panel-lang" data-lang="uk" title="Українська">UK</span>',
        '        <span class="scene-panel-lang" data-lang="sv" title="Svenska">SV</span>',
        '      </span>',
        '      <span class="scene-panel-modal-x" id="scene_panel_modal_close" title="закрыть">×</span>',
        '    </div>',
        '    <div class="scene-panel-modal-body" id="scene_panel_modal_body"></div>',
        '  </div>',
        '</div>',
    ].join('');
    $('body').append(modal);
    $('#scene_panel_modal_body').append(panelHtml);
}

function mountTopButton() {
    if ($('#scene_panel_topbtn').length > 0) return;
    const $holder = $('#top-settings-holder');
    const $btn = $('<div>')
        .attr('id', 'scene_panel_topbtn')
        .addClass('scene-panel-topbtn')
        .attr('title', 'Scene Panel — календарь и сцена')
        .text('☾');
    if ($holder.length > 0) {
        const $drawer = $('<div>').addClass('drawer scene-panel-drawer');
        const $toggle = $('<div>').addClass('drawer-toggle');
        $toggle.append($btn);
        $drawer.append($toggle);
        $holder.append($drawer);
    } else {
        $('body').append($btn.addClass('is-floating'));
    }
    $btn.on('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openModal();
    });
}

function openModal() {
    const $modal = $('#scene_panel_modal');
    if ($modal.length === 0) return;
    $modal.addClass('is-open').attr('aria-hidden', 'false');
    document.body.classList.add('sp-modal-open');
    setPanelPage(0);
    refresh();
}

function closeModal() {
    const $modal = $('#scene_panel_modal');
    if ($modal.length === 0) return;
    $modal.removeClass('is-open').attr('aria-hidden', 'true');
    document.body.classList.remove('sp-modal-open');
    setPanelPage(0);
}

function bindEvents() {
    $('#scene_panel_open_modal').on('click', () => openModal());
    $('#scene_panel_topbtn').on('click', () => openModal());
    $('#scene_panel_modal_close').on('click', () => closeModal());
    $('#scene_panel_modal').on('click', (e) => {
        if (e.target && e.target.id === 'scene_panel_modal') closeModal();
    });
    $(document).on('keydown.scenePanel', (e) => {
        if (e.key === 'Escape') closeModal();
    });
    // Alt+Shift+S — открыть панель сцены
    $(document).on('keydown.scenePanelHotkey', (e) => {
        const isS = e.key === 's' || e.key === 'S' || e.code === 'KeyS';
        if (e.altKey && e.shiftKey && isS) {
            e.preventDefault();
            openModal();
        }
    });
    $('#scene_panel_enabled').on('change', (e) => {
        getSettings().enabled = !!e.target.checked;
        try {
            saveSettings();
        } catch (err) {
            /* ignore */
        }
        if (!isEnabled()) {
            $('#scene_panel_float').hide();
            $('#scene_panel_modal').removeClass('is-open');
            setExtensionPrompt(PROMPT_KEY, '', extension_prompt_types.NONE, 0, false, extension_prompt_roles.SYSTEM);
        } else {
            renderFloating();
            syncPrompt();
        }
        refresh();
    });

    const $panel = $('#scene_panel_settings');
    // change, а не input: нормализуем «рядом»/«висит»/доп.поля только после ухода
    // из поля, чтобы не съедать пробелы, запятые и переводы строк на каждом нажатии.
    $panel.on('change', '[data-scene-field]', () => readForm());
    $panel.on('change', '#scene_panel_custom', () => readForm());
    $panel.on('click', '#scene_panel_lock_place', (e) => {
        e.preventDefault();
        const st = getState();
        st.locked = isLocked('place') ? st.locked.filter((x) => x !== 'place') : ['place'];
        commit();
        refresh();
        syncPrompt();
    });
    $panel.on('click', '#scene_panel_day_plus', () => shiftDay(1));
    $panel.on('click', '#scene_panel_day_minus', () => shiftDay(-1));
    $panel.on('input', '#scene_panel_month_label', (e) => {
        getState().monthLabel = String(e.target.value || '');
        commit();
        syncPrompt();
        renderCalendar('scene_panel_cal');
        renderCalendar('scene_panel_float_cal');
    });
    // Снимок делаем после ввода (change), а не на каждую букву.
    $panel.on('change', '#scene_panel_month_label', () => recordSnapshot());
    $panel.on('change', '#scene_panel_month_len', (e) => {
        const n = Math.max(MIN_MONTH, Math.min(MAX_MONTH, parseInt(String(e.target.value), 10) || 30));
        getState().daysInMonth = n;
        commit();
        recordSnapshot();
        syncPrompt();
        refresh();
    });
    $panel.on('click', '.scene-cal-day', (e) => {
        const dom = parseInt(String($(e.currentTarget).attr('data-cal-day')), 10);
        if (Number.isFinite(dom)) setDayOfMonth(dom);
    });
    $panel.on('click', '.scene-cal-prev', () => shiftMonth(-1));
    $panel.on('click', '.scene-cal-next', () => shiftMonth(1));
    $panel.on('click', '#scene_panel_reset', () => {
        recordSnapshot(); // сохраняем состояние ДО сброса, чтобы можно было восстановить
        chat_metadata[MODULE] = emptyState();
        commit();
        syncPrompt();
        refresh();
        applyWeatherEffect(true);
        applyAuraEffect(true);
    });
    $panel.on('click', '#scene_panel_rebuild', () => rebuildSceneFromContext());
    $panel.on('click', '#scene_panel_diag', () => runDiagnostics());
    $panel.on('change', '#scene_panel_inject', (e) => {
        getSettings().inject = !!e.target.checked;
        syncPrompt();
        try {
            saveSettings();
        } catch (err) {
            /* ignore */
        }
    });
    $panel.on('change', '#scene_panel_role', (e) => {
        getSettings().role = String(e.target.value || 'system');
        syncPrompt();
        try {
            saveSettings();
        } catch (err) {
            /* ignore */
        }
    });
    $panel.on('change', '#scene_panel_floating', (e) => {
        getSettings().floating = !!e.target.checked;
        try {
            saveSettings();
        } catch (err) {
            /* ignore */
        }
        renderFloating();
    });
    $panel.on('change', '#scene_panel_weather_integration', (e) => {
        getSettings().weatherIntegration = !!e.target.checked;
        try {
            saveSettings();
        } catch (err) {
            /* ignore */
        }
        applyWeatherEffect();
        refresh();
    });

    $panel.on('change', '#scene_panel_aura_integration', (e) => {
        getSettings().auraIntegration = !!e.target.checked;
        try {
            saveSettings();
        } catch (err) {
            /* ignore */
        }
        // Галочка — это и есть переключатель синхронизации на стороне Magic Aura.
        const aura = auraApi();
        if (aura && typeof aura.setSyncPanel === 'function') {
            try {
                aura.setSyncPanel(getSettings().auraIntegration);
            } catch (err) {
                console.warn('[scene-panel] Magic Aura setSyncPanel failed', err);
            }
        }
        if (getSettings().auraIntegration) applyAuraEffect(true);
        syncPrompt();
        refresh();
    });

    $panel.on('change', '#scene_panel_theme', (e) => {
        getSettings().theme = String(e.target.value || 'auto');
        try {
            saveSettings();
        } catch (err) {
            /* ignore */
        }
        applyTheme();
    });

    $panel.on('change', '#scene_panel_debug', (e) => {
        getSettings().debug = !!e.target.checked;
        try {
            saveSettings();
        } catch (err) {
            /* ignore */
        }
        console.debug('[scene-panel] debug =', getSettings().debug);
    });

    $panel.on('change', '#scene_panel_day_rollback', (e) => {
        getSettings().allowDayRollback = !!e.target.checked;
        try {
            saveSettings();
        } catch (err) {
            /* ignore */
        }
    });

    $panel.on('change', '#scene_panel_mobile', (e) => {
        getSettings().mobile = !!e.target.checked;
        try {
            saveSettings();
        } catch (err) {
            /* ignore */
        }
        applyMobileMode();
    });

    // Тест пайплайна: применяет пример тега без участия модели
    $panel.on('click', '#scene_panel_test_tag', () => {
        const sample = parseTag('день=+1; место=Тестовый зал; время=вечер; рядом=Тестовый персонаж; висит=проверка панели; погода=ясно; тон=спокойствие');
        if (sample && sample.custom) {
            Object.assign(getState().custom, sample.custom);
            delete sample.custom;
        }
        if (sample) Object.assign(getState(), sample);
        commit();
        recordSnapshot();
        trackStats(getState());
        syncPrompt();
        refresh();
        applyWeatherEffect();
        applyAuraEffect();
        setDiagParts([{ key: 'testApplied' }]);
    });

    // Копирует ТОЛЬКО инструкцию (без состояния сцены), чтобы Author's Note не «замораживал» день
    $panel.on('click', '#scene_panel_copy_prompt', async () => {
        const text = sceneInstructionText();
        try {
            await navigator.clipboard.writeText(text);
            setDiagParts([{ key: 'copyOk' }]);
        } catch (err) {
            console.log('[scene-panel] instruction:\n' + text);
            setDiagParts([{ key: 'copyFail' }]);
        }
    });

    $('#scene_panel_modal').on('click', '#scene_panel_stats_refresh, #scene_panel_stats_inline_refresh', () => renderStats());
    $('#scene_panel_modal').on('click', '#scene_panel_stats_reset, #scene_panel_stats_inline_reset', () => {
        if (statsTimer) {
            clearTimeout(statsTimer);
            statsTimer = null;
        }
        chat_metadata[STATS_KEY] = null;
        renderStats();
        commit();
    });

    // Переключение страниц: точки-индикаторы и кнопка в шапке
    $('#scene_panel_pager').on('click', '.scene-panel-dot', function () {
        setPanelPage(Number($(this).attr('data-slide')) || 0);
    });
    $('#scene_panel_page_btn').on('click', () => setPanelPage(panelPage === 0 ? 1 : 0));

    // Переключатель языков панели
    $('#scene_panel_langs').on('click', '.scene-panel-lang', function () {
        const lang = String($(this).attr('data-lang') || 'ru');
        if (!LANGS.includes(lang)) return;
        getSettings().lang = lang;
        try {
            saveSettings();
        } catch (err) {
            /* ignore */
        }
        applyLanguage();
        refresh();
    });

    // Кнопки счётчика времени сессии
    $panel.on('click', '.scene-clock-mode', function () {
        const style = String($(this).attr('data-clock-style') || '');
        if (style !== 'analog' && style !== 'mechanical') return;
        getSettings().clockStyle = style;
        try {
            saveSettings();
        } catch (err) {
            /* ignore */
        }
        renderSceneClock(getState());
    });
    $panel.on('click', '#scene_panel_session_minus_hour', () => shiftSessionHour(-1));
    $panel.on('click', '#scene_panel_session_plus_hour', () => shiftSessionHour(1));
    $panel.on('click', '#scene_panel_session_minus_day', () => shiftSessionDay(-1));
    $panel.on('click', '#scene_panel_session_plus_day', () => shiftSessionDay(1));

    const $float = $('#scene_panel_float');
    $float.on('click', '#scene_panel_float_day_plus', () => shiftDay(1));
    $float.on('click', '#scene_panel_float_day_minus', () => shiftDay(-1));
    $float.on('click', '.scene-cal-day', (e) => {
        const dom = parseInt(String($(e.currentTarget).attr('data-cal-day')), 10);
        if (Number.isFinite(dom)) setDayOfMonth(dom);
    });
    $float.on('click', '.scene-cal-prev', () => shiftMonth(-1));
    $float.on('click', '.scene-cal-next', () => shiftMonth(1));
    $float.on('click', '#scene_panel_float_collapse', () => {
        $float.toggleClass('is-collapsed');
        applyFloatPos();
    });

    // На телефоне тап по шапке разворачивает/сворачивает компактный вид.
    // Состояние сессионное: на ПК и после перезагрузки телефон снова в peek.
    $float.on('click', '.scene-panel-float-head', (e) => {
        if (e.target.closest('.scene-panel-float-btn')) return;
        if (!isMobileUi()) return;
        if (floatDragDist > 6) return;
        floatPeekSession = !$float.hasClass('is-peek');
        $float.toggleClass('is-peek', floatPeekSession);
        applyFloatPos();
    });
    $float.on('click', '#scene_panel_float_hide', () => {
        getSettings().floating = false;
        try {
            saveSettings();
        } catch (err) {
            /* ignore */
        }
        renderFloating();
        refresh();
    });
}

jQuery(async () => {
    try {
        const compactHtml = await renderExtensionTemplateAsync(EXT_NAME, 'settings');
        $('#extensions_settings2').append(compactHtml);

        // Панель берём из встроенной разметки — не зависит от кэша panel.html
        const panelHtml = PANEL_HTML;
        mountModal(panelHtml);
        mountTopButton();

        const floatHtml = await renderExtensionTemplateAsync(EXT_NAME, 'floating');
        $('body').append(floatHtml);
        // Маленькая версия в углу плавающей карточки
        const $floatEl = $('#scene_panel_float');
        if ($floatEl.length && !$floatEl.find('.scene-panel-float-version').length) {
            $floatEl.find('.scene-panel-float-body').append('<div class="scene-panel-float-version">v' + PANEL_VERSION + '</div>');
        }

        try {
            const mod = await import('../../../../script.js');
            if (typeof mod.saveSettingsDebounced === 'function') {
                saveSettings = mod.saveSettingsDebounced;
            }
        } catch (e) {
            console.warn('[scene-panel] settings save unavailable', e);
        }

        getSettings();
        getState();
        bindEvents();
        enableDrag();
        initPanelSlider();
        mountFab();
        initFab();
        initKeyboardGuard();
        applyLanguage();
        // Страховка: CHAT_CHANGED мог сработать до того, как расширение повесило
        // обработчик, и старые теги остались бы в контексте модели.
        sanitizeChatTags();
        refresh();
        syncPrompt();
        applyWeatherEffect();
        bindAuraBridge();
        applyAuraEffect(true);

        // Хаб — необязательная надстройка: без hub.js панель работает как обычно
        try {
            await import('./hub.js');
            window.SelenaHub?.register({
                id: 'scene-panel',
                name: 'Scene Panel',
                icon: '🌙',
                description: 'Состояние сцены и тег [[scene: …]]',
                open: () => openModal(),
            });
        } catch (e) {
            console.debug('[scene-panel] hub недоступен', e);
        }

        eventSource.on(event_types.MESSAGE_RECEIVED, handleMessage);
        eventSource.on(event_types.MESSAGE_SWIPED, (messageId) => {
            // ST при листании существующих свайпов шлёт только MESSAGE_SWIPED (без MESSAGE_RECEIVED).
            // Пересчитываем сцену от baseline и применяем тег выбранного варианта.
            handleMessage(messageId);
        });
        eventSource.on(event_types.CHAT_CHANGED, () => {
            delete chat_metadata[BEFORE_KEY];
            sanitizeChatTags();
            getState();
            refresh();
            syncPrompt();
            setTimeout(() => {
                applyWeatherEffect();
                applyAuraEffect(true);
            }, 250);
        });
        eventSource.on(event_types.GENERATION_STARTED, (type) => {
            // Перед каждой генерацией вычищаем теги из истории: иначе модель
            // копирует старую сцену (таверна/утро) спустя сотни сообщений.
            sanitizeChatTags(false);
            const chat = getContext().chat || [];
            const last = chat.length - 1;
            const rerun = type === 'swipe' || type === 'regenerate' || type === 'continue';
            const baselineId = rerun && last >= 0 ? last : chat.length;
            saveBaseline(baselineId);
            // При перегенерации/свайпе показываем модели состояние ДО этого сообщения
            // (а не с предыдущего варианта), чтобы не тащить старые поля в новый тег.
            if ((type === 'swipe' || type === 'regenerate') && last >= 0) {
                if (restoreBaseline(last)) refresh();
            }
            syncPrompt();
        });
        eventSource.on(event_types.MESSAGE_SENT, () => refresh());

        window.addEventListener('focus', () => refresh());
        window.addEventListener('resize', () => {
            applyMobileMode();
            applyFloatPos();
            applyMessFabPos();
            if (isDesktopLayout() && panelPage !== 0) setPanelPage(0);
        });
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) refresh();
        });

        console.log('[scene-panel] ready');
        if (getSettings().debug) {
            console.debug('[scene-panel] mobile ui =', isMobileUi(), { mobile: getSettings().mobile, w: window.innerWidth });
        }
    } catch (e) {
        console.error('[scene-panel] init failed', e);
    }
});
