// The account list's entry point. The app's account menu frames this page to
// list the other accounts this browser keeps, whose sessions stay on this
// origin (ADR 005 §1.4). The list itself is drawn here once the secure origin
// keeps accounts; until then the page is empty.
import '../styles/layers.css';

// Marks the page as the account list, which is all it does for now.
document.documentElement.dataset['accountList'] = '';
