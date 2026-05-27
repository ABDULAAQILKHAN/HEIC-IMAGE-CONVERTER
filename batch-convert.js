#!/usr/bin/env node
/**
 * Local CLI: find ALL HEIC images in the bucket and convert them to JPEG in place.
 *
 * Detection:
 *   - by extension: .heic / .heif
 *   - by content (magic bytes): catches .jpg / .jpeg files that are actually HEIC
 *
 * Conversion:
 *   - Decodes HEIC -> JPEG (quality 0.92)
 *   - Overwrites the SAME object path so DB URLs keep working
 *   - Sets Content-Type: image/jpeg so browsers render even on .heic URLs
 *   - Preserves any custom user metadata; adds originalFormat + convertedAt
 *
 * Safety:
 *   - DRY_RUN flag at the top: when true, only logs what WOULD be converted
 *   - Per-file error isolation: one failure doesn't abort the rest
 *   - Writes results.json at the end with per-file outcomes
 *   - Idempotent: re-running skips files already converted (content is JPEG now)
 *
 * Usage:
 *   node batch-convert.js
 */

const fs = require('fs');
const { Storage } = require('@google-cloud/storage');
const heicConvert = require('heic-convert');

// ===== CONFIG =====
const BUCKET_NAME = 'audio-uploads-veraapp-prod';
const PREFIX = 'uploads/';
const PAGE_SIZE = 1000;
const DETECT_CONCURRENCY = 25;   // parallel byte-reads during detection
const CONVERT_CONCURRENCY = 4;   // parallel conversions (HEIC decode is CPU-heavy)
const JPEG_QUALITY = 0.92;
const DRY_RUN = true;            // set to true to scan & report without writing
const RESULTS_FILE = 'results.json';
// ===================

const storage = new Storage();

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

function isHeicByContent(buffer) {
  if (buffer.length < 12) return false;
  if (buffer.slice(4, 8).toString('ascii') !== 'ftyp') return false;
  const brand = buffer.slice(8, 12).toString('ascii').trim();
  return HEIC_BRANDS.has(brand);
}

/**
 * Cheap pre-check on extension-HEIC files: read first 32 bytes.
 * Returns 'heic' | 'jpeg' | 'other'.
 * Used to skip files already converted (URL still ends .heic but content is JPEG).
 */
async function peekFormat(file) {
  const [buf] = await file.download({ start: 0, end: 31 });
  if (buf.length < 4) return 'other';
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'jpeg';
  if (isHeicByContent(buf)) return 'heic';
  return 'other';
}

