"""Opt-in real Chromium checks through the public HTTP handler in a Linux image."""
import asyncio
import json
import time
import unittest

from aiohttp import ClientSession, web
import function_app


class BrowserHttpIntegrationTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        app = web.Application()
        app.router.add_post('/scrape', function_app.handle_aiohttp_request)
        self.server = web.AppRunner(app, handler_cancellation=True)
        await self.server.setup()
        site = web.TCPSite(self.server, '127.0.0.1', 0)
        await site.start()
        self.url = f'http://127.0.0.1:{site._server.sockets[0].getsockname()[1]}/scrape'
        self.client = ClientSession()

    async def asyncTearDown(self):
        await self.client.close()
        await self.server.cleanup()

    async def test_eight_parallel_real_browser_requests(self):
        async def scrape(i):
            start = time.monotonic()
            async with self.client.post(self.url, json={
                'url': 'https://example.com/', 'take_screenshot': i % 2 == 0,
            }) as response:
                result = await response.json()
                self.assertEqual(response.status, 200, result)
                self.assertIn('documentation examples', result['text'])
                if i % 2 == 0:
                    self.assertTrue(result.get('screenshot_base64'))
                return round(time.monotonic() - start, 3)
        durations = await asyncio.gather(*(scrape(i) for i in range(8)))
        print(json.dumps({'check': 'eight_parallel_http_scrapes', 'seconds': durations}), flush=True)
        self.assertEqual(function_app.runner.pending, 0)
        self.assertLess(max(durations), 40)

    async def test_client_disconnect_reclaims_browser_capacity(self):
        pending = asyncio.create_task(self.client.post(self.url, json={'url': 'https://example.com/', 'take_screenshot': True}))
        try:
            async with asyncio.timeout(6):
                while not function_app.runner.pending:
                    await asyncio.sleep(.02)
            await asyncio.sleep(.3)  # Allow the Chromium worker to start.
            pending.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await pending
            async with asyncio.timeout(4):
                while function_app.runner.pending:
                    await asyncio.sleep(.02)
            self.assertEqual(function_app.runner.pending, 0)
        finally:
            pending.cancel()


if __name__ == '__main__':
    unittest.main()
