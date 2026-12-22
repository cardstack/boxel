// The app's sign-in page on the secure origin: the sign-in screen with an
// email address or username and a password typed into it. Everything here is
// typed into, and sent from, this window; a session it signs in is handed to
// `@onSignedIn`, never to the page that opened the window.
import type { TemplateOnlyComponent } from '@ember/component/template-only';
import type Owner from '@ember/owner';
import Component from '@glimmer/component';
import { trackedObject } from '@ember/reactive/collections';

import {
  beginGoogleSignIn,
  googleSignInConfig,
  signInWithPassword,
} from '../../security/session.js';
import type { Session } from '../../security/session.js';
import type { CliCallback } from '../../security/cli-handoff.js';
import AuthFormField from '../../components/auth-form-field.gts';
import { Input } from '@cardstack/pretui/components/input';
import { bool } from '@cardstack/pretui/helpers';
import SignInScreen from '../../screens/sign-in.gts';
import { navigation } from '../navigation.js';
import { asSentence, signInFailed } from '../sign-in-copy.js';
import { cliParams, pageURL } from '../urls.js';

import { focusWhen } from '@cardstack/pretui/focus';

type Config = ReturnType<typeof import('../../security/session.js').readConfig>;

interface Signature {
  Args: {
    config: Config;
    // 'window' for the window's own session, 'cli' for one handed to the CLI.
    client: 'window' | 'cli';
    cli?: CliCallback;
    username?: string;
    onSignedIn: (session: Session) => void;
    // The page's heading, for a page that signs in for something other than
    // the app, such as the CLI's; the sign-in's own when not given.
    title?: string;
    // The OAuth flow a sign-in on the authorize page is for, by its
    // interaction ID. A Google sign-in returns to that flow's authorize page,
    // and the links to reset a password and create an account, which would
    // leave the flow, aren't offered.
    interaction?: string;
    // An OAuth page other than authorize that signs in on itself, which a
    // Google sign-in returns to: the device page. The links that would leave
    // it aren't offered either.
    oauthPage?: 'device';
    // Cancel, offered only when given.
    onCancel?: () => void;
    // Whether the heading takes focus in place of the first field: for a
    // page that falls back to a sign-in from something the user was in.
    focusTitle?: boolean;
    // Whether Google shows its account chooser even when the browser is
    // signed in to one Google account: for adding another Boxel account, or
    // signing in again as a kept one.
    chooseGoogleAccount?: boolean;
  };
  // What signing in grants, under the heading, in place of the line
  // inviting a new user to start with Google.
  Blocks: { intro: [] };
}

// The fields a password sign-in types into.
const Fields: TemplateOnlyComponent<{
  Args: {
    username: string;
    password: string;
    onUsername: (value: string) => void;
    onPassword: (value: string) => void;
    usernameError?: string;
    passwordError?: string;
    focusUsername: boolean;
    focusPassword: boolean;
  };
}> = <template>
  <AuthFormField
    @label='Email Address or Username'
    data-test-secure-field='username'
    as |_labelId controlId|
  >
    <Input
      @controlId={{controlId}}
      @type='text'
      autocomplete='username'
      placeholder='Your email address'
      @value={{@username}}
      @invalid={{if @usernameError true false}}
      @errorMessage={{@usernameError}}
      @onInput={{@onUsername}}
      name='username'
      data-test-secure-username
      {{focusWhen @focusUsername}}
    />
  </AuthFormField>
  <AuthFormField
    @label='Password'
    data-test-secure-field='password'
    as |_labelId controlId|
  >
    <Input
      @controlId={{controlId}}
      @type='password'
      autocomplete='current-password'
      placeholder='Your password'
      @value={{@password}}
      @invalid={{if @passwordError true false}}
      @errorMessage={{@passwordError}}
      @onInput={{@onPassword}}
      name='password'
      data-test-secure-password
      {{focusWhen @focusPassword}}
    />
  </AuthFormField>
</template>;

