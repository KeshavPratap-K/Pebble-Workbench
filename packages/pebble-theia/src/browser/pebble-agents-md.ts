import { injectable } from '@theia/core/shared/inversify';

/**
 * ai-core runs an "AGENTS.md migration" at startup that writes AGENTS.md into trusted workspace roots
 * which still have a legacy Theia AI project-info prompt. Pebble Workbench does not write into a
 * project unasked, also with AI features on, so the migration is a no-op (only `migrate` is used
 * by ai-core 1.77's AgentsMdFrontendApplicationContribution).
 */
@injectable()
export class PebbleNoAgentsMdMigration {
    async migrate(): Promise<[]> { return []; }
}
