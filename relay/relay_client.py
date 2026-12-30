"""
HOLY CLASH Relay Client (relay/relay_client.py)

Connects outbound via WebSocket to the configured relay server and forwards
HTTP requests to the local Node.js Express server concurrently.

Fixes & hardening:
- Preserves raw request bodies (base64 "b64" or raw "body") so POST/PUT/PATCH/refresh work.
- Handles concurrent requests in parallel with per-request cancellation & cleanup.
- Disables redirect following (allow_redirects=False) so Discord OAuth 302s pass through.
- Preserves repeated Set-Cookie headers as a list without collapsing.
- Uses auto_decompress=False so Content-Encoding matches forwarded compressed bytes.
- Safely forwards client IP with X-Relay-Proxy-Secret when the relay supplies remote_ip/X-Forwarded-For.
- Reconnects with exponential backoff (1s -> 60s) and WebSocket heartbeats.
- Warns clearly if ws:// (unencrypted) is used instead of wss://.
"""

import asyncio
import base64
import json
import logging
import os
import signal
from typing import Any, Dict, Optional, Set
from urllib.parse import urlparse

import aiohttp
from dotenv import load_dotenv

load_dotenv()

logging.basicConfig(
    level=os.getenv("RELAY_LOG_LEVEL", "INFO").upper(),
    format="%(asctime)s [Relay] %(levelname)s: %(message)s",
)
log = logging.getLogger("holyclash.relay")

HOP_BY_HOP = {
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailers",
    "transfer-encoding",
    "upgrade",
    "content-length",
    "host",
}


class RelayConfig:
    def __init__(
        self,
        relay_url: str,
        relay_secret: str,
        local_url: str = "http://127.0.0.1:3000",
        relay_name: str = "HOLY CLASH",
        relay_mount: str = "/",
        allow_insecure_ws: bool = False,
    ) -> None:
        self.relay_url = relay_url.strip()
        self.relay_secret = relay_secret
        self.local_url = local_url.rstrip("/")
        self.relay_name = relay_name
        self.relay_mount = relay_mount
        self.allow_insecure_ws = allow_insecure_ws

    @classmethod
    def from_env(cls) -> "RelayConfig":
        relay_url = os.environ["RELAY_URL"].strip()
        relay_secret = os.environ["RELAY_SECRET"]
        port = os.getenv("PORT", "3000")
        local_url = os.getenv("LOCAL_URL", f"http://127.0.0.1:{port}").strip()
        relay_name = (os.getenv("RELAY_NAME") or os.getenv("SERVER_NAME") or "HOLY CLASH").strip()
        relay_mount = (os.getenv("RELAY_MOUNT") or os.getenv("RELAY_MOUNT_PATH") or "/").strip() or "/"
        allow_insecure = os.getenv("RELAY_ALLOW_INSECURE_WS", "0") == "1"
        return cls(
            relay_url=relay_url,
            relay_secret=relay_secret,
            local_url=local_url,
            relay_name=relay_name,
            relay_mount=relay_mount,
            allow_insecure_ws=allow_insecure,
        )

    def build_headers(self) -> Dict[str, str]:
        return {
            "X-Relay-Secret": self.relay_secret,
            "X-Relay-Mount": self.relay_mount,
            "X-Relay-Name": self.relay_name,
        }


def decode_request_body(d: Dict[str, Any]) -> Optional[bytes]:
    b64 = d.get("body_b64") or d.get("b64")
    if b64:
        return base64.b64decode(b64)
    if d.get("body") is not None:
        raw = d["body"]
        if isinstance(raw, bytes):
            return raw
        return str(raw).encode("utf-8")
    return None


def build_upstream_headers(raw_headers: Any, relay_secret: str, remote_ip: Optional[str] = None) -> Dict[str, str]:
    headers: Dict[str, str] = {}
    if isinstance(raw_headers, dict):
        for k, v in raw_headers.items():
            if k.lower() in HOP_BY_HOP:
                continue
            if isinstance(v, list):
                headers[k] = ", ".join(str(x) for x in v)
            elif v is not None:
                headers[k] = str(v)
    elif isinstance(raw_headers, list):
        for item in raw_headers:
            if isinstance(item, (list, tuple)) and len(item) == 2:
                k, v = str(item[0]), str(item[1])
                if k.lower() not in HOP_BY_HOP:
                    headers[k] = v

    # Forward client IP safely with shared relay secret so Express only trusts it from the relay
    forwarded_ip = remote_ip or headers.get("X-Forwarded-For") or headers.get("x-forwarded-for")
    if forwarded_ip:
        headers["X-Forwarded-For"] = str(forwarded_ip)
        headers["X-Relay-Proxy-Secret"] = relay_secret
    return headers


def build_response_headers(resp: aiohttp.ClientResponse) -> Dict[str, Any]:
    out: Dict[str, Any] = {}
    for k, v in resp.headers.items():
        if k.lower() in HOP_BY_HOP:
            continue
        if k.lower() == "set-cookie":
            continue
        out[k] = v

    cookies = resp.headers.getall("Set-Cookie", [])
    if cookies:
        out["Set-Cookie"] = list(cookies)
    return out


