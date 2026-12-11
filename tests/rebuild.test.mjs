import test from 'node:test';
import assert from 'node:assert/strict';
import { collectRebuildMessages, buildRebuildPrompt } from '../rebuild.mjs';

test('keeps the last messages, oldest first', () => {
    const chat = Array.from({ length: 20 }, (_, i) => ({ name: 'A' + i, is_user: i % 2 === 0, mes: 'm' + i }));
    const got = collectRebuildMessages(chat, { maxMessages: 5, maxChars: 10000, minMessages: 2 });
    assert.deepEqual(got.map((x) => x.name), ['A15', 'A16', 'A17', 'A18', 'A19']);
});

test('skips system and empty messages', () => {
    const chat = [
        { name: 'S', is_system: true, mes: 'hidden' },
        { name: 'U', is_user: true, mes: '   ' },
        { name: 'A', mes: 'ok' },
    ];
    assert.deepEqual(collectRebuildMessages(chat), [{ name: 'A', text: 'ok' }]);
});

test('respects the character budget and trims the oldest included message', () => {
    const chat = Array.from({ length: 10 }, (_, i) => ({ name: 'A', mes: 'x'.repeat(400) }));
    const got = collectRebuildMessages(chat, { maxMessages: 10, maxChars: 1100, minMessages: 5 });
    assert.equal(got.length, 3);
    assert.ok(got[0].text.startsWith('…'));
    assert.ok(got.at(-1).text === 'x'.repeat(400));
});

test('prompt contains the state line, the tag format and the transcript order', () => {
    const { system, prompt } = buildRebuildPrompt(
        [
            { name: 'Селена', text: 'первое' },
            { name: 'Ризанд', text: 'второе' },
        ],
        'место=Дом; время=вечер',
    );
    assert.match(system, /\[\[scene:/);
    assert.match(prompt, /место=Дом; время=вечер/);
    assert.ok(prompt.indexOf('Селена: первое') < prompt.indexOf('Ризанд: второе'));
});
