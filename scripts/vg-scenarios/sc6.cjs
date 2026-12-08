module.exports = async ({ call, shot, log }) => {
  log("init", await call("init", 0, true));
  const a = await call("load", "/workspace/rigforge-data/out/xyzrgb_dragon.rfvg");
  await call("grid", 0, 16, 260, 0.3);
  await call("camera", [0, 60, 16 * 130 + 300], [0, 0, 0], 0.9, 0.5);
  for (const [v, n] of [[0, "lit"], [3, "lod"]]) {
    await call("settings", { debugView: v });
    const r = await call("frames", 3);
    log("fallback", n, JSON.stringify({ tris: r.stats.trianglesHW, vis: r.stats.instancesVisible, culled: r.stats.instancesFrustumCulled, wall: r.wallMsPerFrame }));
    await shot(`/tmp/vgshots/fallback-${n}.png`);
  }
};
