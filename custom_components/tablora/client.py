"""Client for the API of a Tablora server."""

from __future__ import annotations

import asyncio
import hashlib
import json
import socket
import ssl
from typing import Any

import aiohttp
from yarl import URL

TIMEOUT = aiohttp.ClientTimeout(total=60)
CONNECT_TIMEOUT = 15
HEARTBEAT = 30
MAX_MESSAGE = 16 * 1024 * 1024
# Codes of OpenSSL: the certificate is for another name or address.
WRONG_NAME = {62, 64}


class TabloraError(Exception):
    """The server refused something or cannot be reached."""


class TabloraAuthError(TabloraError):
    """The token is unknown, revoked or expired."""


class TabloraCertificateError(TabloraError):
    """The certificate of the server is not trusted."""


class TabloraCertificateNameError(TabloraCertificateError):
    """The certificate of the server is for another address."""


def normalize_url(text: str) -> str:
    """Return the address without a path. Only https, because the token is sent with every request."""
    url = URL(text.strip())
    if url.scheme != "https" or not url.host:
        raise ValueError("not an https address")
    return str(url.origin())


def ssl_context(ca: str) -> ssl.SSLContext:
    """Trust only this certificate, and not those that the system trusts."""
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.verify_flags |= ssl.VERIFY_X509_PARTIAL_CHAIN
    context.load_verify_locations(cadata=ca)
    return context


def fetch_ca(url: str) -> tuple[str, str]:
    """Return the certificate authority that the server sends, and its fingerprint.

    Nothing is checked here and no token is sent: the user compares the fingerprint. This blocks, so run it in an executor.
    """
    target = URL(url)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.check_hostname = False
    context.verify_mode = ssl.CERT_NONE
    try:
        with (
            socket.create_connection((target.host, target.port), CONNECT_TIMEOUT) as raw,
            context.wrap_socket(raw, server_hostname=target.host) as connection,
        ):
            chain = connection.get_unverified_chain()
    except OSError as err:
        raise TabloraError(str(err)) from err
    if not chain:
        raise TabloraError("The server sent no certificate")
    digest = hashlib.sha256(chain[-1]).hexdigest().upper()
    fingerprint = ":".join(digest[i : i + 2] for i in range(0, len(digest), 2))
    return ssl.DER_cert_to_PEM_cert(chain[-1]), fingerprint


class TabloraClient:
    """Talks to one server with the token of a service account."""

    def __init__(
        self, session: aiohttp.ClientSession, url: str, token: str, ca: str | None = None
    ) -> None:
        """Without `ca` the server needs a certificate that the system trusts."""
        self.url = url
        self._session = session
        self._options: dict[str, Any] = {
            "headers": {"Authorization": f"Bearer {token}"},
            "ssl": ssl_context(ca) if ca else True,
        }

    async def about(self) -> dict[str, Any]:
        """Return the version of the server and what this token may do."""
        return await self.request("GET", "about")

    async def action(self, device: str, action: str, args: dict[str, Any] | None = None) -> None:
        """Let a tablet do something."""
        await self.request("POST", f"devices/{device}/actions/{action}", args or {})

    async def configure(self, device: str, config: dict[str, Any]) -> None:
        """Change settings of a tablet."""
        await self.request("PATCH", f"devices/{device}", {"config": config})

    async def install(self, device: str, release: str) -> None:
        """Install an app that is on the server."""
        await self.request("POST", f"devices/{device}/install/{release}", {})

    async def request(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
        """Send a request. Redirects are not followed, so the token never goes to another server."""
        try:
            async with self._session.request(
                method,
                f"{self.url}/api/{path}",
                json=body,
                timeout=TIMEOUT,
                allow_redirects=False,
                **self._options,
            ) as response:
                try:
                    data = await response.json(content_type=None)
                except ValueError:
                    data = None
                if response.status == 200 and isinstance(data, dict):
                    return data
                reason = data.get("error") if isinstance(data, dict) else None
                raise self._refused(response.status, reason)
        except (aiohttp.ClientError, TimeoutError) as err:
            raise self._failed(err) from err

    async def listen(self) -> aiohttp.ClientWebSocketResponse:
        """Open the connection for live updates."""
        try:
            async with asyncio.timeout(CONNECT_TIMEOUT):
                return await self._session.ws_connect(
                    f"{self.url}/api/events",
                    heartbeat=HEARTBEAT,
                    max_msg_size=MAX_MESSAGE,
                    **self._options,
                )
        except aiohttp.WSServerHandshakeError as err:
            raise self._refused(err.status, None) from err
        except (aiohttp.ClientError, TimeoutError) as err:
            raise self._failed(err) from err

    @staticmethod
    def parse(message: aiohttp.WSMessage) -> dict[str, Any] | None:
        """Return a live update, or None if it is not one."""
        if message.type is not aiohttp.WSMsgType.TEXT:
            return None
        try:
            data = json.loads(message.data)
        except ValueError:
            return None
        return data if isinstance(data, dict) else None

    @staticmethod
    def _refused(status: int, reason: str | None) -> TabloraError:
        kind = TabloraAuthError if status == 401 else TabloraError
        return kind(reason or f"The server answered with status {status}")

    @staticmethod
    def _failed(err: Exception) -> TabloraError:
        if isinstance(err, aiohttp.ClientConnectorCertificateError):
            cause = err.certificate_error
            if getattr(cause, "verify_code", None) in WRONG_NAME:
                return TabloraCertificateNameError(str(cause))
            return TabloraCertificateError(str(cause))
        return TabloraError(str(err) or "The server does not answer")
