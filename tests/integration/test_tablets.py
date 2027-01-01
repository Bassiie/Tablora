"""Tablets in Home Assistant, with a real server."""

import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.tablora.const import DOMAIN
from homeassistant.config_entries import ConfigEntryState
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import device_registry as dr, entity_registry as er

from .conftest import Server, add_entry, until


def _keys(hass: HomeAssistant, tablet: str) -> set[str]:
    return {
        e.unique_id.removeprefix(f"{tablet}_")
        for e in er.async_get(hass).entities.values()
        if e.platform == DOMAIN and e.unique_id.startswith(tablet)
    }


def _device(hass: HomeAssistant, entry: MockConfigEntry, tablet: str) -> dr.DeviceEntry | None:
    devices = dr.async_entries_for_config_entry(dr.async_get(hass), entry.entry_id)
    return next((d for d in devices if (DOMAIN, tablet) in d.identifiers), None)


VIEW = {"battery", "batteryTemp", "wifiRssi", "ip", "charging", "problem", "update"}
CONTROL = {"screen", "brightness", "volume", "reload", "reboot", "speak", "message"}
CONFIG = {"kiosk", "url"}


async def test_states_and_changes(hass: HomeAssistant, server: Server, tablet: str) -> None:
    """Changes come in by themselves."""
    entry = await add_entry(hass, server, await server.account())
    assert _keys(hass, tablet) == VIEW | CONTROL | CONFIG
    states = {
        "sensor.hall_battery": "80",
        "sensor.hall_battery_temperature": "25.5",
        "sensor.hall_wifi_signal": "-60",
        "sensor.hall_ip_address": "10.0.0.5",
        "binary_sensor.hall_charging": "on",
        "switch.hall_screen": "on",
        "number.hall_brightness": "40",
        "number.hall_volume": "30",
        "update.hall_mdm_app": "off",
    }
    assert {k: hass.states.get(k) and hass.states.get(k).state for k in states} == states
    device = _device(hass, entry, tablet)
    assert (device.name, device.manufacturer, device.model, device.sw_version) == (
        "Hall", "Acme", "Wall 10", "0.1",
    )  # fmt: skip

    await server.js(f"s.tablets['{tablet}'].state({{ battery: 79, screen: false }})")
    await until(hass, lambda: hass.states.get("sensor.hall_battery").state == "79", "a new state")
    assert hass.states.get("switch.hall_screen").state == "off"

    # Motion only exists when the tablet measures it.
    assert "motion" not in _keys(hass, tablet)
    await server.js(f"s.devices.setConfig('{tablet}', {{ motionEnabled: true }})")
    await until(hass, lambda: hass.states.get("binary_sensor.hall_motion"), "motion")
    await server.js(f"s.devices.setConfig('{tablet}', {{ motionEnabled: false }})")
    await until(
        hass,
        lambda: hass.states.get("binary_sensor.hall_motion").state == "unavailable",
        "no motion",
    )

    # Another name, a new tablet, and one that goes away.
    await server.js(f"s.devices.rename('{tablet}', 'Corridor')")
    await until(
        hass,
        lambda: _device(hass, entry, tablet).name == "Corridor",
        "the name",
    )
    attic = await server.js("await s.tablet('Attic')")
    await until(hass, lambda: hass.states.get("sensor.attic_battery"), "a new tablet")
    await server.js(f"s.devices.remove('{attic}')")
    await until(hass, lambda: not hass.states.get("sensor.attic_battery"), "removed")
    assert _device(hass, entry, attic) is None

    await server.js(f"s.tablets['{tablet}'].ws.terminate()")
    await until(
        hass, lambda: hass.states.get("sensor.hall_battery").state == "unavailable", "offline"
    )
    assert await hass.config_entries.async_unload(entry.entry_id)
    await hass.async_block_till_done()
    for _ in range(50):
        if not await server.js("s.events.clients.size"):
            break
    else:
        pytest.fail("the connection stays open")


