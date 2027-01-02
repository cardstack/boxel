import { getContrastColor } from '../../boxel-ui/src/helpers/contrast-color.ts';
import { generateCssVariables } from '../../boxel-ui/src/helpers/generate-css-variables.ts';
import {
  buildCssGroups,
  buildCssVariableName,
  entriesToCssRuleMap,
  type CssRuleMap,
  type CssVariableEntry,
} from '../../boxel-ui/src/helpers/theme-css.ts';
import { googleFontImportsFor } from '../../boxel-ui/src/helpers/theme-fonts.ts';
import {
  extractCardReferenceUrls,
  extractFileReferenceUrls,
} from '../bfm-card-references.ts';
import type { CodeRef } from '../code-ref.ts';
import {
  MAPPED_PACKAGE_PREFIXES,
  PACKAGES_FAKE_ORIGIN,
} from '../host-package-names.ts';
import { internalKeyOf } from '../internal-key.ts';
import {
  computeSkillSetContentToc,
  computeSkillSetInstructions,
  computeTableOfContents,
  injectHeadingAnchors,
  parseMarkdownHeaders,
} from '../markdown-headings.ts';
import { labelForCode } from '../metadata-vocabularies.ts';
import {
  resolveRRIReference,
  type RealmResourceIdentifier,
} from '../realm-identifiers.ts';
import { buildToolFunctionNameFromResolvedRef } from '../tool-function-name.ts';

// The computed fields the base realm writes in JavaScript, implemented here so
// that a card's row can have them without its code being loaded. Each does what
// the `computeVia` of the same field does, and a change to one needs the same
// change to the other; the row-parity tests compare the two.

// What a computed field reads beside the fields of its card or value.
export interface ComputedFieldContext {
  // The display name of the type, as `this.constructor.displayName` gives it.
  displayName: string | null;
  // Where a relative reference resolves from: the id of the card that has the
  // field, or that holds the value that does.
  base: string | undefined;
  // What the realm keeps beside the card's fields. Undefined for a value
  // inside a card.
  meta: Record<string, any> | undefined;
  // The URL a reference names, relative to `base`.
  resolveURL(reference: string, base: string | undefined): URL | undefined;
}

// `self` stands in for the card or value: a field it doesn't have is
// `undefined`, as card-api's getter gives it. Reading a field evaluates it, and
// can make the value depend on a query or on itself, so an implementation reads
// a field only where the original does.
export type BaseComputed = (
  self: any,
  context: ComputedFieldContext,
) => unknown;

const realm = '@cardstack/base/';
const metadataFields = `${realm}file-formats/metadata-fields/`;

