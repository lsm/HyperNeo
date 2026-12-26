const SCHED_RR = 2;

export async function raiseMainThreadPriority(): Promise<boolean> {
  if (process.platform !== 'darwin') return false;
  try {
    const { dlopen } = await import('bun:ffi');
    const library = dlopen('/usr/lib/libSystem.B.dylib', {
      pthread_self: { args: [], returns: 'ptr' },
      sched_get_priority_max: { args: ['i32'], returns: 'i32' },
      pthread_setschedparam: { args: ['ptr', 'i32', 'ptr'], returns: 'i32' },
    });
    try {
      const { pthread_self, sched_get_priority_max, pthread_setschedparam } = library.symbols;
      const highest = new Int32Array([sched_get_priority_max(SCHED_RR), 0]);
      return pthread_setschedparam(pthread_self(), SCHED_RR, highest) === 0;
    } finally {
      library.close();
    }
  } catch {
    return false;
  }
}
