#!/usr/bin/env node

const { Storage } = require('@google-cloud/storage');

// ===== HARDCODED CONFIGURATION =====
const BUCKET_NAME = 'audio-uploads-veraapp-prod';
const FILE_PATH = 'uploads/1779609965152_batch_1779609935379_3.jpg'; // Replace with your target file
// ===================================

const storage = new Storage();

// The specific binary signatures for HEIC/HEIF files
const HEIC_BRANDS = new Set([
  'heic', 'heix', 'heim', 'heis',
  'hevc', 'hevx', 'hevm', 'hevs',
  'mif1', 'msf1',
]);

// Function to check the magic bytes
function isHeicByContent(buffer) {
  if (buffer.length < 12) return false;
  // Look for the 'ftyp' box which defines the file type in ISO base media file format
  if (buffer.slice(4, 8).toString('ascii') !== 'ftyp') return false;
  
  const brand = buffer.slice(8, 12).toString('ascii').trim();
  return HEIC_BRANDS.has(brand);
}

async function checkSingleFile() {
  console.log(`\n🔍 Inspecting: gs://${BUCKET_NAME}/${FILE_PATH}`);
  
  const file = storage.bucket(BUCKET_NAME).file(FILE_PATH);

  // 1. Check if it actually exists in GCP
  const [exists] = await file.exists();
  if (!exists) {
    console.error(`❌ Result: MISSING - File does not exist in the bucket!`);
    return;
  }

  // 2. Fetch only the first 32 bytes (magic numbers) for a lightning-fast check
  console.log(`⏳ File exists. Fetching binary header...`);
  const [buffer] = await file.download({ start: 0, end: 31 });

  // 3. Evaluate the bytes
  if (isHeicByContent(buffer)) {
    console.log(`\n⚠️  Result: INCORRECT / BROKEN`);
    console.log(`    This file is secretly an HEIC file posing as a JPEG.`);
    console.log(`    Browsers will fail to render this. It NEEDS conversion.`);
  } 
  else if (buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) {
    console.log(`\n✅  Result: CORRECT`);
    console.log(`    This is a mathematically true JPEG file.`);
    console.log(`    It will render perfectly in browsers. No action needed.`);
  } 
  else {
    console.log(`\n❓  Result: OTHER`);
    console.log(`    Not HEIC, but also not a standard JPEG.`);
    console.log(`    It might be a PNG, WebP, or another format.`);
  }
  console.log();
}

checkSingleFile().catch(err => {
  console.error('\n💥 FATAL ERROR:', err.message);
});