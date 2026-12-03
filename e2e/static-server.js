'use strict';
// Serves the app's files for the browser tests (and for trying the app: npm run serve).
// Only the page, not the API: tracking is tested with a fake answer in the browser tests.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.woff2': 'font/woff2', '.mp3': 'audio/mpeg' };
const PUBLIC = /^\/(index\.html|css\/[\w.-]+\.css|js\/[\w.-]+\.js|vendor\/[\w.-]+\.js|vendor\/fonts\/[\w.-]+\.woff2|assets\/voice\/[\w.-]+\.mp3)$/;   // nothing else is served

function start(port = 0) {
  const server = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p === '/') p = '/index.html';
    if (!PUBLIC.test(p)) { res.statusCode = 404; return res.end('not found'); }
    fs.readFile(path.join(ROOT, p), (err, data) => {
      if (err) { res.statusCode = 404; return res.end('not found'); }
      res.setHeader('Content-Type', TYPES[path.extname(p)] || 'application/octet-stream');
      res.setHeader('Cache-Control', 'no-store');
      res.end(data);
    });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

if (require.main === module) {
  start(Number(process.env.PORT) || 8000).then((s) => console.log('App at http://127.0.0.1:' + s.address().port + '/?demo=1&track=0'));
}
module.exports = { start };
