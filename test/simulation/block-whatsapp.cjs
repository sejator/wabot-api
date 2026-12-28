/**
 * Dimuat lewat `node --require` di instance B: semua koneksi ke WhatsApp
 * ditolak, supaya Baileys masuk ke siklus reconnect tanpa perlu login.
 * Setiap percobaan dicatat ke file SIM_BLOCK_LOG.
 */
const dns = require('node:dns');
const fs = require('node:fs');

const lookup = dns.lookup;
dns.lookup = (hostname, options, callback) => {
  const done = typeof options === 'function' ? options : callback;
  if (/(^|\.)whatsapp\.(com|net)$/.test(hostname)) {
    fs.appendFileSync(process.env.SIM_BLOCK_LOG, `${hostname}\n`);
    const err = new Error(`simulasi: ${hostname} diblokir`);
    err.code = 'ENOTFOUND';
    process.nextTick(done, err);
    return;
  }
  return lookup(hostname, options, callback);
};
