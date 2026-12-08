module.exports = async ({ call, shot, log }) => {
  log("init", await call("init", 256));
  const a = await call("load", "/workspace/rigforge-data/out/xyzrgb_dragon.rfvg");
  const s = a.header.sphere;
  await call("instances", [{ asset: 0, x: -s.x, y: -s.y, z: -s.z }]);
  for (const [eye, name] of [[[s.r * 0.3, s.r * 0.25, s.r * 1.9], "mid"], [[s.r * 0.1, s.r * 0.05, s.r * 0.6], "close"], [[s.r * 3, s.r, s.r * 12], "far"]]) {
    await call("camera", eye, [0, 0, 0]);
    await call("settings", { frustum: false, occlusion: false });
    await call("settle", 200);
    const g = (await call("frames", 1)).stats;
    const c = await call("cpuSelect", 1, [-s.x, -s.y, -s.z]);
    log(name, "GPU lod-pass clusters", g.clustersTested - g.clustersLodRejected, "tris", g.trianglesHW + g.trianglesSW, "| CPU", c.clusters, "tris", c.triangles, "cpuRequests", c.requests);
  }
};
