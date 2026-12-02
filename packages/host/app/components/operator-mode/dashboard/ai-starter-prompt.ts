import { ri } from '@cardstack/runtime-common';

import type OperatorModeStateService from '@cardstack/host/services/operator-mode-state-service';
import type RealmService from '@cardstack/host/services/realm';
import type RealmServerService from '@cardstack/host/services/realm-server';

const READING_LIST_CARD =
  'a card to track my reading list, with a title, author, status and rating for each book.';

// What the prompt box starts with when the dashboard opens a new session:
// something the assistant builds well in one go. On the dashboard the
// assistant has no current workspace, so the prompt names the one the user
// was last in, when they can build there. The assistant matches that name
// against the workspaces it is told about, so when another of them has the
// same name the prompt adds the workspace's address.
export function aiStarterPrompt(
  realm: RealmService,
  realmServer: RealmServerService,
  operatorModeStateService: OperatorModeStateService,
): string {
  let openRealmURL = operatorModeStateService.openRealmURL;
  let workspace = openRealmURL ? ri(openRealmURL) : undefined;
  if (
    !workspace ||
    !realm.canWrite(workspace) ||
    !realm.isInfoLoaded(workspace)
  ) {
    return `Build me ${READING_LIST_CARD}`;
  }
  let name = realm.info(workspace).name;
  let nameIsShared = [
    ...realmServer.userRealmIdentifiers,
    ...realmServer.catalogRealmIdentifiers,
  ].some(
    (url) =>
      url !== workspace &&
      realm.isInfoLoaded(url) &&
      realm.info(url).name === name,
  );
  let label = nameIsShared ? `${name} (${workspace})` : name;
  return `In ${label}, build me ${READING_LIST_CARD}`;
}
