// Make the compiled entry point executable so `npx` / `npm link` can run it directly.
import { chmodSync } from 'node:fs';

chmodSync(new URL('../dist/index.js', import.meta.url), 0o755);
