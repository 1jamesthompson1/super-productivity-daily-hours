'use strict';

const fs = require('fs');
const path = require('path');

const here = __dirname;
const read = (name) => fs.readFileSync(path.join(here, name), 'utf8');

const statsSource = read('src/stats.js').replace(/^'use strict';\s*/, '');
const mainSource = read('src/main.js')
  .replace(/^'use strict';\s*/, '')
  .replace(/^const stats = require\('\.\/stats\.js'\);\s*$/m, '');

const bundle = `'use strict';

const stats = (() => {
  const module = { exports: {} };
  const exports = module.exports;
${statsSource}
  return module.exports;
})();

${mainSource}`;

fs.writeFileSync(path.join(here, 'main.js'), bundle, 'utf8');
console.log(`Wrote main.js (${bundle.length} bytes)`);

const target = process.argv[2];
if (target) {
  fs.mkdirSync(target, { recursive: true });
  for (const name of ['main.js', 'manifest.json', 'versions.json']) {
    fs.copyFileSync(path.join(here, name), path.join(target, name));
  }
  console.log(`Installed plugin files into ${target}`);
}
