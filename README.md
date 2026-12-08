# RigForge

A Blender-style desktop editor for **cleaning up, rigging and animating 3D characters**, whether you modelled them by hand or generated them with AI.
Windows x64 (Electron + three.js). Version **0.3.1**: unsigned testing build.

![Rigged mannequin mid-walk](screenshots/01-rigged-walk-pose-mode.png)

## What it does

| Area | v0.3.1 |
|---|---|
| **UI** | Blender-like layout: menu bar, mode switcher, tool shelf, 3D viewport with navigation gizmo, outliner, properties tabs, timeline and status bar. Blender hotkeys (see below). |
| **Import** | GLB, glTF, FBX, OBJ, STL. Skeletons, skin weights and animation clips come in from GLB/glTF/FBX. Meshes over a triangle threshold (default 200,000) prompt to decimate. |
| **Export** | GLB with mesh, materials and textures, skin and every animation clip. |
| **Project files** | Native `.rigforge` (JSON, textures embedded): meshes with n-gons, UVs and vertex groups, materials, armatures, bindings and clips. |
| **Modelling (Edit mode)** | Vertex, edge and face select; click, Shift-click and box select; G/R/S with X/Y/Z axis lock; move/rotate/scale gizmo; extrude, subdivide, delete, merge by distance, recalculate or flip normals, shade smooth or flat; primitives. |
| **AI mesh cleanup** | One-click cleanup (merge duplicates, remove floating bits, fix normals, centre and ground). Also individual steps, scale to height, decimate (meshoptimizer), and a health report (pieces, open and non-manifold edges). |
| **Rigging** | **Skeleton editing (new in 0.3.0)**: move, rotate and scale the whole skeleton; gizmos on bones in Edit and Pose mode with Global/Local orientation; edit joints after binding without breaking the skin, plus *Re-weight affected bones*; X-axis mirror; snap joints into the mesh and *Centre joints in mesh*. See [Editing skeletons](#editing-skeletons-by-hand). Humanoid template with **Mixamo bone names** (`mixamorig:Hips` … 25 bones). Place 8 markers (auto-guessed, with mirroring), then fit. **Local automatic weights**: a heat-diffusion solver in a Web Worker. Armature edit mode: move joints, add, extrude, delete, rename and re-parent bones, plus a deform flag. |
| **Weight painting** | Add, subtract, draw and smooth brushes with radius and strength (F / Shift+F). Auto-normalize. Ctrl+click a bone to pick its group. Blue-to-red heat display. |
| **Animation** | Pose mode, keyframes (I / Alt+I) and a timeline with scrubbing, playback, keyframe jumps, **drag-to-move keyframes** and **copy/paste keys**. Offline **walk, run and idle presets**, generated procedurally and retargeted to your rig's proportions (no Mixamo assets bundled). Multiple clips per rig. |
| **Generate from prompt / reference sheet (new in 0.3.0)** | Drop a multi-view reference sheet (auto-split into labelled views you can adjust), several view images, or a JSON/text prompt file onto the viewport. Generate with **Meshy, Tripo, Rodin or a free local GPU server (TRELLIS / Hunyuan3D-2)**, see the cost first, then auto clean-up, rig and build virtual geometry. Everything is saved to a searchable library. See [Generate](#generate-from-prompt--reference-sheet). |
| **My Meshy models (new in 0.3.1)** | AI tab → *📂 My Meshy models…*: browse the models you already generated through the Meshy API (thumbnails, prompt, type, date, status), filter, search, load more, and import (GLB → FBX → OBJ) with the same clean-up / rig / .rfvg post-steps. Models made on the meshy.ai website aren't exposed by Meshy's API; download those and use Ctrl+I. See [My Meshy models](#my-meshy-models-import-models-you-already-generated). |
| **AI providers** | **Meshy**: text-to-3D, image-to-3D, multi-image-to-3D (meshy-7.5, 7.1, 6, 6-lite), auto-rig, and animation library. **Tripo** v3, **Rodin** (Hyper3D) v2 and **Local GPU**: text, image and multi-view to 3D. A **custom endpoint** provider can be templated to any async HTTP 3D API. Providers sit behind a pluggable `AIProvider` interface (`electron/ai/provider.ts`). Each provider's base URL is editable. Results are imported automatically. |
| **API keys** | Entered in Settings and encrypted with Electron `safeStorage` (Windows DPAPI) in `%APPDATA%/RigForge/keys.json`. Only the last 4 characters are ever shown. Keys stay in the main process and are never hard-coded or logged. |
| **Virtual geometry (new in 0.2.0)** | Nanite-style virtualized geometry for huge scans, AI meshes and thousands of instances: offline cluster-DAG builder, paged `.rfvg` files, a WebGPU renderer with GPU culling, per-cluster LOD, a software rasterizer and streaming. See [Virtual geometry](#virtual-geometry). |
| **Undo** | Ctrl+Z / Ctrl+Shift+Z across modelling, rigging, painting and animation (60 steps). |

## Keyboard and mouse

| Keys | Action |
|---|---|
| Middle drag / Alt+Left drag | Orbit |
| Shift+Middle / Alt+Shift+Left | Pan |
| Wheel | Zoom (to cursor) |
| Numpad 1 / 3 / 7 (Ctrl: opposite) | Front / right / top view |
| Numpad . / Home | Frame selected / frame all |
| Click, Shift+click, drag | Select, add to selection, box select |
| A / Alt+A | Select all / none |
| G / R / S, then X / Y / Z | Move / rotate / scale, lock axis. Click or Enter confirms; Esc or right-click cancels |
| Q / W / Shift+W / Shift+S | Select / move / rotate / scale tool (gizmo) |
| Tab | Object ↔ Edit mode (mesh or armature) |
| Ctrl+Tab | Pose mode |
| 1 / 2 / 3 (Edit mode) | Vertex / edge / face select |
| E | Extrude faces (along normal) or bones |
| X / Delete | Delete |
| M | Merge by distance |
| Shift+N | Recalculate normals |
| Shift+A | Add menu |
| Shift+D | Duplicate and move |
| H / Alt+H | Hide / unhide |
| Ctrl+P | Bind selected mesh to armature with automatic weights |
| I / Alt+I | Insert / delete keyframe |
| Drag a ◆ in the timeline | Move those keys (selected bones, or all bones when none are selected). Esc or right-click cancels; Ctrl+Z undoes |
| Ctrl+C / Ctrl+V (Pose mode or timeline focused) | Copy the keys at the playhead / paste them at the playhead |
| Alt+R / Alt+G | Clear pose |
| Space | Play / pause |
| ← → / ↑ ↓ | Previous/next frame / keyframe |
| F / Shift+F (Weight Paint) | Brush radius / strength (move mouse, click) |
| Ctrl+click bone (Weight Paint) | Paint that bone's group |
| Ctrl+Z / Ctrl+Shift+Z | Undo / redo |
| Ctrl+N / O / S / Shift+S | New / open / save / save as |
| Ctrl+I / Ctrl+E | Import / export GLB |
| Ctrl+G | Generate from prompt / reference sheet |
| Ctrl+, | Settings and API keys |
| F9 | Virtual Geometry workspace on/off |
| , | Global / Local transform orientation |
| X / Y / Z twice (during G/R/S) | Lock to the axis in the other orientation |
| Shift+X | X-axis mirror for bone edits and poses |
| Shift+Tab | Snap joints into the mesh (also while dragging) |
| Alt+C | Centre joints in mesh |

## Typical workflow

1. **Get a character.** Drop a reference sheet or prompt file on the viewport (or Ctrl+G) to generate one, use the **AI** tab, or import one with Ctrl+I. A-pose or T-pose works best.
2. **Clean it up.** In the **Cleanup** tab, click *Clean up AI mesh*, then decimate if the mesh is heavy.
3. **Rig it.** In the **Rig** tab, click *Add humanoid rig…*, nudge the 8 markers (G, or the Move tool), then click *Fit rig + bind*.
4. **Fix weights.** Switch to Weight Paint and Ctrl+click a bone to paint its group.
5. **Animate.** In the **Animation** tab, click Walk, Run or Idle, or pose bones in Pose mode and key them with I.
6. **Export.** Press Ctrl+E to write a GLB that contains the skin and every clip.

## Editing skeletons by hand

New in 0.3.0. The header has three toggles: **⊕ Global / ⟲ Local**, **⇋ X-Mirror** and **◎ Snap in mesh**. The same actions are in the **Rig** menu.

- **Move, rotate or scale the whole skeleton.** Use *Rig → Select whole skeleton*, or click the armature, then press G/R/S or drag the gizmo.
  - In **Object mode** this transforms the armature object. Bound meshes move with it.
  - In **armature Edit mode**, *Select whole skeleton* (or A) selects every joint. The transform then changes the **rest pose** of the whole skeleton, and the mesh stays where it is. Use this to fit a rig to a mesh.
- **Gizmos.** The Move (W), Rotate (Shift+W) and Scale (Shift+S) tools show draggable arrows and planes, rings, and scale handles. They work on objects, on joints in armature Edit mode, and on bones in Pose mode. Dragging an arrow, ring or handle locks to that axis.
  - **,** toggles **Global/Local** orientation. In Local, the gizmo follows the active bone or object.
  - During G/R/S, **X/Y/Z** locks an axis in the current orientation. Press the same key again for the other orientation, and a third time to unlock.
- **Edit bones after binding.** Moving joints in Edit mode updates the rest pose and recomputes the inverse bind matrices of the bound meshes, so the skin doesn't jump.
  - *Rig → Re-weight affected bones* recomputes automatic weights only for the bones you changed since the last re-weight. Other bones keep their weights, and every vertex is renormalised.
  - All of this is undoable (Ctrl+Z).
- **X-axis mirror** (Shift+X). Joint edits and pose transforms also apply, mirrored across the armature's X axis, to the counterpart bone. Recognised name pairs: `.L/.R`, `_L/_R`, `-L/-R`, `L_/R_`, `Left/Right` (including `mixamorig:LeftArm` ↔ `mixamorig:RightArm`) and `left/right`.
- **Snap joints into the mesh.**
  - With **◎ Snap in mesh** on (Shift+Tab, which also works mid-drag), dragged joints are centred in the mesh along the view direction. RigForge casts a ray through the joint, finds where it enters and leaves the mesh, and places the joint at the midpoint.
  - **Centre joints in mesh** (Alt+C) centres the selected joints, or all joints if none are selected, in the mesh cross-section perpendicular to each bone. A parent's tail and its child's head stay together.

Tests:
- `tests/skeleton-tools.test.ts` (24): mirror name pairs, mirror transforms, ray/volume centring, weight merging, and editor-level checks. The editor checks cover the armature move carrying the skin, rest edits while bound leaving the mesh in place, undo, Centre joints, the X-mirror selection and Re-weight affected bones.
- `npm run smoke:skeleton` (14 checks, real mouse and keys): drags the gizmo X arrow on the armature, uses Local orientation with G X, makes an X-mirror wrist edit, toggles snapping mid-drag, runs Alt+C, runs Re-weight from the Rig menu, rotates a pose with the gizmo ring under X-mirror, undoes it, and scales the whole skeleton in Edit mode with the gizmo. Screenshots go to `screenshots/skeleton/`.

## Adding API keys

Open **Settings** (⚙ top-right, or Ctrl+,). Under **API keys**, paste your Meshy (`msy_…`), Tripo (`tsk_…`) or Rodin key and click **Save**, then **Test connection**. The Local GPU provider has no key, just a URL.
Meshy API access needs a paid Meshy plan. Approximate costs in credits: text-to-3D about 30 (20 for the shape plus 10 for texture), image-to-3D 20–35, auto-rig 5, and 3 per animation action.
Each provider's **Base URL** can be changed, for example to point at a proxy. The **Custom endpoint** section maps any async JSON API that returns a task id and later a GLB URL.

## Generate from prompt / reference sheet

**File → Generate from prompt / reference sheet…** (Ctrl+G), the **✦ Generate** button at the top of the AI tab, or just **drag files onto the 3D viewport**:

| Drop / pick | What happens |
|---|---|
| One image | Treated as a **multi-view reference sheet** and auto-split into views (front / side / back …). |
| Several images | One view each (label them). |
| `.json` / `.txt` prompt file | Fills prompt, negative prompt, provider, model, pose, polycount, texture and post-steps. JSON files can reference a `sheet` and `views` (relative to the prompt file). |
| `.glb` `.gltf` `.fbx` `.obj` `.stl` | Imported straight into the scene, as before. |

![Generate dialog with a split reference sheet](screenshots/gen/04-crop-adjusted-steps.png)

**Sheet splitting.** RigForge finds the background colour from the image border (or transparency), masks the foreground, and cuts the sheet along empty gutters (recursive XY-cut). Small pieces such as captions ("FRONT", "SIDE") are dropped; a detached hat or weapon close to a figure is merged into it. Each panel becomes a view with a padded crop box. Labels are guessed left to right (3 panels → front, right, back; 4 → front, left, back, right).
In the editor you can **drag a box to move it, drag a corner to resize, drag empty space to add a view**, pick each view's label, delete views, or press *Re-detect views* / *Whole image as one view*.

**What gets sent.** No views → text-to-3D. One view → image-to-3D. Two or more → the provider's multi-view endpoint (front view first). The dialog checks each provider's limits (view count, required labels, duplicate labels) before sending.

**Cost before sending.** The dialog shows a live estimate for the chosen provider and settings. For paid providers, *Generate…* asks you to confirm the amount first (including +5 credits when the Meshy auto-rig post-step is on). Estimates come from the providers' published price lists (checked 8 Dec 2026); your bill is what the provider charges.

**After generation** (each on/off, remembered per preset):
- **Clean up mesh**: the one-click AI clean-up (merge duplicates, drop floating bits, fix normals, centre and ground).
- **Rig**: *RigForge humanoid fit* (offline: auto-placed markers, Mixamo-named 25-bone rig, automatic weights) or *Meshy auto-rig* (a second Meshy job, 5 credits).
- **Build virtual geometry**: writes a `.rfvg` into the library entry.
- All off = **import as is**.

Presets: *Character: clean up + humanoid rig*, *Character: clean up + Meshy auto-rig*, *Prop: clean up only*, *Dense scan: virtual geometry*, *Import as is*.

### Prompt files

Schema: [`docs/rigforge-prompt.schema.json`](docs/rigforge-prompt.schema.json) (JSON Schema 2020-12). Example: [`docs/examples/knight.rfprompt.json`](docs/examples/knight.rfprompt.json) with [`knight-sheet.png`](docs/examples/knight-sheet.png).

```json
{
  "rigforgePrompt": 1,
  "name": "Stylised knight",
  "prompt": "stylised knight in worn plate armour, full body, hands open, game character",
  "negativePrompt": "pedestal, base, weapon fused to hand, extra limbs",
  "provider": "meshy",            // meshy | tripo | rodin | local
  "model": "latest",              // provider model / Rodin tier
  "pose": "A",                    // A | T | none
  "polycount": 30000,             // 0 = provider default
  "texture": true,
  "sheet": "knight-sheet.png",    // auto-split; or "views": [{ "image": "front.png", "label": "front", "crop": {x,y,w,h} }]
  "preset": "character",
  "postSteps": { "cleanup": true, "rig": "humanoid", "virtualGeometry": false },
  "providerOptions": {},          // raw provider options, e.g. { "tier": "Gen-2.5-Medium" }
  "seed": 42,
  "tags": ["character"]
}
```
(Comments are for illustration only; real files are plain JSON.) Unknown keys are reported as warnings and ignored. **Save prompt file…** in the dialog writes this format.

Plain-text prompt files are also accepted: the text is the prompt, and optional header lines set fields:
```
name: Goblin
provider: tripo
pose: A
polycount: 20000
texture: off
negative: extra limbs
A small green goblin holding a lantern
```

### Library

Every generation (and **Save to library**) stores the prompt, the source images, the view crops and labels, and the settings in **`%APPDATA%/RigForge/library/<date>-<name>/`** (`entry.json` plus copies of the images). Results add `result-<time>.glb`, a viewport thumbnail, the `.rfvg` if built, the provider cost when reported, and which post-steps ran.
**File → Prompt library…** lets you search (name, prompt, provider, model, tags), **Open** an entry back into the dialog (crops restored), **Re-run** it, **Import result**, **Duplicate**, **Delete**, or open the folder.

![Library](screenshots/gen/09-library.png)

### Generators

All four sit behind the same `AIProvider` interface (`electron/ai/*.ts`). Keys go into the encrypted vault in Settings; base URLs are editable. Endpoints and prices were checked on 8 Dec 2026.

| | Meshy | Tripo | Rodin (Hyper3D) | Local GPU |
|---|---|---|---|---|
| Key | `msy_…` (Pro plan or higher) | `tsk_…` (pay-as-you-go balance) | Hyper3D API key (Creator or Business plan) | none |
| Text → 3D | `POST /openapi/v2/text-to-3d` (preview, then refine) | `POST /v3/generation/text-to-model` | `POST /api/v2/rodin` (prompt only) | TRELLIS adapter with `--text` |
| Image → 3D | `POST /openapi/v1/image-to-3d` | `POST /v3/files` upload, then `/v3/generation/image-to-model` | `POST /api/v2/rodin` (multipart) | `POST /send` |
| Multi-view | `POST /openapi/v1/multi-image-to-3d`, 1–4 images, front first | `/v3/generation/multiview-to-model`: front + left/back/right, 2–4 | same `/rodin` call, 1–5 images (front first) | TRELLIS adapter: `images[]`; Hunyuan3D-2: front only |
| Status / result | `GET …/{id}` | `GET /v3/tasks/{id}` | `POST /api/v2/status`, `POST /api/v2/download` | `GET /status/{uid}` (base64 GLB) |
| Negative prompt | appended as "Avoid: …" (text only) | native (255 chars) | no (ignored) | TRELLIS adapter accepts, model ignores |
| A/T pose | yes (`pose_mode`) | no | yes (`TAPose`, A/T chosen by the model) | no |
| Polycount | `target_polycount` | `face_limit` | `quality_override` | `face_count` |
| Cost (estimate) | 20 credits mesh + 10 texture (meshy-6-lite: 5 + 10); auto-rig 5. ≈ $0.02/credit on Pro | text $0.10 / $0.20 textured; image & multi-view $0.20 / $0.30; HD texture +$0.10, detailed geometry +$0.20 (1 credit = $0.01; failed tasks free) | 0.5 credit per generation, +0.5 for Gen-2.5-Extreme-High (≈ $1.50/credit direct, less on a plan). Creator plan = Gen-2.5-Low / Extreme-Low only; Business ($120/mo) = all tiers | free (your GPU) |

### Local generation (free, your own GPU)

RigForge bundles **no Python and no model weights**. It talks to a server you run on `localhost` (default `http://127.0.0.1:8081`, change it in Settings → Local GPU → Base URL). The **Test connection** button is in Settings and in the Generate dialog.

**Option A: TRELLIS (recommended; MIT licence, code and weights).** Needs an NVIDIA GPU with 16 GB+ VRAM; TRELLIS officially supports Linux (on Windows use WSL2).
1. Install TRELLIS following its README: `git clone --recurse-submodules https://github.com/microsoft/TRELLIS && cd TRELLIS && . ./setup.sh --new-env --basic --xformers --flash-attn --diffoctreerast --spconv --mipgaussian --kaolin --nvdiffrast`
2. Copy RigForge's adapter [`tools/local-gen/trellis_server.py`](tools/local-gen/trellis_server.py) (MIT, standard library only) into the TRELLIS folder and run it in the TRELLIS environment:
   `python trellis_server.py --port 8081` (add `--text` to also load TRELLIS-text for text-to-3D). Weights download from Hugging Face on first run.
3. In RigForge: Settings → Local GPU → *Test connection*. Pick **Local GPU** in the Generate dialog; Server = *RigForge TRELLIS adapter*.
   `python trellis_server.py --mock` runs without a GPU and returns a cube, to check the connection.

**Option B: Hunyuan3D-2's own `api_server.py`.** RigForge speaks its `/send` + `/status` protocol (image → 3D only; its text-to-3D stage is disabled; multi-view sends just the front view; it never reports errors, so a failed job shows as still processing). Start it with `python api_server.py --host 127.0.0.1 --port 8081` and pick Server = *Hunyuan3D-2*.
> **Licence warning:** Hunyuan3D-2 is under the *Tencent Hunyuan 3D 2.0 Community License*, which **does not apply in the European Union, the United Kingdom or South Korea**, so there is no licence to use it there. Use TRELLIS instead if you are in those regions.

Licences: TRELLIS code and the TRELLIS-image/text weights are MIT. Some TRELLIS dependencies have their own terms (e.g. NVIDIA's **nvdiffrast** is non-commercial); check them before commercial use. RigForge's adapter is MIT.

### Generate tests

No test makes a live or paid API call.
- `tests/gen-sheet.test.ts` (9): sheet splitting on synthetic sheets: 3-view strip, 4 views on a noisy coloured background, caption text dropped, 2×2 grid, transparent background, detached hat merged and specks ignored, touching views, framed panels, crop helpers.
- `tests/gen-spec.test.ts` (9): prompt-file schema validation, plain-text headers, round trip, presets, and that `docs/rigforge-prompt.schema.json` and the example agree with the validator.
- `tests/gen-providers.test.ts` (11): request building for Meshy, Tripo, Rodin and local, cost estimates, multipart encoding, dialog → request mode selection and limit checks.
- `tests/gen-http.test.ts` (9): real local HTTP mock servers for Meshy (multi-image), Tripo (file upload + multiview), Rodin (multipart, 201-with-error) and the local protocol, run through the app's job runner; key/connection tests.
- `tests/library.test.ts` (5): library save/search/duplicate/delete/results and path-traversal rejection.
- `tests/trellis-adapter.test.ts` (3): runs `trellis_server.py --mock` and drives it with the local provider.
- `npm run smoke:gen` (25 checks): the real app under Xvfb with real mouse input. It drops a prompt file and a sheet on the viewport, checks the split, resizes a crop by dragging a corner, adds and deletes a view, relabels, toggles a post-step, compares the estimates, saves to the library, confirms the cost, and generates against a mock Meshy server. It then checks the clean-up, the humanoid rig, the `.rfvg` and the library result, and runs library search, duplicate, delete and re-open. Screenshots go to `screenshots/gen/`.

## My Meshy models (import models you already generated)

**AI tab → 📂 My Meshy models…** (also **Generate menu → My Meshy models (import)…**) opens a grid of the models on your Meshy account, fetched with your saved Meshy API key. Use it to bring a model you generated earlier into RigForge without downloading it by hand.

> **Website-made models are not listed.** Meshy's API only lists tasks created *through the API*: from RigForge, another app that uses the Meshy API, or Meshy's API Playground. Meshy says "API-generated assets don't appear in the Meshy Workspace — the API and the Workspace have separate asset lifecycles", and the reverse holds too: the list endpoints don't return Workspace models. For a model you made on meshy.ai, download it there (GLB or FBX) and import it with **Ctrl+I**. The browser shows this hint at the top.

- **Each card** shows the thumbnail, prompt/name, task type (Text → 3D, Image → 3D, Multi-image → 3D, Remesh, Retexture, Rigging, Animation), creation date, status (done / in progress / failed), the available formats (GLB, FBX, OBJ…) and when the files expire.
- **Filter** by type, **search** the loaded pages by prompt, type, id or status, **Load more** or scroll down for the next page (infinite scroll), and **↻ Refresh** to reload from the newest.
- **Import** downloads the model and imports it. Pick the format: *Best* (GLB, then FBX, then OBJ), or GLB, FBX or OBJ. Before downloading, RigForge re-fetches the task so it uses a fresh signed link. Meshy deletes API tasks after your plan's retention period (Pro/Premium/Ultra 3 days, Studio 14 days; Enterprise keeps them). If the files are gone, you get a message saying so.
- **After import** uses the same presets and post-step toggles as Generate: clean up, rig (none / RigForge humanoid fit / Meshy auto-rig) and build virtual geometry (.rfvg). The imported model is also saved to the prompt library (tagged `meshy-import`). Rigging and animation results skip the rig step because they already have a skeleton.
- **Use as rig task** (on rigging results) sets that rig as the AI tab's rig for Meshy animation.

How it works: the list uses Meshy's unified `GET /openapi/v2/tasks?type=&page_num=&page_size=&sort_by=-created_at`. If that route isn't available, it falls back to the older per-type list endpoints (`/openapi/v1/image-to-3d`, `/openapi/v1/multi-image-to-3d`, `/openapi/v2/text-to-3d`, …), which stop working on 15 Mar 2027. A single task is re-fetched with `GET /openapi/v2/tasks/{id}`. All calls, including thumbnails, run in the main process. The renderer's content-security policy blocks remote requests, so thumbnails arrive as data URIs, and only from meshy.ai hosts or your configured Meshy base URL. The API key never reaches the UI.

Tests (no live API calls): `tests/meshy-library.test.ts` (13) uses real local HTTP mocks of the v2 and v1 list, get and file endpoints: normalisation of v2/v1/rig/animation tasks, format preference, paging parameters, the v1 fallback, auth errors, fresh-URL re-fetch, retention errors, unfinished tasks and thumbnail host checks. `npm run smoke:meshy` (17 checks) runs the real app under Xvfb against a mock Meshy server. It opens the browser from the AI tab and checks the hint, thumbnails, infinite scroll and Load more across 3 pages, the type filter, search, "Use as rig task", Refresh, Import with clean-up and humanoid rig post-steps plus the library entry, and the retention error on an expired model. Screenshots are in `screenshots/meshy/`.

## Local AI rigger (optional, runs on your own GPU)

Rig tab → **Local AI rig**. An optional auto-rigger that runs a machine-learning model on your own NVIDIA GPU, fully offline. It handles humanoids, animals and creatures, and props, robots and odd shapes. It predicts a **free-form skeleton** that fits the model, and optionally **skin weights** too. Nothing is bundled in the RigForge installer. Everything is downloaded on demand into `%LOCALAPPDATA%\RigForge\local-ai` (Linux: `~/.local/share/RigForge/local-ai`).

### Using it
1. Select the mesh, open the Rig tab and click **Install local AI rigger…**. The requirements report opens first. It shows what RigForge found and the setup it picked (see below). Click **Install**. The steps run with progress and can be cancelled:
   - portable Python 3.11 via uv;
   - PyTorch for your GPU;
   - the model dependencies;
   - the model code at a pinned commit;
   - the model weights at a pinned revision, SHA-256 checked, with resumable downloads;
   - a GPU self-test.
2. Choose the **Skin weights** each time:
   - *AI-predicted weights*;
   - *AI bones + RigForge heat weights* (RigForge's own heat solver).
3. Optional toggles:
   - **Humanoids: rename to Mixamo bones**. If the predicted skeleton looks like a biped (hips with two legs, a spine, a chest with two arms, a head), the bones are renamed to `mixamorig:*`, so the Animation presets work. Other shapes keep the model's names.
   - **Humanoids: add finger bones from the mesh**. If the model gave a mapped humanoid no finger bones, RigForge finds the fingertips on the mesh and adds Thumb/Index/Middle/Ring/Pinky chains. Those bones get heat weights. Mitten hands get none.
4. Click **Run Local AI rig**. RigForge starts the local bridge, which listens only on 127.0.0.1, and stops it when the app quits. A progress bar shows the stage, and **Cancel** works at any time. The result is a normal, editable armature: the skeleton tools, weight painting, undo/redo and export all work on it.
5. **Repair** re-checks the PC and re-installs anything missing or changed. Weights whose checksums still match are kept. **Uninstall** deletes the folder. It refuses to delete any folder without RigForge's marker file.

**Huge meshes.** The model runs on a decimated proxy (meshoptimizer; 50,000 faces by default, fewer on small GPUs). The returned frame is matched back onto the mesh by testing all 24 axis rotations plus scale and offset, because models normalise the mesh and may work Z-up. AI weights are then transferred to every vertex of the full mesh by an inverse-distance blend of the nearest proxy points (top 4 influences, normalised).

### Requirements check and automatic setup
At install and at every launch, RigForge detects:
- each GPU's vendor, model, VRAM and compute capability (via `nvidia-smi`, falling back to WMI on Windows or `lspci` on Linux);
- the driver and the highest CUDA version it supports;
- RAM, free disk and CPU.

From that it picks the best setup automatically:

| Decision | Rule |
|---|---|
| GPU | The most capable usable NVIDIA GPU. Ranked by memory strategy, then precision, then compute capability, then VRAM. Pinned with `CUDA_VISIBLE_DEVICES` (PCI bus order). You can pick another GPU in the report. |
| PyTorch build | PyTorch 2.7.1. **cu128** for Blackwell (RTX 50xx, sm_120, driver ≥ 570), also preferred for Turing–Hopper. **cu126** for Pascal/Volta (GTX 10xx; cu128 wheels drop sm_61) or drivers older than 570 (needs ≥ 560). Older than Pascal: not supported. |
| Precision | bf16 on Ampere and newer, fp16 on Volta/Turing, fp32 on Pascal. |
| Memory strategy | Fit to VRAM (estimated peaks for UniRig, half/fp32): *full* (skeleton and skin models loaded together, ~7.0 / 11.5 GB), *sequential* (one model at a time, ~4.5 / 7.5 GB), *chunked* (smaller proxy and skin chunks, ~3.5 / 6 GB), *offload* (smallest proxy + CPU retry on out-of-memory; needs 16 GB RAM, ~2.5 / 4 GB). 1 GB is kept free for the desktop. |
| Model | UniRig by default. SkinTokens is offered as well on GPUs with 16 GB or more. |
| CPU fallback | No usable NVIDIA GPU (AMD and Intel GPUs included; UniRig needs CUDA), but ≥ 16 GB RAM and ≥ 8 threads: CPU build, skeleton only, heat weights. Slow (minutes). |
| Not supported | Otherwise RigForge says why (no CUDA GPU and too little RAM, driver too old, not enough disk…). The built-in template rigger keeps working. |

If the GPU, driver or VRAM changes after install, the launch re-check shows a message in the Rig tab and suggests **Repair** to re-pick the setup.

**What your PC gets** (RTX 5060 8 GB + GTX 1080 Ti 11 GB, driver 621.40, 16 GB RAM). Simulated in the tests with that exact `nvidia-smi` output:
- **GPU 0, RTX 5060** (Blackwell, sm_120): bf16, PyTorch 2.7.1 + **cu128**, *sequential* strategy (one model at a time, ~4.4 GB peak), 50,000-face proxy, `CUDA_VISIBLE_DEVICES=0`, UniRig.
- The GTX 1080 Ti is listed as also usable (fp32, cu126, sequential). It isn't chosen because the 5060 runs bf16.
- Caveat: spconv, used by UniRig's *skin* model, has no published sm_120 kernels yet. If AI weights fail on the 5060, RigForge keeps the AI bones, computes heat weights and tells you. Choosing the GTX 1080 Ti in the report (cu126, fp32) is the alternative for AI weights.
- About 15 GB of free disk is needed: ~5.4 GB of weights plus PyTorch, the environment and headroom. Free space is checked before anything is downloaded.

### Models and why

| | Code licence | Weights licence | What it does | Why / why not |
|---|---|---|---|---|
| **UniRig** (VAST-AI, SIGGRAPH 2025) **: default** | MIT | MIT (HF `VAST-AI/UniRig`) | Free-form skeleton for humans, animals and objects (autoregressive) + a skin-weight model | Permissive licence for code **and** weights (fine for commercial use in the UK). Any shape. Has a skin model. Runs on 8 GB with one model at a time. |
| **SkinTokens** (VAST-AI) **: optional second** | MIT | MIT (HF `VAST-AI/SkinTokens`) | Newer, higher-quality rigging + skinning | Offered only on GPUs with ≥ 16 GB (needs ~14 GB and FlashAttention on Ampere or newer). |
| Make-It-Animatable | MIT | Apache-2.0 | Humanoid only (Mixamo skeleton with fingers) | Rejected. Needs the gated Mixamo dataset files (Adobe terms) at runtime and PyTorch 2.1/cu121 (no Blackwell). Its bpy 4.3 pin conflicts with UniRig. |
| Puppeteer / MagicArticulate | Apache-2.0 | | Articulation and skeletons | Rejected for now: Python 3.10 / PyTorch 2.1 / cu118 (no Blackwell). |
| RigNet | GPL-3.0 | | Older skeleton + skinning | Rejected: GPL and dated. |

Everything is downloaded from official sources at pinned versions:
- UniRig code: GitHub `VAST-AI-Research/UniRig`, commit `6793c66`;
- UniRig weights: Hugging Face `VAST-AI/UniRig`, revision `36842e2`, with SHA-256 checks;
- SkinTokens: GitHub commit `273b691`, Hugging Face revision `79736ca`;
- PyTorch: `download.pytorch.org`;
- torch-scatter/cluster: `data.pyg.org`;
- other Python packages: PyPI;
- uv 0.13.13: Astral's GitHub releases, SHA-256 checked.

Other licences in the local environment:
- PyTorch: BSD-3;
- uv: MIT/Apache-2.0;
- spconv: Apache-2.0;
- PyG torch-scatter/cluster: MIT;
- **Blender's `bpy` module: GPL-3.0**. UniRig needs it to read and write meshes. It is installed from PyPI into your local environment only and is not redistributed by RigForge.

RigForge's bridge (`tools/local-rig/`) is MIT and uses only the Python standard library. That includes the small FlashAttention shim, which uses PyTorch SDPA because FlashAttention has no Windows wheels and doesn't support Pascal/Turing.

### How it is built
- `electron/local-rig/sysinfo.ts`: detection and parsers.
- `electron/local-rig/config.ts`: the decision table above.
- `electron/local-rig/catalog.ts`: pinned sources and checksums.
- `electron/local-rig/installer.ts`: uv, PyTorch, dependencies, code, weights, self-test, manifest, repair and uninstall.
- `electron/local-rig/manager.ts`: IPC, launch re-check, and starting/stopping the bridge.
- `tools/local-rig/rigforge_rig_server.py`: the localhost bridge.
  - Endpoints: `/health`, `POST /rig`, `/jobs/<id>`, `/jobs/<id>/cancel`.
  - It runs UniRig's own `extract` → skeleton → skin entry points with RigForge's precision and device settings.
  - It retries the skeleton on the CPU after a GPU out-of-memory error.
  - `--mock` uses a geometric stand-in (a geodesic Reeb-graph skeleton) that needs no GPU.
- `src/rig/local-ai.ts`: proxy, frame alignment, weight transfer, Mixamo mapping, finger bones.
- `src/ui/local-rig.ts`: the Rig tab section and the report.

### Local rigger tests
- `tests/local-rig-config.test.ts` (27):
  - detection parsers: nvidia-smi CSV, driver/CUDA header, WMI, lspci;
  - a 15-case setup table: your RTX 5060 + 1080 Ti, Blackwell 8 GB alone, Pascal 11 GB and 8 GB, Turing 6 GB, 4 GB Ampere (with 16 GB and with 8 GB RAM), RTX 4090 with SkinTokens, a dual-GPU 3090 + 4060, AMD only, no GPU, low disk, an old driver for Blackwell, Maxwell and macOS;
  - forced GPU choice and the launch re-check.
- `tests/local-rig-installer.test.ts` (11): the installer against a local mock HTTP server and a fake process runner. Covers:
  - cu128 for your PC and cu126 for Pascal;
  - repair without re-downloading;
  - SHA-256 mismatch, a failing pip and a failing self-test;
  - Range resume, cancel, refusing to uninstall a folder without the marker, and the Linux layout.
- `tests/local-rig-bridge.test.ts` (6): spawns the real Python bridge in `--mock` mode and checks:
  - health, input validation, progress stages, AI vs heat mode, cancel and errors;
  - the renderer pipeline on its Z-up output: alignment, bones, weight transfer, Mixamo names.
- `tests/local-ai.test.ts` (11):
  - axis rotations and the nearest-point grid;
  - proxy decimation, and Z-up frame recovery;
  - bone ordering, cycles and duplicate names;
  - weight transfer (≤ 4 influences, normalised);
  - Mixamo mapping of an anonymous humanoid skeleton, and refusing a lion-like quadruped;
  - finger bones on a simple hand.
- `npm run smoke:localrig`: the real app under Xvfb with a simulated PC and a simulated installer (no downloads). Screenshots go to `screenshots/local-rig/`.
  - Run 1 (your PC): requirements report → install with progress → AI-weights rig of the mannequin (Mixamo names, normalised weights, frame aligned) → undo/redo → heat-weights rig of a prop (names kept) → cancel → uninstall.
  - Run 2 (low disk): the report explains why it can't install and the built-in rigger stays.

### Local rigger limitations (please read)
- **Real inference has not been run.** The build machine has no GPU. Every test uses the mock bridge, a simulated PC and simulated downloads. The real UniRig path (installer commands, patched configs, output parsing) follows UniRig's repository at the pinned commit, but it is untested end to end. The first real install on your PC is the real test. If a step fails, the error and log are shown in the report.
- VRAM figures are estimates from the authors' guidance (">8 GB"), not measurements. If you hit out-of-memory, the skeleton is retried on the CPU. Repair re-picks the setup. A smaller proxy also helps.
- The "offload" strategy is not true layer offloading. It means a smaller proxy, `expandable_segments`, and a CPU retry.
- spconv on Blackwell (see above): AI weights may fall back to heat weights on the RTX 5060.
- UniRig's skeletons are free-form, so bone counts and names vary. Mixamo renaming is a topology heuristic for bipeds, and finger bones from the mesh need separated fingers.
- Model quality depends on the training data (Articulation-XL / Objaverse-style assets). Unusual shapes may need touch-ups with the skeleton tools.
- AMD and Intel GPUs use the CPU fallback: UniRig needs CUDA, and there are no ROCm/DirectML builds of its dependencies on Windows.

## Virtual geometry

RigForge 0.2.0 adds a Nanite-style virtualized geometry system. It lets you view multi-million-triangle scans and AI meshes, and thousands of instances of them, while drawing only about one triangle per pixel. You can use it from the **Geometry** menu, the **▦ Virtual Geometry** header button or **F9**.

![Stanford XYZ RGB dragon, cluster view](screenshots/vg/21-dragon-clusters.png)

### Using it

- **Build from file…** converts a `.glb`, `.gltf`, `.fbx`, `.obj`, `.ply` or `.stl` file into a `.rfvg` file. The build runs on worker threads in the main process, then the result opens.
- **Build selected** converts the selected editor mesh. This covers anything you imported or generated with AI, and its base-colour texture is baked into vertex colours.
- **Open .rfvg…** opens a file you already built. **Instances** sets an N×N grid of copies, up to 64×64 = 4096.
- **Debug views:** Lit, Clusters, Triangles, LOD level, HW / SW raster, Overdraw, Residency (streamed pages) and Instances.
- **Controls:**
  - the error threshold in pixels;
  - toggles for occlusion culling, frustum culling and the software raster;
  - LOD on/off;
  - **Freeze culling**, which keeps the current cut so you can fly around and inspect it.
- **Stats overlay:**
  - instances visible, frustum-culled and occluded;
  - clusters tested, LOD-rejected, occluded, HW, SW and post-pass;
  - triangles drawn by HW and SW;
  - GPU time (timestamp queries) and CPU time;
  - resident pages, pool size and VRAM.

You can also build from the command line:

```bash
RigForge.exe --build-vg scan.ply scan.rfvg [--workers N] [--chunk TRIS] [--meta key=value]
node dist-electron/vg-cli.cjs scan.ply scan.rfvg            # dev checkout, after npm run build
```

Each build also writes `<out>.rfvg.build.json` with timings and statistics. Running the build through `RigForge.exe` bakes glTF textures into vertex colours. The plain-Node CLI can't decode images, so it skips textures and prints a warning.

### Architecture

**Offline builder** (`src/vg/build`, `electron/vg`)
1. **Load and prepare.** The mesh is welded, degenerate and duplicate triangles are removed, and smooth normals are computed.
2. **Cluster.** The mesh is split into meshlets of up to 128 triangles and 128 vertices (meshoptimizer).
3. **Group.** Neighbouring clusters are grouped, 16 per group, by shared-edge adjacency.
4. **Simplify.** Each group is merged and simplified to 50% with **its group border locked**, then re-split into clusters. This repeats until a single root remains.
   - If the normal simplifier stalls, a "sloppy" simplifier runs instead. It keeps border vertices locked and is checked afterwards to confirm the borders survived.
5. **Errors and bounds.** Every cluster stores its own (sphere, error) pair and its parent group's (sphere, error) pair.
   - **Errors are monotonic:** a parent's error = max(simplify error, max child error), the same rule as meshoptimizer's `clusterlod`.
   - **Spheres nest:** each parent sphere encloses its children's spheres.
   - Together these make the LOD decision consistent, so any cut through the DAG is crack-free, with no popping between neighbours.
6. **Large inputs.** Meshes are split into 500k-triangle chunks that build in parallel on `worker_threads`, using a SharedArrayBuffer for positions. Each chunk's DAG stops at 16 or fewer clusters, and a global merge then continues simplifying across chunk borders. This keeps peak memory near the input size times a small constant.
7. **Finalize.**
   - **BVH.** A per-level BVH (up to 8 children per node, up to 32 clusters per leaf) is built under one root.
   - **Pages.** Clusters are packed into **pages** of up to 8192 vertices and triangles. Pages hold whole groups, sorted coarse-to-fine and in Morton order. The root page is always resident. Each page records its dependency pages (the coarser groups its clusters were generated from).
   - **Compression.** Pages are compressed with meshoptimizer's vertex and index codecs.

**`.rfvg` format v1** (`src/vg/format.ts`, little-endian)

| Section | Contents |
|---|---|
| Header (128 B) | Magic `RFVG`, version, counts (clusters, nodes, pages, groups), maxDepth, levels, bounding sphere, source triangle count, table offsets, JSON metadata offset |
| Cluster table (24 × u32 per cluster) | Bounds sphere, LOD sphere and error, parent sphere and error, own page, child page, vertex/triangle offsets within the page, counts, level, group ids |
| BVH node table (12 × u32) | Culling sphere, LOD sphere, max error, first child/cluster, count, leaf flag |
| Page table (8 × u32) | File offset, compressed sizes, vertex/triangle counts, dependency list |
| Page data | Per page: meshopt-encoded vertex stream (20 B/vertex: position f32×3, octahedral normal snorm16×2, sRGB rgba8) and meshopt-encoded index stream (page-local u32 indices, repacked at load to 3×u8 cluster-local indices per triangle) |

**WebGPU runtime** (`src/vg/runtime`). Each frame runs entirely on the GPU, apart from reading back a few counters.

1. **Main pass.** Tests against the *previous* frame's HZB, using the previous view-projection.
   - Instance culling: frustum, then HZB.
   - Persistent BVH traversal, one node level per dispatch, ping-ponging between work queues.
   - Per-cluster frustum, LOD and HZB tests.
   - Surviving clusters go to the HW queue (large triangles) or the SW queue (clusters whose triangles are about a pixel or smaller). Occluded items are saved for the post pass.
2. **Raster.**
   - **HW raster:** indirect instanced draw into `depth32float` (reversed infinite Z) plus an `r32uint` visibility target.
   - **SW raster:** a compute shader rasterizes small triangles into a storage-buffer visibility buffer.
3. **HZB.** Built from the merged HW and SW depth (an r32float min-depth mip chain).
4. **Post pass.** Everything that was occluded in the main pass is re-tested against the *new* HZB and rasterized if now visible. This is the standard two-pass occlusion scheme, so disocclusions don't flicker. The HZB is then rebuilt for the next frame.
5. **Shade.** A fullscreen pass decodes the visibility id, fetches the triangle and lights it, or draws a debug view.

**Visibility-buffer packing.** WebGPU has no 64-bit atomics, so the SW raster uses two 32-bit passes:
1. `atomicMax(depth, bitcast<u32>(z))`. Reversed Z means larger is nearer, and positive floats order the same as their bit patterns.
2. Re-rasterize, and write `id` where the stored depth equals this fragment's depth.

The id is `(visibleClusterIndex << 7) | triangleIndex` (128 triangles per cluster). That allows about 33.5M visible clusters per frame; the runtime caps visible clusters at 1M (1<<20). Ties at exactly equal depth resolve to whichever id was written last, which is harmless for shading. HW and SW results are merged in the shade pass by picking the nearer depth.

**LOD rule.** The GPU and the CPU reference (`src/vg/select.ts`) use the same rule. For each cluster:
- `refine = projectedError(lodSphere, lodError) > threshold`
- `render = resident(own page) && (!refine || child page not resident) && projectedError(parentSphere, parentError) > threshold`

Because errors are monotonic and spheres nest, this picks exactly one cut through the DAG, and missing pages fall back to coarser, already resident clusters.

**Streaming** (`streaming.ts`).
- The GPU writes page requests (for in-frustum clusters that want to refine but whose child page isn't resident) and "used this frame" stamps into a readback ring.
- The CPU loads requested pages in priority order, and their dependencies first. Reads are async (`vg:read` IPC in the app, `fetch`/fs in the harness), and pages are decompressed and uploaded into a fixed-size GPU page pool.
- Eviction is LRU and only touches pages that weren't used in the last 2 frames and that no resident page depends on.
- The root pages never leave the pool.

**WebGL fallback** (`fallback.ts`). Used when WebGPU isn't available. It builds 4 discrete LOD cuts from the DAG by absolute error (finest about 1M triangles, then ¼, 1⁄16 and 1⁄64) and draws them as `InstancedMesh` buckets chosen per instance by distance, with CPU frustum culling. It has no streaming, occlusion culling or SW raster.

### Measured results (Linux box, headless, WebGPU on SwiftShader, a CPU software GPU)

**Test asset:** the [Stanford XYZ RGB dragon](https://graphics.stanford.edu/data/3Dscanrep/), 7,219,045 triangles and 3,609,600 vertices with per-vertex colour (`xyzrgb_dragon.ply`, 137,162,963 B). Licence: Stanford 3D Scanning Repository, free for research and non-commercial use with credit to the Stanford Computer Graphics Laboratory and XYZ RGB Inc. It isn't bundled.

| Build | Input | `.rfvg` | Triangles | Clusters | Levels | Pages | Time |
|---|---|---|---|---|---|---|---|
| XYZ RGB dragon (PLY) | 137,162,963 B | 132,886,424 B | 7,219,045 | 114,159 | 19 | 2,034 | load 1.38 s + build 14.0 s (4 workers), peak RSS 2.49 GB |
| Stanford bunny (FBX, three.js examples) | 8,067,084 B | 636,172 B | 30,338 | 484 | 9 | 10 | 0.18 s |
| Spot (OBJ, Keenan Crane, public domain) | 330,624 B | 124,448 B | 5,856 | 93 | 7 | 3 | 0.07 s |
| Avocado (GLB, Khronos samples, CC0) | 8,110,040 B | 14,812 B | 682 | 12 | 4 | 2 | 0.02 s |

For the dragon, the `.rfvg` holds **every LOD level** (14.46M triangles in total) in about the size of the source PLY: 368 MB of raw pages compress to 121.6 MB. The Avocado's size is mostly its texture, which a CLI build drops. The root page that must stay resident is 2 clusters and 139 triangles.

**Rendering, 1280×720, 1 px error threshold:**
- **Single dragon.** One instance drew 95,825 triangles (22,619 HW + 73,206 SW) out of the 7.2M source triangles, with 47 of 2,034 pages resident. The GPU cut matches the CPU reference exactly (same cluster set) in 3 views:
  - mid: 887 clusters, 106,851 triangles;
  - close: 2,432 clusters, 297,291 triangles;
  - far: 616 clusters, 72,975 triangles.
- **Instance grid.** Each case below was measured over steady-state frames. "Source" means instances × 7.2M triangles.

| Instances (source triangles) | Culling | Visible / frustum-culled instances | Clusters occluded | Triangles drawn (HW + SW) | GPU time / frame (SwiftShader) |
|---|---|---|---|---|---|
| 1,024 (7.39 G) | frustum + 2-pass HZB occlusion | 783 / 241 | 157,168 | 13,801,130 (13,439 + 13,787,691) | 2,121 ms |
| 1,024 | frustum only | 783 / 241 | 0 | 33,226,682 | 5,003 ms |
| 1,024 | none | 1,024 / 0 | 0 | 49,042,806 | 6,596 ms |
| 4,096 (29.6 G) | frustum + 2-pass HZB occlusion | 3,021 / 1,075 | 244,308 | 19,501,160 (10,797 + 19,490,363) | 3,275 ms |
| 4,096 | frustum only | 3,021 / 1,075 | 0 | 47,889,291 | 7,829 ms |
| 4,096 | none | 4,096 / 0 | 0 | 89,750,414 | 10,616 ms |

The grid is 32×32 or 64×64 dragons on a ground-level camera, using one shared `.rfvg` and only 45 resident pages (3.5 MB read from disk). Occlusion culling cuts the drawn triangles by 2.4× (1,024) and 2.5× (4,096) compared with frustum-only, and GPU time drops with it. Distant instances are almost entirely SW-rasterized. Their source would be 7–30 billion triangles.

- **Streaming under pressure.** With a 12 MB pool (64 page slots, about 3% of the asset), close-ups of 5 different parts of the dragon loaded 1,087 pages and evicted 1,023, always staying at 64 resident, with no GPU errors.
- **WebGL fallback.** 16×16 instances drew 19.5M triangles, with 209 instances visible after CPU frustum culling.

**Timings are from SwiftShader, which runs the GPU on the CPU, so they are not representative.** Expect them to be orders of magnitude faster on real hardware. Real Windows GPU performance has not been measured yet.

### Debug screenshots

`screenshots/vg/` holds the in-app captures:
- the dragon in each debug view (`20`–`27`);
- 1024 instances: lit, instance ids and HW/SW (`30`–`32`);
- the frozen culling cut seen from above, showing what the ground camera actually drew (`33`), next to the live view (`34`).

`screenshots/vg/harness/` holds the headless-harness captures: the bunny, the dragon, 32×32 and 64×64 grids, the WebGL fallback, and residency with small pools.

### Tests

`npm test` runs these virtual-geometry tests:
- `tests/vg.test.ts`:
  - errors are monotonic and spheres nest, for single and chunked builds;
  - `.rfvg` round-trips, and octahedral normals decode correctly;
  - LOD cuts of the closed test sphere are **watertight** (every edge, keyed by exact vertex position, is used by exactly 2 triangles), with all pages resident and under partial residency;
  - BVH traversal equals brute force (6 views × 4 thresholds);
  - streaming converges;
  - child-page links are correct.
- `tests/vg-loaders.test.ts`: OBJ, PLY (ASCII and binary) and GLB parsing, plus sample FBX, GLB and OBJ builds when the samples are present.

The headless WebGPU harness (`scripts/vg-harness`, scenarios in `scripts/vg-scenarios`) runs Electron under Xvfb with SwiftShader WebGPU.

### Virtual geometry limitations

- **Real GPU performance on Windows is unverified.** All GPU numbers come from SwiftShader on Linux. The Windows build of the builder *has* been run: `RigForge.exe --build-vg` from the packaged 0.2.0 app under Wine produced an `.rfvg` identical to the Linux build, apart from the 2-byte build-time field in the metadata. That includes the worker thread loading from `app.asar.unpacked`.
- **No UVs or texture sampling.** Colour is per-vertex (sRGB rgba8). Textures are baked into vertex colours at build time, and only in-app or through `RigForge.exe --build-vg`. Fine textures on low-poly meshes lose detail.
- Normals are recomputed smooth, so hard edges and split normals are lost.
- No backface culling (meshes are drawn double-sided), and no materials beyond vertex colour plus simple lighting.
- Instances are static, with uniform scale (no skinning or deformation). Virtual geometry is a viewer and renderer, separate from the editable/riggable mesh.
- The screen-space error metric is conservative. The coarsest levels of a scan keep fairly large errors, so LOD is somewhat finer than strictly needed.
- **Freeze culling** stops LOD and culling updates on purpose, so it's for inspection only.
- Draco-compressed glTF isn't supported (meshopt-compressed is).
- The WebGL fallback has no streaming and loads all its cut levels up front.
- AI-generated meshes are supported through the same GLB, FBX and OBJ paths. No paid AI service was called to test this.

## Building

Requirements: Node 22+ and npm. Building the Windows installer on Linux also needs Wine.

```bash
npm install
npm run build        # typecheck + renderer (Vite) + main/preload (esbuild)
npm start            # run the app
npm test             # unit tests (Vitest)
npm run smoke        # end-to-end UI test with real keyboard/mouse under Xvfb (Linux), incl. a mock Meshy API
npm run smoke:skeleton # real-mouse skeleton editing test: gizmo drags, X-mirror, snap into mesh, centre joints, re-weight, undo; writes screenshots/skeleton
npm run smoke:gen    # end-to-end Generate test: drag-drop, sheet split, crop edit, cost confirm, mock Meshy multi-image, post-steps, library; writes screenshots/gen
npm run screenshots  # regenerate ./screenshots (Xvfb)
npm run dist:win     # unsigned NSIS x64 installer → release/ and dist-win/
node scripts/vg-screenshots.mjs   # in-app VG end-to-end run + screenshots/vg (Xvfb, WebGPU on SwiftShader)
```

The installer is **unsigned**, so Windows SmartScreen shows "Windows protected your PC". Click *More info*, then *Run anyway*.
For public distribution, sign it with an OV/IV code-signing certificate. Azure Trusted Signing isn't open to UK individuals.

## Auto-update: off

RigForge ships **without auto-update** (the repo is public, but updates stay manual until the installer is code-signed): `publish: null` in `electron-builder.yml`, no `latest.yml`, and `AUTO_UPDATE_ENABLED = false`.
The electron-updater wiring stays in `electron/updater.ts`, disabled, so switching it on later only takes a few lines.

### Going public: turning on auto-update

1. In `shared/app-config.ts`, set `export const AUTO_UPDATE_ENABLED = true;`.
2. In `electron-builder.yml`, replace `publish: null` with:
   ```yaml
   publish:
     provider: github
     owner: bentheclanker
     repo: rigforge
   ```
3. In `scripts/copy-installer.mjs`, delete the `latest.yml` guard (the line that throws when `latest.yml` exists).
4. (The repo is already public.)
5. Bump `version` in `package.json`, then build with `npx electron-builder --win nsis --x64 --publish never`.
6. Create a GitHub Release whose tag matches the version (for example `v0.2.0`). Upload **both** `release/RigForge-Setup-<version>-x64.exe` **and** `release/latest.yml`, for example `gh release create v0.2.0 release/RigForge-Setup-0.2.0-x64.exe release/latest.yml`.
7. Installed copies check that release feed on startup and offer the update. Code-sign the installer (see above) so updates install without SmartScreen prompts.

## Project layout

```
electron/        main process: windows, IPC, key vault, settings, library store, AI job runner, providers (meshy, tripo, rodin, local, custom), updater (off)
shared/          types shared by main + renderer, build flags
src/core/        PolyMesh (n-gon mesh), mesh operators, decimation, scene objects
src/rig/         humanoid template, auto-weights (+ worker), animation clips, walk/run/idle presets, mannequin
src/io/          import (GLB/glTF/FBX/OBJ/STL), GLB export, .rigforge projects
src/editor/      editor state, undo, viewport (picking, transforms, brush), overlays
src/ui/          menus, panels, timeline, settings, AI panel, hotkeys, VG workspace (vg.ts), Generate dialog + library (generate.ts, generate-post.ts)
src/gen/         reference-sheet splitter, image crop helpers, dialog → JobRequest builder
docs/            prompt-file JSON Schema and examples
tools/local-gen/ TRELLIS adapter server (MIT) for local generation
src/vg/build/    VG builder: mesh prep, cluster DAG, BVH + page packing (finalize), chunked build
src/vg/io/       VG loaders: PLY, OBJ, glTF/GLB (own parsers), FBX/STL (three.js)
src/vg/runtime/  WebGPU renderer, WGSL shaders, page streamer, WebGL fallback
src/vg/format.ts .rfvg reader/writer;  src/vg/select.ts CPU reference LOD cut
electron/vg/     worker-thread build pool, CLI, IPC
tests/           unit tests;  scripts/ smoke test, screenshots, build helpers
```

## Known limitations (editor)

- Local AI rigger: real inference is untested (no GPU on the build machine). See [Local rigger limitations](#local-rigger-limitations-please-read).

- My Meshy models: only API-created Meshy tasks are listed, not models made on the meshy.ai website (see above). It is tested against mock servers only, not with a real Meshy key.
- The Meshy, Tripo, Rodin and local clients are tested against mock HTTP servers (unit tests plus the end-to-end smoke tests). None has been run against the live paid APIs with a real key yet, so field names follow the providers' docs as of 8 Dec 2026.
- Generate: sheet splitting needs visible gutters between panels; views that touch or overlap come out as one box (adjust by hand). Cost estimates are from published price lists, not a live quote. The humanoid-fit post-step guesses markers automatically; check them on unusual body shapes (Rig tab → Add humanoid rig to redo). Rodin's Gen-2.5 tiers above Low/Extreme-Low need a Business plan. The local TRELLIS adapter has been run in `--mock` mode only (no GPU on the build machine).
- Windows behaviour has been checked by building the installer, not by running it on real Windows hardware. Development and testing ran on Linux under Xvfb with software WebGL.
- Auto-weights approximate Blender's bone heat. Expect touch-ups around shoulders, hips and loose clothing.
- Presets need Mixamo bone names (the template, or Mixamo/Meshy rigs). Custom skeletons animate only with keyframes.
- FBX is import-only. Export is GLB.
- Edit-mode operators are a core set: no loop cut, bevel, knife or proportional editing yet.
