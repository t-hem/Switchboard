// bridge-v1: the session runs under a Harness Bridge adapter. Its deliveries are forwarded by the
// task controller to the worker's POST /sessions/:id/deliveries. Earlier values (pi-v1, codex-v1,
// vibe-v1, claude-v1) named in-harness adapters that were removed with Harness Bridge 1.0.
export const deliveryAdapters = ["bridge-v1"] as const;
export type DeliveryAdapter = typeof deliveryAdapters[number];
export function isDeliveryAdapter(value: unknown): value is DeliveryAdapter {
  return deliveryAdapters.some(adapter => value === adapter);
}
