#!/bin/bash
cd /workspace/rigforge && node scripts/build-electron.mjs --harness >/dev/null 2>&1 && timeout ${T:-300} xvfb-run -a -s "-screen 0 1280x720x24" node_modules/.bin/electron scripts/vg-harness/main.cjs "$1" 2>&1 | rg -v "dbus|Fontconfig|libva|viz_main|gpu_init|ERROR:bus|sandbox|gpu_device.cc" | cut -c1-1500 | head -${N:-60}
