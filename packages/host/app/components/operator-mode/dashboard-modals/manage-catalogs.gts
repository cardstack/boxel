import { fn } from '@ember/helper';
import { on } from '@ember/modifier';
import type Owner from '@ember/owner';
import { service } from '@ember/service';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import Settings from '@cardstack/boxel-icons/settings';

import { Alert } from '@cardstack/pretui/components/alert';
import { Avatar } from '@cardstack/pretui/components/avatar';
import { Button } from '@cardstack/pretui/components/button';
import { Checkbox } from '@cardstack/pretui/components/checkbox';
import { Dialog } from '@cardstack/pretui/components/dialog';
import { EmptyState } from '@cardstack/pretui/components/empty-state';
import { IconButton } from '@cardstack/pretui/components/icon-button';
import { LoadingState } from '@cardstack/pretui/components/loading-state';
import { Scroller } from '@cardstack/pretui/components/scroller';
import { restartableTask, task } from 'ember-concurrency';
import perform from 'ember-concurrency/helpers/perform';

import { baseRealm, type PublicRealmSummary } from '@cardstack/runtime-common';

import {
  realmIdentifierSegments,
  urlDisplayText,
} from '@cardstack/host/lib/realm-utils';
import type MatrixService from '@cardstack/host/services/matrix-service';
import type RealmServerService from '@cardstack/host/services/realm-server';
import { titleize } from '@cardstack/host/utils/titleize';

interface ManageCatalogsModalSignature {
  Args: {
    onClose: () => void;
  };
}

// Lists the public realms the user could add to their Catalogs section — every
// public realm on their realm server except the ones already listed some other
// way — with the ones they added checked.
class ManageCatalogsModal extends Component<ManageCatalogsModalSignature> {
  @service declare private matrixService: MatrixService;
  @service declare private realmServer: RealmServerService;

  // Null until the list has loaded; Save stays disabled until then.
  @tracked private choices: PublicRealmSummary[] | null = null;
  @tracked private loadError: string | null = null;
  @tracked private selected: string[];
  @tracked private saveError: string | null = null;

  constructor(owner: Owner, args: ManageCatalogsModalSignature['Args']) {
    super(owner, args);
    this.selected = this.realmServer.userCatalogPicks;
    this.loadChoices.perform();
  }

  // Realms the dashboard already shows some other way, which the picker
  // doesn't offer.
  private get listedElsewhere() {
    return new Set<string>([
      baseRealm.url,
      ...this.realmServer.catalogRealmIdentifiers,
      ...this.realmServer.userRealmIdentifiers,
    ]);
  }

  private loadChoices = restartableTask(async () => {
    this.loadError = null;
    try {
      let listedElsewhere = this.listedElsewhere;
      let realms = await this.realmServer.fetchPublicRealms();
      this.choices = realms
        .filter(({ url }) => !listedElsewhere.has(url))
        .sort((a, b) => displayName(a).localeCompare(displayName(b)));
    } catch (e: any) {
      this.loadError = e.message;
    }
  });

  private save = task(async () => {
    this.saveError = null;
    try {
      // The checked realms on offer, plus earlier picks the picker didn't
      // offer because another list shows them, so they come back if that
      // list stops showing them. A pick that is neither is no longer public,
      // and is dropped.
      let selected = new Set(this.selected);
      let listedElsewhere = this.listedElsewhere;
      let kept = this.realmServer.userCatalogPicks.filter((url) =>
        listedElsewhere.has(url),
      );
      let chosen = (this.choices ?? [])
        .map(({ url }) => url)
        .filter((url) => selected.has(url));
      await this.matrixService.setUserCatalogRealms([
        ...new Set([...kept, ...chosen]),
      ]);
      this.args.onClose();
    } catch (e: any) {
      this.saveError = e.message;
    }
  });

  private iconSrc = (realm: PublicRealmSummary) => realm.iconURL ?? undefined;

  private isPicked = (realm: PublicRealmSummary) =>
    this.selected.includes(realm.url);

  private setPicked = (realm: PublicRealmSummary, picked: boolean) => {
    let others = this.selected.filter((url) => url !== realm.url);
    this.selected = picked ? [...others, realm.url] : others;
  };

  private get rows(): PublicRealmSummary[] {
    return this.choices ?? [];
  }

  private get isSaveDisabled() {
    return this.choices === null;
  }

