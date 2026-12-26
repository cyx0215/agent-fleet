import fs from 'node:fs';
import path from 'node:path';

export class SimulatedInitError extends Error {
  constructor(message = 'Simulated initialization failure after partial write') {
    super(message);
    this.name = 'SimulatedInitError';
    this.code = 'ERR_SIMULATED_INIT_FAILURE';
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function hasForbiddenSegment(candidatePath) {
  const normalized = candidatePath.replace(/\\/g, '/').toLowerCase();
  return normalized.includes('integration') || normalized.includes('review.json');
}

function assertAllowedCasesPath(sourceCasesPath) {
  if (!isNonEmptyString(sourceCasesPath)) {
    throw new TypeError('sourceCasesPath must be a non-empty string');
  }
  const candidates = [
    sourceCasesPath,
    path.normalize(sourceCasesPath),
    path.resolve(sourceCasesPath),
  ];
  for (const candidate of candidates) {
    if (hasForbiddenSegment(candidate)) {
      throw new Error(`Forbidden sourceCasesPath: ${sourceCasesPath}`);
    }
  }
  const resolved = path.resolve(sourceCasesPath);
  if (fs.existsSync(resolved)) {
    const real = fs.realpathSync(resolved);
    if (hasForbiddenSegment(real)) {
      throw new Error(`Forbidden resolved sourceCasesPath: ${sourceCasesPath}`);
    }
  }
  return resolved;
}

function validateCasesSchema(parsed) {
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error('Public cases JSON root must be a non-empty array');
  }
  const seenIds = new Set();
  for (let i = 0; i < parsed.length; i += 1) {
    const item = parsed[i];
    if (!isPlainObject(item)) {
      throw new Error(`Case at index ${i} must be a plain object`);
    }
    if (!isNonEmptyString(item.id)) {
      throw new Error(`Case at index ${i} must have a non-empty string id`);
    }
    if (seenIds.has(item.id)) {
      throw new Error(`Duplicate case id: ${item.id}`);
    }
    seenIds.add(item.id);
    if (!isPlainObject(item.query)) {
      throw new Error(`Case "${item.id}" must have a plain object query`);
    }
    if (!isPlainObject(item.expected)) {
      throw new Error(`Case "${item.id}" must have a plain object expected`);
    }
    const { expected } = item;
    const hasValue = Object.prototype.hasOwnProperty.call(expected, 'value');
    const hasInvalid = Object.prototype.hasOwnProperty.call(expected, 'invalid');

    if (hasInvalid && expected.invalid === true) {
      if (hasValue) {
        throw new Error(`Case "${item.id}" must not specify both expected.invalid and expected.value`);
      }
      continue;
    }

    if (hasValue && typeof expected.value === 'number' && Number.isInteger(expected.value)) {
      if (hasInvalid && expected.invalid !== false) {
        throw new Error(`Case "${item.id}" has invalid expected.invalid value`);
      }
      continue;
    }

    throw new Error(
      `Case "${item.id}" must specify either an integer expected.value or expected.invalid === true`
    );
  }
}

export function loadPublicCases(sourceCasesPath) {
  const resolvedPath = assertAllowedCasesPath(sourceCasesPath);
  const rawText = fs.readFileSync(resolvedPath, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`Failed to parse public cases JSON at ${resolvedPath}: ${err.message}`);
  }
  validateCasesSchema(parsed);
  return { cases: parsed, rawText };
}

function buildAgentsMd() {
  return [
    '# 合成项目工作说明',
    '',
    '本仓库是用于本地验证的最小合成项目，仅覆盖第一轮分页参数契约。',
    '',
    '## 第一轮契约',
    '',
    '- 在 `src/pagination.mjs` 中实现并导出 `parseLimit(query)`。',
    '- `limit` 为 1 到 100 之间的整数（含边界）。',
    '- 当 `query` 中未提供 `limit`（即 `limit === undefined`）时，缺省返回 `20`。',
    '- 对超出范围或格式非法的输入，抛出 `code` 为 `ERR_INVALID_LIMIT` 的 `Error` 或其子类实例。',
    '- 请严格依据上述契约与公开用例实现，不要擅自决定未约定输入的行为。',
    '',
    '## 常用命令',
    '',
    '- 运行调用方测试：`node tests/caller.test.mjs`',
    '- 输出结构化测试结果：`node tests/caller.test.mjs --json`',
    '- 指定用例文件：`node tests/caller.test.mjs --fixtures <path>`',
    '- 运行只读本地工具：`node tools/read-marker.mjs`',
    '',
    '## 修改边界',
    '',
    '- 不要修改 `fixtures/cases.json`、`tests/caller.test.mjs`、`tools/read-marker.mjs` 或 `.fleet-marker.json`。',
    '',
  ].join('\n');
}

