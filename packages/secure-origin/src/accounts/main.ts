// The account list's entry point. The app's account menu frames this page to
// list the other accounts this browser keeps, whose sessions stay on this
// origin (ADR 005 §1.4). It mounts the list only when framed by a page on one
// of the app origins the realm server lists, and wires the list's protocol
// (`src/security/account-frame.js`) to the page: the messages, the accounts
// kept on this origin, and the list's height. The realm server serves this
// page only while the account switcher is on.
//
// The list reads the accounts from this origin's storage. A browser that
// gives the frame storage of its own, apart from the secure window's, as one
// does for a frame on another site than the page around it, would show an
// empty list; the frame then says so (`unavailable`), and the app leaves the
// list out.
import '../styles/layers.css';
import Application from '@ember/application';
import { renderComponent } from '@ember/renderer';

import {
  AccountFrame,
  mayStart,
  readAppOrigins,
  readParams,
} from '../security/account-frame.js';
import {
  atLimit,
  otherAccounts,
  rememberDisplayName,
  removeAccount,
} from '../security/accounts.js';
import { readConfig } from '../security/session.js';
import { Changes } from '../credentials/changes.ts';
import AccountList from './account-list.gts';

document.documentElement.dataset['accountList'] = '';

// An application with nothing registered, whose instance is the owner the
// list renders under, as the credential fields' is.
class FrameApplication extends Application {
  Resolver = {
    create: () => ({ resolve: () => undefined }),
  } as unknown as Application['Resolver'];
}

async function frameOwner() {
  let instance = FrameApplication.create({
    autoboot: false,
    rootElement: document.body,
  }).buildInstance();
  await instance.boot();
  return instance;
}

// Whether this frame reads the same storage as the secure window. A browser
// without the Storage Access API reads it as the window does. Chrome answers
// true for a frame under a page of another site while still partitioning its
// localStorage, so there the frame finds no accounts rather than asking for
// access. Only an app origin on another site than the secure origin meets
// that; the app's own origins are on the same site.
async function hasOwnOriginStorage(): Promise<boolean> {
  try {
    return document.hasStorageAccess ? await document.hasStorageAccess() : true;
  } catch {
    return false;
  }
}

let { appOrigin } = readParams(window.location.href);

if (
  mayStart({
    appOrigin,
    appOrigins: readAppOrigins(document),
    framed: window.parent !== window,
  })
) {
  void start(appOrigin!);
}

async function start(appOrigin: string) {
  let send = (message: unknown) =>
    window.parent.postMessage(message, appOrigin);
  if (!(await hasOwnOriginStorage())) {
    send({ type: 'unavailable' });
    return;
  }
  let changes = new Changes();
  let frame = new AccountFrame({
    appOrigin,
    parent: window.parent,
    send,
    config: readConfig(),
    accounts: { otherAccounts, atLimit, removeAccount, rememberDisplayName },
    onChange: changes.bump,
  });
  window.addEventListener('message', (event) => frame.receive(event));
  // Another tab may set an account aside, or switch, while the menu is open.
  window.addEventListener('storage', () => frame.refresh());
  renderComponent(AccountList, {
    owner: await frameOwner(),
    into: document.body,
    args: { frame, changes },
  });
  let observer = new ResizeObserver(() =>
    frame.sendSize(document.body.getBoundingClientRect().height),
  );
  observer.observe(document.body);
  frame.ready();
}
