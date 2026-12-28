import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';

import {
  INVALID_EMAIL,
  REGISTRATION_CLOSED,
  NO_NETWORK_ERROR,
  nextStage,
  Registration,
  registrationErrorText,
  USERNAME_REFUSED,
  usernameError,
} from '../src/security/registration.ts';
import {
  fakeMatrix,
  type FakeMatrix,
  interactiveAuth,
  REALM_SERVER_URL,
} from './helpers/fake-matrix.ts';

const DETAILS = {
  name: 'Ada Lovelace',
  email: 'ada@example.com',
  username: 'ada',
  password: 'a-password-1',
  nextLink: 'https://secure.test/secure/verify-email',
};

const CONFIG = { realmServerURL: new URL(REALM_SERVER_URL) };

// Sets the new account up and signs it in to Boxel, and returns what the
// sign-in sent the realm server.
async function setUpAndSignIn(
  registration: Registration,
  account: { user_id: string; access_token: string },
) {
  matrix.on(
    `profile/${encodeURIComponent(account.user_id)}/displayname`,
    () => ({}),
  );
  matrix.on('logout', () => ({}));
  matrix.on('realm-server:_secure-session', () => ({
    status: 201,
    body: {
      data: {
        attributes: {
          token: 'secure-1',
          user: account.user_id,
          expiresAt: 'x',
        },
      },
    },
  }));
  await registration.setUp(account);
  let session = await registration.signIn(CONFIG, 'window');
  assert.equal(session.token, 'secure-1');
  let [request] = matrix.requests('realm-server:_secure-session');
  return (request.body.data as { attributes: Record<string, unknown> })
    .attributes;
}

let matrix: FakeMatrix;
beforeEach(() => {
  matrix = fakeMatrix();
});
afterEach(() => {
  matrix.restore();
});

test('the next stage is the first uncompleted one of the flow the completed stages are in', () => {
  let flows = [
    { stages: ['m.login.registration_token', 'm.login.email.identity'] },
    { stages: ['m.login.email.identity', 'm.login.dummy'] },
  ];
  assert.equal(nextStage({ flows }), 'm.login.registration_token');
  assert.equal(
    nextStage({ flows, completed: ['m.login.registration_token'] }),
    'm.login.email.identity',
  );
  assert.equal(
    nextStage({ flows, completed: ['m.login.dummy'] }),
    'm.login.email.identity',
    'the second flow, the only one holding the completed stage',
  );
  assert.equal(nextStage({}), undefined);
});

test("the server's errors are put in the app's words", () => {
  assert.equal(registrationErrorText({ status: 0 }), NO_NETWORK_ERROR);
  assert.equal(
    registrationErrorText({
      status: 403,
      data: { error: 'Registration has been disabled. Sorry.' },
    }),
    'Registration has been disabled',
  );
  assert.equal(
    registrationErrorText({
      status: 400,
      data: { error: 'Unable to parse email address' },
    }),
    INVALID_EMAIL,
  );
  assert.equal(
    registrationErrorText({ status: 500, data: { error: 'Something odd' } }),
    'Something odd',
  );
});

test('usernames that could collide with the API or with realm users are refused', () => {
  assert.equal(usernameError(''), 'Username is missing');
  assert.equal(
    usernameError('_ada'),
    'Username cannot start with an underscore',
  );
  assert.equal(
    usernameError('realm/ada'),
    'Username cannot start with "realm/"',
  );
  assert.equal(
    usernameError('Realm/ada'),
    'Username cannot start with "realm/"',
    'the server registers it as realm/ada',
  );
  assert.equal(usernameError('ada'), undefined);
});

test('usernames the Matrix server allows nobody are refused', () => {
  for (let username of ['new user', 'ada ', 'ada@home', 'new!user', '小明']) {
    assert.equal(
      usernameError(username),
      'Username can only contain letters a–z, numbers and . _ - = / +, with no spaces',
      username,
    );
  }
  assert.equal(
    usernameError('12345'),
    'Username cannot be only numbers. Add a letter.',
  );
  for (let username of ['NewUser', 'ada.b_c-d=e/f+1', '1ada']) {
    assert.equal(usernameError(username), undefined, username);
  }
});

