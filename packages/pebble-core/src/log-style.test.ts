import assert from 'node:assert/strict';
import test from 'node:test';
import { LogKind, LogLevel, LogStream, classifyLine } from './log-style.js';

/** "style:text" for each span, which reads better than columns. */
const styled = (kind: LogKind, line: string, level?: LogLevel) => classifyLine(kind, line, level).map(s => `${s.style}:${line.slice(s.start, s.end)}`);
const only = (kind: LogKind, line: string) => classifyLine(kind, line).map(s => s.style).join(' ');
// eslint-disable-next-line no-control-regex
const visible = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, '');

const WARNING = '\x1b[1m\x1b[31m';
const ERROR = '\x1b[41m\x1b[1m\x1b[37m';
const RESET = '\x1b[0m';

test('build diagnostics and results', () => {
    assert.equal(only('build', '../src/c/main.c:12:3: error: expected \';\' before \'}\' token'), 'error');
    assert.equal(only('build', 'C:\\work\\app\\src\\c\\main.c:12:3: error: x'), 'error');
    assert.equal(only('build', '../src/c/main.c:1:10: fatal error: missing.h: No such file or directory'), 'error');
    assert.equal(only('build', '../src/c/main.c:7:5: warning: unused variable \'x\' [-Wunused-variable]'), 'warning');
    assert.equal(only('build', '../src/c/main.c:7:5: note: declared here'), 'info');
    assert.equal(only('build', '../src/c/main.c: In function \'init\':'), 'muted');
    assert.equal(only('build', '/home/pebble/x/ld: build/emery/src/c/main.c.1.o: in function `main\':'), '');
    assert.equal(only('build', 'main.c:(.text.startup.main+0x4): undefined reference to `foo\''), 'error');
    assert.equal(only('build', 'collect2: error: ld returned 1 exit status'), 'error');
    assert.equal(only('build', 'arm-none-eabi-ld: region `APP\' overflowed by 100 bytes'), 'error');
    assert.equal(only('build', 'Build failed'), 'error');
    assert.equal(only('build', '\'build\' finished successfully (1.234s)'), 'success');
    assert.equal(only('build', '[ 3/12] Compiling src/c/main.c'), 'info');
    assert.equal(only('build', 'Setting top to                           : /mnt/c/x'), 'muted');
    assert.equal(only('build', '> pebble build   (in C:\\work\\app)'), 'command');
    assert.equal(only('build', '[exit 0 in 4.2 s]'), 'success');
    assert.equal(only('build', '[exit 1 in 4.2 s]'), 'error');
    assert.equal(only('build', '[exit null, cancelled in 1.0 s]'), 'warning');
    assert.equal(only('build', '[exit null, timed out in 600.0 s]'), 'error');
});

test('a word inside a line is not a severity', () => {
    for (const line of [
        'Compiling error_handling.c', 'no errors found', 'The warning light is on', '  APP_LOG("error: %s", msg);',
        '0 warnings, 0 errors', 'Resource ERROR_ICON added', 'return error;',
    ]) {
        assert.deepEqual(classifyLine('build', line), [], line);
        assert.deepEqual(classifyLine('logs', line), [], line);
        assert.deepEqual(classifyLine('git', line), [], line);
    }
    assert.deepEqual(styled('logs', '[10:00:00] pkjs> fetched error page, no warning'), ['muted:[10:00:00]', 'info:pkjs>']);
});

