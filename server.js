const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const nodemailer = require('nodemailer');

// Load .env from workspace root (never hardcode credentials)
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) {
      const k = trimmed.slice(0, eq).trim();
      const v = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
      if (!(k in process.env)) process.env[k] = v;
    }
  }
}

const PORT = Number(process.env.PORT) || 3005;
const ROOT_DIR = __dirname;
const FABLE_DIR = path.join(ROOT_DIR, 'websitefactory.cartier.com', 'akamai-storage', 'videos', 'intothewild', 'fable');
const CARTIER_DIR = path.join(ROOT_DIR, 'www.cartier.com');
const INDEX_FILE = path.join(ROOT_DIR, 'index.html');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.otf': 'font/otf',
  '.ttf': 'font/ttf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.wasm': 'application/wasm',
  '.ktx2': 'image/ktx2',
  '.basis': 'application/octet-stream',
  '.hdr': 'application/octet-stream',
  '.exr': 'application/octet-stream',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8'
};

function getMimeType(filePath) {
  const clean = filePath.split('?')[0];
  const ext = path.extname(clean).toLowerCase();
  return MIME_TYPES[ext] || 'application/octet-stream';
}

function safeResolve(baseDir, relPath) {
  const cleanRel = relPath.replace(/^\/+/, '');
  const resolved = path.resolve(baseDir, cleanRel);
  const baseWithSep = baseDir.endsWith(path.sep) ? baseDir : baseDir + path.sep;
  if (resolved !== baseDir && !resolved.startsWith(baseWithSep)) {
    return null;
  }
  return resolved;
}

