declare module 'ember-css-url' {
  import type { SafeString } from '@ember/template';
  import { HelperLike } from '@glint/template';

  interface Signature {
    Args: {
      Positional: [string, string];
    };
    Return: SafeString;
  }

  const EmberCssUrl: HelperLike<Signature>;

  export default EmberCssUrl;
}
