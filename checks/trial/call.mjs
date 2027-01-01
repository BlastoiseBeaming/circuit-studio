// Call one Circuit Studio tool through the trial rig (rig.mjs), as an MCP client would.
//
//   node call.mjs <tool> ['<arguments as JSON>']   e.g.  node call.mjs get_board
//                                                        node call.mjs look_at_board '{"x":10,"y":10,"radius":6}'
//   node call.mjs <tool> @file.json                arguments read from a file
//   node call.mjs --wait                           the answer of a call that was still running
//   node call.mjs --tools                          every tool with its description and parameters
//   node call.mjs --instructions                   what the server tells an assistant about itself
//
// A call that takes longer than 100 s comes back as "still running": --wait gets its answer. An answer of
// more than 24 000 characters is written to a file under TRIAL_DIR/out and the file is named.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const req = (method, path, data) => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port: 5192, path, method, headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {} }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
  });
  r.on('error', reject);
  r.end(data);
});

const OUT = pathToFileURL(path.join(path.resolve(process.env.TRIAL_DIR ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'node_modules', '.cache', 'trial')), 'out') + path.sep);
const show = (r) => {
  if (r.rig) { console.log(`[rig] ${r.rig}`); return; }
  const text = r.isError ? `[the tool answered with an error]\n${r.text}` : r.text;
  // A long answer would be cut off on the way: all of it goes into a file, as an MCP client does it.
  if (text.length > 24_000) {
    const file = new URL(`${String(r.n).padStart(3, '0')}-${r.name}.txt`, OUT);
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(file, text);
    console.log(`[rig] The answer of ${r.name} is ${text.length} characters, too long to show here. All of it is in this file: read it (in parts if need be).\n${fileURLToPath(file)}\nIt begins:\n${text.slice(0, 1200)}`);
    return;
  }
  console.log(text);
};

const [what, raw] = process.argv.slice(2);
try {
  if (!what || what === '--help') {
    console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n'));
  } else if (what === '--wait') {
    show(await req('GET', '/wait'));
  } else if (what === '--instructions') {
    console.log((await req('GET', '/info')).instructions);
  } else if (what === '--tools') {
    for (const t of (await req('GET', '/info')).tools) {
      console.log(`## ${t.name}\n${t.description}`);
      const props = t.inputSchema?.properties ?? {};
      const need = new Set(t.inputSchema?.required ?? []);
      for (const [k, v] of Object.entries(props)) {
        const { description, ...rest } = v;
        console.log(`  - ${k}${need.has(k) ? ' (required)' : ''}: ${JSON.stringify(rest)}${description ? ` ${description}` : ''}`);
      }
      console.log('');
    }
  } else {
    let args = {};
    if (raw) {
      const text = raw.startsWith('@') ? fs.readFileSync(raw.slice(1), 'utf8') : raw;
      try {
        args = JSON.parse(text);
      } catch (e) {
        console.log(`[rig] The arguments are not JSON (${e.message}). Put them in single quotes, or in a file and give @file.`);
        process.exit(2);
      }
    }
    show(await req('POST', '/call', JSON.stringify({ name: what, arguments: args })));
  }
} catch (e) {
  console.log(`[rig] The trial rig does not answer (${e.message}). Stop and say so in your report.`);
  process.exit(1);
}
