"""Forward an existing usbvideo camera queue into the WebXR bridge.

Reuses whatever camera is already streaming through NormaCore (see the
`usbvideo` driver, `protobufs/drivers/usbvideo/`) -- no new video plumbing.
Only JPEG-encoded frames can be shown in the browser without a video
decoder, so non-JPEG formats (e.g. raw NCHW) are logged once and skipped.
"""

import asyncio
import logging

from target.gen_python.protobuf.drivers.usbvideo import usbvideo, frame as frame_pb2

from bridge import WebXRBridge


async def forward_video(
    client, queue_id: str, bridge: WebXRBridge, logger: logging.Logger,
) -> None:
    entries_queue: asyncio.Queue = asyncio.Queue()
    error_queue = client.follow(queue_id, entries_queue)

    logger.info("Forwarding video from %s into the headset", queue_id)
    warned_non_jpeg = False
    frame_index = 0

    while True:
        if not error_queue.empty():
            err = error_queue.get_nowait()
            raise RuntimeError(f"video stream error on {queue_id}: {err}")

        entry = await entries_queue.get()
        if entry is None:
            raise RuntimeError(f"video stream closed: {queue_id}")

        try:
            envelope = usbvideo.RxEnvelopeReader(entry.Data)
        except Exception:
            logger.exception("Failed to decode usbvideo RxEnvelope")
            continue

        if envelope.get_type() != usbvideo.RxEnvelopeType.ET_FRAMES:
            continue

        frames = envelope.get_frames()
        if frames is None:
            continue

        fmt = frames.get_format()
        if fmt is None or fmt.get_kind() != frame_pb2.FrameFormatKind.FF_JPEG:
            if not warned_non_jpeg:
                logger.warning(
                    "Skipping non-JPEG video frames on %s (kind=%s); "
                    "the in-headset viewer only supports JPEG",
                    queue_id, fmt.get_kind() if fmt else None,
                )
                warned_non_jpeg = True
            continue

        for jpeg_bytes in frames.get_frames_data() or []:
            frame_index += 1
            await bridge.broadcast_frame(bytes(jpeg_bytes), frame_index)