const computeds: Record<string, Record<string, BaseComputed>> = {
  [`${realm}card-api/CardDef`]: {
    cardTitle: ({ cardInfo }, { displayName }) =>
      cardInfo.name?.trim()?.length ? cardInfo.name : `Untitled ${displayName}`,
    cardDescription: ({ cardInfo }) => cardInfo.summary,
    cardTheme: ({ cardInfo }) => cardInfo.theme,
    cardThumbnailURL: ({ cardInfo }, { meta }) =>
      cardInfo.cardThumbnailURL ||
      cardInfo.cardThumbnail?.url ||
      thumbnailCaptureURL(meta),
  },
  [`${realm}address/default`]: {
    fullAddress: (address) =>
      [
        address.poBoxNumber ? [`PO Box: ${address.poBoxNumber}`] : [],
        address.addressLine1 ? [address.addressLine1] : [],
        address.addressLine2 ? [address.addressLine2] : [],
        [address.city, address.state, address.postalCode].filter(Boolean),
        address.country?.name ? [address.country.name] : [],
      ]
        .filter((row) => row.length > 0)
        .map((row) => row.join(', '))
        .join(', '),
  },
  [`${realm}commands/search-card-result/SearchCardsResult`]: {
    cardTitle: () => 'Search Results',
  },
  [`${realm}country/Country`]: {
    cardTitle: ({ name }) => name,
  },
  [`${realm}date-range-field/default`]: {
    cardTitle: () => 'Date Range',
  },
  [`${metadataFields}QuantityField`]: {
    display: (self) => {
      if (self.displayText) {
        return self.displayText;
      }
      let { value } = self;
      if (value == null) {
        return '';
      }
      let magnitude =
        Math.abs(value) >= 1000
          ? // The browser that renders for the index has this locale.
            value.toLocaleString('en-US')
          : String(Math.round(value * 1000) / 1000);
      return self.unit ? `${magnitude} ${self.unit}` : magnitude;
    },
  },
  [`${metadataFields}CodedValueField`]: {
    label: ({ scheme, code }) => labelForCode(scheme, code),
  },
  [`${metadataFields}CameraCaptureField`]: {
    cameraName: (self) => {
      let make = self.make?.trim() ?? '';
      let cameraModel = self.cameraModel?.trim() ?? '';
      if (!cameraModel) {
        return make;
      }
      return !make || cameraModel.toLowerCase().startsWith(make.toLowerCase())
        ? cameraModel
        : `${make} ${cameraModel}`;
    },
  },
  [`${metadataFields}GeoLocationField`]: {
    coordinates: (self) => {
      if (self.latitude == null || self.longitude == null) {
        return '';
      }
      let { latitude, longitude } = self;
      let degrees = (value: number, positive: string, negative: string) =>
        `${Math.abs(value).toFixed(4)}° ${value >= 0 ? positive : negative}`;
      return `${degrees(latitude, 'N', 'S')}, ${degrees(longitude, 'E', 'W')}`;
    },
    place: ({ placeName, city, region, country }) =>
      [placeName, city, region, country].filter(Boolean).join(' · '),
  },
  [`${metadataFields}ColorProfileField`]: {
    hasAlphaLabel: ({ hasAlpha }) =>
      hasAlpha == null ? '' : hasAlpha ? 'Yes' : 'No',
  },
  [`${metadataFields}HtmlMetadataField`]: {
    interactivityLabel: ({ isInteractive }) =>
      isInteractive == null
        ? ''
        : isInteractive
          ? 'Interactive'
          : 'Static document',
  },
  [`${realm}markdown-file-def/MarkdownDef`]: markdownReferences(),
  [`${realm}rich-markdown/RichMarkdownField`]: markdownReferences(),
  [`${realm}notification/Notification`]: {
    level: ({ status, priority }) => {
      if (status !== 'needs-attention') {
        return 'info';
      }
      return priority === 'urgent' ? 'urgent' : 'needs-you';
    },
    cardTitle: ({ title }) => title,
  },
  [`${realm}process-card/ProcessCard`]: {
    cardTitle: ({ listingName }) => listingName ?? 'Setup process',
  },
  [`${realm}realm-config/RealmConfig`]: {
    // It names `RealmConfig` itself, whatever class the card is.
    cardTitle: ({ cardInfo }) => {
      let name = cardInfo?.name?.trim();
      return name ? `${name} Config` : 'Untitled Realm Config';
    },
  },
  [`${realm}remix-card/RemixCard`]: {
    cardTitle: ({ listingName }) => listingName ?? 'Remix',
  },
  [`${realm}skill-plus/SkillPlus`]: {
    cardTitle: ({ cardInfo }) => cardInfo?.name ?? 'Untitled Skill',
    cardDescription: ({ cardInfo }) => cardInfo?.summary,
    instructionsWithIds: ({ instructions }) =>
      injectHeadingAnchors(instructions),
    toc: ({ instructions }) => parseMarkdownHeaders(instructions),
  },
  [`${realm}skill-plus/SkillPlusMarkdown`]: {
    instructions: ({ instructionsSource }) => instructionsSource?.content,
    cardTitle: ({ cardInfo, instructionsSource }) =>
      cardInfo?.name ?? instructionsSource?.title ?? 'Untitled Skill',
  },
  [`${realm}skill-reference/SkillReference`]: {
    topicName: (self) =>
      self.alternateTitle || self.skill?.cardInfo?.name || 'Untitled Skill',
    essentials: (self) => {
      let instructions = self.skill?.instructions;
      if (!instructions) {
        return undefined;
      }
      let moreMarkerIndex = instructions.indexOf('<!--more-->');
      return moreMarkerIndex === -1
        ? instructions
        : instructions.substring(0, moreMarkerIndex).trim();
    },
  },
  [`${realm}skill-set/SkillSet`]: {
    cardTitle: ({ cardInfo }) => cardInfo?.name || 'Untitled Skill Set',
    tableOfContents: ({ relatedSkills }) =>
      computeTableOfContents(relatedSkills),
    frontMatterToc: (self) => {
      let count = parseMarkdownHeaders(self.frontMatter).length;
      return self.toc.slice(0, count);
    },
    backMatterToc: (self) => {
      let count = parseMarkdownHeaders(self.backMatter).length;
      return count > 0 ? self.toc.slice(-count) : [];
    },
    contentToc: (self) => computeSkillSetContentToc(self.toc, self),
    instructions: (self) => computeSkillSetInstructions(self),
  },
  [`${realm}brand-guide/default`]: {
    cssVariables: brandGuideCssVariables,
    cardThumbnailURL: (self) => {
      let thumbnailURL =
        self.cardInfo?.cardThumbnail?.url ?? self.cardInfo?.cardThumbnailURL;
      return thumbnailURL?.length
        ? thumbnailURL
        : self.markUsage?.socialMediaProfileIcon;
    },
  },
  [`${realm}spec/Spec`]: {
    isField: ({ specType }) => specType === 'field',
    isCard: ({ specType }) => specType === 'card' || specType === 'app',
    isComponent: ({ specType }) => specType === 'component',
    isFile: ({ specType }) => specType === 'file',
    moduleHref: ({ ref }, { base, resolveURL }) => {
      let module: string | undefined = ref?.module;
      if (!module) {
        return undefined;
      }
      if (MAPPED_PACKAGE_PREFIXES.some((prefix) => module.startsWith(prefix))) {
        return `${PACKAGES_FAKE_ORIGIN}${module}`;
      }
      try {
        return resolveURL(module, base)?.href;
      } catch {
        return undefined;
      }
    },
  },
  [`${realm}structured-theme/default`]: {
    cardTitle: ({ cardInfo }) => cardInfo?.name ?? 'Untitled Theme',
    cssImports: ({
      customCssImports,
      rootVariables,
      darkModeVariables,
      typography,
    }) => [
      ...(customCssImports ?? []),
      ...googleFontImportsFor([
        ...[rootVariables, darkModeVariables].flatMap((variables) => [
          variables?.fontSans,
          variables?.fontSerif,
          variables?.fontMono,
        ]),
        ...typographyVariables(typography)
          .filter(({ name }) => name.endsWith('-font-family'))
          .map(({ value }) => value),
      ]),
    ],
    cssVariables: ({ rootVariables, darkModeVariables, typography }) => {
      let typographyRules = entriesToCssRuleMap(
        typographyVariables(typography),
      );
      return generateCssVariables(
        buildCssGroups([
          {
            selector: ':root',
            rules: mergeRules(themeRules(rootVariables), typographyRules),
          },
          {
            selector: '.dark',
            rules: mergeRules(themeRules(darkModeVariables), typographyRules),
          },
        ]),
      );
    },
  },
  [`${realm}style-reference/default`]: {
    themeName: ({ cardTitle }) => cardTitle,
    cardTitle: (self) =>
      self.cardInfo?.name ?? self.styleName ?? 'Untitled Theme',
    cardDescription: (self) => self.cardInfo?.summary ?? self.visualDNA,
    cardThumbnailURL: (self) =>
      self.cardInfo?.cardThumbnailURL ?? self.wallpaperImages?.[0],
  },
  [`${realm}tag/default`]: {
    cardTitle: ({ name }) => name,
  },
  [`${realm}tool-field/ToolField`]: {
    cardTitle: ({ codeRef }) =>
      codeRef?.module
        ? codeRef.module
            .split('/')
            .pop()
            .split(/[-_]/g)
            .map((word: string) => word.charAt(0).toUpperCase() + word.slice(1))
            .join(' ')
        : 'Untitled Tool',
    functionName: ({ codeRef }, { base }) =>
      codeRef?.module && codeRef.name
        ? buildToolFunctionNameFromResolvedRef({
            module: absoluteModule(codeRef.module, base),
            name: codeRef.name,
          })
        : '',
  },
  [`${realm}zip-file-def/ArchiveEntryField`]: {
    name: ({ path }) => {
      let whole = String(path ?? '');
      return whole.split('/').filter(Boolean).pop() ?? whole;
    },
  },
};

