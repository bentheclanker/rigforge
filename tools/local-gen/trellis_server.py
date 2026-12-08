#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 bentheclanker
"""
RigForge local generation adapter for Microsoft TRELLIS (https://github.com/microsoft/TRELLIS).

Speaks the Hunyuan3D-2 api_server protocol that RigForge's "Local GPU" provider uses, plus extras:

  GET  /health              -> {"ok": true, "server": "...", "capabilities": [...]}
  POST /send                {image: <base64>, images: [{image, view}], text, negative_text,
                             texture, face_count, seed, num_inference_steps, type: "glb"} -> {"uid": "..."}
  GET  /status/<uid>        -> {"status": "processing"} | {"status": "completed", "model_base64": "..."}
                               | {"status": "error", "message": "..."}

Run inside a working TRELLIS checkout/environment (see README -> "Local generation"):

    python trellis_server.py --host 127.0.0.1 --port 8081            # image + multi-view
    python trellis_server.py --text                                   # also load TRELLIS-text for text-to-3D
    python trellis_server.py --mock                                   # no GPU: returns a test cube (for checking RigForge)

Uses only the Python standard library on top of TRELLIS. Jobs run one at a time on the GPU.
Binds to 127.0.0.1 by default; there is no authentication, so don't expose it to a network you don't trust.
"""
import argparse
import base64
import io
import json
import os
import queue
import struct
import threading
import time
import traceback
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

os.environ.setdefault("SPCONV_ALGO", "native")

JOBS = {}  # uid -> {"status": ..., "model_base64": ..., "message": ..., "at": time}
WORK = queue.Queue()
LOCK = threading.Lock()
MAX_BODY = 64 * 1024 * 1024
KEEP_SECONDS = 3600


class Backend:
    def __init__(self, args):
        self.args = args
        self.image_pipe = None
        self.text_pipe = None
        self.caps = ["image", "multiview"]
        if args.mock:
            self.caps = ["image", "multiview", "text", "mock"]
            return
        from trellis.pipelines import TrellisImageTo3DPipeline  # noqa: imported here so --mock needs no TRELLIS

        self.image_pipe = TrellisImageTo3DPipeline.from_pretrained(args.image_model)
        self.image_pipe.cuda()
        if args.text:
            from trellis.pipelines import TrellisTextTo3DPipeline

            self.text_pipe = TrellisTextTo3DPipeline.from_pretrained(args.text_model)
            self.text_pipe.cuda()
            self.caps.append("text")

    def generate(self, req):
        if self.args.mock:
            time.sleep(0.5)
            return mock_glb()
        from PIL import Image

        seed = int(req.get("seed", 1)) & 0x7FFFFFFF
        steps = int(req.get("num_inference_steps") or 0)
        params = {}
        if steps > 0:
            params = {"sparse_structure_sampler_params": {"steps": steps}, "slat_sampler_params": {"steps": steps}}

        def load(b64):
            return Image.open(io.BytesIO(base64.b64decode(b64))).convert("RGBA")

        if req.get("text"):
            if not self.text_pipe:
                raise ValueError("Text-to-3D needs the server started with --text (TRELLIS-text model).")
            # TRELLIS-text has no negative prompt; negative_text is accepted and ignored.
            outputs = self.text_pipe.run(str(req["text"]), seed=seed, **params)
        else:
            imgs = [load(i["image"]) for i in req.get("images") or [] if i.get("image")]
            if not imgs and req.get("image"):
                imgs = [load(req["image"])]
            if not imgs:
                raise ValueError("Send an image, images[] or text.")
            if len(imgs) == 1:
                outputs = self.image_pipe.run(imgs[0], seed=seed, **params)
            else:
                outputs = self.image_pipe.run_multi_image(imgs, seed=seed, **params)
        return to_glb_bytes(outputs, bool(req.get("texture", True)), int(req.get("face_count") or 0))


def to_glb_bytes(outputs, texture, face_count):
    from trellis.utils import postprocessing_utils

    mesh = outputs["mesh"][0]
    faces = int(mesh.faces.shape[0])
    simplify = 0.95
    if face_count > 0 and faces > 0:
        simplify = min(0.98, max(0.0, 1.0 - face_count / faces))
    if texture:
        glb = postprocessing_utils.to_glb(outputs["gaussian"][0], mesh, simplify=simplify, texture_size=1024)
    else:
        import numpy as np
        import trimesh

        v = mesh.vertices.detach().cpu().numpy() @ np.array([[1, 0, 0], [0, 0, -1], [0, 1, 0]])
        glb = trimesh.Trimesh(v, mesh.faces.detach().cpu().numpy(), process=True)
        if face_count > 0 and len(glb.faces) > face_count:
            try:
                glb = glb.simplify_quadric_decimation(face_count=face_count)
            except Exception:  # optional dependency (fast_simplification) missing: keep full mesh
                pass
    buf = io.BytesIO()
    glb.export(buf, file_type="glb")
    return buf.getvalue()


