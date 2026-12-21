import '../instrument.ts';
import '../setup-logger.ts';
import '../lib/wtfnode-on-signal.ts';
import { writeSync } from 'node:fs';
import { logger } from '@cardstack/runtime-common';
import yargs from 'yargs';
import type { Server } from 'http';
import { createPrerenderHttpServer } from './prerender-app.ts';
import { checkPricingAtStartup } from '../lib/pricing.ts';
import { keepMethodAndPathOnlyForEveryRequest } from '../lib/request-telemetry.ts';
import * as Sentry from '@sentry/node';

// Every request here comes from the realm server, the workers or the manager,
// and a render request's body carries the sessions for the realms it renders.
// So a Sentry event keeps only the method and path of the request in flight.
keepMethodAndPathOnlyForEveryRequest();
Sentry.setTag('process', 'prerender');

// FD-level synchronous stderr write — `writeSync(2, ...)` calls the
// write(2) syscall directly, bypassing Node's stream layer.
// `process.stderr.write` is libuv-async when stderr is a pipe (the
// Docker / ECS case), so it can be lost if the process exits before
// libuv flushes. Stamps that fire just before death need to use the
// FD-level form. Proof the Node process actually started, at what
// pid/ppid, independent of the logger pipeline.
writeSync(
  2,
  `[prerender-server] STARTUP pid=${process.pid} ppid=${process.ppid} argv=${JSON.stringify(process.argv)}\n`,
);

let log = logger('prerender-server');
checkPricingAtStartup('prerender');

let { port, count, taskMemoryMb } = yargs(process.argv.slice(2))
  .usage('Start prerender server')
  .options({
    port: {
      description: 'HTTP port for prerender server',
      demandOption: true,
      type: 'number',
    },
    count: {
      description: 'Number of prerender server instances to start',
      type: 'number',
      default: 1,
    },
    taskMemoryMb: {
      description:
        "The memory of the task this server runs in, in MiB. The renderer memory guard measures the container's memory against it. Omit it where the container's own cgroup limit or the machine's memory is the limit.",
      type: 'number',
    },
  })
  .parseSync();

let servers: Server[] = [];

for (let i = 0; i < count; i++) {
  // When running multiple instances, use port 0 (OS-assigned) for all but the first
  let instancePort = count > 1 ? 0 : port;
  let server = createPrerenderHttpServer({
    port: instancePort,
    taskMemoryMB: taskMemoryMb,
  }).listen(instancePort);
  servers.push(server);
  server.on('listening', () => {
    let actualPort =
      (server.address() as import('net').AddressInfo).port ?? instancePort;
    log.info(
      `prerender server instance ${i + 1}/${count} HTTP listening on port ${actualPort}`,
    );
  });
}

function shutdown() {
  log.info(`Shutting down ${servers.length} prerender server(s)...`);
  let remaining = servers.length;
  for (let server of servers) {
    (server as any).closeAllConnections?.();
    server.close((err?: Error) => {
      if (err) {
        log.error(`Error while closing prerender server:`, err);
      }
      remaining--;
      if (remaining <= 0) {
        log.info(`All prerender servers have stopped.`);
        process.exit(err ? 1 : 0);
      }
    });
  }
}

// `writeSync(2, ...)` (FD-level, syscall-synchronous) for the same
// reason as the STARTUP stamp at the top of this file.
process.on('SIGINT', () => {
  writeSync(
    2,
    `[prerender-server] SIGINT received pid=${process.pid} ppid=${process.ppid}\n`,
  );
  shutdown();
});
process.on('SIGTERM', () => {
  writeSync(
    2,
    `[prerender-server] SIGTERM received pid=${process.pid} ppid=${process.ppid}\n`,
  );
  shutdown();
});
