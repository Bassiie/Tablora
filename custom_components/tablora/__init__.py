"""Tablora: tablets as devices in Home Assistant."""

from __future__ import annotations

from homeassistant.const import CONF_TOKEN, CONF_URL, Platform
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ConfigEntryAuthFailed, ConfigEntryNotReady
from homeassistant.helpers.aiohttp_client import async_get_clientsession

from .client import TabloraAuthError, TabloraClient, TabloraError
from .const import CONF_CA
from .coordinator import TabloraConfigEntry, TabloraCoordinator

PLATFORMS = [
    Platform.BINARY_SENSOR,
    Platform.BUTTON,
    Platform.NOTIFY,
    Platform.NUMBER,
    Platform.SENSOR,
    Platform.SWITCH,
    Platform.TEXT,
    Platform.UPDATE,
]


async def async_setup_entry(hass: HomeAssistant, entry: TabloraConfigEntry) -> bool:
    """Connect to the server."""
    client = TabloraClient(
        async_get_clientsession(hass),
        entry.data[CONF_URL],
        entry.data[CONF_TOKEN],
        entry.data.get(CONF_CA),
    )
    coordinator = TabloraCoordinator(hass, entry, client)
    try:
        await coordinator.async_start()
    except TabloraAuthError as err:
        raise ConfigEntryAuthFailed(str(err)) from err
    except TabloraError as err:
        raise ConfigEntryNotReady(str(err)) from err
    entry.runtime_data = coordinator
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    return True


async def async_unload_entry(hass: HomeAssistant, entry: TabloraConfigEntry) -> bool:
    """Home Assistant ends the connection itself."""
    return await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