test('polls until the email is validated, then signs the new account in', async () => {
  let emailValidated = false;
  let openFlows = [{ stages: ['m.login.email.identity', 'm.login.dummy'] }];
  matrix.on('register/email/requestToken', () => ({ sid: 'sid-1' }));
  matrix.on('register', (body) => {
    let auth = body.auth as Record<string, unknown> | undefined;
    if (!auth) {
      return interactiveAuth([], undefined, openFlows);
    }
    if (auth.type === 'm.login.email.identity') {
      if (!emailValidated) {
        emailValidated = true;
        return interactiveAuth([], undefined, openFlows);
      }
      return interactiveAuth(['m.login.email.identity'], undefined, openFlows);
    }
    return { user_id: '@ada:localhost', access_token: 'reg-token' };
  });

  let awaiting = 0;
  let delays: number[] = [];
  let registration = new Registration(DETAILS, {
    onAwaitingEmail: () => awaiting++,
    delay: async (ms) => {
      delays.push(ms);
    },
  });

  assert.deepEqual(await registration.start(), {
    step: 'account',
    account: { user_id: '@ada:localhost', access_token: 'reg-token' },
  });
  let [emailRequest] = matrix.requests('register/email/requestToken');
  assert.deepEqual(emailRequest.body, {
    email: 'ada@example.com',
    client_secret: emailRequest.body.client_secret,
    send_attempt: 1,
    next_link: DETAILS.nextLink,
  });
  assert.equal(awaiting, 2, 'the page heard the registration waiting twice');
  assert.deepEqual(delays, [1000], 'it waited between polls, not before');
  assert.deepEqual(
    await setUpAndSignIn(registration, {
      user_id: '@ada:localhost',
      access_token: 'reg-token',
    }),
    {
      username: '@ada:localhost',
      password: 'a-password-1',
      client: 'window',
    },
    'the first sign-in sends no invite code',
  );

  let registers = matrix.requests('register');
  for (let request of registers) {
    assert.equal(request.body.username, 'ada');
    assert.equal(request.body.password, 'a-password-1');
  }
  let emailAuths = registers
    .map((r) => r.body.auth as Record<string, unknown> | undefined)
    .filter((auth) => auth?.type === 'm.login.email.identity');
  assert.deepEqual(emailAuths.at(-1), {
    type: 'm.login.email.identity',
    session: 'session-1',
    threepid_creds: {
      sid: 'sid-1',
      client_secret: emailRequest.body.client_secret,
    },
  });
});

test('a server that still asks for an invite code is reported as closed', async () => {
  matrix.on('register/email/requestToken', () => ({ sid: 'sid-1' }));
  matrix.on('register', () => interactiveAuth([]));
  assert.deepEqual(await new Registration(DETAILS).start(), {
    step: 'form',
    error: REGISTRATION_CLOSED,
  });
  assert.deepEqual(
    matrix.requests('register').map((r) => (r.body.auth as any)?.type),
    [undefined],
    'no invite code is ever sent',
  );
});

test('registers with the dummy stage when the server asks for nothing else', async () => {
  matrix.on('register/email/requestToken', () => ({ sid: 'sid-1' }));
  matrix.on('register', (body) => {
    let auth = body.auth as Record<string, unknown> | undefined;
    if (!auth) {
      return interactiveAuth([], undefined, [
        { stages: ['m.login.email.identity', 'm.login.dummy'] },
      ]);
    }
    if (auth.type === 'm.login.email.identity') {
      return interactiveAuth(['m.login.email.identity'], undefined, [
        { stages: ['m.login.email.identity', 'm.login.dummy'] },
      ]);
    }
    return { user_id: '@ada:localhost', access_token: 'reg-token' };
  });
  let registration = new Registration(DETAILS, { delay: async () => {} });
  assert.deepEqual(await registration.start(), {
    step: 'account',
    account: { user_id: '@ada:localhost', access_token: 'reg-token' },
  });
  assert.deepEqual(
    matrix.requests('register').map((r) => (r.body.auth as any)?.type),
    [undefined, 'm.login.email.identity', 'm.login.dummy'],
  );
  assert.deepEqual(
    await setUpAndSignIn(registration, {
      user_id: '@ada:localhost',
      access_token: 'reg-token',
    }),
    {
      username: '@ada:localhost',
      password: 'a-password-1',
      client: 'window',
    },
    'the first sign-in sends no invite code',
  );
});

