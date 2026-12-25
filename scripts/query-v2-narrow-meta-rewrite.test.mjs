/* global console */
import assert from 'node:assert/strict';
import {
  tryRewriteSqlToCardMeta,
  tryRewriteSqlToCardMetaWithValues,
} from '../packages/runtime-common/query-engine/narrow-meta-rewrite.ts';

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  PASS ${name}`);
}

console.log('Query V2 narrow-meta-rewrite tests:');

test('rewrites default entryType=all count with hotDoc _isCardInstanceFile IS NULL', () => {
  let sql = `SELECT COUNT(*) AS total FROM (SELECT 1 FROM boxel_index AS i WHERE (i.is_deleted = FALSE OR i.is_deleted IS NULL) AND i.realm_url = $1 AND i.type = 'instance' AND (CASE WHEN (search_keys ? '$doc') OR jsonb_typeof(search_keys #> '{"_isCardInstanceFile"}') = 'object' THEN search_doc ELSE search_keys END) ->> '_isCardInstanceFile' IS NULL) AS entries`;
  let out = tryRewriteSqlToCardMeta(sql);
  assert.ok(out, 'should rewrite');
  assert.ok(out.includes('FROM card_meta AS i'));
  assert.ok(out.includes('(i.is_card_instance_file = FALSE)'));
  assert.ok(!out.includes('search_doc'));
  assert.ok(!out.includes('search_keys'));
});

test('rewrites Search NOT IN _cardType + _realm facet', () => {
  let sql = `SELECT (i.realm_url)::text AS value, COUNT(*)::bigint AS count FROM boxel_index AS i WHERE i.realm_url = ANY($1) AND (CASE WHEN (search_keys ? '$doc') OR jsonb_typeof(search_keys #> '{"_cardType"}') = 'object' THEN search_doc ELSE search_keys END) ->> '_cardType' NOT IN ($2, $3) GROUP BY i.realm_url`;
  let out = tryRewriteSqlToCardMeta(sql);
  assert.ok(out, 'should rewrite');
  assert.ok(out.includes('FROM card_meta AS i'));
  assert.ok(out.includes('i.card_type NOT IN ($2, $3)'));
});

test('rewrites primary type extraction i.types ->> 0 to i.primary_type', () => {
  let sql = `SELECT i.realm_url, i.url, i.type, i.types ->> 0 AS type_key FROM boxel_index AS i WHERE i.realm_url = $1 AND (i.is_deleted = FALSE OR i.is_deleted IS NULL)`;
  let out = tryRewriteSqlToCardMeta(sql);
  assert.ok(out, 'should rewrite');
  assert.ok(out.includes('FROM card_meta AS i'));
  assert.ok(out.includes('i.primary_type AS type_key'));
});

test('refuses rewrite when search_tsv is referenced (G1 driving-table rule)', () => {
  let sql = `SELECT COUNT(*) FROM boxel_index AS i WHERE i.realm_url = $1 AND i.search_tsv @@ websearch_to_tsquery('english', $2)`;
  assert.equal(tryRewriteSqlToCardMeta(sql), null);
});

test('refuses rewrite when relationship_deps is referenced (G5 driving-table rule)', () => {
  let sql = `SELECT COUNT(*) FROM boxel_index AS i WHERE i.realm_url = $1 AND i.relationship_deps @> $2::jsonb`;
  assert.equal(tryRewriteSqlToCardMeta(sql), null);
});

test('refuses rewrite when arbitrary search_doc field is referenced', () => {
  let sql = `SELECT COUNT(*) FROM boxel_index AS i WHERE i.realm_url = $1 AND i.search_doc ->> 'customField' = $2`;
  assert.equal(tryRewriteSqlToCardMeta(sql), null);
});

test('rewrites polymorphic COALESCE(i.types, []::jsonb) @> $2::jsonb to card_meta.types TEXT[] GIN', () => {
  let sql = `SELECT COUNT(*) FROM boxel_index AS i WHERE i.realm_url = $1 AND COALESCE( i.types , '[]'::jsonb) @> $2 ::jsonb`;
  let out = tryRewriteSqlToCardMetaWithValues(sql, [
    'https://example.test/sample-user/media/',
    '["https://example.test/sample-user/media/media/Video"]',
  ]);
  assert.ok(out, 'should rewrite polymorphic types containment');
  assert.ok(out.text.includes('FROM card_meta AS i'));
  assert.ok(out.text.includes('AND i.types @> $2::text[]'));
  let negated = tryRewriteSqlToCardMetaWithValues(
    sql.replace('AND COALESCE', 'AND NOT (COALESCE') + ')',
    ['https://example.test/', '["Example"]'],
  );
  assert.ok(
    negated?.text.includes('NOT (COALESCE(i.types @> $2::text[], FALSE))'),
  );
  assert.deepEqual(out.values[1], [
    'https://example.test/sample-user/media/media/Video',
  ]);
});

test('refuses rewrite when unrewritten i.types expression is used', () => {
  let sql = `SELECT COUNT(*) FROM boxel_index AS i WHERE i.realm_url = $1 AND jsonb_array_length(i.types) > 2`;
  assert.equal(tryRewriteSqlToCardMeta(sql), null);
});

test('refuses rewrite when targeting boxel_index_pending', () => {
  let sql = `SELECT COUNT(*) FROM boxel_index_pending AS i WHERE i.realm_url = $1`;
  assert.equal(tryRewriteSqlToCardMeta(sql), null);
});

test('refuses rewrite for SELECT * or i.* wildcard projections', () => {
  assert.equal(
    tryRewriteSqlToCardMeta(
      `SELECT * FROM boxel_index AS i WHERE i.realm_url = $1`,
    ),
    null,
  );
  assert.equal(
    tryRewriteSqlToCardMeta(
      `SELECT i.* FROM boxel_index AS i WHERE i.realm_url = $1`,
    ),
    null,
  );
});

console.log(`All ${passed} narrow-meta-rewrite tests passed.`);