// The field paths each implementation reads, dotted, through links and list
// fields alike, as a formula's `reads` in a resolved definition. A path to a
// compound value stands for every field in it. A test runs each implementation
// and fails when it reads a path that isn't here.
const skillReads = ['cardTitle', 'instructions'].map(
  (name) => `relatedSkills.skill.${name}`,
);
const skillEntryReads = ['topicName', 'inclusionMode', 'essentials'].map(
  (name) => `relatedSkills.${name}`,
);
const themeReads = ['rootVariables', 'darkModeVariables', 'typography'];

const computedReads: Record<string, Record<string, string[]>> = {
  [`${realm}card-api/CardDef`]: {
    cardTitle: ['cardInfo.name'],
    cardDescription: ['cardInfo.summary'],
    cardTheme: ['cardInfo.theme'],
    cardThumbnailURL: [
      'cardInfo.cardThumbnailURL',
      'cardInfo.cardThumbnail.url',
    ],
  },
  [`${realm}address/default`]: {
    fullAddress: [
      'poBoxNumber',
      'addressLine1',
      'addressLine2',
      'city',
      'state',
      'postalCode',
      'country.name',
    ],
  },
  [`${realm}commands/search-card-result/SearchCardsResult`]: { cardTitle: [] },
  [`${realm}country/Country`]: { cardTitle: ['name'] },
  [`${realm}date-range-field/default`]: { cardTitle: [] },
  [`${metadataFields}QuantityField`]: {
    display: ['displayText', 'value', 'unit'],
  },
  [`${metadataFields}CodedValueField`]: { label: ['scheme', 'code'] },
  [`${metadataFields}CameraCaptureField`]: {
    cameraName: ['make', 'cameraModel'],
  },
  [`${metadataFields}GeoLocationField`]: {
    coordinates: ['latitude', 'longitude'],
    place: ['placeName', 'city', 'region', 'country'],
  },
  [`${metadataFields}ColorProfileField`]: { hasAlphaLabel: ['hasAlpha'] },
  [`${metadataFields}HtmlMetadataField`]: {
    interactivityLabel: ['isInteractive'],
  },
  [`${realm}markdown-file-def/MarkdownDef`]: {
    cardReferenceUrls: ['content'],
    fileReferenceUrls: ['content'],
  },
  [`${realm}rich-markdown/RichMarkdownField`]: {
    cardReferenceUrls: ['content'],
    fileReferenceUrls: ['content'],
  },
  [`${realm}notification/Notification`]: {
    level: ['status', 'priority'],
    cardTitle: ['title'],
  },
  [`${realm}process-card/ProcessCard`]: { cardTitle: ['listingName'] },
  [`${realm}realm-config/RealmConfig`]: { cardTitle: ['cardInfo.name'] },
  [`${realm}remix-card/RemixCard`]: { cardTitle: ['listingName'] },
  [`${realm}skill-plus/SkillPlus`]: {
    cardTitle: ['cardInfo.name'],
    cardDescription: ['cardInfo.summary'],
    instructionsWithIds: ['instructions'],
    toc: ['instructions'],
  },
  [`${realm}skill-plus/SkillPlusMarkdown`]: {
    instructions: ['instructionsSource.content'],
    cardTitle: ['cardInfo.name', 'instructionsSource.title'],
  },
  [`${realm}skill-reference/SkillReference`]: {
    topicName: ['alternateTitle', 'skill.cardInfo.name'],
    essentials: ['skill.instructions'],
  },
  [`${realm}skill-set/SkillSet`]: {
    cardTitle: ['cardInfo.name'],
    tableOfContents: [...skillReads, ...skillEntryReads],
    frontMatterToc: ['frontMatter', 'toc'],
    backMatterToc: ['backMatter', 'toc'],
    contentToc: [
      'toc',
      'frontMatter',
      'backMatter',
      ...skillReads,
      ...skillEntryReads,
    ],
    instructions: [
      'frontMatter',
      'backMatter',
      'relatedSkills.contentSummary',
      'relatedSkills.skill.id',
      'relatedSkills.skill.instructions',
      ...skillEntryReads,
    ],
  },
  [`${realm}brand-guide/default`]: {
    cssVariables: [
      ...themeReads,
      'functionalPalette',
      'brandColorPalette',
      'markUsage',
      'brandImageAttachments.name',
      'brandImageAttachments.image.url',
      'customCssVariables',
    ],
    cardThumbnailURL: [
      'cardInfo.cardThumbnail.url',
      'cardInfo.cardThumbnailURL',
      'markUsage.socialMediaProfileIcon',
    ],
  },
  [`${realm}spec/Spec`]: {
    isField: ['specType'],
    isCard: ['specType'],
    isComponent: ['specType'],
    isFile: ['specType'],
    moduleHref: ['ref'],
  },
  [`${realm}structured-theme/default`]: {
    cardTitle: ['cardInfo.name'],
    cssImports: ['customCssImports', ...themeReads],
    cssVariables: themeReads,
  },
  [`${realm}style-reference/default`]: {
    themeName: ['cardTitle'],
    cardTitle: ['cardInfo.name', 'styleName'],
    cardDescription: ['cardInfo.summary', 'visualDNA'],
    cardThumbnailURL: ['cardInfo.cardThumbnailURL', 'wallpaperImages'],
  },
  [`${realm}tag/default`]: { cardTitle: ['name'] },
  [`${realm}tool-field/ToolField`]: {
    cardTitle: ['codeRef'],
    functionName: ['codeRef'],
  },
  [`${realm}zip-file-def/ArchiveEntryField`]: { name: ['path'] },
};

