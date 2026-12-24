const USER_INTERACTIVE = 0x21;

export async function raiseMainThreadPriority(): Promise<boolean> {
  if (process.platform !== 'darwin') return false;
  try {
    const { dlopen } = await import('bun:ffi');
    const library = dlopen('/usr/lib/libSystem.B.dylib', {
      pthread_set_qos_class_self_np: { args: ['u32', 'i32'], returns: 'i32' },
    });
    try {
      return library.symbols.pthread_set_qos_class_self_np(USER_INTERACTIVE, 0) === 0;
    } finally {
      library.close();
    }
  } catch {
    return false;
  }
}
