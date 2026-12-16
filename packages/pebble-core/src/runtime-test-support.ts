/**
 * Test helpers for the archive and import tests: a tar writer and a minimal Linux root file system that
 * `scanTar` accepts. Not part of the package's API (index.ts does not export it).
 */

export interface TarItem {
    name: string;
    /** '0' file (default), '5' directory, '2' symlink, 'L' GNU long name. */
    type?: string;
    content?: Buffer | string;
    link?: string;
}

function field(text: string, length: number): Buffer {
    const buf = Buffer.alloc(length);
    buf.write(text, 0, length, 'latin1');
    return buf;
}

function header(item: TarItem, size: number): Buffer {
    const h = Buffer.alloc(512);
    field(item.name.length > 100 ? item.name.slice(0, 100) : item.name, 100).copy(h, 0);
    field(item.type === '5' ? '0000755\0' : '0000644\0', 8).copy(h, 100);
    field('0000000\0', 8).copy(h, 108);
    field('0000000\0', 8).copy(h, 116);
    field(size.toString(8).padStart(11, '0') + '\0', 12).copy(h, 124);
    field('00000000000\0', 12).copy(h, 136);
    h.fill(0x20, 148, 156);
    h[156] = (item.type ?? '0').charCodeAt(0);
    if (item.link) { field(item.link, 100).copy(h, 157); }
    field('ustar\0', 6).copy(h, 257);
    field('00', 2).copy(h, 263);
    let sum = 0;
    for (const b of h) { sum += b; }
    field(sum.toString(8).padStart(6, '0') + '\0 ', 8).copy(h, 148);
    return h;
}

/** A tar file. `end: false` leaves out the two zero blocks (a cut-off archive). */
export function buildTar(items: TarItem[], options: { end?: boolean } = {}): Buffer {
    const parts: Buffer[] = [];
    const pad = (n: number) => Buffer.alloc((512 - (n % 512)) % 512);
    for (const item of items) {
        const data = item.content === undefined ? Buffer.alloc(0) : Buffer.from(item.content);
        const isFile = (item.type ?? '0') === '0';
        if (item.name.length > 100) {
            const long = Buffer.from(item.name + '\0');
            parts.push(header({ name: '././@LongLink', type: 'L' }, long.length), long, pad(long.length));
        }
        parts.push(header(item, isFile || item.type === 'L' ? data.length : 0));
        if (isFile) { parts.push(data, pad(data.length)); }
    }
    if (options.end !== false) { parts.push(Buffer.alloc(1024)); }
    return Buffer.concat(parts);
}

/** A 128-byte stand-in for a program: the ELF header of the given machine (0x3e is x86_64, 0xb7 aarch64). */
export function elf(machine = 0x3e): Buffer {
    const b = Buffer.alloc(128);
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]).copy(b);
    b.writeUInt16LE(machine, 18);
    return b;
}

export const PASSWD_PEBBLE = 'root:x:0:0:root:/root:/bin/bash\ndaemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin\nnobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin\npebble:x:1000:1000::/home/pebble:/bin/bash\n';
export const PASSWD_ROOT_ONLY = 'root:x:0:0:root:/root:/bin/bash\ndaemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin\nnobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin\n';
export const OS_RELEASE = 'PRETTY_NAME="Ubuntu 24.04.5 LTS"\nNAME="Ubuntu"\nVERSION_ID="24.04"\nID=ubuntu\n';

export interface RootfsOptions {
    passwd?: string | null;
    machine?: number;
    osRelease?: string | null;
    marker?: string;
    extra?: TarItem[];
    end?: boolean;
    withPrograms?: boolean;
}

/** The smallest tar that is a root file system for the scanner. Deterministic: the same options give the same bytes. */
export function miniRootfs(options: RootfsOptions = {}): Buffer {
    const items: TarItem[] = [
        { name: './', type: '5' }, { name: './bin/', type: '5' }, { name: './usr/', type: '5' }, { name: './usr/bin/', type: '5' }, { name: './usr/lib/', type: '5' }, { name: './etc/', type: '5' },
    ];
    if (options.withPrograms !== false) { items.push({ name: './usr/bin/ls', content: elf(options.machine) }, { name: './usr/bin/cat', content: elf(options.machine) }); }
    if (options.passwd !== null) { items.push({ name: './etc/passwd', content: options.passwd ?? PASSWD_PEBBLE }); }
    if (options.osRelease !== null) { items.push({ name: './etc/os-release', content: options.osRelease ?? OS_RELEASE }); }
    if (options.marker !== undefined) { items.push({ name: './etc/pebble-workbench/', type: '5' }, { name: './etc/pebble-workbench/owner.json', content: options.marker }); }
    items.push(...options.extra ?? []);
    return buildTar(items, { end: options.end });
}

/** `miniRootfs()` compressed with xz (Python lzma, CRC64): the decoder is tested on a real .tar.xz without needing an encoder. */
export const MINI_ROOTFS_XZ = Buffer.from('/Td6WFoAAATm1rRGAgAhARYAAAB0L+Wj4B//AWVdABcLvBx9AZXAHUo+eRW/ePpNfSwPtQBAEYs9nHIx9qGlaiO+1eVNekUIBbuOztfZNa1WtE8e/rSe35/H4aMgMyhJm1rWT2RbitzcAwNhnC0IBRRZ0W/AK/7z/OCAl7sN6kHtbuqYdfH7dcsE+hk0DY+2xZXRSoD25hs+9e1d92lqa32o2Vl7FU18lUxwZ+fSSGaiS9U7zerorQaVjiG+jLh1+6s3BeTY6r59qEwBZ3YnxDQItUvmmfRV5QypLw0FmGiGT9+NTaU5Rj93qONn2zvegF72RjXYdlRXAhUL1rGeAbWZ5JAYXacst+1+xxZHmxJPhKX7T0QBT71bgyPiADDLoiB5rrqYm6nUrTG6T+oh+se+y41vMzBqpOD5+rvhMPyE4jbfYYSHiRQA8Qzp4rR0IbhbPHr6EojGG6SjrV34aGmB8uZVu30e9GI5veCnDjzVz8sUdW2NyL49P6N/jpUMz7bXCgAAAADtHTxIcJ7EdAABgQOAQAAAi1LazLHEZ/sCAAAAAARZWg==', 'base64');
