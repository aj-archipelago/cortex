"""One isolated scrape. Only the JSON result goes to stdout."""
import asyncio
import json
import sys

from function_app import scrape_and_screenshot_playwright


async def main():
    args = json.loads(sys.stdin.buffer.read())
    result = await scrape_and_screenshot_playwright(args['url'], args.get('screenshot', False))
    sys.stdout.write(json.dumps(result))
    sys.stdout.flush()


if __name__ == '__main__':
    asyncio.run(main())
