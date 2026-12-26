// Check the worker's own OS token before reading its bridge. No flag, environment variable
// or parent response is evidence that the worker is in an AppContainer.
export function windowsWorkerConfined(): boolean {
  if (process.platform !== "win32") return false;
  try {
    const { dlopen, ptr } = require("bun:ffi") as typeof import("bun:ffi");
    const kernel = dlopen("kernel32.dll", {
      GetCurrentProcess: { args: [], returns: "u64" },
      IsProcessInJob: { args: ["u64", "u64", "ptr"], returns: "i32" },
      GetProcessMitigationPolicy: { args: ["u64", "i32", "ptr", "u64"], returns: "i32" },
      CloseHandle: { args: ["u64"], returns: "i32" },
    });
    try {
      const processHandle = kernel.symbols.GetCurrentProcess();
      const job = new Uint32Array(1), children = new Uint32Array(1);
      if (!kernel.symbols.IsProcessInJob(processHandle, 0n, ptr(job)) || job[0] !== 1) return false;
      // ProcessChildProcessPolicy, NoChildProcessCreation
      if (!kernel.symbols.GetProcessMitigationPolicy(processHandle, 13, ptr(children), 4n) || (children[0]! & 1) === 0) return false;
      const adv = dlopen("advapi32.dll", {
        OpenProcessToken: { args: ["u64", "u32", "ptr"], returns: "i32" },
        GetTokenInformation: { args: ["u64", "i32", "ptr", "u32", "ptr"], returns: "i32" },
      });
      const token = new BigUint64Array(1);
      try {
        if (!adv.symbols.OpenProcessToken(processHandle, 8, ptr(token))) return false;
        const read = (kind: number) => {
          const info = new Uint32Array(16), size = new Uint32Array(1);
          if (!adv.symbols.GetTokenInformation(token[0]!, kind, ptr(info), info.byteLength, ptr(size)) || size[0]! < 4) return undefined;
          return info[0];
        };
        return read(29) === 1 && read(30) === 0; // TokenIsAppContainer and the TokenCapabilities group count
      } finally {
        if (token[0]) kernel.symbols.CloseHandle(token[0]);
        adv.close();
      }
    } finally { kernel.close(); }
  } catch { return false; }
}
