#!/usr/bin/env node
/**
 * Batch CLI: check or convert multiple HEIC objects in GCS to JPEG, in place.
 * Reads a JSON array of full GCS URLs from an 'images.json' file.
 */

const { Storage } = require('@google-cloud/storage');
const heicConvert = require('heic-convert');
const fs = require('fs');
const path = require('path');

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

/**
 * Inspect a single file: check existence and whether it is HEIC by content.
 */
async function inspectOne(objectPath) {
  const bucket = storage.bucket(BUCKET_NAME);
  const file = bucket.file(objectPath);

  const [exists] = await file.exists();
  if (!exists) {
    return { path: objectPath, status: 'missing' };
  }

  const [data] = await file.download();

  if (!isHeicByContent(data)) {
    return { path: objectPath, status: 'skip', reason: 'not heic by content', size: data.length };
  }

  return { path: objectPath, status: 'needs-conversion', size: data.length };
}

/**
 * Convert a single file from HEIC to JPEG in place.
 */
async function convertOne(objectPath) {
  const bucket = storage.bucket(BUCKET_NAME);
  const file = bucket.file(objectPath);

  const [exists] = await file.exists();
  if (!exists) {
    return { path: objectPath, action: 'missing' };
  }

  console.log(`  Downloading ${objectPath}...`);
  const [data] = await file.download();
  console.log(`  Downloaded ${data.length} bytes`);

  if (!isHeicByContent(data)) {
    console.log(`  Not a HEIC file by content — skipping.`);
    return { path: objectPath, action: 'skipped', reason: 'not heic', size: data.length };
  }

  console.log(`  Confirmed HEIC. Converting to JPEG...`);
  const jpegBuffer = await heicConvert({
    buffer: data,
    format: 'JPEG',
    quality: 0.92,
  });
  console.log(`  Converted: ${data.length} B HEIC → ${jpegBuffer.length} B JPEG`);

  const [originalMetadata] = await file.getMetadata();
  const customMetadata = originalMetadata.metadata || {};

  console.log(`  Uploading JPEG back to same path...`);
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
    path: objectPath,
    action: 'converted',
    originalSize: data.length,
    newSize: jpegBuffer.length,
    publicUrl: `https://storage.googleapis.com/${BUCKET_NAME}/${objectPath}`,
  };
}

// ─── Argument parsing & JSON File reading ────────────────────────────────────

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');

// Look for images.json in the same directory as the script
const listPath = path.join(__dirname, 'images.json');

if (!fs.existsSync(listPath)) {
  console.error(`Error: Could not find the file list at ${listPath}`);
  console.error('Please save your array of URLs in an "images.json" file.');
  process.exit(1);
}

let rawUrls = [];
try {
  const fileContents = fs.readFileSync(listPath, 'utf8');
  rawUrls = JSON.parse(fileContents);
} catch (err) {
  console.error(`Error parsing images.json: ${err.message}`);
  console.error('Ensure the file contains a valid JSON array of strings.');
  process.exit(1);
}

if (!Array.isArray(rawUrls) || rawUrls.length === 0) {
  console.error(`Error: images.json is empty or not an array.`);
  process.exit(1);
}

// Strip the public URL prefix to get just the GCS object path
const urlPrefix = `https://storage.googleapis.com/${BUCKET_NAME}/`;
const files = rawUrls.map(url => {
  if (url.startsWith(urlPrefix)) {
    return url.replace(urlPrefix, '');
  }
  return url; // fallback just in case some are already raw paths
}).filter(path => path.length > 0);

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  const total = files.length;

  if (dryRun) {
    console.log(`\n🔍 DRY RUN — inspecting ${total} file(s) from images.json. Nothing will be written.\n`);

    const results = [];

    for (let i = 0; i < files.length; i++) {
      const path = files[i];
      process.stdout.write(`[${i + 1}/${total}] Checking ${path} ... `);

      try {
        const result = await inspectOne(path);
        results.push(result);

        if (result.status === 'needs-conversion') {
          console.log(`⚠️  NEEDS CONVERSION  (${result.size} bytes)`);
        } else if (result.status === 'skip') {
          console.log(`✅ skip — ${result.reason}`);
        } else {
          console.log(`❌ missing`);
        }
      } catch (err) {
        results.push({ path, status: 'error', error: err.message });
        console.log(`💥 error — ${err.message}`);
      }
    }

    // Summary
    const needsConversion = results.filter(r => r.status === 'needs-conversion');
    const skipped         = results.filter(r => r.status === 'skip');
    const missing         = results.filter(r => r.status === 'missing');
    const errored         = results.filter(r => r.status === 'error');

    console.log('\n─────────────────────────────────────────');
    console.log(`📊 Dry-run summary (${total} file(s) inspected)`);
    console.log(`   Would convert : ${needsConversion.length}`);
    console.log(`   Would skip    : ${skipped.length}  (already non-HEIC)`);
    console.log(`   Missing       : ${missing.length}`);
    if (errored.length) {
      console.log(`   Errors        : ${errored.length}`);
    }
    console.log('─────────────────────────────────────────');

  } else {
    console.log(`\n🚀 Converting ${total} file(s) from images.json...\n`);

    const results = [];
    let converted = 0, skipped = 0, missing = 0, errored = 0;

    for (let i = 0; i < files.length; i++) {
      const path = files[i];
      console.log(`[${i + 1}/${total}] ${path}`);

      try {
        const result = await convertOne(path);
        results.push(result);

        if (result.action === 'converted') {
          converted++;
          console.log(`  ✅ Converted successfully\n`);
        } else if (result.action === 'skipped') {
          skipped++;
          console.log(`  ⏭️  Skipped — ${result.reason}\n`);
        } else {
          missing++;
          console.log(`  ❌ File not found in bucket\n`);
        }
      } catch (err) {
        errored++;
        results.push({ path, action: 'error', error: err.message });
        console.error(`  💥 Error — ${err.message}\n`);
      }
    }

    // Summary
    console.log('─────────────────────────────────────────');
    console.log(`📊 Batch summary (${total} file(s) processed)`);
    console.log(`   Converted : ${converted}`);
    console.log(`   Skipped   : ${skipped}  (non-HEIC content)`);
    console.log(`   Missing   : ${missing}`);
    if (errored) {
      console.log(`   Errors    : ${errored}`);
    }
    console.log('─────────────────────────────────────────\n');

    if (errored > 0) process.exit(1);
  }
}

main().catch(err => {
  console.error('\nFATAL:', err.message);
  process.exit(1);
});