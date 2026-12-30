import { TestContext, test } from 'node:test';
import * as assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// The Linux install script (release/install-linux.sh) with stand-ins for every command that measures, downloads or
// installs, so it runs the same everywhere (on Windows in Git Bash) and changes nothing.

const SCRIPT = path.resolve(__dirname, '..', '..', '..', 'release', 'install-linux.sh');
const BASH = process.platform === 'win32' ? path.join(process.env.ProgramFiles ?? '', 'Git', 'bin', 'bash.exe') : '/bin/bash';
// The script refuses to install as root, so its installation is only tested as another user.
const canRun = { skip: !fs.existsSync(BASH) ? 'no bash' : process.getuid?.() === 0 ? 'running as root' : false };

const OS = {
    jammy: 'NAME="Ubuntu"\nVERSION_ID="22.04"\nID=ubuntu\nID_LIKE=debian\n',
    noble: 'NAME="Ubuntu"\nVERSION_ID="24.04"\nID=ubuntu\nID_LIKE=debian\n',
    mint21: 'NAME="Linux Mint"\nVERSION_ID="21.3"\nID=linuxmint\nID_LIKE="ubuntu debian"\n',
    mint22: 'NAME="Linux Mint"\nVERSION_ID="22.1"\nID=linuxmint\nID_LIKE="ubuntu debian"\n',
    fedora: 'NAME="Fedora Linux"\nVERSION_ID=41\nID=fedora\n',
};
const DEB = 'the package', NAME = 'pebble-workbench_1.2.3-alpha_amd64.deb';
const sha = createHash('sha256').update(DEB).digest('hex');

/** Each writes its call to the log, except the ones that only measure. */
const TOOLS: Record<string, string> = {
    uname: 'echo "$F_MACHINE"',
    dpkg: 'echo "$F_ARCH"',
    getconf: 'echo "glibc $F_GLIBC"',
    df: 'echo "Filesystem 1024-blocks Used Available Capacity Mounted"; [[ $* == */usr ]] && free=$F_FREE || free=$F_TEMP; echo "/dev/x 1 1 $((free * 1024)) 1% /"',
    'dpkg-query': '[[ -n $F_INSTALLED ]] || exit 1; [[ $* == *Status* ]] && echo -n installed || echo -n "$F_INSTALLED"',
    'dpkg-deb': '[[ $(<"$2") == "the package" ]] && echo pebble-workbench',
    sudo: 'echo "sudo $1 $2 ${3##*/}" >> "$F_LOG"; [[ -f $3 && $(<"$3") == "the package" ]] || exit 9; exit "$F_APT"',
    curl: `for a; do url=$a; done; out=; while (($#)); do [[ $1 != --output ]] || out=$2; shift; done
echo "curl $url" >> "$F_LOG"
[[ $F_ONLINE == yes ]] || exit 6
case $url in
  */releases/latest) ;;
  */latest-linux.yml) printf 'version: %s\\npath: x\\n' "$F_VERSION" > "$out" ;;
  *.sha256) printf '%s\\n' "$F_SUMS" > "$out" ;;
  *.deb) printf 'the package' > "$out" ;;
  *) exit 22 ;;
esac`,
};

interface World { F_MACHINE: string; F_ARCH: string; F_GLIBC: string; F_FREE: string; F_TEMP: string; F_INSTALLED: string; F_ONLINE: string; F_VERSION: string; F_SUMS: string; F_APT: string }
const GOOD: World = { F_MACHINE: 'x86_64', F_ARCH: 'amd64', F_GLIBC: '2.39', F_FREE: '35840', F_TEMP: '35840', F_INSTALLED: '', F_ONLINE: 'yes', F_VERSION: '1.2.3-alpha', F_SUMS: `${sha}  ${NAME}`, F_APT: '0' };
const JAMMY: Partial<World> = { F_GLIBC: '2.35' };

interface Result { code: number | null; out: string; err: string; calls: string[]; left: string[] }

