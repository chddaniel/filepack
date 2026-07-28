/** One runner-neutral adapter contract assertion. */
export interface AdapterContractCase {
  /** Stable human-readable behavior under test. */
  readonly name: string;
  /** Executes the contract assertion and throws when the adapter violates it. */
  readonly run: () => Promise<void>;
}

/** Throws a contract assertion error when a condition is false. */
export function assertContract(
  condition: unknown,
  message: string,
): asserts condition {
  if (!condition) {
    throw new Error(`Adapter contract violation: ${message}`);
  }
}

/** Asserts that an adapter operation rejects. */
export async function assertContractRejects(
  operation: Promise<unknown>,
  message: string,
): Promise<void> {
  try {
    await operation;
  } catch {
    return;
  }
  throw new Error(`Adapter contract violation: ${message}`);
}
