import { concat, fn } from '@ember/helper';
import { on } from '@ember/modifier';
import { action } from '@ember/object';
import type Owner from '@ember/owner';
import { schedule } from '@ember/runloop';
import { service } from '@ember/service';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import { Alert } from '@cardstack/pretui/components/alert';
import { Button } from '@cardstack/pretui/components/button';
import { Chip } from '@cardstack/pretui/components/chip';
import { RadioGroup } from '@cardstack/pretui/components/radio-group';
import { Tooltip } from '@cardstack/pretui/components/tooltip';
import { Link } from '@cardstack/pretui/components/typography';
import { not } from '@cardstack/pretui/helpers';
import { restartableTask, task, timeout } from 'ember-concurrency';

import {
  ensureTrailingSlash,
  legacyWorkspaceName,
} from '@cardstack/runtime-common';
import { getPublishedRealmDomainOverrides } from '@cardstack/runtime-common/constants';
import { getMatrixUsername } from '@cardstack/runtime-common/matrix-client';
import type {
  HostURL,
  HostURLHomePage,
  LegacySite,
} from '@cardstack/runtime-common/realm-operations';

import ModalContainer from '@cardstack/host/components/modal-container';
import DanglingRoutingWarning from '@cardstack/host/components/operator-mode/dangling-routing-warning';
import HostURLHomePageProblem from '@cardstack/host/components/operator-mode/host-url-home-page-problem';
import HostURLLegacySites from '@cardstack/host/components/operator-mode/host-url-legacy-sites';
import HostURLMountTargets, {
  type MountTarget,
} from '@cardstack/host/components/operator-mode/host-url-mount-targets';
import HostURLWizard from '@cardstack/host/components/operator-mode/host-url-wizard';
import config from '@cardstack/host/config/environment';
import focusOnInsert from '@cardstack/host/modifiers/focus-on-insert';

import type HostURLService from '@cardstack/host/services/host-url-service';
import type LoaderService from '@cardstack/host/services/loader-service';
import type MatrixService from '@cardstack/host/services/matrix-service';
import type RealmService from '@cardstack/host/services/realm';
import type RealmServerService from '@cardstack/host/services/realm-server';
import type { ClaimedDomain } from '@cardstack/host/services/realm-server';
import type StoreService from '@cardstack/host/services/store';
import {
  findDanglingRoutingRules,
  type DanglingRoutingRule,
} from '@cardstack/host/utils/dangling-routing-rules';
import { displayURL, hostAndPath } from '@cardstack/host/utils/host-urls';

import type * as CardAPI from '@cardstack/base/card-api';

// After a visitor access save, how often and how long the dialog checks the
// home page again while the realm takes in the new policy: about 10 seconds.
const HOME_PAGE_RECHECK_INTERVAL_MS = 500;
const HOME_PAGE_RECHECK_ATTEMPTS = 20;

// Host Mode v2's publish dialog, for the addresses a realm is mounted at (its
// host URLs, ADR 033). Its content is a wizard (`HostURLWizard`), whether or
// not the realm is on the web yet. The wizard's last step holds what this
// component renders: it mounts the realm at addresses, lists its host URLs,
// marks one canonical and unmounts them. A host URL serves the realm live, so
// there is nothing to publish and no progress to show. Sites published with v1
// are copies: the dialog lists them with one action, Remove or Unpublish, and
// offers to take over their address. Unpublishing a copy, or taking over its
// address, keeps its files as a private workspace.

interface ContentArgs {
  realmURL: string;
  // Shown in the dialog, so the user can see which realm it changes.
  realmName: string;
  // The realm's sites published with v1.
  v1SiteURLs: string[];
  removeV1Site: (url: string) => Promise<void>;
}

interface Signature {
  Element: HTMLElement;
  Args: ContentArgs & {
    isOpen: boolean;
    onClose: () => void;
  };
}

// What a change that went through did, shown above the addresses.
interface Notice {
  tone: 'success' | 'warning';
  title: string;
  message: string;
}

