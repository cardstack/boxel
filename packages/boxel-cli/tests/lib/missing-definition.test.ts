import { describe, it, expect } from 'vitest';
import {
  lintCommandFor,
  missingDefinitionHint,
} from '../../src/lib/missing-definition.ts';
import { shellWord } from '../../src/lib/shell-word.ts';

describe('the hint for a card type with no definition', () => {
  const realm = 'https://realms.example.test/user/workspace/';

  it("lints a module named with its extension alone, by its file's path in the realm", () => {
    expect(lintCommandFor(`${realm}services/snow.gts`, realm)).toBe(
      `boxel lint services/snow.gts --realm ${realm}`,
    );
    expect(lintCommandFor(`${realm}snow.ts`, realm)).toBe(
      `boxel lint snow.ts --realm ${realm}`,
    );
    expect(
      lintCommandFor(
        `${realm}snow.gts`,
        'https://realms.example.test/user/workspace',
      ),
    ).toBe(
      'boxel lint snow.gts --realm https://realms.example.test/user/workspace',
    );
  });

  it("lints the whole realm for a module named without its extension, outside the realm, or that isn't known", () => {
    expect(lintCommandFor(`${realm}snow`, realm)).toBe(
      `boxel lint --realm ${realm}`,
    );
    expect(lintCommandFor('https://elsewhere.test/snow.gts', realm)).toBe(
      `boxel lint --realm ${realm}`,
    );
    expect(lintCommandFor(undefined, realm)).toBe(
      `boxel lint --realm ${realm}`,
    );
  });

  it('says a refused declaration makes the module fail, and how to see it', () => {
    let hint = missingDefinitionHint(`${realm}snow.gts`, realm);
    expect(hint).toContain('label over 80 characters');
    expect(hint).toContain(`\`boxel lint snow.gts --realm ${realm}\``);
  });
});

describe('a value suggested as one word of a shell command', () => {
  it('is left as it is when a shell reads nothing in it specially', () => {
    expect(shellWord('snow-model')).toBe('snow-model');
    expect(shellWord('@user/realm')).toBe('@user/realm');
  });

  it('is single-quoted otherwise, so a shell reads every character literally', () => {
    expect(shellWord('my key')).toBe("'my key'");
    expect(shellWord('snow! "b" $c `d` \\e')).toBe(`'snow! "b" $c \`d\` \\e'`);
    expect(shellWord("it's")).toBe(`'it'\\''s'`);
  });
});
