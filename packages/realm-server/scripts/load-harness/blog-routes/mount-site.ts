#!/usr/bin/env node
// Serves a realm as a site, so `run-routes.ts` can request its routes:
// grants anyone read access, and mounts the realm at its Boxel Space host
// URL unless it is already mounted at one.
//
//   node mount-site.ts --csv ./accounts.csv --realm <realm url>
//
// The first row of the credential file must be the realm's owner. Host
// routes apply only on a host URL, and visitors there are anonymous, so a
// realm that anyone may not read serves no route.

import { authenticate, realmAuthHeader } from '../lib/auth.ts';
import {
  DEFAULTS,
  ensureTrailingSlash,
  exitIfProduction,
  parseArgsOrExit,
  readCredentials,
} from '../lib/common.ts';
import { grantRealmPermissions } from '../lib/permissions.ts';

let args = parseArgsOrExit(process.argv.slice(2), {
  csv: '',
  realm: '',
  matrixUrl: DEFAULTS.matrixUrl,
  realmServerUrl: DEFAULTS.realmServerUrl,
});

if (!args.csv || !args.realm) {
  console.error('--csv <file> and --realm <realm url> are required');
  process.exit(1);
}
let realmURL = ensureTrailingSlash(args.realm);
let serverURL = ensureTrailingSlash(args.realmServerUrl);
exitIfProduction(realmURL, serverURL, args.matrixUrl);

let [owner] = readCredentials(args.csv);
let session = await authenticate({
  matrixUrl: args.matrixUrl,
  realmServerUrl: serverURL,
  username: owner.username,
  password: owner.password,
});

await grantRealmPermissions({
  realmUrl: realmURL,
  authorization: realmAuthHeader(session, realmURL),
  grants: { '*': ['read'] },
});
console.log(`Granted read to anyone on ${realmURL}`);

interface HostURLResource {
  attributes: { url: string; isCanonical: boolean };
}
let list = await fetch(
  `${serverURL}_host-urls?realm=${encodeURIComponent(realmURL)}`,
  {
    headers: {
      Accept: 'application/vnd.api+json',
      Authorization: session.serverToken,
    },
  },
);
if (!list.ok) {
  console.error(`GET _host-urls → ${list.status} ${await list.text()}`);
  process.exit(1);
}
let listed = (await list.json()) as {
  data: HostURLResource[];
  meta?: { boxelSpaceURL?: string };
};
let existing = listed.data[0]?.attributes.url;
if (existing) {
  console.log(`Already mounted at ${existing}`);
  process.exit(0);
}
let boxelSpaceURL = listed.meta?.boxelSpaceURL;
if (!boxelSpaceURL) {
  console.error(`${serverURL} offers no Boxel Space URL for ${realmURL}`);
  process.exit(1);
}
let mount = await fetch(`${serverURL}_host-urls`, {
  method: 'POST',
  headers: {
    Accept: 'application/vnd.api+json',
    'Content-Type': 'application/vnd.api+json',
    Authorization: session.serverToken,
  },
  body: JSON.stringify({
    data: {
      type: 'host-url',
      attributes: { realmURL, url: boxelSpaceURL },
    },
  }),
});
if (!mount.ok) {
  console.error(`POST _host-urls → ${mount.status} ${await mount.text()}`);
  process.exit(1);
}
console.log(`Mounted ${realmURL} at ${boxelSpaceURL}`);
