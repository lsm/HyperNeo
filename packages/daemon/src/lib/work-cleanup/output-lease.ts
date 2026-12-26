let starting = 0;
let removal: Promise<void> | undefined;

export async function withWorkerStart<T>(start: () => Promise<T>): Promise<T> {
  starting++;
  try {
    await removal;
    return await start();
  } finally {
    starting--;
  }
}

export function tryOutputRemoval() {
  if (starting || removal) return;
  const lease = Promise.withResolvers<void>();
  removal = lease.promise;
  return () => {
    removal = undefined;
    lease.resolve();
  };
}
