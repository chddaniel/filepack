import { FilepackError } from "@filepack/core";

interface ObjectCoordinator {
  generation: number;
  reservations: number;
  pending: number;
  tail: Promise<void>;
}

export interface PublicationReservation {
  readonly key: string;
  readonly coordinator: ObjectCoordinator;
  readonly generation: number;
}

export const activeTransferPaths = new Set<string>();
const objectCoordinators = new Map<string, ObjectCoordinator>();

export async function reservePublication(
  key: string,
): Promise<PublicationReservation> {
  return withObjectCoordinator(key, (coordinator) => {
    coordinator.reservations += 1;
    return {
      key,
      coordinator,
      generation: coordinator.generation,
    };
  });
}

export async function publishObject(
  reservation: PublicationReservation,
  publish: () => Promise<void>,
): Promise<void> {
  await withObjectCoordinator(reservation.key, async (coordinator) => {
    if (
      coordinator !== reservation.coordinator ||
      coordinator.generation !== reservation.generation
    ) {
      throw new FilepackError("UPLOAD_CONFLICT");
    }
    await publish();
    coordinator.generation += 1;
  });
}

export async function releasePublication(
  reservation: PublicationReservation,
): Promise<void> {
  await withObjectCoordinator(reservation.key, (coordinator) => {
    if (coordinator === reservation.coordinator) {
      coordinator.reservations -= 1;
    }
  });
}

export async function withObjectCoordinator<T>(
  key: string,
  operation: (coordinator: ObjectCoordinator) => T | Promise<T>,
): Promise<T> {
  let coordinator = objectCoordinators.get(key);
  if (coordinator === undefined) {
    coordinator = {
      generation: 0,
      reservations: 0,
      pending: 0,
      tail: Promise.resolve(),
    };
    objectCoordinators.set(key, coordinator);
  }

  coordinator.pending += 1;
  const previous = coordinator.tail;
  let release: (() => void) | undefined;
  coordinator.tail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await operation(coordinator);
  } finally {
    coordinator.pending -= 1;
    release?.();
    if (
      coordinator.pending === 0 &&
      coordinator.reservations === 0 &&
      objectCoordinators.get(key) === coordinator
    ) {
      objectCoordinators.delete(key);
    }
  }
}
