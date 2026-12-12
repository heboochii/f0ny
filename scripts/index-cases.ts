import { readdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const directory = resolve('data/cases');
const files = (await readdir(directory)).filter((file) => file.endsWith('.json') && file !== 'index.json').sort();
const cases = await Promise.all(files.map(async (file) => JSON.parse(await readFile(resolve(directory, file), 'utf8'))));
await writeFile(resolve(directory, 'index.json'), `${JSON.stringify(cases, null, 2)}\n`);
