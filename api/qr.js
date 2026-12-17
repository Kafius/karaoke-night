const QRCode = require('qrcode');

// GET /api/qr?s=<code> -> SVG QR code linking guests to that session's
// song-request page. Without a code it points at the plain guest page.
module.exports = async (req, res) => {
  const params = new URL(req.url, 'http://x').searchParams;
  const code = String(params.get('s') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const proto = req.headers['x-forwarded-proto'] || 'https';
  const url = proto + '://' + host + '/' + (code ? '?s=' + code : '');

  try {
    const svg = await QRCode.toString(url, {
      type: 'svg',
      errorCorrectionLevel: 'M',
      margin: 1,
      color: { dark: '#0f0a1e', light: '#ffffff' },
    });
    res.setHeader('Content-Type', 'image/svg+xml');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.status(200).send(svg);
  } catch (e) {
    res.status(500).json({ error: 'could not make QR code' });
  }
};
