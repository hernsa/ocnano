import { spawn } from "node:child_process"
import { chmod, lstat } from "node:fs/promises"
import path from "node:path"
import { protectWindowsKeyNative } from "./key-permissions-native.js"
// chmod does not restrict the Windows DACL. Use the current token's SID so that localized
// account names and domain-qualified users work, then verify the applied policy.
const restrictWindowsKey = `
$ErrorActionPreference = 'Stop'
$file = [System.IO.FileInfo]::new($env:OCNANO_KEY_ACL_TARGET)
if (($file.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
  throw 'The credential key must not be a reparse point'
}
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$system = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-18')
$access = [System.Security.AccessControl.AccessControlType]::Allow
$rights = [System.Security.AccessControl.FileSystemRights]::FullControl
$section = [System.Security.AccessControl.AccessControlSections]::Access
$principals = @($user.Value, $system.Value | Select-Object -Unique)

function Test-KeyAcl($candidate) {
  if (-not $candidate.AreAccessRulesProtected) { return $false }
  $rules = @($candidate.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
  if ($rules.Count -ne $principals.Count) { return $false }
  foreach ($principal in $principals) {
    $matching = @($rules | Where-Object { $_.IdentityReference.Value -eq $principal })
    if ($matching.Count -ne 1 -or $matching[0].IsInherited -or
        $matching[0].AccessControlType -ne $access -or $matching[0].FileSystemRights -ne $rights) {
      return $false
    }
  }
  return $true
}

if (Test-KeyAcl ($file.GetAccessControl($section))) { return }
$acl = [System.Security.AccessControl.FileSecurity]::new()
$acl.SetAccessRuleProtection($true, $false)
foreach ($principal in $principals) {
  $sid = [System.Security.Principal.SecurityIdentifier]::new($principal)
  $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid, $rights, $access))
}
$file.SetAccessControl($acl)
if (-not (Test-KeyAcl ($file.GetAccessControl($section)))) {
  throw 'The credential key access rules could not be verified'
}
`

export async function protectCredentialKey(filename: string) {
  if (!(await lstat(filename)).isFile()) throw new Error("The credential key must be a regular file")
  if (process.platform !== "win32") return chmod(filename, 0o600)
  const systemRoot = process.env.SystemRoot
  if (!systemRoot) throw new Error("SystemRoot is required to protect the Windows credential key")
  try {
    await protectWindowsKeyNative(filename, systemRoot, true)
    return
  } catch {
    // The native path only accepts the exact protected policy. The legacy implementation
    // can repair uncommon ACLs, but must also verify the policy before the file is used.
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", restrictWindowsKey],
      {
        env: {
          SystemRoot: systemRoot,
          WINDIR: systemRoot,
          USERPROFILE: process.env.USERPROFILE,
          LOCALAPPDATA: process.env.LOCALAPPDATA,
          APPDATA: process.env.APPDATA,
          TEMP: process.env.TEMP,
          TMP: process.env.TMP,
          OCNANO_KEY_ACL_TARGET: filename,
        },
        windowsHide: true,
        // The script applies and verifies policy in-process; only its exit status is needed.
        stdio: "ignore",
        signal: AbortSignal.timeout(10_000),
      },
    )
    child.once("error", reject)
    child.once("exit", (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error("Windows key permission check did not complete: " + (signal ?? code)))
    })
  }).catch((cause: unknown) => {
    throw new Error("Could not protect the Windows credential key", { cause })
  })
}