// The implementation of a field that `computedBy`, a class of the base realm,
// computes. Undefined for one that has none.
export function baseComputed(
  computedBy: CodeRef,
  fieldName: string,
): BaseComputed | undefined {
  return ofField(computeds, computedBy, fieldName);
}

// The field paths that implementation reads. Undefined for a field that has
// none.
export function baseComputedReads(
  computedBy: CodeRef,
  fieldName: string,
): string[] | undefined {
  return ofField(computedReads, computedBy, fieldName);
}

function ofField<T>(
  from: Record<string, Record<string, T>>,
  computedBy: CodeRef,
  fieldName: string,
): T | undefined {
  let key = internalKeyOf(computedBy);
  return Object.hasOwn(from, key) && Object.hasOwn(from[key], fieldName)
    ? from[key][fieldName]
    : undefined;
}

// The URL of the capture the card's type marks as its thumbnail. The realm
// lists the captures a card has in its metadata.
function thumbnailCaptureURL(
  meta: ComputedFieldContext['meta'],
): string | undefined {
  let captures: { url?: string; useAsThumbnail?: boolean }[] = Object.values(
    meta?.captures ?? {},
  );
  return captures.find(({ useAsThumbnail }) => useAsThumbnail)?.url;
}

function markdownReferences(): Record<string, BaseComputed> {
  return {
    cardReferenceUrls: ({ content }, { base }) =>
      content ? extractCardReferenceUrls(content, base ?? '') : [],
    fileReferenceUrls: ({ content }, { base }) =>
      content ? extractFileReferenceUrls(content, base ?? '') : [],
  };
}