export default class SignInForm extends Component<Signature> {
  <template>
    {{! A named block can't be passed on only when given, so the screen is
        drawn with or without the caller's intro. }}
    {{#if (has-block 'intro')}}
      <SignInScreen
        @title={{@title}}
        @google={{bool this.state.google}}
        @googleSubtitle={{bool this.state.google}}
        @startingGoogle={{this.state.startingGoogle}}
        @submitDisabled={{this.state.submitting}}
        @submitting={{this.state.submitting}}
        @error={{this.state.error}}
        @onSubmit={{this.submit}}
        @onGoogle={{this.startGoogle}}
        @onForgotPassword={{unless this.inOAuthFlow this.forgotPassword}}
        @onRegister={{unless this.inOAuthFlow this.register}}
        @onCancel={{@onCancel}}
        @focusTitle={{@focusTitle}}
      >
        <:intro>{{yield to='intro'}}</:intro>
        <:default>
          <Fields
            @username={{this.state.username}}
            @password={{this.state.password}}
            @onUsername={{this.setUsername}}
            @onPassword={{this.setPassword}}
            @usernameError={{this.state.usernameError}}
            @passwordError={{this.state.passwordError}}
            @focusUsername={{this.focusUsername}}
            @focusPassword={{this.focusPassword}}
          />
        </:default>
      </SignInScreen>
    {{else}}
      <SignInScreen
        @title={{@title}}
        @google={{bool this.state.google}}
        @googleSubtitle={{bool this.state.google}}
        @startingGoogle={{this.state.startingGoogle}}
        @submitDisabled={{this.state.submitting}}
        @submitting={{this.state.submitting}}
        @error={{this.state.error}}
        @onSubmit={{this.submit}}
        @onGoogle={{this.startGoogle}}
        @onForgotPassword={{unless this.inOAuthFlow this.forgotPassword}}
        @onRegister={{unless this.inOAuthFlow this.register}}
        @onCancel={{@onCancel}}
        @focusTitle={{@focusTitle}}
      >
        <Fields
          @username={{this.state.username}}
          @password={{this.state.password}}
          @onUsername={{this.setUsername}}
          @onPassword={{this.setPassword}}
          @usernameError={{this.state.usernameError}}
          @passwordError={{this.state.passwordError}}
          @focusUsername={{this.focusUsername}}
          @focusPassword={{this.focusPassword}}
        />
      </SignInScreen>
    {{/if}}
  </template>

  private state = trackedObject({
    username: this.args.username ?? '',
    password: '',
    submitting: false,
    error: undefined as string | undefined,
    usernameError: undefined as string | undefined,
    passwordError: undefined as string | undefined,
    google: undefined as unknown,
    startingGoogle: false,
  });

  // The username the CLI suggested is filled in, so the password is what's
  // left to type.
  private focusUsername = !this.args.username && !this.args.focusTitle;
  private focusPassword = Boolean(this.args.username);

  constructor(owner: Owner, args: Signature['Args']) {
    super(owner, args);
    this.offerGoogle();
  }

  private async offerGoogle() {
    this.state.google = await googleSignInConfig(this.args.config);
  }

  // The pages a sign-in links to carry the CLI along, so finishing there
  // still hands the CLI its session.
  private get pageParams() {
    return cliParams(this.args.cli, this.args.username);
  }

  // Typing clears an error.
  private setUsername = (value: string) => {
    this.state.username = value;
    this.state.error = undefined;
    this.state.usernameError = undefined;
  };

  private setPassword = (value: string) => {
    this.state.password = value;
    this.state.error = undefined;
    this.state.passwordError = undefined;
  };

  private forgotPassword = () => {
    navigation.assign(pageURL('forgot-password', this.pageParams));
  };

  private register = () => {
    navigation.assign(pageURL('register', this.pageParams));
  };

  // Sign In reads the fields themselves rather than what their input events
  // tracked: an autofill or a password manager can fill a field without one,
  // and what's sent should be what's on screen.
  private submit = async (event: Event) => {
    event.preventDefault();
    if (this.state.submitting) {
      return;
    }
    let form = event.currentTarget as HTMLFormElement;
    let data = new FormData(form);
    let username = String(data.get('username') ?? '');
    let password = String(data.get('password') ?? '');
    this.state.username = username;
    this.state.password = password;
    this.state.usernameError = username.trim()
      ? undefined
      : 'Enter your email address or username.';
    this.state.passwordError = password ? undefined : 'Enter your password.';
    let missing = this.state.usernameError
      ? 'username'
      : this.state.passwordError
        ? 'password'
        : undefined;
    if (missing) {
      (form.elements.namedItem(missing) as HTMLInputElement).focus();
      return;
    }
    this.state.submitting = true;
    this.state.error = undefined;
    let session;
    try {
      session = await signInWithPassword(this.args.config, {
        username,
        password,
        client: this.args.client,
      });
    } catch (e) {
      this.state.error = signInFailed(e);
      this.state.submitting = false;
      return;
    }
    this.args.onSignedIn(session);
  };

  // A sign-in for an OAuth flow, which offers nothing that would leave it.
  private get inOAuthFlow(): boolean {
    return Boolean(this.args.interaction || this.args.oauthPage);
  }

  private startGoogle = async () => {
    this.state.startingGoogle = true;
    this.state.error = undefined;
    try {
      navigation.assign(
        await beginGoogleSignIn(
          this.state.google,
          {
            client: this.args.client,
            cli: this.args.cli,
            username: this.args.username,
            interaction: this.args.interaction,
            page: this.args.oauthPage,
          },
          { chooseAccount: this.args.chooseGoogleAccount },
        ),
      );
    } catch (e: any) {
      this.state.error = asSentence(e.message);
      this.state.startingGoogle = false;
    }
  };
}
