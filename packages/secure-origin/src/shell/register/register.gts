import { on } from '@ember/modifier';
import type Owner from '@ember/owner';
import { trackedObject } from '@ember/reactive/collections';
import { renderSettled } from '@ember/renderer';
import Component from '@glimmer/component';

import AuthButton from '../../components/auth-button.gts';
import AuthContainer from '../../components/auth-container.gts';
import type { InputGroupState } from '@cardstack/pretui/components/input-group';
import { eq } from '@cardstack/pretui/helpers';
import {
  AwaitingEmail,
  CreatingAccount,
  RegisterForm,
} from '../../screens/register.gts';
import { navigation } from '../navigation.js';
import { submittedForm } from '../submitted-form.ts';
import {
  isUsernameAvailable,
  type MatrixError,
} from '../../security/matrix.js';
import {
  type Account,
  INVALID_EMAIL,
  type Outcome,
  Registration,
  USERNAME_REFUSED,
  usernameError,
} from '../../security/registration.ts';
import {
  matrixServerName,
  readConfig,
  type Session,
  storeSession,
} from '../../security/session.js';
import type { CliCallback } from '../../security/cli-handoff.js';
import NewPasswordFields from '../new-password-fields.gts';
import { movesToField, NewPassword } from '../new-password.ts';
import CliHandoff from '../sign-in/cli-handoff.gts';
import MessagePage from '../sign-in/message-page.gts';
import SignedIn from '../sign-in/signed-in.gts';
import { asSentence } from '../sign-in-copy.js';
import { pageURL } from '../urls.js';
import CliWaitNotice from '../sign-in/cli-wait-notice.gts';

// Creating a Boxel account on the secure origin (`register`), on the
// registration screens the app draws too. `Registration` drives the Matrix
// server's registration; this draws the step it is at. The email validation
// link lands on `verify-email`, and this page, still waiting, carries on by
// itself.
//
// Once the account exists, `Registration` signs it in to Boxel with the new
// password. That sign-in is the account's first, so the realm server sets the
// account up as the app's first sign-in does, and the user ends signed in
// here, or, when a CLI started the sign-in, with the session handed to the
// CLI.
//
// The password and every other field are typed into, and
// sent from, this page. Nothing goes to the app page.

type Page =
  | 'form'
  | 'awaiting-email'
  | 'creating'
  | 'sign-in-failed'
  | 'signed-in'
  | 'cli-handoff';

interface Signature {
  Args: {
    // The CLI waiting on a loopback port for the new account's session, when
    // a CLI started the sign-in.
    cli?: CliCallback;
    // The username the page was opened with, filled in for the user.
    username?: string;
    // Where "Login with an existing account" goes.
    signInURL: string;
  };
}

function nameError(name: string): string | undefined {
  return name.trim() ? undefined : 'Your name is missing';
}

function emailError(email: string): string | undefined {
  if (!email.trim()) {
    return 'Email address is missing';
  }
  // The browser's own check. The form's field is a text input, whose value the
  // browser leaves as typed.
  let input = document.createElement('input');
  input.type = 'email';
  input.value = email.trim();
  return input.validity.valid ? undefined : INVALID_EMAIL;
}

export default class Register extends Component<Signature> {
  private config = readConfig();
  private password = new NewPassword();
  private registration: Registration | undefined;
  private availabilityCheck = 0;

  private state = trackedObject({
    page: 'form' as Page,
    name: '',
    email: '',
    username: '',
    serverName: '',
    nameError: undefined as string | undefined,
    emailError: undefined as string | undefined,
    usernameError: undefined as string | undefined,
    formError: undefined as string | undefined,
    signInError: undefined as string | undefined,
    checkingUsername: false,
    usernameAvailable: false,
    registering: false,
    resending: false,
    retrying: false,
    session: undefined as Session | undefined,
  });

  constructor(owner: Owner, args: Signature['Args']) {
    super(owner, args);
    let suggested = args.username ?? '';
    if (suggested && !suggested.includes('@')) {
      this.state.username = suggested;
    }
    matrixServerName(this.config).then(
      (name: string) => (this.state.serverName = name),
      () => undefined,
    );
  }

  willDestroy() {
    super.willDestroy();
    this.registration?.stop();
  }

  // The CLI and the session it is handed, once there is one to hand over.
  private get handoff() {
    let { cli } = this.args;
    let { session } = this.state;
    return cli && session ? { callback: cli, session } : undefined;
  }

  private get usernameState(): InputGroupState {
    if (this.state.usernameError) {
      return 'invalid';
    }
    if (this.state.checkingUsername) {
      return 'loading';
    }
    return this.state.usernameAvailable ? 'valid' : 'initial';
  }

  private get usernameValidAndAvailable() {
    return (
      Boolean(this.state.username) &&
      !this.state.usernameError &&
      !this.state.checkingUsername &&
      this.state.usernameAvailable
    );
  }

