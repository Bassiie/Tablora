"""Connecting to a server, with a real one."""

import pytest
from pytest_socket import socket_allow_hosts

from custom_components.tablora.client import (
    TabloraCertificateNameError,
    TabloraClient,
    fetch_ca,
    normalize_url,
)
from custom_components.tablora.const import CONF_CA, DOMAIN
from homeassistant.config_entries import SOURCE_USER
from homeassistant.const import CONF_TOKEN, CONF_URL
from homeassistant.core import HomeAssistant
from homeassistant.data_entry_flow import FlowResultType
from homeassistant.helpers.aiohttp_client import async_get_clientsession

from .conftest import Server, add_entry, until


async def _start(hass: HomeAssistant, url: str, token: str):
    flow = await hass.config_entries.flow.async_init(DOMAIN, context={"source": SOURCE_USER})
    assert flow["type"] is FlowResultType.FORM
    return await hass.config_entries.flow.async_configure(
        flow["flow_id"], {CONF_URL: url, CONF_TOKEN: token}
    )


def test_only_https() -> None:
    """A token never goes over http."""
    assert normalize_url(" https://tablora.example.com/#/tablets ") == "https://tablora.example.com"
    assert normalize_url("https://10.0.0.2:8443/") == "https://10.0.0.2:8443"
    for bad in ("http://10.0.0.2:8080", "10.0.0.2", "https://", "ftp://x", ""):
        with pytest.raises(ValueError):
            normalize_url(bad)


async def test_own_certificate(hass: HomeAssistant, server: Server, tablet: str) -> None:
    """The fingerprint is that of Tablora, and no token is sent before it is confirmed."""
    account = await server.account()
    result = await _start(hass, f"{server.url}/", account["token"])
    assert (result["type"], result["step_id"]) == (FlowResultType.FORM, "certificate")
    assert result["description_placeholders"]["fingerprint"] == server.fingerprint
    assert await server.js("s.tokens.list[0].usedAt") is None

    result = await hass.config_entries.flow.async_configure(result["flow_id"], {})
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["data"][CONF_URL] == server.url
    assert result["data"][CONF_CA].startswith("-----BEGIN CERTIFICATE-----")
    assert result["result"].unique_id == account["id"]
    await hass.async_block_till_done()
    assert hass.states.get("sensor.hall_battery").state == "80"

    again = await _start(hass, server.url, account["token"])
    again = await hass.config_entries.flow.async_configure(again["flow_id"], {})
    assert (again["type"], again["reason"]) == (FlowResultType.ABORT, "already_configured")


async def test_errors(hass: HomeAssistant, server: Server) -> None:
    """Every refusal tells what to do."""
    result = await _start(hass, "http://127.0.0.1", "x")
    assert result["errors"] == {CONF_URL: "invalid_url"}
    result = await _start(hass, "https://127.0.0.1:1", "x")
    assert result["errors"] == {"base": "cannot_connect"}

    async def confirm(token: str, url: str = server.url) -> dict[str, str]:
        r = await _start(hass, url, token)
        assert r["step_id"] == "certificate"
        return (await hass.config_entries.flow.async_configure(r["flow_id"], {}))["errors"]

    assert await confirm("tablora_wrong") == {"base": "invalid_auth"}
    # Something else than a token does not count as one.
    assert await confirm("wrong") == {"base": "invalid_auth"}
    single = await server.js(
        "(await s.api('POST', 'tokens', { name: 'Single', days: 1, devices: 'all' })).token"
    )
    assert await confirm(single) == {"base": "no_service_account"}
    account = await server.account(enabled=False)
    assert await confirm(account["token"]) == {"base": "cannot_connect"}


async def test_certificate_for_another_address(hass: HomeAssistant, server: Server) -> None:
    """The right certificate authority is not enough."""
    socket_allow_hosts(["127.0.0.1", "127.0.0.2"])
    ca, _ = await hass.async_add_executor_job(fetch_ca, server.url)
    # The server has no certificate for this address, which is also this computer.
    await server.js("new Promise((ok) => s.httpsServer.close(ok) || s.httpsServer.closeAllConnections())")
    port = server.url.rsplit(":", 1)[1]
    await server.js(f"new Promise((ok) => s.httpsServer.listen({port}, '0.0.0.0', () => ok()))")
    client = TabloraClient(async_get_clientsession(hass), f"https://127.0.0.2:{port}", "x", ca)
    with pytest.raises(TabloraCertificateNameError):
        await client.about()


async def test_reauth(hass: HomeAssistant, server: Server, tablet: str) -> None:
    """A revoked token asks for a new one, and everything goes on."""
    account = await server.account()
    entry = await add_entry(hass, server, account)
    new = await server.js(
        f"(await s.api('POST', 'accounts/{account['id']}/tokens', {{ name: 'Second', days: 1 }})).token"
    )
    await server.js("await s.api('DELETE', `tokens/${s.tokens.list[0].id}`)")
    await until(hass, hass.config_entries.flow.async_progress, "the question for a new token")
    assert hass.states.get("sensor.hall_battery").state == "unavailable"
    [flow] = hass.config_entries.flow.async_progress()
    assert flow["step_id"] == "reauth_confirm"
    result = await hass.config_entries.flow.async_configure(
        flow["flow_id"], {CONF_TOKEN: "tablora_wrong"}
    )
    assert result["errors"] == {"base": "invalid_auth"}
    result = await hass.config_entries.flow.async_configure(flow["flow_id"], {CONF_TOKEN: new})
    assert result["reason"] == "reauth_successful"
    await until(hass, lambda: hass.states.get("sensor.hall_battery").state == "80", "connected")
    assert entry.data[CONF_TOKEN] == new


async def test_reconfigure(hass: HomeAssistant, server: Server, tablet: str) -> None:
    """Another account on the same server can take over, without asking for the certificate again."""
    entry = await add_entry(hass, server, await server.account())
    other = await server.account(name="Other")
    result = await entry.start_reconfigure_flow(hass)
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_URL: server.url, CONF_TOKEN: other["token"]}
    )
    assert result["reason"] == "reconfigure_successful"
    assert (entry.unique_id, entry.data[CONF_TOKEN]) == (other["id"], other["token"])
    await hass.async_block_till_done()