const CANONICAL_EXPLANATION =
  'The main address of this workspace. Search engines, link previews and the sitemap use it, whichever address a visitor opens.';
const MAKE_CANONICAL_EXPLANATION =
  'Make this the main address of this workspace. Search engines, link previews and the sitemap will use it.';

// The dialog's content. The modal renders it only while the dialog is open,
// so each opening loads the host URLs and the home page check again. The
// host URLs are kept in the host URL service, which the Open Site button
// also reads, and each change goes through it.
class HostURLs extends Component<{ Args: ContentArgs }> {
  @service declare private hostUrlService: HostURLService;
  @service declare private loaderService: LoaderService;
  @service declare private matrixService: MatrixService;
  @service declare private realm: RealmService;
  @service declare private realmServer: RealmServerService;
  @service declare private store: StoreService;

  // The realm's host routing rules whose target card no longer exists.
  @tracked private danglingRules: DanglingRoutingRule[] = [];
  @tracked private homePage: HostURLHomePage | undefined;
  @tracked private claimedDomain: ClaimedDomain | null = null;
  @tracked private loadError: string | undefined;
  // The reason the last change was refused, keyed by the URL it was for.
  @tracked private errors = new Map<string, string>();
  // The URL a change is being made to. Its row shows the change as busy, and
  // the other rows' actions wait.
  @tracked private pendingURL: string | undefined;
  // The host URL whose unmount waits for the user to confirm it.
  @tracked private unmounting: HostURL | undefined;
  // The new canonical host URL the user picked, when the canonical one is
  // unmounted and more than one other remains.
  @tracked private newCanonicalId: string | undefined;
  // What the last change did, until the next one starts.
  @tracked private notice: Notice | undefined;

  constructor(owner: Owner, args: ContentArgs) {
    super(owner, args);
    this.loadTask.perform();
  }

  private loadTask = restartableTask(async () => {
    this.loadError = undefined;
    try {
      let [, homePage, claimedDomain, danglingRules] = await Promise.all([
        this.hostUrlService.refresh(this.args.realmURL),
        this.realmServer.checkHomePage(this.args.realmURL),
        this.realmServer.fetchBoxelClaimedDomain(this.args.realmURL),
        this.findDanglingRules(),
      ]);
      this.homePage = homePage;
      this.claimedDomain = claimedDomain;
      this.danglingRules = danglingRules;
    } catch (error) {
      this.loadError = messageOf(error);
    }
  });

  // Read with the host URLs, so the warning is in the section's first render.
  // A failure here shows no warning, and doesn't stop the dialog.
  private async findDanglingRules(): Promise<DanglingRoutingRule[]> {
    try {
      let api = await this.loaderService.loader.import<typeof CardAPI>(
        '@cardstack/base/card-api',
      );
      return await findDanglingRoutingRules(
        this.store,
        api,
        this.args.realmURL,
      );
    } catch (error) {
      console.error('Failed to check for dangling routing rules', error);
      return [];
    }
  }

  private get isLoading() {
    return this.loadTask.isRunning && !this.homePage;
  }

  private get canMount() {
    return this.homePage?.anonymousCanView ?? false;
  }

  private get hostURLs(): HostURL[] {
    return this.hostUrlService.hostURLsFor(this.args.realmURL);
  }

  private get isMountedAnywhere() {
    return this.hostURLs.length > 0;
  }

  // The Boxel Space URL the realm can be mounted at, in its owner's Space.
  private get boxelSpaceURL(): string | undefined {
    return this.hostUrlService.stateFor(this.args.realmURL)?.boxelSpaceURL;
  }

  private get siteDomain() {
    return config.publishedRealmBoxelSiteDomain;
  }

  private get customDomainURL(): string | undefined {
    let domain = getPublishedRealmDomainOverrides(
      config.publishedRealmDomainOverrides,
    )[ensureTrailingSlash(this.args.realmURL)];
    return domain ? `https://${domain}/` : undefined;
  }

  private get legacySites(): LegacySite[] {
    return this.hostUrlService.stateFor(this.args.realmURL)?.legacySites ?? [];
  }

