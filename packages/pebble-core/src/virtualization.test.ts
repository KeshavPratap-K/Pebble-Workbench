import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { VirtualizationContext, VirtualizationFacts, judgeVirtualization, parseVirtualization, readVirtualization } from './virtualization.js';

const win = { skip: process.platform !== 'win32' };
const NEW: VirtualizationContext = { wsl: true, distribution: 'none' };

test('virtualization: only a PC without a hypervisor and without a WSL 2 distribution is stopped', () => {
    const cases: [VirtualizationFacts | undefined, Partial<VirtualizationContext>, string, RegExp][] = [
        [{ hypervisor: true, firmware: false, platform: true }, {}, 'ok', /^Turned on$/], // Windows reports the firmware as false then
        [{ hypervisor: false, firmware: false }, {}, 'fail', /BIOS\/UEFI/],
        [{ hypervisor: false, firmware: false }, { wsl: false }, 'fail', /BIOS\/UEFI/],
        [{ hypervisor: false, firmware: false }, { distribution: 'registered' }, 'warn', /BIOS\/UEFI/],
        [{ hypervisor: false, firmware: false }, { distribution: 'running' }, 'ok', /running/],
        [{ hypervisor: false, firmware: true, platform: false }, {}, 'fail', /Virtual Machine Platform/],
        [{ hypervisor: false, firmware: true, platform: true }, {}, 'fail', /Restart Windows/],
        [{ hypervisor: false, firmware: true, platform: false }, { wsl: false }, 'ok', /Turned on/], // WSL's installation turns the feature on
        [{ hypervisor: false }, {}, 'warn', /seems/],
        [{ hypervisor: true, platform: false }, {}, 'warn', /Virtual Machine Platform/],
        [{ hypervisor: true, platform: true, guest: true }, {}, 'warn', /nested virtualization/],
        [{ hypervisor: true }, {}, 'ok', /^Turned on$/],
        [{}, {}, 'warn', /Could not be checked/],
        [undefined, {}, 'warn', /Could not be checked/],
        [undefined, { distribution: 'running' }, 'ok', /running/],
    ];
    for (const [facts, context, state, detail] of cases) {
        const r = judgeVirtualization(facts, { ...NEW, ...context });
        assert.equal(r.state, state, JSON.stringify([facts, context, r]));
        assert.match(r.detail, detail);
    }
});

test('virtualization: what Windows answers is read, and missing answers stay unknown', () => {
    assert.deepEqual(parseVirtualization('hypervisor=True\r\nmodel=ASUSTeK COMPUTER INC. ROG Strix\r\nfirmware=False\r\nplatform=1\r\n'), { hypervisor: true, firmware: false, platform: true, guest: false });
    assert.deepEqual(parseVirtualization('hypervisor=False\r\nmodel=Dell Inc. XPS\r\nfirmware=True\r\nplatform=2\r\n'), { hypervisor: false, firmware: true, platform: false, guest: false });
    assert.deepEqual(parseVirtualization('hypervisor=\nplatform=4\nmodel=Microsoft Corporation Virtual Machine'), { hypervisor: undefined, firmware: undefined, platform: undefined, guest: true });
    assert.deepEqual(parseVirtualization(''), { hypervisor: undefined, firmware: undefined, platform: undefined, guest: undefined });
});

test('virtualization: the real query answers without administrator rights', win, async () => {
    const facts = await readVirtualization();
    assert.equal(typeof facts.hypervisor, 'boolean', JSON.stringify(facts));
    assert.equal(typeof facts.firmware, 'boolean', JSON.stringify(facts));
});
