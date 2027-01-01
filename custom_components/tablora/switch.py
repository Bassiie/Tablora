"""The screen and kiosk mode."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

from homeassistant.components.switch import SwitchEntity, SwitchEntityDescription
from homeassistant.const import EntityCategory
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .client import TabloraClient
from .const import CONFIG, CONTROL
from .coordinator import TabloraConfigEntry
from .entity import TabloraDescription, TabloraEntity, add_entities

PARALLEL_UPDATES = 0


@dataclass(frozen=True, kw_only=True)
class TabloraSwitchDescription(TabloraDescription, SwitchEntityDescription):
    """`value` reads it from the tablet and `turn` changes it."""

    value: Callable[[dict[str, Any]], bool | None]
    turn: Callable[[TabloraClient, str, bool], Awaitable[None]]


SWITCHES = (
    TabloraSwitchDescription(
        key="screen",
        permission=CONTROL,
        value=lambda tablet: tablet["state"].get("screen"),
        turn=lambda client, tablet_id, on: client.action(tablet_id, "screen", {"on": on}),
    ),
    TabloraSwitchDescription(
        key="kiosk",
        permission=CONFIG,
        entity_category=EntityCategory.CONFIG,
        value=lambda tablet: tablet.get("kiosk"),
        turn=lambda client, tablet_id, on: client.configure(tablet_id, {"kiosk": on}),
    ),
)


class TabloraSwitch(TabloraEntity, SwitchEntity):
    """Something that can be turned on and off."""

    entity_description: TabloraSwitchDescription

    @property
    def is_on(self) -> bool | None:
        """Return whether it is on."""
        return self.entity_description.value(self.tablet) if self.tablet else None

    async def async_turn_on(self, **kwargs: Any) -> None:
        """Turn it on."""
        await self._send(lambda client, i: self.entity_description.turn(client, i, True))

    async def async_turn_off(self, **kwargs: Any) -> None:
        """Turn it off."""
        await self._send(lambda client, i: self.entity_description.turn(client, i, False))


async def async_setup_entry(
    hass: HomeAssistant,
    entry: TabloraConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Add the entities of this platform."""
    add_entities(entry, async_add_entities, TabloraSwitch, SWITCHES)
