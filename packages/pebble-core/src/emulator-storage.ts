/**
 * The storage of an emulated watch, `<pebble-tool data>/<sdk>/<platform>/qemu_spi_flash.bin`.
 *
 * emery, flint and gabbro run on QEMU's `pebble-extflash`, whose flash is plain memory: a write replaces a byte,
 * where a real flash chip can only clear bits. The firmware (PebbleOS, subsys/fs/pfs/pfs.c) marks a page as
 * deleted by writing 0xfd over its flags and expects the older flags to stay (0xf8 or 0xf4). It takes a plain
 * 0xfd for a page in use, never erases it, and after enough installs refuses every app for good. Other
 * platforms' flash clears bits only, so their storage does not fill up like this.
 *
 * So Workbench erases such pages itself while the emulator is off, as the firmware does: whole 64 KB blocks with
 * nothing but deleted pages get the header of an erased page, with the block's erase count plus one.
 */

/**
 * argv: `clean`, `done`, `undo` or `check`, then platforms; one line of output for each (parseStorage).
 * - clean: erases the blocks of deleted pages when less than half of the pages are free. The new file is written
 *   beside the old one and verified, then replaces it; the old one stays as a backup.
 * - done: the emulator started from the cleaned file; removes the backup.
 * - undo: it did not; the backup replaces the file.
 * - check: only counts the pages.
 * A file that a process uses, or that does not look exactly as expected, is left alone.
 * It ends itself after 20 s, so that it never replaces a file late. No double quotes (wsl.ts refuses them).
 */
export const EMULATOR_STORAGE = `
import json, os, shutil, signal, sys, time
PAGE, BLOCK, SIZE = 4096, 65536, 32 * 1024 * 1024
MAGIC, REST = bytes([0x01, 0x50]), bytes([255]) * 4
FREE, DELETED, RECLAIMABLE, USED = 0xfe, 0xfd, (0xf8, 0xf4), (0xfa, 0xf6)

def flash_path(platform):
    base = os.path.expanduser('~/.pebble-sdk')
    if not os.path.exists(base):
        base = os.path.join(os.environ.get('XDG_DATA_HOME') or os.path.expanduser('~/.local/share'), 'pebble-sdk')
    with open(os.path.join(base, 'SDKs', 'current', 'sdk-core', 'manifest.json')) as f:
        sdk = json.load(f)['version']
    return os.path.realpath(os.path.join(base, sdk, platform, 'qemu_spi_flash.bin'))

def in_use(path):
    for pid in filter(str.isdigit, os.listdir('/proc') if os.path.isdir('/proc') else []):
        if int(pid) == os.getpid():
            continue
        try:
            with open('/proc/%s/cmdline' % pid, 'rb') as f:
                if os.fsencode(path) in f.read():
                    return True
            for fd in os.listdir('/proc/%s/fd' % pid):
                if os.readlink('/proc/%s/fd/%s' % (pid, fd)) == path:
                    return True
        except OSError:
            pass
    return False

def headers(path):
    with open(path, 'rb', buffering=0) as f:
        def read(at):
            f.seek(at)
            return f.read(12)
        return [read(at) for at in range(0, SIZE, PAGE)]

def layout(heads):
    per = BLOCK // PAGE
    blocks = [heads[i:i + per] for i in range(0, len(heads), per)]
    ours = [i for i, b in enumerate(blocks) if all(h[:2] == MAGIC for h in b)]
    if len(ours) < 64 or ours[-1] - ours[0] + 1 != len(ours):
        raise ValueError('unexpected layout')
    pages = [h for i in ours for h in blocks[i]]
    for h in pages:
        if h[2] not in (0xff, 0xfe, 0xfc) or h[3] not in (FREE, DELETED) + RECLAIMABLE + USED or h[4:8] != REST:
            raise ValueError('unexpected page header ' + h.hex())
    free = sum(h[3] == FREE or h[3] in RECLAIMABLE for h in pages)
    return {i: blocks[i] for i in ours}, free, len(pages)

def erased(block):
    count = max(int.from_bytes(h[8:12], 'little') for h in block)
    count = 1 if count == 0xffffffff else min(count + 1, 0xfffffffe)
    return (MAGIC + bytes([0xff, FREE]) + REST + count.to_bytes(4, 'little')).ljust(PAGE, bytes([255]))

def clean(path, new, backup):
    if os.path.exists(backup):
        # A start that was cancelled. When the emulator ran for a while since, the cleaned file works.
        if not os.path.samefile(path, backup) and os.path.getmtime(path) - os.path.getctime(backup) < 600:
            return 'pending'
        os.unlink(backup)
    blocks, free, total = layout(headers(path))
    dead = [i for i, b in blocks.items() if all(h[2:4] == bytes([0xfc, DELETED]) for h in b)]
    if free * 2 >= total or not dead:
        return 'ok %d %d' % (free, total)
    before = os.stat(path)
    with open(path, 'rb') as f:
        old = f.read()
    blank = [h for b in blocks.values() for h in b if h[2:4] == bytes([0xff, FREE])]
    if not blank or not any(old[at + 12:at + PAGE] == bytes([255]) * (PAGE - 12) for at in range(0, SIZE, PAGE) if old[at:at + 12] in blank):
        raise ValueError('no blank page')
    expected = {i: erased(blocks[i]) * (BLOCK // PAGE) for i in dead}
    shutil.copyfile(path, new)
    shutil.copymode(path, new)
    with open(new, 'r+b') as f:
        for i, data in expected.items():
            f.seek(i * BLOCK)
            f.write(data)
        f.flush()
        os.fsync(f.fileno())
    with open(new, 'rb') as f:
        for i in range(SIZE // BLOCK):
            if f.read(BLOCK) != expected.get(i, old[i * BLOCK:(i + 1) * BLOCK]):
                raise ValueError('the new file is wrong')
        if f.read(1):
            raise ValueError('the new file is too long')
    now = os.stat(path)
    if (now.st_ino, now.st_mtime_ns, now.st_size) != (before.st_ino, before.st_mtime_ns, before.st_size) or in_use(path):
        return 'busy'
    # The backup is the old file itself under a second name, so the storage exists at every moment.
    os.link(path, backup)
    os.replace(new, path)
    return 'cleaned %d %d %d' % (free, total, len(dead) * (BLOCK // PAGE))

def run(action, platform):
    path = flash_path(platform)
    new, backup = path + '.workbench-new', path + '.workbench-backup'
    if action == 'done':
        if os.path.exists(backup):
            os.unlink(backup)
        return 'done'
    if not os.path.exists(path):
        # Deleted (Reset): the emulator starts with new storage.
        if action == 'clean' and os.path.exists(backup):
            os.unlink(backup)
        return 'none'
    if os.path.getsize(path) != SIZE:
        # Another platform's flash, which needs none of this.
        return 'none'
    if action == 'check':
        blocks, free, total = layout(headers(path))
        return 'ok %d %d' % (free, total)
    if in_use(path):
        return 'busy'
    if action == 'undo':
        if not os.path.exists(backup):
            return 'none'
        os.replace(backup, path)
        return 'undone'
    try:
        return clean(path, new, backup)
    finally:
        if os.path.exists(new):
            os.unlink(new)

if hasattr(signal, 'alarm'):
    signal.alarm(20)
for platform in sys.argv[2:]:
    try:
        print(platform, run(sys.argv[1], platform), flush=True)
    except Exception as e:
        print(platform, 'error', type(e).__name__, e, flush=True)
`;

