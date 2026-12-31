import { fn } from '@ember/helper';
import { on } from '@ember/modifier';
import { action } from '@ember/object';
import type Owner from '@ember/owner';
import { schedule } from '@ember/runloop';

import { service } from '@ember/service';
import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';

import ExternalLink from '@cardstack/boxel-icons/external-link';
import Settings from '@cardstack/boxel-icons/settings';
import Undo2 from '@cardstack/boxel-icons/undo-2';
import { not } from '@cardstack/pretui/helpers';

import { ignoredByPasswordManagers } from '@cardstack/pretui/password-managers';
import { formatDistance } from 'date-fns';
import { rawTimeout, restartableTask } from 'ember-concurrency';
import perform from 'ember-concurrency/helpers/perform';
import { modifier } from 'ember-modifier';

import {
  BoxelButton,
  BoxelInputGroup,
  ProgressBar,
  LoadingIndicator,
} from '@cardstack/boxel-ui/components';

import { IconX, Warning as WarningIcon } from '@cardstack/boxel-ui/icons';

import {
  deriveRealmName,
  ensureTrailingSlash,
  nowDate,
  publishedSpaceHost,
  resolvePublishedRealmUrl,
} from '@cardstack/runtime-common';
import { getPublishedRealmDomainOverrides } from '@cardstack/runtime-common/constants';

import ModalContainer from '@cardstack/host/components/modal-container';
import PrivateDependencyViolationComponent from '@cardstack/host/components/operator-mode/private-dependency-violation';
import RealmIcon from '@cardstack/host/components/realm-icon';
import RealmURLTooltip from '@cardstack/host/components/realm-url-tooltip';
import WithLoadedRealm from '@cardstack/host/components/with-loaded-realm';

import config from '@cardstack/host/config/environment';

import focusOnInsert from '@cardstack/host/modifiers/focus-on-insert';

import type HostModeService from '@cardstack/host/services/host-mode-service';
import type LoaderService from '@cardstack/host/services/loader-service';
import type MatrixService from '@cardstack/host/services/matrix-service';
import type RealmService from '@cardstack/host/services/realm';

import type {
  PrivateDependencyViolation,
  ErrorDocumentViolation,
} from '@cardstack/host/services/realm';
import type RealmServerService from '@cardstack/host/services/realm-server';
import type {
  ClaimedDomain,
  SubdomainAvailabilityResult,
} from '@cardstack/host/services/realm-server';
import type StoreService from '@cardstack/host/services/store';
import type ToolService from '@cardstack/host/services/tool-service';
import CheckDomainAvailabilityTool from '@cardstack/host/tools/check-domain-availability';
import {
  findDanglingRoutingRules,
  type DanglingRoutingRule,
} from '@cardstack/host/utils/dangling-routing-rules';
import {
  publishProgressView,
  publishTargetHost,
} from '@cardstack/host/utils/publish-progress';

import type * as CardAPI from '@cardstack/base/card-api';

// While the publishability report says the workspace is still indexing, the
// dialog asks again until it says otherwise, for at most this long. Each ask
// waits on the server for the indexing, up to the endpoint's read budget, so
// the pause between asks is short. The limit matches the publish tool's, and
// past it the "Check again" control is still there.
const INDEX_PENDING_RECHECK_TIMEOUT_MS = 300_000;
const INDEX_PENDING_RECHECK_PAUSE_MS = 1_000;

type CustomSubdomainSelection = {
  url: string;
  subdomain: string;
};

export type PublishError = Error & {
  urlErrors: Map<string, string>;
};

interface Signature {
  Element: HTMLElement;
  Args: {
    isOpen: boolean;
    onClose: () => void;
    handlePublish: (publishedRealmURLs: string[]) => void;
    publishError?: PublishError | null;
    // Sites a publish left alone because someone edited them after they were
    // last published, and the publish that replaces those edits.
    editedSiteURLs: string[];
    replaceEdits: () => void;
    handleUnpublish: (publishedRealmURL: string) => void;
  };
}

export default class PublishRealmModal extends Component<Signature> {
  @service declare private hostModeService: HostModeService;
  @service declare private loaderService: LoaderService;
  @service declare private matrixService: MatrixService;
  @service declare private realm: RealmService;
  @service declare private realmServer: RealmServerService;
  @service declare private toolService: ToolService;
  @service declare private store: StoreService;

  #cardAPI?: typeof CardAPI;

  @tracked selectedPublishedRealmURLs: string[] = [];
  @tracked private customSubdomainSelection: CustomSubdomainSelection | null =
    null;
  @tracked private isCustomSubdomainSetupVisible = false;
  @tracked private customSubdomain = '';
  @tracked
  private customSubdomainAvailability: SubdomainAvailabilityResult | null =
    null;
  @tracked private customSubdomainError: string | null = null;
  @tracked private isCheckingCustomSubdomain = false;
  @tracked private claimedDomain: ClaimedDomain | null = null;
  // Server-issued random path segment for the "Unlisted Link" target
  // (`<publishedSpaceHost>/<unlistedPathSegment>/`). Loaded from the
  // realm-server on open (`loadUnlistedPathTask`) — the server owns the slug so
  // it can't be hand-picked — and replaced via "New link"
  // (`regenerateUnlistedLinkTask`). Null while loading.
  @tracked private unlistedPathSegment: string | null = null;
  // Set when loading the slug fails, so the card can show an error + retry
  // instead of staying stuck on "Generating link…".
  @tracked private unlistedLinkError: string | null = null;

  @tracked private privateDependencyCheckError: string | null = null;
  @tracked private privateDependencyViolations:
    | PrivateDependencyViolation[]
    | null = null;
  @tracked private errorDocumentViolations: ErrorDocumentViolation[] | null =
    null;
  @tracked private warningTypes: string[] | null = null;
  // Set once a report has said the workspace is still indexing, so the result
  // that clears the warning is stated even when the dialog asked by itself.
  @tracked private sawIndexPending = false;
  @tracked private danglingRoutingRules: DanglingRoutingRule[] | null = null;

  @tracked private initialSelectionsSet = false;
  @tracked private realmMetaLoaded = false;

  constructor(owner: Owner, args: Signature['Args']) {
    super(owner, args);
    this.ensureInitialSelectionsTask.perform();
    this.fetchBoxelClaimedDomain.perform();
    this.loadUnlistedPathTask.perform();
    this.checkPrivateDependenciesTask.perform();
    this.checkDanglingRoutingRulesTask.perform();
  }

