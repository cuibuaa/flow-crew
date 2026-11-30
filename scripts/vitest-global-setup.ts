import { existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { createTestEnvironment } from './test-environment.js';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export default function verifyTestRuntime(): () => void {
  // Freshness belongs to the explicit build; tests never compile another generation.
  const stamp = join(projectRoot, 'dist-rewrite/.built');
  const inputs = new Set<string>([join(projectRoot, 'scripts/build.ts'), join(projectRoot, 'package.json')]);
  for (const config of ['tsconfig.rewrite.json', 'tsconfig.rewrite-build.json', 'rewrite-monitor/tsconfig.json']) {
    const configPath = join(projectRoot, config);
    inputs.add(configPath);
    const parsed = ts.getParsedCommandLineOfConfigFile(configPath, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: d => { throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n')); } });
    if (!parsed) throw new Error(`Cannot read ${config}`);
    for (const file of parsed.fileNames) inputs.add(file);
  }
  inputs.add(join(projectRoot, 'tsconfig.json'));
  if (!existsSync(stamp) || [...inputs].some(file => statSync(file).mtimeMs > statSync(stamp).mtimeMs)) {
    throw new Error('Build is missing or stale; run npm run build before testing.');
  }
  const isolation = createTestEnvironment();
  process.env.TMPDIR = isolation.root;
  process.env.TMP = isolation.root;
  process.env.TEMP = isolation.root;
  return () => isolation.restore();
}
