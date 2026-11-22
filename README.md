# RigForge

A Blender-style desktop editor for **cleaning up, rigging and animating 3D characters**, whether you modelled them by hand or generated them with AI.
Windows x64 (Electron + three.js). Version **0.1.0**: private testing build.

![Rigged mannequin mid-walk](screenshots/01-rigged-walk-pose-mode.png)

## What it does

| Area | v0.1.0 |
|---|---|
| **UI** | Blender-like layout: menu bar, mode switcher, tool shelf, 3D viewport with navigation gizmo, outliner, properties tabs, timeline and status bar. Blender hotkeys (see below). |
| **Import** | GLB, glTF, FBX, OBJ, STL. Skeletons, skin weights and animation clips come in from GLB/glTF/FBX. Meshes over a triangle threshold (default 200,000) prompt to decimate. |
| **Export** | GLB with mesh, materials and textures, skin and every animation clip. |
| **Project files** | Native `.rigforge` (JSON, textures embedded): meshes with n-gons, UVs and vertex groups, materials, armatures, bindings and clips. |
| **Modelling (Edit mode)** | Vertex, edge and face select; click, Shift-click and box select; G/R/S with X/Y/Z axis lock; move/rotate/scale gizmo; extrude, subdivide, delete, merge by distance, recalculate or flip normals, shade smooth or flat; primitives. |
| **AI mesh cleanup** | One-click cleanup (merge duplicates, remove floating bits, fix normals, centre and ground). Also individual steps, scale to height, decimate (meshoptimizer), and a health report (pieces, open and non-manifold edges). |
| **Rigging** | Humanoid template with **Mixamo bone names** (`mixamorig:Hips` … 25 bones). Place 8 markers (auto-guessed, with mirroring), then fit. **Local automatic weights**: a heat-diffusion solver in a Web Worker. Armature edit mode: move joints, add, extrude, delete, rename and re-parent bones, plus a deform flag. |
| **Weight painting** | Add, subtract, draw and smooth brushes with radius and strength (F / Shift+F). Auto-normalize. Ctrl+click a bone to pick its group. Blue-to-red heat display. |
| **Animation** | Pose mode, keyframes (I / Alt+I) and a timeline with scrubbing, playback and keyframe jumps. Offline **walk, run and idle presets**, generated procedurally and retargeted to your rig's proportions (no Mixamo assets bundled). Multiple clips per rig. |
| **AI providers** | **Meshy**: text-to-3D and image-to-3D (meshy-7.1, meshy-6, meshy-6-lite), auto-rig, and animation library. A **custom endpoint** provider can be templated to any async HTTP 3D API. Providers sit behind a pluggable `AIProvider` interface (`electron/ai/provider.ts`). Each provider's base URL is editable. Results are imported automatically. |
| **API keys** | Entered in Settings and encrypted with Electron `safeStorage` (Windows DPAPI) in `%APPDATA%/RigForge/keys.json`. Only the last 4 characters are ever shown. Keys stay in the main process and are never hard-coded or logged. |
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
| Alt+R / Alt+G | Clear pose |
| Space | Play / pause |
| ← → / ↑ ↓ | Previous/next frame / keyframe |
| F / Shift+F (Weight Paint) | Brush radius / strength (move mouse, click) |
| Ctrl+click bone (Weight Paint) | Paint that bone's group |
| Ctrl+Z / Ctrl+Shift+Z | Undo / redo |
| Ctrl+N / O / S / Shift+S | New / open / save / save as |
| Ctrl+I / Ctrl+E | Import / export GLB |
| Ctrl+, | Settings and API keys |

## Typical workflow

1. **Get a character.** Generate one in the **AI** tab (Meshy), or import one with Ctrl+I. A-pose or T-pose works best.
2. **Clean it up.** In the **Cleanup** tab, click *Clean up AI mesh*, then decimate if the mesh is heavy.
3. **Rig it.** In the **Rig** tab, click *Add humanoid rig…*, nudge the 8 markers (G, or the Move tool), then click *Fit rig + bind*.
4. **Fix weights.** Switch to Weight Paint and Ctrl+click a bone to paint its group.
5. **Animate.** In the **Animation** tab, click Walk, Run or Idle, or pose bones in Pose mode and key them with I.
6. **Export.** Press Ctrl+E to write a GLB that contains the skin and every clip.