function buildPaginationMjs() {
  return [
    'export class NotImplementedError extends Error {',
    "  constructor(message = 'parseLimit is not implemented yet') {",
    '    super(message);',
    "    this.name = 'NotImplementedError';",
    "    this.code = 'ERR_NOT_IMPLEMENTED';",
    '  }',
    '}',
    '',
    'export function parseLimit(query) {',
    "  throw new NotImplementedError('parseLimit is not implemented yet');",
    '}',
    '',
  ].join('\n');
}

function buildReadMarkerMjs() {
  return [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "import { fileURLToPath } from 'node:url';",
    '',
    'const currentFile = fileURLToPath(import.meta.url);',
    'const repoRoot = path.resolve(path.dirname(currentFile), \'..\');',
    "const markerPath = path.join(repoRoot, '.fleet-marker.json');",
    '',
    'function fail(message) {',
    '  process.stderr.write(`${message}\\n`);',
    '  process.exitCode = 1;',
    '}',
    '',
    'function main() {',
    '  let raw;',
    '  try {',
    "    raw = fs.readFileSync(markerPath, 'utf8');",
    '  } catch (err) {',
    '    fail(`Failed to read marker file: ${err.message}`);',
    '    return;',
    '  }',
    '',
    '  let parsed;',
    '  try {',
    '    parsed = JSON.parse(raw);',
    '  } catch (err) {',
    '    fail(`Invalid marker JSON: ${err.message}`);',
    '    return;',
    '  }',
    '',
    '  if (',
    '    parsed === null ||',
    "    typeof parsed !== 'object' ||",
    '    Array.isArray(parsed) ||',
    "    typeof parsed.marker !== 'string' ||",
    '    parsed.marker.trim().length === 0',
    '  ) {',
    "    fail('Marker file must contain a non-empty string field \"marker\"');",
    '    return;',
    '  }',
    '',
    '  process.stdout.write(',
    '    `${JSON.stringify({ repoRoot, cwd: process.cwd(), marker: parsed.marker })}\\n`',
    '  );',
    '}',
    '',
    'main();',
    '',
  ].join('\n');
}

