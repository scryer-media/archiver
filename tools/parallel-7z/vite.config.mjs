// Serve the generated module untouched so pthreads can import it again by URL.
export default {
  publicDir: '.cache/parallel-7z/runtime',
  server: {
    host: '127.0.0.1',
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
  },
};
