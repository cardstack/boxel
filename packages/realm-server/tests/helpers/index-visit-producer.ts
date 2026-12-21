import {
  indexVisitProducerNamed,
  type CreateIndexVisitProducer,
  type IndexVisitProducerKind,
} from '@cardstack/runtime-common/index-runner/index-visit-producer';

// The index visit producer this test run indexes with, named by the
// `INDEX_VISIT_PRODUCER` environment variable: `browser`, the default, or
// another producer in `indexVisitProducers`. Workers the shared helpers start
// visit files with it, so running the indexing tests again with the variable
// set runs them against another indexer. Tests that hand the runner a
// recording or stub prerenderer exercise the browser visit itself and keep it.
export function testIndexVisitProducerKind(): IndexVisitProducerKind {
  return (process.env.INDEX_VISIT_PRODUCER ||
    'browser') as IndexVisitProducerKind;
}

export function testIndexVisitProducer(): CreateIndexVisitProducer {
  return indexVisitProducerNamed(testIndexVisitProducerKind());
}
