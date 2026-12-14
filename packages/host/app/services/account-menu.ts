import Service from '@ember/service';
import { tracked } from '@glimmer/tracking';

// Whether the account menu (the profile button's pop-up) is open. Held here
// so a place other than the profile button, such as a card the account can't
// open, can open the menu to the accounts to switch to.
export default class AccountMenuService extends Service {
  @tracked isOpen = false;

  toggle = () => {
    this.isOpen = !this.isOpen;
  };

  close = () => {
    this.isOpen = false;
  };

  // Opens the menu, which shows the other accounts at once.
  openToSwitch = () => {
    this.isOpen = true;
  };
}

declare module '@ember/service' {
  interface Registry {
    'account-menu': AccountMenuService;
  }
}
