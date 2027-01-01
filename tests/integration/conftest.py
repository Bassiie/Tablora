"""Starts a real Tablora server for every test."""

import asyncio
from collections.abc import AsyncGenerator
import json
from pathlib import Path
from typing import Any

import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.tablora import coordinator
from custom_components.tablora.client import fetch_ca
from custom_components.tablora.const import CONF_CA, DOMAIN
from homeassistant.const import CONF_TOKEN, CONF_URL
from homeassistant.core import HomeAssistant

HERE = Path(__file__).parent


class Server:
    """A server that runs JavaScript from the tests; see server.js."""

    def __init__(self, process: asyncio.subprocess.Process, hello: dict[str, Any]) -> None:
        """Keep the address and the fingerprint."""
        self.process = process
        self.url: str = hello["url"]
        self.fingerprint: str = hello["fingerprint"]

    async def js(self, code: str) -> Any:
        """Run an expression."""
        self.process.stdin.write(f"{code}\n".encode())
        answer = json.loads(await asyncio.wait_for(self.process.stdout.readline(), 10))
        assert "error" not in answer, answer["error"]
        return answer["ok"]

    async def account(self, **body: Any) -> dict[str, str]:
        """Make a service account with a token."""
        return await self.js(f"await s.account({json.dumps(body)})")

    async def commands(self, tablet: str, name: str) -> list[dict[str, Any]]:
        """Return what the tablet was asked to do."""
        return await self.js(
            f"s.tablets['{tablet}'].got.filter(([c]) => c === '{name}').map(([, a]) => a)"
        )


@pytest.fixture(autouse=True)
def _custom(enable_custom_integrations: None, monkeypatch: pytest.MonkeyPatch) -> None:
    """Find our integration, and do not wait long before connecting again."""
    monkeypatch.setattr(coordinator, "MIN_DELAY", 0.05)


@pytest.fixture
async def server(socket_enabled: None) -> AsyncGenerator[Server]:
    """Start a server."""
    pipe = asyncio.subprocess.PIPE
    process = await asyncio.create_subprocess_exec(
        "node", str(HERE / "server.js"), stdin=pipe, stdout=pipe
    )
    hello = json.loads(await asyncio.wait_for(process.stdout.readline(), 20))
    yield Server(process, hello)
    process.stdin.close()
    try:
        await asyncio.wait_for(process.wait(), 5)
    except TimeoutError:
        process.kill()
        await process.wait()


@pytest.fixture
async def tablet(server: Server) -> str:
    """Connect a tablet."""
    return await server.js("await s.tablet('Hall')")


async def add_entry(hass: HomeAssistant, server: Server, account: dict[str, str]) -> MockConfigEntry:
    """Set up the integration with this account."""
    ca, _ = await hass.async_add_executor_job(fetch_ca, server.url)
    entry = MockConfigEntry(
        domain=DOMAIN,
        unique_id=account["id"],
        data={CONF_URL: server.url, CONF_TOKEN: account["token"], CONF_CA: ca},
    )
    entry.add_to_hass(hass)
    await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    return entry


async def until(hass: HomeAssistant, test: Any, what: str) -> None:
    """Wait for something that comes over the network."""
    for _ in range(300):
        await hass.async_block_till_done()
        if test():
            return
        await asyncio.sleep(0.02)
    pytest.fail(f"takes too long: {what}")
