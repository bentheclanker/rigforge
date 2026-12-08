// Entry for dist-electron/vg-cli.cjs (plain Node): node dist-electron/vg-cli.cjs <input> [output.rfvg]
import { runCli } from "./cli";

runCli(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(e); process.exit(1); });