test('Pebble log lines: time, source, level and the message', () => {
    assert.deepEqual(styled('logs', '[10:00:00] main.c:12> hello'), ['muted:[10:00:00]', 'info:main.c:12>']);
    assert.deepEqual(styled('logs', '[10:00:00] main.c:12> low', 'warning'), ['muted:[10:00:00]', 'info:main.c:12>', 'warning:low']);
    assert.deepEqual(styled('logs', '[10:00:00] main.c:12> x', 'debug'), ['muted:[10:00:00]', 'muted:main.c:12>', 'muted:x']);
    assert.deepEqual(styled('logs', 'second line of the message', 'error'), ['error:second line of the message']);
    assert.deepEqual(styled('logs', '[10:00:00] pkjs> TypeError: x is undefined').at(-1), 'error:TypeError: x is undefined');
    assert.deepEqual(styled('logs', '[10:00:00] main.c:1> App fault! {u} PC: 0x1 LR: 0x2').at(-1), 'fatal:App fault! {u} PC: 0x1 LR: 0x2');
    assert.equal(only('logs', '[crash] My App crashed in f (main.c:1)'), 'fatal');
    assert.equal(only('logs', '[crash]   PC 0x1  f  C:\\a\\main.c(1)'), 'error');
    assert.equal(only('logs', 'Crashed, but no active project available to desym.'), 'muted');
    assert.equal(only('logs', 'App install succeeded.'), 'success');
    assert.equal(only('logs', 'ERROR:pypkjs.runner:boom'), 'error');
    assert.equal(only('logs', '[log stream ended: exit null]'), 'muted');
    assert.equal(only('logs', '[log stream ended: exit 1]'), 'warning');
    assert.equal(only('logs', '[emery log stream ended: exit null]'), 'muted');
    assert.equal(only('logs', '[emery log stream ended: exit 1]'), 'warning');
    assert.equal(only('logs', '[pebble kill: exit 0]'), 'success');
    assert.equal(only('logs', '[install: installed. The phone confirmed the installation.]'), 'success');
    assert.equal(only('logs', '[install: timeout. No connection to the watch within the time limit.]'), 'error');
});

test('Git log channel lines', () => {
    const time = '2026-12-05T10:00:00.123Z';
    assert.deepEqual(styled('git', `${time} [info] > git status -z -uall [12ms]`), [`muted:${time}`, 'info:[info]', 'command:> git status -z -uall [12ms]']);
    assert.deepEqual(styled('git', `${time} [Info] [Model] opened`), [`muted:${time}`, 'info:[Info]']);
    assert.deepEqual(styled('git', `${time} [warning] slow`), [`muted:${time}`, 'warning:[warning]', 'warning:slow']);
    assert.deepEqual(styled('git', `${time} [error] boom`), [`muted:${time}`, 'error:[error]', 'error:boom']);
    assert.deepEqual(styled('git', `${time} [debug] detail`), [`muted:${time} [debug] detail`]);
    assert.equal(only('git', 'fatal: not a git repository'), 'error');
    assert.equal(only('git', 'error: pathspec \'x\' did not match'), 'error');
    assert.equal(only('git', 'warning: LF will be replaced by CRLF'), 'warning');
    assert.equal(only('git', 'hint: use --force'), 'info');
    assert.equal(only('git', 'The following paths are ignored'), '');
});

test('ANSI split over chunks is joined; visible text is unchanged', () => {
    const source = 'a \x1b[31mred\x1b[0m b\n\x1b[1;32mgreen\x1b[0m\n';
    for (let at = 0; at <= source.length; at++) {
        for (const kind of ['build', 'logs'] as const) {
            const stream = new LogStream(kind);
            const first = stream.push(source.slice(0, at));
            const second = stream.push(source.slice(at));
            assert.equal(first.text + second.text, source, `split at ${at}`);
            // Neither chunk may end inside a sequence.
            assert.ok(!visible(first.text).includes('\x1b') && !visible(second.text).includes('\x1b'), `split at ${at}`);
        }
    }
});

test('sequences the channel cannot show are dropped or reduced', () => {
    const push = (text: string) => new LogStream('build').push(text).text;
    assert.equal(push('a\x1b[2Kb\x1b[1Ac\x1b]0;title\x07d'), 'abcd');
    assert.equal(push('\x1b[38;5;196mx'), 'x');
    assert.equal(push('\x1b[38;5;1mx'), '\x1b[31mx');
    assert.equal(push('\x1b[1;38;2;10;20;30mx'), '\x1b[1mx');
    // An escape that never ends does not hold the text back for ever.
    assert.ok(new LogStream('build').push('\x1b]' + 'x'.repeat(1000)).text.length > 900);
});

