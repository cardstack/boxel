// The kernel's entry module, loaded by kernel.html. The imports before the
// application's keep the Boxel app's boot order (see app/app.ts).
import 'decorator-transforms/globals';
import '../lib/public-path';
import '../lib/setup-globals';
import '@cardstack/boxel-ui/styles/global.css';
import '@cardstack/boxel-ui/styles/fonts.css';
import '@cardstack/boxel-ui/styles/variables.css';
import '@cardstack/boxel-ui/styles/theme.css';
import 'katex/dist/katex.min.css';

import { bootKernel } from './app';

let params = new URLSearchParams(window.location.search);
let root = document.getElementById('boxel-kernel');
if (!root) {
  throw new Error('kernel.html has no #boxel-kernel element');
}
bootKernel(root, {
  cardURL: params.get('card') ?? undefined,
  format: params.get('format') ?? undefined,
});
