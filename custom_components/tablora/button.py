"""Reloading the page and restarting the tablet."""

from __future__ import annotations

from dataclasses import dataclass

from homeassistant.components.button import (
    ButtonDeviceClass,
    ButtonEntity,
    ButtonEntityDescription,
)
from homeassistant.const import EntityCategory
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .const import CONTROL
from .coordinator import TabloraConfigEntry
from .entity import TabloraDescription, TabloraEntity, add_entities

PARALLEL_UPDATES = 0


@dataclass(frozen=True, kw_only=True)
class TabloraButtonDescription(TabloraDescription, ButtonEntityDescription):
    """The key is the command."""


BUTTONS = (
    TabloraButtonDescription(key="reload", permission=CONTROL),
    TabloraButtonDescription(
        key="reboot",
        permission=CONTROL,
        device_class=ButtonDeviceClass.RESTART,
        entity_category=EntityCategory.CONFIG,
    ),
)


class TabloraButton(TabloraEntity, ButtonEntity):
    """A command without a value."""

    async def async_press(self) -> None:
        """Give the command."""
        await self._send(lambda client, i: client.action(i, self.entity_description.key))


async def async_setup_entry(
    hass: HomeAssistant,
    entry: TabloraConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Add the entities of this platform."""
    add_entities(entry, async_add_entities, TabloraButton, BUTTONS)