  private legacySiteAt(url: string): LegacySite | undefined {
    let address = hostAndPath(url);
    return this.legacySites.find((site) => hostAndPath(site.url) === address);
  }

  // The v1 sites to list with a Remove button: all but those whose address
  // the mount form offers to take over.
  private get removableV1Sites(): string[] {
    let offered = this.mountTargets
      .filter(({ legacySite }) => legacySite?.canTakeOver)
      .map(({ url }) => hostAndPath(url));
    return this.args.v1SiteURLs.filter(
      (url) => !offered.includes(hostAndPath(url)),
    );
  }

  // Whether the realm already serves the v1 site's address, so visitors never
  // get the copy. A takeover that stopped partway leaves it so, and taking the
  // address over again finishes it.
  private isReplaced = (url: string) =>
    this.isMounted(url) && Boolean(this.legacySiteAt(url)?.canTakeOver);

  private removeV1Site = async (url: string) => {
    this.notice = undefined;
    if (this.isReplaced(url)) {
      let keptBy = await this.hostUrlService.takeOverLegacyAddress(
        this.args.realmURL,
        url,
      );
      this.notice = {
        tone: 'success',
        title: `The legacy workspace at ${displayURL(url)} was unpublished`,
        message: this.keptCopyMessage(keptBy),
      };
    } else {
      await this.args.removeV1Site(url);
      this.notice = {
        tone: 'success',
        title: `The legacy workspace at ${displayURL(url)} was removed`,
        message: 'Its address no longer serves anything.',
      };
    }
  };

  // The files go to whoever started the takeover, who can be another
  // administrator when one that failed is finished here.
  private keptCopyMessage(keptBy: string | undefined) {
    let name = legacyWorkspaceName(this.args.realmName);
    if (!keptBy) {
      return 'The old published site no longer uses this address.';
    }
    return keptBy === this.matrixService.userId
      ? `Your old published site was kept as a private workspace, “${name}”.`
      : `The old published site was kept as “${name}”, a private workspace only ${getMatrixUsername(keptBy)} can open.`;
  }

  // The addresses the realm can be mounted at, and isn't yet.
  private get mountTargets(): MountTarget[] {
    let targets: MountTarget[] = [];
    if (this.boxelSpaceURL) {
      targets.push({
        kind: 'boxel-space',
        label: 'Boxel Space',
        url: this.boxelSpaceURL,
      });
    }
    if (this.claimedDomain) {
      targets.push({
        kind: 'site-name',
        label: 'Site name',
        url: `https://${this.claimedDomain.hostname}/`,
      });
    }
    if (this.customDomainURL) {
      targets.push({
        kind: 'custom-domain',
        label: 'Custom domain',
        url: this.customDomainURL,
      });
    }
    return targets
      .filter(({ url }) => !this.isMounted(url))
      .map((target) => ({
        ...target,
        legacySite: this.legacySiteAt(target.url),
      }));
  }

  private get hasMountTargets() {
    return this.mountTargets.length > 0 || this.showsSiteNameClaim;
  }

  private get showsSiteNameClaim() {
    return !this.claimedDomain;
  }

  private isMounted(url: string) {
    let address = hostAndPath(url);
    return this.hostURLs.some(
      (hostURL) => hostAndPath(hostURL.url) === address,
    );
  }

  private errorFor = (url: string) => this.errors.get(url);

  private setError(url: string, error: unknown) {
    let errors = new Map(this.errors);
    if (error === undefined) {
      errors.delete(url);
    } else {
      errors.set(url, messageOf(error));
    }
    this.errors = errors;
  }

  private isPending = (url: string) => this.pendingURL === url;

  // Whether a change to another URL is running, so this row's actions wait.
  private waitsForOther = (url: string) =>
    this.pendingURL !== undefined && this.pendingURL !== url;

  // Runs a change to `url`, and marks that URL busy while it runs.
  private async changing(url: string, change: () => Promise<void>) {
    this.notice = undefined;
    this.pendingURL = url;
    try {
      await change();
    } finally {
      this.pendingURL = undefined;
    }
  }

