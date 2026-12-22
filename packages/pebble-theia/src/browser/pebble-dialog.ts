import { AbstractDialog } from '@theia/core/lib/browser/dialogs';
import { codicon } from '@theia/core/lib/browser/widgets/widget';

export interface DialogSummary {
    /** Codicon name, such as `folder-opened`. */
    icon: string;
    /** Colours the icon. */
    tone?: 'warning' | 'danger';
    heading: string;
    /** The muted text under the heading; more than one entry makes paragraphs. */
    text: string | readonly string[];
}

let lastId = 0;

function append<K extends keyof HTMLElementTagNameMap>(parent: HTMLElement, tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
    const element = parent.appendChild(document.createElement(tag));
    element.className = className;
    element.textContent = text;
    return element;
}

/**
 * A small popup in the style of Install on Watch: a summary (icon tile, heading, muted text) above the footer.
 * All text is set as text, never as markup. The heading and the text name and describe the dialog for screen readers.
 */
export abstract class PebbleDialog<T> extends AbstractDialog<T> {
    constructor(title: string, summary: DialogSummary) {
        super({ title });
        this.addClass('pebble-dialog');
        this.controlPanel.classList.add('pebble-footer');
        const id = `pebble-dialog-${++lastId}`;

        const node = append(this.contentNode, 'div', 'pebble-summary');
        append(node, 'span', `pebble-summary-icon ${summary.tone ?? ''} ${codicon(summary.icon)}`).setAttribute('aria-hidden', 'true');
        const words = append(node, 'div', 'pebble-summary-text');
        append(words, 'h2', '', summary.heading).id = `${id}-heading`;
        const text = append(words, 'div');
        text.id = `${id}-text`;
        for (const paragraph of [summary.text].flat()) { append(text, 'p', '', paragraph); }

        const block = this.contentNode.parentElement!;
        block.setAttribute('role', summary.tone ? 'alertdialog' : 'dialog');
        block.setAttribute('aria-modal', 'true');
        block.setAttribute('aria-labelledby', `${id}-heading`);
        block.setAttribute('aria-describedby', `${id}-text`);

        // Theia's close icon is for the mouse only; Enter closes already once it has the focus.
        const cross = this.closeCrossNode;
        cross.tabIndex = 0;
        cross.title = 'Close';
        cross.setAttribute('role', 'button');
        cross.setAttribute('aria-label', 'Close');
        cross.addEventListener('keydown', e => { if (e.key === ' ') { e.preventDefault(); this.close(); } });
    }

    /** Enter on a button presses that button; anywhere else it accepts, as in other dialogs. */
    protected override handleEnter(event: KeyboardEvent): boolean | void {
        return event.target instanceof Element && event.target.closest('button, summary, [role=button]') ? false : super.handleEnter(event);
    }
}

export interface ConfirmOptions {
    /** Short title of the window, such as `Reset emulator`. */
    title: string;
    /** The heading, such as `Reset the emulator?`. */
    question: string;
    /** The reason and every important consequence: always visible. */
    text: string | readonly string[];
    /** Secondary facts, folded away: a sentence, or names with values. */
    details?: string | readonly (readonly [name: string, value: string])[];
    /** Data is removed: red icon and button, and Cancel has the focus. */
    danger?: boolean;
    /** Codicon name; by default a warning sign, or a bin for `danger`. */
    icon?: string;
    /** The button that does it, named after the action. */
    ok: string;
}

class PebbleConfirmDialog extends PebbleDialog<'ok' | 'other'> {
    protected choice: 'ok' | 'other' = 'ok';

    constructor(protected readonly options: ConfirmOptions, other?: string) {
        const { title, question, text, details, danger, icon, ok } = options;
        super(title, { icon: icon ?? (danger ? 'trash' : 'warning'), tone: danger ? 'danger' : 'warning', heading: question, text });
        this.addClass('pebble-confirm-dialog');
        if (details?.length) {
            const fold = append(this.contentNode, 'details', 'pebble-disclosure');
            append(fold, 'summary', '', 'Details');
            if (typeof details === 'string') {
                append(fold, 'p', '', details);
            } else {
                const facts = append(fold, 'dl', 'pebble-facts');
                for (const [name, value] of details) {
                    append(facts, 'dt', '', name);
                    append(facts, 'dd', '', value);
                }
            }
        }
        this.appendCloseButton('Cancel');
        if (other) { this.appendButton(other, false).addEventListener('click', () => { this.choice = 'other'; void this.accept(); }); }
        this.appendAcceptButton(ok).classList.toggle('pebble-danger', !!danger);
    }

    get value(): 'ok' | 'other' { return this.choice; }

    protected override onActivateRequest(msg: Parameters<AbstractDialog<void>['onActivateRequest']>[0]): void {
        super.onActivateRequest(msg);
        if (this.options.danger) { this.closeButton?.focus(); }
    }

    /** Nothing is removed by an Enter that is not on the button. */
    protected override handleEnter(event: KeyboardEvent): boolean | void {
        return this.options.danger ? false : super.handleEnter(event);
    }
}

/** Asks before an action. True only for the action's button; Cancel, Escape and the close icon are false. */
export async function confirmAction(options: ConfirmOptions): Promise<boolean> {
    return await new PebbleConfirmDialog(options).open() === 'ok';
}

/** Like `confirmAction` with a second way to go on, `other`. Undefined when cancelled. */
export function chooseAction(options: ConfirmOptions & { other: string }): Promise<'ok' | 'other' | undefined> {
    return new PebbleConfirmDialog(options, options.other).open();
}
