/* bundle: put the web page and all its code in one file, which works without a web
   server.

   usage: node web/bundle.js > minposixfs.html */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const modules = new Map<string, string>();      // the code, by pathname

/* Add a module, and then everything it needs, with their real pathnames. */
function add(path: string): void {
  const needed: string[] = [],
        code = readFileSync(path, 'utf8').replace(/require\("(.*?)"\)/g, (_: string, name: string): string => {
          needed.push(join(dirname(path), `${name}.js`));
          return `require("${needed[needed.length - 1]}")`;
        });

  modules.set(path, code);
  for (const other of needed) {
    if (!modules.has(other)) add(other);
  }
}

function hash(text: string): string {
  return `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
}

add('web/page.js');
const functions = [...modules].map(([path, code]: [string, string]): string =>
        `"${path}": function (exports, require) {\n${code}}`),
      script = `
const modules = {
${functions.join(',\n')}
};

const loaded = {};

function load(path) {
  if (!loaded[path]) modules[path](loaded[path] = {}, load);
  return loaded[path];
}

load("web/page.js");
`,
      page = readFileSync('web/page.html', 'utf8'),
      [, style] = /<style>([^]*)<\/style>/.exec(page)!;

/* The page's policy only lets it run this script, and not use the network. */
process.stdout.write(page
  .replace('STYLE_HASH', hash(style))
  .replace('SCRIPT_HASH', hash(script))
  .replace('SCRIPT', (): string => script));
