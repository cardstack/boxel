import { mergeRelationships } from '../merge-relationships.ts';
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

  'a link of an item past the end of a replaced array goes': async (assert) => {
    let stored = {
      'rules.0.instance': { links: { self: './jade' } },
      'rules.1.instance': { links: { self: './hassan' } },
      'rules.1.routes.0.instance': { links: { self: './mango' } },
      friend: { links: { self: './jade' } },
    };
    assert.deepEqual(
      mergeRelationships(stored, undefined, { rules: [{ path: '/' }] }),
      {
        'rules.0.instance': { links: { self: './jade' } },
        friend: { links: { self: './jade' } },
      },
      'the links of the removed item go, its child routes included',
    );
    assert.deepEqual(
      mergeRelationships(stored, undefined, {
        rules: [{ path: '/' }, { path: '/b', routes: [] }],
      }),
      {
        'rules.0.instance': { links: { self: './jade' } },
        'rules.1.instance': { links: { self: './hassan' } },
        friend: { links: { self: './jade' } },
      },
      'an array inside an item is measured too',
    );
    assert.deepEqual(
      mergeRelationships(stored, undefined, { rules: null }),
      { friend: { links: { self: './jade' } } },
      'a containsMany set to null has no items',
    );
    assert.deepEqual(
      mergeRelationships(
        stored,
        { 'rules.1.instance': { links: { self: './kiwi' } } },
        { rules: [{ path: '/' }] },
      ),
      {
        'rules.0.instance': { links: { self: './jade' } },
        'rules.1.instance': { links: { self: './kiwi' } },
        friend: { links: { self: './jade' } },
      },
      'a link the patch names is kept',
    );
  },

  'the links of the items a replaced array still has are kept': async (
    assert,
  ) => {
    let stored = {
      'contacts.0.company': { links: { self: './acme' } },
      'contacts.1.company': { links: { self: './globex' } },
    };
    assert.deepEqual(
      mergeRelationships(stored, undefined, {
        contacts: [{ phone: '1' }, { phone: '2' }],
      }),
      stored,
      'an item edited in place keeps its link',
    );
    assert.deepEqual(
      mergeRelationships({ ...storedFriends }, undefined, {
        title: 'x',
        address: { street: 'Main' },
      }),
      storedFriends,
      'a patch that replaces no array keeps every link',
    );
  },
} as SharedTests<{}>);

export default tests;