  private goToSignIn = () => {
    navigation.assign(this.args.signInURL);
  };

  // Setting a field to the value it has keeps its error: a blur sets the field
  // too, and an error the server gave stands until the value changes.
  private setName = (value: string) => {
    if (value === this.state.name) {
      return;
    }
    this.state.name = value;
    this.state.nameError = undefined;
  };

  // Each check on blur reads the field itself: an autofill or a password
  // manager can fill it without an input event, which would leave the tracked
  // value empty.
  private checkName = (event: Event) => {
    if (!movesToField(event)) {
      return;
    }
    this.setName((event.target as HTMLInputElement).value);
    this.state.nameError = nameError(this.state.name);
  };

  private setEmail = (value: string) => {
    if (value === this.state.email) {
      return;
    }
    this.state.email = value;
    this.state.emailError = undefined;
  };

  private checkEmail = (event: Event) => {
    if (!movesToField(event)) {
      return;
    }
    this.setEmail((event.target as HTMLInputElement).value);
    // An error the server gave stands.
    this.state.emailError =
      emailError(this.state.email) ?? this.state.emailError;
  };

  private setUsername = (value: string) => {
    if (value === this.state.username) {
      return;
    }
    this.state.username = value;
    this.state.usernameError = undefined;
    this.state.usernameAvailable = false;
    // A check still under way is for a username no longer typed.
    this.availabilityCheck++;
    this.state.checkingUsername = false;
  };

  private checkUsernameOnBlur = (event: Event) => {
    if (!movesToField(event)) {
      return;
    }
    this.setUsername((event.target as HTMLInputElement).value);
    // A submit under way checks the username itself, and a second check would
    // discard the answer it is waiting for.
    if (!this.state.registering) {
      this.checkUsername();
    }
  };

  private checkUsername = async () => {
    let username = this.state.username;
    this.state.usernameError = usernameError(username);
    if (this.state.usernameError) {
      return;
    }
    let check = ++this.availabilityCheck;
    this.state.checkingUsername = true;
    let available: boolean;
    try {
      available = await isUsernameAvailable(username);
    } catch (e) {
      if (
        check === this.availabilityCheck &&
        (e as MatrixError).errcode === 'M_INVALID_USERNAME'
      ) {
        this.state.usernameError = USERNAME_REFUSED;
      }
      return;
    } finally {
      if (check === this.availabilityCheck) {
        this.state.checkingUsername = false;
      }
    }
    if (check !== this.availabilityCheck) {
      return;
    }
    this.state.usernameAvailable = available;
    if (!available) {
      this.state.usernameError = 'Username is already taken';
    }
  };

  private register = async (event: Event) => {
    event.preventDefault();
    if (this.state.registering) {
      return;
    }
    let form = submittedForm(event);
    let name = form.value('name');
    let email = form.value('email');
    let username = form.value('username');
    let password = form.value('password');
    this.setName(name);
    this.setEmail(email);
    this.setUsername(username);
    this.password.setPassword(password);
    this.password.setConfirm(form.value('confirm-password'));
    this.state.nameError = nameError(name);
    this.state.emailError = emailError(email);
    this.state.usernameError = usernameError(username);
    this.password.validate();
    let [invalid] =
      [
        ['name', this.state.nameError],
        ['email', this.state.emailError],
        ['username', this.state.usernameError],
        ['password', this.password.passwordError],
        ['confirm-password', this.password.confirmError],
      ].find(([, error]) => error) ?? [];
    if (invalid) {
      form.focus(invalid);
      return;
    }
    this.state.formError = undefined;
    this.state.registering = true;
    // A username an autofill filled never left its field, so it was never
    // checked: check it now, before a validation email goes out for it. If the
    // check itself fails, the server still refuses a username it can't take.
    if (!this.state.usernameAvailable) {
      let check = this.availabilityCheck + 1;
      await this.checkUsername();
      if (form.changed() || check !== this.availabilityCheck) {
        // A field was changed during the check, and what was submitted is no
        // longer what the form shows. Or the username was changed and put
        // back, which discarded the check's answer.
        this.state.registering = false;
        return;
      }
      if (this.state.usernameError) {
        this.state.registering = false;
        form.focus('username');
        return;
      }
    }
    this.registration?.stop();
    this.registration = new Registration(
      {
        name: name.trim(),
        email,
        username,
        password,
        nextLink: new URL(pageURL('verify-email'), window.location.href).href,
      },
      { onAwaitingEmail: () => (this.state.page = 'awaiting-email') },
    );
    let outcome = await this.registration.start();
    this.show(outcome);
    if (outcome.step === 'form' && outcome.field) {
      // Not through `form`: after the wait for the email, the page draws the
      // form anew.
      await renderSettled();
      document.getElementsByName(outcome.field)[0]?.focus();
    }
  };

