module.exports = async ({ call, shot, log }) => {
  // small pool (64 slots, ~12 MB) + close-ups of different parts of the dragon: forces LRU eviction
  log("init", await call("init", 12));
  const a = await call("load", "/workspace/rigforge-data/out/xyzrgb_dragon.rfvg");
  const s = a.header.sphere;
  await call("instances", [{ asset: 0, x: -s.x, y: -s.y, z: -s.z }]);
  const spots = [[-80, 10, 0], [70, 20, 0], [0, -20, 10], [-40, 30, -10], [60, -10, 20]];
  const rows = [];
  for (let k = 0; k < 10; k++) {
    const p = spots[k % spots.length];
    await call("camera", [p[0] + 15, p[1] + 10, p[2] + 35], p, 0.9, 0.05);
    const st = await call("settle", 80);
    rows.push({ k, frames: st.frames, resident: st.stream.resident, loaded: st.stream.loadedTotal, evicted: st.stream.evictedTotal, budgetFull: st.stream.budgetFull, tris: st.stats.trianglesHW + st.stats.trianglesSW });
  }
  log("eviction flythrough", JSON.stringify(rows));
  await call("settings", { debugView: 6 });
  await call("frames", 2);
  await shot("/tmp/vgshots/smallpool-residency.png");
};
