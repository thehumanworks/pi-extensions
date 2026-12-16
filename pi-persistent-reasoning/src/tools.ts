export const CLOCK = "persistent_clock";
export const CHECKPOINT = "persistent_checkpoint";
export const CHECK = "persistent_check";

// Internal receipts must never displace external evidence or authorize another check.
export function isControlTool(name: string) {
  return name === CLOCK || name === CHECKPOINT || name === CHECK;
}