  private resendValidation = async () => {
    this.state.resending = true;
    try {
      await this.registration?.sendValidationEmail();
    } catch {
      // The page keeps waiting on the email already sent.
    } finally {
      this.state.resending = false;
    }
  };

  private retrySignIn = async () => {
    this.state.retrying = true;
    await this.signIn();
    this.state.retrying = false;
  };

  // Where the registration stands once a step of it returns.
  private show(outcome: Outcome) {
    this.state.registering = false;
    switch (outcome.step) {
      case 'account':
        this.finish(outcome.account);
        return;
      case 'form':
        this.state.page = 'form';
        if (outcome.field === 'username') {
          this.state.usernameError = outcome.error;
          // The next submit checks it again before it asks for another email.
          this.state.usernameAvailable = false;
        } else if (outcome.field === 'email') {
          this.state.emailError = outcome.error;
        } else {
          this.state.formError = outcome.error;
        }
        return;
      case 'stopped':
        return;
    }
  }

  private async finish(account: Account) {
    this.state.page = 'creating';
    await this.registration!.setUp(account);
    await this.signIn();
  }

  // The new account's first sign-in. When it fails, it is tried again from
  // here, with the same password.
  private async signIn() {
    let session: Session;
    try {
      session = await this.registration!.signIn(
        this.config,
        this.args.cli ? 'cli' : 'window',
      );
    } catch (e) {
      this.state.signInError = asSentence((e as Error).message);
      this.state.page = 'sign-in-failed';
      return;
    }
    this.state.signInError = undefined;
    if (this.args.cli) {
      this.state.session = session;
      this.state.page = 'cli-handoff';
    } else {
      storeSession(session);
      history.replaceState(null, '', pageURL('sign-in'));
      this.state.page = 'signed-in';
    }
  }

  <template>
    {{#if (eq this.state.page 'sign-in-failed')}}
      <MessagePage
        @heading='Your account was created, but signing in didn’t finish'
      >
        <div class='error' role='alert' data-test-secure-error>
          {{this.state.signInError}}
        </div>
        <div class='button-wrapper'>
          <AuthButton
            data-test-secure-retry-sign-in
            @variant='primary'
            @disabled={{this.state.retrying}}
            @loading={{this.state.retrying}}
            {{on 'click' this.retrySignIn}}
          >Try again</AuthButton>
        </div>
      </MessagePage>
    {{else if (eq this.state.page 'signed-in')}}
      <SignedIn />
    {{else if (eq this.state.page 'cli-handoff')}}
      {{#if this.handoff}}
        <CliHandoff
          @callback={{this.handoff.callback}}
          @session={{this.handoff.session}}
        />
      {{/if}}
    {{else}}
      <AuthContainer>
        {{#if (eq this.state.page 'awaiting-email')}}
          <AwaitingEmail
            @resending={{this.state.resending}}
            @onResend={{this.resendValidation}}
          >
            {{#if @cli}}
              <CliWaitNotice @cli={{@cli}} />
            {{/if}}
          </AwaitingEmail>
        {{else if (eq this.state.page 'creating')}}
          <CreatingAccount />
        {{else}}
          <RegisterForm
            @name={{this.state.name}}
            @email={{this.state.email}}
            @username={{this.state.username}}
            @serverName={{this.state.serverName}}
            @nameError={{this.state.nameError}}
            @emailError={{this.state.emailError}}
            @usernameError={{this.state.usernameError}}
            @usernameState={{this.usernameState}}
            @usernameAvailable={{this.usernameValidAndAvailable}}
            @formError={{this.state.formError}}
            @submitDisabled={{this.state.registering}}
            @submitting={{this.state.registering}}
            @autofocus={{true}}
            @onNameInput={{this.setName}}
            @onNameBlur={{this.checkName}}
            @onEmailInput={{this.setEmail}}
            @onEmailBlur={{this.checkEmail}}
            @onUsernameInput={{this.setUsername}}
            @onUsernameBlur={{this.checkUsernameOnBlur}}
            @onSubmit={{this.register}}
            @onSignIn={{this.goToSignIn}}
          >
            <NewPasswordFields
              @password={{this.password}}
              @passwordLabel='Password'
              @confirmLabel='Confirm Password'
              @passwordPlaceholder='Your password'
              @confirmPlaceholder='Re-enter your password'
              @hints={{true}}
            />
          </RegisterForm>
        {{/if}}
      </AuthContainer>
    {{/if}}
    <style scoped>
      .button-wrapper {
        width: 100%;
        margin-top: var(--boxel-sp-xl);
        display: flex;
        flex-direction: column;
        justify-content: center;
        align-items: center;
        gap: var(--boxel-sp-sm);
        color: var(--muted-foreground);
      }
      .error {
        color: var(--destructive-ink);
        padding: 0;
        font: 500 var(--boxel-font-xs);
        margin: var(--boxel-sp-2xs) auto 0 auto;
      }
    </style>
  </template>
}