test('resending the validation email counts up its send attempt', async () => {
  matrix.on('register/email/requestToken', () => ({ sid: 'sid-1' }));
  matrix.on('register', () => interactiveAuth([]));
  let registration = new Registration(DETAILS);
  await registration.start();
  await registration.sendValidationEmail();
  let requests = matrix.requests('register/email/requestToken');
  assert.deepEqual(
    requests.map((r) => r.body.send_attempt),
    [1, 2],
  );
  assert.equal(
    requests[0].body.client_secret,
    requests[1].body.client_secret,
    'the same validation session',
  );
});

test('an email address another account holds is refused on its field', async () => {
  matrix.on('register/email/requestToken', () => ({
    status: 400,
    body: { errcode: 'M_THREEPID_IN_USE', error: 'Email is in use' },
  }));
  assert.deepEqual(await new Registration(DETAILS).start(), {
    step: 'form',
    field: 'email',
    error: 'Email address is already attached to a Boxel account',
  });
});

test('a username taken by the time the account is made is refused on its field', async () => {
  matrix.on('register/email/requestToken', () => ({ sid: 'sid-1' }));
  matrix.on('register', () => ({
    status: 400,
    body: { errcode: 'M_USER_IN_USE', error: 'User ID already taken' },
  }));
  assert.deepEqual(await new Registration(DETAILS).start(), {
    step: 'form',
    field: 'username',
    error: 'Username is already taken',
  });
});

test('a username or an email address the server refuses is refused on its field', async () => {
  matrix.on('register/email/requestToken', () => ({ sid: 'sid-1' }));
  matrix.on('register', () => ({
    status: 400,
    body: { errcode: 'M_INVALID_USERNAME', error: 'User ID is too long' },
  }));
  assert.deepEqual(await new Registration(DETAILS).start(), {
    step: 'form',
    field: 'username',
    error: USERNAME_REFUSED,
  });
  matrix.on('register/email/requestToken', () => ({
    status: 400,
    body: { errcode: 'M_UNKNOWN', error: 'Unable to parse email address' },
  }));
  assert.deepEqual(await new Registration(DETAILS).start(), {
    step: 'form',
    field: 'email',
    error: INVALID_EMAIL,
  });
});

test('an error from the register request is shown on the form', async () => {
  matrix.on('register/email/requestToken', () => ({ sid: 'sid-1' }));
  matrix.on('register', () => ({
    status: 403,
    body: { errcode: 'M_FORBIDDEN', error: 'Registration has been disabled' },
  }));
  assert.deepEqual(await new Registration(DETAILS).start(), {
    step: 'form',
    error: 'There was an error registering: Registration has been disabled',
  });
});

test('stopping a registration ends its polling', async () => {
  matrix.on('register/email/requestToken', () => ({ sid: 'sid-1' }));
  matrix.on('register', () =>
    interactiveAuth([], undefined, [{ stages: ['m.login.email.identity'] }]),
  );
  let registration: Registration = new Registration(DETAILS, {
    delay: async (): Promise<void> => registration.stop(),
  });
  assert.deepEqual(await registration.start(), { step: 'stopped' });
});

test('setting the account up names it and signs out the registration session', async () => {
  matrix.on('profile/%40ada%3Alocalhost/displayname', () => ({}));
  matrix.on('logout', () => ({}));
  await new Registration(DETAILS).setUp({
    user_id: '@ada:localhost',
    access_token: 'reg-token',
  });
  let [name] = matrix.requests('profile/%40ada%3Alocalhost/displayname');
  assert.equal(name.method, 'PUT');
  assert.equal(name.authorization, 'Bearer reg-token');
  assert.deepEqual(name.body, { displayname: 'Ada Lovelace' });
  let [logout] = matrix.requests('logout');
  assert.equal(logout.authorization, 'Bearer reg-token');
});

test('signing in before an account exists is refused', async () => {
  await assert.rejects(
    new Registration(DETAILS).signIn(CONFIG, 'window'),
    /no account/,
  );
});

test('setting the account up lets a failure go', async () => {
  matrix.on('profile/%40ada%3Alocalhost/displayname', () => ({
    status: 500,
    body: {},
  }));
  matrix.on('logout', () => ({ network: 'down' }));
  await new Registration(DETAILS).setUp({
    user_id: '@ada:localhost',
    access_token: 'reg-token',
  });
});