async def test_commands(hass: HomeAssistant, server: Server, tablet: str) -> None:
    """Every command reaches the tablet, with the name of the service account in the log."""
    await add_entry(hass, server, await server.account())

    async def call(domain: str, service: str, entity: str, **data: object) -> None:
        await hass.services.async_call(
            domain, service, {"entity_id": f"{domain}.hall_{entity}", **data}, blocking=True
        )

    await call("switch", "turn_off", "screen")
    await call("number", "set_value", "volume", value=55)
    await call("number", "set_value", "brightness", value=10)
    await call("button", "press", "reload_page")
    await call("button", "press", "restart")
    await call("notify", "send_message", "speak", message="Dinner")
    await call("notify", "send_message", "message", message="Hello")
    assert await server.commands(tablet, "screen") == [{"on": False}]
    assert await server.commands(tablet, "volume") == [{"value": 55}]
    assert await server.commands(tablet, "brightness") == [{"value": 10}]
    assert await server.commands(tablet, "reload") == [{}]
    assert await server.commands(tablet, "reboot") == [{}]
    assert await server.commands(tablet, "speak") == [{"text": "Dinner"}]
    [message] = await server.commands(tablet, "message")
    assert (message["text"], message["top"]) == ("Hello", True)

    await call("switch", "turn_on", "kiosk_mode")
    await call("text", "set_value", "start_page", value="http://ha.local:8123")
    await until(hass, lambda: hass.states.get("switch.hall_kiosk_mode").state == "on", "kiosk")
    await until(
        hass,
        lambda: hass.states.get("text.hall_start_page").state == "http://ha.local:8123",
        "the start page",
    )
    assert await server.js(f"s.devices.view('{tablet}').config.kiosk")

    await server.js(
        "s.store.data.releases.push({ id: 'r2', package: 'nl.tablora.agent', versionCode: 2,"
        " versionName: '0.2', sha256: 'x', size: 1, cert: null, uploadedAt: 1 })"
        f" && s.devices.emit('change', '{tablet}')"
    )
    await until(hass, lambda: hass.states.get("update.hall_mdm_app").state == "on", "an update")
    await call("update", "install", "mdm_app")
    assert (await server.commands(tablet, "install"))[0]["releaseId"] == "r2"

    users = await server.js("[...new Set(s.store.log().filter((x) => /Command/.test(x.action)).map((x) => x.user))]")
    assert users == ["Home Assistant (API)"]

    await server.js(f"s.tablets['{tablet}'].fail = 'No sound here'")
    with pytest.raises(HomeAssistantError, match="No sound here"):
        await call("notify", "send_message", "speak", message="x")
    with pytest.raises(HomeAssistantError):
        await call("text", "set_value", "start_page", value="not an address")


async def test_permissions(hass: HomeAssistant, server: Server, tablet: str) -> None:
    """Only what the service account may do, also when that changes."""
    account = await server.account(permissions=[])
    await add_entry(hass, server, account)
    assert _keys(hass, tablet) == VIEW
    assert not hass.states.get("update.hall_mdm_app").attributes["supported_features"]
    await server.js(f"await s.api('PATCH', 'accounts/{account['id']}', {{ permissions: ['control'] }})")
    await until(hass, lambda: hass.states.get("switch.hall_screen"), "control")
    assert _keys(hass, tablet) == VIEW | CONTROL

    # No access to this tablet any more.
    await server.js(f"await s.api('PATCH', 'accounts/{account['id']}', {{ devices: [] }})")
    await until(hass, lambda: not hass.states.get("sensor.hall_battery"), "gone")
    await server.js(f"await s.api('PATCH', 'accounts/{account['id']}', {{ devices: 'all' }})")
    await until(hass, lambda: hass.states.get("sensor.hall_battery"), "back again")


async def test_server_restarts(hass: HomeAssistant, server: Server, tablet: str) -> None:
    """Unavailable while the server is off, and back by itself."""
    entry = await add_entry(hass, server, await server.account())
    await server.js("await s.down()")
    await until(
        hass, lambda: hass.states.get("sensor.hall_battery").state == "unavailable", "offline"
    )
    await server.js("await s.up()")
    await until(
        hass,
        lambda: entry.runtime_data.last_update_success,
        "connected again",
    )
    assert entry.state is ConfigEntryState.LOADED
    assert not hass.config_entries.flow.async_progress()


async def test_server_is_off(hass: HomeAssistant, server: Server) -> None:
    """Home Assistant tries again later."""
    account = await server.account()
    entry = await add_entry(hass, server, account)
    await hass.config_entries.async_unload(entry.entry_id)
    await server.js("await s.down()")
    await hass.config_entries.async_setup(entry.entry_id)
    assert entry.state is ConfigEntryState.SETUP_RETRY
