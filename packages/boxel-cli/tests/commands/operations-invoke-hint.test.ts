import { describe, it, expect } from 'vitest';
import { invokeOperation } from '../../src/commands/operations.ts';
import type { ProfileManager } from '../../src/lib/profile-manager.ts';

// `boxel operations invoke` adds a hint to a refusal that reads as "no such
// type or operation", since a type whose module fails to load has no
// definition in its realm.

const REALM = 'https://realms.example.test/user/workspace/';

function refusing(errors: unknown[], status = 404): ProfileManager {
  return {
    getActiveProfile: () => ({}),
    realmUrlFor: async () => REALM,
    authedRealmFetch: async () =>
      new Response(JSON.stringify({ errors }), { status }),
  } as unknown as ProfileManager;
}

describe('boxel operations invoke: a refusal for a type with no definition', () => {
  it('points a type target-not-found at boxel lint for its module', async () => {
    let result = await invokeOperation(`${REALM}snow.gts#Snow`, 'forecast', {
      profileManager: refusing([
        { code: 'target-not-found', detail: 'no definition for …' },
      ]),
    });
    expect(result.status).toBe(404);
    expect(result.hint).toMatch(
      /^If https:\/\/\S+snow\.gts#Snow and forecast are spelled right, the card type may have no definition/,
    );
    expect(result.hint).toContain(`boxel lint snow.gts --realm ${REALM}`);
  });

  it("points a card's unknown-operation at boxel lint for its type's module", async () => {
    let result = await invokeOperation(`${REALM}Snow/1`, 'forecast', {
      profileManager: refusing([
        { code: 'unknown-operation', detail: 'there is no operation …' },
      ]),
    });
    expect(result.hint).toContain(`\`boxel lint --realm ${REALM}\``);
  });

  it('adds nothing to any other refusal', async () => {
    let result = await invokeOperation(`${REALM}Snow/1`, 'forecast', {
      profileManager: refusing(
        [{ code: 'interactive-use-not-approved', detail: '…' }],
        403,
      ),
    });
    expect(result.hint).toBeUndefined();
    // A type's own unknown-operation is a type the realm has a definition
    // for, without that operation.
    let onType = await invokeOperation(`${REALM}snow#Snow`, 'forecast', {
      profileManager: refusing([{ code: 'unknown-operation' }]),
    });
    expect(onType.hint).toBeUndefined();
  });
});
