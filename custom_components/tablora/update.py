"""Updates of the Tablora app on the tablet."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from homeassistant.components.update import (
    UpdateDeviceClass,
    UpdateEntity,
    UpdateEntityDescription,
    UpdateEntityFeature,
)
from homeassistant.const import EntityCategory
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .const import APPS
from .coordinator import TabloraConfigEntry
from .entity import TabloraDescription, TabloraEntity, add_entities

PARALLEL_UPDATES = 0


@dataclass(frozen=True, kw_only=True)
class TabloraUpdateDescription(TabloraDescription, UpdateEntityDescription):
    """The update of the app itself."""


UPDATES = (
    TabloraUpdateDescription(
        key="update",
        device_class=UpdateDeviceClass.FIRMWARE,
        entity_category=EntityCategory.CONFIG,
    ),
)


class TabloraUpdate(TabloraEntity, UpdateEntity):
    """Everybody sees the version; installing needs a permission."""

    @property
    def supported_features(self) -> UpdateEntityFeature:
        """Return whether it can be installed from here."""
        if APPS in self.coordinator.permissions:
            return UpdateEntityFeature.INSTALL
        return UpdateEntityFeature(0)

    @property
    def installed_version(self) -> str | None:
        """Return the version on the tablet."""
        return self.tablet.get("info", {}).get("versionName")

    @property
    def latest_version(self) -> str | None:
        """Return the version on the server, if that is newer."""
        update = self.tablet.get("update")
        return update["version"] if update else self.installed_version

    async def async_install(self, version: str | None, backup: bool, **kwargs: Any) -> None:
        """Install the version of the server."""
        if not (update := self.tablet.get("update")):
            raise HomeAssistantError("There is no newer version")
        await self._send(lambda client, i: client.install(i, update["id"]))


async def async_setup_entry(
    hass: HomeAssistant,
    entry: TabloraConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Add the entities of this platform."""
    add_entities(entry, async_add_entities, TabloraUpdate, UPDATES)
