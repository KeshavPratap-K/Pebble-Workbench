import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PbwInfo, readPbw, readZip } from './artifact.js';
import { clean } from './plugin-library.js';

/**
 * A .pbw that the user chose, from anywhere on the computer, to install on a watch. It belongs to no project, so
 * everything known about it comes from the file. Nothing here runs anything in it.
 */
export interface PbwFile extends PbwInfo {
    name: string;
    /** The file's name with its extension. */
    fileName: string;
    sha256: string;
    size: number;
}

export const MAX_PBW_BYTES = 16 * 1024 * 1024;

/** Why a chosen file cannot be installed, for the user. */
export class PbwFileError extends Error { }

const READ_ERRORS: Record<string, string> = {
    ENOENT: 'is not there any more', EACCES: 'cannot be read: access is denied', EPERM: 'cannot be read: access is denied',
    EBUSY: 'cannot be read: another program is using it',
    UNKNOWN: 'cannot be read: its drive or network folder is not available',
};

/** Without blocking, because the file may be on a network drive that does not answer. */
async function read(file: string): Promise<{ pbw: PbwFile; data: Buffer }> {
    const fileName = path.basename(file);
    const refuse = (why: string) => new PbwFileError(`${fileName} ${why}.`);
    if (!path.isAbsolute(file) || !/\.pbw$/i.test(file)) { throw refuse('is not a .pbw file'); }
    let data: Buffer;
    try {
        const stat = await fs.promises.stat(file);
        if (!stat.isFile()) { throw refuse('is not a file'); }
        if (stat.size > MAX_PBW_BYTES) { throw refuse(`is too large: a Pebble app has at most ${MAX_PBW_BYTES / 1024 / 1024} MB`); }
        data = await fs.promises.readFile(file);
    } catch (e) {
        if (e instanceof PbwFileError) { throw e; }
        const { code, message } = e as NodeJS.ErrnoException;
        throw refuse(READ_ERRORS[code ?? ''] ?? `cannot be read: ${message}`);
    }
    let appinfo: Buffer | undefined;
    try {
        appinfo = readZip(data, name => name === 'appinfo.json', MAX_PBW_BYTES).files.get('appinfo.json');
    } catch { throw refuse('is damaged, or not a .pbw file'); }
    let info: PbwInfo, plugin: unknown;
    try {
        info = readPbw(data);
        plugin = (JSON.parse(appinfo!.toString('utf8')) as Record<string, unknown>).plugin;
    } catch { throw refuse('is not a Pebble app'); }
    if (!info.uuid) { throw refuse('is not a Pebble app'); }
    if (info.platforms.length === 0) { throw refuse(plugin ? 'has only a plugin for the phone and no app for a watch' : 'has no build for a watch'); }
    return {
        data, pbw: {
            ...info, fileName, name: clean(info.name, 64) ?? fileName, version: clean(info.version, 32),
            sha256: createHash('sha256').update(data).digest('hex'), size: data.length,
        },
    };
}

/** Reads and checks a chosen file. Rejects with a PbwFileError. */
export const readPbwFile = async (file: string): Promise<PbwFile> => (await read(file)).pbw;

/**
 * Checks the file again and copies it to the computer's temporary folder: the runtime can read it there, also when
 * the file itself is on a network drive or in another distribution, and nobody can replace it between the check and
 * the installation. The caller removes it with removePbwCopy.
 */
export async function copyPbwFile(file: string, sha256: string): Promise<string> {
    const { pbw, data } = await read(file);
    if (pbw.sha256 !== sha256) { throw new PbwFileError(`${pbw.fileName} has changed since you chose it.`); }
    const copy = path.join(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pebble-install-')), 'app.pbw');
    try {
        await fs.promises.writeFile(copy, data);
    } catch (e) {
        removePbwCopy(copy);
        throw e;
    }
    return copy;
}

export function removePbwCopy(copy: string): void {
    try { fs.rmSync(path.dirname(copy), { recursive: true, force: true }); } catch (e) { console.warn(`Could not remove ${copy}: ${(e as Error).message}`); }
}
