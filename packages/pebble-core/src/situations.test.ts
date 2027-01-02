import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HEART_RATE_RANGE } from './device.js';
import type { Fields } from './live-values.js';
import { pinFromForm } from './phone.js';
import { pluginForms, pluginReading } from './plugin-forms.js';
import type { PluginFixtures } from './plugins.js';
import * as s from './situations.js';

const data: PluginFixtures = {
    'weather/location': [], 'weather/hour': [], 'phone/phone_state': [{ instanceId: 'phone', properties: { battery_level: { numericValue: { value: 50 } } } }], 'calendar/event': [], 'music/track': [], 'notifications/notification': [],
    'preferences/units': [{ instanceId: 'u', properties: { locale: { shortText: { text: 'en-US' } } } }],
};
const fields = (d: PluginFixtures, id: string): Fields => { const f = pluginForms(d).find(x => x.id === id)!; return { ...Object.fromEntries(f.fields.map(x => [x.id, x.value])), count: String(f.count) }; };

test('every situation of a plugin is accepted, also after an empty list, and recognised afterwards', () => {
    for (const [form, { situations }] of Object.entries(s.FORM_SITUATIONS)) {
        for (const situation of situations) {
            const sent = situation.values && s.withDefaults(form, { ...fields(data, form), ...situation.values });
            const after = { ...data, ...Object.fromEntries(pluginReading(form, sent, data).map(r => [r.source, r.instances])) } as PluginFixtures;
            assert.equal(s.situationOf(form, fields(after, form)), situation.id, `${form}: ${situation.id}`);
        }
    }
});

test('an event stays in its situation while time passes', () => {
    const at = (startsIn: string) => s.situationOf('calendar', { startsIn, duration: '30', count: '1' });
    assert.deepEqual(['10', '1', '0', '-29', '-30', '1440', '1400', '300'].map(at), ['soon', 'soon', 'now', 'now', undefined, 'tomorrow', 'tomorrow', undefined]);
});

test('the situations of the watch are values the emulator takes', () => {
    for (const h of s.HEALTH_SITUATIONS) { assert.ok(h.restful <= h.sleep && h.sleep <= 1440); }
    for (const h of s.HEART_RATE_SITUATIONS) { assert.ok(h.bpm >= HEART_RATE_RANGE.min && h.bpm <= HEART_RATE_RANGE.max); }
    for (const p of s.PIN_SITUATIONS) {
        const first = s.pinOf(p, [], 1_800_000_000_000);
        assert.equal(pinFromForm(first).id, `${p.pin.id}-${(1_800_000_000_000).toString(36)}`);
        assert.equal(s.pinOf(p, ['x', first.id]).id, first.id, 'replaces the pin that is there');
        assert.notEqual(s.pinOf(p, ['x']).id, first.id, 'a new id after a deletion');
    }
    for (const n of s.NOTIFICATION_SITUATIONS) { assert.ok(n.title.length <= 64 && n.body.length <= 512 && n.actions.length <= 3); }
});

test('moments are today’s in the zone', () => {
    const at = Date.UTC(2027, 0, 1, 20, 0, 5);
    assert.deepEqual([s.momentIn('now', 'Asia/Tokyo', at), s.momentIn('10:10', 'Asia/Tokyo', at), s.momentIn('23:59', 'Europe/London', at)],
        ['2027-01-02T05:00:05', '2027-01-02T10:10:00', '2027-01-01T23:59:30']);
});
