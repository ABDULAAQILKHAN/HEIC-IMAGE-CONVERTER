#!/usr/bin/env node
/**
 * Local CLI: convert one HEIC object in GCS to JPEG, in place.
 *
 * Usage:
 *   node convert.js <object-path-inside-bucket>
 *
 * Example:
 *   node convert.js uploads/1779609951652_IMG_2510.heic
 *
 * Authenticates via Application Default Credentials
 * (from `gcloud auth application-default login`).
 */

const { Storage } = require('@google-cloud/storage');
const heicConvert = require('heic-convert');

const storage = new Storage();
const BUCKET_NAME = 'audio-uploads-veraapp-prod';

const HEIC_BRANDS = new Set([
  'heic', 'heix', 'heim', 'heis',
  'hevc', 'hevx', 'hevm', 'hevs',
  'mif1', 'msf1',
]);

function isHeicByContent(buffer) {
  if (buffer.length < 12) return false;
  if (buffer.slice(4, 8).toString('ascii') !== 'ftyp') return false;
  const brand = buffer.slice(8, 12).toString('ascii').trim();
  return HEIC_BRANDS.has(brand);
}

async function convertOne(objectPath) {
  const bucket = storage.bucket(BUCKET_NAME);
  const file = bucket.file(objectPath);

  const [exists] = await file.exists();
  if (!exists) {
    throw new Error(`Object not found: ${objectPath}`);
  }

  console.log(`Downloading ${objectPath}...`);
  const [data] = await file.download();
  console.log(`Downloaded ${data.length} bytes`);

  if (!isHeicByContent(data)) {
    console.log('Not a HEIC file (by content). Skipping.');
    return { action: 'skipped', reason: 'not heic', size: data.length };
  }

  console.log('Confirmed HEIC. Converting to JPEG...');
  const jpegBuffer = await heicConvert({
    buffer: data,
    format: 'JPEG',
    quality: 0.92,
  });
  console.log(`Converted: ${data.length} bytes HEIC -> ${jpegBuffer.length} bytes JPEG`);

  const [originalMetadata] = await file.getMetadata();
  const customMetadata = originalMetadata.metadata || {};

  console.log('Uploading JPEG to same path...');
  await file.save(Buffer.from(jpegBuffer), {
    contentType: 'image/jpeg',
    metadata: {
      metadata: {
        ...customMetadata,
        originalFormat: 'heic',
        convertedAt: new Date().toISOString(),
      },
    },
    resumable: false,
  });

  return {
    action: 'converted',
    originalSize: data.length,
    newSize: jpegBuffer.length,
    publicUrl: `https://storage.googleapis.com/${BUCKET_NAME}/${objectPath}`,
  };
}

const objectPath = process.argv[2];
if (!objectPath) {
  console.error('Usage: node convert.js <object-path-inside-bucket>');
  console.error('Example: node convert.js uploads/1779609951652_IMG_2510.heic');
  process.exit(1);
}

convertOne(objectPath)
  .then((r) => {
    console.log('\nResult:');
    console.log(JSON.stringify(r, null, 2));
  })
  .catch((e) => {
    console.error('FAILED:', e.message);
    process.exit(1);
  });