test('lines a program coloured itself are marked, also across lines and chunks', () => {
    const stream = new LogStream('build');
    assert.deepEqual(stream.push('plain\n\x1b[31mred\n').lines.map(l => l.ansi), [false, true, true]);
    assert.deepEqual(stream.push('still\x1b[0m\nplain').lines.map(l => l.ansi), [true, false]);
    assert.deepEqual(new LogStream('build').push('\x1b[0mreset only').lines.map(l => l.ansi), [false]);
    const split = new LogStream('build');
    split.push('\x1b[31mred\x1b[0m');
    assert.deepEqual(split.push(' tail\nnext').lines.map(l => l.ansi), [true, false], 'the rest of a coloured line');
    // Small pieces: every warning line keeps its level in the last piece that touches it.
    const pieces = Array.from({ length: 50 }, (_, i) => `${WARNING}[10:00:00] a.c:${i}> warn${RESET}\n[10:00:00] pkjs> plain\n`).join('');
    for (const size of [1, 7, 13]) {
        const logs = new LogStream('logs');
        const seen = [{ text: '', level: undefined as LogLevel | undefined }];
        for (let at = 0; at < pieces.length; at += size) {
            const chunk = logs.push(pieces.slice(at, at + size));
            for (const [index, part] of chunk.text.split('\n').entries()) {
                if (index > 0) { seen.push({ text: '', level: undefined }); }
                seen[seen.length - 1].text += part;
                seen[seen.length - 1].level = chunk.lines[index].level;
            }
        }
        for (const line of seen.slice(0, -1)) {
            assert.equal(visible(line.text) === '[10:00:00] pkjs> plain' ? undefined : 'warning', line.level, `size ${size}: ${line.text}`);
        }
    }
    stream.push('\x1b[32m');
    stream.reset();
    assert.deepEqual(stream.push('x').lines.map(l => l.ansi), [false]);
});

test('pebble-tool level colours become levels, split at any place and over several lines', () => {
    const source = `${WARNING}[10:00:00] a.c:1> one\ntwo${RESET}\n[10:00:01] a.c:2> info\n${ERROR}[10:00:02] a.c:3> bad${RESET}\n\x1b[36m[10:00:03] a.c:4> v${RESET}\n`;
    const expected = ['warning', 'warning', undefined, 'error', 'debug', undefined];
    for (let at = 0; at <= source.length; at++) {
        const stream = new LogStream('logs');
        const chunks = [stream.push(source.slice(0, at)), stream.push(source.slice(at))];
        const text = chunks[0].text + chunks[1].text;
        assert.equal(text, visible(source), `split at ${at}`);
        // The line broken by the split is in both chunks; the later one has to know all of it.
        const levels = [...chunks[0].lines.slice(0, -1), ...chunks[1].lines].map(l => l.level);
        assert.deepEqual(levels, expected, `split at ${at}`);
        assert.ok(chunks.every(c => c.lines.every(l => !l.ansi)), `split at ${at}`);
    }
});

test('other colours in a log are left to the channel', () => {
    const chunk = new LogStream('logs').push('\x1b[36mcyan text\x1b[0m');
    assert.equal(chunk.text, '\x1b[36mcyan text\x1b[0m');
    assert.deepEqual(chunk.lines, [{ level: undefined, ansi: true }]);
});

test('a very long line is classified by its beginning, quickly', () => {
    const line = 'x:1:1: error: ' + 'a'.repeat(2_000_000);
    const started = Date.now();
    assert.deepEqual(classifyLine('build', line), [{ start: 0, end: line.length, style: 'error' }]);
    classifyLine('build', 'a:'.repeat(1_000_000));
    assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
});
