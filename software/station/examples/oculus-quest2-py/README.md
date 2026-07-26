# Oculus / Meta Quest 2 Bridge

Streams a Meta Quest 2's head pose, per-controller thumbstick, and button
state into a NormaCore `oculus-quest2/state` queue (`Quest2State` protobuf,
see `protobufs/drivers/oculus-quest2/oculus_quest2.proto`), using nothing
but the Quest 2's built-in browser (WebXR) and a small Python process. No
native app, no ALVR/SteamVR, no GPU dependency -- runs fine on the same
Raspberry Pi as the `station` server.

Optionally mirrors an existing station camera feed (`usbvideo` driver) back
into the headset as a flat, head-locked "screen" for basic FPV teleop feel.

## How it works

```
Quest 2 Browser (WebXR)  <-- wss:// -->  bridge.py  <-- NormaCore -->  station
   head/controller pose      JSON            |  Quest2State
   camera quad render        JPEG frames      |  usbvideo/<hash> (optional)
```

## 1. Generate a self-signed cert

WebXR requires a secure context. Generate a cert once (the Quest Browser
will need to trust it, one time, per device):

```bash
mkdir -p certs
openssl req -x509 -newkey rsa:2048 -nodes -days 365 \
  -keyout certs/key.pem -out certs/cert.pem \
  -subj "/CN=norma-core-quest2-bridge" \
  -addext "subjectAltName=IP:<your-host-lan-ip>"
```

## 2. (Optional) find a camera's queue id

If you want the return video feed, find the `usbvideo/<hash>` queue id for
the camera you want to mirror: either check the station-viewer UI, or grep
the station server's log output for the line it prints on startup:

```
Starting readonly queue: usbvideo/<hash>
```

## 3. Run

```bash
uv run python main.py \
  --station-server 127.0.0.1:8888 \
  --video-queue-id usbvideo/<hash>   # omit to run controller/head streaming only
```

## 4. Connect the Quest 2

1. Put the Quest 2 on the same LAN/Wi-Fi as the host running this bridge.
2. Open the Quest Browser and navigate to `https://<host-lan-ip>:8443`.
3. Accept the "connection is not private" warning (self-signed cert) --
   Advanced -> Proceed.
4. Tap **Enter VR**.

## 5. Verify

In a second terminal, run the debug tool to watch decoded state live as you
move your head and controllers:

```bash
uv run python tools/debug_follow_state.py --station-server 127.0.0.1:8888
```

See the repo-level testing notes for a headset-free verification path
(sending synthetic JSON over the WebSocket).

## Flags

| Flag                | Default                  | Notes                                            |
| -------------------- | ------------------------ | ------------------------------------------------- |
| `--station-server`   | `127.0.0.1:8888`         | NormaCore station address.                        |
| `--listen-host`      | `0.0.0.0`                | Bridge HTTPS/WSS bind address.                    |
| `--listen-port`      | `8443`                   | Bridge HTTPS/WSS port.                            |
| `--cert-path`        | `certs/cert.pem`         | TLS certificate.                                  |
| `--key-path`         | `certs/key.pem`          | TLS private key.                                  |
| `--state-queue-id`   | `oculus-quest2/state`    | Queue Quest2State is published onto.              |
| `--video-queue-id`   | (none)                   | `usbvideo/<hash>` queue to mirror into the headset. Omit to skip video. |

## Out of scope (v1)

- Mapping this input to actual robot control commands (Yahboom Dogzilla
  Lite / ElRobot) -- separate follow-up.
- Stereo/depth-correct passthrough of the camera feed -- the in-headset
  "screen" is one flat, head-locked, monocular quad (same image both eyes).
- Automatic discovery of `usbvideo/*` queue ids -- pass it explicitly.
