import { CardDef, FieldDef } from '@cardstack/base/card-api';
import BooleanField from '@cardstack/base/boolean';
import DateTimeField from '@cardstack/base/datetime';
import NumberField from '@cardstack/base/number';
import StringField from '@cardstack/base/string';
import { Theme } from '@cardstack/base/theme';
import { BrandGuide } from './brand-guide';
import { Organization } from './organization';
import { TaxPolicy } from './tax-policy';

export class AddressSnippetField extends FieldDef {
  <schema>
    country: contains<StringField> = "US";
    region:  contains<StringField> = "";
  </schema>
}

export class BillingPrefsField extends FieldDef {
  <schema>
    currency:     contains<StringField> = "USD";
    termsDays:    contains<NumberField> = 30;
    slackEnabled: contains<BooleanField> = false;
    address:      contains<AddressSnippetField>;
  </schema>
}

export class RateLimitField extends FieldDef {
  <schema>
    burst:     contains<NumberField> = 20;
    perMinute: contains<NumberField> = 60;
  </schema>
}

export class BillingQuote extends CardDef {
  static displayName = 'Billing Quote';

  <schema>
    title:     contains<StringField> searchable;
    planTier:  contains<StringField> searchable = "starter";
    seatCount: contains<NumberField> = 5;

    billing: contains<BillingPrefsField> = {
      currency: "USD",
      slackEnabled: true,
      address: { country: "US" },
    };
    defaultTiers: containsMany<RateLimitField> = [
      { burst: 20, perMinute: 60 },
      { burst: 100, perMinute: 300 },
    ];

    allowedDomains: containsMany<StringField> = [];
    featureFlags:   containsMap<StringField, BooleanField> = false;
    roleQuotas:     containsMap<StringField, NumberField> = 100;
    apiLimits:      containsMap<StringField, RateLimitField> = { burst: 20, perMinute: 60 };

    slug: contains<StringField> searchable =
      LOWER(SUBSTITUTE(TRIM(title), " ", "-"));

    createdBy: contains<StringField> onCreate actor();
    createdAt: contains<DateTimeField> onCreate NOW();
    expiresAt: contains<DateTimeField> onCreate DATEADD(NOW(), billing.termsDays, "days");

    theme: linksTo<Theme> onCreate
      query BrandGuide { filter: { eq: { isDefault: true } }, page: { size: 1 } }
      | .[0].theme;

    issuer: linksTo<Organization> onCreate
      query Organization { filter: { eq: { isDefault: true } }, page: { size: 1 } }
      | .[0];

    taxRate: contains<NumberField> onCreate (
      query TaxPolicy { filter: { eq: { active: true } }, page: { size: 1 } }
      | .[0].rate // 0.08
    );

    isBetaEnabled: contains<BooleanField> computeVia featureFlags["beta"];
    quotaForRole:  contains<NumberField> computeVia(role: StringField) => roleQuotas[role];

    op grantRoleQuota(role: StringField, quota: NumberField = 250) {
      assert(NOT(ISBLANK(TRIM(params("role")))), "Role is required");
      assert(params("quota") >= 0, "Quota must be non-negative");
      roleQuotas[params("role")] = params("quota");
    }
  </schema>
}
