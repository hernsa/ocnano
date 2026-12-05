import { execFile } from "node:child_process"
import { lstat, mkdtemp, readFile, rm, rmdir } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"

const run = promisify(execFile)
const systemSid = "S-1-5-18"

function exactPolicy(descriptor: string, userSid: string, localAdministrator: boolean) {
  const header = /^D:((?:P|AI|AR)+)/.exec(descriptor)
  if (!header?.[1].includes("P")) return false
  const entries = descriptor.slice(header[0].length)
  const aces = [...entries.matchAll(/\(A;;FA;;;(SY|LA|S-1-\d+(?:-\d+)+)\)/g)]
  const expected = new Set([systemSid, userSid])
  return (
    aces.map((ace) => ace[0]).join("") === entries &&
    aces.length === expected.size &&
    aces.every((ace) => expected.delete(ace[1] === "SY" ? systemSid : ace[1] === "LA" && localAdministrator ? userSid : ace[1]!))
  )
}

/** Verify the actual DACL before any bytes are written or read by the caller. */
export async function protectWindowsKeyNative(filename: string, systemRoot: string, repair = false) {
  const file = await lstat(filename)
  if (!file.isFile()) throw new Error("The credential key must be a regular file")
  const system32 = path.join(systemRoot, "System32")
  const options = { env: { SystemRoot: systemRoot }, timeout: 3_000, windowsHide: true, maxBuffer: 16_384 }
  const { stdout } = await run(path.join(system32, "whoami.exe"), ["/user", "/fo", "csv", "/nh"], options)
  const account = /^"([^"\r\n]+)","(S-1-\d+(?:-\d+)+)"\s*$/m.exec(stdout.trim())
  const userSid = account?.[2]
  if (!userSid) throw new Error("Could not determine the Windows credential owner SID")
  // SDDL may abbreviate the local Administrator SID as LA; do not conflate domain administrators with it.
  const localAdministrator =
    /^S-1-5-21-\d+-\d+-\d+-500$/.test(userSid) &&
    account?.[1]?.split("\\")[0]?.toLowerCase() === os.hostname().toLowerCase()
  const principals = [...new Set([systemSid, userSid])]
  const scratch = await mkdtemp(path.join(os.tmpdir(), "ocnano-key-acl-"))
  const saved = path.join(scratch, "acl.txt")
  const icacls = path.join(system32, "icacls.exe")
  const read = async () => {
    await run(icacls, [filename, "/save", saved, "/L"], options)
    const [basename, descriptor, ...extra] = (await readFile(saved, "utf16le")).replace(/^\uFEFF/, "").split(/\r?\n/)
    if (basename !== path.basename(filename) || !descriptor || extra.some(Boolean))
      throw new Error("Invalid Windows credential ACL readback")
    return exactPolicy(descriptor, userSid, localAdministrator)
  }
  try {
    if (await read()) return
    if (file.size !== 0 && !repair) throw new Error("Windows credential key ACL is not the expected protected policy")

    // Remove inherited access and replace the intended principals' grants. This touches permissions only;
    // an existing key's content must not be replaced when upgrading an older profile.
    await run(icacls, [filename, "/grant:r", ...principals.map((sid) => "*" + sid + ":F"), "/inheritance:r", "/L"], options)
    if (await read()) return

    // Some Windows installations explicitly grant Administrators access on the original file.
    // Do not accept it or any other extra ACE: the readback must still match the exact two-principal policy.
    await run(icacls, [filename, "/remove:g", "*S-1-5-32-544", "/L"], options)
    if (!(await read())) throw new Error("Windows credential key ACL is not the expected protected policy")
  } finally {
    await rm(saved, { force: true })
    await rmdir(scratch)
  }
}
