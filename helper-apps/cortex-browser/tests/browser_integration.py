"""Run in the built Linux image; no cloud credentials or private services."""
import asyncio
import base64
import unittest
from unittest.mock import patch

import egress_proxy
from function_app import scrape_and_screenshot_playwright


class BrowserIntegrationTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.private_hits = 0

        async def private(reader, writer):
            self.private_hits += 1
            writer.close()
            await writer.wait_closed()

        async def public(reader, writer):
            request = await reader.readuntil(b"\r\n\r\n")
            if b"/redirect " in request:
                writer.write(f"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{self.private_port}/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".encode())
            else:
                body = f'<html><body><h1>Safe public fixture</h1><img src="http://127.0.0.1:{self.private_port}/private"><iframe src="http://169.254.169.254/"></iframe></body></html>'.encode()
                if b"/text " in request:
                    body = b'<html><body><main>' + b'Complete public article. ' * 30 + b'</main></body></html>'
                if b"/article-one " in request:
                    body = b"""<html><body><nav>Navigation template</nav><article style="min-height:300vh"><h1>First article</h1><p>The museum opens on Monday.</p></article><script>
                        addEventListener('scroll', () => { if (scrollY > 100) {
                            history.pushState({}, '', '/article-two');
                            document.querySelector('article').innerHTML = '<h1>Second article</h1><p>The bakery opens on Friday.</p>';
                        }});
                    </script></body></html>"""
                if b"/busy " in request:
                    body = b'<html><body><main aria-busy="true">' + b'Loading placeholder. ' * 30 + b'</main><script>setTimeout(() => { const m = document.querySelector("main"); m.textContent = "Finished dynamic article."; m.removeAttribute("aria-busy"); }, 500)</script></body></html>'
                writer.write(f"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {len(body)}\r\nConnection: close\r\n\r\n".encode() + body)
            await writer.drain()
            writer.close()
            await writer.wait_closed()

        self.private_server = await asyncio.start_server(private, "127.0.0.1", 0)
        self.private_port = self.private_server.sockets[0].getsockname()[1]
        self.public_server = await asyncio.start_server(public, "127.0.0.1", 0)

    async def asyncTearDown(self):
        for server in (self.private_server, self.public_server):
            server.close()
            await server.wait_closed()

    async def scrape_fixture(self, path, screenshot=False):
        original_resolve = egress_proxy.public_addresses
        original_connect = asyncio.open_connection

        async def resolve(host, port):
            if host == "public-fixture.example":
                return ["8.8.8.8"]
            return await original_resolve(host, port)

        async def connect(host, port, *args, **kwargs):
            if host == "8.8.8.8" and port == 80:
                return await original_connect("127.0.0.1", self.public_server.sockets[0].getsockname()[1])
            return await original_connect(host, port, *args, **kwargs)

        with patch("egress_proxy.public_addresses", resolve), patch("egress_proxy.asyncio.open_connection", connect):
            return await scrape_and_screenshot_playwright("http://public-fixture.example" + path, screenshot)

    async def test_page_and_screenshot_work_while_private_subrequests_are_blocked(self):
        result = await self.scrape_fixture("/", screenshot=True)
        self.assertIn("Safe public fixture", result["text"])
        self.assertTrue(base64.b64decode(result["screenshot_base64"]).startswith(b"\xff\xd8"))
        self.assertEqual(self.private_hits, 0)

    async def test_redirect_does_not_reach_private_listener(self):
        result = await self.scrape_fixture("/redirect")
        self.assertEqual(self.private_hits, 0)
        self.assertTrue(result.get("error") or not result.get("text"))

    async def test_ready_text_returns_without_screenshot_preparation(self):
        result = await self.scrape_fixture("/text")
        self.assertEqual(result["extraction"], "domcontentloaded")
        self.assertEqual(result["text"].count("Complete public article."), 30)
        self.assertNotIn("screenshot_base64", result)

    async def test_screenshot_preserves_the_requested_article_on_infinite_scroll(self):
        result = await self.scrape_fixture("/article-one", screenshot=True)
        self.assertIn("The museum opens on Monday.", result["text"])
        self.assertNotIn("bakery", result["text"])
        self.assertEqual(result["url"], "http://public-fixture.example/article-one")
        self.assertTrue(base64.b64decode(result["screenshot_base64"]).startswith(b"\xff\xd8"))

    async def test_busy_page_uses_dynamic_loading_path(self):
        result = await self.scrape_fixture("/busy")
        self.assertNotIn("extraction", result)
        self.assertIn("Finished dynamic article.", result["text"])
        self.assertNotIn("Loading placeholder", result["text"])

    async def test_rejects_expired_https_certificate(self):
        result = await scrape_and_screenshot_playwright("https://expired.badssl.com/", False)
        self.assertIn("ERR_CERT", result["error"])
        self.assertEqual(result["text"], "")


if __name__ == "__main__":
    unittest.main()