async def handle_request(
    session: aiohttp.ClientSession,
    ws: aiohttp.ClientWebSocketResponse,
    ws_lock: asyncio.Lock,
    config: RelayConfig,
    d: Dict[str, Any],
) -> None:
    req_id = d.get("id")
    started = False

    async def send_json_safe(payload: Dict[str, Any]) -> None:
        async with ws_lock:
            if not ws.closed:
                await ws.send_json(payload)

    try:
        raw_path = d.get("path") or "/"
        if not raw_path.startswith("/"):
            raw_path = "/" + raw_path
        query = d.get("query") or ""
        url = f"{config.local_url}{raw_path}" + (f"?{query}" if query else "")

        method = str(d.get("method") or "GET").upper()
        body = decode_request_body(d)
        headers = build_upstream_headers(d.get("headers"), config.relay_secret, d.get("remote_ip"))

        async with session.request(
            method,
            url,
            headers=headers,
            data=body,
            allow_redirects=False,
        ) as resp:
            out_headers = build_response_headers(resp)
            started = True
            await send_json_safe({
                "type": "resp_start",
                "id": req_id,
                "status": resp.status,
                "headers": out_headers,
            })
            async for chunk in resp.content.iter_chunked(32768):
                if chunk:
                    await send_json_safe({
                        "type": "resp_chunk",
                        "id": req_id,
                        "b64": base64.b64encode(chunk).decode("ascii"),
                    })
            await send_json_safe({"type": "resp_end", "id": req_id})
    except asyncio.CancelledError:
        if not started:
            await send_json_safe({"type": "resp_start", "id": req_id, "status": 504, "headers": {}})
        await send_json_safe({"type": "resp_end", "id": req_id, "aborted": True})
        raise
    except Exception as exc:
        log.warning("Request %s failed (%s): %s", req_id, type(exc).__name__, exc)
        if not ws.closed:
            if not started:
                await send_json_safe({
                    "type": "resp_start",
                    "id": req_id,
                    "status": 502,
                    "headers": {"Content-Type": "application/json"},
                })
                await send_json_safe({
                    "type": "resp_chunk",
                    "id": req_id,
                    "b64": base64.b64encode(b'{"error":"Upstream unavailable"}').decode("ascii"),
                })
                await send_json_safe({"type": "resp_end", "id": req_id})
            else:
                await send_json_safe({"type": "resp_end", "id": req_id, "aborted": True})


def validate_relay_security(config: RelayConfig) -> None:
    parsed = urlparse(config.relay_url)
    is_local = parsed.hostname in ("127.0.0.1", "localhost", "::1")
    if parsed.scheme == "ws" and not is_local:
        msg = (
            "INSECURE RELAY_URL (ws://): cookies, OAuth codes, and RELAY_SECRET are sent unencrypted! "
            "Use wss:// via Caddy or Cloudflare Tunnel."
        )
        if not config.allow_insecure_ws:
            log.warning(msg)
        else:
            log.warning("%s (allowed via RELAY_ALLOW_INSECURE_WS=1)", msg)


async def run_relay_loop(config: RelayConfig, stop_event: Optional[asyncio.Event] = None) -> None:
    validate_relay_security(config)
    delay = 1
    tasks: Set[asyncio.Task] = set()
    timeout = aiohttp.ClientTimeout(total=None, sock_connect=10)

    async with aiohttp.ClientSession(
        auto_decompress=False,
        cookie_jar=aiohttp.DummyCookieJar(),
        timeout=timeout,
    ) as session:
        while not (stop_event and stop_event.is_set()):
            try:
                log.info("Connecting to relay %s -> %s", config.relay_url, config.local_url)
                async with session.ws_connect(
                    config.relay_url,
                    headers=config.build_headers(),
                    heartbeat=30,
                    max_msg_size=32 * 1024 * 1024,
                ) as ws:
                    delay = 1
                    ws_lock = asyncio.Lock()
                    log.info("Connected to relay as %s", config.relay_name)

                    async for msg in ws:
                        if stop_event and stop_event.is_set():
                            break
                        if msg.type != aiohttp.WSMsgType.TEXT:
                            continue
                        d = json.loads(msg.data)
                        if d.get("type") == "req":
                            t = asyncio.create_task(handle_request(session, ws, ws_lock, config, d))
                            tasks.add(t)
                            t.add_done_callback(tasks.discard)
            except (aiohttp.ClientError, asyncio.TimeoutError, OSError, json.JSONDecodeError) as exc:
                log.warning("Relay disconnected (%s): %s", type(exc).__name__, exc)
            finally:
                for t in list(tasks):
                    if not t.done():
                        t.cancel()
                if tasks:
                    await asyncio.gather(*tasks, return_exceptions=True)
                    tasks.clear()

            if stop_event and stop_event.is_set():
                break
            await asyncio.sleep(delay)
            delay = min(delay * 2, 60)


async def main() -> None:
    config = RelayConfig.from_env()
    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig_name in ("SIGINT", "SIGTERM"):
        sig = getattr(signal, sig_name, None)
        if sig is not None:
            try:
                loop.add_signal_handler(sig, stop_event.set)
            except NotImplementedError:
                pass
    await run_relay_loop(config, stop_event=stop_event)


if __name__ == "__main__":
    asyncio.run(main())