function serveLocalFile(req, res, filePath) {
  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    const mimeType = getMimeType(filePath);
    const total = stats.size;
    const range = req.headers.range;

    const baseHeaders = {
      'Content-Type': mimeType,
      'Access-Control-Allow-Origin': '*',
      'Accept-Ranges': 'bytes'
    };

    if (req.method === 'HEAD') {
      res.writeHead(200, { ...baseHeaders, 'Content-Length': total });
      res.end();
      return;
    }

    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!match) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        res.end();
        return;
      }

      const start = match[1] === '' ? 0 : parseInt(match[1], 10);
      const end = match[2] === '' ? total - 1 : Math.min(parseInt(match[2], 10), total - 1);

      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= total) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        res.end();
        return;
      }

      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Content-Length': end - start + 1
      });
      fs.createReadStream(filePath, { start, end }).pipe(res);
      return;
    }

    res.writeHead(200, {
      ...baseHeaders,
      'Content-Length': total
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

function proxyRemote(req, res, targetUrl, cacheFilePath, redirectsLeft = 3) {
  const reqHeaders = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Accept': req.headers['accept'] || '*/*',
    'Referer': 'https://www.cartier.com/',
    'Origin': 'https://www.cartier.com'
  };
  if (req.headers.range) {
    reqHeaders['Range'] = req.headers.range;
  }

  const client = targetUrl.startsWith('https://') ? https : http;
  const upstreamReq = client.request(
    targetUrl,
    {
      method: req.method === 'HEAD' ? 'HEAD' : 'GET',
      headers: reqHeaders,
      timeout: 30000
    },
    (upstreamRes) => {
      const status = upstreamRes.statusCode || 502;

      if ([301, 302, 307, 308].includes(status) && upstreamRes.headers.location && redirectsLeft > 0) {
        upstreamRes.resume();
        const nextUrl = new URL(upstreamRes.headers.location, targetUrl).toString();
        proxyRemote(req, res, nextUrl, cacheFilePath, redirectsLeft - 1);
        return;
      }

      if (status < 200 || status >= 400) {
        upstreamRes.resume();
        res.writeHead(404, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Access-Control-Allow-Origin': '*'
        });
        res.end('Not Found');
        return;
      }

      const guessedMime = getMimeType(targetUrl);
      const upstreamMime = upstreamRes.headers['content-type'];
      const contentType =
        !upstreamMime || upstreamMime.startsWith('text/plain') || upstreamMime === 'application/octet-stream'
          ? guessedMime
          : upstreamMime;

      const headers = {
        'Content-Type': contentType,
        'Access-Control-Allow-Origin': '*'
      };
      if (upstreamRes.headers['content-length']) {
        headers['Content-Length'] = upstreamRes.headers['content-length'];
      }
      if (upstreamRes.headers['content-range']) {
        headers['Content-Range'] = upstreamRes.headers['content-range'];
      }
      if (upstreamRes.headers['accept-ranges']) {
        headers['Accept-Ranges'] = upstreamRes.headers['accept-ranges'];
      }

      res.writeHead(status, headers);

      // Cache full 200 GET responses locally so future loads are instant
      const shouldCache = cacheFilePath && req.method === 'GET' && status === 200 && !req.headers.range;
      if (shouldCache) {
        try {
          fs.mkdirSync(path.dirname(cacheFilePath), { recursive: true });
          const tmpPath = `${cacheFilePath}.tmp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
          const fileStream = fs.createWriteStream(tmpPath);
          upstreamRes.pipe(fileStream);
          fileStream.on('finish', () => {
            fs.rename(tmpPath, cacheFilePath, () => {});
          });
          fileStream.on('error', () => {
            fs.unlink(tmpPath, () => {});
          });
        } catch {
          // ignore cache write errors
        }
      }

      upstreamRes.pipe(res);
    }
  );

  upstreamReq.on('timeout', () => {
    upstreamReq.destroy(new Error('Upstream timeout'));
  });

  upstreamReq.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(404, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Access-Control-Allow-Origin': '*'
      });
      res.end('Not Found');
    } else {
      res.end();
    }
  });

  upstreamReq.end();
}

const server = http.createServer((req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    res.end();
    return;
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }

  let pathname;
  try {
    pathname = decodeURIComponent(parsedUrl.pathname);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }

  if (pathname === '/api/contact' && req.method === 'POST') {
    const chunks = [];
    let totalBytes = 0;
    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes <= 64 * 1024) chunks.push(chunk);
    });
    req.on('end', async () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const name = String(body.name || '').trim();
        const email = String(body.email || '').trim();
        const subject = String(body.subject || '').trim();
        const phone = String(body.phone || '').trim();
        const message = String(body.message || '').trim();

        if (!name || !email || !subject || !message) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'Bitte fülle alle Pflichtfelder aus.' }));
          return;
        }

        const smtpUser = process.env.SMTP_USER;
        const smtpPass = process.env.SMTP_PASS;
        const contactTo = process.env.CONTACT_TO || smtpUser;
        if (!smtpUser || !smtpPass) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'E-Mail-Server ist nicht konfiguriert (.env fehlt).' }));
          return;
        }

        const transporter = nodemailer.createTransport({
          service: 'gmail',
          auth: { user: smtpUser, pass: smtpPass }
        });

        await transporter.sendMail({
          from: `"Astro Design Kontaktformular" <${smtpUser}>`,
          to: contactTo,
          replyTo: email,
          subject: `[Astro Design] ${subject}`,
          text: [
            `Neue Kontaktanfrage über Astro Design`,
            `----------------------------------------`,
            `Name: ${name}`,
            `E-Mail: ${email}`,
            phone ? `Telefon: ${phone}` : null,
            `Betreff: ${subject}`,
            ``,
            `Nachricht:`,
            message
          ].filter(Boolean).join('\n'),
          html: `
            <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:24px;background:#0b120e;color:#f4f4f4;border-radius:12px;border:1px solid #00e676;">
              <h2 style="margin-top:0;color:#00e676;letter-spacing:1px;">Neue Anfrage — Astro Design</h2>
              <p><strong>Name:</strong> ${name.replace(/</g, '&lt;')}</p>
              <p><strong>E-Mail:</strong> ${email.replace(/</g, '&lt;')}</p>
              ${phone ? `<p><strong>Telefon:</strong> ${phone.replace(/</g, '&lt;')}</p>` : ''}
              <p><strong>Betreff:</strong> ${subject.replace(/</g, '&lt;')}</p>
              <hr style="border:0;border-top:1px solid rgba(255,255,255,0.15);margin:18px 0;"/>
              <p style="white-space:pre-wrap;line-height:1.6;">${message.replace(/</g, '&lt;')}</p>
            </div>
          `
        });

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true }));
      } catch (err) {
        console.error('Contact mail error:', err.message);
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'E-Mail konnte nicht gesendet werden: ' + err.message }));
      }
    });
    return;
  }

  if (
    pathname === '/' ||
    pathname === '/index.html' ||
    pathname === '/en-fr/intothewild' ||
    pathname === '/en-fr/intothewild.html'
  ) {
    serveLocalFile(req, res, INDEX_FILE);
    return;
  }

  if (
    pathname.startsWith('/_next/') ||
    pathname.startsWith('/images/') ||
    pathname.startsWith('/uploads/') ||
    pathname.startsWith('/locales/') ||
    pathname === '/icon.svg'
  ) {
    const remoteUrl = `https://www.armenien-tours.com${pathname}${parsedUrl.search || ''}`;
    proxyRemote(req, res, remoteUrl, null);
    return;
  }

  if (pathname === '/preview-proxy/armenien-tours' || pathname.startsWith('/preview-proxy/armenien-tours/')) {
    const subPath = pathname.slice('/preview-proxy/armenien-tours'.length) || '/';
    const remoteUrl = `https://www.armenien-tours.com${subPath}${parsedUrl.search || ''}`;
    const upstreamReq = https.request(
      remoteUrl,
      {
        method: 'GET',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept': req.headers['accept'] || 'text/html,*/*',
          'Accept-Encoding': 'identity'
        },
        timeout: 15000
      },
      (upstreamRes) => {
        const status = upstreamRes.statusCode || 200;
        const ct = upstreamRes.headers['content-type'] || 'text/html; charset=utf-8';
        if (ct.includes('text/html')) {
          const chunks = [];
          upstreamRes.on('data', (c) => chunks.push(c));
          upstreamRes.on('end', () => {
            let html = Buffer.concat(chunks).toString('utf8');
            // Reset iframe path to '/' before Next.js hydrates so it renders the homepage cleanly
            const initScript = '<script>try{if(location.pathname.indexOf("/preview-proxy/armenien-tours")===0){history.replaceState(null,"","/");}}catch(e){}</script>';
            html = html.replace(/<head([^>]*)>/i, '<head$1>' + initScript);
            const out = Buffer.from(html, 'utf8');
            res.writeHead(status, {
              'Content-Type': 'text/html; charset=utf-8',
              'Content-Length': out.length,
              'Access-Control-Allow-Origin': '*'
            });
            res.end(out);
          });
        } else {
          res.writeHead(status, {
            'Content-Type': ct,
            'Access-Control-Allow-Origin': '*'
          });
          upstreamRes.pipe(res);
        }
      }
    );
    upstreamReq.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Preview unavailable');
      }
    });
    upstreamReq.end();
    return;
  }

  if (pathname.startsWith('/fable/')) {
    const rel = pathname.slice('/fable/'.length);
    const localPath = safeResolve(FABLE_DIR, rel);
    if (localPath && fs.existsSync(localPath) && fs.statSync(localPath).isFile()) {
      serveLocalFile(req, res, localPath);
      return;
    }
    const remoteUrl = `https://websitefactory.cartier.com/akamai-storage/videos/intothewild/fable/${rel}${parsedUrl.search || ''}`;
    proxyRemote(req, res, remoteUrl, localPath);
    return;
  }

  if (
    pathname.startsWith('/etc.clientlibs/') ||
    pathname.startsWith('/dam/') ||
    pathname.startsWith('/static/')
  ) {
    const localPath = safeResolve(CARTIER_DIR, pathname);
    if (localPath && fs.existsSync(localPath) && fs.statSync(localPath).isFile()) {
      serveLocalFile(req, res, localPath);
      return;
    }
    const remoteUrl = `https://www.cartier.com${pathname}${parsedUrl.search || ''}`;
    proxyRemote(req, res, remoteUrl, localPath);
    return;
  }

  const fallbackLocal = safeResolve(ROOT_DIR, pathname);
  if (fallbackLocal && fs.existsSync(fallbackLocal) && fs.statSync(fallbackLocal).isFile()) {
    serveLocalFile(req, res, fallbackLocal);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not Found');
});

server.listen(PORT, () => {
  console.log(`Local server running at http://localhost:${PORT}`);
});
