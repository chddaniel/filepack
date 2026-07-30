import { randomBytes } from "node:crypto";

export function createCapability(
  ...registries: readonly ReadonlyMap<string, unknown>[]
): string {
  while (true) {
    const capability = randomBytes(32).toString("base64url");
    if (registries.every((registry) => !registry.has(capability))) {
      return capability;
    }
  }
}
