import { injectable, interfaces } from '@theia/core/shared/inversify';
import { Message, MessageOptions } from '@theia/core/lib/common/message-service-protocol';
import { NotificationAbout, NotificationKinds, SAVED_MS } from '@pebble-workbench/core/lib/notification-kinds';
import { NotificationContentRenderer } from '@theia/messages/lib/browser/notification-content-renderer';
import { Notification, NotificationManager } from '@theia/messages/lib/browser/notifications-manager';

/**
 * Notifications without Markdown's backslash escapes and emphasis, as in VS Code: with them the path
 * `C:\app\.build\_out_` lost its second backslash and its underscores. Links and code still work.
 */
@injectable()
export class PebbleNotificationContentRenderer extends NotificationContentRenderer {
    constructor() {
        super();
        this.mdEngine.disable(['escape', 'emphasis']);
    }
}

/** Options for a message about a problem that `PebbleNotificationManager.clearKind` closes when it is solved. */
export const about = (kind: string): MessageOptions => ({ kind } as MessageOptions & NotificationAbout);
/** Options for a message that something was saved: it closes by itself, though it has buttons. */
export const SAVED = { closeAfter: SAVED_MS } as MessageOptions & NotificationAbout;

/** Notifications that close, also in the notification centre, when what they are about is solved or their time is over. */
@injectable()
export class PebbleNotificationManager extends NotificationManager {
    protected readonly kinds = new NotificationKinds(id => super.clear(id));

    /** What `kind` is about is solved, or tried again. */
    clearKind(kind: string): void { this.kinds.clear(kind); }

    override showMessage(message: Message): Promise<string | undefined> {
        this.kinds.shown(this.getMessageId(message), message.options as NotificationAbout | undefined);
        return super.showMessage(message);
    }

    override accept(notification: Notification | string, action: string | undefined): void {
        this.kinds.closed(this.getId(notification));
        super.accept(notification, action);
    }
}

export function bindPebbleNotifications(bind: interfaces.Bind, rebind: interfaces.Rebind): void {
    bind(PebbleNotificationManager).toSelf().inSingletonScope();
    rebind(NotificationManager).toService(PebbleNotificationManager);
    rebind(NotificationContentRenderer).to(PebbleNotificationContentRenderer).inSingletonScope();
}
