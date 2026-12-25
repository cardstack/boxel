---
status: proposed
date: 2026-12-14
scope:
  - packages/host/app/services/matrix-service.ts
  - packages/host/app/routes/index.gts
  - packages/host/app/utils/login-token.ts
  - packages/host/app/components/operator-mode/account-menu/**
  - packages/host/app/components/operator-mode/profile-info-popover.gts
  - packages/host/app/components/operator-mode/other-tab-switched.gts
---

# 060. Change the account a page acts as only by loading the page again

Card code runs in the app page with no sandbox, so whatever the running page
receives, its cards receive too, and code an account loaded keeps running
until the page goes away. So the app changes the account it acts as only by a
fresh page load that takes the incoming account's credential before any card
code loads. This binds every feature that changes who the page acts as: the
account switcher today, and any later view-as, impersonation or delegated
session. ADR 005 §1.7 covers how the secure origin hands the credential over.

## 1. Decision

### 1.1. A new account arrives only in a new page

The app MUST NOT change the account a running page acts as. An incoming
account's credential MUST reach the app only in the URL of a top-level
navigation, and the app MUST take it out of the URL and redeem it before any
card code loads. No channel into a running page, such as `postMessage`, a
`MessageChannel`, `BroadcastChannel` or shared storage, MAY carry an
account's credential.

### 1.2. The order of a switch

The app MUST redeem the incoming credential before it signs the outgoing
account out, so a credential that fails leaves the outgoing account signed
in. It MUST then send the request that signs out the outgoing account's Matrix
device, and forget its realm session tokens, before it boots the incoming
account. The boot MUST NOT wait for that request's answer, and the request MUST
be able to finish after the page goes away. If the request fails while the page
is open, the app MUST report the failure to client telemetry once the incoming
account is up, unless the outgoing session had already ended. If that account
doesn't boot, the failure MAY go unreported. Unsaved edits SHOULD be sent before
the page leaves for the secure origin, within the time limit sign-out uses.

### 1.3. Other tabs

A tab that sees the stored session change to another account MUST stop
acting as the old account: it MUST make no further request as that account,
and MUST show an alert that names the new account and offers to reload. The
alert MUST NOT be modal: the page stays visible, with its text selectable and
its fields read-only, so whatever was typed there can be copied out first.
The tab MUST NOT reload on its own, so nothing typed there is lost without
warning.

## 2. Rationale

The proof of concept switched in place: the framed account list posted the
new account's login token to the running app page. Any card on the page can
add its own `message` listener and receive that token, or wrap the app's
switch method, and whoever redeems it first gets a device as the new account.
Switching from a low-access test account to an admin account would hand the
admin account to every card the test account had open. The old account's
modules, timers, listeners and patched globals also stayed alive in the new
session; signing out resets the app's services but can't unload code that
has run. Only a page load separates two accounts [1].

Signing the outgoing device out can take the Matrix server many seconds when
its database is slow, and nothing in the incoming account's boot depends on
the answer. The request goes out before the boot, rather than after it, so a
boot that fails can't stop it from being sent.

A page load costs about what opening a new tab does. The cards that were open
come back from the URL's operator mode state, so a switch lands on the same
card.

## 3. Considered options

- **A fresh page load per switch, chosen.**
- **Switching in place, with the token over `postMessage`.** Card code on the
  page receives the token, and the old account's code keeps running.
- **Another channel into the running page, such as a `MessageChannel`.** The
  same problem: whatever the page receives, its cards can receive.
- **Tearing the app's services down in place.** It can't unload modules,
  timers or listeners card code installed.
- **Other tabs reloading on their own.** It loses anything typed there
  without warning.
- **A different account in each tab.** It needs a session per tab in both the
  app and the secure origin, and the app shares one stored Matrix session
  across tabs.

## 4. Sources

1. Account switcher spec, §4.1, and its proof of concept, #7896.

## 5. Remediation

Known gaps are listed in [remediation/060.md](remediation/060.md).
