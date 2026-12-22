import { ConfirmDialog } from '@theia/core/lib/browser';
import { DeployOptions, OperationResult } from '../common/pebble-runtime-protocol.js';
import { PLATFORM_SPECS } from '../common/platforms.js';

/**
 * A Run, Start or Restart: `call` without options first. When it found a running emulator of its platform that
 * this window did not start (another window's, a terminal's, an earlier session's), it stopped nothing; this asks, and only if
 * the user agrees calls again to stop that emulator. Cancel leaves it running and ends the operation.
 */
export async function askBeforeReplacing(call: (options: DeployOptions) => Promise<OperationResult>, distribution?: string): Promise<OperationResult> {
    const result = await call({});
    const foreign = result.foreignEmulator;
    if (!foreign) { return result; }
    const name = `${PLATFORM_SPECS[foreign.platform]?.model ?? foreign.platform} (${foreign.platform})`;
    const stop = await new ConfirmDialog({
        title: 'Stop the Other Emulator?',
        msg: foreign.otherWindow ? `Another Pebble Workbench window${foreign.otherWindow.project ? ` (${foreign.otherWindow.project})` : ''} is using the ${name} emulator. `
            + 'Only one emulator of a model can run, so it has to stop in that window for this one to start. A Run into it there is cancelled.' : `A ${name} emulator is running${distribution ? ` in ${distribution}` : ''} that this window did not start, `
            + `for example from a terminal or an earlier session (processes ${foreign.processes.join(', ')}). `
            + 'Only one emulator of a model can run, so it has to stop for this one to start.',
        ok: 'Stop and Run', cancel: 'Cancel',
    }).open();
    if (stop) { return call({ replaceForeign: true }); }
    return {
        ...result, foreignEmulator: undefined,
        diagnostics: [...result.diagnostics.filter(d => d.severity !== 'info'), { severity: 'info', message: `Cancelled. The other ${name} emulator keeps running.` }],
    };
}
