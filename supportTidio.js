/**
 * Tidio live-support infrastructure.
 * TIDIO_PUBLIC_KEY is the public widget key from the Tidio panel (Settings → Developer),
 * the same value that appears in https://code.tidio.co/<key>.js. It is safe to send to
 * the website later. The widget itself is not loaded anywhere yet.
 */
function tidioPublicKey() {
  const key = String(process.env.TIDIO_PUBLIC_KEY || '').trim();
  if (!/^[a-zA-Z0-9]{8,80}$/.test(key)) return '';
  return key;
}

function registerSupportTidioRoutes(app) {
  app.get('/api/support/tidio', (_req, res) => {
    const publicKey = tidioPublicKey();
    res.json({
      success: true,
      enabled: Boolean(publicKey),
      publicKey: publicKey || null,
    });
  });
}

module.exports = {
  registerSupportTidioRoutes,
  tidioPublicKey,
};
