/**
 * 构建后的发布元数据准备。
 * Angular 构建会把 workspace:* 原样保留到 dist，npm 发布前必须替换为真实版本。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = process.cwd();
const packages = ['ai-core', 'ai-openai', 'ai-angular'];
const versions = new Map();

for (const project of ['ng-marked-editor', ...packages]) {
  const sourcePath = resolve(root, `projects/${project}/package.json`);
  const source = JSON.parse(readFileSync(sourcePath, 'utf8'));
  versions.set(source.name, source.version);
}

for (const project of ['ng-marked-editor', ...packages]) {
  const distPath = resolve(root, `dist/${project}/package.json`);
  const pkg = JSON.parse(readFileSync(distPath, 'utf8'));
  for (const section of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    const deps = pkg[section];
    if (!deps) {
      continue;
    }
    for (const [name, range] of Object.entries(deps)) {
      if (range === 'workspace:*') {
        const version = versions.get(name);
        if (!version) {
          throw new Error(`${pkg.name} 的 ${name} 使用 workspace:*，但未找到对应版本`);
        }
        deps[name] = `^${version}`;
      }
    }
  }

  if (pkg.name === '@ng-marked-editor/ai-angular' && pkg.peerDependencies?.['ng-marked-editor'] !== '^0.0.17') {
    throw new Error('ai-angular 需要 ng-marked-editor ^0.0.17（AI 文档事务 API）');
  }

  writeFileSync(distPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  console.log(`[prepare-publish] ${pkg.name}@${pkg.version}`);
}
