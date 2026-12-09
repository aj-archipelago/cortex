"""A per-scrape proxy that pins browser connections to public IP addresses.

Validation and connection use the same DNS answer. Chromium still validates TLS
inside CONNECT tunnels; the proxy never decrypts or replaces certificates.
"""

import asyncio
import ipaddress
import re
import socket
from contextlib import suppress
from urllib.parse import urlsplit


class UnsafeDestination(ValueError):
    pass


def parse_destination(url):
    if not isinstance(url, str) or any(ord(c) < 33 or ord(c) == 127 for c in url):
        raise UnsafeDestination("A public HTTP or HTTPS URL is required")
    try:
        parsed = urlsplit(url)
        host = parsed.hostname
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        if parsed.scheme not in ("http", "https") or not host or parsed.username is not None or parsed.password is not None:
            raise ValueError()
        if "\\" in url or "%" in host or port not in (80, 443):
            raise ValueError()
        host = host.rstrip(".").encode("idna").decode("ascii")
        if not host or host == "localhost" or host.endswith((".localhost", ".local", ".internal")):
            raise ValueError()
    except (ValueError, UnicodeError):
        raise UnsafeDestination("Only public HTTP/HTTPS destinations on ports 80 and 443 are supported") from None
    return parsed, host, port


async def public_addresses(host, port):
    try:
        answers = await asyncio.wait_for(
            asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM),
            timeout=5,
        )
        addresses = list(dict.fromkeys(answer[4][0] for answer in answers))
        if not addresses:
            raise ValueError()
        for address in addresses:
            ip = ipaddress.ip_address(address)
            if not ip.is_global or ip.is_multicast or ip.is_unspecified or str(ip) == "168.63.129.16":
                raise ValueError()
            # Reject IPv4 transition mechanisms that can hide private endpoints.
            if isinstance(ip, ipaddress.IPv6Address) and (ip.ipv4_mapped or ip.sixtofour or ip.teredo):
                raise ValueError()
            if isinstance(ip, ipaddress.IPv6Address) and any(ip in network for network in (
                ipaddress.ip_network("64:ff9b::/96"), ipaddress.ip_network("64:ff9b:1::/48"),
            )):
                raise ValueError()
    except (ValueError, OSError, asyncio.TimeoutError):
        raise UnsafeDestination("The destination must resolve only to public IP addresses") from None
    return addresses


async def validate_url(url):
    _, host, port = parse_destination(url)
    await public_addresses(host, port)


class PublicEgressProxy:
    def __init__(self):
        self.server = None
        self.tasks = set()
        self.connections = asyncio.Semaphore(32)

    async def __aenter__(self):
        self.server = await asyncio.start_server(self._accept, "127.0.0.1", 0, limit=65536)
        self.url = f"http://127.0.0.1:{self.server.sockets[0].getsockname()[1]}"
        return self

    async def __aexit__(self, *_):
        self.server.close()
        await self.server.wait_closed()
        for task in list(self.tasks):
            task.cancel()
        await asyncio.gather(*self.tasks, return_exceptions=True)

    async def _accept(self, reader, writer):
        task = asyncio.current_task()
        self.tasks.add(task)
        upstream_writer = None
        connected = False
        try:
            async with asyncio.timeout(30), self.connections:
                header = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=5)
                lines = header.decode("iso-8859-1").split("\r\n")
                method, target, version = lines[0].split(" ")
                if version not in ("HTTP/1.0", "HTTP/1.1") or method not in ("GET", "HEAD", "CONNECT"):
                    raise UnsafeDestination("Unsupported proxy request")
                is_tunnel = method == "CONNECT"
                parsed, host, port = parse_destination("https://" + target if is_tunnel else target)
                if is_tunnel and (port != 443 or parsed.path or parsed.query or parsed.fragment):
                    raise UnsafeDestination("Invalid HTTPS tunnel")
                if not is_tunnel and parsed.scheme != "http":
                    raise UnsafeDestination("HTTPS requires a tunnel")
                addresses = await public_addresses(host, port)
                # Numeric IP avoids a second DNS lookup and DNS-rebinding races.
                for address in addresses:
                    try:
                        upstream_reader, upstream_writer = await asyncio.wait_for(
                            asyncio.open_connection(address, port), timeout=5,
                        )
                        break
                    except OSError:
                        continue
                if upstream_writer is None:
                    raise OSError("Unable to connect to public destination")
                if is_tunnel:
                    writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                    await writer.drain()
                else:
                    path = parsed.path or "/"
                    if parsed.query:
                        path += "?" + parsed.query
                    authority = f"[{host}]" if ":" in host else host
                    if port != 80:
                        authority += f":{port}"
                    forwarded = [f"{method} {path} {version}", f"Host: {authority}", "Connection: close"]
                    for line in lines[1:]:
                        if not line:
                            continue
                        name, separator, _ = line.partition(":")
                        if not separator or not re.fullmatch(r"[!#$%&'*+.^_`|~0-9A-Za-z-]+", name):
                            raise UnsafeDestination("Invalid HTTP header")
                        if name.lower() in ("host", "connection", "proxy-connection", "proxy-authorization"):
                            continue
                        # Scrape requests do not forward HTTP bodies or pipelining.
                        if name.lower() in ("content-length", "transfer-encoding", "upgrade"):
                            raise UnsafeDestination("Unsupported HTTP request body")
                        forwarded.append(line)
                    upstream_writer.write(("\r\n".join(forwarded) + "\r\n\r\n").encode("iso-8859-1"))
                    await upstream_writer.drain()
                connected = True

                async def copy(source, destination):
                    while data := await source.read(65536):
                        destination.write(data)
                        await destination.drain()

                if is_tunnel:
                    tasks = [asyncio.create_task(copy(reader, upstream_writer)), asyncio.create_task(copy(upstream_reader, writer))]
                    try:
                        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                    finally:
                        for transfer in tasks:
                            transfer.cancel()
                        await asyncio.gather(*tasks, return_exceptions=True)
                else:
                    await copy(upstream_reader, writer)
        except (ValueError, OSError, asyncio.TimeoutError, asyncio.IncompleteReadError, asyncio.LimitOverrunError):
            if not connected:
                with suppress(OSError):
                    writer.write(b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
                    await writer.drain()
        finally:
            streams = [stream for stream in (upstream_writer, writer) if stream]
            # Close both transports before awaiting: cancellation during one
            # wait must not leave the other socket open.
            for stream in streams:
                stream.close()
            for stream in streams:
                with suppress(OSError):
                    await stream.wait_closed()
            self.tasks.discard(task)
