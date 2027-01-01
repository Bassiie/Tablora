"""Speaking and showing a message."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from homeassistant.components.notify import NotifyEntity, NotifyEntityDescription
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .const import CONTROL
from .coordinator import TabloraConfigEntry
from .entity import TabloraDescription, TabloraEntity, add_entities

PARALLEL_UPDATES = 0


@dataclass(frozen=True, kw_only=True)
class TabloraNotifyDescription(TabloraDescription, NotifyEntityDescription):
    """The key is the command; `args` go with the text."""

    args: dict[str, Any] = field(default_factory=dict)


NOTIFIERS = (
    TabloraNotifyDescription(key="speak", permission=CONTROL),
    # On top of everything, and not as a notification that nobody sees.
    TabloraNotifyDescription(key="message", permission=CONTROL, args={"top": True}),
)


class TabloraNotify(TabloraEntity, NotifyEntity):
    """Something that takes a text."""

    entity_description: TabloraNotifyDescription

    async def async_send_message(self, message: str, title: str | None = None) -> None:
        """Send the text."""
        d = self.entity_description
        await self._send(lambda client, i: client.action(i, d.key, {**d.args, "text": message}))


async def async_setup_entry(
    hass: HomeAssistant,
    entry: TabloraConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Add the entities of this platform."""
    add_entities(entry, async_add_entities, TabloraNotify, NOTIFIERS)
