"""Boxel hand-off: a Synapse module that adds the `ai.boxel.login.handoff`
login type, which signs the app in with a hand-off token the realm server
minted (ADR 061).

A switch between accounts hands the app a single-use credential for the
incoming account. Synapse's own login token can be minted only once a minute
per account, so a switch hands off a hand-off token instead. The realm server
mints it under the secure window's session, stores only its hash, and chooses
the Matrix device it signs in as. This module redeems it:

    POST <realm_server_url>/_handoff-redeem
    Authorization: Bearer <shared_secret>
    {"token": "<the hand-off token>", "user_id": "<the login's user>",
     "device_id": "<the login's device>"}

The realm server marks the token used in the same step that finds it, and
only when the token was minted for that user and device, so a login that
names another one spends nothing. It answers `200` with
`{"user_id": ..., "device_id": ...}`, and the module accepts the login only
when both match the login's own user and `device_id`. Anything
else, including an unreachable realm server, a non-200 answer and a body of
another shape, refuses the login: the module fails closed, since a homeserver
that can't check a token must not sign anyone in with it.

The login names its device at the top level of the submission, as every
Matrix login does. Synapse hands an auth checker only the fields its login
type declares, copied from the whole submission, so the type declares
`device_id` beside `token`, and Synapse then creates the device the
submission names.

A hand-off token signs in, and does nothing else. Synapse also offers every
login type a module registers as a way to re-authenticate in user-interactive
auth (changing the password, deactivating the account, deleting devices,
adding a 3PID), and asks the same auth checker without saying which it is.
So the module refuses unless the request it runs under is a login, before it
redeems anything: card code that holds the app's access token and a hand-off
token must not be able to set the account's password (ADR 005 §1.3).

Configuration, under `modules:` in homeserver.yaml:

    - module: boxel_handoff.BoxelHandoff
      config:
        realm_server_url: "https://realm-server.example"
        shared_secret: "<the realm server's MATRIX_MODULE_SECRET>"

References:
  - Synapse password auth provider callbacks:
    docs/modules/password_auth_provider_callbacks.md
"""

import logging
from dataclasses import dataclass
from typing import Any, Awaitable, Callable, Optional, Tuple

from synapse.logging.context import current_context
from synapse.module_api import ModuleApi
from synapse.module_api.errors import ConfigError

logger = logging.getLogger(__name__)

LOGIN_TYPE = "ai.boxel.login.handoff"
LOGIN_FIELDS = ("token", "device_id")



def is_login_request() -> bool:
    """Whether the request this runs under is a Matrix login, as opposed to a
    user-interactive auth re-authentication, which the auth checker can't tell
    apart from its fields alone. The logging context carries the request's
    path; without one, nothing is a login."""
    request = getattr(current_context(), "request", None)
    url = getattr(request, "url", None)
    if not isinstance(url, str):
        return False
    path = url.split("?", 1)[0]
    return path.startswith("/_matrix/client/") and path.endswith("/login")


AuthResult = Optional[Tuple[str, Optional[Callable[[Any], Awaitable[None]]]]]


@dataclass(frozen=True)
class HandoffConfig:
    realm_server_url: str
    shared_secret: str


class BoxelHandoff:
    def __init__(self, config: HandoffConfig, api: ModuleApi) -> None:
        self._config = config
        self._api = api
        api.register_password_auth_provider_callbacks(
            auth_checkers={(LOGIN_TYPE, LOGIN_FIELDS): self.check_auth}
        )

    @staticmethod
    def parse_config(config: Any) -> HandoffConfig:
        if not isinstance(config, dict):
            raise ConfigError("boxel_handoff: config must be a mapping")
        realm_server_url = config.get("realm_server_url")
        shared_secret = config.get("shared_secret")
        if not isinstance(realm_server_url, str) or not realm_server_url:
            raise ConfigError(
                "boxel_handoff: realm_server_url must be a non-empty string"
            )
        if not isinstance(shared_secret, str) or not shared_secret:
            raise ConfigError("boxel_handoff: shared_secret must be a non-empty string")
        return HandoffConfig(
            realm_server_url=realm_server_url.rstrip("/"),
            shared_secret=shared_secret,
        )

    async def check_auth(
        self, username: str, login_type: str, login_dict: dict
    ) -> AuthResult:
        if not is_login_request():
            logger.warning(
                "boxel_handoff: refusing a hand-off token outside a login, "
                "such as a re-authentication; it signs in and does nothing else"
            )
            return None
        token = login_dict.get("token")
        device_id = login_dict.get("device_id")
        if not isinstance(token, str) or not token:
            return None
        if not isinstance(device_id, str) or not device_id:
            return None
        try:
            user_id = self._api.get_qualified_user_id(username)
        except Exception:  # noqa: BLE001 - a name that isn't a user signs no one in
            return None
        # Synapse issues a session for whatever user an auth checker returns,
        # without checking it is one of its own. So the login must name a
        # user registered here, and the token is redeemed only then.
        # `check_user_exists` answers None for a remote or unknown user, and
        # the canonical capitalisation of a local one.
        user_id = await self._api.check_user_exists(user_id)
        if user_id is None:
            return None

        try:
            body = await self._api.http_client.post_json_get_json(
                f"{self._config.realm_server_url}/_handoff-redeem",
                {"token": token, "user_id": user_id, "device_id": device_id},
                headers={"Authorization": [f"Bearer {self._config.shared_secret}"]},
            )
        except Exception as e:  # noqa: BLE001 - every failure refuses the login
            logger.warning(
                "boxel_handoff: refusing a hand-off login as %s: "
                "the realm server could not redeem the token: %r",
                user_id,
                e,
            )
            return None

        if not isinstance(body, dict):
            logger.warning(
                "boxel_handoff: refusing a hand-off login as %s: "
                "the realm server answered with an unexpected body",
                user_id,
            )
            return None
        if body.get("user_id") != user_id or body.get("device_id") != device_id:
            logger.warning(
                "boxel_handoff: refusing a hand-off login as %s: "
                "the token was minted for another user or device",
                user_id,
            )
            return None
        return user_id, None
