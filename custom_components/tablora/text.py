"""The start page."""

from __future__ import annotations

from dataclasses import dataclass

from homeassistant.components.text import TextEntity, TextEntityDescription
from homeassistant.const import MAX_LENGTH_STATE_STATE, EntityCategory
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .const import CONFIG
from .coordinator import TabloraConfigEntry
from .entity import TabloraDescription, TabloraEntity, add_entities

PARALLEL_UPDATES = 0


@dataclass(frozen=True, kw_only=True)
class TabloraTextDescription(TabloraDescription, TextEntityDescription):
    """The key is the name of the setting."""


TEXTS = (
    TabloraTextDescription(
        key="url",
        permission=CONFIG,
        entity_category=EntityCategory.CONFIG,
        native_max=MAX_LENGTH_STATE_STATE,
    ),
)


class TabloraText(TabloraEntity, TextEntity):
    """A setting of the tablet."""

    @property
    def native_value(self) -> str | None:
        """Return the setting; a state cannot be longer than this."""
        value = self.tablet.get(self.entity_description.key)
        return None if value is None else value[:MAX_LENGTH_STATE_STATE]

    async def async_set_value(self, value: str) -> None:
        """Change the setting."""
        key = self.entity_description.key
        await self._send(lambda client, i: client.configure(i, {key: value}))


async def async_setup_entry(
    hass: HomeAssistant,
    entry: TabloraConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Add the entities of this platform."""
    add_entities(entry, async_add_entities, TabloraText, TEXTS)
