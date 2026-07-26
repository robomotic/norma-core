"""HTTPS static-file + WSS data-channel bridge for the Quest 2 WebXR page.

Serves `webxr/index.html` + `webxr/app.js` over TLS and accepts a WebSocket
connection on the same host/port/path: plain GETs are answered with the
static files, while the WebSocket upgrade request (distinguished by its
`Upgrade: websocket` header) falls through to the normal handshake. One
process, one port, one self-signed cert to trust on the headset.
"""

import asyncio
import json
import logging
import ssl
import struct
import time
from pathlib import Path
from typing import Optional

import websockets
from websockets.datastructures import Headers
from websockets.http11 import Response

from config import Config
from target.gen_python.protobuf.drivers.oculus_quest2 import oculus_quest2 as q2

WEBXR_DIR = Path(__file__).parent / "webxr"

_STATIC_FILES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
}


def _pose_from_json(d: Optional[dict]) -> q2.Pose:
    d = d or {}
    pos = d.get("position") or [0.0, 0.0, 0.0]
    ori = d.get("orientation") or [0.0, 0.0, 0.0, 1.0]
    return q2.Pose(
        valid=bool(d.get("valid", False)),
        position=q2.Vec3(x=float(pos[0]), y=float(pos[1]), z=float(pos[2])),
        orientation=q2.Quaternion(x=float(ori[0]), y=float(ori[1]), z=float(ori[2]), w=float(ori[3])),
    )


def _button_from_json(d: Optional[dict]) -> q2.ButtonState:
    d = d or {}
    return q2.ButtonState(
        pressed=bool(d.get("pressed", False)),
        touched=bool(d.get("touched", False)),
        value=float(d.get("value", 0.0)),
    )


def _thumbstick_from_json(d: Optional[dict]) -> q2.ThumbstickState:
    d = d or {}
    return q2.ThumbstickState(
        x=float(d.get("x", 0.0)),
        y=float(d.get("y", 0.0)),
        pressed=bool(d.get("pressed", False)),
    )


_HANDEDNESS = {"left": q2.Handedness.HAND_LEFT, "right": q2.Handedness.HAND_RIGHT}


def _controller_from_json(d: dict) -> q2.ControllerState:
    return q2.ControllerState(
        hand=_HANDEDNESS.get(d.get("hand"), q2.Handedness.HAND_UNSPECIFIED),
        connected=bool(d.get("connected", False)),
        grip_pose=_pose_from_json(d.get("gripPose")),
        target_ray_pose=_pose_from_json(d.get("targetRayPose")),
        trigger=_button_from_json(d.get("trigger")),
        grip=_button_from_json(d.get("grip")),
        thumbstick=_thumbstick_from_json(d.get("thumbstick")),
        button_a_x=_button_from_json(d.get("buttonAX")),
        button_b_y=_button_from_json(d.get("buttonBY")),
        menu=_button_from_json(d.get("menu")),
    )


def encode_quest2_state(payload: dict) -> bytes:
    """Map the browser's per-frame JSON payload onto an encoded Quest2State."""
    state = q2.Quest2State(
        monotonic_stamp_ns=time.monotonic_ns(),
        local_stamp_ns=time.time_ns(),
        xr_frame_time_ms=float(payload.get("xrFrameTimeMs", 0.0)),
        session_active=bool(payload.get("sessionActive", False)),
        head_pose=_pose_from_json(payload.get("head")),
        controllers=[_controller_from_json(c) for c in payload.get("controllers", [])],
    )
    return state.encode()


class WebXRBridge:
    """Serves the WebXR page + WSS data channel on one TLS listener.

    Browser -> bridge: per-frame JSON (head/controller state), published onto
    `cfg.state_queue_id`. Bridge -> browser: forwarded camera JPEG frames
    (see `broadcast_frame`), for display inside the immersive-vr session.
    """

    def __init__(self, cfg: Config, station_client, logger: logging.Logger):
        self.cfg = cfg
        self.station_client = station_client
        self.logger = logger
        self._video_sinks: set = set()

    async def serve(self) -> None:
        ssl_context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ssl_context.load_cert_chain(str(self.cfg.cert_path), str(self.cfg.key_path))

        async with websockets.serve(
            self._handler,
            self.cfg.listen_host,
            self.cfg.listen_port,
            ssl=ssl_context,
            process_request=self._process_request,
        ):
            self.logger.info(
                "WebXR bridge listening on https://%s:%d",
                self.cfg.listen_host, self.cfg.listen_port,
            )
            await asyncio.Future()  # run forever

    def _process_request(self, connection, request):
        # A genuine WebSocket upgrade carries this header; let it fall through
        # to the normal handshake instead of being treated as a static GET.
        if request.headers.get("Upgrade", "").lower() == "websocket":
            return None

        path = request.path.split("?", 1)[0]
        route = _STATIC_FILES.get(path)
        if route is None:
            return connection.respond(404, "Not found")

        filename, content_type = route
        try:
            body = (WEBXR_DIR / filename).read_bytes()
        except FileNotFoundError:
            return connection.respond(404, "Not found")

        return Response(200, "OK", Headers({
            "Content-Type": content_type,
            "Content-Length": str(len(body)),
            "Cache-Control": "no-store",
        }), body)

    async def _handler(self, websocket) -> None:
        self._video_sinks.add(websocket)
        self.logger.info("Browser connected (%d active)", len(self._video_sinks))
        try:
            async for message in websocket:
                if not isinstance(message, str):
                    continue  # only JSON control frames are expected inbound
                try:
                    encoded = encode_quest2_state(json.loads(message))
                    await self.station_client.enqueue(self.cfg.state_queue_id, encoded)
                except Exception:
                    self.logger.exception("Failed to process a Quest2 frame")
        finally:
            self._video_sinks.discard(websocket)
            self.logger.info("Browser disconnected (%d active)", len(self._video_sinks))

    async def broadcast_frame(self, jpeg_bytes: bytes, frame_index: int) -> None:
        """Send a JPEG frame (8-byte little-endian index header + bytes) to every
        connected browser tab, for display inside the immersive-vr session."""
        if not self._video_sinks:
            return
        message = struct.pack("<Q", frame_index) + jpeg_bytes
        dead = []
        for sink in self._video_sinks:
            try:
                await sink.send(message)
            except websockets.ConnectionClosed:
                dead.append(sink)
        for sink in dead:
            self._video_sinks.discard(sink)
