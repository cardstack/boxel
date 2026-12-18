import Service from '@ember/service';
import { tracked } from '@glimmer/tracking';

// Whether the account menu (the profile button's pop-up) is open, and whether
// its "Switch account" row is expanded to the other accounts. Held here so a
// place other than the profile button, such as a card the account can't
// open, can open the menu straight to the accounts to switch to.
export default class AccountMenuService extends Service {
  @tracked isOpen = false;
  @tracked isSwitchExpanded = false;

  toggle = () => {
    if (this.isOpen) {
      this.close();
    } else {
      this.isOpen = true;
    }
  };

  close = () => {
    this.isOpen = false;
    this.isSwitchExpanded = false;
  };

  // Opens the menu with the other accounts showing.
  openToSwitch = () => {
    this.isSwitchExpanded = true;
    this.isOpen = true;
  };

  setSwitchExpanded = (expanded: boolean) => {
    this.isSwitchExpanded = expanded;
  };
}

declare module '@ember/service' {
  interface Registry {
    'account-menu': AccountMenuService;
  }
}