function computer(t: TestContext) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pebble-install-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    for (const [name, body] of Object.entries(TOOLS)) { fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 }); }
    // PATH is set inside bash, because Git Bash puts its own folders in front.
    const start = path.join(dir, 'start.sh');
    fs.writeFileSync(start, 'cd "$F_BIN" && PATH="$PWD:$PATH" && cd .. && exec bash "$@"\n');
    const slashes = (p: string) => p.replaceAll('\\', '/');
    /** Every run has its own log and temporary folder, so that several can run at once. */
    const run = async (system: string, change: Partial<World> = {}, args: string[] = [], script = SCRIPT): Promise<Result> => {
        const own = fs.mkdtempSync(path.join(dir, 'run-'));
        const temp = path.join(own, 'temp'), log = path.join(own, 'log'), release = path.join(own, 'os-release');
        fs.mkdirSync(temp);
        fs.writeFileSync(release, system);
        fs.writeFileSync(log, '');
        const env = { ...process.env, ...GOOD, ...change, F_BIN: slashes(bin), F_LOG: slashes(log), TMPDIR: slashes(temp), PEBBLE_WORKBENCH_OS_RELEASE: slashes(release), NAME: 'my-computer', ID: 'x' };
        const [code, out, err] = await new Promise<[number | null, string, string]>(resolve => {
            const child = execFile(BASH, [slashes(start), slashes(script), ...args], { env, timeout: 60_000, windowsHide: true }, (_, stdout, stderr) => resolve([child.exitCode, stdout, stderr]));
        });
        return { code, out, err, calls: fs.readFileSync(log, 'utf8').split('\n').filter(Boolean), left: fs.readdirSync(temp) };
    };
    return { dir, run };
}

/** Runs `check` for all items, four at a time. */
async function each<T>(items: T[], check: (item: T) => Promise<void>): Promise<void> {
    const rest = [...items];
    await Promise.all(Array.from({ length: 4 }, async () => { for (let item = rest.shift(); item !== undefined; item = rest.shift()) { await check(item); } }));
}
const REPO = 'curl https://github.com/KeshavPratap-K/Pebble-Workbench/releases';

test('install script: Ubuntu 22.04 gets every result, and nothing is downloaded', canRun, async t => {
    const r = await computer(t).run(OS.jammy, JAMMY);
    assert.equal(r.out, `Pebble Workbench can't be installed on this computer.

  Ubuntu version   22.04         needs 24.04 or newer
  Processor        64-bit x86    ok
  Disk space       35 GB free    ok
  GitHub           reachable     ok

Nothing was downloaded or changed. Upgrade Ubuntu to 24.04 or newer, then run this again.
`);
    assert.deepEqual([r.code, r.err, r.calls, r.left], [1, '', [`${REPO}/latest`], []]);
});

test('install script: every other problem, alone and together', canRun, async t => {
    const { run } = computer(t);
    const cases: [string, Partial<World>, number, RegExp[]][] = [
        [OS.noble, {}, 0, [/^This computer can run Pebble Workbench\./, /Ubuntu version {3}24\.04 {9}ok/]],
        [OS.noble.replace('24.04', '26.04'), { F_GLIBC: '2.43' }, 0, [/26\.04 +ok/]],
        [OS.noble.replace('24.04', '23.10'), { F_GLIBC: '2.38' }, 1, [/23\.10 +needs 24\.04 or newer/]],
        [OS.mint22, {}, 0, [/Linux system {5}Linux Mint 22\.1 ok \(based on Ubuntu; not tested\)/]],
        [OS.mint21, JAMMY, 1, [/Linux Mint 21\.3 needs a version based on Ubuntu 24\.04 or newer/, /Upgrade Linux Mint to/]],
        [OS.fedora, { F_GLIBC: '2.40', F_ARCH: '' }, 1, [/Fedora Linux 41 needs Ubuntu 24\.04 or newer/]],
        ['', {}, 1, [/Linux system +unknown +needs Ubuntu 24\.04 or newer/]],
        [OS.noble, { F_MACHINE: 'aarch64', F_ARCH: 'arm64' }, 1, [/Processor +64-bit Arm +needs 64-bit x86/]],
        [OS.noble, { F_ARCH: 'i386' }, 1, [/32-bit system +needs 64-bit x86/]],
        [OS.noble, { F_FREE: '2300' }, 0, [/Disk space +2\.2 GB free +ok/]],
        [OS.noble, { F_FREE: '2299' }, 1, [/Disk space +2\.2 GB free +needs 2\.3 GB/, /Free some disk space/]],
        [OS.noble, { F_FREE: '1000', F_INSTALLED: '1.0.0' }, 0, [/ok/]],
        [OS.noble, { F_FREE: '100', F_TEMP: '100' }, 1, [/Temporary files +0\.0 GB free +needs 0\.3 GB/, /changed\. Free some disk space, then run this again\.\n$/]],
        [OS.noble, { F_ONLINE: 'no' }, 1, [/GitHub +not reachable needed for the download/, /Check the internet connection/]],
        [OS.jammy, { ...JAMMY, F_MACHINE: 'i686', F_ARCH: 'i386', F_FREE: '10', F_ONLINE: 'no' }, 1, [/22\.04 +needs/, /32-bit x86 +needs/, /0\.0 GB free +needs/, /not reachable/]],
    ];
    await each(cases, async ([system, change, code, texts]) => {
        const r = await run(system, change, ['--check']);
        assert.equal(r.code, code, JSON.stringify([system, change, r]));
        for (const text of texts) { assert.match(r.out, text); }
        assert.deepEqual([r.err, r.calls, r.left], ['', [`${REPO}/latest`], []]);
    });
});

