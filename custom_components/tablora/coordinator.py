"""Keeps the tablets up to date over the connection for live updates."""

from __future__ import annotations

import asyncio
import logging
import random
from typing import Any

import aiohttp

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers import device_registry as dr
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator, UpdateFailed

from .client import TabloraAuthError, TabloraClient, TabloraError
from .const import DOMAIN

_LOGGER = logging.getLogger(__name__)

FIRST_MESSAGE = 15
MIN_DELAY = 1
MAX_DELAY = 300
# The server closes the connection with this code when the permissions changed.
PERMISSIONS_CHANGED = 4003

type Tablets = dict[str, dict[str, Any]]
type TabloraConfigEntry = ConfigEntry[TabloraCoordinator]


class TabloraCoordinator(DataUpdateCoordinator[Tablets]):
    """The data is what the server sent last, per id of a tablet."""

    config_entry: TabloraConfigEntry

    def __init__(
        self, hass: HomeAssistant, entry: TabloraConfigEntry, client: TabloraClient
    ) -> None:
        """Initialize without an interval, because the server sends every change."""
        super().__init__(hass, _LOGGER, config_entry=entry, name=DOMAIN)
        self.client = client
        self.permissions: list[str] = []
        self.data = {}
        self._described: dict[str, tuple[Any, ...]] = {}

    async def _async_update_data(self) -> Tablets:
        """Somebody asks for an update: there is nothing newer than what was sent."""
        if not self.last_update_success:
            raise UpdateFailed("Not connected to the Tablora server")
        return self.data

    async def async_start(self) -> None:
        """Connect and get the first list. Errors are for the setup of the entry."""
        self.permissions = await self._permissions()
        ws = await self._open()
        self.config_entry.async_create_background_task(
            self.hass, self._run(ws), f"{DOMAIN} live updates"
        )

    async def _permissions(self) -> list[str]:
        token = (await self.client.about()).get("token") or {}
        if not token.get("events"):
            raise TabloraError("This version of the Tablora server is too old")
        return sorted(token["permissions"])

    async def _open(self) -> aiohttp.ClientWebSocketResponse:
        """Connect; the first message is the complete list."""
        ws = await self.client.listen()
        try:
            async with asyncio.timeout(FIRST_MESSAGE):
                message = self.client.parse(await ws.receive())
            if not message or message.get("type") != "devices":
                raise TabloraError("The server sent no list of tablets")
            self._apply(message)
        except TimeoutError as err:
            await ws.close()
            raise TabloraError("The server sent no list of tablets") from err
        except BaseException:
            await ws.close()
            raise
        return ws

    async def _run(self, ws: aiohttp.ClientWebSocketResponse) -> None:
        """Read until the connection breaks, and connect again."""
        while True:
            try:
                async for raw in ws:
                    if message := self.client.parse(raw):
                        self._apply(message)
            finally:
                await ws.close()
            if ws.close_code != PERMISSIONS_CHANGED:
                self.async_set_update_error(TabloraError("The connection was lost"))
            delay = MIN_DELAY
            while True:
                # Not all at the same time after a restart of the server.
                await asyncio.sleep(delay * random.uniform(1, 1.5))
                try:
                    permissions = await self._permissions()
                    if permissions != self.permissions:
                        # Other entities are possible now.
                        self.hass.config_entries.async_schedule_reload(self.config_entry.entry_id)
                        return
                    ws = await self._open()
                    break
                except TabloraAuthError as err:
                    self.async_set_update_error(err)
                    self.config_entry.async_start_reauth(self.hass)
                    return
                except TabloraError as err:
                    self.async_set_update_error(err)
                    delay = min(delay * 2, MAX_DELAY)

    @callback
    def _apply(self, message: dict[str, Any]) -> None:
        match message.get("type"):
            case "devices":
                data = {d["id"]: d for d in message["devices"]}
            case "device":
                data = {**self.data, message["device"]["id"]: message["device"]}
            case "removed":
                data = {k: d for k, d in self.data.items() if k != message["id"]}
            case _:
                return  # of a newer server
        self._update_registry(data)
        self.async_set_updated_data(data)

    @callback
    def _update_registry(self, data: Tablets) -> None:
        """Follow names and versions, and remove tablets that are gone."""
        registry = dr.async_get(self.hass)
        entry_id = self.config_entry.entry_id
        for device_id, tablet in data.items():
            info = tablet["info"]
            described = (
                tablet["name"],
                info.get("manufacturer"),
                info.get("model"),
                info.get("versionName"),
            )
            if self._described.get(device_id) == described:
                continue
            self._described[device_id] = described
            name, manufacturer, model, version = described
            registry.async_get_or_create(
                config_entry_id=entry_id,
                identifiers={(DOMAIN, device_id)},
                name=name,
                manufacturer=manufacturer,
                model=model,
                sw_version=version,
                configuration_url=f"{self.client.url}/#/device/{device_id}",
            )
        known = {(DOMAIN, device_id) for device_id in data}
        for device in dr.async_entries_for_config_entry(registry, entry_id):
            if not device.identifiers & known:
                registry.async_update_device(device.id, remove_config_entry_id=entry_id)
        self._described = {k: v for k, v in self._described.items() if k in data}