async function convertFile(file, reason) {
  const name = file.name;
  console.log(`[convert] ${name}  (detected via: ${reason})`);

  // Download full bytes.
  const [data] = await file.download();
  console.log(`[convert]   downloaded ${data.length} bytes`);

  // Re-verify it's HEIC on the full buffer (in case extension lied and peek was wrong somehow).
  if (!isHeicByContent(data)) {
    console.log(`[convert]   SKIP — full buffer is not HEIC`);
    return { name, status: 'skipped', reason: 'not-heic-on-full-read', size: data.length };
  }

  if (DRY_RUN) {
    console.log(`[convert]   DRY_RUN — would convert and overwrite`);
    return { name, status: 'dry-run', originalSize: data.length };
  }

  // Decode.
  const jpeg = await heicConvert({ buffer: data, format: 'JPEG', quality: JPEG_QUALITY });
  console.log(`[convert]   converted: ${data.length} HEIC -> ${jpeg.length} JPEG`);

  // Preserve custom metadata.
  const [meta] = await file.getMetadata();
  const customMetadata = meta.metadata || {};

  // Overwrite.
  await file.save(Buffer.from(jpeg), {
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
  console.log(`[convert]   uploaded ✓`);

  return {
    name,
    status: 'converted',
    detectedVia: reason,
    originalSize: data.length,
    newSize: jpeg.length,
  };
}

async function runWithConcurrency(items, limit, worker) {
  const results = [];
  let cursor = 0;

  async function pull() {
    while (cursor < items.length) {
      const i = cursor++;
      try {
        results[i] = await worker(items[i]);
      } catch (err) {
        const name = items[i].file ? items[i].file.name : '(unknown)';
        console.error(`[convert] FAIL ${name}: ${err.message}`);
        results[i] = { name, status: 'error', error: err.message };
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, pull));
  return results;
}

async function main() {
  console.log(`\n=== Batch HEIC converter ===`);
  console.log(`Bucket: ${BUCKET_NAME}`);
  console.log(`Prefix: ${PREFIX}`);
  console.log(`Mode:   ${DRY_RUN ? 'DRY RUN (no writes)' : 'LIVE (will overwrite)'}\n`);

  const bucket = storage.bucket(BUCKET_NAME);

  // ----- Phase 1: discover all HEIC files (streaming pages) -----
  console.log('--- Phase 1: discovery ---');

  const heicTargets = [];   // [{ file, reason }]
  const seen = new Set();   // dedupe by name
  let pageToken;
  let pageNum = 0;
  let totalScanned = 0;

  do {
    pageNum++;
    const opts = { prefix: PREFIX, autoPaginate: false, maxResults: PAGE_SIZE };
    if (pageToken) opts.pageToken = pageToken;
    const [files, nextQuery] = await bucket.getFiles(opts);

    totalScanned += files.length;
    let pageByExt = 0;
    let pageByContent = 0;

    // (a) Extension-based — confirm via 32-byte peek (skips already-converted files).
    const extHeicCandidates = files.filter(f => {
      const ext = getExtension(f.name);
      return ext === '.heic' || ext === '.heif';
    });

    for (let i = 0; i < extHeicCandidates.length; i += DETECT_CONCURRENCY) {
      const batch = extHeicCandidates.slice(i, i + DETECT_CONCURRENCY);
        await Promise.all(batch.map(async (f) => {
                try {
                const fmt = await peekFormat(f);
                if (fmt === 'heic' && !seen.has(f.name)) {
                    heicTargets.push({ file: f, reason: 'extension' });
                    seen.add(f.name);
                    pageByExt++;
                    console.log(`[discover] HEIC (by ext) → ${f.name}`);
                } else if (fmt === 'jpeg') {
                    console.log(`[discover] .heic-named but content is JPEG (skipping) → ${f.name}`);
                } else {
                    console.log(`[discover] .heic-named but content is ${fmt} (skipping) → ${f.name}`);
                }
                } catch (err) {
                console.error(`[discover] peek failed ${f.name}: ${err.message}`);
                }
            }));
    }

    // (b) Content-based check on suspicious extensions (.jpg / .jpeg).
    const contentCandidates = files.filter(f => {
      const ext = getExtension(f.name);
      return ext === '.jpg' || ext === '.jpeg';
    });

    for (let i = 0; i < contentCandidates.length; i += DETECT_CONCURRENCY) {
      const batch = contentCandidates.slice(i, i + DETECT_CONCURRENCY);
      await Promise.all(batch.map(async (f) => {
        try {
          const fmt = await peekFormat(f);
          if (fmt === 'heic' && !seen.has(f.name)) {
            heicTargets.push({ file: f, reason: 'content (misnamed .jpg)' });
            seen.add(f.name);
            pageByContent++;
            console.log(`[discover] HEIC (by content, misnamed) → ${f.name}`);
          }
        } catch (err) {
          console.error(`[discover] peek failed ${f.name}: ${err.message}`);
        }
      }));
    }

    console.log(
      `[discover] page ${pageNum}: scanned ${files.length} | ` +
      `+ext:${pageByExt} +content:${pageByContent} | total targets so far: ${heicTargets.length}`
    );

    pageToken = nextQuery && nextQuery.pageToken;
  } while (pageToken);

  console.log(`\nDiscovery complete.`);
  console.log(`Total objects scanned: ${totalScanned}`);
  console.log(`Total HEIC files to convert: ${heicTargets.length}`);
  console.log(
    `  - by extension: ${heicTargets.filter(t => t.reason === 'extension').length}`
  );
  console.log(
    `  - by content (misnamed .jpg): ${heicTargets.filter(t => t.reason !== 'extension').length}`
  );

  if (heicTargets.length === 0) {
    console.log('\nNothing to do. Exiting.');
    return;
  }

  // ----- Phase 2: convert -----
  console.log(`\n--- Phase 2: conversion (${DRY_RUN ? 'DRY RUN' : 'LIVE'}) ---`);
  console.log(`Concurrency: ${CONVERT_CONCURRENCY}\n`);

  const start = Date.now();
  const results = await runWithConcurrency(heicTargets, CONVERT_CONCURRENCY,
    (target) => convertFile(target.file, target.reason));
  const elapsed = ((Date.now() - start) / 1000).toFixed(1);

  // ----- Phase 3: report -----
  const converted = results.filter(r => r.status === 'converted').length;
  const dryRun    = results.filter(r => r.status === 'dry-run').length;
  const skipped   = results.filter(r => r.status === 'skipped').length;
  const errors    = results.filter(r => r.status === 'error');

  console.log(`\n=== Summary ===`);
  console.log(`Elapsed:   ${elapsed}s`);
  console.log(`Converted: ${converted}`);
  if (dryRun)  console.log(`Dry-run:   ${dryRun}`);
  if (skipped) console.log(`Skipped:   ${skipped}`);
  console.log(`Errors:    ${errors.length}`);

  if (errors.length) {
    console.log('\nFailed files:');
    errors.forEach(e => console.log(`  - ${e.name}: ${e.error}`));
  }

  fs.writeFileSync(RESULTS_FILE, JSON.stringify(results, null, 2));
  console.log(`\nFull per-file results written to ${RESULTS_FILE}`);
}

main().catch((e) => {
  console.error('\nFATAL:', e);
  process.exit(1);
});