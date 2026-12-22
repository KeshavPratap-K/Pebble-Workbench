import { DeployOptions, OperationResult } from '../common/pebble-runtime-protocol.js';
import { PLATFORM_SPECS } from '../common/platforms.js';
import { confirmAction } from './pebble-dialog.js';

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
    const stop = await confirmAction({
        title: 'Stop emulator',
        question: `Stop the ${name} emulator?`,
        text: foreign.otherWindow
            ? `Another Pebble Workbench window${foreign.otherWindow.project ? ` (${foreign.otherWindow.project})` : ''} is using it, and only one emulator of a model can run. A Run into it there is cancelled.`
            : `It is running${distribution ? ` in ${distribution}` : ''}, but this window did not start it. Only one emulator of a model can run.`,
        details: foreign.otherWindow ? undefined : `It may come from a terminal or an earlier session. Processes: ${foreign.processes.join(', ')}.`,
        ok: 'Stop and run',
    });
    if (stop) { return call({ replaceForeign: true }); }
    return {
        ...result, foreignEmulator: undefined,
        diagnostics: [...result.diagnostics.filter(d => d.severity !== 'info'), { severity: 'info', message: `Cancelled. The other ${name} emulator keeps running.` }],
    };
}
