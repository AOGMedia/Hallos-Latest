const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const { MarketError } = require('../errors');
const { assertCanUse } = require('../access');

/**
 * Offer photos, store logos and problem photos. Same approach as email images
 * (controllers/emailImageController.js): the file is held in memory, its real
 * type is read from its bytes (never its name), and it goes to the shared
 * object storage. Without object storage (local development only) it is saved
 * in the uploads folder the server already serves.
 */
const MAX_BYTES = 5 * 1024 * 1024;
const memory = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_BYTES, files: 1 } });

/** Express middleware: reads the `image` field, answering 400 for files that are too big or unreadable. */
const receive = (req, res, next) =>
  memory.single('image')(req, res, (error) => {
    if (!error) return next();
    const message = error.code === 'LIMIT_FILE_SIZE' ? 'Photos can be up to 5 MB.' : 'Couldn’t read that file.';
    return res.status(400).json({ success: false, message });
  });

async function saveImage(req) {
  await assertCanUse(req.user);
  if (!req.file) throw new MarketError(400, 'Choose a photo to upload.', { field: 'image' });
  const { sniffImageType } = require('../../../services/liveChatMediaService');
  const type = sniffImageType(req.file.buffer);
  if (!type || type.mime === 'image/gif') throw new MarketError(400, 'Use a JPEG, PNG or WebP photo.', { field: 'image' });

  const storage = require('../../../services/s3Service');
  if (storage.isStorageConfigured()) {
    const { url } = await storage.uploadFileToS3(req.file.buffer, `photo${type.ext}`, type.mime, 'marketplace');
    return { url };
  }
  if (process.env.NODE_ENV === 'production') throw new MarketError(503, 'Photo uploads are unavailable right now. Please try again later.');
  const name = `market-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${type.ext}`;
  await fs.promises.mkdir('uploads', { recursive: true });
  await fs.promises.writeFile(path.join('uploads', name), req.file.buffer);
  return { url: `${req.protocol}://${req.get('host')}/uploads/${name}` };
}

module.exports = { receive, saveImage };
