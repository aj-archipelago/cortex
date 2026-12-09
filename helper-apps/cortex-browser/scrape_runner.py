"""Bound browser work, including Chromium startup and teardown.

Each admitted scrape owns a process group. A deadline or disconnected client
terminates that group, including Playwright and Chromium, before freeing its
capacity slot. The child still applies the sandbox and public-egress policy.
"""
import asyncio
import json
import logging
import os
from pathlib import Path
import signal
import sys
import time


class ScrapeUnavailable(Exception):
    def __init__(self, message, status, code):
        super().__init__(message)
        self.status = status
        self.code = code


def setting(name, default, maximum):
    try:
        value = int(os.environ.get(name, default))
        return value if 1 <= value <= maximum else default
    except ValueError:
        return default


class ScrapeRunner:
    def __init__(self, *, concurrency=4, queue_size=8, queue_timeout=15,
                 timeout=20, command=None):
        self.slots = asyncio.Semaphore(concurrency)
        self.capacity = concurrency + queue_size
        self.pending = 0
        self.queue_timeout = queue_timeout
        self.timeout = timeout
        self.command = command or [sys.executable, str(Path(__file__).with_name('scrape_worker.py'))]

    async def scrape(self, url, screenshot=False):
        if self.pending >= self.capacity:
            raise ScrapeUnavailable('Browser is busy; retry shortly.', 503, 'BROWSER_BUSY')
        self.pending += 1
        started = time.monotonic()
        outcome = "cancelled"
        acquired = False
        process = None
        try:
            try:
                await asyncio.wait_for(self.slots.acquire(), self.queue_timeout)
                acquired = True
            except TimeoutError:
                raise ScrapeUnavailable('Browser is busy; retry shortly.', 503, 'BROWSER_BUSY') from None
            process = await asyncio.create_subprocess_exec(
                *self.command, stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
                start_new_session=True,
            )
            try:
                output, _ = await asyncio.wait_for(process.communicate(json.dumps({
                    'url': url, 'screenshot': screenshot,
                }).encode()), timeout=self.timeout)
            except TimeoutError:
                raise ScrapeUnavailable('Browser request exceeded its processing deadline.',
                                        504, 'BROWSER_TIMEOUT') from None
            if process.returncode:
                raise ScrapeUnavailable('Browser process failed.', 502, 'BROWSER_PROCESS_FAILED')
            try:
                result = json.loads(output)
                if not isinstance(result, dict) or not isinstance(result.get('text'), str):
                    raise ValueError()
            except (ValueError, UnicodeError):
                raise ScrapeUnavailable('Browser returned an invalid response.', 502,
                                        'BROWSER_INVALID_RESPONSE') from None
            outcome = str(result_status(result))
            return result
        except ScrapeUnavailable as error:
            outcome = error.code
            raise
        except Exception:
            outcome = "BROWSER_INTERNAL_ERROR"
            raise
        finally:
            try:
                if process is not None:
                    # Even a normally exited worker may have left a descendant.
                    # SIGKILL is deliberate: graceful close can itself hang.
                    try:
                        os.killpg(process.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    # Drain pipes too: waiting with a full stdout pipe can
                    # otherwise hang even after the process has been killed.
                    try:
                        await asyncio.wait_for(process.communicate(), timeout=2)
                    except TimeoutError:
                        pass
            finally:
                if acquired:
                    self.slots.release()
                self.pending -= 1
                logging.info(json.dumps({"event": "browser_scrape_completed", "outcome": outcome,
                                         "duration_ms": round((time.monotonic() - started) * 1000),
                                         "pending": self.pending}))


runner = ScrapeRunner(
    concurrency=setting('BROWSER_MAX_CONCURRENT_SCRAPES', 4, 16),
    queue_size=setting('BROWSER_MAX_QUEUED_SCRAPES', 8, 64),
    queue_timeout=setting('BROWSER_QUEUE_TIMEOUT_SECONDS', 15, 20),
    timeout=setting('GLOBAL_TIMEOUT_SECONDS', 20, 30),
)


def result_status(result):
    # Preserve useful partial results. Empty timeout/error results must not
    # masquerade as successful HTTP requests in monitoring.
    if result.get('error') and not (result.get('text') or result.get('screenshot_base64')):
        return 504 if 'timed out' in result['error'].lower() else 502
    return 200