def mock_glb():
    """A unit cube GLB (no TRELLIS needed) so the connection and import path can be tested."""
    p = [(x, y, z) for x in (-0.5, 0.5) for y in (0.0, 1.0) for z in (-0.5, 0.5)]
    f = [(0, 1, 3), (0, 3, 2), (4, 6, 7), (4, 7, 5), (0, 4, 5), (0, 5, 1), (2, 3, 7), (2, 7, 6), (0, 2, 6), (0, 6, 4), (1, 5, 7), (1, 7, 3)]
    pos = b"".join(struct.pack("<3f", *v) for v in p)
    idx = b"".join(struct.pack("<3H", *t) for t in f)
    binc = pos + idx
    gltf = {
        "asset": {"version": "2.0", "generator": "rigforge trellis_server --mock"},
        "scene": 0, "scenes": [{"nodes": [0]}], "nodes": [{"mesh": 0, "name": "MockCube"}],
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0}, "indices": 1}]}],
        "accessors": [
            {"bufferView": 0, "componentType": 5126, "count": 8, "type": "VEC3", "min": [-0.5, 0, -0.5], "max": [0.5, 1, 0.5]},
            {"bufferView": 1, "componentType": 5123, "count": 36, "type": "SCALAR"},
        ],
        "bufferViews": [{"buffer": 0, "byteOffset": 0, "byteLength": len(pos)}, {"buffer": 0, "byteOffset": len(pos), "byteLength": len(idx)}],
        "buffers": [{"byteLength": len(binc)}],
    }
    js = json.dumps(gltf).encode()
    js += b" " * (-len(js) % 4)
    binc += b"\0" * (-len(binc) % 4)
    total = 12 + 8 + len(js) + 8 + len(binc)
    return struct.pack("<III", 0x46546C67, 2, total) + struct.pack("<II", len(js), 0x4E4F534A) + js + struct.pack("<II", len(binc), 0x004E4942) + binc


def worker(backend):
    while True:
        uid, req = WORK.get()
        try:
            data = backend.generate(req)
            with LOCK:
                JOBS[uid] = {"status": "completed", "model_base64": base64.b64encode(data).decode(), "at": time.time()}
        except Exception as e:  # report instead of hanging the client
            traceback.print_exc()
            with LOCK:
                JOBS[uid] = {"status": "error", "message": f"{type(e).__name__}: {e}", "at": time.time()}
        finally:
            WORK.task_done()


def make_handler(backend):
    class Handler(BaseHTTPRequestHandler):
        server_version = "RigForgeTrellis/1.0"

        def _json(self, code, obj):
            body = json.dumps(obj).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path == "/health":
                return self._json(200, {"ok": True, "server": "RigForge TRELLIS adapter", "capabilities": backend.caps, "queued": WORK.qsize()})
            if self.path.startswith("/status/"):
                uid = self.path[len("/status/"):]
                with LOCK:
                    now = time.time()
                    for k in [k for k, j in JOBS.items() if j.get("status") != "processing" and now - j.get("at", now) > KEEP_SECONDS]:
                        del JOBS[k]
                    job = JOBS.get(uid)
                if not job:
                    return self._json(200, {"status": "processing"}) if uid == "rigforge-connection-test" else self._json(404, {"status": "error", "message": "unknown job"})
                return self._json(200, {k: v for k, v in job.items() if k != "at"})
            self._json(404, {"message": "not found"})

        def do_POST(self):
            if self.path != "/send":
                return self._json(404, {"message": "not found"})
            n = int(self.headers.get("Content-Length") or 0)
            if n <= 0 or n > MAX_BODY:
                return self._json(413 if n > MAX_BODY else 400, {"message": "body missing or too large"})
            try:
                req = json.loads(self.rfile.read(n))
            except Exception:
                return self._json(400, {"message": "invalid JSON"})
            if req.get("text") and "text" not in backend.caps:
                return self._json(400, {"message": "This server has no text-to-3D. Restart it with --text."})
            uid = uuid.uuid4().hex
            with LOCK:
                JOBS[uid] = {"status": "processing", "at": time.time()}
            WORK.put((uid, req))
            self._json(200, {"uid": uid})

        def log_message(self, fmt, *args):
            if "/status/" not in (args[0] if args else ""):
                super().log_message(fmt, *args)

    return Handler


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8081)
    ap.add_argument("--image-model", default="microsoft/TRELLIS-image-large")
    ap.add_argument("--text", action="store_true", help="also load a TRELLIS-text model for text-to-3D")
    ap.add_argument("--text-model", default="microsoft/TRELLIS-text-xlarge")
    ap.add_argument("--mock", action="store_true", help="no GPU/TRELLIS: return a test cube")
    args = ap.parse_args()
    backend = Backend(args)
    threading.Thread(target=worker, args=(backend,), daemon=True).start()
    srv = ThreadingHTTPServer((args.host, args.port), make_handler(backend))
    print(f"RigForge TRELLIS adapter on http://{args.host}:{args.port} ({', '.join(backend.caps)})", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
