// Bun reads JSC options before executing the entry module. The desktop's
// backend-only default must not disable JIT in Bun commands run by coding tools.
if (process.env.OCNANO_BACKEND_NO_JIT === "1") {
  if (process.env.BUN_JSC_useJIT === "false") delete process.env.BUN_JSC_useJIT
  delete process.env.OCNANO_BACKEND_NO_JIT
}
