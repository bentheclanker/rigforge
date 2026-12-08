import type { RigForgeBridge } from "../shared/bridge";
declare global {
  const __APP_VERSION__: string;
  interface Window {
    rf: RigForgeBridge;
    __rf: any;
  }
}
export {};