  private async loadCardAPI() {
    if (!this.#cardAPI) {
      this.#cardAPI = await this.loaderService.loader.import<typeof CardAPI>(
        '@cardstack/base/card-api',
      );
    }
    return this.#cardAPI;
  }

  get isSubdirectoryRealmPublished() {
    return this.hostModeService.isPublished(this.subdirectoryRealmUrl);
  }

  get isPublishDisabled() {
    return (
      !this.hasSelectedPublishedRealmURLs ||
      this.isUnpublishingAnyRealms ||
      this.isPublishing ||
      this.isRealmFlaggedUnpublishable
    );
  }

  // Mirrors the publish endpoint, which accepts a realm only when its
  // realm_metadata row says publishable is exactly true and 422s otherwise —
  // a missing row included. Anything short of true is a refusal here too, so
  // the dialog and the server agree on which workspaces can be published.
  //
  // Gated on the metadata actually having been read rather than on the value
  // being non-null, because `realm.info` answers a placeholder carrying
  // `publishable: null` while a realm's metadata is still in flight, and a
  // dialog that opened ahead of its own realm info would otherwise refuse a
  // perfectly publishable workspace. `realmMetaLoaded` distinguishes "not
  // known yet" from "known, and not publishable"; the flag's own value is
  // then compared without regard to how a given adapter spells a boolean.
  //
  // Named for the realm_metadata flag specifically: `publishable` also names
  // the unrelated per-resource violation report this dialog fetches, which
  // only warns and never blocks.
  get isRealmFlaggedUnpublishable() {
    if (!this.realmMetaLoaded) {
      return false;
    }
    return this.realm.info(this.currentRealmURL).publishable !== true;
  }

  get shouldShowPrivateDependencyWarning() {
    return (
      this.warningTypes?.includes('has-private-dependencies') &&
      Array.isArray(this.privateDependencyViolations) &&
      this.privateDependencyViolations.length > 0
    );
  }

  get shouldShowErrorDocumentWarning() {
    return (
      this.warningTypes?.includes('has-error-card-documents') &&
      Array.isArray(this.errorDocumentViolations) &&
      this.errorDocumentViolations.length > 0
    );
  }

  // The report was answered while an index pass was still running, so the
  // private dependencies and error documents it lists may be incomplete.
  get shouldShowIndexPendingWarning() {
    return this.warningTypes?.includes('index-pending') ?? false;
  }

  @action
  recheckPublishability() {
    this.checkPrivateDependenciesTask.perform();
  }

  // A re-check that clears every warning removes the "Check again" button, so
  // the result is stated in the status region.
  get shouldShowRecheckClean() {
    return (
      this.sawIndexPending &&
      !this.isCheckingPrivateDependencies &&
      !this.privateDependencyCheckError &&
      !this.shouldShowIndexPendingWarning &&
      !this.shouldShowPrivateDependencyWarning &&
      !this.shouldShowErrorDocumentWarning
    );
  }

  // The component stays mounted while the dialog is closed, and the task stops
  // asking while it is closed. The dialog's contents render only while it is
  // open, so this runs each time it opens, and starts the task again when the
  // last report said the workspace was still indexing. The check waits for
  // the render to finish, because starting the task changes state the render
  // read.
  private checkAgainOnOpen = modifier(() => {
    schedule('afterRender', this, this.checkAgainIfIndexPending);
  });

  private checkAgainIfIndexPending() {
    if (
      this.isDestroying ||
      !this.args.isOpen ||
      !this.shouldShowIndexPendingWarning ||
      this.checkPrivateDependenciesTask.isRunning
    ) {
      return;
    }
    this.checkPrivateDependenciesTask.perform();
  }

  // The result takes focus only when the re-check removed the control focus
  // was on (the "Check again" button). The modifier installs after the render
  // that removed it, so focus has already fallen to the body. Otherwise focus
  // stays where the person put it.
  private focusOnInsert = modifier((element: HTMLElement) => {
    if (!document.activeElement || document.activeElement === document.body) {
      element.focus();
    }
  });

  get isCheckingPrivateDependencies() {
    return this.checkPrivateDependenciesTask.isRunning;
  }

  // Only the first check replaces the results with a loading message. A
  // re-check keeps the previous results, and the control that started it,
  // until the new report arrives.
  get isAwaitingFirstCheck() {
    return this.isCheckingPrivateDependencies && this.warningTypes === null;
  }

  get shouldShowDanglingRoutingWarning() {
    return (
      Array.isArray(this.danglingRoutingRules) &&
      this.danglingRoutingRules.length > 0
    );
  }

  private privateRealmURLsForViolation = (
    violation: PrivateDependencyViolation,
  ): string[] => {
    if (!violation.externalDependencies?.length) {
      return [];
    }
    return Array.from(
      new Set(violation.externalDependencies.map((dep) => dep.realmURL)),
    );
  };

  get lastPublishedTime() {
    return this.getFormattedLastPublishedTime(this.subdirectoryRealmUrl);
  }

  get claimedDomainPublishedUrl() {
    if (!this.claimedDomain) {
      return null;
    }

    return this.buildPublishedRealmUrl(this.claimedDomain.hostname);
  }

  get claimedDomainLastPublishedTime() {
    if (!this.claimedDomainPublishedUrl) {
      return null;
    }

    return this.getFormattedLastPublishedTime(this.claimedDomainPublishedUrl);
  }

  get isClaimedDomainPublished() {
    if (!this.claimedDomainPublishedUrl) {
      return false;
    }

    return this.hostModeService.isPublished(this.claimedDomainPublishedUrl);
  }

  get shouldShowUnclaimDomainButton() {
    return !!this.claimedDomain && !this.isClaimedDomainPublished;
  }

  get isUnclaimDomainButtonDisabled() {
    return (
      this.handleUnclaimCustomSubdomainTask.isRunning ||
      this.isUnpublishingAnyRealms ||
      this.isPublishing
    );
  }

  private getFormattedLastPublishedTime(publishedRealmURL: string) {
    const publishedAt =
      this.hostModeService.lastPublishedTimestamp(publishedRealmURL);
    if (!publishedAt) {
      return null;
    }

    try {
      return formatDistance(publishedAt, nowDate(), { addSuffix: true });
    } catch (error) {
      console.warn(
        `Failed to parse published date for ${publishedRealmURL}:`,
        new Date(publishedAt),
        error,
      );
      return null;
    }
  }

  get isSubdirectoryRealmSelected() {
    return this.selectedPublishedRealmURLs.includes(this.subdirectoryRealmUrl);
  }

  // The "Unlisted Link" target: the user's own space host with a random path
  // segment instead of the realm name, e.g.
  // `https://<publishedSpaceHost>/<random>/`. Like the Boxel Space target it is
  // namespaced to the owner, so it needs no claim/availability check.
  get unlistedRealmUrl(): string | null {
    if (!this.unlistedPathSegment) {
      return null;
    }
    return resolvePublishedRealmUrl(
      { type: 'subdirectory', name: this.unlistedPathSegment },
      {
        protocol: this.getProtocol(),
        matrixUsername: this.getMatrixUsername(),
        spaceDomain: this.getDefaultPublishedRealmDomain(),
      },
    );
  }

  get unlistedRealmParts() {
    return {
      baseUrl: this.spaceBaseUrl,
      pathSegment: this.unlistedPathSegment ?? '',
    };
  }

  get isLoadingUnlistedLink() {
    return this.loadUnlistedPathTask.isRunning;
  }

  get isRegeneratingUnlistedLink() {
    return this.regenerateUnlistedLinkTask.isRunning;
  }

  get isUnlistedCheckboxDisabled() {
    return !this.unlistedRealmUrl || this.isUnpublishingAnyRealms;
  }

  get isUnlistedRealmSelected() {
    return (
      !!this.unlistedRealmUrl &&
      this.selectedPublishedRealmURLs.includes(this.unlistedRealmUrl)
    );
  }

  get isUnlistedRealmPublished() {
    return (
      !!this.unlistedRealmUrl &&
      this.hostModeService.isPublished(this.unlistedRealmUrl)
    );
  }

  get unlistedLastPublishedTime() {
    if (!this.unlistedRealmUrl) {
      return null;
    }
    return this.getFormattedLastPublishedTime(this.unlistedRealmUrl);
  }

  get publishErrorForUnlistedLink() {
    if (!this.unlistedRealmUrl) {
      return null;
    }
    return this.getPublishErrorForUrl(this.unlistedRealmUrl);
  }

  get isCustomSubdomainSelected() {
    if (!this.claimedDomainPublishedUrl) {
      return false;
    }
    return this.selectedPublishedRealmURLs.includes(
      this.claimedDomainPublishedUrl,
    );
  }

  get hasSelectedPublishedRealmURLs() {
    return this.selectedPublishedRealmURLs.length > 0;
  }

  get customSubdomainBase() {
    return config.publishedRealmBoxelSiteDomain;
  }

  // TODO: Remove with CS-9061 once published realm domain overrides are removed.
  private getPublishedRealmOverrideUrl(
    publishedRealmURL: string | null,
  ): string | null {
    let overrideDomain = getPublishedRealmDomainOverrides(
      config.publishedRealmDomainOverrides,
    )[ensureTrailingSlash(this.currentRealmURL)];
    if (!overrideDomain) {
      return null;
    }

    if (!publishedRealmURL) {
      return null;
    }

    let overriddenURL = new URL(publishedRealmURL);
    overriddenURL.host = overrideDomain;
    return ensureTrailingSlash(overriddenURL.toString());
  }

  get customSubdomainOverrideUrl() {
    let publishedRealmURL =
      this.claimedDomainPublishedUrl ??
      this.buildPublishedRealmUrl(
        `${this.customSubdomainDisplay}.${this.customSubdomainBase}`,
      );
    return this.getPublishedRealmOverrideUrl(publishedRealmURL);
  }

  get shouldShowCustomSubdomainOverride() {
    return (
      !!this.customSubdomainOverrideUrl &&
      this.realm.canWrite(this.currentRealmURL)
    );
  }

  get isCustomSubdomainOverrideSelected() {
    if (!this.customSubdomainOverrideUrl) {
      return false;
    }
    return this.selectedPublishedRealmURLs.includes(
      this.customSubdomainOverrideUrl,
    );
  }

  get isCustomSubdomainOverridePublished() {
    if (!this.customSubdomainOverrideUrl) {
      return false;
    }
    return this.hostModeService.isPublished(this.customSubdomainOverrideUrl);
  }

  get customSubdomainOverrideLastPublishedTime() {
    if (!this.customSubdomainOverrideUrl) {
      return null;
    }
    return this.getFormattedLastPublishedTime(this.customSubdomainOverrideUrl);
  }

  get customSubdomainDisplay() {
    if (this.claimedDomain) {
      return this.claimedDomain.subdomain;
    }

    if (this.customSubdomainSelection?.subdomain) {
      return this.customSubdomainSelection.subdomain;
    }

    if (this.customSubdomain) {
      return this.customSubdomain;
    }

    return 'custom-site-name';
  }

  get customSubdomainState() {
    // Check for errors first, as they should take priority
    if (this.customSubdomainError) {
      return 'invalid';
    }
    if (this.customSubdomainAvailability?.available) {
      return 'valid';
    }
    return undefined;
  }

  get isClaimCustomSubdomainDisabled() {
    return !this.customSubdomain || this.isCheckingCustomSubdomain;
  }

  get currentRealmURL() {
    return this.hostModeService.realmURL;
  }

  get subdirectoryRealmUrl() {
    return resolvePublishedRealmUrl(
      { type: 'subdirectory', name: this.getRealmName() },
      {
        protocol: this.getProtocol(),
        matrixUsername: this.getMatrixUsername(),
        spaceDomain: this.getDefaultPublishedRealmDomain(),
      },
    );
  }

  get subdirectoryRealmParts() {
    return {
      baseUrl: this.spaceBaseUrl,
      realmName: this.getRealmName(),
    };
  }

  // The origin of the user's Boxel Space, taken from the resolved target URL
  // so the base URL the modal shows is the one it publishes to.
  private get spaceBaseUrl() {
    return `${new URL(this.subdirectoryRealmUrl).origin}/`;
  }

  // For a username with dots, `<username>.<spaceDomain>` is two labels deep
  // and outside the space domain's certificate. A publication at that host
  // maps to the same path on the user's `publishedSpaceHost`, so it
  // preselects the target the modal shows rather than a URL it has no row
  // for.
  private canonicalSpaceUrl(publishedRealmURL: string): string {
    let matrixUsername = this.getMatrixUsername();
    let spaceDomain = this.getDefaultPublishedRealmDomain();
    let legacyHost = `${matrixUsername}.${spaceDomain}`;
    let spaceHost = publishedSpaceHost(matrixUsername, spaceDomain);
    let url = new URL(publishedRealmURL);
    if (legacyHost === spaceHost || url.host !== legacyHost) {
      return publishedRealmURL;
    }
    return `${url.protocol}//${spaceHost}${url.pathname}`;
  }

  private getProtocol(): string {
    // The local dev stack speaks HTTPS+HTTP/2 across the board now (the
    // realm-server reads the mkcert leaf via REALM_SERVER_TLS_CERT_FILE
    // and the host bundle's vite preview / dev server terminates TLS on
    // the same cert), so published-realm URLs are https in every
    // environment.
    return 'https';
  }

  private getMatrixUsername(): string {
    const userName = this.matrixService.userName;
    if (!userName) {
      throw new Error('Matrix username is not available');
    }
    return userName;
  }

  private getDefaultPublishedRealmDomain(): string {
    // publishedRealmBoxelSpaceDomain is the domain that is used to form urls like "mike.boxel.space/game-mechanics"
    // which are used to create Boxel Spaces (we will also have Boxel Sites, which is a different published realm)

    // TODO: since we currently only have Boxel Spaces, we can default to that domain. When we add Boxel Sites,
    // adjust this component to know which published realm domain to use.
    return config.publishedRealmBoxelSpaceDomain;
  }

  private buildPublishedRealmUrl(hostname: string): string {
    return resolvePublishedRealmUrl(
      { type: 'custom', name: hostname },
      { protocol: this.getProtocol() },
    );
  }

  private clearCustomSubdomainFeedback() {
    this.customSubdomainAvailability = null;
    this.customSubdomainError = null;
  }

  private applyClaimedDomain(
    claim: ClaimedDomain | null,
    options: { select?: boolean } = {},
  ) {
    const { select = false } = options;
    const previousSelectionUrl = this.customSubdomainSelection?.url;
    this.claimedDomain = claim;

    if (claim) {
      const publishedUrl = this.buildPublishedRealmUrl(claim.hostname);
      if (previousSelectionUrl && previousSelectionUrl !== publishedUrl) {
        this.removePublishedRealmUrl(previousSelectionUrl);
      }
      this.setCustomSubdomainSelection({
        url: publishedUrl,
        subdomain: claim.subdomain,
      });
      if (select) {
        this.addPublishedRealmUrl(publishedUrl);
      }
      this.customSubdomain = '';
      this.isCustomSubdomainSetupVisible = false;
    } else {
      if (previousSelectionUrl) {
        this.removePublishedRealmUrl(previousSelectionUrl);
      }
      if (!this.isCustomSubdomainSetupVisible) {
        this.setCustomSubdomainSelection(null);
      }
    }
    this.applyInitialSelections(claim);
  }

  // A report answered while the workspace is still indexing can miss the
  // violations the pending pass adds, so the task asks again until a report
  // no longer says `index-pending`, showing each report as it arrives. It asks
  // again only while the dialog is open: each report scans the realm's
  // instances, which adds work while indexing is already busy.
  private checkPrivateDependenciesTask = restartableTask(async () => {
    this.privateDependencyCheckError = null;
    let deadline = Date.now() + INDEX_PENDING_RECHECK_TIMEOUT_MS;
    try {
      for (;;) {
        let report = await this.realm.fetchPrivateDependencyReport(
          this.currentRealmURL,
        );
        this.warningTypes = report.warningTypes ?? [];
        let violations = report.publishable ? [] : report.violations;
        this.privateDependencyViolations = violations.filter(
          (violation) => violation.kind === 'private-dependency',
        ) as PrivateDependencyViolation[];
        this.errorDocumentViolations = violations.filter(
          (violation) => violation.kind === 'error-document',
        ) as ErrorDocumentViolation[];
        if (!this.shouldShowIndexPendingWarning) {
          return;
        }
        this.sawIndexPending = true;
        if (!this.args.isOpen || Date.now() >= deadline) {
          return;
        }
        // Off the run loop, so test helpers that wait for the app to settle
        // do not also wait out every re-check until the deadline.
        await rawTimeout(INDEX_PENDING_RECHECK_PAUSE_MS);
        if (!this.args.isOpen) {
          return;
        }
      }
    } catch (error) {
      console.error(
        'Failed to check for private dependencies before publishing',
        error,
      );
      this.privateDependencyCheckError =
        'Unable to verify private dependencies. Publishing may cause errors.';
      this.privateDependencyViolations = null;
      this.errorDocumentViolations = null;
      this.warningTypes = null;
    }
  });

  // Pre-publish check for host routing rules whose target card no longer
  // exists. Publishing copies the realm config verbatim, including such a
  // rule, and the published site then degrades the matched path to a 404
  // placeholder — so warn the owner before they publish.
  private checkDanglingRoutingRulesTask = restartableTask(async () => {
    this.danglingRoutingRules = null;
    let realmURL = this.currentRealmURL;
    if (!realmURL) {
      return;
    }
    try {
      this.danglingRoutingRules = await findDanglingRoutingRules(
        this.store,
        await this.loadCardAPI(),
        String(realmURL),
      );
    } catch (error) {
      console.error(
        'Failed to check for dangling routing rules before publishing',
        error,
      );
      this.danglingRoutingRules = null;
    }
  });

  private fetchBoxelClaimedDomain = restartableTask(async () => {
    try {
      let claimedDomain = await this.realmServer.fetchBoxelClaimedDomain(
        this.currentRealmURL,
      );
      this.applyClaimedDomain(claimedDomain);
    } catch (error) {
      console.error('Failed to load claimed domain', error);
    }
  });

  private handleUnclaimCustomSubdomainTask = restartableTask(async () => {
    if (!this.claimedDomain) {
      return;
    }

    this.customSubdomainError = null;

    try {
      await this.realmServer.deleteBoxelClaimedDomain(this.claimedDomain.id);
      this.applyClaimedDomain(null);
      this.clearCustomSubdomainFeedback();
    } catch (error) {
      console.error('Failed to unclaim site name', error);
      this.customSubdomainError =
        error instanceof Error ? error.message : 'Failed to unclaim site name';
    }
  });

  private setCustomSubdomainSelection(
    selection: CustomSubdomainSelection | null,
  ) {
    this.customSubdomainSelection = selection;
  }

  private getRealmName(): string {
    const realmUrl = this.currentRealmURL;
    if (!realmUrl) {
      throw new Error('Current realm URL is not available');
    }
    return deriveRealmName(realmUrl);
  }

  @action
  toggleDefaultDomain(event: Event) {
    const defaultUrl = this.subdirectoryRealmUrl;
    const input = event.target as HTMLInputElement;
    if (input.checked) {
      this.addPublishedRealmUrl(defaultUrl);
    } else {
      this.removePublishedRealmUrl(defaultUrl);
    }
  }

  @action
  toggleUnlistedDomain(event: Event) {
    const unlistedUrl = this.unlistedRealmUrl;
    if (!unlistedUrl) {
      return;
    }
    const input = event.target as HTMLInputElement;
    if (input.checked) {
      this.addPublishedRealmUrl(unlistedUrl);
    } else {
      this.removePublishedRealmUrl(unlistedUrl);
    }
  }

  // Loads the realm's server-issued unlisted-link slug, allocating one if none
  // exists yet. The server owns the slug, so the client never generates it.
  private loadUnlistedPathTask = restartableTask(async () => {
    this.unlistedLinkError = null;
    try {
      let { slug } = await this.realmServer.allocateUnlistedPath(
        this.currentRealmURL,
      );
      this.unlistedPathSegment = slug;
    } catch (error) {
      console.error('Failed to load unlisted link', error);
      this.unlistedLinkError =
        'Could not generate an unlisted link. Please try again.';
    }
  });

  // Roll a fresh unlisted link via the server. Only meaningful before it is
  // published — once published the URL is fixed.
  private regenerateUnlistedLinkTask = restartableTask(async () => {
    if (this.isUnlistedRealmPublished) {
      return;
    }
    const wasSelected = this.isUnlistedRealmSelected;
    const previousUrl = this.unlistedRealmUrl;
    try {
      let { slug } = await this.realmServer.allocateUnlistedPath(
        this.currentRealmURL,
        { regenerate: true },
      );
      this.removePublishedRealmUrl(previousUrl ?? undefined);
      this.unlistedPathSegment = slug;
      if (wasSelected && this.unlistedRealmUrl) {
        this.addPublishedRealmUrl(this.unlistedRealmUrl);
      }
    } catch (error) {
      console.error('Failed to regenerate unlisted link', error);
    }
  });

  @action
  toggleCustomSubdomain(event: Event) {
    if (this.claimedDomain) {
      const customUrl = this.buildPublishedRealmUrl(
        this.claimedDomain.hostname,
      );
      const input = event.target as HTMLInputElement;
      if (input.checked) {
        this.addPublishedRealmUrl(customUrl);
      } else {
        this.removePublishedRealmUrl(customUrl);
      }
    }
  }

  @action
  toggleCustomSubdomainOverride(event: Event) {
    const overrideUrl = this.customSubdomainOverrideUrl;
    if (!overrideUrl) {
      return;
    }
    const input = event.target as HTMLInputElement;
    if (input.checked) {
      this.addPublishedRealmUrl(overrideUrl);
    } else {
      this.removePublishedRealmUrl(overrideUrl);
    }
  }

  private addPublishedRealmUrl(url: string) {
    if (!this.selectedPublishedRealmURLs.includes(url)) {
      this.selectedPublishedRealmURLs = [
        ...this.selectedPublishedRealmURLs,
        url,
      ];
    }
  }

  private removePublishedRealmUrl(url: string | undefined) {
    if (!url) {
      return;
    }
    if (this.selectedPublishedRealmURLs.includes(url)) {
      this.selectedPublishedRealmURLs = this.selectedPublishedRealmURLs.filter(
        (selectedUrl) => selectedUrl !== url,
      );
    }
  }

  @action
  openCustomSubdomainSetup() {
    this.isCustomSubdomainSetupVisible = true;
    this.customSubdomain =
      this.customSubdomainSelection?.subdomain ?? this.customSubdomain;
  }

  @action
  cancelCustomSubdomainSetup() {
    this.isCustomSubdomainSetupVisible = false;
    this.customSubdomain = this.customSubdomainSelection?.subdomain ?? '';
    this.clearCustomSubdomainFeedback();
  }

  @action
  handleCustomSubdomainInput(event: Event) {
    const input = event.target as HTMLInputElement;
    const value = input.value.trim().toLowerCase();
    this.customSubdomain = value;

    if (
      !value ||
      (this.customSubdomainSelection &&
        value !== this.customSubdomainSelection.subdomain)
    ) {
      this.setCustomSubdomainSelection(null);
    }

    this.clearCustomSubdomainFeedback();
  }

  private handleClaimCustomSubdomainTask = restartableTask(
    async (event: Event) => {
      event.preventDefault();

      let subdomain = this.customSubdomain;

      this.isCheckingCustomSubdomain = true;
      this.clearCustomSubdomainFeedback();

      try {
        // Check availability through the same command exposed to boxel-cli so
        // the UI and headless callers share one path.
        let command = new CheckDomainAvailabilityTool(
          this.toolService.toolContext,
        );
        let result = await command.execute({ type: 'custom', name: subdomain });
        this.customSubdomainAvailability = {
          available: result.available,
          hostname: `${subdomain}.${this.customSubdomainBase}`,
        };

        if (result.available) {
          // Keep the full domain including port if present (e.g., "localhost:4201")
          let baseDomain = this.customSubdomainBase;
          let hostname = `${subdomain}.${baseDomain}`;
          let publishedUrl = this.buildPublishedRealmUrl(hostname);
          this.setCustomSubdomainSelection({ url: publishedUrl, subdomain });

          try {
            let claimResult = (await this.realmServer.claimBoxelDomain(
              this.currentRealmURL,
              hostname,
            )) as {
              data: {
                id: string;
                attributes: {
                  subdomain: string;
                  hostname: string;
                  sourceRealmURL: string;
                };
              };
            };
            this.applyClaimedDomain(
              {
                id: claimResult.data.id,
                subdomain: claimResult.data.attributes.subdomain,
                hostname: claimResult.data.attributes.hostname,
                sourceRealmURL: claimResult.data.attributes.sourceRealmURL,
              },
              { select: true },
            );
            this.isCustomSubdomainSetupVisible = false;
          } catch (claimError) {
            let errorMessage = (claimError as Error).message;

            this.customSubdomainError = errorMessage;
            this.setCustomSubdomainSelection(null);
          }
        } else {
          this.customSubdomainError =
            result.reason ?? 'This name is already taken';
          this.setCustomSubdomainSelection(null);
        }
      } catch (error) {
        this.customSubdomainError =
          error instanceof Error
            ? error.message
            : 'Failed to check site name availability';
        this.customSubdomainAvailability = null;
        this.setCustomSubdomainSelection(null);
      } finally {
        this.isCheckingCustomSubdomain = false;
      }
    },
  );

  get customSubdomainIndexUrl() {
    if (this.claimedDomainPublishedUrl) {
      return this.claimedDomainPublishedUrl;
    }
    return null;
  }

  @action
  handleCancel() {
    this.args.onClose();
  }

  // The warning goes away with the button that answered it, so focus moves to
  // the dialog.
  private replaceEdits = (event: Event) => {
    (event.currentTarget as HTMLElement)
      .closest('[data-edited-sites]')
      ?.parentElement?.closest<HTMLElement>('[tabindex="-1"]')
      ?.focus();
    this.args.replaceEdits();
  };

  isUnpublishingRealm = (publishedRealmURL: string) => {
    return this.realm.isUnpublishingRealm(
      this.currentRealmURL,
      publishedRealmURL,
    );
  };

  get isUnpublishingAnyRealms() {
    return this.realm.isUnpublishingAnyRealms(this.currentRealmURL);
  }

  get isPublishing() {
    return this.realm.isPublishing(this.currentRealmURL);
  }

  // The modal stays open over a publish, so this is where the wait is actually
  // watched — indexing and prerendering a large realm take minutes, and a
  // "Publishing…" button alone can't tell slow progress from a hang. One line
  // per target, labelled with its host only when there are several to tell
  // apart.
  get publishingStatuses() {
    return this.realm.publishingRealms(this.currentRealmURL).map((url) => ({
      url,
      host: publishTargetHost(url),
      ...publishProgressView(
        this.realm.publishProgress(this.currentRealmURL, url),
      ),
    }));
  }

  get hasSeveralPublishTargets() {
    return this.publishingStatuses.length > 1;
  }

  getPublishErrorForUrl = (url: string): string | null => {
    const error = this.args.publishError;
    if (error?.urlErrors) {
      return error.urlErrors.get(url) || null;
    }
    return null;
  };

  get publishErrorForCustomSubdomain() {
    if (!this.claimedDomainPublishedUrl) {
      return null;
    }
    return this.getPublishErrorForUrl(this.claimedDomainPublishedUrl);
  }

  get publishErrorForCustomSubdomainOverride() {
    if (!this.customSubdomainOverrideUrl) {
      return null;
    }
    return this.getPublishErrorForUrl(this.customSubdomainOverrideUrl);
  }

  ensureInitialSelectionsTask = restartableTask(
    async (claim: ClaimedDomain | null = null) => {
      await this.realm.ensureRealmMeta(this.currentRealmURL);
      // The realm's own metadata — `publishable` included — is readable from
      // here on, so the publishability gate can stop deferring.
      this.realmMetaLoaded = true;
      this.applyInitialSelections(claim);
    },
  );

  private applyInitialSelections(claim: ClaimedDomain | null = null) {
    let selections = this.initialSelectionsSet
      ? this.selectedPublishedRealmURLs
      : [
          ...new Set(
            this.hostModeService.publishedRealmURLs.map((url) =>
              this.canonicalSpaceUrl(url),
            ),
          ),
        ];

    if (claim) {
      let claimedUrl = this.buildPublishedRealmUrl(claim.hostname);
      if (!selections.includes(claimedUrl)) {
        selections = [...selections, claimedUrl];
      }
    }

    if (
      !this.initialSelectionsSet ||
      selections !== this.selectedPublishedRealmURLs
    ) {
      this.selectedPublishedRealmURLs = [...selections];
    }

    this.initialSelectionsSet = true;
  }

  <template>
    <ModalContainer
      class='publish-realm-modal'
      @cardContainerClass='publish-realm'
      @title='Where to?'
      @size='medium'
      @isOpen={{@isOpen}}
      @onClose={{this.handleCancel}}
      data-test-publish-realm-modal
      ...attributes
    >
      <:header>
        <div class='modal-subtitle'>
          Choose which domains you'd like to publish to
        </div>
      </:header>
      <:content>
        {{#if @editedSiteURLs.length}}
          <div
            class='publish-warning warning'
            role='group'
            aria-label='Replace edits?'
            tabindex='-1'
            {{focusOnInsert}}
            data-edited-sites
            data-test-edited-sites
          >
            <WarningIcon
              class='publish-warning-icon'
              width='20'
              height='20'
              role='presentation'
            />
            <div class='publish-warning-body'>
              <div>
                Not published, because someone edited the published copy. If you
                publish anyway, those edits are lost.
              </div>
              <ul class='violation-list'>
                {{#each @editedSiteURLs as |url|}}
                  <li>{{url}}</li>
                {{/each}}
              </ul>
              <BoxelButton
                @kind='secondary-light'
                @size='extra-small'
                class='index-pending-recheck'
                {{on 'click' this.replaceEdits}}
                data-test-replace-edits
              >
                Replace edits and publish
              </BoxelButton>
            </div>
          </div>
        {{/if}}
        {{#if this.isRealmFlaggedUnpublishable}}
          <div
            class='publish-warning warning'
            data-test-unpublishable-realm-warning
          >
            <WarningIcon
              class='publish-warning-icon'
              width='20'
              height='20'
              role='presentation'
            />
            <div class='publish-warning-body'>
              <div>
                This workspace is not publishable, so it cannot be published to
                any domain.
              </div>
            </div>
          </div>
        {{/if}}
        <div
          role='status'
          {{this.checkAgainOnOpen}}
          data-test-publishability-status
        >
          {{#if this.privateDependencyCheckError}}
            <div
              class='publish-warning error'
              data-test-private-dependency-error
            >
              {{this.privateDependencyCheckError}}
            </div>
          {{else if this.isAwaitingFirstCheck}}
            <div
              class='publish-warning info'
              data-test-private-dependency-loading
            >
              <LoadingIndicator />
              Checking for private dependencies…
            </div>
          {{else}}
            {{#if this.shouldShowRecheckClean}}
              <div
                class='publish-warning info'
                tabindex='-1'
                {{this.focusOnInsert}}
                data-test-recheck-clean
              >
                Indexing finished. No private dependencies or cards that failed
                to index were found.
              </div>
            {{/if}}
            {{#if this.shouldShowIndexPendingWarning}}
              <div
                class='publish-warning warning'
                data-test-index-pending-warning
              >
                <WarningIcon
                  class='publish-warning-icon'
                  width='20'
                  height='20'
                  role='presentation'
                />
                <div class='publish-warning-body'>
                  <div>
                    This workspace is still indexing, so the check for private
                    dependencies and cards that failed to index may be
                    incomplete.
                  </div>
                  <BoxelButton
                    @kind='secondary-light'
                    @size='extra-small'
                    @loading={{this.isCheckingPrivateDependencies}}
                    class='index-pending-recheck'
                    {{on 'click' this.recheckPublishability}}
                    data-test-index-pending-recheck
                  >
                    Check again
                  </BoxelButton>
                </div>
              </div>
            {{/if}}
            {{#if this.shouldShowPrivateDependencyWarning}}
              <div
                class='publish-warning warning'
                data-test-private-dependency-warning
              >
                <WarningIcon
                  class='publish-warning-icon'
                  width='20'
                  height='20'
                  role='presentation'
                />
                <div class='publish-warning-body'>
                  <div>
                    This workspace will have rendering errors when published
                    because of private external dependencies.
                  </div>
                  <ul class='violation-list'>
                    {{#each this.privateDependencyViolations as |violation|}}
                      <PrivateDependencyViolationComponent
                        @violation={{violation}}
                        @privateRealmURLs={{this.privateRealmURLsForViolation
                          violation
                        }}
                      />
                    {{/each}}
                  </ul>
                </div>
              </div>
            {{/if}}
            {{#if this.shouldShowErrorDocumentWarning}}
              <div
                class='publish-warning warning'
                data-test-error-document-warning
              >
                <WarningIcon
                  class='publish-warning-icon'
                  width='20'
                  height='20'
                  role='presentation'
                />
                <div class='publish-warning-body'>
                  <div>
                    This workspace contains cards that failed to index and
                    cannot be safely published.
                  </div>
                  <ul class='violation-list'>
                    {{#each this.errorDocumentViolations as |violation|}}
                      <li>
                        {{violation.resource}}
                      </li>
                    {{/each}}
                  </ul>
                </div>
              </div>
            {{/if}}
          {{/if}}
        </div>

        {{#if this.shouldShowDanglingRoutingWarning}}
          <div
            class='publish-warning warning'
            data-test-dangling-routing-warning
          >
            <WarningIcon
              class='publish-warning-icon'
              width='20'
              height='20'
              role='presentation'
            />
            <div class='publish-warning-body'>
              <div>
                Some host routing rules point to a card that no longer exists.
                Visitors to these paths will see a "page not found" error after
                publishing.
              </div>
              <ul class='violation-list'>
                {{#each this.danglingRoutingRules as |rule|}}
                  <li>
                    <code>{{rule.path}}</code>
                    →
                    {{rule.reference}}
                  </li>
                {{/each}}
              </ul>
            </div>
          </div>
        {{/if}}

        <div class='domain-options'>
          <div class='domain-option'>
            <input
              type='checkbox'
              id='default-domain-checkbox'
              checked={{this.isSubdirectoryRealmSelected}}
              {{on 'change' this.toggleDefaultDomain}}
              class='domain-checkbox'
              data-test-default-domain-checkbox
              disabled={{this.isUnpublishingAnyRealms}}
            />
            <label class='option-title' for='default-domain-checkbox'>Your Boxel
              Space</label>

            <div class='domain-details'>
              <WithLoadedRealm @realmURL={{this.currentRealmURL}} as |realm|>
                <RealmURLTooltip @realmURL={{this.currentRealmURL}}>
                  <RealmIcon @realmInfo={{realm.info}} class='realm-icon' />
                </RealmURLTooltip>
              </WithLoadedRealm>
              <div class='domain-url-container'>
                <span class='domain-url'>
                  <span
                    class='url-part'
                  >{{this.subdirectoryRealmParts.baseUrl}}</span><span
                    class='url-part-bold'
                  >{{this.subdirectoryRealmParts.realmName}}/</span>
                </span>
                {{#if this.isSubdirectoryRealmPublished}}
                  <div class='domain-info'>
                    <span
                      class='last-published-at'
                      data-test-last-published-at
                    >Published
                      {{this.lastPublishedTime}}</span>
                    <BoxelButton
                      @kind='text-only'
                      @size='extra-small'
                      @disabled={{this.isUnpublishingRealm
                        this.subdirectoryRealmUrl
                      }}
                      class='unpublish-button'
                      {{on
                        'click'
                        (fn @handleUnpublish this.subdirectoryRealmUrl)
                      }}
                      data-test-unpublish-button
                    >
                      {{#if
                        (this.isUnpublishingRealm this.subdirectoryRealmUrl)
                      }}
                        <LoadingIndicator />
                        Unpublishing…
                      {{else}}
                        <Undo2 width='11' height='11' class='unpublish-icon' />
                        Unpublish
                      {{/if}}

                    </BoxelButton>
                  </div>
                {{/if}}
              </div>
            </div>
            {{#if this.isSubdirectoryRealmPublished}}
              <BoxelButton
                @as='anchor'
                @kind='secondary-light'
                @size='small'
                @href={{this.subdirectoryRealmUrl}}
                @disabled={{this.isUnpublishingAnyRealms}}
                class='action'
                target='_blank'
                rel='noopener noreferrer'
                data-test-open-boxel-space-button
              >
                <ExternalLink width='16' height='16' class='button-icon' />
                Open Site
              </BoxelButton>
            {{/if}}
            {{#if (this.getPublishErrorForUrl this.subdirectoryRealmUrl)}}
              <div
                class='domain-publish-error'
                data-test-domain-publish-error={{this.subdirectoryRealmUrl}}
              >
                <span class='error-text'>{{this.getPublishErrorForUrl
                    this.subdirectoryRealmUrl
                  }}</span>
              </div>
            {{/if}}
          </div>

          <div class='domain-option'>
            <input
              type='checkbox'
              id='unlisted-link-checkbox'
              checked={{this.isUnlistedRealmSelected}}
              {{on 'change' this.toggleUnlistedDomain}}
              class='domain-checkbox'
              data-test-unlisted-link-checkbox
              disabled={{this.isUnlistedCheckboxDisabled}}
            />
            <label class='option-title' for='unlisted-link-checkbox'>Unlisted
              Link</label>

            <div class='domain-details'>
              <WithLoadedRealm @realmURL={{this.currentRealmURL}} as |realm|>
                <RealmURLTooltip @realmURL={{this.currentRealmURL}}>
                  <RealmIcon @realmInfo={{realm.info}} class='realm-icon' />
                </RealmURLTooltip>
              </WithLoadedRealm>
              {{#if this.unlistedRealmUrl}}
                <div class='domain-url-container'>
                  <span class='domain-url' data-test-unlisted-link-url>
                    <span
                      class='url-part'
                    >{{this.unlistedRealmParts.baseUrl}}</span><span
                      class='url-part-bold'
                    >{{this.unlistedRealmParts.pathSegment}}/</span>
                  </span>
                  {{#if this.isUnlistedRealmPublished}}
                    <div class='domain-info'>
                      <span class='last-published-at'>Published
                        {{this.unlistedLastPublishedTime}}</span>
                      <BoxelButton
                        @kind='text-only'
                        @size='extra-small'
                        @disabled={{this.isUnpublishingRealm
                          this.unlistedRealmUrl
                        }}
                        class='unpublish-button'
                        {{on
                          'click'
                          (fn @handleUnpublish this.unlistedRealmUrl)
                        }}
                        data-test-unpublish-unlisted-link-button
                      >
                        {{#if (this.isUnpublishingRealm this.unlistedRealmUrl)}}
                          <LoadingIndicator />
                          Unpublishing…
                        {{else}}
                          <Undo2
                            width='11'
                            height='11'
                            class='unpublish-icon'
                          />
                          Unpublish
                        {{/if}}
                      </BoxelButton>
                    </div>
                  {{/if}}
                </div>
              {{else if this.isLoadingUnlistedLink}}
                <span class='domain-url' data-test-unlisted-link-loading>
                  Generating link…
                </span>
              {{else}}
                <div class='unlisted-link-error' data-test-unlisted-link-error>
                  <span class='error-text'>{{this.unlistedLinkError}}</span>
                  <BoxelButton
                    @kind='text-only'
                    @size='extra-small'
                    {{on 'click' (perform this.loadUnlistedPathTask)}}
                    data-test-retry-unlisted-link-button
                  >
                    Try again
                  </BoxelButton>
                </div>
              {{/if}}
            </div>
            {{#if this.unlistedRealmUrl}}
              {{#if this.isUnlistedRealmPublished}}
                <BoxelButton
                  @as='anchor'
                  @kind='secondary-light'
                  @size='small'
                  @href={{this.unlistedRealmUrl}}
                  @disabled={{this.isUnpublishingAnyRealms}}
                  class='action'
                  target='_blank'
                  rel='noopener noreferrer'
                  data-test-open-unlisted-link-button
                >
                  <ExternalLink width='16' height='16' class='button-icon' />
                  Open Site
                </BoxelButton>
              {{else}}
                <BoxelButton
                  @kind='text-only'
                  @size='small'
                  class='action'
                  @disabled={{this.isRegeneratingUnlistedLink}}
                  {{on 'click' (perform this.regenerateUnlistedLinkTask)}}
                  data-test-regenerate-unlisted-link-button
                >
                  {{#if this.isRegeneratingUnlistedLink}}
                    <LoadingIndicator />
                    Generating…
                  {{else}}
                    New link
                  {{/if}}
                </BoxelButton>
              {{/if}}
            {{/if}}
            {{#if this.publishErrorForUnlistedLink}}
              <div
                class='domain-publish-error'
                data-test-domain-publish-error={{this.unlistedRealmUrl}}
              >
                <span
                  class='error-text'
                >{{this.publishErrorForUnlistedLink}}</span>
              </div>
            {{/if}}
          </div>

          <div class='domain-option'>
            <input
              type='checkbox'
              id='custom-subdomain-checkbox'
              class='domain-checkbox'
              checked={{this.isCustomSubdomainSelected}}
              data-test-custom-subdomain-checkbox
              disabled={{not this.claimedDomain}}
              {{on 'change' this.toggleCustomSubdomain}}
            />
            <label class='option-title' for='custom-subdomain-checkbox'>Custom
              Site Name</label>
            {{#if this.isCustomSubdomainSetupVisible}}
              <BoxelButton
                @size='extra-small'
                @kind='text-only'
                class='custom-subdomain-cancel cancel'
                {{on 'click' this.cancelCustomSubdomainSetup}}
                data-test-custom-subdomain-cancel
              >
                Cancel
                <IconX width='12' height='12' class='cancel-icon' />
              </BoxelButton>
            {{/if}}
            <div
              class='domain-details
                {{if this.isCustomSubdomainSetupVisible "full-width"}}'
              data-test-custom-subdomain-details
            >
              {{#if this.isCustomSubdomainSetupVisible}}
                <div class='custom-subdomain-setup'>
                  <label
                    class='custom-subdomain-label'
                    for='custom-subdomain-input'
                  >
                    Choose a site name
                  </label>
                  <div class='custom-subdomain-row'>
                    <BoxelInputGroup
                      @id='custom-subdomain-input'
                      @placeholder='custom-name'
                      @value={{this.customSubdomain}}
                      @state={{this.customSubdomainState}}
                      @errorMessage={{this.customSubdomainError}}
                      {{on 'input' this.handleCustomSubdomainInput}}
                      class='custom-subdomain-input'
                      spellcheck='false'
                      {{ignoredByPasswordManagers}}
                      data-test-custom-subdomain-input
                    >
                      <:after as |Accessories|>
                        <Accessories.Text
                          class='custom-domain-suffix'
                        >.{{this.customSubdomainBase}}</Accessories.Text>
                      </:after>
                    </BoxelInputGroup>
                    <BoxelButton
                      @kind='primary'
                      @size='small'
                      class='claim-custom-subdomain-button'
                      @disabled={{this.isClaimCustomSubdomainDisabled}}
                      {{on
                        'click'
                        (perform this.handleClaimCustomSubdomainTask)
                      }}
                      data-test-claim-custom-subdomain-button
                    >
                      {{#if this.isCheckingCustomSubdomain}}
                        <LoadingIndicator />
                        Checking…
                      {{else}}
                        Claim Site Name
                      {{/if}}
                    </BoxelButton>
                  </div>
                </div>
              {{else if this.claimedDomain}}
                <WithLoadedRealm @realmURL={{this.currentRealmURL}} as |realm|>
                  <RealmURLTooltip @realmURL={{this.currentRealmURL}}>
                    <RealmIcon @realmInfo={{realm.info}} class='realm-icon' />
                  </RealmURLTooltip>
                </WithLoadedRealm>
                <div class='domain-url-container'>
                  <span class='domain-url'>
                    <span class='url-part'>{{this.getProtocol}}://</span><span
                      class='url-part-bold'
                    >{{this.customSubdomainDisplay}}</span><span
                      class='url-part'
                    >.{{this.customSubdomainBase}}/</span>
                  </span>
                  {{#if this.claimedDomain}}
                    <div class='domain-info'>
                      {{#if this.claimedDomainLastPublishedTime}}
                        <span class='last-published-at'>Published
                          {{this.claimedDomainLastPublishedTime}}</span>
                        {{#if this.claimedDomainPublishedUrl}}
                          <BoxelButton
                            @kind='text-only'
                            @size='extra-small'
                            @disabled={{this.isUnpublishingRealm
                              this.claimedDomainPublishedUrl
                            }}
                            class='unpublish-button'
                            {{on
                              'click'
                              (fn
                                @handleUnpublish this.claimedDomainPublishedUrl
                              )
                            }}
                            data-test-unpublish-custom-subdomain-button
                          >
                            {{#if
                              (this.isUnpublishingRealm
                                this.claimedDomainPublishedUrl
                              )
                            }}
                              <LoadingIndicator />
                              Unpublishing…
                            {{else}}
                              <Undo2
                                width='11'
                                height='11'
                                class='unpublish-icon'
                              />
                              Unpublish
                            {{/if}}
                          </BoxelButton>
                        {{/if}}
                      {{else}}
                        <span class='not-published-yet'>Not published yet</span>
                      {{/if}}
                      {{#if this.shouldShowUnclaimDomainButton}}
                        <BoxelButton
                          @kind='text-only'
                          @size='extra-small'
                          class='unpublish-button unclaim-button'
                          @disabled={{this.isUnclaimDomainButtonDisabled}}
                          {{on
                            'click'
                            (perform this.handleUnclaimCustomSubdomainTask)
                          }}
                          data-test-unclaim-custom-subdomain-button
                        >
                          {{#if
                            this.handleUnclaimCustomSubdomainTask.isRunning
                          }}
                            <LoadingIndicator />
                            Unclaiming…
                          {{else}}
                            Unclaim Site Name
                          {{/if}}
                        </BoxelButton>
                      {{/if}}
                    </div>
                  {{/if}}
                </div>
              {{else}}
                <span class='domain-url'>
                  <span class='url-part'>{{this.getProtocol}}://</span><span
                    class='url-part'
                  >{{this.customSubdomainDisplay}}</span><span
                    class='url-part-bold'
                  >.{{this.customSubdomainBase}}/</span>
                </span>
              {{/if}}
            </div>

            {{#if (not this.isCustomSubdomainSetupVisible)}}
              {{#if this.isClaimedDomainPublished}}
                <BoxelButton
                  @as='anchor'
                  @kind='secondary-light'
                  @size='small'
                  @href={{this.customSubdomainIndexUrl}}
                  @disabled={{this.isUnpublishingAnyRealms}}
                  class='action'
                  target='_blank'
                  rel='noopener noreferrer'
                  data-test-open-custom-subdomain-button
                >
                  <ExternalLink width='16' height='16' class='button-icon' />
                  Open Site
                </BoxelButton>
              {{else if (not this.claimedDomain)}}
                <BoxelButton
                  @kind='secondary-light'
                  @size='small'
                  class='action'
                  {{on 'click' this.openCustomSubdomainSetup}}
                  data-test-custom-subdomain-setup-button
                >
                  <Settings width='16' height='16' class='button-icon' />
                  Set Up
                </BoxelButton>
              {{/if}}
            {{/if}}
            {{#if this.publishErrorForCustomSubdomain}}
              <div
                class='domain-publish-error'
                data-test-domain-publish-error={{this.claimedDomainPublishedUrl}}
              >
                <span
                  class='error-text'
                >{{this.publishErrorForCustomSubdomain}}</span>
              </div>
            {{/if}}
          </div>

          {{#if this.shouldShowCustomSubdomainOverride}}
            {{#let this.customSubdomainOverrideUrl as |overrideUrl|}}
              {{#if overrideUrl}}
                <div class='domain-option'>
                  <input
                    type='checkbox'
                    id='custom-subdomain-override-checkbox'
                    class='domain-checkbox'
                    checked={{this.isCustomSubdomainOverrideSelected}}
                    {{on 'change' this.toggleCustomSubdomainOverride}}
                    data-test-custom-subdomain-override-checkbox
                    disabled={{this.isUnpublishingAnyRealms}}
                  />
                  <label
                    class='option-title'
                    for='custom-subdomain-override-checkbox'
                  >Custom Domain Override</label>
                  <div class='domain-details'>
                    <WithLoadedRealm
                      @realmURL={{this.currentRealmURL}}
                      as |realm|
                    >
                      <RealmURLTooltip @realmURL={{this.currentRealmURL}}>
                        <RealmIcon
                          @realmInfo={{realm.info}}
                          class='realm-icon'
                        />
                      </RealmURLTooltip>
                    </WithLoadedRealm>
                    <div class='domain-url-container'>
                      <span class='domain-url'>{{overrideUrl}}</span>
                      {{#if this.isCustomSubdomainOverridePublished}}
                        <div class='domain-info'>
                          {{#if this.customSubdomainOverrideLastPublishedTime}}
                            <span class='last-published-at'>Published
                              {{this.customSubdomainOverrideLastPublishedTime}}</span>
                          {{/if}}
                          <BoxelButton
                            @kind='text-only'
                            @size='extra-small'
                            @disabled={{this.isUnpublishingRealm overrideUrl}}
                            class='unpublish-button'
                            {{on 'click' (fn @handleUnpublish overrideUrl)}}
                            data-test-unpublish-custom-subdomain-override-button
                          >
                            {{#if (this.isUnpublishingRealm overrideUrl)}}
                              <LoadingIndicator />
                              Unpublishing…
                            {{else}}
                              <Undo2
                                width='11'
                                height='11'
                                class='unpublish-icon'
                              />
                              Unpublish
                            {{/if}}
                          </BoxelButton>
                        </div>
                      {{else}}
                        <span class='not-published-yet'>Not published yet</span>
                      {{/if}}
                    </div>
                  </div>
                  {{#if this.isCustomSubdomainOverridePublished}}
                    <BoxelButton
                      @as='anchor'
                      @kind='secondary-light'
                      @size='small'
                      @href={{overrideUrl}}
                      @disabled={{this.isUnpublishingAnyRealms}}
                      class='action'
                      target='_blank'
                      rel='noopener noreferrer'
                      data-test-open-custom-subdomain-override-button
                    >
                      <ExternalLink
                        width='16'
                        height='16'
                        class='button-icon'
                      />
                      Open Site
                    </BoxelButton>
                  {{/if}}
                  {{#if this.publishErrorForCustomSubdomainOverride}}
                    <div
                      class='domain-publish-error'
                      data-test-domain-publish-error={{overrideUrl}}
                    >
                      <span
                        class='error-text'
                      >{{this.publishErrorForCustomSubdomainOverride}}</span>
                    </div>
                  {{/if}}
                </div>
              {{/if}}
            {{/let}}
          {{/if}}
        </div>
      </:content>

      <:footer>
        {{#if @isOpen}}
          {{#if this.publishingStatuses.length}}
            <div
              class='publish-progress-status'
              data-test-publish-progress-status
            >
              {{#each this.publishingStatuses as |status|}}
                <div
                  class='progress-row'
                  data-test-publish-progress-for={{status.url}}
                >
                  <div class='progress-description'>
                    {{#if this.hasSeveralPublishTargets}}
                      <span class='progress-target'>{{status.host}}</span>
                    {{/if}}
                    {{status.description}}
                  </div>
                  {{#if status.counts}}
                    {{! Named through `aria-label` rather than `@label`, which
                        the shared bar also renders as visible text inside the
                        track — unreadable at this height, and redundant with
                        the description above it. }}
                    <ProgressBar
                      class='progress-bar'
                      aria-label='{{status.phaseLabel}} {{status.url}}'
                      @value={{status.counts.completed}}
                      @max={{status.counts.total}}
                    />
                  {{/if}}
                </div>
              {{/each}}
            </div>
          {{/if}}
          <div class='footer-buttons'>
            <BoxelButton
              @kind='primary'
              @size='tall'
              {{on 'click' (fn @handlePublish this.selectedPublishedRealmURLs)}}
              @disabled={{this.isPublishDisabled}}
              class='publish-button'
              data-test-publish-button
            >
              {{#if this.isPublishing}}
                <LoadingIndicator />
                Publishing…
              {{else}}
                Publish to selected domains
              {{/if}}
            </BoxelButton>
          </div>
        {{/if}}
      </:footer>
    </ModalContainer>

    {{! this is spuriously triggered because of multi-line grid-template-areas below }}
    {{! template-lint-disable no-whitespace-for-layout }}
    <style scoped>
      .publish-realm-modal {
        --horizontal-gap: var(--boxel-sp-xs);
        --stack-card-footer-height: auto;
      }

      .publish-realm-modal > :deep(.boxel-modal__inner) {
        display: flex;
      }

      .publish-realm-modal :deep(.dialog-box__content) {
        display: flex;
        flex-direction: column;
      }

      :deep(.publish-realm) {
        height: 32rem;
      }

      :deep(.dialog-box__header) {
        gap: var(--boxel-sp-xxxs);
      }

      .modal-subtitle {
        font-size: normal var(--boxel-font-sm);
        color: var(--boxel-dark);
      }

      .publish-warning {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-xs);
        margin-bottom: var(--boxel-sp);
        padding: var(--boxel-sp-sm);
        border-radius: var(--boxel-border-radius-lg);
        font-size: var(--boxel-font-size-sm);
      }

      .publish-warning.warning {
        flex-direction: row;
        align-items: flex-start;
        gap: var(--boxel-sp-sm);
        background-color: var(--boxel-warning-200);
        color: var(--boxel-dark);
      }

      .publish-warning-body {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-xs);
        min-width: 0;
        overflow-wrap: anywhere;
      }

      .publish-warning-icon {
        flex-shrink: 0;
      }

      .index-pending-recheck {
        align-self: flex-start;
      }

      .publish-warning.error {
        border: 1px solid var(--boxel-error-200);
        background-color: rgb(from var(--boxel-error-200) r g b / 8%);
        color: var(--boxel-error-200);
      }

      .publish-warning.info {
        border: 1px solid var(--boxel-300);
        background-color: var(--boxel-50);
        color: var(--boxel-500);
        align-items: center;
        gap: var(--boxel-sp-xxs);
      }

      .violation-list {
        list-style: none;
        margin: 0;
        padding: 0;
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-xs);
      }

      .domain-options {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp);
      }

      .domain-option {
        display: grid;
        grid-template-areas:
          'checkbox . title   cancel'
          '.        . details action'
          '.        . error   error';

        grid-template-columns: auto var(--boxel-sp-sm) minmax(0, 1fr) auto;

        align-items: center;
        padding-top: var(--boxel-sp-lg);
        padding-bottom: var(--boxel-sp-xl);
        border: 1px solid transparent;
      }

      .domain-option:not(:last-child) {
        border-bottom: 1px solid var(--boxel-200);
      }

      .cancel {
        grid-area: cancel;
      }

      .domain-checkbox {
        grid-area: checkbox;

        flex-shrink: 0;
      }

      .option-title {
        grid-area: title;

        font: 600 var(--boxel-font);
        color: var(--boxel-dark);
      }

      .domain-details {
        grid-area: details;

        display: flex;
        align-items: center;
        gap: var(--boxel-sp-sm);
        min-width: 0;
        margin-top: var(--boxel-sp);
      }

      .domain-details.full-width {
        grid-column: 3 / -1;
      }

      .realm-icon {
        flex-shrink: 0;
        --boxel-realm-icon-size: 30px;
      }

      .domain-url-container {
        display: flex;
        flex-direction: column;
        min-width: 0;
      }

      .domain-url {
        flex: 1;
        font-size: var(--boxel-font-size-sm);
        overflow-wrap: anywhere;
      }

      .url-part {
        color: var(--boxel-450);
      }

      .url-part-bold {
        color: var(--boxel-dark);
        font-weight: 500;
      }

      .domain-info {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        column-gap: var(--boxel-sp-sm);
      }

      .last-published-at,
      .not-published-yet {
        font: normal var(--boxel-font-xs);
        position: relative;
        padding-left: calc(var(--boxel-sp-xxxs) + 3px);
      }

      .last-published-at {
        color: #00ac00;
      }

      .not-published-yet {
        color: var(--boxel-450);
      }

      .last-published-at::before,
      .not-published-yet::before {
        content: '•';
        position: absolute;
        left: 0;
      }

      .unpublish-button {
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-xxxs);
        --boxel-button-min-height: 0;
      }

      .unpublish-icon {
        flex-shrink: 0;
      }

      .unpublish-button:not(:disabled):hover {
        color: var(--boxel-dark);
      }

      .publish-button {
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-xxxs);
      }

      .action {
        grid-area: action;

        margin: auto 0;
        flex-shrink: 0;
        margin-left: auto;
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-xxxs);
        font-size: var(--boxel-font-size-xs);
        text-decoration: none;
      }

      .action.disabled {
        pointer-events: none;
        opacity: 0.5;
      }

      .domain-option.claiming .action {
        margin-top: calc(var(--boxel-sp-xl) + var(--boxel-sp-xxxs));
      }

      .button-icon {
        flex-shrink: 0;
      }

      .footer-buttons {
        display: flex;
        margin-left: auto;
        gap: var(--horizontal-gap);
      }

      .publish-progress-status {
        display: flex;
        flex-direction: column;
        justify-content: center;
        gap: var(--boxel-sp-xxs);
        /* Take the footer's free width so the bars have a length worth
           reading, while the buttons keep their own. */
        flex: 1;
        max-width: 22rem;
        margin-right: var(--horizontal-gap);
        color: var(--muted-foreground);
        font-size: var(--boxel-font-size-xs);
        line-height: var(--boxel-line-height-xs);
      }

      .progress-row {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-5xs);
      }

      .progress-target {
        font-weight: 600;
      }

      /* A slim rule under the description rather than a full-height labelled
         bar. */
      .progress-bar {
        --boxel-progress-bar-height: 0.5rem;
      }

      .custom-subdomain-setup {
        display: flex;
        flex-direction: column;
        gap: var(--boxel-sp-xxxs);
        width: 100%;
      }

      .custom-subdomain-label {
        font-size: var(--boxel-font-size-xs);
        font-weight: 600;
        color: var(--boxel-dark);
      }

      .custom-subdomain-row {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: var(--boxel-sp-xs);
      }

      .custom-subdomain-row :deep(.container) {
        flex: 1 1 12rem;
        min-width: 0;
      }

      .custom-subdomain-row .claim-custom-subdomain-button {
        flex-shrink: 0;
      }

      .custom-domain-suffix {
        color: var(--boxel-450);
      }

      .custom-subdomain-cancel {
        gap: var(--boxel-sp-xxxs);
        margin-left: auto;
      }

      .domain-publish-error {
        grid-area: error;
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-xxxs);
        margin-top: var(--boxel-sp-xs);
      }

      .domain-publish-error .error-text {
        flex: 1;
        color: var(--boxel-error-200);
        font-size: var(--boxel-font-size-xs);
        font-weight: 500;
      }

      .unlisted-link-error {
        display: flex;
        align-items: center;
        gap: var(--boxel-sp-xs);
      }

      .unlisted-link-error .error-text {
        color: var(--boxel-error-200);
        font-size: var(--boxel-font-size-xs);
        font-weight: 500;
      }

      @container dialog-box (width <= 28rem) {
        .domain-option {
          grid-template-areas:
            'checkbox . title   cancel'
            'details  details details details'
            'action   action  action  action'
            'error    error   error   error';
        }

        .domain-details.full-width {
          grid-column: 1 / -1;
        }

        .action {
          justify-self: start;
          margin: var(--boxel-sp-sm) 0 0;
        }
      }
    </style>
  </template>
}
