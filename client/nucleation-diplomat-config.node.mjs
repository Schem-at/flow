import path from 'node:path';
import { fileURLToPath } from 'node:url';

export default {
  wasm_path: path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../vendor/nucleation/nucleation.wasm',
  ),
};