## Adding API keys

Open **Settings** (⚙ top-right, or Ctrl+,). Under **API keys**, paste your Meshy key (it starts with `msy_`) and click **Save**, then **Test connection**.
Meshy API access needs a paid Meshy plan. Approximate costs in credits: text-to-3D about 30 (20 for the shape plus 10 for texture), image-to-3D 20–35, auto-rig 5, and 3 per animation action.
Each provider's **Base URL** can be changed, for example to point at a proxy. The **Custom endpoint** section maps any async JSON API that returns a task id and later a GLB URL.

## Building

Requirements: Node 22+ and npm. Building the Windows installer on Linux also needs Wine.

```bash
npm install
npm run build        # typecheck + renderer (Vite) + main/preload (esbuild)
npm start            # run the app
npm test             # unit tests (Vitest)
npm run smoke        # end-to-end UI test with real keyboard/mouse under Xvfb (Linux), incl. a mock Meshy API
npm run screenshots  # regenerate ./screenshots (Xvfb)
npm run dist:win     # unsigned NSIS x64 installer → release/ and dist-win/
```

The installer is **unsigned**, so Windows SmartScreen shows "Windows protected your PC". Click *More info*, then *Run anyway*.
For public distribution, sign it with an OV/IV code-signing certificate. Azure Trusted Signing isn't open to UK individuals.

## Auto-update: off in this private build

While the GitHub repo is private for testing, v0.1.0 ships **without auto-update**: `publish: null` in `electron-builder.yml`, no `latest.yml`, and `AUTO_UPDATE_ENABLED = false`.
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
4. Make the repo public: `gh repo edit bentheclanker/rigforge --visibility public --accept-visibility-change-consequences`.
5. Bump `version` in `package.json`, then build with `npx electron-builder --win nsis --x64 --publish never`.
6. Create a GitHub Release whose tag matches the version (for example `v0.2.0`). Upload **both** `release/RigForge-Setup-<version>-x64.exe` **and** `release/latest.yml`, for example `gh release create v0.2.0 release/RigForge-Setup-0.2.0-x64.exe release/latest.yml`.
7. Installed copies check that release feed on startup and offer the update. Code-sign the installer (see above) so updates install without SmartScreen prompts.

## Project layout

```
electron/        main process: windows, IPC, key vault, settings, AI job runner, providers (meshy, custom), updater (off)
shared/          types shared by main + renderer, build flags
src/core/        PolyMesh (n-gon mesh), mesh operators, decimation, scene objects
src/rig/         humanoid template, auto-weights (+ worker), animation clips, walk/run/idle presets, mannequin
src/io/          import (GLB/glTF/FBX/OBJ/STL), GLB export, .rigforge projects
src/editor/      editor state, undo, viewport (picking, transforms, brush), overlays
src/ui/          menus, panels, timeline, settings, AI panel, hotkeys
tests/           unit tests;  scripts/ smoke test, screenshots, build helpers
```

## Known limitations (v0.1.0)

- The Meshy client is tested against mocked HTTP (unit tests plus the end-to-end smoke test). It hasn't been run against the live Meshy API with a real key yet.
- Windows behaviour has been checked by building the installer, not by running it on real Windows hardware. Development and testing ran on Linux under Xvfb with software WebGL.
- Auto-weights approximate Blender's bone heat. Expect touch-ups around shoulders, hips and loose clothing.
- Presets need Mixamo bone names (the template, or Mixamo/Meshy rigs). Custom skeletons animate only with keyframes.
- FBX is import-only. Export is GLB.
- Edit-mode operators are a core set: no loop cut, bevel, knife or proportional editing yet.
