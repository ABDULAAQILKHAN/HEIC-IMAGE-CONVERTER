#!/usr/bin/env node
/**
 * Local CLI: count how many HEIC images live in the bucket.
 *
 * Streams the bucket listing in pages of 1000 (constant memory regardless
 * of bucket size). Detects HEIC two ways:
 *   - by extension (.heic / .heif)
 *   - by content (magic bytes) — catches files named .jpg that are actually HEIC
 *
 * Read-only. Does not modify any object.
 *
 * Usage:
 *   node count.js
 */

const { Storage } = require('@google-cloud/storage');

const storage = new Storage();

const BUCKET_NAME = 'audio-uploads-veraapp-prod';
const PREFIX = 'uploads/';
const PAGE_SIZE = 1000;
const CONCURRENCY = 25;

const HEIC_BRANDS = new Set([
  'heic', 'heix', 'heim', 'heis',
  'hevc', 'hevx', 'hevm', 'hevs',
  'mif1', 'msf1',
]);

const IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.heic', '.heif', '.png', '.webp', '.gif'];

function getExtension(name) {
  const i = name.lastIndexOf('.');
  return i === -1 ? '' : name.slice(i).toLowerCase();
}

async function detectIsHeic(file) {
  const [buf] = await file.download({ start: 0, end: 31 });
  if (buf.length < 12) return false;
  if (buf.slice(4, 8).toString('ascii') !== 'ftyp') return false;
  const brand = buf.slice(8, 12).toString('ascii').trim();
  return HEIC_BRANDS.has(brand);
}

async function main() {
  const bucket = storage.bucket(BUCKET_NAME);

  const stats = {
    totalObjects: 0,
    imageObjects: 0,
    heicByExtension: 0,
    heicByContent: 0,
    heicTotal: 0,                   // unique objects that need conversion
    misnamedJpgsThatAreHeic: 0,    // .jpg files whose actual content is HEIC
    errors: 0,
  };

  // Track names so we don't double-count if extension AND content both match.
  const heicNames = new Set();

  let pageToken;
  let pageNum = 0;

  do {
    pageNum++;
    const options = {
      prefix: PREFIX,
      autoPaginate: false,
      maxResults: PAGE_SIZE,
    };
    if (pageToken) options.pageToken = pageToken;

    const [files, nextQuery] = await bucket.getFiles(options);
    stats.totalObjects += files.length;

    // Bucket files into: definitely HEIC by extension, vs need-content-check.
    const filesToContentCheck = [];

    for (const f of files) {
      const ext = getExtension(f.name);
      if (!IMAGE_EXTENSIONS.includes(ext)) continue;

      stats.imageObjects++;

      if (ext === '.heic' || ext === '.heif') {
        stats.heicByExtension++;
        heicNames.add(f.name);
      } else {
        // Could be a mislabeled .jpg/.jpeg — check the bytes.
        filesToContentCheck.push(f);
      }
    }

    // Concurrency-limited content checks within this page.
    for (let i = 0; i < filesToContentCheck.length; i += CONCURRENCY) {
      const batch = filesToContentCheck.slice(i, i + CONCURRENCY);
      await Promise.all(batch.map(async (file) => {
        try {
          const isHeic = await detectIsHeic(file);
          if (isHeic) {
            stats.heicByContent++;
            if (!heicNames.has(file.name)) {
              stats.misnamedJpgsThatAreHeic++;
              heicNames.add(file.name);
            }
          }
        } catch (err) {
          stats.errors++;
        }
      }));
    }

    stats.heicTotal = heicNames.size;
    console.log(
      `Page ${pageNum} done | total: ${stats.totalObjects} | ` +
      `images: ${stats.imageObjects} | HEIC found: ${stats.heicTotal}`
    );

    pageToken = nextQuery && nextQuery.pageToken;
  } while (pageToken);

  console.log('\n=== Final ===');
  console.log(JSON.stringify(stats, null, 2));
  console.log(`\nTotal objects to convert: ${stats.heicTotal}`);
  console.log(`  - by extension (.heic/.heif): ${stats.heicByExtension}`);
  console.log(`  - mislabeled (e.g. .jpg that is HEIC): ${stats.misnamedJpgsThatAreHeic}`);
}

main().catch((e) => {
  console.error('FAILED:', e.message);
  process.exit(1);
});