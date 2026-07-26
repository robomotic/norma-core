// Quest 2 WebXR bridge page.
//
// - Requests an immersive-vr session, reads head pose + both controllers'
//   thumbstick/button/pose state every frame, and sends it as throttled JSON
//   over a WebSocket to the Python bridge (bridge.py), which republishes it
//   onto a NormaCore queue.
// - Renders the most recently received camera JPEG (forwarded by
//   video_forward.py) as a flat head-locked quad, hand-rolled WebGL2 (no
//   three.js) since it's a single textured quad -- keeps this page fully
//   self-contained with nothing to vendor or fetch over the network.

const SEND_INTERVAL_MS = 22; // ~45Hz; XR frames run at 72/90Hz natively

const statusEl = document.getElementById('status');
const enterVRButton = document.getElementById('enter-vr');
const canvas = document.getElementById('gl-canvas');

function setStatus(msg) {
  statusEl.textContent = msg;
}

// ---------------------------------------------------------------------
// WebGL2: a single head-locked textured quad showing the latest camera frame
// ---------------------------------------------------------------------

const gl = canvas.getContext('webgl2', { xrCompatible: true });

const VERTEX_SRC = `#version 300 es
in vec2 aPos;
uniform mat4 uMVP;
out vec2 vUV;
void main() {
  gl_Position = uMVP * vec4(aPos, 0.0, 1.0);
  vUV = aPos * vec2(0.5, -0.5) + 0.5;
}`;

const FRAGMENT_SRC = `#version 300 es
precision mediump float;
in vec2 vUV;
uniform sampler2D uTex;
out vec4 fragColor;
void main() {
  fragColor = texture(uTex, vUV);
}`;

function compileShader(type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    throw new Error('Shader compile error: ' + gl.getShaderInfoLog(shader));
  }
  return shader;
}

const program = gl.createProgram();
gl.attachShader(program, compileShader(gl.VERTEX_SHADER, VERTEX_SRC));
gl.attachShader(program, compileShader(gl.FRAGMENT_SHADER, FRAGMENT_SRC));
gl.linkProgram(program);
if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
  throw new Error('Program link error: ' + gl.getProgramInfoLog(program));
}

const aPosLoc = gl.getAttribLocation(program, 'aPos');
const uMVPLoc = gl.getUniformLocation(program, 'uMVP');
const uTexLoc = gl.getUniformLocation(program, 'uTex');

const quadBuffer = gl.createBuffer();
gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
  -1, -1,  1, -1,  -1, 1,
  -1, 1,   1, -1,   1, 1,
]), gl.STATIC_DRAW);

const vao = gl.createVertexArray();
gl.bindVertexArray(vao);
gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
gl.enableVertexAttribArray(aPosLoc);
gl.vertexAttribPointer(aPosLoc, 2, gl.FLOAT, false, 0, 0);
gl.bindVertexArray(null);

const texture = gl.createTexture();
gl.bindTexture(gl.TEXTURE_2D, texture);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE,
  new Uint8Array([60, 60, 70, 255]));

// Head-locked quad model matrix: 1.0m x 0.6m plane, 1.5m in front of each eye.
// Column-major 4x4: diagonal scale + translation, no rotation needed.
const MODEL_MATRIX = new Float32Array([
  0.5, 0, 0, 0,
  0, 0.3, 0, 0,
  0, 0, 1, 0,
  0, -0.1, -1.5, 1,
]);

function mat4Multiply(a, b) {
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += a[k * 4 + row] * b[col * 4 + k];
      out[col * 4 + row] = sum;
    }
  }
  return out;
}

function renderView(view, viewport) {
  gl.viewport(viewport.x, viewport.y, viewport.width, viewport.height);
  const mvp = mat4Multiply(view.projectionMatrix, MODEL_MATRIX);

  gl.useProgram(program);
  gl.bindVertexArray(vao);
  gl.uniformMatrix4fv(uMVPLoc, false, mvp);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.uniform1i(uTexLoc, 0);
  gl.drawArrays(gl.TRIANGLES, 0, 6);
  gl.bindVertexArray(null);
}

// ---------------------------------------------------------------------
// WebSocket: outbound Quest2 state JSON, inbound camera JPEG frames
// ---------------------------------------------------------------------

let ws = null;

