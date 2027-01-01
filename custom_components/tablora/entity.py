"""What all entities of a tablet have in common."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass
from typing import Any

from homeassistant.core import callback
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.device_registry import DeviceInfo
from homeassistant.helpers.entity import EntityDescription
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback
from homeassistant.helpers.update_coordinator import CoordinatorEntity

from .client import TabloraClient, TabloraError
from .const import DOMAIN
from .coordinator import TabloraConfigEntry, TabloraCoordinator


@dataclass(frozen=True, kw_only=True)
class TabloraDescription(EntityDescription):
    """`permission` is what the service account needs; `exists` whether a tablet has this."""

    permission: str | None = None
    exists: Callable[[dict[str, Any]], bool] = lambda tablet: True


class TabloraEntity(CoordinatorEntity[TabloraCoordinator]):
    """One entity of one tablet."""

    _attr_has_entity_name = True
    entity_description: TabloraDescription

    def __init__(
        self, coordinator: TabloraCoordinator, tablet_id: str, description: TabloraDescription
    ) -> None:
        """Link the entity to the device of the tablet."""
        super().__init__(coordinator)
        self.entity_description = description
        self._attr_translation_key = description.translation_key or description.key.lower()
        self._tablet_id = tablet_id
        self._attr_unique_id = f"{tablet_id}_{description.key}"
        self._attr_device_info = DeviceInfo(identifiers={(DOMAIN, tablet_id)})

    @property
    def tablet(self) -> dict[str, Any]:
        """What the server sent last."""
        return self.coordinator.data.get(self._tablet_id, {})

    @property
    def state_of_tablet(self) -> dict[str, Any]:
        """What the tablet reported last."""
        return self.tablet.get("state", {})

    @property
    def available(self) -> bool:
        """Only if the server and the tablet are both online."""
        tablet = self.tablet
        return (
            super().available
            and bool(tablet.get("online"))
            and self.entity_description.exists(tablet)
        )

    async def _send(self, command: Callable[[TabloraClient, str], Awaitable[None]]) -> None:
        """Give a command, and show the reason if it is refused."""
        try:
            await command(self.coordinator.client, self._tablet_id)
        except TabloraError as err:
            raise HomeAssistantError(str(err)) from err


@callback
def add_entities[D: TabloraDescription](
    entry: TabloraConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
    make: Callable[[TabloraCoordinator, str, D], TabloraEntity],
    descriptions: Iterable[D],
) -> None:
    """Add the entities of all tablets, also of those that come later."""
    coordinator = entry.runtime_data
    allowed = [
        d for d in descriptions if not d.permission or d.permission in coordinator.permissions
    ]
    known: set[tuple[str, str]] = set()

    @callback
    def update() -> None:
        # A tablet that went away can come back.
        known.difference_update([k for k in known if k[0] not in coordinator.data])
        new = [
            (tablet_id, d)
            for tablet_id, tablet in coordinator.data.items()
            for d in allowed
            if (tablet_id, d.key) not in known and d.exists(tablet)
        ]
        if new:
            known.update((tablet_id, d.key) for tablet_id, d in new)
            async_add_entities(make(coordinator, tablet_id, d) for tablet_id, d in new)

    update()
    entry.async_on_unload(coordinator.async_add_listener(update))
