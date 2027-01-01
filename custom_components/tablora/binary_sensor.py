"""What is on or off on a tablet."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from homeassistant.components.binary_sensor import (
    BinarySensorDeviceClass,
    BinarySensorEntity,
    BinarySensorEntityDescription,
)
from homeassistant.const import EntityCategory
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddConfigEntryEntitiesCallback

from .coordinator import TabloraConfigEntry
from .entity import TabloraDescription, TabloraEntity, add_entities

PARALLEL_UPDATES = 0


@dataclass(frozen=True, kw_only=True)
class TabloraBinarySensorDescription(TabloraDescription, BinarySensorEntityDescription):
    """`value` reads it from the tablet."""

    value: Callable[[dict[str, Any]], bool | None]


BINARY_SENSORS = (
    TabloraBinarySensorDescription(
        key="charging",
        device_class=BinarySensorDeviceClass.BATTERY_CHARGING,
        entity_category=EntityCategory.DIAGNOSTIC,
        value=lambda tablet: tablet["state"].get("charging"),
    ),
    TabloraBinarySensorDescription(
        key="motion",
        device_class=BinarySensorDeviceClass.MOTION,
        exists=lambda tablet: bool(tablet.get("motion")),
        value=lambda tablet: tablet["state"].get("motion", False),
    ),
    TabloraBinarySensorDescription(
        key="near",
        device_class=BinarySensorDeviceClass.OCCUPANCY,
        exists=lambda tablet: bool(tablet.get("proximity")),
        value=lambda tablet: tablet["state"].get("near", False),
    ),
    TabloraBinarySensorDescription(
        key="problem",
        device_class=BinarySensorDeviceClass.PROBLEM,
        entity_category=EntityCategory.DIAGNOSTIC,
        exists=lambda tablet: bool(tablet.get("compliance")),
        value=lambda tablet: tablet["problem"],
    ),
)


class TabloraBinarySensor(TabloraEntity, BinarySensorEntity):
    """Something that is on or off."""

    entity_description: TabloraBinarySensorDescription

    @property
    def is_on(self) -> bool | None:
        """Return whether it is on."""
        return self.entity_description.value(self.tablet) if self.tablet else None


async def async_setup_entry(
    hass: HomeAssistant,
    entry: TabloraConfigEntry,
    async_add_entities: AddConfigEntryEntitiesCallback,
) -> None:
    """Add the entities of this platform."""
    add_entities(entry, async_add_entities, TabloraBinarySensor, BINARY_SENSORS)
