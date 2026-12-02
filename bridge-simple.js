const express = require('express');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const ffmpeg = require('fluent-ffmpeg');
const fs = require('fs');
const path = require('path');
const os = require('os');

const app = express();
app.use(express.json({ limit: '50mb' }));

const PORT = process.env.PORT || 3000;
const HOST = '0.0.0.0';
const AUTH_DIR = path.join(__dirname, 'auth_info');

let sock = null;
let isConnected = false;
let lastPairingCode = null;
let lastStatus = 'starting';

async function startWhatsApp() {
  lastStatus = 'connecting';
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  sock = makeWASocket({
    auth: state,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    browser: ['Ubuntu', 'Chrome', '20.0.04'],
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect } = update;

    if (connection === 'open') {
      isConnected = true;
      lastStatus = 'connected';
      lastPairingCode = null;
      console.log('WhatsApp connected successfully');
    } else if (connection === 'close') {
      isConnected = false;
      lastStatus = 'disconnected';
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      console.log('WhatsApp connection closed. Reconnect:', shouldReconnect);
      if (shouldReconnect) {
        setTimeout(() => {
          startWhatsApp().catch((err) => console.error('Reconnect error:', err));
        }, 3000);
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      try {
        if (!msg.message) continue;

        const remoteJid = msg.key.remoteJid;
        const text =
          msg.message.conversation ||
          msg.message.extendedTextMessage?.text ||
          '';

        if (text.trim() !== '.st') continue;

        const quotedVideo =
          msg.message.extendedTextMessage?.contextInfo?.quotedMessage?.videoMessage;
        const directVideo = msg.message.videoMessage;
        const targetVideoMsg = quotedVideo
          ? {
              key: {
                remoteJid,
                id: msg.message.extendedTextMessage.contextInfo.stanzaId,
                participant: msg.message.extendedTextMessage.contextInfo.participant,
              },
              message: { videoMessage: quotedVideo },
            }
          : directVideo
          ? msg
          : null;

        if (!targetVideoMsg) {
          await sock.sendMessage(remoteJid, {
            text: 'أرسل فيديو أو ردّ بكلمة .st على فيديو لتحويله إلى ملصق وصوت.',
          });
          continue;
        }

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-st-'));
        const inputPath = path.join(tmpDir, 'input.mp4');
        const webpPath = path.join(tmpDir, 'sticker.webp');
        const audioPath = path.join(tmpDir, 'audio.ogg');

        const buffer = await downloadMediaMessage(
          targetVideoMsg,
          'buffer',
          {},
          { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage }
        );
        fs.writeFileSync(inputPath, buffer);

        await new Promise((resolve, reject) => {
          ffmpeg(inputPath)
            .outputOptions([
              '-vcodec', 'libwebp',
              '-vf', 'scale=512:512:force_original_aspect_ratio=decrease,fps=15,pad=512:512:-1:-1:color=0x00000000',
              '-loop', '0',
              '-preset', 'default',
              '-an',
              '-vsync', '0',
            ])
            .save(webpPath)
            .on('end', resolve)
            .on('error', reject);
        });

        await new Promise((resolve, reject) => {
          ffmpeg(inputPath)
            .noVideo()
            .audioCodec('libopus')
            .format('ogg')
            .save(audioPath)
            .on('end', resolve)
            .on('error', reject);
        });

        await sock.sendMessage(remoteJid, {
          sticker: fs.readFileSync(webpPath),
        });

        await sock.sendMessage(remoteJid, {
          audio: fs.readFileSync(audioPath),
          mimetype: 'audio/ogg; codecs=opus',
          ptt: false,
        });

        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch (err) {
        console.error('Sticker conversion error:', err);
        try {
          await sock.sendMessage(msg.key.remoteJid, {
            text: 'حدث خطأ أثناء تحويل الفيديو إلى ملصق وصوت.',
          });
        } catch (_) {}
      }
    }
  });
}

app.get('/', (req, res) => {
  res.json({
    ok: true,
    service: 'wa-sticker-bridge',
    status: lastStatus,
    connected: isConnected,
  });
});

app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok', connected: isConnected });
});

app.post('/pair', async (req, res) => {
  try {
    const rawPhone = String(req.body?.phone || '').replace(/\D/g, '');
    if (!rawPhone) {
      return res.status(400).json({ ok: false, error: 'رقم الهاتف مطلوب' });
    }
    if (!sock) {
      return res.status(503).json({ ok: false, error: 'الجسر لم يبدأ بعد' });
    }
    if (isConnected) {
      return res.json({ ok: true, alreadyConnected: true, status: 'connected' });
    }

    const code = await sock.requestPairingCode(rawPhone);
    lastPairingCode = code;
    return res.json({ ok: true, code });
  } catch (err) {
    console.error('Pairing error:', err);
    return res.status(500).json({ ok: false, error: err.message || 'فشل طلب كود الربط' });
  }
});

app.get('/status', (req, res) => {
  res.json({
    ok: true,
    status: lastStatus,
    connected: isConnected,
    hasPairingCode: Boolean(lastPairingCode),
  });
});

app.listen(PORT, HOST, () => {
  console.log(`Bridge server listening on http://${HOST}:${PORT}`);
  startWhatsApp().catch((err) => console.error('Startup error:', err));
});