function absoluteModule(module: string, base: string | undefined): string {
  try {
    return resolveRRIReference(
      module,
      base as RealmResourceIdentifier | undefined,
    );
  } catch {
    return module;
  }
}

// How a card or compound value gives its own `getFields`, without card-api.
const GET_FIELDS = Symbol.for('cardstack.getFields');

// The fields of each compound value that CSS variables are written from, in the
// order its class declares them, which is the order the browser writes them in.
// A stored definition doesn't keep it: Postgres orders the keys of a `jsonb`
// object itself.
export const themeTypographyFields = [
  'heading',
  'sectionHeading',
  'subheading',
  'body',
  'caption',
  'label',
  'eyebrow',
];
export const typographyFields = [
  'fontFamily',
  'fontSize',
  'fontWeight',
  'lineHeight',
  'letterSpacing',
  'sampleText',
];
export const brandFunctionalPaletteFields = [
  'primary',
  'secondary',
  'accent',
  'light',
  'dark',
];
export const brandLogoFields = [
  'primaryMarkClearanceRatio',
  'primaryMarkMinHeight',
  'primaryMark1',
  'primaryMark2',
  'primaryMarkGreyscale1',
  'primaryMarkGreyscale2',
  'secondaryMarkClearanceRatio',
  'secondaryMarkMinHeight',
  'secondaryMark1',
  'secondaryMark2',
  'secondaryMarkGreyscale1',
  'secondaryMarkGreyscale2',
  'socialMediaProfileIcon',
];

