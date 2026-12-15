import type { Command } from 'commander';
import { registerArchiveCommand } from './archive.ts';
import { registerCancelIndexingCommand } from './cancel-indexing.ts';
import { registerCreateCommand } from './create.ts';
import { registerHistoryCommand } from './history.ts';
import { registerHostURLsCommand } from './host-urls.ts';
import { registerIndexingErrorsCommand } from './indexing-errors.ts';
import { registerIngestCardCommand } from './ingest-card.ts';
import { registerListCommand } from './list.ts';
import { registerMilestoneCommand } from './milestone.ts';
import { registerMountCommand } from './mount.ts';
import { registerPublishCommand } from './publish.ts';
import { registerPullCommand } from './pull.ts';
import { registerPushCommand } from './push.ts';
import { registerRemoveCommand } from './remove.ts';
import { registerRestoreCommand } from './restore.ts';
import { registerRevertCommand } from './revert.ts';
import { registerShowCommand } from './show.ts';
import { registerStatusCommand } from './status.ts';
import { registerSyncCommand } from './sync.ts';
import { registerUnmountCommand } from './unmount.ts';
import { registerUnpublishCommand } from './unpublish.ts';
import { registerWaitForReadyCommand } from './wait-for-ready.ts';
import { registerWatchCommand } from './watch/index.ts';

export function registerRealmCommand(program: Command): void {
  let realm = program
    .command('realm')
    .description('Manage realms on the realm server');

  registerArchiveCommand(realm);
  registerCancelIndexingCommand(realm);
  registerCreateCommand(realm);
  registerHistoryCommand(realm);
  registerHostURLsCommand(realm);
  registerIndexingErrorsCommand(realm);
  registerIngestCardCommand(realm);
  registerListCommand(realm);
  registerMilestoneCommand(realm);
  registerMountCommand(realm);
  registerPublishCommand(realm);
  registerPullCommand(realm);
  registerPushCommand(realm);
  registerRemoveCommand(realm);
  registerRestoreCommand(realm);
  registerRevertCommand(realm);
  registerShowCommand(realm);
  const sync = registerSyncCommand(realm);
  registerStatusCommand(sync);
  registerUnmountCommand(realm);
  registerUnpublishCommand(realm);
  registerWaitForReadyCommand(realm);
  registerWatchCommand(realm);
}
