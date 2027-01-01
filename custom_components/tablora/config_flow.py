"""Connecting to a server, from the user interface."""

from __future__ import annotations

from collections.abc import Mapping
import logging
from typing import Any

import voluptuous as vol

from homeassistant.config_entries import (
    SOURCE_REAUTH,
    SOURCE_RECONFIGURE,
    SOURCE_USER,
    ConfigFlow,
    ConfigFlowResult,
)
from homeassistant.const import CONF_TOKEN, CONF_URL
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.selector import TextSelector, TextSelectorConfig, TextSelectorType

from .client import (
    TabloraAuthError,
    TabloraCertificateError,
    TabloraCertificateNameError,
    TabloraClient,
    TabloraError,
    fetch_ca,
    normalize_url,
)
from .const import CONF_CA, DOMAIN

_LOGGER = logging.getLogger(__name__)

URL_FIELD = TextSelector(TextSelectorConfig(type=TextSelectorType.URL))
TOKEN_FIELD = TextSelector(TextSelectorConfig(type=TextSelectorType.PASSWORD))


class TabloraConfigFlow(ConfigFlow, domain=DOMAIN):
    """Asks for the address and the token, and if needed to trust the certificate."""

    VERSION = 1

    def __init__(self) -> None:
        """Start without data."""
        self._data: dict[str, Any] = {}
        self._fingerprint = ""

    async def async_step_user(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        """Add a server."""
        return await self._ask("user", user_input)

    async def async_step_reconfigure(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Change the address or the token, or trust a new certificate."""
        return await self._ask("reconfigure", user_input, self._get_reconfigure_entry().data)

    async def async_step_reauth(self, entry_data: Mapping[str, Any]) -> ConfigFlowResult:
        """The token does not work any more."""
        return await self.async_step_reauth_confirm()

    async def async_step_reauth_confirm(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Ask for a new token only."""
        data = self._get_reauth_entry().data
        errors: dict[str, str] = {}
        if user_input is not None:
            self._data = {**data, CONF_TOKEN: user_input[CONF_TOKEN].strip()}
            result = await self._try(errors)
            if result:
                return result
        return self.async_show_form(
            step_id="reauth_confirm",
            data_schema=vol.Schema({vol.Required(CONF_TOKEN): TOKEN_FIELD}),
            description_placeholders={"url": data[CONF_URL]},
            errors=errors,
        )

    async def async_step_certificate(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Let the user compare the fingerprint. Until then no token was sent."""
        errors: dict[str, str] = {}
        if user_input is not None:
            result = await self._try(errors)
            if result:
                return result
        return self.async_show_form(
            step_id="certificate",
            description_placeholders={"fingerprint": self._fingerprint},
            errors=errors,
        )

    async def _ask(
        self,
        step: str,
        user_input: dict[str, Any] | None,
        current: Mapping[str, Any] | None = None,
    ) -> ConfigFlowResult:
        errors: dict[str, str] = {}
        if user_input is not None:
            try:
                url = normalize_url(user_input[CONF_URL])
            except ValueError:
                errors[CONF_URL] = "invalid_url"
            else:
                self._data = {CONF_URL: url, CONF_TOKEN: user_input[CONF_TOKEN].strip()}
                if current and current.get(CONF_CA) and url == current[CONF_URL]:
                    self._data[CONF_CA] = current[CONF_CA]
                result = await self._try(errors)
                if result:
                    return result
        schema = vol.Schema(
            {vol.Required(CONF_URL): URL_FIELD, vol.Required(CONF_TOKEN): TOKEN_FIELD}
        )
        shown = {CONF_URL: (user_input or current or {}).get(CONF_URL)}
        return self.async_show_form(
            step_id=step,
            data_schema=self.add_suggested_values_to_schema(schema, shown),
            errors=errors,
        )

    async def _try(self, errors: dict[str, str]) -> ConfigFlowResult | None:
        """Connect with what is filled in. Returns the next step, or None with the reason in `errors`."""
        client = TabloraClient(
            async_get_clientsession(self.hass),
            self._data[CONF_URL],
            self._data[CONF_TOKEN],
            self._data.get(CONF_CA),
        )
        try:
            token = (await client.about()).get("token") or {}
        except TabloraAuthError:
            errors["base"] = "invalid_auth"
        except TabloraCertificateNameError:
            errors["base"] = "certificate_name"
        except TabloraCertificateError:
            return await self._show_certificate(errors)
        except TabloraError as err:
            _LOGGER.warning("Connecting to the Tablora server failed: %s", err)
            errors["base"] = "cannot_connect"
        else:
            if not token.get("events"):
                errors["base"] = "too_old"
            elif not token.get("serviceAccount"):
                errors["base"] = "no_service_account"
            else:
                return await self._finish(token)
        return None

    async def _show_certificate(self, errors: dict[str, str]) -> ConfigFlowResult | None:
        try:
            ca, fingerprint = await self.hass.async_add_executor_job(
                fetch_ca, self._data[CONF_URL]
            )
        except TabloraError:
            errors["base"] = "cannot_connect"
            return None
        if ca == self._data.get(CONF_CA):
            # Trusted already, so asking again does not help. It has expired, for example.
            errors["base"] = "certificate_invalid"
            return None
        self._data[CONF_CA] = ca
        self._fingerprint = fingerprint
        return await self.async_step_certificate()

    async def _finish(self, token: dict[str, Any]) -> ConfigFlowResult:
        """Save. Another service account on the same server may take over an entry."""
        entry = None
        if self.source == SOURCE_REAUTH:
            entry = self._get_reauth_entry()
        elif self.source == SOURCE_RECONFIGURE:
            entry = self._get_reconfigure_entry()
        existing = await self.async_set_unique_id(
            token["id"], raise_on_progress=self.source == SOURCE_USER
        )
        if entry is None:
            self._abort_if_unique_id_configured()
            title = self._data[CONF_URL].removeprefix("https://")
            return self.async_create_entry(title=title, data=self._data)
        if existing and existing.entry_id != entry.entry_id:
            return self.async_abort(reason="already_configured")
        return self.async_update_reload_and_abort(entry, unique_id=token["id"], data=self._data)
