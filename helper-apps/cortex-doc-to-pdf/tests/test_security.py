import asyncio
import socket
import unittest
import urllib.parse
from unittest.mock import AsyncMock, patch

from document_converter import prepare_conversion_filenames, safe_filename
from request_handlers import build_content_disposition
from safe_download import PublicResolver, validate_url, require_public_ip


class DownloadSecurityTests(unittest.IsolatedAsyncioTestCase):
    def test_uploaded_names_cannot_escape_temporary_directory(self):
        for name in ("../../report.docx", "/tmp/report.docx", r"C:\temp\report.docx"):
            self.assertEqual(safe_filename(name), "report.docx")
        for name in ("..", ".", "", 'a".docx', "a\r\n.docx", "a\x00.docx"):
            with self.subTest(name=name), self.assertRaises(ValueError):
                safe_filename(name)
        self.assertEqual(safe_filename("مراجعة.docx"), "مراجعة.docx")

    def test_prepare_conversion_filenames_handles_long_percent_encoded_arabic_uris(self):
        arabic_stem = "تقرير_المراجعة_التحريرية_الشهري_للمشروع_الاعلامي_الجديد_النسخة_النهائية"
        encoded_name = urllib.parse.quote(f"{arabic_stem}.docx")
        self.assertGreater(len(encoded_name.encode("utf-8")), 240)
        temp_name, output_name = prepare_conversion_filenames(encoded_name, unquote_url=True)
        self.assertEqual(temp_name, "document.docx")
        self.assertTrue(output_name.endswith(".pdf"))
        self.assertLessEqual(len(output_name.encode("utf-8")), 130)

        # Percent-encoded path traversal cannot escape temp_dir or leak directory segments.
        temp_trav, out_trav = prepare_conversion_filenames("..%2F..%2Fsecret.pptx", unquote_url=True)
        self.assertEqual(temp_trav, "document.pptx")
        self.assertEqual(out_trav, "secret.pdf")

        # Stream uploads retain strict rejection for control chars, quotes, and dot segments.
        for bad in ("..", ".", "", 'a".docx', "a\r\n.docx", "a\x00.docx"):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                prepare_conversion_filenames(bad, unquote_url=False)

        # Long valid UTF-8 stream filenames are bounded cleanly without raising.
        long_stream = f"{'مراجعة_' * 40}.docx"
        self.assertGreater(len(long_stream.encode("utf-8")), 240)
        temp_long, out_long = prepare_conversion_filenames(long_stream, unquote_url=False)
        self.assertEqual(temp_long, "document.docx")
        self.assertTrue(out_long.endswith(".pdf"))
        self.assertLessEqual(len(out_long.encode("utf-8")), 130)

    def test_content_disposition_is_latin1_safe_for_unicode_filenames(self):
        self.assertEqual(build_content_disposition("report.pdf"), 'attachment; filename="report.pdf"')
        arabic_header = build_content_disposition("مراجعة.pdf")
        arabic_header.encode("latin-1")  # Must not raise UnicodeEncodeError in aiohttp
        self.assertIn('filename="document.pdf"', arabic_header)
        self.assertIn("filename*=UTF-8''", arabic_header)
        self.assertIn("%D9%85%D8%B1%D8%A7%D8%AC%D8%B9%D8%A9.pdf", arabic_header)
        injected = build_content_disposition('bad"\r\nX-Injected: 1.pdf')
        self.assertNotIn("\r", injected)
        self.assertNotIn("\n", injected)

    def test_blocks_private_or_non_web_urls(self):
        for url in ("file:///etc/passwd", "http://127.0.0.1/a", "http://169.254.169.254/a",
                    "http://168.63.129.16/a", "http://[::ffff:127.0.0.1]/a", "http://example.com:22/a",
                    "http://user:pass@example.com/a", "http://localhost/a", "http://host.internal/a"):
            with self.subTest(url=url), self.assertRaises(ValueError):
                validate_url(url)
        validate_url("https://example.com/report.docx?sig=encoded%2Bvalue")

    async def test_dns_pins_numeric_addresses_and_rejects_mixed_answers(self):
        loop = asyncio.get_running_loop()
        answers = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("8.8.8.8", 443))]
        with patch.object(loop, "getaddrinfo", AsyncMock(return_value=answers)):
            result = await PublicResolver().resolve("example.com", 443)
            self.assertEqual(result[0]["host"], "8.8.8.8")
            self.assertEqual(result[0]["flags"], socket.AI_NUMERICHOST)
        answers.append((socket.AF_INET, socket.SOCK_STREAM, 6, "", ("10.0.0.1", 443)))
        with patch.object(loop, "getaddrinfo", AsyncMock(return_value=answers)):
            with self.assertRaises(ValueError):
                await PublicResolver().resolve("example.com", 443)

    def test_blocks_transition_addresses(self):
        for address in ("64:ff9b::a00:1", "2002:7f00:1::", "fc00::1", "100.64.0.1"):
            with self.subTest(address=address), self.assertRaises(ValueError):
                require_public_ip(address)


if __name__ == "__main__":
    unittest.main()
