// The plugin is plain JavaScript with no dependencies, so building it is a version check and a copy.
// The release's main.js is byte for byte src/main.js.
import { copyFileSync, readFileSync } from 'node:fs';

const version = (file) => JSON.parse(readFileSync(file, 'utf8')).version;
if (version('package.json') !== version('manifest.json')) throw new Error('package.json and manifest.json have different versions.');

copyFileSync('src/main.js', 'main.js');
console.log(`Built main.js ${version('manifest.json')}`);