// The fields of a compound value that aren't computed, with their values, as
// card-api's `getFields` names them. Empty for a value that isn't compound.
// Those a subclass adds come before the `declared` ones, as they do there. The
// order among them isn't known, nor that the subclass declares one again.
function storedEntries(
  value: any,
  declared: readonly string[] = [],
): [string, any][] {
  return Object.keys(value?.[GET_FIELDS]?.(value) ?? {})
    .sort((a, b) => declared.indexOf(a) - declared.indexOf(b))
    .map((name) => [name, value[name]]);
}

// `ThemeVarField.cssRuleMap` in `packages/base/structured-theme-variables.gts`.
function themeRules(variables: object | undefined): CssRuleMap {
  return entriesToCssRuleMap(
    storedEntries(variables)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, value]) => ({ name: buildCssVariableName(name), value })),
  );
}

// `ThemeTypographyField.cssVariableFields` in the same module.
function typographyVariables(
  typography: object | undefined,
): (CssVariableEntry & { name: string })[] {
  return storedEntries(typography, themeTypographyFields).flatMap(
    ([slot, style]) =>
      storedEntries(style, typographyFields)
        .filter(([name, value]) => value && name !== 'sampleText')
        .map(([name, value]) => ({
          name: buildCssVariableName(
            `${slot}${name.charAt(0).toUpperCase()}${name.slice(1)}`,
            { prefix: 'theme' },
          ),
          value,
        })),
  );
}

// `mergeRuleMaps` in `packages/base/structured-theme.gts`.
function mergeRules(...maps: CssRuleMap[]): CssRuleMap {
  return new Map(maps.flatMap((map) => [...map]));
}

const sharedBrandVarsMap: Record<string, string> = {
  '--primary': '--brand-primary',
  '--secondary': '--brand-secondary',
  '--accent': '--brand-accent',
};
const rootToBrandVariableMapping: Record<string, string> = {
  '--background': '--brand-light',
  '--foreground': '--brand-dark',
  ...sharedBrandVarsMap,
};
const darkToBrandVariableMapping: Record<string, string> = {
  '--background': '--brand-dark',
  '--foreground': '--brand-light',
  ...sharedBrandVarsMap,
};

// `BrandGuide.cssVariables` in `packages/base/brand-guide.gts`.
function brandGuideCssVariables(self: any): string {
  let brandRules = brandRuleMap(self);
  let darkBrandRules = brandRuleMap(self, { darkMode: true });
  let markMap = brandRulesOf(self.markUsage, brandLogoFields);
  let toUrlValue = (url?: string) => (url ? `url(${url})` : undefined);
  let aliases = (dark: boolean) =>
    new Map(
      [
        ['--brand-primary-mark', 'primary-mark'],
        ['--brand-secondary-mark', 'secondary-mark'],
        ['--brand-primary-mark-greyscale', 'primary-mark-greyscale'],
        ['--brand-secondary-mark-greyscale', 'secondary-mark-greyscale'],
      ]
        .map(([alias, mark]) => [
          alias,
          toUrlValue(
            (dark ? markMap.get(`--brand-${mark}-2`) : undefined) ??
              markMap.get(`--brand-${mark}-1`),
          ),
        ])
        .concat([
          [
            '--brand-social-media-profile-icon',
            toUrlValue(markMap.get('--brand-social-media-profile-icon')),
          ],
        ])
        .filter(([, v]) => v) as [string, string][],
    );
  let rootRules = mergeRuleMaps(
    calculatedBrandRules(self),
    brandRules,
    aliases(false),
  );
  let darkRules = mergeRuleMaps(
    calculatedBrandRules(self, { darkMode: true }),
    darkBrandRules,
    aliases(true),
  );
  return generateCssVariables(
    buildCssGroups([
      { selector: ':root', rules: rootRules },
      { selector: '.dark', rules: darkRules },
    ]),
  );
}

