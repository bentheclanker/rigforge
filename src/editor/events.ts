export type Listener<T> = (payload: T) => void;

export class Emitter<Events extends Record<string, unknown>> {
  private map = new Map<keyof Events, Set<Listener<any>>>();
  on<K extends keyof Events>(k: K, fn: Listener<Events[K]>) {
    let s = this.map.get(k);
    if (!s) this.map.set(k, (s = new Set()));
    s.add(fn);
    return () => s!.delete(fn);
  }
  emit<K extends keyof Events>(k: K, payload: Events[K]) {
    this.map.get(k)?.forEach((fn) => {
      try {
        fn(payload);
      } catch (e) {
        console.warn("listener failed", e);
      }
    });
  }
}
