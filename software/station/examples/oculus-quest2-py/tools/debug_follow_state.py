"""Follow the Quest2State queue and pretty-print live pose/button data.

Primary tool for verifying the head/controller streaming pipeline without
wearing the headset -- pair it with a synthetic WebSocket client (see
README.md) or the real Quest 2 browser page.

Usage:
    uv run python tools/debug_follow_state.py --station-server 127.0.0.1:8888
"""

import argparse
import asyncio
import logging
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))  # oculus-quest2-py/ for config.py
sys.path.insert(0, str(Path(__file__).parent.parent.parent.parent.parent.parent))  # repo root

from software.station.shared.station_py import new_station_client, StreamEntry
from target.gen_python.protobuf.drivers.oculus_quest2 import oculus_quest2 as q2

from config import Config

logging.basicConfig(level=logging.INFO, format="%(asctime)s - %(message)s")
logger = logging.getLogger(__name__)


def _format_pose(pose) -> str:
    if pose is None or not pose.get_valid():
        return "invalid"
    p = pose.get_position()
    o = pose.get_orientation()
    return (f"pos=({p.get_x():+.2f},{p.get_y():+.2f},{p.get_z():+.2f}) "
            f"rot=({o.get_x():+.2f},{o.get_y():+.2f},{o.get_z():+.2f},{o.get_w():+.2f})")


def _format_controller(c) -> str:
    hand = q2.Handedness(c.get_hand()).name
    stick = c.get_thumbstick()
    trigger = c.get_trigger()
    grip = c.get_grip()
    return (
        f"  {hand:9s} connected={c.get_connected()} "
        f"grip={_format_pose(c.get_grip_pose())} "
        f"stick=({stick.get_x():+.2f},{stick.get_y():+.2f}, click={stick.get_pressed()}) "
        f"trigger={trigger.get_value():.2f}({trigger.get_pressed()}) "
        f"grip_btn={grip.get_value():.2f}({grip.get_pressed()}) "
        f"A/X={c.get_button_a_x().get_pressed()} B/Y={c.get_button_b_y().get_pressed()} "
        f"menu={c.get_menu().get_pressed()}"
    )


async def run(station_server: str, state_queue_id: str) -> None:
    client = await new_station_client(station_server, logger)

    entries_queue: asyncio.Queue = asyncio.Queue()
    error_queue = client.follow(state_queue_id, entries_queue)
    logger.info("Following %s on %s", state_queue_id, station_server)

    while True:
        if not error_queue.empty():
            raise RuntimeError(f"follow error: {await error_queue.get()}")

        entry: StreamEntry = await entries_queue.get()
        if entry is None:
            raise RuntimeError("stream closed")

        state = q2.Quest2StateReader(entry.Data)
        print("=" * 90)
        print(f"session_active={state.get_session_active()} "
              f"xr_frame_time_ms={state.get_xr_frame_time_ms():.1f}")
        print(f"head: {_format_pose(state.get_head_pose())}")
        for controller in state.get_controllers() or []:
            print(_format_controller(controller))


def main():
    parser = argparse.ArgumentParser(description="Print live Quest2State updates")
    parser.add_argument("--station-server", default=Config.station_server)
    parser.add_argument("--state-queue-id", default=Config.state_queue_id)
    args = parser.parse_args()

    try:
        asyncio.run(run(args.station_server, args.state_queue_id))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