// `cssRuleMap` of `BrandFunctionalPalette` and of `BrandLogo`.
function brandRulesOf(
  value: object | undefined,
  declared: readonly string[],
): CssRuleMap {
  return entriesToCssRuleMap(
    storedEntries(value, declared).map(([name, entry]) => ({
      name: buildCssVariableName(name, { prefix: 'brand' }),
      value: entry,
    })),
  );
}

// `BrandGuide.appendRules`.
function appendRules(source: CssRuleMap | undefined, target: CssRuleMap): void {
  for (let [name, value] of source ?? []) {
    if (name && value && !target.has(name)) {
      target.set(name, value);
    }
  }
}

// `BrandGuide.calculateBrandRuleMap`.
function brandRuleMap(
  self: any,
  opts?: { darkMode: true },
): CssRuleMap | undefined {
  let brandRules: CssRuleMap = new Map();
  appendRules(
    brandRulesOf(self.functionalPalette, brandFunctionalPaletteFields),
    brandRules,
  );
  if (self.brandColorPalette?.length) {
    for (let [name, value] of entriesToCssRuleMap(self.brandColorPalette)) {
      if (name && value) {
        brandRules.set(buildCssVariableName(name), value);
      }
    }
  }
  appendRules(
    entriesToCssRuleMap(typographyVariables(self.typography)),
    brandRules,
  );
  for (let [name, value] of brandRulesOf(self.markUsage, brandLogoFields)) {
    if (name && value && !brandRules.has(name) && !/-(1|2)$/.test(name)) {
      brandRules.set(name, value);
    }
  }
  for (let item of self.brandImageAttachments ?? []) {
    let name = item.name?.trim();
    let url = item.image?.url;
    if (!name || !url) continue;
    let varName = buildCssVariableName(name);
    if (!brandRules.has(varName)) brandRules.set(varName, `url(${url})`);
  }
  for (let entry of self.customCssVariables ?? []) {
    let name = entry.name?.trim();
    let value = (
      opts?.darkMode ? entry.darkValue?.trim() || entry.value : entry.value
    )?.trim();
    if (!name || !value) continue;
    let varName = buildCssVariableName(name);
    if (!brandRules.has(varName)) brandRules.set(varName, value);
  }
  return brandRules.size ? brandRules : undefined;
}

// `BrandGuide.calculatedRules`.
function calculatedBrandRules(
  self: any,
  opts?: { darkMode: true },
): CssRuleMap | undefined {
  let rootRules = themeRules(
    opts?.darkMode ? self.darkModeVariables : self.rootVariables,
  );
  let functionalRules = brandRulesOf(
    self.functionalPalette,
    brandFunctionalPaletteFields,
  );
  let combinedRules: CssRuleMap = new Map(rootRules);
  let variablesMap = opts?.darkMode
    ? darkToBrandVariableMapping
    : rootToBrandVariableMapping;
  for (let [rootName, brandName] of Object.entries(variablesMap)) {
    let calculatedValue =
      rootRules.get(rootName) ?? functionalRules.get(brandName);
    if (!calculatedValue) {
      continue;
    }
    combinedRules.set(rootName, calculatedValue);
    if (['--primary', '--secondary', '--accent'].includes(rootName)) {
      let fgName = `${rootName}-foreground`;
      let fgValue =
        rootRules.get(fgName) ||
        getContrastColor(calculatedValue, '#000000', '#ffffff', {
          isSmallText: true,
        });
      if (fgValue) {
        combinedRules.set(fgName, fgValue);
      }
    }
  }
  let fontSans =
    rootRules.get('--font-sans') ?? self.typography?.body?.fontFamily;
  if (fontSans) {
    combinedRules.set('--font-sans', fontSans);
  }
  return combinedRules.size ? combinedRules : undefined;
}

// `mergeRuleMaps` in `packages/base/structured-theme.gts`.
function mergeRuleMaps(
  ...maps: (CssRuleMap | undefined)[]
): CssRuleMap | undefined {
  let combined: CssRuleMap | undefined;
  for (let map of maps) {
    if (!map?.size) {
      continue;
    }
    if (!combined) {
      combined = new Map(map);
      continue;
    }
    for (let [name, value] of map) {
      if (name && value) {
        combined.set(name, value);
      }
    }
  }
  return combined;
}
