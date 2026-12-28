// Minimal valid module with i32.const 0, i8x16.splat and drop.
// The offline installer uses the same bytes to choose its cached engine.
export const simdProbe = [
  0, 97, 115, 109, 1, 0, 0, 0,
  1, 4, 1, 96, 0, 0, 3, 2, 1, 0,
  10, 9, 1, 7, 0, 65, 0, 253, 15, 26, 11,
];

export function engineAssets(version?: string) {
  const variant = WebAssembly.validate(new Uint8Array(simdProbe)) ? '' : '-scalar';
  const suffix = version ? '-' + version : '';
  return {
    script: '/engine/archive-engine' + suffix + '.js',
    locateFile: (name: string) => name.endsWith('.wasm')
      ? '/engine/archive_engine' + variant + suffix + '.wasm'
      : '/engine/' + name,
  };
}