test('install script: downloads the latest release, checks it and installs it', canRun, async t => {
    const { run } = computer(t);
    const r = await run(OS.noble);
    assert.equal(r.code, 0, r.err);
    const download = [`${REPO}/latest`, `${REPO}/latest/download/latest-linux.yml`, `${REPO}/download/v1.2.3-alpha/${NAME}`, `${REPO}/download/v1.2.3-alpha/${NAME}.sha256`];
    assert.deepEqual([r.calls, r.left], [[...download, `sudo apt install ${NAME}`], []]);
    assert.match(r.out, /matches its SHA-256[\s\S]*is installed\. Start it/);

    await each([
        [{ F_SUMS: `${'0'.repeat(64)}  ${NAME}` }, /does not match its SHA-256/, download],
        [{ F_SUMS: `${sha}  ../other` }, /checksum file is not valid/, download],
        [{ F_SUMS: '' }, /checksum file is not valid/, download],
        [{ F_VERSION: '1.2.3; rm x' }, /no valid version/, download.slice(0, 2)],
        [{ F_APT: '100' }, /apt did not install the package/, [...download, `sudo apt install ${NAME}`]],
    ] as [Partial<World>, RegExp, string[]][], async ([change, message, calls]) => {
        const bad = await run(OS.noble, change);
        assert.match(bad.err, message);
        assert.deepEqual([bad.code, bad.calls, bad.left], [1, calls, []], 'the temporary folder is gone');
        assert.doesNotMatch(bad.out, /is installed/);
    });
    const same = await run(OS.noble, { F_INSTALLED: '1.2.3~alpha' });
    assert.deepEqual([same.code, same.calls.length], [0, 2]);
    assert.match(same.out, /1\.2\.3-alpha is installed already/);
});

test('install script: a package that is already here, and wrong arguments', canRun, async t => {
    const { dir, run } = computer(t);
    fs.writeFileSync(path.join(dir, 'my package.deb'), DEB);
    fs.writeFileSync(path.join(dir, 'other.deb'), 'something else');
    const r = await run(OS.noble, { F_ONLINE: 'no' }, ['my package.deb']);
    assert.deepEqual([r.code, r.calls], [0, ['sudo apt install my package.deb']], r.err);
    assert.doesNotMatch(r.out, /GitHub/);
    assert.equal((await run(OS.jammy, JAMMY, ['my package.deb'])).code, 1);
    await each([
        [['other.deb'], 1, /is not a package of Pebble Workbench/], [['none.deb'], 1, /There is no file none\.deb/],
        [['--chekc'], 2, /Unknown option --chekc/], [['--check', 'x'], 2, /^Usage/],
    ] as [string[], number, RegExp][], async ([args, code, message]) => {
        const bad = await run(OS.noble, {}, args);
        assert.deepEqual([bad.code, bad.calls], [code, []]);
        assert.match(bad.err, message);
    });
});

test('install script: a part of the file does nothing', canRun, async t => {
    const { dir, run } = computer(t);
    const text = fs.readFileSync(SCRIPT, 'utf8').trimEnd();
    assert.ok(!text.includes('\r'), 'LF line endings');
    // The end is where commands could already run; the rest is sampled.
    const cuts = [1, 2, 5, 8, 9, 11, 12, 13, 14, 16, 18, 20, ...Array.from({ length: 12 }, (_, i) => Math.floor(text.length * (i + 1) / 13))];
    await each(cuts, async cut => {
        const part = path.join(dir, `part-${cut}.sh`);
        fs.writeFileSync(part, text.slice(0, text.length - cut));
        const r = await run(OS.noble, {}, [], part);
        assert.deepEqual([r.calls, r.left], [[], []], `without the last ${cut} characters`);
    });
});
