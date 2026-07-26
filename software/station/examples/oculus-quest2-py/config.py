"""CLI args for the Quest 2 WebXR bridge."""

import argparse
from dataclasses import dataclass
from pathlib import Path
from typing import Optional


@dataclass
class Config:
    station_server: str = "127.0.0.1:8888"
    listen_host: str = "0.0.0.0"
    listen_port: int = 8443
    cert_path: Path = Path("certs/cert.pem")
    key_path: Path = Path("certs/key.pem")
    state_queue_id: str = "oculus-quest2/state"
    video_queue_id: Optional[str] = None


def parse_args(argv=None) -> Config:
    parser = argparse.ArgumentParser(
        description="Bridge a Meta Quest 2 (WebXR, Quest Browser) into a NormaCore Quest2State queue"
    )
    parser.add_argument("--station-server", default=Config.station_server,
                         help="Station address, e.g. '127.0.0.1:8888' (default: %(default)s)")
    parser.add_argument("--listen-host", default=Config.listen_host,
                         help="Host the HTTPS/WSS bridge listens on (default: %(default)s)")
    parser.add_argument("--listen-port", type=int, default=Config.listen_port,
                         help="Port the HTTPS/WSS bridge listens on (default: %(default)s)")
    parser.add_argument("--cert-path", type=Path, default=Config.cert_path,
                         help="TLS certificate PEM path (default: %(default)s)")
    parser.add_argument("--key-path", type=Path, default=Config.key_path,
                         help="TLS private key PEM path (default: %(default)s)")
    parser.add_argument("--state-queue-id", default=Config.state_queue_id,
                         help="NormaCore queue to publish Quest2State onto (default: %(default)s)")
    parser.add_argument("--video-queue-id", default=None,
                         help="usbvideo/<hash> queue to forward into the headset. "
                              "Omit to run without a return video feed.")
    args = parser.parse_args(argv)

    return Config(
        station_server=args.station_server,
        listen_host=args.listen_host,
        listen_port=args.listen_port,
        cert_path=args.cert_path,
        key_path=args.key_path,
        state_queue_id=args.state_queue_id,
        video_queue_id=args.video_queue_id,
    )
