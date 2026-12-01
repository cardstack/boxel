import { describe, it, expect } from 'vitest';
import {
  lintCommandFor,
  missingDefinitionHint,
} from '../../src/lib/missing-definition.ts';

describe('the hint for a card type with no definition', () => {
  const realm = 'https://realms.example.test/user/workspace/';

  it("names a module in the realm by its file's path there", () => {
    expect(lintCommandFor(`${realm}services/snow`, realm)).toBe(
      `boxel lint services/snow.gts --realm ${realm}`,
    );
    expect(lintCommandFor(`${realm}snow.ts`, realm)).toBe(
      `boxel lint snow.ts --realm ${realm}`,
    );
  });

  it('matches a realm named without its trailing slash', () => {
    expect(
      lintCommandFor(
        `${realm}snow`,
        'https://realms.example.test/user/workspace',
      ),
    ).toBe(
      'boxel lint snow.gts --realm https://realms.example.test/user/workspace',
    );
  });

  it("leaves a placeholder for a module outside the realm, or one it doesn't know", () => {
    expect(lintCommandFor('https://elsewhere.test/snow', realm)).toBe(
      `boxel lint <module file> --realm ${realm}`,
    );
    expect(lintCommandFor(undefined, realm)).toBe(
      `boxel lint <module file> --realm ${realm}`,
    );
  });

  it('says a refused declaration makes the module fail, and how to see it', () => {
    let hint = missingDefinitionHint(`${realm}snow`, realm);
    expect(hint).toContain('label over 80 characters');
    expect(hint).toContain(`\`boxel lint snow.gts --realm ${realm}\``);
  });
});
