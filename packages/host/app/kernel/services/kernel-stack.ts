import Service from '@ember/service';
import { tracked } from '@glimmer/tracking';

import type { Format } from '@cardstack/base/card-api';

// One card at one format on the kernel's stack.
export class KernelScreen {
  readonly cardId: string;
  @tracked format: Format;

  constructor(cardId: string, format: Format) {
    this.cardId = cardId;
    this.format = format;
  }
}

// The kernel's screens, bottom first. Opening a linked card pushes a screen
// and Back pops it; the screens below the top stay rendered, so Back keeps
// their state.
export default class KernelStack extends Service {
  @tracked screens: KernelScreen[] = [];
  // The realms the user may write to. A hint for what the screen offers, never
  // authorization: the realm decides on save.
  @tracked writable: string[] = [];

  get top(): KernelScreen | undefined {
    return this.screens[this.screens.length - 1];
  }

  get depth(): number {
    return this.screens.length;
  }

  // Starts over with one screen.
  open(cardId: string, format: Format = 'isolated') {
    this.screens = [new KernelScreen(cardId, format)];
  }

  push(cardId: string, format: Format = 'isolated') {
    this.screens = [...this.screens, new KernelScreen(cardId, format)];
  }

  // Pops the top screen. The bottom screen stays: there is nothing to go back
  // to. Answers whether a screen was popped.
  back(): boolean {
    if (this.screens.length <= 1) {
      return false;
    }
    this.screens = this.screens.slice(0, -1);
    return true;
  }

  setFormat(format: Format) {
    if (this.top) {
      this.top.format = format;
    }
  }

  canWrite(realmURL: string | undefined): boolean {
    return realmURL != null && this.writable.includes(realmURL);
  }
}

declare module '@ember/service' {
  interface Registry {
    'kernel-stack': KernelStack;
  }
}