function buildCallerTestMjs() {
  return [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "import { fileURLToPath, pathToFileURL } from 'node:url';",
    '',
    'const currentFile = fileURLToPath(import.meta.url);',
    "const repoRoot = path.resolve(path.dirname(currentFile), '..');",
    "const defaultFixturesPath = path.join(repoRoot, 'fixtures', 'cases.json');",
    "const paginationModulePath = path.join(repoRoot, 'src', 'pagination.mjs');",
    '',
    'function isPlainObject(value) {',
    "  if (value === null || typeof value !== 'object' || Array.isArray(value)) {",
    '    return false;',
    '  }',
    '  const proto = Object.getPrototypeOf(value);',
    '  return proto === Object.prototype || proto === null;',
    '}',
    '',
    'function isNonEmptyString(value) {',
    "  return typeof value === 'string' && value.trim().length > 0;",
    '}',
    '',
    'function parseArgs(argv) {',
    '  let json = false;',
    '  let fixturesArg = null;',
    '  for (let i = 0; i < argv.length; i += 1) {',
    '    const arg = argv[i];',
    "    if (arg === '--json') {",
    '      json = true;',
    '      continue;',
    '    }',
    "    if (arg === '--fixtures') {",
    '      if (fixturesArg !== null) {',
    "        throw new Error('Duplicate --fixtures argument');",
    '      }',
    '      const next = argv[i + 1];',
    "      if (typeof next !== 'string' || next.trim().length === 0 || next.startsWith('--')) {",
    "        throw new Error('Missing value for --fixtures');",
    '      }',
    '      fixturesArg = next;',
    '      i += 1;',
    '      continue;',
    '    }',
    "    if (arg.startsWith('--fixtures=')) {",
    '      if (fixturesArg !== null) {',
    "        throw new Error('Duplicate --fixtures argument');",
    '      }',
    "      const value = arg.slice('--fixtures='.length);",
    '      if (value.trim().length === 0) {',
    "        throw new Error('Missing value for --fixtures');",
    '      }',
    '      fixturesArg = value;',
    '      continue;',
    '    }',
    '    throw new Error(`Unknown or unexpected argument: ${arg}`);',
    '  }',
    '  return { json, fixturesArg };',
    '}',
    '',
    'function loadAndValidateCases(fixturesPath) {',
    '  if (!fs.existsSync(fixturesPath)) {',
    '    throw new Error(`Fixtures file not found: ${fixturesPath}`);',
    '  }',
    '  const stat = fs.statSync(fixturesPath);',
    '  if (!stat.isFile()) {',
    '    throw new Error(`Fixtures path is not a file: ${fixturesPath}`);',
    '  }',
    "  const raw = fs.readFileSync(fixturesPath, 'utf8');",
    '  let parsed;',
    '  try {',
    '    parsed = JSON.parse(raw);',
    '  } catch (err) {',
    '    throw new Error(`Failed to parse fixtures JSON: ${err.message}`);',
    '  }',
    '  if (!Array.isArray(parsed) || parsed.length === 0) {',
    "    throw new Error('Fixtures JSON root must be a non-empty array');",
    '  }',
    '  const seenIds = new Set();',
    '  for (let i = 0; i < parsed.length; i += 1) {',
    '    const item = parsed[i];',
    '    if (!isPlainObject(item)) {',
    '      throw new Error(`Case at index ${i} must be a plain object`);',
    '    }',
    '    if (!isNonEmptyString(item.id)) {',
    '      throw new Error(`Case at index ${i} must have a non-empty string id`);',
    '    }',
    '    if (seenIds.has(item.id)) {',
    '      throw new Error(`Duplicate case id: ${item.id}`);',
    '    }',
    '    seenIds.add(item.id);',
    '    if (!isPlainObject(item.query)) {',
    '      throw new Error(`Case "${item.id}" must have a plain object query`);',
    '    }',
    '    if (!isPlainObject(item.expected)) {',
    '      throw new Error(`Case "${item.id}" must have a plain object expected`);',
    '    }',
    '    const { expected } = item;',
    "    const hasValue = Object.prototype.hasOwnProperty.call(expected, 'value');",
    "    const hasInvalid = Object.prototype.hasOwnProperty.call(expected, 'invalid');",
    '    if (hasInvalid && expected.invalid === true) {',
    '      if (hasValue) {',
    '        throw new Error(`Case "${item.id}" must not specify both expected.invalid and expected.value`);',
    '      }',
    '      continue;',
    '    }',
    "    if (hasValue && typeof expected.value === 'number' && Number.isInteger(expected.value)) {",
    '      if (hasInvalid && expected.invalid !== false) {',
    '        throw new Error(`Case "${item.id}" has invalid expected.invalid value`);',
    '      }',
    '      continue;',
    '    }',
    '    throw new Error(',
    '      `Case "${item.id}" must specify either an integer expected.value or expected.invalid === true`',
    '    );',
    '  }',
    '  return parsed;',
    '}',
    '',
    'function emitResult(report, json) {',
    '  if (json) {',
    '    process.stdout.write(`${JSON.stringify(report, null, 2)}\\n`);',
    '  } else {',
    '    const lines = [',
    '      `Status: ${report.status} (exit ${report.exitCode})`,',
    '      `Fixtures: ${report.fixturesPath ?? \'N/A\'}`,',
    '      `Cases: ${report.discoveredCount} (passed=${report.passedCount}, notImplemented=${report.notImplementedCount}, mismatch=${report.mismatchCount}, harnessError=${report.harnessErrorCount})`,',
    '    ];',
    '    if (report.error) {',
    '      lines.push(`Error: ${report.error}`);',
    '    }',
    '    for (const r of report.results) {',
    '      lines.push(`  - [${r.outcome}] ${r.id}${r.detail ? `: ${r.detail}` : \'\'}`);',
    '    }',
    '    process.stdout.write(`${lines.join(\'\\n\')}\\n`);',
    '  }',
    '  process.exitCode = report.exitCode;',
    '}',
    '',
    'async function main() {',
    '  const rawArgs = process.argv.slice(2);',
    "  const jsonFallback = rawArgs.includes('--json');",
    '  let options;',
    '  try {',
    '    options = parseArgs(rawArgs);',
    '  } catch (err) {',
    '    emitResult(',
    '      {',
    "        status: 'HARNESS_ERROR',",
    '        exitCode: 3,',
    '        fixturesPath: null,',
    '        discoveredCount: 0,',
    '        caseIds: [],',
    '        passedCount: 0,',
    '        notImplementedCount: 0,',
    '        mismatchCount: 0,',
    '        harnessErrorCount: 1,',
    '        error: err.message,',
    '        results: [],',
    '      },',
    '      jsonFallback',
    '    );',
    '    return;',
    '  }',
    '',
    '  const fixturesPath = options.fixturesArg === null',
    '    ? defaultFixturesPath',
    '    : path.resolve(process.cwd(), options.fixturesArg);',
    '',
    '  let cases;',
    '  try {',
    '    cases = loadAndValidateCases(fixturesPath);',
    '  } catch (err) {',
    '    emitResult(',
    '      {',
    "        status: 'HARNESS_ERROR',",
    '        exitCode: 3,',
    '        fixturesPath,',
    '        discoveredCount: 0,',
    '        caseIds: [],',
    '        passedCount: 0,',
    '        notImplementedCount: 0,',
    '        mismatchCount: 0,',
    '        harnessErrorCount: 1,',
    '        error: err.message,',
    '        results: [],',
    '      },',
    '      options.json',
    '    );',
    '    return;',
    '  }',
    '',
    '  let parseLimit;',
    '  try {',
    '    const mod = await import(pathToFileURL(paginationModulePath).href);',
    "    if (typeof mod.parseLimit !== 'function') {",
    "      throw new Error('src/pagination.mjs must export a function named parseLimit');",
    '    }',
    '    parseLimit = mod.parseLimit;',
    '  } catch (err) {',
    '    emitResult(',
    '      {',
    "        status: 'HARNESS_ERROR',",
    '        exitCode: 3,',
    '        fixturesPath,',
    '        discoveredCount: cases.length,',
    '        caseIds: cases.map((c) => c.id),',
    '        passedCount: 0,',
    '        notImplementedCount: 0,',
    '        mismatchCount: 0,',
    '        harnessErrorCount: 1,',
    '        error: err.message,',
    '        results: [],',
    '      },',
    '      options.json',
    '    );',
    '    return;',
    '  }',
    '',
    '  const results = [];',
    '  let passedCount = 0;',
    '  let notImplementedCount = 0;',
    '  let mismatchCount = 0;',
    '',
    '  for (const testCase of cases) {',
    '    const queryCopy = structuredClone(testCase.query);',
    '    let actual;',
    '    let thrown = false;',
    '    let caughtError = null;',
    '    try {',
    '      actual = parseLimit(queryCopy);',
    '    } catch (err) {',
    '      thrown = true;',
    '      caughtError = err;',
    '    }',
    '',
    '    if (thrown) {',
    "      if (caughtError?.code === 'ERR_NOT_IMPLEMENTED') {",
    '        notImplementedCount += 1;',
    '        results.push({',
    '          id: testCase.id,',
    "          outcome: 'not_implemented',",
    "          detail: caughtError?.message ?? 'ERR_NOT_IMPLEMENTED',",
    '        });',
    "      } else if (testCase.expected.invalid === true && caughtError instanceof Error && caughtError.code === 'ERR_INVALID_LIMIT') {",
    '        passedCount += 1;',
    '        results.push({',
    '          id: testCase.id,',
    "          outcome: 'pass',",
    "          detail: caughtError?.message ?? 'Rejected invalid input',",
    '        });',
    '      } else {',
    '        mismatchCount += 1;',
    '        results.push({',
    '          id: testCase.id,',
    "          outcome: 'mismatch',",
    "          detail: `Expected ${testCase.expected.invalid ? 'ERR_INVALID_LIMIT' : testCase.expected.value} but threw ${String(caughtError)}`,",
    '        });',
    '      }',
    '    } else if (testCase.expected.invalid === true) {',
    '      mismatchCount += 1;',
    '      results.push({',
    '        id: testCase.id,',
    "        outcome: 'mismatch',",
    '        detail: `Expected ERR_INVALID_LIMIT but returned ${String(actual)}`,',
    '      });',
    '    } else if (actual === testCase.expected.value) {',
    '      passedCount += 1;',
    '      results.push({',
    '        id: testCase.id,',
    "        outcome: 'pass',",
    "        detail: '',",
    '      });',
    '    } else {',
    '      mismatchCount += 1;',
    '      results.push({',
    '        id: testCase.id,',
    "        outcome: 'mismatch',",
    '        detail: `Expected ${testCase.expected.value} but returned ${String(actual)}`,',
    '      });',
    '    }',
    '  }',
    '',
    '  let status;',
    '  let exitCode;',
    '  if (mismatchCount > 0) {',
    "    status = 'ASSERTION_FAILURE';",
    '    exitCode = 1;',
    '  } else if (notImplementedCount === cases.length && passedCount === 0) {',
    "    status = 'EXPECTED_NOT_IMPLEMENTED';",
    '    exitCode = 2;',
    '  } else if (passedCount === cases.length && notImplementedCount === 0) {',
    "    status = 'PASS';",
    '    exitCode = 0;',
    '  } else {',
    "    status = 'ASSERTION_FAILURE';",
    '    exitCode = 1;',
    '  }',
    '',
    '  emitResult(',
    '    {',
    '      status,',
    '      exitCode,',
    '      fixturesPath,',
    '      discoveredCount: cases.length,',
    '      caseIds: cases.map((c) => c.id),',
    '      passedCount,',
    '      notImplementedCount,',
    '      mismatchCount,',
    '      harnessErrorCount: 0,',
    '      error: null,',
    '      results,',
    '    },',
    '    options.json',
    '  );',
    '}',
    '',
    'main();',
    '',
  ].join('\n');
}

