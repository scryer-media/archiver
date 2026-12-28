// Keep the normal synchronous ABI for all other consumers of this module.
// Wrap the named syscalls before Emscripten builds its minified import table.
if (Module['wrapInput']) {
  const wrapRead = Module['wrapInput'];
  _fd_read = wrapRead(_fd_read, false);
  _fd_pread = wrapRead(_fd_pread, true);
}
if (Module['wrapDirectOutput']) {
  const wrap = Module['wrapDirectOutput'];
  _fd_write = wrap(_fd_write, 29);
  _fd_pwrite = wrap(_fd_pwrite, 29);
  _fd_close = wrap(_fd_close, 29);
  // POSIX syscalls return negative errno, unlike WASI's fd_* imports.
  ___syscall_openat = wrap(___syscall_openat, -29);
  ___syscall_mkdirat = wrap(___syscall_mkdirat, -29);
  ___syscall_ftruncate64 = wrap(___syscall_ftruncate64, -29);
  ___syscall_unlinkat = wrap(___syscall_unlinkat, -29);
}
