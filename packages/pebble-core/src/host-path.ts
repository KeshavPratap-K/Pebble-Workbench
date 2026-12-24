import * as path from 'node:path';
import { RUNTIME } from './wsl.js';

/** A path as a key to compare it with others: Windows ignores the case of names. */
export const pathKey = (file: string, platform: NodeJS.Platform = process.platform): string => platform === 'win32' ? file.toLowerCase() : file;

/** Whether the runtime's tools can work in this folder of the computer: on WSL a folder on a Windows drive. */
export const usableFolder = (dir: string): boolean => RUNTIME.kind === 'wsl' ? /^[A-Za-z]:\\/.test(dir) : path.isAbsolute(dir);

/** Where usableFolder wants a file or folder, for messages. */
export const usablePlace = (): string => RUNTIME.kind === 'wsl' ? 'on a Windows drive' : 'on this computer, with its full path';
