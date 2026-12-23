import * as React from '@theia/core/shared/react';
import { LEVEL_TEXT, PlatformSize, SIZE_KINDS, SizeKind, SizeLevel, limitKb, sizeLevel, sizeLine, usedKb } from '@pebble-workbench/core/lib/app-size';

const ABOUT: Record<SizeKind, string> = {
    memory: 'Memory: what the app takes up when it loads (code and data). The rest is free for windows, text and images while it runs.',
    worker: 'Worker: the memory that the background worker takes up when it loads.',
    resources: 'Resources: images, fonts and other files, against the app store\'s limit.',
};

const Warning = ({ level, text }: { level: Exclude<SizeLevel, 'ok'>; text: string }): React.ReactElement =>
    <span className={`pebble-size-warning ${level}`}><span className={`codicon codicon-${level === 'over' ? 'error' : 'warning'}`} aria-hidden='true' />{text}</span>;

/** The size of the last build: one line for the watch selected for Run, opened to one row per built watch. Nothing when it is not known. */
export function AppSizeView({ sizes, selected }: { sizes: readonly PlatformSize[]; selected?: string }): React.ReactElement | null {
    const line = sizeLine(sizes, selected);
    if (!line) { return null; }
    const kinds = SIZE_KINDS.filter(kind => sizes.some(size => size[kind]));
    const about = [...kinds.map(kind => ABOUT[kind]), ...kinds.includes('memory') ? [] : ['The build does not tell how much memory this app uses.']].join('\n');
    const rows = [...sizes].sort((a, b) => Number(b.platform === selected) - Number(a.platform === selected));
    return <details className='pebble-disclosure pebble-size' data-section='app-size'>
        <summary title={about}>
            <span className='pebble-list-text pebble-size-line'><span>App size</span><span className='pebble-size-value'>{line.text}</span>{line.warnings.map(w => <Warning key={w.text} {...w} />)}</span>
        </summary>
        <div role='list' aria-label='App size on each watch'>{rows.map(size => <div key={size.platform} role='listitem' className='pebble-list-row' data-platform={size.platform}>
            <span className='pebble-size-name'>{size.platform}</span>
            <div className='pebble-size-uses'>{kinds.map(kind => {
                const use = size[kind], level = use && sizeLevel(use);
                return use && level && <span key={kind} className='pebble-size-use' data-kind={kind} data-level={level} title={`${use.used.toLocaleString()} of ${use.limit.toLocaleString()} bytes\n${ABOUT[kind]}`}>
                    <span className='pebble-muted'>{kind}</span><span className='pebble-size-value'>{usedKb(use)} / {limitKb(use)} KB</span>{level !== 'ok' && <Warning level={level} text={LEVEL_TEXT[level]} />}
                </span>;
            })}</div>
        </div>)}</div>
    </details>;
}
