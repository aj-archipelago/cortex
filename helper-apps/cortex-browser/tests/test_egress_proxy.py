import asyncio
import socket
import sys
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from egress_proxy import PublicEgressProxy, UnsafeDestination, parse_destination, public_addresses


class DestinationTests(unittest.IsolatedAsyncioTestCase):
    def test_rejects_invalid_and_non_web_destinations(self):
        for url in [None, 42, "file:///etc/passwd", "http://user:pass@example.com", "http://localhost",
                    "http://localhost.", "http://foo.local", "http://foo.internal", "http://example.com:22",
                    "http://example.com\\@127.0.0.1", "http://example.com\n", "http://[fe80::1%25eth0]/"]:
            with self.subTest(url=url), self.assertRaises(UnsafeDestination):
                parse_destination(url)

    async def test_rejects_private_or_mixed_dns_answers(self):
        blocked = ["127.0.0.1", "10.1.2.3", "169.254.169.254", "168.63.129.16", "192.168.1.1",
                   "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "fc00::1", "fe80::1",
                   "::ffff:127.0.0.1", "2002:7f00:1::", "64:ff9b::a00:1"]
        loop = asyncio.get_running_loop()
        for address in blocked:
            with self.subTest(address=address):
                answers = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, 443)) for ip in ["8.8.8.8", address]]
                with patch.object(loop, "getaddrinfo", AsyncMock(return_value=answers)):
                    with self.assertRaises(UnsafeDestination):
                        await public_addresses("example.com", 443)

    async def test_public_dns_is_accepted_without_duplicates(self):
        answers = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("8.8.8.8", 443))] * 2
        with patch.object(asyncio.get_running_loop(), "getaddrinfo", AsyncMock(return_value=answers)):
            self.assertEqual(await public_addresses("example.com", 443), ["8.8.8.8"])

    async def test_dns_failure_is_closed(self):
        with patch.object(asyncio.get_running_loop(), "getaddrinfo", AsyncMock(side_effect=socket.gaierror())):
            with self.assertRaises(UnsafeDestination):
                await public_addresses("example.com", 443)

    async def test_proxy_blocks_loopback_and_connect_tunnels(self):
        async with PublicEgressProxy() as proxy:
            port = int(proxy.url.rsplit(":", 1)[1])
            for request in [b"GET http://127.0.0.1/ HTTP/1.1\r\n\r\n",
                            b"CONNECT 169.254.169.254:443 HTTP/1.1\r\n\r\n",
                            b"CONNECT example.com:22 HTTP/1.1\r\n\r\n",
                            b"GET file:///etc/passwd HTTP/1.1\r\n\r\n"]:
                reader, writer = await asyncio.open_connection("127.0.0.1", port)
                writer.write(request)
                await writer.drain()
                self.assertTrue((await reader.read()).startswith(b"HTTP/1.1 403"))
                writer.close()
                await writer.wait_closed()

    async def test_connection_uses_validated_numeric_address(self):
        async with PublicEgressProxy() as proxy:
            reader, writer = await asyncio.open_connection("127.0.0.1", int(proxy.url.rsplit(":", 1)[1]))
            with patch("egress_proxy.public_addresses", AsyncMock(return_value=["8.8.8.8"])) as resolve:
                with patch("egress_proxy.asyncio.open_connection", AsyncMock(side_effect=OSError())) as connect:
                    writer.write(b"CONNECT example.com:443 HTTP/1.1\r\n\r\n")
                    await writer.drain()
                    self.assertTrue((await reader.read()).startswith(b"HTTP/1.1 403"))
                    resolve.assert_awaited_once_with("example.com", 443)
                    connect.assert_awaited_once_with("8.8.8.8", 443)
            writer.close()
            await writer.wait_closed()

    async def test_http_forwards_path_and_host_without_proxy_credentials(self):
        received = []

        async def upstream(reader, writer):
            received.append(await reader.readuntil(b"\r\n\r\n"))
            writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello")
            await writer.drain()
            writer.close()
            await writer.wait_closed()

        server = await asyncio.start_server(upstream, "127.0.0.1", 0)
        original_connect = asyncio.open_connection
        try:
            async with PublicEgressProxy() as proxy:
                reader, writer = await original_connect("127.0.0.1", int(proxy.url.rsplit(":", 1)[1]))
                async def connect(host, port):
                    self.assertEqual((host, port), ("8.8.8.8", 80))
                    return await original_connect("127.0.0.1", server.sockets[0].getsockname()[1])
                with patch("egress_proxy.public_addresses", AsyncMock(return_value=["8.8.8.8"])), patch("egress_proxy.asyncio.open_connection", connect):
                    writer.write(b"GET http://example.com/page?q=one HTTP/1.1\r\nHost: wrong\r\nProxy-Authorization: secret\r\nAccept: text/html\r\n\r\n")
                    await writer.drain()
                    response = await asyncio.wait_for(reader.read(), 2)
                self.assertTrue(response.endswith(b"hello"))
                self.assertIn(b"GET /page?q=one HTTP/1.1\r\nHost: example.com\r\n", received[0])
                self.assertNotIn(b"secret", received[0])
                self.assertNotIn(b"wrong", received[0])
                writer.close()
                await writer.wait_closed()
        finally:
            server.close()
            await server.wait_closed()

    async def test_connect_tunnel_preserves_bytes_in_both_directions(self):
        async def upstream(reader, writer):
            data = await reader.readexactly(5)
            writer.write(data[::-1])
            await writer.drain()
            writer.close()
            await writer.wait_closed()

        server = await asyncio.start_server(upstream, "127.0.0.1", 0)
        original_connect = asyncio.open_connection
        try:
            async with PublicEgressProxy() as proxy:
                reader, writer = await original_connect("127.0.0.1", int(proxy.url.rsplit(":", 1)[1]))
                async def connect(host, port):
                    self.assertEqual((host, port), ("8.8.8.8", 443))
                    return await original_connect("127.0.0.1", server.sockets[0].getsockname()[1])
                with patch("egress_proxy.public_addresses", AsyncMock(return_value=["8.8.8.8"])), patch("egress_proxy.asyncio.open_connection", connect):
                    writer.write(b"CONNECT example.com:443 HTTP/1.1\r\n\r\n")
                    await writer.drain()
                    self.assertIn(b"200 Connection Established", await reader.readuntil(b"\r\n\r\n"))
                    writer.write(b"\x16\x03\x01\x00\x01")
                    await writer.drain()
                    self.assertEqual(await asyncio.wait_for(reader.readexactly(5), 2), b"\x01\x00\x01\x03\x16")
                writer.close()
                await writer.wait_closed()
        finally:
            server.close()
            await server.wait_closed()


if __name__ == "__main__":
    unittest.main()
