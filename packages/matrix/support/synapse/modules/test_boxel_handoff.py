"""Unit tests for BoxelHandoff.

The realm server's answers are stubbed on the mocked `module_api`, so there is
no Synapse boot, DB, network or Docker stack involved - just the module's
reading of the answer, and its fail-closed handling of everything else. They
import the real `synapse.*` types, so they must run inside the pinned Synapse
image (see scripts/test-synapse-modules.sh).
"""

import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from boxel_handoff import LOGIN_FIELDS, LOGIN_TYPE, BoxelHandoff, HandoffConfig
from synapse.module_api.errors import ConfigError

CONFIG = HandoffConfig(
    realm_server_url="https://realm-server.example",
    shared_secret="the shared secret",
)
USER = "@jamie:localhost"
DEVICE = "BOXELSWITCH1"


def make_module(answer=None, error=None, users=(USER,)):
    module_api = Mock()
    module_api.server_name = "localhost"
    module_api.get_qualified_user_id = Mock(
        side_effect=lambda name: name if name.startswith("@") else f"@{name}:localhost"
    )
    # Like Synapse's own lookup: case-insensitive, answering the registered
    # spelling, and None for anyone not registered on this homeserver.
    module_api.check_user_exists = AsyncMock(
        side_effect=lambda user_id: next(
            (u for u in users if u.lower() == user_id.lower()), None
        )
    )
    if error is not None:
        module_api.http_client.post_json_get_json = AsyncMock(side_effect=error)
    else:
        module_api.http_client.post_json_get_json = AsyncMock(return_value=answer)
    return BoxelHandoff(CONFIG, module_api), module_api


LOGIN_URL = "/_matrix/client/v3/login"


def context_for(url):
    # The logging context Synapse runs a request under, carrying its path.
    request = None if url is None else SimpleNamespace(url=url)
    return SimpleNamespace(request=request)


async def check(module, username=USER, token="tok", device_id=DEVICE, url=LOGIN_URL):
    login_dict = {}
    if token is not None:
        login_dict["token"] = token
    if device_id is not None:
        login_dict["device_id"] = device_id
    with patch("boxel_handoff.current_context", return_value=context_for(url)):
        return await module.check_auth(username, LOGIN_TYPE, login_dict)


class RegistrationTest(unittest.TestCase):
    def test_registers_the_login_type_with_token_and_device_id(self):
        _, module_api = make_module()
        checkers = module_api.register_password_auth_provider_callbacks.call_args.kwargs[
            "auth_checkers"
        ]
        self.assertEqual(list(checkers), [("ai.boxel.login.handoff", ("token", "device_id"))])
        self.assertEqual(LOGIN_FIELDS, ("token", "device_id"))


class ParseConfigTest(unittest.TestCase):
    def test_reads_and_trims_the_realm_server_url(self):
        config = BoxelHandoff.parse_config(
            {"realm_server_url": "https://rs.example/", "shared_secret": "s"}
        )
        self.assertEqual(config.realm_server_url, "https://rs.example")
        self.assertEqual(config.shared_secret, "s")

    def test_refuses_missing_settings(self):
        for config in (
            None,
            {},
            {"realm_server_url": "https://rs.example"},
            {"shared_secret": "s"},
            {"realm_server_url": "", "shared_secret": "s"},
            {"realm_server_url": "https://rs.example", "shared_secret": ""},
        ):
            with self.assertRaises(ConfigError, msg=repr(config)):
                BoxelHandoff.parse_config(config)


class CheckAuthTest(unittest.IsolatedAsyncioTestCase):
    async def test_accepts_a_token_the_realm_server_redeems_for_this_user_and_device(self):
        module, module_api = make_module({"user_id": USER, "device_id": DEVICE})
        self.assertEqual(await check(module), (USER, None))
        call = module_api.http_client.post_json_get_json.await_args
        self.assertEqual(call.args[0], "https://realm-server.example/_handoff-redeem")
        self.assertEqual(
            call.args[1], {"token": "tok", "user_id": USER, "device_id": DEVICE}
        )
        self.assertEqual(
            call.kwargs["headers"], {"Authorization": ["Bearer the shared secret"]}
        )

    async def test_accepts_a_login_on_the_r0_path(self):
        module, _ = make_module({"user_id": USER, "device_id": DEVICE})
        self.assertEqual(
            await check(module, url="/_matrix/client/r0/login?foo=1"), (USER, None)
        )

    async def test_refuses_without_redeeming_outside_a_login(self):
        # User-interactive auth offers the login type as a re-authentication
        # for these, and asks the same checker.
        for url in (
            "/_matrix/client/v3/account/password",
            "/_matrix/client/v3/account/deactivate",
            "/_matrix/client/v3/delete_devices",
            "/_matrix/client/v3/account/3pid/add",
            "/_matrix/client/v3/login/sso/redirect",
            None,
        ):
            module, module_api = make_module({"user_id": USER, "device_id": DEVICE})
            self.assertIsNone(await check(module, url=url), repr(url))
            module_api.http_client.post_json_get_json.assert_not_awaited()

    async def test_qualifies_a_bare_localpart(self):
        module, _ = make_module({"user_id": USER, "device_id": DEVICE})
        self.assertEqual(await check(module, username="jamie"), (USER, None))

    async def test_refuses_without_redeeming_a_user_not_registered_here(self):
        for username in ("@jamie:other.example", "@nobody:localhost"):
            module, module_api = make_module({"user_id": username, "device_id": DEVICE})
            self.assertIsNone(await check(module, username=username), username)
            module_api.http_client.post_json_get_json.assert_not_awaited()

    async def test_signs_in_the_registered_spelling_of_the_user(self):
        module, module_api = make_module({"user_id": USER, "device_id": DEVICE})
        self.assertEqual(await check(module, username="@Jamie:localhost"), (USER, None))
        call = module_api.http_client.post_json_get_json.await_args
        self.assertEqual(call.args[1]["user_id"], USER, "redeemed for the registered spelling")

    async def test_refuses_a_token_minted_for_another_user(self):
        module, _ = make_module({"user_id": "@avery:localhost", "device_id": DEVICE})
        self.assertIsNone(await check(module))

    async def test_refuses_a_token_minted_for_another_device(self):
        module, _ = make_module({"user_id": USER, "device_id": "OTHERDEVICE"})
        self.assertIsNone(await check(module))

    async def test_refuses_when_the_realm_server_cant_redeem(self):
        module, _ = make_module(error=Exception("403 used or expired"))
        self.assertIsNone(await check(module))

    async def test_refuses_an_unexpected_body(self):
        for body in (None, [], "ok", {}, {"user_id": USER}):
            module, _ = make_module(body)
            self.assertIsNone(await check(module), repr(body))

    async def test_refuses_without_asking_when_a_field_is_empty(self):
        for kwargs in ({"token": ""}, {"device_id": ""}, {"token": None}, {"device_id": None}):
            module, module_api = make_module({"user_id": USER, "device_id": DEVICE})
            self.assertIsNone(await check(module, **kwargs), repr(kwargs))
            module_api.http_client.post_json_get_json.assert_not_awaited()


if __name__ == "__main__":
    unittest.main()
