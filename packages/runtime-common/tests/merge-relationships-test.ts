import {
  applyPatchedRelationships,
  mergeRelationships,
} from '../merge-relationships.ts';
import type { SharedTests } from '../helpers/index.ts';

const storedFriends = {
  'friends.0': { links: { self: './jade' } },
  'friends.1': { links: { self: './hassan' } },
};

const tests = Object.freeze({
  'an empty relationship replaces a stored linksToMany': async (assert) => {
    assert.deepEqual(
      mergeRelationships(storedFriends, {
        friends: { links: { self: null } },
      }),
      { friends: { links: { self: null } } },
      '{ links: { self: null } }',
    );
    assert.deepEqual(
      mergeRelationships(storedFriends, { friends: { data: [] } }),
      { friends: { links: { self: null } } },
      '{ data: [] }',
    );
    assert.deepEqual(
      mergeRelationships(storedFriends, { friends: [] }),
      { friends: { links: { self: null } } },
      'an empty array',
    );
  },

  'an indexed member or a query-backed relationship is left as it is': async (
    assert,
  ) => {
    assert.deepEqual(
      mergeRelationships(storedFriends, { 'friends.0': { data: [] } }),
      { 'friends.0': { data: [] } },
      'an indexed member',
    );
    let matches = {
      links: { self: null, search: 'http://test-realm/_search?q=x' },
      data: [],
      meta: { total: 0 },
    };
    assert.deepEqual(
      mergeRelationships({}, { matches }),
      { matches },
      'a query-backed relationship',
    );
  },

  'a cleared linksTo replaces the stored link whole': async (assert) => {
    assert.deepEqual(
      mergeRelationships(
        {
          friend: {
            links: { self: './jade' },
            data: { type: 'card', id: 'http://test-realm/jade' },
          },
        },
        { friend: { links: { self: null } } },
      ),
      { friend: { links: { self: null } } },
    );
  },

  'a list replaces a stored linksToMany': async (assert) => {
    assert.deepEqual(
      mergeRelationships(storedFriends, {
        friends: [{ links: { self: './mango' } }],
      }),
      { 'friends.0': { links: { self: './mango' } } },
      'an array of relationships',
    );
    let data = [{ type: 'card', id: 'http://test-realm/mango' }];
    assert.deepEqual(
      mergeRelationships(storedFriends, { friends: { data } }),
      { friends: { data } },
      '{ data: [...] }',
    );
  },

  'a field that changed between linksTo and linksToMany takes its new shape':
    async (assert) => {
      assert.deepEqual(
        mergeRelationships(
          { 'pet.0': { links: { self: './mango' } } },
          { pet: { links: { self: './rex' } } },
        ),
        { pet: { links: { self: './rex' } } },
        'linksToMany to linksTo',
      );
      assert.deepEqual(
        mergeRelationships(
          { pet: { links: { self: './mango' } } },
          { 'pet.0': { links: { self: './rex' } } },
        ),
        { 'pet.0': { links: { self: './rex' } } },
        'linksTo to linksToMany',
      );
    },

  'a linksTo named only by a local id keeps the stored link': async (
    assert,
  ) => {
    let localLink = { data: { type: 'card', lid: 'local-id-1' } };
    assert.deepEqual(
      mergeRelationships(
        { friend: { links: { self: './jade' } } },
        { friend: localLink },
      ),
      { friend: { links: { self: './jade' } } },
      'a stored link',
    );
    assert.deepEqual(
      mergeRelationships({}, { friend: localLink }),
      { friend: localLink },
      'no stored link',
    );
    assert.deepEqual(
      mergeRelationships(storedFriends, { 'friends.0': localLink }),
      { 'friends.0': localLink },
      'a list is replaced whole',
    );
  },

  'a relationship the patch leaves out is kept': async (assert) => {
    assert.deepEqual(
      mergeRelationships(
        { ...storedFriends, friend: { links: { self: './jade' } } },
        { friend: { links: { self: null } } },
      ),
      { ...storedFriends, friend: { links: { self: null } } },
    );
  },

  'a replaced containsMany array drops the item links the patch leaves out':
    async (assert) => {
      let stored = {
        owner: { links: { self: './jade' } },
        'rules.0.instance': { links: { self: './home' } },
        'rules.1.instance': { links: { self: './about' } },
        'rules.2.instance': { links: { self: './contact' } },
      };
      assert.deepEqual(
        mergeRelationships(
          stored,
          { 'rules.1.instance': { links: { self: './contact' } } },
          { rules: [{ path: '/about' }, { path: '/contact' }] },
        ),
        {
          owner: { links: { self: './jade' } },
          'rules.1.instance': { links: { self: './contact' } },
        },
        'a link at a position an unlinked item moved to, and one past the end',
      );
      assert.deepEqual(
        mergeRelationships(stored, undefined, { rules: [{ path: '/about' }] }),
        { owner: { links: { self: './jade' } } },
        'a patch with no relationships at all',
      );
      assert.deepEqual(
        mergeRelationships(
          { 'rules.0.instance': { links: { self: './home' } } },
          undefined,
          { rules: [] },
        ),
        {},
        'an emptied array, when the card has no other relationship',
      );
      assert.deepEqual(
        mergeRelationships(stored, {}, { rules: null }),
        { owner: { links: { self: './jade' } } },
        'an array set to null',
      );
    },

  'a replaced containsMany array drops item links at any depth': async (
    assert,
  ) => {
    assert.deepEqual(
      mergeRelationships(
        {
          'rules.3.routes.0.instance': { links: { self: './home' } },
          'rules.0.editors.0': { links: { self: './jade' } },
          'rules.0.editors.1': { links: { self: './hassan' } },
          'site.rules.0.instance': { links: { self: './home' } },
          'site.owner': { links: { self: './jade' } },
        },
        { 'rules.0.editors.0': { links: { self: './mango' } } },
        { rules: [{ path: '/' }], site: { rules: [{ path: '/' }] } },
      ),
      {
        'rules.0.editors.0': { links: { self: './mango' } },
        'site.owner': { links: { self: './jade' } },
      },
    );
    assert.deepEqual(
      mergeRelationships(
        {
          'rules.0.editors.0': { links: { self: './jade' } },
          'rules.0.editors.1': { links: { self: './hassan' } },
        },
        undefined,
        { rules: [{ path: '/' }] },
      ),
      {},
      'a linksToMany in an item, left out',
    );
  },

  'an item link the patch names is merged as any other': async (assert) => {
    let attributes = { rules: [{ path: '/' }, { path: '/about' }] };
    assert.deepEqual(
      mergeRelationships(
        {
          'rules.0.instance': { links: { self: './home' } },
          'rules.1.instance': { links: { self: './about' } },
        },
        {
          'rules.0.instance': { links: { self: './home' } },
          'rules.1.instance': { links: { self: null } },
        },
        attributes,
      ),
      {
        'rules.0.instance': { links: { self: './home' } },
        'rules.1.instance': { links: { self: null } },
      },
      'a link that is the same, and one the patch clears',
    );
    let localLink = { data: { type: 'card', lid: 'local-id-1' } };
    assert.deepEqual(
      mergeRelationships(
        { 'rules.0.instance': { links: { self: './home' } } },
        { 'rules.0.instance': localLink },
        attributes,
      ),
      { 'rules.0.instance': { links: { self: './home' } } },
      'a link named only by a local id keeps the stored link',
    );
  },

  'item links of an array the patch does not replace are kept': async (
    assert,
  ) => {
    let stored = {
      'friends.0': { links: { self: './jade' } },
      'friends.1': { links: { self: './hassan' } },
      'rules.0.instance': { links: { self: './home' } },
      'rules.1.instance': { links: { self: './about' } },
      'site.rules.0.instance': { links: { self: './home' } },
    };
    assert.deepEqual(
      mergeRelationships(stored, undefined, {
        title: 'Kitchen',
        tags: ['a', 'b'],
        friends: [],
        site: { name: 'Kitchen' },
      }),
      stored,
      'a patch of other attributes',
    );
    assert.deepEqual(
      mergeRelationships(stored, {
        'rules.1.instance': { links: { self: null } },
      }),
      { ...stored, 'rules.1.instance': { links: { self: null } } },
      'a patch of relationships alone',
    );
  },

  'a patch that leaves no link removes the relationships whole': async (
    assert,
  ) => {
    let resource: Parameters<typeof applyPatchedRelationships>[0] = {
      relationships: {
        'rules.0.instance': { links: { self: './home' } },
      },
    };
    applyPatchedRelationships(resource, {
      attributes: { rules: [{ path: '/moved' }] },
    });
    assert.false(
      'relationships' in resource,
      'no empty relationships object is left',
    );

    let untouched: Parameters<typeof applyPatchedRelationships>[0] = {};
    applyPatchedRelationships(untouched, { attributes: { title: 'x' } });
    assert.deepEqual(untouched, {}, 'a card with no links gets none');
  },
} as SharedTests<{}>);

export default tests;
