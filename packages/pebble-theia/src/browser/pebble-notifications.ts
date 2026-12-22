import { injectable, interfaces } from '@theia/core/shared/inversify';
import { NotificationContentRenderer } from '@theia/messages/lib/browser/notification-content-renderer';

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

export function bindPebbleNotifications(rebind: interfaces.Rebind): void {
    rebind(NotificationContentRenderer).to(PebbleNotificationContentRenderer).inSingletonScope();
}
