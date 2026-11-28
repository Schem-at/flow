// URLs for optional feature-split WASM modules built via NUCLEATION_WASM_SPLIT=1.
// Pass any of these to diplomat.config.mjs (or a dedicated Web Worker) to load
// only the domain you need on initial page load.
export const WASM_VARIANTS = {
  full: new URL("./nucleation.wasm", import.meta.url),
  core: new URL("./variants/nucleation-core.wasm", import.meta.url),
  viewer: new URL("./variants/nucleation-viewer.wasm", import.meta.url),
  sim: new URL("./variants/nucleation-sim.wasm", import.meta.url),
  voxelize: new URL("./variants/nucleation-voxelize.wasm", import.meta.url),
};