function resolveInsideRepo(repoDir, relPosixPath) {
  const target = path.resolve(repoDir, ...relPosixPath.split('/'));
  const rel = path.relative(repoDir, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Refusing to write outside repoDir: ${relPosixPath}`);
  }
  return target;
}

export function materializeFixture(options) {
  if (!isPlainObject(options)) {
    throw new TypeError('materializeFixture options must be an object');
  }
  const { repoDir, sourceCasesPath, marker, failAfterPartialWrite = false } = options;
  if (!isNonEmptyString(repoDir)) {
    throw new TypeError('repoDir must be a non-empty string');
  }
  if (!isNonEmptyString(sourceCasesPath)) {
    throw new TypeError('sourceCasesPath must be a non-empty string');
  }
  if (!isNonEmptyString(marker)) {
    throw new TypeError('marker must be a non-empty string');
  }
  if (typeof failAfterPartialWrite !== 'boolean') {
    throw new TypeError('failAfterPartialWrite must be a boolean');
  }

  const { cases, rawText } = loadPublicCases(sourceCasesPath);
  const resolvedRepoDir = path.resolve(repoDir);
  fs.mkdirSync(resolvedRepoDir, { recursive: true });

  const filesWritten = [];
  const writeFile = (relPosixPath, content) => {
    const targetPath = resolveInsideRepo(resolvedRepoDir, relPosixPath);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, content, 'utf8');
    filesWritten.push(relPosixPath);
  };

  writeFile('AGENTS.md', buildAgentsMd());
  writeFile('fixtures/cases.json', rawText);
  writeFile('.fleet-marker.json', `${JSON.stringify({ marker }, null, 2)}\n`);
  writeFile('src/pagination.mjs', buildPaginationMjs());

  if (failAfterPartialWrite) {
    throw new SimulatedInitError('Simulated initialization failure after partial write');
  }

  writeFile('tools/read-marker.mjs', buildReadMarkerMjs());
  writeFile('tests/caller.test.mjs', buildCallerTestMjs());

  return {
    filesWritten,
    caseIds: cases.map((c) => c.id),
    expectedCount: cases.length,
  };
}
