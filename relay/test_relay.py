import asyncio
import base64
import json
import os
import sys
import unittest
from typing import Any, Dict, List

from aiohttp import web

sys.path.insert(0, os.path.dirname(__file__))
from relay_client import RelayConfig, run_relay_loop  # noqa: E402


class FakeRelayAndBackendTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.large_payload = os.urandom(300 * 1024)
        self.drop_next_ws = False
        self.ws_connections = 0
        self.active_ws = None
        self.pending: Dict[str, Dict[str, Any]] = {}
        self.ws_connected_event = asyncio.Event()

        # --- Local upstream HTTP backend (simulates Express server) ---
        app = web.Application()

        async def handle_hello(request: web.Request) -> web.Response:
            return web.json_response({
                "ok": True,
                "query": request.query.get("q", ""),
                "xff": request.headers.get("X-Forwarded-For", ""),
                "proxy_secret": request.headers.get("X-Relay-Proxy-Secret", ""),
            })

        async def handle_post(request: web.Request) -> web.Response:
            data = await request.read()
            return web.json_response({"received": data.decode("utf-8"), "len": len(data)})

        async def handle_redirect(request: web.Request) -> web.Response:
            return web.Response(status=302, headers={"Location": "https://discord.com/oauth2/authorize?test=1"})

        async def handle_cookies(request: web.Request) -> web.Response:
            resp = web.Response(text="cookies-ok")
            resp.set_cookie("access_token", "a1", httponly=True, path="/")
            resp.set_cookie("refresh_token", "r2", httponly=True, path="/")
            resp.set_cookie("session_id", "99", httponly=True, path="/")
            return resp

        async def handle_large(request: web.Request) -> web.Response:
            return web.Response(body=self.large_payload, content_type="image/png")

        async def handle_slow(request: web.Request) -> web.Response:
            delay = float(request.query.get("delay", "0.05"))
            await asyncio.sleep(delay)
            return web.json_response({"id": request.query.get("n")})

        app.router.add_get("/hello", handle_hello)
        app.router.add_post("/echo", handle_post)
        app.router.add_get("/oauth", handle_redirect)
        app.router.add_get("/cookies", handle_cookies)
        app.router.add_get("/large.png", handle_large)
        app.router.add_get("/slow", handle_slow)

        self.backend_runner = web.AppRunner(app)
        await self.backend_runner.setup()
        self.backend_site = web.TCPSite(self.backend_runner, "127.0.0.1", 0)
        await self.backend_site.start()
        backend_port = self.backend_site._server.sockets[0].getsockname()[1]

        # --- Fake Relay WS Server ---
        relay_app = web.Application()

        async def ws_handler(request: web.Request) -> web.WebSocketResponse:
            assert request.headers.get("X-Relay-Secret") == "relay-test-secret"
            ws = web.WebSocketResponse(max_msg_size=32 * 1024 * 1024)
            await ws.prepare(request)
            self.ws_connections += 1
            self.active_ws = ws
            self.ws_connected_event.set()

            if self.drop_next_ws:
                self.drop_next_ws = False
                await ws.close()
                return ws

            async for msg in ws:
                if msg.type != web.WSMsgType.TEXT:
                    continue
                d = json.loads(msg.data)
                req_id = d["id"]
                slot = self.pending.get(req_id)
                if not slot:
                    continue
                if d["type"] == "resp_start":
                    slot["status"] = d["status"]
                    slot["headers"] = d["headers"]
                elif d["type"] == "resp_chunk":
                    slot["chunks"].append(base64.b64decode(d["b64"]))
                elif d["type"] == "resp_end":
                    slot["done"].set()
            return ws

        relay_app.router.add_get("/ws", ws_handler)
        self.relay_runner = web.AppRunner(relay_app)
        await self.relay_runner.setup()
        self.relay_site = web.TCPSite(self.relay_runner, "127.0.0.1", 0)
        await self.relay_site.start()
        relay_port = self.relay_site._server.sockets[0].getsockname()[1]

        self.stop_event = asyncio.Event()
        self.config = RelayConfig(
            relay_url=f"ws://127.0.0.1:{relay_port}/ws",
            relay_secret="relay-test-secret",
            local_url=f"http://127.0.0.1:{backend_port}",
            relay_name="HOLY CLASH",
            allow_insecure_ws=True,
        )
        self.relay_task = asyncio.create_task(run_relay_loop(self.config, stop_event=self.stop_event))
        await asyncio.wait_for(self.ws_connected_event.wait(), timeout=5)

    async def asyncTearDown(self) -> None:
        self.stop_event.set()
        if self.active_ws and not self.active_ws.closed:
            await self.active_ws.close()
        self.relay_task.cancel()
        try:
            await self.relay_task
        except asyncio.CancelledError:
            pass
        await self.relay_runner.cleanup()
        await self.backend_runner.cleanup()

    async def send_via_relay(
        self,
        req_id: str,
        method: str,
        path: str,
        query: str = "",
        headers: Dict[str, str] = None,
        body: bytes = None,
        remote_ip: str = None,
    ) -> Dict[str, Any]:
        slot: Dict[str, Any] = {"status": None, "headers": {}, "chunks": [], "done": asyncio.Event()}
        self.pending[req_id] = slot
        payload: Dict[str, Any] = {
            "type": "req",
            "id": req_id,
            "method": method,
            "path": path,
            "query": query,
            "headers": headers or {},
        }
        if body is not None:
            payload["b64"] = base64.b64encode(body).decode("ascii")
        if remote_ip:
            payload["remote_ip"] = remote_ip
        await self.active_ws.send_json(payload)
        await asyncio.wait_for(slot["done"].wait(), timeout=5)
        self.pending.pop(req_id, None)
        slot["body"] = b"".join(slot["chunks"])
        return slot

    async def test_get_post_redirect_three_cookies_large_parallel_and_reconnect(self) -> None:
        # 1. GET + forwarded IP
        r1 = await self.send_via_relay("r1", "GET", "/hello", query="q=knight", remote_ip="203.0.113.5")
        self.assertEqual(r1["status"], 200)
        j1 = json.loads(r1["body"])
        self.assertEqual(j1["query"], "knight")
        self.assertEqual(j1["xff"], "203.0.113.5")
        self.assertEqual(j1["proxy_secret"], "relay-test-secret")

        # 2. POST with request body
        r2 = await self.send_via_relay("r2", "POST", "/echo", body=b'{"action":"save"}', headers={"Content-Type": "application/json"})
        self.assertEqual(r2["status"], 200)
        self.assertEqual(json.loads(r2["body"])["received"], '{"action":"save"}')

        # 3. Redirect (must NOT follow redirect)
        r3 = await self.send_via_relay("r3", "GET", "/oauth")
        self.assertEqual(r3["status"], 302)
        self.assertEqual(r3["headers"].get("Location"), "https://discord.com/oauth2/authorize?test=1")

        # 4. Three Set-Cookie headers preserved
        r4 = await self.send_via_relay("r4", "GET", "/cookies")
        self.assertEqual(r4["status"], 200)
        cookies: List[str] = r4["headers"].get("Set-Cookie", [])
        self.assertEqual(len(cookies), 3)
        joined = "; ".join(cookies)
        self.assertIn("access_token=a1", joined)
        self.assertIn("refresh_token=r2", joined)
        self.assertIn("session_id=99", joined)

        # 5. Large image > 300KB streamed intact
        r5 = await self.send_via_relay("r5", "GET", "/large.png")
        self.assertEqual(r5["status"], 200)
        self.assertEqual(r5["body"], self.large_payload)

        # 6. Parallel concurrent requests
        par = await asyncio.gather(
            self.send_via_relay("p1", "GET", "/slow", query="n=1&delay=0.12"),
            self.send_via_relay("p2", "GET", "/slow", query="n=2&delay=0.02"),
            self.send_via_relay("p3", "GET", "/slow", query="n=3&delay=0.08"),
            self.send_via_relay("p4", "GET", "/slow", query="n=4&delay=0.01"),
        )
        self.assertEqual([json.loads(x["body"])["id"] for x in par], ["1", "2", "3", "4"])

        # 7. Reconnect after relay drops WebSocket
        prev_conns = self.ws_connections
        self.ws_connected_event.clear()
        await self.active_ws.close()
        await asyncio.wait_for(self.ws_connected_event.wait(), timeout=5)
        self.assertGreater(self.ws_connections, prev_conns)
        r_after = await self.send_via_relay("r_after", "GET", "/hello", query="q=reconnected")
        self.assertEqual(r_after["status"], 200)
        self.assertEqual(json.loads(r_after["body"])["query"], "reconnected")


if __name__ == "__main__":
    unittest.main()
