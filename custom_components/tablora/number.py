"""Brightness and volume."""

from __future__ import annotations

from dataclasses import dataclass

from homeassistant.components.number import NumberEntity, NumberEntityDescription
from homeassistant.const import PERCENTAGE
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .const import CONTROL
from .coordinator import TabloraConfigEntry
from .entity import TabloraDescription, TabloraEntity, add_entities

PARALLEL_UPDATES = 0


@dataclass(frozen=True, kw_only=True)
class TabloraNumberDescription(TabloraDescription, NumberEntityDescription):
    """The key is both the value in the state and the command."""


NUMBERS = tuple(
    TabloraNumberDescription(
        key=key,
        permission=CONTROL,
        native_min_value=0,
        native_max_value=100,
        native_step=1,
        native_unit_of_measurement=PERCENTAGE,
    )
    for key in ("brightness", "volume")
)


class TabloraNumber(TabloraEntity, NumberEntity):
    """A percentage that can be set."""

    @property
    def native_value(self) -> float | None:
        """Return the value."""
        return self.state_of_tablet.get(self.entity_description.key)

    async def async_set_native_value(self, value: float) -> None:
        """Set the value."""
        key = self.entity_description.key
        await self._send(lambda client, i: client.action(i, key, {"value": round(value)}))


async def async_setup_entry(
    hass: HomeAssistant,
    entry: TabloraConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Add the entities of this platform."""
    add_entities(entry, async_add_entities, TabloraNumber, NUMBERS)
