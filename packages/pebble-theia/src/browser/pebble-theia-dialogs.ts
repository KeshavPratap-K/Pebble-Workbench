import { AbstractDialog, ConfirmDialog, ConfirmSaveDialog, Dialog, SingleTextInputDialog } from '@theia/core/lib/browser/dialogs';
import { Message } from '@theia/core/lib/browser/widgets/widget';
import { codicon } from '@theia/core/lib/browser/widgets/widget';

/** The protected members that are read here. */
interface Parts {
    readonly titleNode: HTMLElement;
    readonly contentNode: HTMLElement;
    readonly controlPanel: HTMLElement;
    readonly closeButton?: HTMLButtonElement;
    readonly acceptButton?: HTMLButtonElement;
    appendCloseButton(text?: string): HTMLButtonElement;
}

function restyle(dialog: AbstractDialog<unknown>): void {
    const question = dialog instanceof ConfirmDialog || dialog instanceof ConfirmSaveDialog;
    if (!question && !(dialog instanceof SingleTextInputDialog) || dialog.hasClass('pebble-dialog')) { return; }
    const parts = dialog as unknown as Parts;
    dialog.addClass('pebble-dialog');
    parts.controlPanel.classList.add('pebble-footer');
    // Theia names these windows after the menu entry: "New File...".
    parts.titleNode.textContent = parts.titleNode.textContent!.replace(/\s*(\.{3}|…)$/, '');
    if (question) {
        const summary = document.createElement('div'), icon = document.createElement('span'), text = document.createElement('div');
        summary.className = 'pebble-summary';
        icon.className = `pebble-summary-icon warning ${codicon('warning')}`;
        icon.setAttribute('aria-hidden', 'true');
        text.className = 'pebble-summary-text';
        text.append(...parts.contentNode.childNodes);
        summary.append(icon, text);
        parts.contentNode.append(summary);
    } else if (!parts.closeButton) {
        const cancel = parts.appendCloseButton(Dialog.CANCEL);
        if (parts.acceptButton) { parts.controlPanel.insertBefore(cancel, parts.acceptButton); }
    }
}

/**
 * Theia creates its questions and its dialogs for one text (New File, Rename) with `new`, so they cannot be
 * replaced by binding. They get the look of our own small popups (pebble-dialog.ts) when they open: an icon
 * tile beside a question, and a Cancel button beside a text field. What they do stays Theia's.
 */
export function restyleTheiaDialogs(): void {
    const prototype = AbstractDialog.prototype as unknown as { onAfterAttach(msg: Message): void };
    const attach = prototype.onAfterAttach;
    prototype.onAfterAttach = function (this: AbstractDialog<unknown>, msg: Message): void {
        restyle(this);
        attach.call(this, msg);
    };
}
