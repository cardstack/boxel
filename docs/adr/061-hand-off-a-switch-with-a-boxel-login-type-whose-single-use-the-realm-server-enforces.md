---
status: proposed
date: 2026-12-14
scope:
  - packages/matrix/support/synapse/modules/*.py
  - packages/realm-server/main.ts
  - packages/realm-server/lib/handoff-tokens.ts
  - packages/realm-server/handlers/handle-handoff-token.ts
  - packages/postgres/migrations/*_add-handoff-tokens.js
  - packages/host/app/utils/login-token.ts
---

# 061. Hand off a switch with a Boxel login type whose single use the realm server enforces

A switch between accounts hands the app a credential for the incoming account
(ADR 005 §1.7, ADR 060 §1.1). Synapse's own login token can be minted only
once a minute per account, and the limit can't be configured, so a switch
hands off a Boxel hand-off token instead. The realm server mints it and
enforces its single use; a Synapse module, `boxel_handoff`, adds the
`ai.boxel.login.handoff` login type that redeems it. Sign-in and the CLI stay
on login tokens.

## 1. Decision

### 1.1. Minting

The realm server MUST mint a hand-off token only for a live secure session,
and only for a request whose `Origin` is the secure origin's, as it mints a
login token (ADR 005 §1.7). It MUST choose the Matrix device id the token
signs in as, and MUST bind the secure session to that device (ADR 005 §1.8).
It MUST store only a hash of the token, beside its user, its device id, the
secure session it was minted under, its expiry and when it was used. A token
MUST expire 2 minutes after it is minted. The realm server MUST limit how
many tokens a user mints, and SHOULD allow about 20 a minute.

### 1.2. Redeeming

The app MUST redeem a hand-off token only by a Matrix login of type
`ai.boxel.login.handoff`, naming the user, the token and the device id. The
module MUST send the token to the realm server with the login's user and
device id. The realm server MUST mark the token used in the same statement
that finds it, and only when it was minted for that user and device, so a
login that names another one spends nothing. It MUST answer the token's user
and device id. The module MUST accept the login only when both match the
login's, and MUST refuse it on any other answer, including an unreachable
realm server. A token MUST sign in at most once. Synapse also offers a
module's login type as a user-interactive auth re-authentication, and asks the
same checker, so the module MUST refuse, before it redeems anything, unless
the request is a login: a hand-off token MUST NOT change the password,
deactivate the account, delete devices or add a 3PID.

### 1.3. Ending

The realm server MUST delete a user's unredeemed hand-off tokens when their
password changes or is reset, and the tokens minted under a secure session
when that session ends.

### 1.4. The module secret

Every Boxel Synapse module MUST call the realm server with one shared secret,
`MATRIX_MODULE_SECRET`. The realm server MUST read `MATRIX_INVITE_CHECK_SECRET`
when `MATRIX_MODULE_SECRET` is unset. The registration secret
(`MATRIX_REGISTRATION_SHARED_SECRET`) MUST NOT be reused for a module.

### 1.5. Deployment

Every homeserver paired with a Boxel realm server MUST load `boxel_handoff`
(ADR 004). A deployment MUST NOT mint hand-off tokens until its homeserver
lists the login type; the realm server mints them only while
`ACCOUNT_SWITCHER_ENABLED` is `true`. A deployment's `rc_login.address` and
`rc_login.account` SHOULD allow a person to switch several times a minute,
since hand-off logins count against both. The app MUST NOT fall back to a
login token when a hand-off fails.

## 2. Rationale

Synapse mints a login token for an account at most once a minute, hard-coded,
so a person testing a policy role by role would wait up to a minute on most
switches [1]. A login type the realm server backs has no such limit, and its
rate is the realm server's to choose.

Synapse hands a module's auth checker only the fields its login type
declares, copied from the whole login submission, and then creates the device
the submission's top-level `device_id` names [2]. So a type that declares
`token` and `device_id` lets the module check the device against the one the
realm server bound the secure session to, with no other channel.

Every module login counts against `rc_login.address` and `rc_login.account`
[2]. Their defaults allow a burst of 5 and then about one login every 5.5
minutes; development and test raise them to 10000.

Both Boxel modules run in one Synapse process with their settings in one
`homeserver.yaml`, so a secret per module would protect nothing. On the
redemption route the secret is worth little anyway: it lets the caller use up
a token they already hold.

## 3. Considered options

- **A Boxel login type backed by the realm server, chosen.**
- **Synapse's login tokens.** One per account a minute, not configurable.
- **Spare login tokens minted ahead and kept on the secure origin.** Still
  one switch into an account a minute after a burst of two, and they need a
  hidden frame mounted at all times to refresh them.
- **Raising `token_timeout`.** It doesn't lift the per-minute limit, and it
  gives a crafted sign-in link longer to work.
- **A JWT the module checks itself.** Making it single-use needs storage on
  the Synapse side.
- **Handing the app an access token.** It skips the device the realm server
  binds the secure session to.
- **Detecting the module and falling back to login tokens.** Two ways of
  handing off to review and test, for a module every deployment loads anyway.
- **Moving every hand-off to the new type at once.** A module failure would
  stop every sign-in. Sign-in and the CLI can move once the module has run
  in production for a while.
- **A secret per module, or reusing the registration secret.** The first
  protects nothing in one process; the second registers any account,
  administrators included.

## 4. Sources

1. `packages/matrix/support/synapse/dev/homeserver.yaml`, the comment under
   `login_via_existing_session`.
2. Synapse v1.163.0: `AuthHandler.validate_login` builds `login_dict` from
   the fields a module's login type declares; `LoginRestServlet._complete_login`
   takes `device_id` from the submission and calls
   `_account_ratelimiter.ratelimit` for the user; `_do_other_login` runs after
   `_address_ratelimiter.ratelimit`; `RatelimitConfig` defaults
   `rc_login.address` and `rc_login.account` to `per_second: 0.003`,
   `burst_count: 5`.
3. Account switcher spec, §4.7 and §8.2.

## 5. Remediation

Known gaps are listed in [remediation/061.md](remediation/061.md).
