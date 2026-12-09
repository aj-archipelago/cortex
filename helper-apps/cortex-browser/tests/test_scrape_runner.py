import asyncio
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest

from scrape_runner import ScrapeRunner, ScrapeUnavailable, result_status


class ScrapeRunnerTests(unittest.IsolatedAsyncioTestCase):
    def runner(self, code, **kwargs):
        return ScrapeRunner(command=[sys.executable, '-c', code], **kwargs)

    async def test_parallel_work_is_bounded_and_waiters_make_progress(self):
        runner = self.runner('import json,sys,time; a=json.load(sys.stdin); time.sleep(.1); '
                             'print(json.dumps({"text":a["url"]}))', concurrency=2, queue_size=4)
        tasks = [asyncio.create_task(runner.scrape(str(i))) for i in range(6)]
        results = await asyncio.gather(*tasks)
        self.assertEqual([x['text'] for x in results], list(map(str, range(6))))
        self.assertEqual(runner.pending, 0)

    async def test_deadline_covers_hung_startup_and_recovers_capacity(self):
        runner = self.runner('import time; time.sleep(60)', concurrency=1, timeout=.15)
        started = time.monotonic()
        with self.assertRaises(ScrapeUnavailable) as error:
            await runner.scrape('https://example.com')
        self.assertEqual(error.exception.status, 504)
        self.assertLess(time.monotonic() - started, 3)
        self.assertEqual(runner.pending, 0)
        runner.command = [sys.executable, '-c', 'print(\'{"text":"recovered"}\')']
        self.assertEqual((await runner.scrape('https://example.com'))['text'], 'recovered')

    async def test_overload_and_wait_deadline_are_explicit(self):
        runner = self.runner('import time; time.sleep(60)', concurrency=1, queue_size=1,
                             queue_timeout=.1, timeout=5)
        first = asyncio.create_task(runner.scrape('first'))
        second = asyncio.create_task(runner.scrape('second'))
        await asyncio.sleep(.03)
        with self.assertRaises(ScrapeUnavailable) as full:
            await runner.scrape('third')
        self.assertEqual(full.exception.code, 'BROWSER_BUSY')
        with self.assertRaises(ScrapeUnavailable):
            await second
        first.cancel()
        await asyncio.gather(first, return_exceptions=True)
        self.assertEqual(runner.pending, 0)

    async def test_disconnected_caller_kills_child_and_descendant(self):
        with tempfile.TemporaryDirectory() as directory:
            pidfile = Path(directory) / 'pids.json'
            code = ('import subprocess,os,json,time; '
                    'p=subprocess.Popen(["sleep","60"]); '
                    f'open({str(pidfile)!r},"w").write(json.dumps([os.getpid(),p.pid])); '
                    'time.sleep(60)')
            runner = self.runner(code)
            task = asyncio.create_task(runner.scrape('test'))
            for _ in range(100):
                if pidfile.exists():
                    break
                await asyncio.sleep(.01)
            self.assertTrue(pidfile.exists())
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            await asyncio.sleep(.05)
            for pid in json.loads(pidfile.read_text()):
                try:
                    os.kill(pid, 0)
                except ProcessLookupError:
                    continue
                status = Path(f'/proc/{pid}/stat')
                self.assertTrue(status.exists() and status.read_text().split()[2] == 'Z',
                                f'process {pid} survived cancellation')
            self.assertEqual(runner.pending, 0)

    async def test_full_output_pipe_does_not_wedge_timeout_cleanup(self):
        runner = self.runner('import sys,time; sys.stdout.write("x"*200000); sys.stdout.flush(); '
                             'time.sleep(60)', timeout=.15)
        with self.assertRaises(ScrapeUnavailable):
            await asyncio.wait_for(runner.scrape('test'), 3)
        self.assertEqual(runner.pending, 0)

    def test_empty_errors_are_not_http_success_but_partial_results_are(self):
        self.assertEqual(result_status({'text': '', 'error': 'Operation timed out'}), 504)
        self.assertEqual(result_status({'text': '', 'error': 'Navigation failed'}), 502)
        self.assertEqual(result_status({'text': 'useful text', 'error': 'Screenshot timed out'}), 200)


if __name__ == '__main__':
    unittest.main()
