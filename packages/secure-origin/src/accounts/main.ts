// The account list's entry point. It mounts the list only when framed by a
// page on one of the app origins the realm server lists, and wires the list's
// protocol (`src/security/account-frame.js`) to the page: the messages, the
// accounts kept on this origin, and the list's height.
//
// The list reads the accounts from this origin's storage. A browser that
// gives the frame storage of its own, apart from the secure window's, as one
// does for a frame on another site than the page around it, would show an
// empty list; the frame then says so (`unavailable`), and the app offers the
// secure origin's own account chooser in its place.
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
  adoptSession,
  otherAccounts,
  rememberDisplayName,
  switchToKept,
} from '../security/accounts.js';
import { needsConfirmation } from '../security/app-handoff.js';
import {
  loginToken,
  readConfig,
  signInWithPassword,
} from '../security/session.js';
import { signInFailed } from '../shell/sign-in-copy.js';
import { Changes } from '../credentials/changes.ts';
import AccountList from './account-list.gts';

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
// without the Storage Access API reads it as the window does.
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
  let config = readConfig();
  let changes = new Changes();
  let frame = new AccountFrame({
    appOrigin,
    parent: window.parent,
    send,
    config,
    accounts: {
      otherAccounts,
      switchToKept,
      adoptSession,
      rememberDisplayName,
    },
    session: { signInWithPassword, loginToken },
    handsOffByNavigation: needsConfirmation(appOrigin, config),
    signInFailed,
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
