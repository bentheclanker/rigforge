#!/usr/bin/env python3
"""RigForge local AI rigger bridge (MIT).

A small HTTP server that RigForge starts and stops. It runs an auto-rigging model on your own GPU
(UniRig by default, SkinTokens on GPUs with >= 14 GB) and returns joints + optional skin weights as JSON.

  GET  /health                -> {ok, server, version, mock, device, precision, models}
  POST /rig                   -> {job}      body: {positions:[x,y,z,...], faces:[a,b,c,...], model, weights:"ai"|"heat", seed, category}
  GET  /jobs/<id>             -> {id, status, progress, stage, message, result?}
  POST /jobs/<id>/cancel
  POST /shutdown

--mock runs a deterministic geometric stand-in (standard library only) so RigForge's tests and UI can be
exercised without a GPU, PyTorch or model weights. Real mode needs the environment RigForge's installer builds.
"""
import argparse, json, math, os, shutil, subprocess, sys, tempfile, threading, time, traceback, uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

VERSION = "1"
HERE = os.path.dirname(os.path.abspath(__file__))
JOBS = {}
LOCK = threading.Lock()
ARGS = None


# ----------------------------------------------------------------------------------------------
# geometry helpers (pure python)
def _sub(a, b): return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
def _add(a, b): return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
def _mul(a, s): return [a[0] * s, a[1] * s, a[2] * s]
def _dot(a, b): return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
def _len(a): return math.sqrt(_dot(a, a))
def _lerp(a, b, t): return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]


def _seg_dist(p, a, b):
    ab = _sub(b, a)
    L = _dot(ab, ab)
    t = 0.0 if L <= 1e-12 else max(0.0, min(1.0, _dot(_sub(p, a), ab) / L))
    return _len(_sub(p, _lerp(a, b, t)))


def _principal_axis(pts, c):
    cov = [[0.0] * 3 for _ in range(3)]
    for p in pts:
        d = _sub(p, c)
        for i in range(3):
            for j in range(3):
                cov[i][j] += d[i] * d[j]
    v = [0.3, 1.0, 0.2]
    for _ in range(50):
        w = [sum(cov[i][j] * v[j] for j in range(3)) for i in range(3)]
        n = _len(w) or 1.0
        v = [x / n for x in w]
    return v


