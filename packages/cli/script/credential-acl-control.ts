import { spawn } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { protectWindowsKeyNative } from "../../core/src/credential/key-permissions-native.js"

async function main() {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "ocnano-acl-control-"))
  const started = performance.now()
  const timer = setTimeout(() => {
    console.error("ACL control exceeded 15 seconds")
    process.exitCode = 1
  }, 15_000)
  try {
    if (process.env.OCNANO_ACL_CONTROL_MODE === "baseline-shell") {
      const systemRoot = process.env.SystemRoot!
      await new Promise<void>((resolve, reject) => {
        const subprocess = spawn(
          path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
          ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "exit 0"],
          { env: { SystemRoot: systemRoot }, stdio: "ignore", windowsHide: true, signal: AbortSignal.timeout(10_000) },
        )
        subprocess.once("error", reject)
        subprocess.once("exit", (code) => (code === 0 ? resolve() : reject(new Error("Cold shell exited unsuccessfully"))))
      })
      console.log("Cold shell started and exited (ms):", Math.round(performance.now() - started))
      return
    }
    process.env.HOME = scratch
    process.env.USERPROFILE = scratch
    const filename = path.join(scratch, "empty-fixture")
    await writeFile(filename, "", { flag: "wx" })
    for (const label of ["apply", "recheck"]) {
      const mark = performance.now()
      console.log("Starting:", label)
      await protectWindowsKeyNative(filename, process.env.SystemRoot!)
      console.log("Finished:", label, Math.round(performance.now() - mark), "ms")
      if (label === "apply") await writeFile(filename, Buffer.alloc(32), { flush: true })
    }
  } finally {
    clearTimeout(timer)
    await rm(scratch, { recursive: true, force: true })
  }
}

main().catch((cause) => {
  console.error(cause instanceof Error ? cause.message : "ACL control failed")
  process.exitCode = 1
})
