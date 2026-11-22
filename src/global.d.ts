import type { RigForgeBridge } from "../shared/bridge";
declare global {
  interface Window {
    rf: RigForgeBridge;
    __rf: any;
  }
}
export {};
