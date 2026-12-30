import * as path from 'node:path';
import { startProcess } from './wsl.js';

/**
 * Whether this PC can run WSL 2 distributions, which are virtual machines. Runtime Setup asks before it downloads
 * anything; without this, the first sign of a problem would be a failed `wsl --import`. Only reads, without
 * administrator rights. Every value can be unknown (undefined).
 */
export interface VirtualizationFacts {
    /** A hypervisor runs. Windows starts one when the Virtual Machine Platform is on; inside a virtual machine this is always true. */
    hypervisor?: boolean;
    /** Virtualization is on in the firmware (BIOS/UEFI). Windows says false as soon as a hypervisor runs, so it only counts without one. */
    firmware?: boolean;
    /** The Windows feature Virtual Machine Platform is on. Not asked when the two above settle it. */
    platform?: boolean;
    /** This PC is itself a virtual machine. */
    guest?: boolean;
}

export interface VirtualizationContext {
    /** WSL answers. Without WSL its installation turns the Windows feature on, so that is no problem of its own. */
    wsl: boolean;
    /** A WSL 2 distribution is registered, or even running, which proves that it works. */
    distribution: 'none' | 'registered' | 'running';
}

export interface VirtualizationResult { state: 'ok' | 'warn' | 'fail'; detail: string }

export const VIRTUALIZATION_HELP = { label: 'Enable virtualization (Microsoft)', url: 'https://support.microsoft.com/windows/enable-virtualization-on-windows-c5578302-6e43-4b4b-a449-8ced115f58e1' };

/** Only `fail` stops a setup: no hypervisor runs, so WSL 2 cannot start anything. With a WSL 2 distribution or any doubt it is a warning. */
export function judgeVirtualization(facts: VirtualizationFacts | undefined, { wsl, distribution }: VirtualizationContext): VirtualizationResult {
    if (distribution === 'running') { return { state: 'ok', detail: 'WSL 2 is running' }; }
    const { hypervisor, firmware, platform, guest } = facts ?? {};
    const stop = distribution === 'none' ? 'fail' : 'warn';
    if (hypervisor === false) {
        if (firmware === false) { return { state: stop, detail: 'Virtualization is turned off. Turn it on in the BIOS/UEFI settings of this PC (often called Intel VT-x, AMD-V or SVM), then start Windows again.' }; }
        if (firmware === undefined) { return { state: 'warn', detail: 'Virtualization seems to be turned off. If setup fails, turn it on in the BIOS/UEFI settings of this PC.' }; }
        if (!wsl) { return { state: 'ok', detail: 'Turned on in the BIOS/UEFI settings' }; }
        return platform === true ? { state: stop, detail: 'Virtualization is available, but Windows has not started it. Restart Windows, then check again.' }
            : { state: stop, detail: 'The Windows feature Virtual Machine Platform is not running. Turn it on under "Turn Windows features on or off", restart Windows, then check again.' };
    }
    if (hypervisor === undefined) { return { state: 'warn', detail: 'Could not be checked. WSL 2 needs virtualization turned on in the BIOS/UEFI settings.' }; }
    if (wsl && platform === false) { return { state: 'warn', detail: 'The Windows feature Virtual Machine Platform seems to be off. If setup fails, turn it on under "Turn Windows features on or off" and restart Windows.' }; }
    if (guest) { return { state: 'warn', detail: 'This PC is a virtual machine. WSL 2 works in it only when its host allows nested virtualization.' }; }
    return { state: 'ok', detail: 'Turned on' };
}

// The query for the feature takes seconds, so it is left out when virtualization is off in the firmware.
const SCRIPT = `
$ErrorActionPreference = 'Stop'
try { $c = Get-CimInstance Win32_ComputerSystem -Property HypervisorPresent, Manufacturer, Model
  "hypervisor=$($c.HypervisorPresent)"; "model=$($c.Manufacturer) $($c.Model)" } catch { }
try { $p = @(Get-CimInstance Win32_Processor -Property VirtualizationFirmwareEnabled)[0].VirtualizationFirmwareEnabled
  "firmware=$p" } catch { }
if ($c.HypervisorPresent -or $p) {
  try { "platform=$((Get-CimInstance Win32_OptionalFeature -Filter "Name='VirtualMachinePlatform'").InstallState)" } catch { }
}`;

export function parseVirtualization(output: string): VirtualizationFacts {
    const value = (name: string) => new RegExp(`^${name}=(.*)$`, 'm').exec(output.replace(/\r/g, ''))?.[1].trim();
    const flag = (name: string) => { const v = value(name); return v === 'True' ? true : v === 'False' ? false : undefined; };
    const platform = value('platform'), model = value('model');
    return {
        hypervisor: flag('hypervisor'), firmware: flag('firmware'),
        // InstallState: 1 on, 2 off, 3 not there; anything else is unknown.
        platform: platform === '1' ? true : platform === '2' || platform === '3' ? false : undefined,
        guest: model === undefined ? undefined : /virtual machine|virtualbox|vmware|kvm|qemu|\bxen\b|parallels|bochs/i.test(model),
    };
}

export async function readVirtualization(): Promise<VirtualizationFacts> {
    const powershell = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const encoded = Buffer.from(SCRIPT, 'utf16le').toString('base64');
    const r = await startProcess(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { timeoutMs: 20_000 }).result;
    return parseVirtualization(r.stdout);
}
