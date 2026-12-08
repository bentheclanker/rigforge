module.exports = async ({ call, shot, log }) => {
  log("init", await call("init", 384));
  const a = await call("load", "/workspace/rigforge-data/out/xyzrgb_dragon.rfvg");
  const s = a.header.sphere;
  for (const n of [32, 64]) {
    log("instances", await call("grid", 0, n, 260, 0.3));
    await call("camera", [0, 60, n * 130 + 300], [0, 0, 0], 0.9, 0.5);
    await call("settings", { frustum: true, occlusion: true, debugView: 0, freeze: false });
    const st = await call("settle", 300);
    log("settled frames", st.frames, JSON.stringify(st.stream));
    for (const [occ, fr] of [[true, true], [false, true], [false, false]]) {
      await call("settings", { occlusion: occ, frustum: fr });
      await call("frames", 2);
      const r = await call("frames", 3);
      const g = r.stats;
      log(`n=${n * n} occlusion=${occ} frustum=${fr}`, JSON.stringify({ instVis: g.instancesVisible, instFr: g.instancesFrustumCulled, instOcc: g.instancesOccluded, nodes: g.nodesVisited, tested: g.clustersTested, occCl: g.clustersOccluded, frCl: g.clustersFrustumCulled, hw: g.clustersHW, sw: g.clustersSW, post: g.clustersPostPass, trisHW: g.trianglesHW, trisSW: g.trianglesSW, gpuMs: g.gpuMs && +g.gpuMs.toFixed(1), wall: +r.wallMsPerFrame.toFixed(1), overflow: g.overflow, srcTrisTotal: g.sourceTriangles * n * n }));
    }
    await call("settings", { occlusion: true, frustum: true });
    await call("frames", 3);
    await shot(`/tmp/vgshots/grid${n}-lit.png`);
    await call("settings", { debugView: 7 }); await call("frames", 2); await shot(`/tmp/vgshots/grid${n}-instances.png`);
    await call("settings", { debugView: 3 }); await call("frames", 2); await shot(`/tmp/vgshots/grid${n}-lod.png`);
    await call("settings", { debugView: 4 }); await call("frames", 2); await shot(`/tmp/vgshots/grid${n}-hwsw.png`);
    // freeze culling, fly up: shows what the ground camera actually drew
    await call("settings", { debugView: 7, freeze: true });
    await call("frames", 1);
    await call("camera", [0, n * 260 * 0.9, n * 130 + 300], [0, 0, n * 20], 0.9, 0.5);
    await call("frames", 2);
    await shot(`/tmp/vgshots/grid${n}-frozen-topview.png`);
    await call("settings", { freeze: false });
    await call("frames", 2);
    await shot(`/tmp/vgshots/grid${n}-topview.png`);
  }
};