def mock_rig(positions, faces, weights_mode, category, frame, cancel):
    """Deterministic stand-in: spine through slab centroids along the principal axis + limb chains to extremities."""
    pts = [positions[i:i + 3] for i in range(0, len(positions), 3)]
    n = len(pts)
    if n < 4:
        raise ValueError("mesh has too few vertices")
    step = max(1, n // 4000)
    sample = pts[::step]
    c = _mul([sum(p[k] for p in sample) for k in range(3)], 1.0 / len(sample))
    lo = [min(p[k] for p in sample) for k in range(3)]
    hi = [max(p[k] for p in sample) for k in range(3)]
    height = hi[1] - lo[1]
    axis = _principal_axis(sample, c)
    # Humanoids and props are usually upright: prefer +Y when it's nearly as long as the principal axis.
    ext = [hi[k] - lo[k] for k in range(3)]
    if category in ("humanoid", "prop") or ext[1] >= 0.8 * max(ext):
        axis = [0.0, 1.0, 0.0]
    if axis[1] < 0 or (abs(axis[1]) < 1e-6 and axis[0] < 0):
        axis = _mul(axis, -1)
    proj = [_dot(_sub(p, c), axis) for p in sample]
    pmin, pmax = min(proj), max(proj)
    span = (pmax - pmin) or 1.0

    def slab_centroid(f, width=0.06):
        t = pmin + f * span
        sel = [p for p, q in zip(sample, proj) if abs(q - t) <= width * span]
        if not sel:
            return _add(c, _mul(axis, t))
        return _mul([sum(p[k] for p in sel) for k in range(3)], 1.0 / len(sel))

    stations = [0.48, 0.6, 0.72, 0.84, 0.95] if axis[1] > 0.9 else [0.15, 0.35, 0.55, 0.75, 0.92]
    spine = [slab_centroid(f) for f in stations]
    joints = []  # (name, parent, head, tail)
    for i, p in enumerate(spine):
        nxt = spine[i + 1] if i + 1 < len(spine) else _add(p, _mul(axis, 0.05 * span))
        joints.append(["spine%d" % i if i else "root", i - 1 if i else None, p, nxt])
    # extremities: far from the spine polyline, greedily separated
    def spine_dist(p):
        return min(_seg_dist(p, spine[i], spine[i + 1]) for i in range(len(spine) - 1))
    cand = sorted(((spine_dist(p), p) for p in sample), key=lambda x: -x[0])
    picked = []
    for d, p in cand:
        if cancel():
            raise RuntimeError("canceled")
        if d < 0.2 * span or len(picked) >= 6:
            break
        if all(_len(_sub(p, q)) > 0.12 * span for q in picked):
            picked.append(p)
    picked.sort(key=lambda p: (round(-_dot(_sub(p, c), axis), 3), p[0]))
    for li, tip in enumerate(picked):
        attach = min(range(len(spine)), key=lambda i: _len(_sub(spine[i], tip)))
        start = spine[attach]
        end = _lerp(start, tip, 0.94)
        parent = attach
        for j in range(3):
            a = _lerp(start, end, j / 3.0 + (0.12 if j == 0 else 0))
            b = _lerp(start, end, (j + 1) / 3.0)
            joints.append(["limb%d_%d" % (li, j), parent, a, b])
            parent = len(joints) - 1
    out = {
        "joints": [{"name": nm, "parent": par, "head": h, "tail": t} for nm, par, h, t in joints],
        "vertices": list(positions),
    }
    if weights_mode == "ai":
        idx_all, w_all = [], []
        for p in pts:
            ds = sorted(((max(_seg_dist(p, j[2], j[3]), 1e-4), k) for k, j in enumerate(joints)))[:4]
            ws = [1.0 / (d * d) for d, _ in ds]
            s = sum(ws)
            idx_all.append([k for _, k in ds])
            w_all.append([round(w / s, 5) for w in ws])
        out["skin"] = {"index": idx_all, "weight": w_all}
    if frame == "zup":
        # Imitate a model that normalises the mesh and works Z-up (like Blender-based pipelines).
        s = 2.0 / (max(ext) or 1.0)
        cc = [(lo[k] + hi[k]) / 2 for k in range(3)]
        def tf(p):
            q = _mul(_sub(p, cc), s)
            return [round(q[0], 6), round(-q[2], 6), round(q[1], 6)]
        out["vertices"] = [x for i in range(0, len(positions), 3) for x in tf(positions[i:i + 3])]
        for j in out["joints"]:
            j["head"], j["tail"] = tf(j["head"]), tf(j["tail"])
    return out


# ----------------------------------------------------------------------------------------------
# real mode: UniRig through its own inference entry points
PRECISION = {"bf16": "bf16-mixed", "fp16": "16-mixed", "fp32": "32"}


def _write_obj(path, positions, faces):
    with open(path, "w") as f:
        for i in range(0, len(positions), 3):
            f.write("v %.6f %.6f %.6f\n" % tuple(positions[i:i + 3]))
        for i in range(0, len(faces), 3):
            f.write("f %d %d %d\n" % (faces[i] + 1, faces[i + 1] + 1, faces[i + 2] + 1))


def _patched_task(code, name, precision, accelerator, out_name):
    import yaml  # PyYAML comes with omegaconf
    src = os.path.join(code, "configs", "task", name)
    with open(src) as f:
        cfg = yaml.safe_load(f)
    cfg.setdefault("trainer", {})["precision"] = PRECISION[precision] if accelerator == "gpu" else "32"
    cfg["trainer"]["accelerator"] = accelerator
    dst = os.path.join(code, "configs", "task", out_name)
    with open(dst, "w") as f:
        yaml.safe_dump(cfg, f)
    return os.path.relpath(dst, code)


def _find(root, fname):
    for d, _, files in os.walk(root):
        if fname in files:
            return os.path.join(d, fname)
    return None


class Runner:
    def __init__(self, job):
        self.job, self.proc = job, None

    def run(self, cmd, cwd, env, stage, p0, p1):
        self.job.update(stage=stage, progress=p0)
        log = []
        self.proc = subprocess.Popen(cmd, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace")
        for line in self.proc.stdout:
            log.append(line.rstrip())
            log[:] = log[-80:]
            if self.job.cancel:
                self.proc.kill()
            elif "%|" in line:  # tqdm
                try:
                    pct = float(line.split("%|")[0].split()[-1])
                    self.job.update(progress=p0 + (p1 - p0) * pct / 100.0)
                except ValueError:
                    pass
        code = self.proc.wait()
        if self.job.cancel:
            raise RuntimeError("canceled")
        if code != 0:
            text = "\n".join(log[-25:])
            raise subprocess.CalledProcessError(code, cmd, output=text)
        self.job.update(progress=p1)
        return "\n".join(log)


def unirig_rig(job, req):
    import numpy as np
    a = ARGS
    code = os.path.join(a.models_dir, "unirig")
    if not os.path.isdir(code):
        raise RuntimeError("UniRig isn't installed (Repair in RigForge → Local AI rig).")
    env = dict(os.environ)
    shim = os.path.join(HERE, "shims")
    try:
        import flash_attn  # noqa: F401
    except Exception:
        env["PYTHONPATH"] = shim + os.pathsep + env.get("PYTHONPATH", "")
    env.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")
    work = tempfile.mkdtemp(prefix="rf-rig-", dir=a.work_dir)
    warnings = []
    runner = Runner(job)
    job.runner = runner
    try:
        inp = os.path.join(work, "in", "mesh.obj")
        os.makedirs(os.path.dirname(inp))
        _write_obj(inp, req["positions"], req["faces"])
        npz = os.path.join(work, "npz")
        py = sys.executable
        faces = int(a.proxy_faces)
        runner.run([py, "-m", "src.data.extract", "--config=configs/data/quick_inference.yaml", "--require_suffix=obj",
                    "--force_override=true", "--num_runs=1", "--id=0", "--time=%d" % int(time.time()),
                    "--faces_target_count=%d" % faces, "--input=%s" % inp, "--output_dir=%s" % npz],
                   code, env, "Preparing mesh", 0.02, 0.12)
        accel = "gpu" if a.device == "cuda" else "cpu"
        seed = str(int(req.get("seed") or 12345))

        def skeleton(accelerator):
            task = _patched_task(code, "quick_inference_skeleton_articulationxl_ar_256.yaml", a.precision, accelerator, "rigforge_skeleton.yaml")
            return runner.run([py, "run.py", "--task=%s" % task, "--seed=%s" % seed, "--input=%s" % inp,
                               "--output=%s" % os.path.join(work, "skeleton.fbx"), "--npz_dir=%s" % npz],
                              code, env, "Predicting skeleton", 0.12, 0.55)
        try:
            skeleton(accel)
        except subprocess.CalledProcessError as e:
            if accel == "gpu" and "out of memory" in (e.output or "").lower():
                warnings.append("GPU ran out of memory for the skeleton model; retried on the CPU.")
                skeleton("cpu")
            else:
                raise
        sk_path = _find(npz, "predict_skeleton.npz")
        if not sk_path:
            raise RuntimeError("UniRig produced no skeleton (predict_skeleton.npz missing).")
        sk = np.load(sk_path, allow_pickle=True)
        joints = np.asarray(sk["joints"], dtype=np.float64)
        tails = sk["tails"][()] if "tails" in sk.files and sk["tails"][()] is not None else None
        parents = list(sk["parents"][()])
        names = sk["names"][()] if "names" in sk.files else None
        verts = np.asarray(sk["vertices"], dtype=np.float64)
        out = {"joints": [], "vertices": verts.reshape(-1).round(6).tolist(), "warnings": warnings}
        for i in range(len(joints)):
            t = np.asarray(tails[i], dtype=np.float64) if tails is not None else joints[i] + np.array([0, 0.02, 0])
            out["joints"].append({"name": str(names[i]) if names is not None else "bone_%d" % i,
                                  "parent": None if parents[i] is None else int(parents[i]),
                                  "head": joints[i].round(6).tolist(), "tail": t.round(6).tolist()})
        if req.get("weights") == "ai":
            try:
                task = _patched_task(code, "quick_inference_unirig_skin.yaml", a.precision, accel, "rigforge_skin.yaml")
                runner.run([py, "run.py", "--task=%s" % task, "--seed=%s" % seed, "--input=%s" % inp,
                            "--output=%s" % os.path.join(work, "skin.fbx"), "--npz_dir=%s" % npz, "--data_name=predict_skeleton.npz"],
                           code, env, "Predicting skin weights", 0.55, 0.95)
                skp = _find(npz, "predict_skin.npz") or _find(code, "predict_skin.npz")
                if not skp:
                    raise RuntimeError("predict_skin.npz missing")
                s = np.load(skp, allow_pickle=True)
                W = np.asarray(s["skin"], dtype=np.float32)
                V = np.asarray(s["vertices"], dtype=np.float64)
                k = min(4, W.shape[1])
                top = np.argsort(-W, axis=1)[:, :k]
                tw = np.take_along_axis(W, top, axis=1)
                tw = tw / np.maximum(tw.sum(axis=1, keepdims=True), 1e-8)
                out["skin"] = {"vertices": V.reshape(-1).round(6).tolist(), "index": top.tolist(), "weight": tw.round(5).tolist()}
            except Exception as e:  # keep the AI bones; RigForge computes heat weights instead
                if job.cancel:
                    raise
                msg = getattr(e, "output", None) or str(e)
                warnings.append("AI skin weights failed (%s); use RigForge heat weights." % msg.strip().splitlines()[-1][:200] if msg.strip() else "AI skin weights failed.")
        return out
    finally:
        if not a.keep_work:
            shutil.rmtree(work, ignore_errors=True)


def skintokens_rig(job, req):
    a = ARGS
    code = os.path.join(a.models_dir, "skintokens")
    if not os.path.isdir(code):
        raise RuntimeError("SkinTokens isn't installed.")
    import numpy as np  # noqa: F401
    work = tempfile.mkdtemp(prefix="rf-st-", dir=a.work_dir)
    runner = Runner(job)
    job.runner = runner
    try:
        inp = os.path.join(work, "mesh.obj")
        _write_obj(inp, req["positions"], req["faces"])
        outp = os.path.join(work, "rigged.glb")
        runner.run([sys.executable, "demo.py", "--input", inp, "--output", outp] + ([] if req.get("weights") == "ai" else ["--use_postprocess"]),
                   code, dict(os.environ), "Rigging (SkinTokens)", 0.05, 0.9)
        return _read_rigged_glb(outp, req.get("weights") == "ai")
    finally:
        if not a.keep_work:
            shutil.rmtree(work, ignore_errors=True)


def _read_rigged_glb(path, want_skin):
    """Reads joints (+ skin) from a rigged GLB with bpy (installed in the env)."""
    script = os.path.join(HERE, "read_rig_bpy.py")
    out = subprocess.run([sys.executable, script, path], capture_output=True, text=True, check=True).stdout
    data = json.loads(out.strip().splitlines()[-1])
    if not want_skin:
        data.pop("skin", None)
    return data


# ----------------------------------------------------------------------------------------------
class Job:
    def __init__(self, req):
        self.id = uuid.uuid4().hex[:12]
        self.req, self.status, self.progress, self.stage, self.message = req, "queued", 0.0, "Queued", ""
        self.result, self.cancel, self.runner, self.t0 = None, False, None, time.time()

    def update(self, **kw):
        with LOCK:
            for k, v in kw.items():
                setattr(self, k, v)

    def snapshot(self):
        with LOCK:
            d = {"id": self.id, "status": self.status, "progress": round(self.progress, 3), "stage": self.stage, "message": self.message}
            if self.status == "done":
                d["result"] = self.result
            return d


def run_job(job):
    job.update(status="running", stage="Starting", progress=0.01)
    req = job.req
    try:
        model = req.get("model") or "unirig"
        if ARGS.mock:
            for i, st in enumerate(["Preparing mesh", "Predicting skeleton", "Predicting skin weights" if req.get("weights") == "ai" else "Finishing"]):
                job.update(stage=st, progress=0.1 + 0.3 * i)
                t_end = time.time() + ARGS.mock_delay
                while time.time() < t_end:
                    if job.cancel:
                        raise RuntimeError("canceled")
                    time.sleep(0.01)
            if req.get("fail"):
                raise RuntimeError("mock failure requested")
            res = mock_rig(req["positions"], req["faces"], req.get("weights"), req.get("category") or "auto", ARGS.mock_frame, lambda: job.cancel)
        elif model == "skintokens":
            res = skintokens_rig(job, req)
        else:
            res = unirig_rig(job, req)
        res.update({"model": model + (" (mock)" if ARGS.mock else ""), "device": "mock" if ARGS.mock else ARGS.device, "seconds": round(time.time() - job.t0, 2)})
        job.update(status="done", progress=1.0, stage="Done", result=res)
    except Exception as e:
        if job.cancel or str(e) == "canceled":
            job.update(status="canceled", stage="Canceled", message="Canceled")
        else:
            msg = getattr(e, "output", None) or str(e)
            low = msg.lower()
            if "out of memory" in low:
                msg = "The GPU ran out of memory. Try a smaller proxy (Rig tab → proxy faces) or Repair to re-pick the setup.\n" + msg[-600:]
            elif "no kernel image" in low:
                msg = "This PyTorch build has no kernels for your GPU. Press Repair so RigForge re-checks and reinstalls the right build.\n" + msg[-600:]
            traceback.print_exc()
            job.update(status="error", stage="Failed", message=msg[-2000:])


class Handler(BaseHTTPRequestHandler):
    server_version = "rigforge-rig/" + VERSION

    def log_message(self, fmt, *args):
        if ARGS.verbose:
            sys.stderr.write("[rig] " + fmt % args + "\n")

    def _json(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            return self._json(200, {"ok": True, "server": "rigforge-rig", "version": VERSION, "mock": ARGS.mock, "device": ARGS.device,
                                    "precision": ARGS.precision, "models": ARGS.models.split(","), "pid": os.getpid()})
        if self.path.startswith("/jobs/"):
            job = JOBS.get(self.path.split("/")[2])
            return self._json(200, job.snapshot()) if job else self._json(404, {"error": "no such job"})
        self._json(404, {"error": "not found"})

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > 512 * 1024 * 1024:
            return self._json(413, {"error": "mesh too large; send a proxy"})
        raw = self.rfile.read(n) if n else b""
        if self.path == "/rig":
            try:
                req = json.loads(raw or b"{}")
                pos, fc = req.get("positions"), req.get("faces")
                if not isinstance(pos, list) or not isinstance(fc, list) or len(pos) < 12 or len(pos) % 3 or len(fc) % 3:
                    return self._json(400, {"error": "positions/faces missing or malformed"})
                if max(fc) >= len(pos) // 3 or min(fc) < 0:
                    return self._json(400, {"error": "face index out of range"})
                if (req.get("model") or "unirig") not in ARGS.models.split(","):
                    return self._json(400, {"error": "model %s is not installed" % req.get("model")})
            except (ValueError, TypeError) as e:
                return self._json(400, {"error": "bad JSON: %s" % e})
            job = Job(req)
            JOBS[job.id] = job
            threading.Thread(target=run_job, args=(job,), daemon=True).start()
            return self._json(200, {"job": job.id})
        if self.path.startswith("/jobs/") and self.path.endswith("/cancel"):
            job = JOBS.get(self.path.split("/")[2])
            if not job:
                return self._json(404, {"error": "no such job"})
            job.update(cancel=True)
            if job.runner and job.runner.proc and job.runner.proc.poll() is None:
                job.runner.proc.kill()
            return self._json(200, {"ok": True})
        if self.path == "/shutdown":
            self._json(200, {"ok": True})
            threading.Thread(target=self.server.shutdown, daemon=True).start()
            return
        self._json(404, {"error": "not found"})


def selftest():
    """Checks the environment the installer built: torch, the chosen device and precision, and model imports."""
    report = {"python": sys.version.split()[0], "ok": False}
    try:
        import torch
        report["torch"] = torch.__version__
        report["cuda_build"] = torch.version.cuda
        if ARGS.device == "cuda":
            if not torch.cuda.is_available():
                raise RuntimeError("torch.cuda.is_available() is False (driver too old, or wrong PyTorch build)")
            p = torch.cuda.get_device_properties(0)
            report["gpu"] = p.name
            report["capability"] = "%d.%d" % (p.major, p.minor)
            report["vram_mib"] = p.total_memory // 1048576
            report["arch_list"] = torch.cuda.get_arch_list()
            dt = {"bf16": torch.bfloat16, "fp16": torch.float16, "fp32": torch.float32}[ARGS.precision]
            x = torch.randn(256, 256, device="cuda", dtype=dt)
            report["matmul"] = float((x @ x).float().abs().mean().item())
        for mod in ("numpy", "trimesh", "lightning", "transformers", "bpy", "spconv.pytorch", "torch_scatter", "torch_cluster"):
            try:
                __import__(mod)
                report[mod] = "ok"
            except Exception as e:
                report[mod] = "missing: %s" % str(e).splitlines()[0][:120]
        report["ok"] = True
    except Exception as e:
        report["error"] = str(e)
    print(json.dumps(report))
    return 0 if report["ok"] else 1


def main(argv=None):
    global ARGS
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8092)
    ap.add_argument("--mock", action="store_true", help="geometric stand-in, no GPU/torch/weights needed")
    ap.add_argument("--mock-delay", type=float, default=0.15, help="seconds per mock stage")
    ap.add_argument("--mock-frame", choices=["same", "zup"], default="same", help="mock: return a normalised Z-up frame like real models")
    ap.add_argument("--device", default="cuda")
    ap.add_argument("--precision", choices=["bf16", "fp16", "fp32"], default="bf16")
    ap.add_argument("--strategy", default="sequential")
    ap.add_argument("--proxy-faces", type=int, default=50000)
    ap.add_argument("--skin-chunk", type=int, default=0)
    ap.add_argument("--models", default="unirig")
    ap.add_argument("--models-dir", default=os.path.join(HERE, "models"))
    ap.add_argument("--work-dir", default=None)
    ap.add_argument("--keep-work", action="store_true")
    ap.add_argument("--parent-pid", type=int, default=0, help="exit when this process (RigForge) is gone")
    ap.add_argument("--selftest", action="store_true")
    ap.add_argument("--verbose", action="store_true")
    ARGS = ap.parse_args(argv)
    if ARGS.selftest:
        return selftest()
    srv = ThreadingHTTPServer((ARGS.host, ARGS.port), Handler)
    if ARGS.parent_pid:
        def watch():
            while True:
                time.sleep(2)
                try:
                    os.kill(ARGS.parent_pid, 0)
                except OSError:
                    os._exit(0)
        threading.Thread(target=watch, daemon=True).start()
    print(json.dumps({"listening": srv.server_address[1], "mock": ARGS.mock}), flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