  private refreshHostURLs = async () => {
    await this.hostUrlService.refresh(this.args.realmURL);
  };

  private mountTask = task(async (url: string) => {
    this.setError(url, undefined);
    await this.changing(url, async () => {
      try {
        await this.hostUrlService.mount(this.args.realmURL, url);
        this.notice = {
          tone: 'success',
          title: `${this.args.realmName} is live`,
          message: `Visitors can open it at ${displayURL(url)}.`,
        };
      } catch (error) {
        this.setError(url, error);
      }
    });
  });

  // Serves the realm at the address of a site it published with v1, and
  // unpublishes that copy, whose files are kept as a private workspace. The
  // address keeps working meanwhile.
  private takeOverTask = task(async ({ url, legacySite }: MountTarget) => {
    if (!legacySite) {
      return;
    }
    this.setError(url, undefined);
    await this.changing(url, async () => {
      try {
        let keptBy = await this.hostUrlService.takeOverLegacyAddress(
          this.args.realmURL,
          legacySite.url,
        );
        this.notice = {
          tone: 'success',
          title: `${this.args.realmName} is live`,
          message: `Visitors can open it at ${displayURL(url)}. ${this.keptCopyMessage(keptBy)}`,
        };
      } catch (error) {
        this.setError(url, error);
      }
    });
  });

  // Claims the site name, then mounts the realm there.
  private claimSiteNameTask = task(async (url: string) => {
    this.setError(url, undefined);
    let claimed = false;
    await this.changing(url, async () => {
      try {
        // `host` keeps the port, which a site domain can have (as in
        // development), and the claim must name the site domain in full.
        await this.realmServer.claimBoxelDomain(
          this.args.realmURL,
          new URL(url).host,
        );
        this.claimedDomain = await this.realmServer.fetchBoxelClaimedDomain(
          this.args.realmURL,
        );
        claimed = true;
      } catch (error) {
        this.setError(url, error);
      }
    });
    if (claimed) {
      await this.mountTask.perform(url);
    }
  });

  private setCanonicalTask = task(async (hostURL: HostURL) => {
    this.setError(hostURL.url, undefined);
    await this.changing(hostURL.url, async () => {
      try {
        await this.hostUrlService.setCanonical(this.args.realmURL, hostURL.id);
        this.notice = {
          tone: 'success',
          title: `${displayURL(hostURL.url)} is now the canonical host URL`,
          message:
            'Search engines, link previews and the sitemap use it from now on.',
        };
      } catch (error) {
        this.setError(hostURL.url, error);
      }
    });
  });

  // ── Unmount, after the user confirms it ──

  private isConfirmingUnmount = (hostURL: HostURL) =>
    this.unmounting?.id === hostURL.id;

  private isSiteName = (hostURL: HostURL) => hostURL.kind === 'site-name';

  private get otherHostURLs(): HostURL[] {
    let unmounting = this.unmounting;
    return unmounting
      ? this.hostURLs.filter(({ id }) => id !== unmounting.id)
      : [];
  }

  // The canonical host URL goes last (ADR 033 §1.4): another one is made
  // canonical first. With one other, it is that one; with more, the user
  // picks.
  private get choosesNewCanonical(): boolean {
    return (
      Boolean(this.unmounting?.isCanonical) && this.otherHostURLs.length > 1
    );
  }

  // The host URL that becomes canonical when the canonical one is unmounted.
  // Undefined while the user has yet to pick it, and when the URL being
  // unmounted isn't canonical or is the only one.
  private get newCanonical(): HostURL | undefined {
    if (!this.unmounting?.isCanonical) {
      return undefined;
    }
    let others = this.otherHostURLs;
    if (others.length === 1) {
      return others[0];
    }
    return others.find(({ id }) => id === this.newCanonicalId);
  }

  private get newCanonicalOptions() {
    return this.otherHostURLs.map(({ id, url }) => ({
      value: id,
      label: displayURL(url),
    }));
  }

