// A deliberately asynchronous sink, including a failed second write.
// `entries` holds every file that exists in the folder, committed or not:
// creating a handle makes an empty file at once, as the browser does.
export function createTestDirectory(mode) {
  const stats = {writes: 0, active: 0, peak: 0, aborted: 0, removed: 0, files: new Map(), entries: new Set()};
  function directory(prefix) {
    return {
      async getDirectoryHandle(name, options) {
        if (!options?.create) throw new DOMException('Missing', 'NotFoundError');
        return directory(prefix + name + '/');
      },
      async removeEntry(name) {
        if (!stats.entries.delete(prefix + name)) throw new DOMException('Missing', 'NotFoundError');
        stats.removed++;
      },
      async getFileHandle(name, options) {
        if (!options?.create && mode !== 'existing' && !stats.entries.has(prefix + name)) throw new DOMException('Missing', 'NotFoundError');
        if (options?.create) stats.entries.add(prefix + name);
        return {async createWritable() {
          let position = 0;
          const parts = [];
          return {
            async seek(offset) { position = offset; },
            async write(bytes) {
              stats.peak = Math.max(stats.peak, ++stats.active);
              try {
                await new Promise(resolve => setTimeout(resolve, 1));
                if (++stats.writes === 2 && mode === 'reject') throw Error('disk full');
                parts.push({position, bytes: bytes.slice()});
                position += bytes.length;
              } finally { stats.active--; }
            },
            async truncate() {},
            async close() {
              if (stats.active) throw Error('commit overtook a pending write');
              if (mode === 'commit') throw Error('commit failed');
              stats.files.set(prefix + name, parts);
            },
            async abort() { stats.aborted++; },
          };
        }};
      }
    };
  }
  return {directory: directory(''), stats};
}
