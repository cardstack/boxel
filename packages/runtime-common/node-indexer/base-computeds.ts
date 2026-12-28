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
import { internalKeyOf } from '../internal-key.ts';
import {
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
  [`${realm}cards-grid/CardsGrid`]: {
    realmName: (_self, { meta }) => meta?.realmInfo?.name,
    cardTitle: ({ realmName }) => realmName,
  },
  [`${realm}workspace/Workspace`]: {
    realmName: (_self, { meta }) => meta?.realmInfo?.name,
    cardTitle: ({ realmName }) => realmName,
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
  [`${realm}skill-set/SkillSet`]: {
    cardTitle: ({ cardInfo }) => cardInfo?.name || 'Untitled Skill Set',
  },
  [`${realm}spec/Spec`]: {
    isField: ({ specType }) => specType === 'field',
    isCard: ({ specType }) => specType === 'card' || specType === 'app',
    isComponent: ({ specType }) => specType === 'component',
    isFile: ({ specType }) => specType === 'file',
    moduleHref: ({ ref }, { base, resolveURL }) => {
      if (!ref?.module) {
        return undefined;
      }
      try {
        return resolveURL(ref.module, base)?.href;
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

// The implementation of a field that `computedBy`, a class of the base realm,
// computes. Undefined for one that has none.
export function baseComputed(
  computedBy: CodeRef,
  fieldName: string,
): BaseComputed | undefined {
  let key = internalKeyOf(computedBy);
  return Object.hasOwn(computeds, key) &&
    Object.hasOwn(computeds[key], fieldName)
    ? computeds[key][fieldName]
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

// The fields of a compound value that aren't computed, with their values, as
// card-api's `getFields` names them. Empty for a value that isn't compound.
function storedEntries(value: any): [string, any][] {
  return Object.keys(value?.[GET_FIELDS]?.(value) ?? {}).map((name) => [
    name,
    value[name],
  ]);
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
  return storedEntries(typography).flatMap(([slot, style]) =>
    storedEntries(style)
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
