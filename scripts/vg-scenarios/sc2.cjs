module.exports = async ({ call, shot, log }) => {
  log("init", await call("init", 256));
  const a = await call("load", "/workspace/rigforge-data/out/xyzrgb_dragon.rfvg");
  const s = a.header.sphere;
  log("sphere", JSON.stringify(s));
  await call("instances", [{ asset: 0, x: -s.x, y: -s.y, z: -s.z }]);
  await call("camera", [s.r * 0.3, s.r * 0.25, s.r * 1.9], [0, 0, 0]);
  let t = Date.now();
  const r = await call("settle", 120);
  log("settle", Date.now() - t, "ms", JSON.stringify(r));
  await shot("/tmp/vgshots/dragon-lit.png");
  log(JSON.stringify((await call("frames", 3))));
  for (const [i, n] of [[1, "clusters"], [3, "lod"], [4, "hwsw"], [5, "overdraw"], [6, "residency"]]) { await call("settings", { debugView: i }); await call("frames", 2); await shot(`/tmp/vgshots/dragon-${n}.png`); }
};
