import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

// Text in the IDE's controls is centred by layout, on Segoe UI faces whose ascent and descent are even around the
// capitals (pebble-tokens.css). These checks keep that, and keep per-control 1px nudges from coming back; the
// rendered result is measured by `npm run smoke -- --only text-centring`.

const STYLE = path.resolve(__dirname, '..', '..', 'pebble-theia', 'src', 'browser', 'style');
const css = (name: string) => fs.readFileSync(path.join(STYLE, name), 'utf8');

test('Segoe UI faces have an even ascent and descent around the capitals, with the same line height', () => {
    const faces = [...css('pebble-tokens.css').matchAll(/@font-face \{([^}]*)\}/g)].map(m => m[1]).filter(f => /font-family: 'Segoe UI'/.test(f));
    for (const weight of ['400', '600', '700']) {
        for (const style of ['normal', 'italic']) {
            const face = faces.find(f => f.includes(`font-weight: ${weight};`) && f.includes(`font-style: ${style};`));
            assert.ok(face, `a Segoe UI ${weight} ${style} face`);
            const ascent = Number(/ascent-override: ([\d.]+)%/.exec(face)?.[1]);
            const descent = Number(/descent-override: ([\d.]+)%/.exec(face)?.[1]);
            // Segoe UI: cap height 70.3%, ascent 107.9% + descent 25.1% = 133%.
            assert.ok(Math.abs(ascent - 70.3 - descent) < 0.1, `capitals in the middle (${weight} ${style})`);
            assert.ok(Math.abs(ascent + descent - 133) < 0.1, `same line height (${weight} ${style})`);
            assert.match(face, /src: local\('Segoe UI[^']*'\)/);
        }
    }
});

test('no control nudges its text or icon by a pixel', () => {
    for (const name of fs.readdirSync(STYLE).filter(n => n.endsWith('.css'))) {
        const text = css(name);
        assert.doesNotMatch(text, /position: relative; top: -?1px/, `${name}: a 1px top nudge`);
        assert.doesNotMatch(text, /padding-block: 3px 5px/, `${name}: uneven button padding`);
        assert.doesNotMatch(text, /padding-bottom: 2px !important/, `${name}: a padding nudge`);
    }
});
