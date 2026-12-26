// Чистые помощники для «восстановить по контексту»: без DOM и SillyTavern,
// чтобы их можно было прогнать обычным node --test.

export const REBUILD_MAX_MESSAGES = 12;
export const REBUILD_MAX_CHARS = 12000;
export const REBUILD_MIN_MESSAGES = 5;

// Собирает последние сообщения от старых к новым, укладываясь в бюджет символов.
// Самое старое включённое сообщение при переполнении обрезается с начала.
export function collectRebuildMessages(chat, opts = {}) {
    if (!Array.isArray(chat)) return [];
    const maxMessages = Number.isInteger(opts.maxMessages) && opts.maxMessages > 0 ? opts.maxMessages : REBUILD_MAX_MESSAGES;
    const maxChars = Number.isInteger(opts.maxChars) && opts.maxChars > 0 ? opts.maxChars : REBUILD_MAX_CHARS;
    const minMessages = Number.isInteger(opts.minMessages) && opts.minMessages >= 0 ? opts.minMessages : REBUILD_MIN_MESSAGES;

    const picked = [];
    let used = 0;
    for (let i = chat.length - 1; i >= 0 && picked.length < maxMessages; i -= 1) {
        const m = chat[i];
        if (!m || typeof m.mes !== 'string' || m.is_system) continue;
        const text = m.mes.trim();
        if (!text) continue;
        const name = (typeof m.name === 'string' && m.name.trim()) || (m.is_user ? 'User' : 'AI');
        const cost = text.length + name.length + 4;

        if (used + cost > maxChars) {
            if (picked.length >= minMessages) break;
            const room = maxChars - used - name.length - 4;
            if (room < 200) break;
            picked.unshift({ name, text: '…' + text.slice(-room) });
            break;
        }

        picked.unshift({ name, text });
        used += cost;
    }
    return picked;
}

export function buildRebuildPrompt(messages, stateLine) {
    const system = [
        'Ты — редактор состояния сцены для ролевой игры.',
        'Тебе дают текущее состояние и фрагмент переписки от старого к новому.',
        'Верни ТОЛЬКО одну строку: [[scene: день=…; место=…; время=…; рядом=…; висит=…; тон=…; погода=…]].',
        'день — итоговый номер дня, если день прямо назван в переписке; иначе не выдумывай;',
        'Правила: не выдумывай; включай только то, что подтверждено перепиской; день и дата — только если прямо названы;',
        'рядом — только имена из переписки; висит — короткие открытые нити; погода — только если явно сказана;',
        'если ничего не изменилось — повтори текущее состояние. Без пояснений и текста вокруг.',
    ].join(' ');
    const transcript = messages.map((m) => m.name + ': ' + m.text).join('\n\n');
    const prompt = 'Текущее состояние:\n' + String(stateLine || '') + '\n\nПереписка:\n' + transcript + '\n\nВерни строку тега.';
    return { system, prompt };
}
