// Headless VG harness: electron scripts/vg-harness/main.cjs <scenario.cjs> (runs under xvfb with SwiftShader WebGPU).
const { app, BrowserWindow } = require("electron");
const path = require("path");
const fs = require("fs");
app.commandLine.appendSwitch("enable-unsafe-webgpu");
app.commandLine.appendSwitch("enable-features", "Vulkan");
app.commandLine.appendSwitch("use-vulkan", "swiftshader");
app.commandLine.appendSwitch("use-webgpu-adapter", "swiftshader");
app.commandLine.appendSwitch("disable-gpu-sandbox");
app.whenReady().then(async () => {
  setTimeout(() => { console.log("[vg] TIMEOUT"); app.exit(4); }, +(process.env.VG_TIMEOUT || 240000));
  const scenario = require(path.resolve(process.argv[process.argv.length - 1]));
  const w = new BrowserWindow({ show: true, width: 1280, height: 720, useContentSize: true, webPreferences: { nodeIntegration: true, contextIsolation: false, backgroundThrottling: false } });
  w.webContents.on("console-message", (e) => {
    const m = e.message ?? e;
    if (/error|warn/i.test(String(e.level)) || /error/i.test(String(m))) {
      console.log("[page]", String(m).slice(0, 1500));
      if (/WebGPU error|WGSL/.test(String(m)) && !process.env.VG_KEEP_GOING) { console.log("[vg] aborting on GPU error"); app.exit(3); }
    }
  });
  await w.loadFile(path.join(__dirname, "index.html"));
  const js = (code) => w.webContents.executeJavaScript(code);
  const call = (fn, ...args) => js(`VG.${fn}(...${JSON.stringify(args)})`);
  const shot = async (file) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const img = await w.webContents.capturePage();
    fs.writeFileSync(file, img.toPNG());
  };
  try {
    await scenario({ call, js, shot, log: (...a) => console.log("[vg]", ...a) });
  } catch (e) {
    console.log("[vg] SCENARIO FAILED", e && e.stack || e);
    process.exitCode = 1;
  }
  app.quit();
});
