// Runs before `npm pack` / `npm publish`: puts what the npm package needs next to it.
// - README.md and LICENSE, which live at the repo root.
// - editor/, the browser editor's built files (from packages/firerow-editor), served by `edit --web`.
import { execSync } from 'node:child_process';
import fs from 'node:fs';

const here = (p) => new URL(p, import.meta.url);
for (const f of ['README.md', 'LICENSE']) fs.copyFileSync(here(`../../../${f}`), here(`../${f}`));

execSync('npm run build', { cwd: here('../../firerow-editor/'), stdio: 'inherit' });
fs.rmSync(here('../editor'), { recursive: true, force: true });
fs.cpSync(here('../../firerow-editor/dist'), here('../editor'), { recursive: true });
