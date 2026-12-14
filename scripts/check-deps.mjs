import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');
const miguSdkRoot = path.resolve(projectRoot, '../miguMusic-api-enhanced');

const requiredFiles = [
  path.join(miguSdkRoot, 'dist/index.mjs'),
  path.join(miguSdkRoot, 'dist/login/index.mjs'),
];

const missingFiles = requiredFiles.filter((filePath) => !fs.existsSync(filePath));

if (missingFiles.length > 0) {
  console.error('[check:deps] 缺少本地咪咕 SDK 构建产物：');
  for (const filePath of missingFiles) {
    console.error(`  - ${filePath}`);
  }
  console.error('');
  console.error('请先在 ../miguMusic-api-enhanced 目录执行以下命令完成构建：');
  console.error('  cd ../miguMusic-api-enhanced && pnpm install && pnpm run build');
  process.exit(1);
}

console.log('[check:deps] 本地咪咕 SDK 构建产物校验通过。');
