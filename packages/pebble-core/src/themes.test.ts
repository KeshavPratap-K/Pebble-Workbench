import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';
import { PEBBLE_THEMES } from './themes.js';

const APP = path.resolve(__dirname, '..', '..', '..', 'apps', 'desktop');
const json = (...file: string[]) => JSON.parse(fs.readFileSync(path.join(APP, ...file), 'utf8'));

const luminance = (hex: string): number => {
    const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string): number => {
    const [dark, light] = [luminance(a), luminance(b)].sort((x, y) => x - y);
    return (light + 0.05) / (dark + 0.05);
};

test('six themes, and the default ones keep the ids that existing settings have', () => {
    assert.deepEqual(PEBBLE_THEMES.map(t => [t.id, t.label, t.uiTheme]), [
        ['pebble-dark', 'Pebble Red Dark', 'vs-dark'], ['pebble-light', 'Pebble Red Light', 'vs'],
        ['pebble-oxford-dark', 'Oxford Dark', 'vs-dark'], ['pebble-oxford-light', 'Oxford Light', 'vs'],
        ['pebble-epaper-dark', 'E-paper Dark', 'vs-dark'], ['pebble-epaper-light', 'E-paper Light', 'vs'],
    ]);
    assert.deepEqual(json('package.json').theia.frontend.config.defaultTheme, { dark: 'pebble-dark', light: 'pebble-light' });
});

for (const { label, uiTheme, palette: p, colors, tokenColors } of PEBBLE_THEMES) {
    test(`${label}: readable text and code, valid colours`, () => {
        const pairs: [string, string, string][] = [
            ...[p.app, p.bar, p.panel, p.raised, p.input, p.button, p.buttonHover].map((on): [string, string, string] => ['text', p.text, on]),
            ...[p.app, p.bar, p.panel, p.raised].map((on): [string, string, string] => ['secondary text', p.secondary, on]),
            ['primary button', p.primaryText, p.primary], ['its hover', p.primaryText, p.primaryHover],
            ['link', p.link, p.panel], ['search match', p.match, p.raised],
            ...[p.error, p.warning, p.info].map(([on]): [string, string, string] => ['message', p.text, on]),
            // The editor, and hover texts with code.
            ...tokenColors.flatMap(({ scope, settings }) => settings.foreground ? [[scope[0], settings.foreground, p.panel] as [string, string, string]] : []),
        ];
        const faint = pairs.map(([what, color, on]) => ({ what, color, on, ratio: contrast(color, on) })).filter(x => x.ratio < 4.5);
        assert.deepEqual(faint, []);
        for (const [color, on] of [[p.onAccent, p.accent], [p.statusText, p.status], [p.onSelection, p.tile], [p.onSelection, p.selection], [p.onSelection, p.selectionMuted]]) {
            assert.ok(contrast(color, on) >= 4.5, `${color} on ${on}`);
        }
        // The accent marks things without text: 3:1 is the rule for those.
        assert.ok(contrast(p.accent, p.panel) >= 3 && contrast(p.accent, p.bar) >= 3);
        assert.equal(luminance(p.panel) < 0.5, uiTheme === 'vs-dark');
        // Theia drops a colour that it cannot read.
        for (const [key, value] of Object.entries(colors)) { assert.match(value, /^#[0-9A-F]{6}([0-9A-F]{2})?$/, key); }
        assert.equal(colors['focusBorder'], p.accent);
        assert.equal(colors['editor.background'], p.panel);
    });
}

test('Pebble Red: tabs, tool windows and the status bar have the grays of E-paper, a selected row is red', () => {
    const [dark, light, , , grayDark, grayLight] = PEBBLE_THEMES.map(t => t.palette);
    for (const [red, gray] of [[dark, grayDark], [light, grayLight]]) {
        assert.deepEqual([red.tile, red.status, red.statusText], [gray.tile, gray.status, gray.statusText]);
        assert.notEqual(red.selection, gray.selection);
    }
});

test('SDK names have their own colour', () => {
    for (const { label, palette: { code } } of PEBBLE_THEMES) {
        for (const other of [code.kw, code.type, code.fn, code.str, code.num, code.com]) { assert.ok(![code.sdk, code.sdkType].includes(other), label); }
    }
});

const EXTENSION = ['resources', 'extensions', 'pebble-sdk-names'];
interface Rule { name: string; match: string }

/** The SDK names in a line of C code outside comments and strings, as "kind:name". */
function sdkNames(line: string): string[] {
    const rules: Rule[] = json(...EXTENSION, 'pebble-c.json').patterns;
    return rules.flatMap(rule => [...line.matchAll(new RegExp(rule.match, 'g'))].map(m => `${rule.name.split('.')[1]}:${m[0]}`));
}

test('SDK names in C', () => {
    assert.deepEqual(sdkNames('static TextLayer *s_time_layer; Window *window; GRect bounds; Tuple *t; BatteryChargeState s;'), ['type:TextLayer', 'type:Window', 'type:GRect', 'type:Tuple', 'type:BatteryChargeState']);
    assert.deepEqual(sdkNames('text_layer_set_text(s_time_layer, buffer); clock_is_24h_style(); app_event_loop(); worker_event_loop();'),
        ['function:text_layer_set_text', 'function:clock_is_24h_style', 'function:app_event_loop', 'function:worker_event_loop']);
    assert.deepEqual(sdkNames('APP_LOG(APP_LOG_LEVEL_INFO, x, GColorWhite, FONT_KEY_GOTHIC_14, TRIG_MAX_ANGLE)'),
        ['constant:APP_LOG', 'constant:APP_LOG_LEVEL_INFO', 'constant:GColorWhite', 'constant:FONT_KEY_GOTHIC_14', 'constant:TRIG_MAX_ANGLE']);
    assert.deepEqual(sdkNames('RESOURCE_ID_LOGO, MESSAGE_KEY_CITY, PBL_ROUND, PBL_PLATFORM_EMERY'), ['constant:RESOURCE_ID_LOGO', 'constant:MESSAGE_KEY_CITY', 'constant:PBL_ROUND', 'constant:PBL_PLATFORM_EMERY']);
});

test('names of the project and of the C library are not SDK names', () => {
    assert.deepEqual(sdkNames('layer_count_mine(); my_layer_add_child(); layer_add_child2(); window_load(); s_window; MyWindow w; GColorMine; Windows; tick_handler();'), []);
    assert.deepEqual(sdkNames('strftime(a, sizeof(a), b, localtime(&now)); time(NULL); struct tm *t; uint8_t x; time_t y; printf(z); malloc(1);'), []);
    // Members of a struct.
    assert.deepEqual(sdkNames('item.Window; item->layer_add_child(x);'), []);
});

test('the extension with the SDK names has every grammar that it names', () => {
    const { grammars } = json(...EXTENSION, 'package.json').contributes as { grammars: { scopeName: string; path: string; injectTo: string[] }[] };
    for (const { scopeName, path: file, injectTo } of grammars) {
        const grammar = json(...EXTENSION, file);
        assert.equal(grammar.scopeName, scopeName);
        for (const scope of injectTo) { assert.ok(grammar.injectionSelector.includes(`L:${scope} -comment -string`)); }
    }
    const [rule] = json(...EXTENSION, 'pebble-js.json').patterns as Rule[];
    assert.equal(new RegExp(rule.match).exec("Pebble.addEventListener('ready', f)")?.[3], 'addEventListener');
    assert.equal(new RegExp(rule.match).exec('my.Pebble.x; myPebble.x; pebble.x'), null);
});
