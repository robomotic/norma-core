"""Meta Quest 2 -> NormaCore bridge.

Serves a WebXR page to the Quest 2's built-in browser, streams head pose /
controller joystick+button state into a `Quest2State` queue, and (if
`--video-queue-id` is set) mirrors an existing station camera feed back into
the headset.

Usage:
    uv run python main.py --station-server 127.0.0.1:8888

See README.md for cert generation and how to find a camera's queue id.
"""

import asyncio
import logging
import sys
from pathlib import Path

# Add repo root so the generated protobuf and station_py imports resolve.
sys.path.insert(0, str(Path(__file__).parent.parent.parent.parent.parent))

from software.station.shared.station_py import new_station_client

from config import parse_args
from bridge import WebXRBridge
from video_forward import forward_video

logging.basicConfig(level=logging.INFO, format="%(asctime)s - %(message)s")
logger = logging.getLogger(__name__)


async def main_async(cfg) -> None:
    client = await new_station_client(cfg.station_server, logger)
    bridge = WebXRBridge(cfg, client, logger)

    tasks = [asyncio.create_task(bridge.serve())]
    if cfg.video_queue_id:
        tasks.append(asyncio.create_task(
            forward_video(client, cfg.video_queue_id, bridge, logger)
        ))
    else:
        logger.info("No --video-queue-id set; running head/controller streaming only")

    done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_EXCEPTION)
    for t in done:
        t.result()


def main():
    cfg = parse_args()
    try:
        asyncio.run(main_async(cfg))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
