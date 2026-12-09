import json
import unittest
from pathlib import Path
from unittest.mock import patch

import azure.functions as func
import MarkitdownConverterFunction as handler


class HandlerSecurityTests(unittest.IsolatedAsyncioTestCase):
    async def test_rejects_local_files_and_private_networks(self):
        for uri in ("file:///etc/passwd", "http://127.0.0.1/file.txt", "http://169.254.169.254/file.txt"):
            request = func.HttpRequest("GET", "http://localhost/convert", params={"uri": uri}, body=b"")
            result = await handler.main(request)
            self.assertEqual(result.status_code, 400)
            self.assertIn("error", json.loads(result.get_body()))

    async def test_converts_only_the_bounded_download_result(self):
        async def download(uri, destination):
            self.assertEqual(uri, "https://example.com/canary.txt")
            Path(destination).write_text("Security conversion canary")

        request = func.HttpRequest("GET", "http://localhost/convert", params={"uri": "https://example.com/canary.txt"}, body=b"")
        with patch.object(handler, "download_document", download):
            result = await handler.main(request)
        self.assertEqual(result.status_code, 200)
        self.assertIn("Security conversion canary", json.loads(result.get_body())["markdown"])


if __name__ == "__main__":
    unittest.main()