export type StorageAction = 'clean' | 'done' | 'undo' | 'check';

export interface StorageReport {
    platform: string;
    /** `ok`: nothing to do. `pending`: an earlier cleaning still has its backup. `busy`: a process uses the file. `none`: no file, one of another platform's flash, or no backup to restore. */
    state: 'ok' | 'cleaned' | 'pending' | 'busy' | 'none' | 'done' | 'undone' | 'error';
    /** Pages (4 KB) that were free, of all pages, and that were freed. */
    free?: number;
    total?: number;
    freed?: number;
    error?: string;
}

export function parseStorage(stdout: string): StorageReport[] {
    return stdout.split(/\r?\n/).flatMap((line): StorageReport[] => {
        const m = /^(\w+) (?:(ok|cleaned) (\d+) (\d+)(?: (\d+))?|(pending|busy|none|done|undone)|error (.*))$/.exec(line.trim());
        if (!m) { return []; }
        const [, platform, counted, free, total, freed, state, error] = m;
        if (counted) { return [{ platform, state: counted as StorageReport['state'], free: Number(free), total: Number(total), ...freed ? { freed: Number(freed) } : {} }]; }
        return [state ? { platform, state: state as StorageReport['state'] } : { platform, state: 'error', error }];
    });
}

/**
 * Whether an install failed because the storage is full: the firmware always keeps one block (16 pages) for
 * itself, and an install that finds no page has used up all others. One more block allows for what it wrote since.
 */
export const storageFull = (r: StorageReport | undefined): boolean => r?.state === 'ok' && r.free! <= 32;

/** What to do about full storage. */
export const STORAGE_FULL_ACTION = 'Use Restart Emulator: it frees the space of deleted apps and keeps your apps and settings. '
    + 'If the storage is still full after that, Reset Emulator helps, but it removes the apps and settings of all emulators.';
