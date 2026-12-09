"""Bounded document downloads with connections pinned to public DNS answers."""

import asyncio
import ipaddress
import socket
import ssl
from urllib.parse import urlsplit, urljoin

import aiohttp
import certifi

MAX_DOCUMENT_BYTES = 100 * 1024 * 1024


def require_public_ip(address):
    ip = ipaddress.ip_address(address)
    if not ip.is_global or ip.is_multicast or ip.is_unspecified or str(ip) == "168.63.129.16":
        raise ValueError("Document URLs must resolve only to public addresses")
    if isinstance(ip, ipaddress.IPv6Address) and (
        ip.ipv4_mapped or ip.sixtofour or ip.teredo
        or ip in ipaddress.ip_network("64:ff9b::/96")
        or ip in ipaddress.ip_network("64:ff9b:1::/48")
    ):
        raise ValueError("IPv4 transition addresses are not supported")


def validate_url(url):
    if not isinstance(url, str) or "\\" in url or any(ord(c) < 33 or ord(c) == 127 for c in url):
        raise ValueError("A public HTTP or HTTPS document URL is required")
    parsed = urlsplit(url)
    host = parsed.hostname
    if parsed.scheme not in ("http", "https") or not host or parsed.username is not None or parsed.password is not None:
        raise ValueError("A public HTTP or HTTPS document URL is required")
    if parsed.port not in (None, 80, 443) or "%" in host:
        raise ValueError("Only standard web ports are supported")
    host = host.rstrip(".").lower()
    if host == "localhost" or host.endswith((".localhost", ".local", ".internal")):
        raise ValueError("Private document URLs are not supported")
    try:
        ipaddress.ip_address(host)
    except ValueError:
        pass
    else:
        require_public_ip(host)


class PublicResolver(aiohttp.abc.AbstractResolver):
    async def resolve(self, host, port=0, family=socket.AF_INET):
        answers = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
        if not answers:
            raise ValueError("Document URL has no public DNS answers")
        results = []
        for af, _, proto, _, address in answers:
            require_public_ip(address[0])
            results.append(dict(hostname=host, host=address[0], port=port, family=af, proto=proto, flags=socket.AI_NUMERICHOST))
        return results

    async def close(self):
        pass


async def download_document(url, destination):
    connector = aiohttp.TCPConnector(resolver=PublicResolver(), ssl=ssl.create_default_context(cafile=certifi.where()))
    async with asyncio.timeout(60), aiohttp.ClientSession(connector=connector, trust_env=False) as session:
        for _ in range(6):
            validate_url(url)
            async with session.get(url, allow_redirects=False) as response:
                if response.status in (301, 302, 303, 307, 308):
                    location = response.headers.get("Location")
                    if not location:
                        raise ValueError("Document redirect has no destination")
                    url = urljoin(url, location)
                    continue
                response.raise_for_status()
                if response.content_length and response.content_length > MAX_DOCUMENT_BYTES:
                    raise ValueError("Document exceeds the 100 MiB conversion limit")
                size = 0
                with open(destination, "wb") as output:
                    async for chunk in response.content.iter_chunked(65536):
                        size += len(chunk)
                        if size > MAX_DOCUMENT_BYTES:
                            raise ValueError("Document exceeds the 100 MiB conversion limit")
                        output.write(chunk)
                return
        raise ValueError("Too many document redirects")