  <template>
    <Dialog
      @open={{true}}
      @onClose={{@onClose}}
      @label='Choose Catalogs'
      @size='m'
      class='manage-catalogs-dialog'
      data-test-manage-catalogs-modal
    >
      <:title>Choose Catalogs</:title>
      <:default>
        <p class='intro'>
          Choose public realms to show in your Catalogs section.
        </p>
        {{#if this.loadChoices.isRunning}}
          <LoadingState
            @label='Loading public realms'
            class='loading'
            data-test-public-realms-loading
          />
        {{else if this.loadError}}
          <Alert
            @tone='danger'
            @title="Couldn't load the public realms"
            data-test-manage-catalogs-error
          >
            {{this.loadError}}
          </Alert>
        {{else}}
          <Scroller
            @orientation='vertical'
            class='realm-list-scroller'
            data-test-public-realm-list
          >
            {{#if this.rows.length}}
              {{! The role keeps the list semantics Safari drops from a list with no
                  markers. }}
              <ul class='realm-list' role='list' aria-label='Public realms'>
                {{#each this.rows key='url' as |realm|}}
                  <li class='realm-choice' data-test-public-realm={{realm.url}}>
                    <Checkbox
                      @checked={{this.isPicked realm}}
                      @onCheckedChange={{fn this.setPicked realm}}
                    >
                      <Avatar
                        @name={{displayName realm}}
                        @src={{this.iconSrc realm}}
                        @size={{32}}
                        @shape='rounded'
                        aria-hidden='true'
                      />
                      <span class='realm-text'>
                        <span class='realm-name'>{{displayName realm}}</span>
                        <span class='realm-url'>{{urlDisplayText
                            realm.url
                          }}</span>
                      </span>
                    </Checkbox>
                  </li>
                {{/each}}
              </ul>
            {{else}}
              <EmptyState
                @title='Nothing more to add'
                @message='Every public realm is already in your Catalogs or Your Workspaces.'
                @size='s'
              />
            {{/if}}
          </Scroller>
        {{/if}}
        {{#if this.saveError}}
          <Alert
            @tone='danger'
            @title="Couldn't save your catalogs"
            class='save-error'
            data-test-manage-catalogs-error
          >
            {{this.saveError}}
          </Alert>
        {{/if}}
      </:default>
      <:footer>
        <Button
          @tone='neutral'
          @appearance='outlined'
          {{on 'click' @onClose}}
          data-test-cancel-manage-catalogs
        >
          Cancel
        </Button>
        <Button
          @tone='primary'
          @appearance='accent'
          @busy={{this.save.isRunning}}
          @disabled={{this.isSaveDisabled}}
          {{on 'click' (perform this.save)}}
          data-test-save-manage-catalogs
        >
          Save
        </Button>
      </:footer>
    </Dialog>
    <style scoped>
      .intro {
        margin: 0 0 var(--boxel-sp-sm);
      }
      /* The dialog inherits the dashboard's scrollbar color;
         restate it from the dialog's own tokens, light or dark. */
      .realm-list-scroller {
        /* Realm icons are rounded squares on the workspace tiles; match them. */
        --pretui-avatar-radius: var(--boxel-border-radius-sm);
        /* Room for the checkbox's border and focus ring, which the viewport
           would clip; the viewport pads it back so rows line up with the intro. */
        --_realm-list-bleed: var(--boxel-sp-3xs);
        margin-inline: calc(-1 * var(--_realm-list-bleed));
        scrollbar-color: color-mix(
            in oklch,
            var(--muted-foreground) 50%,
            transparent
          )
          transparent;
      }
      /* Scroller has no height or padding argument, and its viewport is the
         element that scrolls and clips: cap its height so a short viewport
         keeps the footer on screen, and pad it so the checkbox's focus ring
         and border aren't cut off at its edge. */
      .realm-list-scroller :deep(.pretui-scroller-viewport) {
        max-height: min(50dvh, 26rem);
        padding-inline: var(--_realm-list-bleed);
      }
      .realm-list {
        display: grid;
        gap: var(--boxel-sp-xs);
        margin: 0;
        padding: 0;
        list-style: none;
      }
      .realm-choice {
        --pretui-checkbox-gap: var(--boxel-sp-sm);
        padding-block: var(--boxel-sp-4xs);
      }
      .realm-text {
        display: grid;
        min-width: 0;
        overflow-wrap: anywhere;
      }
      .realm-name {
        color: var(--foreground);
        font-weight: 500;
      }
      .realm-url {
        color: var(--muted-foreground);
      }
      .save-error {
        margin-block-start: var(--boxel-sp-sm);
      }
      .loading {
        display: flex;
        justify-content: center;
        padding: var(--boxel-sp-lg) 0;
      }
    </style>
  </template>
}

// A realm whose realm.json isn't indexed yet has no name; title it from its
// URL's last path segment (`choreo-gallery` → "Choreo Gallery") rather than
// the URL the row already shows.
function displayName(realm: PublicRealmSummary): string {
  if (realm.name) {
    return realm.name;
  }
  let segment = realmIdentifierSegments(realm.url).pop();
  return (segment && titleize(segment.replace(/_/g, '-'))) || realm.url;
}

// The gear beside the Catalogs heading that opens the catalog picker.
export default class ManageCatalogs extends Component {
  @tracked private isModalOpen = false;

  private setIsModalOpen = (value: boolean) => {
    this.isModalOpen = value;
  };

  <template>
    <span class='manage-catalogs'>
      <IconButton
        @label='Choose Catalogs'
        @tooltip='Choose Catalogs'
        @icon={{Settings}}
        @iconWidth='16'
        @iconHeight='16'
        @tone='neutral'
        @appearance='plain'
        @size='s'
        {{on 'click' (fn this.setIsModalOpen true)}}
        data-test-manage-catalogs
      />
    </span>
    {{#if this.isModalOpen}}
      <ManageCatalogsModal @onClose={{fn this.setIsModalOpen false}} />
    {{/if}}
    <style scoped>
      .manage-catalogs {
        display: inline-flex;
      }
      .manage-catalogs :deep(.pretui-iconbtn) {
        color: var(--boxel-light);
        background: transparent;
      }
      .manage-catalogs :deep(.pretui-iconbtn:hover),
      .manage-catalogs :deep(.pretui-iconbtn:focus-visible) {
        color: var(--boxel-highlight);
      }
    </style>
  </template>
}
