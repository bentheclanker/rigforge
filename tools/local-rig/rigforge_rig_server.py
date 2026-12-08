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


class _UF:
    def __init__(self, n):
        self.p = list(range(n))

    def find(self, a):
        p = self.p
        while p[a] != a:
            p[a] = p[p[a]]
            a = p[a]
        return a

    def union(self, a, b):
        a, b = self.find(a), self.find(b)
        if a != b:
            self.p[b] = a
            return True
        return False


def _graph(pts, faces, diag, cancel):
    """Mesh edge graph; disconnected parts (separate shells) are bridged by their shortest gaps."""
    n = len(pts)
    adj = [dict() for _ in range(n)]

    def link(a, b):
        if a != b:
            w = _len(_sub(pts[a], pts[b]))
            adj[a][b] = w
            adj[b][a] = w
    for i in range(0, len(faces) - 2, 3):
        a, b, c = faces[i], faces[i + 1], faces[i + 2]
        link(a, b); link(b, c); link(c, a)
    uf = _UF(n)
    for a in range(n):
        for b in adj[a]:
            uf.union(a, b)
    cell = 0.04 * diag
    for _ in range(6):
        roots = {uf.find(i) for i in range(n)}
        if len(roots) <= 1:
            break
        if cancel():
            raise RuntimeError("canceled")
        grid = {}
        for i, p in enumerate(pts):
            grid.setdefault((int(p[0] // cell), int(p[1] // cell), int(p[2] // cell)), []).append(i)
        cand = []
        for i, p in enumerate(pts):
            ci = (int(p[0] // cell), int(p[1] // cell), int(p[2] // cell))
            ri, best = uf.find(i), None
            for dx in (-1, 0, 1):
                for dy in (-1, 0, 1):
                    for dz in (-1, 0, 1):
                        for j in grid.get((ci[0] + dx, ci[1] + dy, ci[2] + dz), ())[:96]:
                            if uf.find(j) != ri:
                                d = _len(_sub(p, pts[j]))
                                if best is None or d < best[0]:
                                    best = (d, j)
            if best:
                cand.append((best[0], i, best[1]))
        cand.sort()
        for d, a, b in cand:
            if uf.union(a, b):
                link(a, b)
        cell *= 2.5
    return adj


def _reeb_skeleton(pts, faces, cancel, bands=14):
    """Geodesic level-set (Reeb graph) skeleton: works for any shape (bipeds, quadrupeds, props)."""
    import heapq
    n = len(pts)
    lo = [min(p[k] for p in pts) for k in range(3)]
    hi = [max(p[k] for p in pts) for k in range(3)]
    diag = _len(_sub(hi, lo)) or 1.0
    adj = _graph(pts, faces, diag, cancel)
    c = _mul([sum(p[k] for p in pts) for k in range(3)], 1.0 / n)
    root = min(range(n), key=lambda i: _len(_sub(pts[i], c)))
    dist = [math.inf] * n
    pred = [-1] * n
    dist[root] = 0.0
    heap = [(0.0, root)]
    while heap:
        d, a = heapq.heappop(heap)
        if d > dist[a]:
            continue
        for b, w in adj[a].items():
            nd = d + w
            if nd < dist[b]:
                dist[b], pred[b] = nd, a
                heapq.heappush(heap, (nd, b))
    if cancel():
        raise RuntimeError("canceled")
    reach = [i for i in range(n) if dist[i] < math.inf]
    maxd = max(dist[i] for i in reach) or 1.0
    h = maxd / bands
    band = [min(bands - 1, int(dist[i] / h)) if dist[i] < math.inf else -1 for i in range(n)]
    uf = _UF(n)
    for a in reach:
        for b in adj[a]:
            if band[a] == band[b]:
                uf.union(a, b)
    comp_of, comps = {}, []
    for i in reach:
        r = uf.find(i)
        if r not in comp_of:
            comp_of[r] = len(comps)
            comps.append({"verts": [], "band": band[i], "parent": None, "kids": []})
        comps[comp_of[r]]["verts"].append(i)
    cid = lambda i: comp_of[uf.find(i)]
    for k, cp in enumerate(comps):
        votes = {}
        for i in cp["verts"]:
            q = pred[i]
            if q >= 0 and cid(q) != k:
                votes[cid(q)] = votes.get(cid(q), 0) + 1
        if votes:
            cp["parent"] = max(votes, key=votes.get)
    for k, cp in enumerate(comps):
        if cp["parent"] is not None:
            comps[cp["parent"]]["kids"].append(k)
        cp["centroid"] = _mul([sum(pts[i][a] for i in cp["verts"]) for a in range(3)], 1.0 / len(cp["verts"]))
    # prune short side branches (noise): leaf subtrees spanning < 2 bands when the parent has other children
    def depth(k):
        return 1 + max((depth(j) for j in comps[k]["kids"]), default=0)
    changed = True
    while changed:
        changed = False
        for k, cp in enumerate(comps):
            if len(cp["kids"]) > 1:
                keep = [j for j in cp["kids"] if depth(j) >= 3 or len(comps[j]["verts"]) > 0.03 * n]
                if keep and len(keep) < len(cp["kids"]):
                    cp["kids"] = keep
                    changed = True
    rootc = cid(root)
    joints, index = [], {}

    def size(k):
        return len(comps[k]["verts"]) + sum(size(j) for j in comps[k]["kids"])
    stack = [(rootc, None)]
    while stack:
        k, par = stack.pop()
        cp = comps[k]
        head = cp["centroid"]
        if cp["kids"]:
            main = max(cp["kids"], key=lambda j: depth(j))
            tail = comps[main]["centroid"]
        else:
            ref = joints[par][2] if par is not None else head
            far = max(cp["verts"], key=lambda i: _len(_sub(pts[i], ref)))
            tail = pts[far]
            if _len(_sub(tail, head)) < 1e-6:
                tail = _add(head, [0, 0.02 * diag, 0])
        index[k] = len(joints)
        joints.append(["bone_%d" % len(joints), par, head, list(tail)])
        for j in cp["kids"]:
            stack.append((j, index[k]))
    return joints


def mock_rig(positions, faces, weights_mode, category, frame, cancel):
    """Deterministic stand-in for the AI: a geodesic Reeb-graph skeleton + inverse-distance weights. No GPU needed."""
    pts = [positions[i:i + 3] for i in range(0, len(positions), 3)]
    n = len(pts)
    if n < 4:
        raise ValueError("mesh has too few vertices")
    lo = [min(p[k] for p in pts) for k in range(3)]
    hi = [max(p[k] for p in pts) for k in range(3)]
    ext = [hi[k] - lo[k] for k in range(3)]
    joints = _reeb_skeleton(pts, faces, cancel)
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
