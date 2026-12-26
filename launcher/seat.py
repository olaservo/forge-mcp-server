"""Run the pinned event loop with arguments read from a file, optionally recording live ATIF v2."""
import asyncio
import json
import runpy
import sys
from contextlib import suppress
from pathlib import Path
from types import SimpleNamespace

from fast_agent.session.session_manager import Session

# event_loop.py reads session.info.name to export the transcript. fast-agent 0.10.82 replaced it with session_id.
if hasattr(Session, "session_id") and not hasattr(Session, "info"):
    Session.info = property(lambda self: SimpleNamespace(name=self.session_id))


async def record(main, output, stop=None):
    from fast_agent.trace import capture_run

    # Capture outside the loop. The helper clears its context before each question.
    # A forced exit leaves the flushed .atif-e.jsonl even if finalization never runs.
    async with capture_run(Path(output), agent_name="seat"):
        if stop is None:
            await main()
            return

        # The helper normally waits forever. On host shutdown, unwind its MCP
        # connection in the task that opened it, then let capture_run finish.
        marker = Path(stop)
        task = asyncio.create_task(main())
        while not task.done():
            if marker.exists():
                task.cancel()
                with suppress(asyncio.CancelledError):
                    await task
                return
            await asyncio.wait([task], timeout=0.25)
        await task


if __name__ == "__main__":
    _, args_file, *trace = sys.argv
    with open(args_file, encoding="utf-8") as f:
        sys.argv = json.load(f)
    if trace:
        # The pinned script's __main__ block calls asyncio.run(main()).
        driver = runpy.run_path(sys.argv[0])
        asyncio.run(record(driver["main"], *trace))
    else:
        runpy.run_path(sys.argv[0], run_name="__main__")
