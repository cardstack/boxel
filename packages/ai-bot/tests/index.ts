import './qunit-bootstrap.ts'; // configures QUnit before any test registers
import QUnit from 'qunit';
import '../setup-logger.ts'; // This should be first
import './response-parsing-test.ts';
import './response-event-data-test.ts';
import './history-construction-test.ts';
import './prompt-construction-test.ts';
import './code-patch-correctness-test.ts';
import './correctness-batch-test.ts';
import './chat-titling-test.ts';
import './responding-test.ts';
import './matrix-util-test.ts';
import './debug-test.ts';
import './modality-test.ts';
import './locking-test.ts';
import './room-event-serializer-test.ts';
import './interrupt-test.ts';
import './credit-tracking-test.ts';
import './user-delegated-realm-server-session-test.ts';
import './read-realm-file-test.ts';
import './read-realm-file-fulfillment-test.ts';
import './read-url-test.ts';
import './read-url-fulfillment-test.ts';
import './read-url-approval-test.ts';
import './view-attachment-test.ts';
import './bot-tools-test.ts';
import './chat-completion-request-test.ts';
import './prompt-fingerprint-test.ts';
import './lenient-json-test.ts';
import './stop-test.ts';
import './compaction-test.ts';
import './tool-call-ids-test.ts';
import './script-syntax-check-test.ts';

QUnit.start();