function connectWebSocket() {
  ws = new WebSocket(`wss://${location.host}/`);
  ws.binaryType = 'arraybuffer';

  ws.onopen = () => setStatus('Connected. Tap "Enter VR".');
  ws.onclose = () => {
    setStatus('Disconnected, retrying...');
    setTimeout(connectWebSocket, 2000);
  };
  ws.onerror = () => ws.close();

  ws.onmessage = (event) => {
    if (!(event.data instanceof ArrayBuffer)) return; // JSON control frames are outbound-only for now
    const jpegBytes = new Uint8Array(event.data, 8); // skip the 8-byte frame-index header
    const blob = new Blob([jpegBytes], { type: 'image/jpeg' });
    createImageBitmap(blob).then((bitmap) => {
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
      bitmap.close();
    }).catch(() => { /* malformed/partial frame, drop it */ });
  };
}

// ---------------------------------------------------------------------
// WebXR session + per-frame pose/input capture
// ---------------------------------------------------------------------

function poseToJSON(pose) {
  if (!pose) return { valid: false };
  const p = pose.transform.position;
  const o = pose.transform.orientation;
  return { valid: true, position: [p.x, p.y, p.z], orientation: [o.x, o.y, o.z, o.w] };
}

function buttonToJSON(button) {
  if (!button) return { pressed: false, touched: false, value: 0 };
  return { pressed: !!button.pressed, touched: !!button.touched, value: button.value || 0 };
}

function controllerToJSON(source, frame, refSpace) {
  const gamepad = source.gamepad;
  const axes = (gamepad && gamepad.axes) || [];
  const buttons = (gamepad && gamepad.buttons) || [];
  return {
    hand: source.handedness,
    connected: true,
    gripPose: source.gripSpace ? poseToJSON(frame.getPose(source.gripSpace, refSpace)) : { valid: false },
    targetRayPose: poseToJSON(frame.getPose(source.targetRaySpace, refSpace)),
    trigger: buttonToJSON(buttons[0]),
    grip: buttonToJSON(buttons[1]),
    thumbstick: { x: axes[2] || 0, y: axes[3] || 0, pressed: !!(buttons[3] && buttons[3].pressed) },
    buttonAX: buttonToJSON(buttons[4]),
    buttonBY: buttonToJSON(buttons[5]),
    menu: buttonToJSON(buttons[6]), // usually unavailable to web content; defaults to unpressed
  };
}

let lastSendMs = 0;
let xrSession = null;
let xrRefSpace = null;

function onXRFrame(time, frame) {
  xrSession.requestAnimationFrame(onXRFrame);

  const pose = frame.getViewerPose(xrRefSpace);
  if (!pose) return;

  const layer = xrSession.renderState.baseLayer;
  gl.bindFramebuffer(gl.FRAMEBUFFER, layer.framebuffer);
  gl.clearColor(0.04, 0.04, 0.06, 1.0);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

  for (const view of pose.views) {
    renderView(view, layer.getViewport(view));
  }

  if (time - lastSendMs >= SEND_INTERVAL_MS && ws && ws.readyState === WebSocket.OPEN) {
    lastSendMs = time;
    const payload = {
      sessionActive: true,
      xrFrameTimeMs: frame.predictedDisplayTime || time,
      head: poseToJSON(pose),
      controllers: Array.from(xrSession.inputSources)
        .filter((s) => s.targetRaySpace)
        .map((s) => controllerToJSON(s, frame, xrRefSpace)),
    };
    ws.send(JSON.stringify(payload));
  }
}

async function onEnterVR() {
  try {
    xrSession = await navigator.xr.requestSession('immersive-vr', {
      optionalFeatures: ['local-floor'],
    });
    try {
      xrRefSpace = await xrSession.requestReferenceSpace('local-floor');
    } catch {
      xrRefSpace = await xrSession.requestReferenceSpace('local');
    }

    await gl.makeXRCompatible();
    xrSession.updateRenderState({ baseLayer: new XRWebGLLayer(xrSession, gl) });

    xrSession.addEventListener('end', () => {
      xrSession = null;
      setStatus('Session ended. Tap "Enter VR" to restart.');
      enterVRButton.disabled = false;
    });

    enterVRButton.disabled = true;
    setStatus('In VR session.');
    xrSession.requestAnimationFrame(onXRFrame);
  } catch (err) {
    setStatus('Failed to start VR session: ' + err.message);
  }
}

async function init() {
  if (!navigator.xr) {
    setStatus('WebXR is not available. Make sure you are using the Quest Browser over HTTPS.');
    return;
  }
  const supported = await navigator.xr.isSessionSupported('immersive-vr');
  if (!supported) {
    setStatus('immersive-vr is not supported on this device/browser.');
    return;
  }
  enterVRButton.disabled = false;
  enterVRButton.addEventListener('click', onEnterVR);
  setStatus('WebXR ready. Connecting...');
  connectWebSocket();
}

init();
