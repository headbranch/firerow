// Copy the page and its styles next to the compiled scripts in dist/.
import fs from 'node:fs';

for (const f of ['index.html', 'styles.css']) fs.copyFileSync(new URL(`../src/${f}`, import.meta.url), new URL(`../dist/${f}`, import.meta.url));