  private get isConfirmUnmountDisabled() {
    return this.choosesNewCanonical && !this.newCanonical;
  }

  @action
  private askToUnmount(hostURL: HostURL) {
    this.unmounting = hostURL;
    this.newCanonicalId = undefined;
  }

  @action
  private chooseNewCanonical(id: string) {
    this.newCanonicalId = id;
  }

  // The confirmation closes with the button that had focus, so focus goes back
  // to the button that opened it.
  @action
  private cancelUnmount(event: Event) {
    let row = (event.currentTarget as HTMLElement).closest('li');
    this.closeUnmount();
    schedule('afterRender', () => {
      row?.querySelector<HTMLElement>('[data-unmount]')?.focus();
    });
  }

  private closeUnmount() {
    this.unmounting = undefined;
    this.newCanonicalId = undefined;
  }

  @action
  private confirmUnmount() {
    let hostURL = this.unmounting;
    if (hostURL && !this.isConfirmUnmountDisabled) {
      this.unmountTask.perform(hostURL, this.newCanonical);
    }
  }

  // Makes `newCanonical` canonical when it is given, then unmounts `hostURL`.
  // A notice says when the canonical host URL moved, including when the
  // unmount is then refused.
  private unmountTask = task(
    async (hostURL: HostURL, newCanonical: HostURL | undefined) => {
      this.setError(hostURL.url, undefined);
      let movedCanonical = false;
      let unmounted = false;
      await this.changing(hostURL.url, async () => {
        try {
          if (newCanonical) {
            await this.hostUrlService.setCanonical(
              this.args.realmURL,
              newCanonical.id,
              { refresh: false },
            );
            movedCanonical = true;
          }
          await this.hostUrlService.unmount(this.args.realmURL, hostURL.id, {
            refresh: false,
          });
          unmounted = true;
          this.closeUnmount();
          await this.afterUnmount(hostURL);
        } catch (error) {
          this.closeUnmount();
          this.setError(hostURL.url, error);
          if (movedCanonical) {
            await this.refreshAfterRefusal();
          }
        }
      });
      if (newCanonical && movedCanonical) {
        this.notice = {
          tone: unmounted ? 'success' : 'warning',
          title: `${displayURL(newCanonical.url)} is now the canonical host URL`,
          message: unmounted
            ? `It took over from ${displayURL(hostURL.url)}, which was unmounted.`
            : `It took over from ${displayURL(hostURL.url)}, which was not unmounted.`,
        };
      } else if (unmounted) {
        let canonical = this.hostURLs.find(
          ({ id, isCanonical }) => isCanonical && id !== hostURL.id,
        );
        this.notice = {
          tone: 'success',
          title: `${displayURL(hostURL.url)} was unmounted`,
          message: canonical
            ? `Visitors can still open ${this.args.realmName} at ${displayURL(canonical.url)}.`
            : `${this.args.realmName} is no longer on the web.`,
        };
      }
    },
  );

  // After a refused unmount moved the canonical host URL, rereads the host
  // URLs so the canonical mark is right. The row already shows why the
  // unmount failed, so a failed reread adds nothing more to show.
  private async refreshAfterRefusal() {
    try {
      await this.refreshHostURLs();
    } catch {
      // The row's error is the message the user needs.
    }
  }

  // Rereads what an unmount changes: the host URLs, and the site name claim,
  // which unmounting a site name frees.
  private async afterUnmount(hostURL: HostURL) {
    await this.refreshHostURLs();
    if (hostURL.kind === 'site-name') {
      this.claimedDomain = await this.realmServer.fetchBoxelClaimedDomain(
        this.args.realmURL,
      );
    }
  }

  // Runs the home page check again after the wizard made it public. A saved
  // policy takes effect only once the realm has indexed it, so the first check
  // can still answer for the old rules, and the check runs again for a short
  // while until visitors can view the page.
  private recheckHomePage = async () => {
    for (let attempt = 0; ; attempt++) {
      this.homePage = await this.realmServer.checkHomePage(this.args.realmURL);
      if (
        this.homePage.anonymousCanView ||
        attempt >= HOME_PAGE_RECHECK_ATTEMPTS
      ) {
        return;
      }
      await timeout(HOME_PAGE_RECHECK_INTERVAL_MS);
    }
  };

