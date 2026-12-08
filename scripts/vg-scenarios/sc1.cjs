module.exports = async ({ call, shot, log }) => {
  log("init", await call("init", 128));
  const a = await call("load", "/tmp/bunny.rfvg");
  log("loaded", JSON.stringify(a.header.sphere), a.header.pageCount);
  const s = a.header.sphere;
  await call("instances", [{ asset: 0, x: -s.x, y: -s.y, z: -s.z }]);
  await call("camera", [0, 0, s.r * 2.6], [0, 0, 0]);
  const r = await call("settle", 50);
  log("settle", JSON.stringify(r));
  await shot("/tmp/vgshots/bunny-lit.png"); log(JSON.stringify((await call("frames", 1)).stats));
  for (const [i, n] of [[1, "clusters"], [3, "lod"], [4, "hwsw"]]) { await call("settings", { debugView: i }); await call("frames", 2); await shot(`/tmp/vgshots/bunny-${n}.png`); }
};