  @action
  private load() {
    this.loadTask.perform();
  }

  @action
  private mount(url: string) {
    this.mountTask.perform(url);
  }

  @action
  private setCanonical(hostURL: HostURL) {
    this.setCanonicalTask.perform(hostURL);
  }

  @action
  private claimSiteName(url: string) {
    this.claimSiteNameTask.perform(url);
  }

  @action
  private async takeOver(target: MountTarget) {
    await this.takeOverTask.perform(target);
  }

  // The workspace's main address, or one it can have.
  private get address() {
    let site =
      this.hostURLs.find(({ isCanonical }) => isCanonical) ??
      this.mountTargets[0];
    return site ? displayURL(site.url) : undefined;
  }

  <template>
    {{#if this.isLoading}}
      <p class='muted' data-test-host-urls-loading>Loading…</p>
    {{else if this.loadError}}
      <Alert
        @tone='danger'
        @title='The host URLs could not be loaded'
        data-test-host-urls-load-error
      >
        <:default>{{this.loadError}}</:default>
        <:action>
          <Button
            class='retry'
            @tone='neutral'
            @appearance='outlined'
            @size='sm'
            {{on 'click' this.load}}
            data-test-host-urls-retry
          >Retry</Button>
        </:action>
      </Alert>
    {{else}}
      <HostURLWizard
        @realmURL={{@realmURL}}
        @realmName={{@realmName}}
        @homePage={{this.homePage}}
        @isMounted={{this.isMountedAnywhere}}
        @address={{this.address}}
        @recheckHomePage={{this.recheckHomePage}}
      >
        <:address>
          {{! The button that made the change goes away with it, so focus moves
              to what the change did. }}
          {{#if this.notice}}
            <Alert
              @tone={{this.notice.tone}}
              @title={{this.notice.title}}
              tabindex='-1'
              {{focusOnInsert}}
              data-test-host-url-notice
            >{{this.notice.message}}</Alert>
          {{/if}}
          <DanglingRoutingWarning @rules={{this.danglingRules}} />
          {{#if this.homePage}}
            {{#unless this.canMount}}
              <HostURLHomePageProblem @homePage={{this.homePage}}>
                Go back a step to make it public.
              </HostURLHomePageProblem>
            {{/unless}}
          {{/if}}
          {{#if this.isMountedAnywhere}}
            <section
              class='section'
              aria-labelledby='host-urls-mounted'
              data-test-mounted-at
            >
              <h4 id='host-urls-mounted' class='section-title'>Mounted at</h4>
              <p class='muted' data-test-canonical-note>
                The canonical host URL is the workspace’s main address. Search
                engines, link previews and the sitemap use it, whichever address
                a visitor opens.
              </p>
              <ul class='rows'>
                {{#each this.hostURLs as |hostURL|}}
                  <li class='row' data-test-host-url={{hostURL.url}}>
                    <div class='row-main'>
                      <Link
                        class='url'
                        @href={{hostURL.url}}
                        @external={{true}}
                        @variant='quiet'
                      >{{displayURL hostURL.url}}</Link>
                      {{#if hostURL.isCanonical}}
                        <Tooltip
                          class='explain'
                          @content={{CANONICAL_EXPLANATION}}
                        >
                          <Chip
                            @label='Canonical'
                            @tone='success'
                            @dot={{false}}
                            data-test-host-url-canonical
                          />
                        </Tooltip>
                      {{/if}}
                    </div>
                    <div class='row-actions'>
                      {{#unless hostURL.isCanonical}}
                        <Tooltip
                          class='explain'
                          @content={{MAKE_CANONICAL_EXPLANATION}}
                        >
                          <Button
                            @tone='neutral'
                            @appearance='plain'
                            @size='sm'
                            @busy={{this.isPending hostURL.url}}
                            @disabled={{this.waitsForOther hostURL.url}}
                            {{on 'click' (fn this.setCanonical hostURL)}}
                            data-test-make-canonical={{hostURL.url}}
                          >Make canonical</Button>
                        </Tooltip>
                      {{/unless}}
                      <Button
                        @tone='neutral'
                        @appearance='outlined'
                        @size='sm'
                        @busy={{this.isPending hostURL.url}}
                        @disabled={{this.waitsForOther hostURL.url}}
                        data-unmount
                        {{on 'click' (fn this.askToUnmount hostURL)}}
                        data-test-unmount-host-url={{hostURL.url}}
                      >Unmount</Button>
                    </div>
                    {{#let (this.errorFor hostURL.url) as |error|}}
                      {{#if error}}
                        <p
                          class='row-error'
                          role='alert'
                          data-test-host-url-error={{hostURL.url}}
                        >{{error}}</p>
                      {{/if}}
                    {{/let}}
                    {{#if (this.isConfirmingUnmount hostURL)}}
                      <Alert
                        class='confirm'
                        @tone='warning'
                        @title='Unmount this host URL?'
                        role='group'
                        aria-label={{concat
                          'Unmount '
                          (displayURL hostURL.url)
                        }}
                        tabindex='-1'
                        {{focusOnInsert}}
                        data-test-confirm-unmount={{hostURL.url}}
                      >
                        <:default>
                          <p class='confirm-text'>
                            {{displayURL hostURL.url}}
                            stops serving this workspace at once, and visitors
                            who open it get a not-found page.
                            {{#if (this.isSiteName hostURL)}}
                              Its site name is freed, and anyone can claim it.
                            {{/if}}
                          </p>
                          {{#if this.choosesNewCanonical}}
                            <p
                              id='host-urls-new-canonical'
                              class='confirm-text'
                            >
                              It is canonical. Choose which host URL takes over.
                            </p>
                            <RadioGroup
                              @options={{this.newCanonicalOptions}}
                              @value={{this.newCanonicalId}}
                              @onValueChange={{this.chooseNewCanonical}}
                              aria-labelledby='host-urls-new-canonical'
                              data-test-new-canonical
                            />
                          {{else if this.newCanonical}}
                            <p
                              class='confirm-text'
                              data-test-new-canonical-note
                            >
                              It is canonical, so
                              {{displayURL this.newCanonical.url}}
                              becomes the canonical host URL.
                            </p>
                          {{/if}}
                        </:default>
                        <:action>
                          <Button
                            @tone='neutral'
                            @appearance='plain'
                            @size='sm'
                            {{on 'click' this.cancelUnmount}}
                            data-test-cancel-unmount
                          >Cancel</Button>
                          <Button
                            @tone='danger'
                            @appearance='accent'
                            @size='sm'
                            @disabled={{this.isConfirmUnmountDisabled}}
                            @busy={{this.isPending hostURL.url}}
                            {{on 'click' this.confirmUnmount}}
                            data-test-confirm-unmount-button
                          >Unmount</Button>
                        </:action>
                      </Alert>
                    {{/if}}
                  </li>
                {{/each}}
              </ul>
            </section>
          {{/if}}
          {{#if this.hasMountTargets}}
            <section
              class='section'
              aria-labelledby={{if this.isMountedAnywhere 'host-urls-add'}}
            >
              {{#if this.isMountedAnywhere}}
                <h4 id='host-urls-add' class='section-title'>Add another address</h4>
              {{/if}}
              <HostURLMountTargets
                @realmName={{@realmName}}
                @targets={{this.mountTargets}}
                @offersSiteName={{this.showsSiteNameClaim}}
                @siteDomain={{this.siteDomain}}
                @isDisabled={{not this.canMount}}
                @pendingURL={{this.pendingURL}}
                @errorFor={{this.errorFor}}
                @onMount={{this.mount}}
                @onClaim={{this.claimSiteName}}
                @onTakeOver={{this.takeOver}}
              />
            </section>
          {{/if}}
          {{#if this.removableV1Sites.length}}
            <HostURLLegacySites
              @urls={{this.removableV1Sites}}
              @isReplaced={{this.isReplaced}}
              @keptName={{legacyWorkspaceName @realmName}}
              @remove={{this.removeV1Site}}
            />
          {{/if}}
        </:address>
      </HostURLWizard>
    {{/if}}

    <style scoped>
      .muted {
        color: var(--muted-foreground);
        font-size: var(--boxel-font-size-sm);
        line-height: var(--boxel-line-height-sm);
      }
      /* Stands out from the alert's tint. */
      .retry {
        --pretui-button-secondary-bg: var(--background);
      }
      .section {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-xs);
      }
      .section-title {
        font-size: var(--boxel-font-size-sm);
        font-weight: 600;
        line-height: var(--boxel-line-height-sm);
      }
      .rows {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-xs);
        margin: 0;
        padding: 0;
        list-style: none;
      }
      /* In a narrow dialog the buttons go under the address. */
      .row {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--boxel-sp-xs) var(--boxel-sp);
        padding: var(--boxel-sp-xs) var(--boxel-sp-sm);
        border: 1px solid var(--border);
        border-radius: var(--boxel-border-radius);
      }
      .row-main {
        display: flex;
        flex: 1 1 14rem;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--boxel-sp-xs);
        min-width: 0;
      }
      .row-actions {
        display: flex;
        flex-wrap: wrap;
        gap: var(--boxel-sp-xs);
      }
      .confirm,
      .row-error {
        flex: 1 1 100%;
        min-width: 0;
      }
      .row-error {
        color: var(--destructive-ink);
        font-size: var(--boxel-font-size-sm);
        line-height: var(--boxel-line-height-sm);
      }
      .url {
        --pretui-link-ink: var(--foreground);
        min-width: 0;
        overflow-wrap: break-word;
      }
      .explain {
        --pretui-tooltip-measure: 16rem;
      }
      .confirm-text {
        margin-bottom: var(--boxel-sp-xs);
        overflow-wrap: break-word;
      }
    </style>
  </template>
}

export default class HostURLManager extends Component<Signature> {
  @service declare private hostUrlService: HostURLService;

  private get title() {
    let state = this.hostUrlService.stateFor(this.args.realmURL);
    let isOffTheWeb = state && !state.loadError && state.hostURLs.length === 0;
    return isOffTheWeb
      ? `Put ${this.args.realmName} on the web`
      : `Host URLs for ${this.args.realmName}`;
  }

  <template>
    <ModalContainer
      class='host-url-manager'
      @cardContainerClass='host-url-manager-box'
      @title={{this.title}}
      @size='medium'
      @isOpen={{@isOpen}}
      @onClose={{@onClose}}
      data-test-host-url-manager
      ...attributes
    >
      <:content>
        <HostURLs
          @realmURL={{@realmURL}}
          @realmName={{@realmName}}
          @v1SiteURLs={{@v1SiteURLs}}
          @removeV1Site={{@removeV1Site}}
        />
      </:content>
    </ModalContainer>

    <style scoped>
      /* The dialog is as tall as its content, and scrolls its content when
       that is taller than the window. Operator mode makes the modal's inner
       wrapper a block, so the wrapper is made a flex box again to centre the
       dialog, as the other dialogs sized to their content do. */
      .host-url-manager > :deep(.boxel-modal__inner) {
        display: flex;
      }
      :deep(.host-url-manager-box) {
        height: auto;
        max-height: 100%;
      }
      /* The title names the workspace, so a long one wraps instead of being cut
         off, and leaves room for the close button. The shared header takes no
         argument or property for either, so its title is reached with
         :deep(). */
      :deep(.host-url-manager-box > .dialog-box__header > .boxel-ellipsize) {
        padding-inline-end: var(--boxel-sp-lg);
        overflow-wrap: break-word;
        white-space: normal;
      }
    </style>
  </template>
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
