import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isMap, parseDocument } from 'yaml';

const DEFAULT_SKILLS_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const MAX_SKILL_MD_BYTES = 1024 * 1024;
const MAX_FRONTMATTER_BYTES = 64 * 1024;
const MAX_RESOURCES_PER_SKILL = 512;
const MAX_SERVED_BYTES_PER_SKILL = 16 * 1024 * 1024;
const MAX_NAME_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 1024;
const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PROVENANCE_FILES = new Set(['.skill-source.json']);

const TEXT_MIME_TYPES = new Map([
  ['.md', 'text/markdown'],
  ['.txt', 'text/plain'],
  ['.json', 'application/json'],
  ['.yaml', 'application/yaml'],
  ['.yml', 'application/yaml'],
  ['.js', 'text/javascript'],
  ['.mjs', 'text/javascript'],
  ['.cjs', 'text/javascript'],
  ['.ts', 'text/typescript'],
  ['.tsx', 'text/typescript'],
  ['.jsx', 'text/javascript'],
  ['.py', 'text/x-python'],
  ['.sh', 'text/x-shellscript'],
  ['.ps1', 'text/plain'],
  ['.html', 'text/html'],
  ['.css', 'text/css'],
  ['.svg', 'image/svg+xml'],
  ['.xml', 'application/xml'],
  ['.csv', 'text/csv'],
  ['.toml', 'application/toml']
]);

const BINARY_MIME_TYPES = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.ico', 'image/x-icon'],
  ['.pdf', 'application/pdf'],
  ['.zip', 'application/zip'],
  ['.gz', 'application/gzip'],
  ['.wasm', 'application/wasm']
]);

export class SkillRegistryError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SkillRegistryError';
    this.code = code;
  }
}

function sha256(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function statChangeToken(stat) {
  return `change:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function sameFileVersion(left, right) {
  return left.isFile() && right.isFile()
    && left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs;
}

function sameDirectoryVersion(left, right) {
  return left.isDirectory() && right.isDirectory()
    && left.dev === right.dev
    && left.ino === right.ino
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs;
}

function isWithinCanonicalRoot(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function captureDirectoryGuard(directory, canonicalRoot) {
  let before;
  let canonical;
  let after;
  try {
    before = fs.lstatSync(directory, { bigint: true });
    if (before.isSymbolicLink() || !before.isDirectory()) {
      throw new SkillRegistryError('skill_catalog_invalid', `${directory} must be a regular directory, not a symlink or junction.`);
    }
    canonical = fs.realpathSync.native(directory);
    after = fs.lstatSync(directory, { bigint: true });
  } catch (error) {
    if (error instanceof SkillRegistryError) throw error;
    throw new SkillRegistryError('skill_catalog_invalid', `${directory} directory is unavailable: ${error.message}`);
  }
  if (!sameDirectoryVersion(before, after) || !isWithinCanonicalRoot(canonicalRoot, canonical)) {
    throw new SkillRegistryError('skill_catalog_invalid', `${directory} changed or resolves outside the configured skill root.`);
  }
  return Object.freeze({ directory, canonical, stat: after });
}

function verifyDirectoryGuards(guards = []) {
  for (const guard of guards) {
    let current;
    let canonical;
    try {
      current = fs.lstatSync(guard.directory, { bigint: true });
      if (current.isSymbolicLink() || !sameDirectoryVersion(guard.stat, current)) {
        throw new SkillRegistryError('skill_catalog_invalid', `${guard.directory} parent directory changed during skill traversal.`);
      }
      canonical = fs.realpathSync.native(guard.directory);
    } catch (error) {
      if (error instanceof SkillRegistryError) throw error;
      throw new SkillRegistryError('skill_catalog_invalid', `${guard.directory} parent directory is unavailable: ${error.message}`);
    }
    if (canonical !== guard.canonical) {
      throw new SkillRegistryError('skill_catalog_invalid', `${guard.directory} parent directory resolves outside its captured location.`);
    }
  }
}

function openStableFile(filePath, label, expectedChangeToken = null, directoryGuards = []) {
  let descriptor;
  try {
    verifyDirectoryGuards(directoryGuards);
    const before = fs.lstatSync(filePath, { bigint: true });
    if (before.isSymbolicLink() || !before.isFile()) {
      throw new SkillRegistryError('skill_catalog_invalid', `${label} must be a regular non-symlink file.`);
    }
    const noFollow = process.platform === 'win32' ? 0 : (fs.constants.O_NOFOLLOW || 0);
    descriptor = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow);
    const opened = fs.fstatSync(descriptor, { bigint: true });
    const after = fs.lstatSync(filePath, { bigint: true });
    if (after.isSymbolicLink() || !sameFileVersion(before, opened) || !sameFileVersion(opened, after)) {
      throw new SkillRegistryError('skill_catalog_invalid', `${label} changed while opening; refresh and retry.`);
    }
    verifyDirectoryGuards(directoryGuards);
    if (expectedChangeToken && statChangeToken(opened) !== expectedChangeToken) {
      throw new SkillRegistryError('skill_catalog_invalid', `${label} changed after catalog snapshot; refresh and retry.`);
    }
    return { descriptor, stat: opened };
  } catch (error) {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    if (error instanceof SkillRegistryError) throw error;
    throw new SkillRegistryError('skill_catalog_invalid', `${label} could not be opened safely: ${error.message}`);
  }
}

function assertStableRead(descriptor, filePath, before, label, directoryGuards = []) {
  const afterDescriptor = fs.fstatSync(descriptor, { bigint: true });
  const afterPath = fs.lstatSync(filePath, { bigint: true });
  if (afterPath.isSymbolicLink() || !sameFileVersion(before, afterDescriptor) || !sameFileVersion(afterDescriptor, afterPath)) {
    throw new SkillRegistryError('skill_catalog_invalid', `${label} changed during read; refresh and retry.`);
  }
  verifyDirectoryGuards(directoryGuards);
  return afterDescriptor;
}

function readStableFile(filePath, label, expectedChangeToken = null, directoryGuards = []) {
  const opened = openStableFile(filePath, label, expectedChangeToken, directoryGuards);
  try {
    const bytes = fs.readFileSync(opened.descriptor);
    const stat = assertStableRead(opened.descriptor, filePath, opened.stat, label, directoryGuards);
    return { bytes, stat };
  } finally {
    fs.closeSync(opened.descriptor);
  }
}

function assertRegularFile(filePath, label) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    throw new SkillRegistryError('skill_catalog_invalid', `${label} is unavailable: ${error.message}`);
  }
  if (stat.isSymbolicLink()) {
    throw new SkillRegistryError('skill_catalog_invalid', `${label} must not be a symlink.`);
  }
  if (!stat.isFile()) {
    throw new SkillRegistryError('skill_catalog_invalid', `${label} must be a regular file.`);
  }
  return stat;
}

export function readSkillFrontmatter(filePath, directoryGuards = []) {
  let descriptor;
  let openedStat;
  try {
    const opened = openStableFile(filePath, filePath, null, directoryGuards);
    descriptor = opened.descriptor;
    openedStat = opened.stat;
    const bytes = [];
    const line = [];
    const byte = Buffer.alloc(1);
    let lineNumber = 0;
    let closed = false;
    while (bytes.length < MAX_FRONTMATTER_BYTES) {
      const count = fs.readSync(descriptor, byte, 0, 1, null);
      if (!count) break;
      bytes.push(byte[0]);
      if (byte[0] === 0x0a) {
        const value = Buffer.from(line).toString('utf8').replace(/\r$/, '');
        if (lineNumber === 0) {
          if (value.replace(/^\uFEFF/, '') !== '---') {
            throw new SkillRegistryError('skill_catalog_invalid', `${filePath}: SKILL.md must start with closed YAML frontmatter.`);
          }
        } else if (value === '---') {
          closed = true;
          break;
        }
        line.length = 0;
        lineNumber += 1;
      } else {
        line.push(byte[0]);
      }
    }
    if (!closed) {
      throw new SkillRegistryError('skill_catalog_invalid', `${filePath}: frontmatter is missing a closing delimiter or exceeds ${MAX_FRONTMATTER_BYTES} bytes.`);
    }
    const stat = assertStableRead(descriptor, filePath, openedStat, filePath, directoryGuards);
    return { bytes: Buffer.from(bytes), stat };
  } catch (error) {
    if (error instanceof SkillRegistryError) throw error;
    throw new SkillRegistryError('skill_catalog_invalid', `${filePath}: unable to read SKILL.md frontmatter: ${error.message}`);
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

function parseSkillFrontmatter(buffer, filePath) {
  const raw = buffer.toString('utf8').replace(/^\uFEFF/, '');
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n$/);
  if (!match) {
    throw new SkillRegistryError('skill_catalog_invalid', `${filePath}: SKILL.md must start with closed YAML frontmatter.`);
  }
  const document = parseDocument(match[1]);
  if (document.errors.length) {
    throw new SkillRegistryError('skill_catalog_invalid', `${filePath}: invalid YAML frontmatter: ${document.errors[0].message}`);
  }
  if (!isMap(document.contents)) {
    throw new SkillRegistryError('skill_catalog_invalid', `${filePath}: frontmatter must be a YAML mapping.`);
  }
  const frontmatter = document.toJS();
  if (!frontmatter || typeof frontmatter !== 'object' || Array.isArray(frontmatter)) {
    throw new SkillRegistryError('skill_catalog_invalid', `${filePath}: frontmatter must be a mapping.`);
  }
  const name = typeof frontmatter.name === 'string' ? frontmatter.name.trim() : '';
  const description = typeof frontmatter.description === 'string' ? frontmatter.description.trim() : '';
  if (!name) throw new SkillRegistryError('skill_catalog_invalid', `${filePath}: name must be a non-empty string.`);
  if (name.length > MAX_NAME_LENGTH || !SKILL_NAME_PATTERN.test(name)) {
    throw new SkillRegistryError('skill_catalog_invalid', `${filePath}: name must match ${SKILL_NAME_PATTERN} and be at most ${MAX_NAME_LENGTH} characters.`);
  }
  if (!description) throw new SkillRegistryError('skill_catalog_invalid', `${filePath}: description must be a non-empty string.`);
  if (description.length > MAX_DESCRIPTION_LENGTH) {
    throw new SkillRegistryError('skill_catalog_invalid', `${filePath}: description exceeds ${MAX_DESCRIPTION_LENGTH} characters.`);
  }
  return { raw, frontmatter, name, description, bodyOffset: raw.length };
}

function parseSkillDocument(buffer, filePath) {
  if (buffer.length > MAX_SKILL_MD_BYTES) {
    throw new SkillRegistryError('skill_catalog_invalid', `${filePath}: SKILL.md exceeds ${MAX_SKILL_MD_BYTES} bytes.`);
  }
  const raw = buffer.toString('utf8').replace(/^\uFEFF/, '');
  const header = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!header) throw new SkillRegistryError('skill_catalog_invalid', `${filePath}: SKILL.md must start with closed YAML frontmatter.`);
  const frontmatter = parseSkillFrontmatter(Buffer.from(header[0]), filePath);
  const body = raw.slice(header[0].length).trim();
  if (!body) throw new SkillRegistryError('skill_catalog_invalid', `${filePath}: body must be non-empty.`);
  return { ...frontmatter, body };
}

function shouldExcludeServedPath(relativePath) {
  const segments = relativePath.split('/');
  if (segments.some(segment => PROVENANCE_FILES.has(segment))) return true;
  if (segments.some(segment => segment.startsWith('.skill-sync-') || segment.startsWith('.skill-backup-'))) return true;
  if (segments[0] === '_upstream_licenses') return true;
  return false;
}

function encodeResourcePath(relativePath) {
  return relativePath.split('/').map(segment => encodeURIComponent(segment)).join('/');
}

export function skillResourceUri(name, relativePath = 'SKILL.md') {
  const skillName = String(name || '');
  if (!SKILL_NAME_PATTERN.test(skillName)) throw new Error('Invalid skill name.');
  const raw = String(relativePath || '').replaceAll('\\', '/');
  if (!raw || raw.startsWith('/') || raw.split('/').some(segment => !segment || segment === '.' || segment === '..')) {
    throw new Error('Invalid skill resource path.');
  }
  return `skill://skills/${skillName}/${encodeResourcePath(raw)}`;
}

function mimeTypeFor(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  return TEXT_MIME_TYPES.get(extension) || BINARY_MIME_TYPES.get(extension) || 'application/octet-stream';
}

function isTextMimeType(mimeType) {
  return mimeType.startsWith('text/')
    || mimeType === 'application/json'
    || mimeType === 'application/yaml'
    || mimeType === 'application/toml'
    || mimeType === 'application/xml'
    || mimeType.endsWith('+json')
    || mimeType.endsWith('+xml');
}

function walkSkillFiles(skillDirectory, canonicalRoot, parentGuards) {
  const files = [];
  const pending = [{ absolute: skillDirectory, relative: '', guards: parentGuards }];

  while (pending.length) {
    const current = pending.pop();
    let entries;
    const currentGuard = captureDirectoryGuard(current.absolute, canonicalRoot);
    const currentGuards = [...current.guards, currentGuard];
    verifyDirectoryGuards(currentGuards);
    try {
      entries = fs.readdirSync(current.absolute, { withFileTypes: true });
    } catch (error) {
      throw new SkillRegistryError('skill_catalog_invalid', `${current.absolute}: unreadable skill directory: ${error.message}`);
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const absolute = path.join(current.absolute, entry.name);
      const relative = current.relative ? `${current.relative}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        throw new SkillRegistryError('skill_catalog_invalid', `${absolute}: symlinks are not allowed in skill packages.`);
      }
      if (entry.isDirectory()) {
        pending.push({ absolute, relative, guards: currentGuards });
        continue;
      }
      if (!entry.isFile()) {
        throw new SkillRegistryError('skill_catalog_invalid', `${absolute}: only regular files are allowed in skill packages.`);
      }
      if (shouldExcludeServedPath(relative)) continue;
      verifyDirectoryGuards(currentGuards);
      files.push({ absolute, relative: relative.replaceAll('\\', '/'), guards: currentGuards });
    }
    verifyDirectoryGuards(currentGuards);
  }

  files.sort((a, b) => a.relative.localeCompare(b.relative));
  return files;
}

function buildSkillSnapshot(skillDirectory, directoryName, canonicalRoot, rootGuard, digestCache) {
  const skillDirectoryGuard = captureDirectoryGuard(skillDirectory, canonicalRoot);
  const skillGuards = [rootGuard, skillDirectoryGuard];
  const skillFile = path.join(skillDirectory, 'SKILL.md');
  const frontmatterRead = readSkillFrontmatter(skillFile, skillGuards);
  const headerBytes = frontmatterRead.bytes;
  const skillStat = frontmatterRead.stat;
  if (skillStat.isSymbolicLink() || !skillStat.isFile()) throw new SkillRegistryError('skill_catalog_invalid', `${skillFile}: SKILL.md must be a regular non-symlink file.`);
  if (skillStat.size > BigInt(MAX_SKILL_MD_BYTES)) {
    throw new SkillRegistryError('skill_catalog_invalid', `${skillFile}: SKILL.md exceeds ${MAX_SKILL_MD_BYTES} bytes.`);
  }
  const parsed = parseSkillFrontmatter(headerBytes, skillFile);
  if (parsed.name !== directoryName) {
    throw new SkillRegistryError('skill_catalog_invalid', `${skillFile}: frontmatter name "${parsed.name}" must equal directory basename "${directoryName}".`);
  }
  const files = walkSkillFiles(skillDirectory, canonicalRoot, [rootGuard]);
  if (!files.some(file => file.relative === 'SKILL.md')) {
    throw new SkillRegistryError('skill_catalog_invalid', `${skillFile}: SKILL.md is not a served regular file.`);
  }
  if (files.length > MAX_RESOURCES_PER_SKILL) {
    throw new SkillRegistryError('skill_catalog_invalid', `${skillDirectory}: served resource count exceeds ${MAX_RESOURCES_PER_SKILL}.`);
  }
  const resourceFiles = new Map();
  const resources = [];
  let totalBytes = 0;
  for (const file of files) {
    const isSkillBody = file.relative === 'SKILL.md';
    let bytes = null;
    let size;
    let digest = null;
    let changeToken = null;
    if (isSkillBody) {
      const currentStat = fs.lstatSync(file.absolute, { bigint: true });
      if (currentStat.isSymbolicLink() || !sameFileVersion(skillStat, currentStat)) {
        throw new SkillRegistryError('skill_catalog_invalid', `${file.absolute} changed after frontmatter scan; refresh and retry.`);
      }
      size = Number(skillStat.size);
      changeToken = statChangeToken(skillStat);
      const cached = digestCache.get(file.absolute);
      if (cached?.changeToken === changeToken) digest = cached.digest;
      else {
        const loaded = readStableFile(file.absolute, file.absolute, changeToken, skillGuards);
        const parsedBody = parseSkillDocument(loaded.bytes, file.absolute);
        if (parsedBody.name !== parsed.name || parsedBody.description !== parsed.description) {
          throw new SkillRegistryError('skill_catalog_invalid', `${file.absolute} frontmatter changed during initialization.`);
        }
        digest = sha256(loaded.bytes);
        digestCache.set(file.absolute, { changeToken, digest, size: loaded.bytes.length });
      }
    } else {
      const currentStat = fs.lstatSync(file.absolute, { bigint: true });
      if (currentStat.isSymbolicLink() || !currentStat.isFile()) throw new SkillRegistryError('skill_catalog_invalid', `${file.absolute} must be a regular non-symlink file.`);
      verifyDirectoryGuards(file.guards);
      const changeToken = statChangeToken(currentStat);
      const cached = digestCache.get(file.absolute);
      size = Number(currentStat.size);
      if (cached?.changeToken === changeToken) digest = cached.digest;
      else {
        const loaded = readStableFile(file.absolute, file.absolute, changeToken, file.guards);
        bytes = loaded.bytes;
        size = bytes.length;
        digest = sha256(bytes);
        digestCache.set(file.absolute, { changeToken, digest, size });
      }
    }
    totalBytes += size;
    if (totalBytes > MAX_SERVED_BYTES_PER_SKILL) {
      throw new SkillRegistryError('skill_catalog_invalid', `${skillDirectory}: served bytes exceed ${MAX_SERVED_BYTES_PER_SKILL}.`);
    }
    const uri = skillResourceUri(parsed.name, file.relative);
    const mimeType = mimeTypeFor(file.relative);
    resourceFiles.set(uri, {
      absolutePath: file.absolute,
      relativePath: file.relative,
      ...(isSkillBody ? { changeToken, deferredBody: true, frontmatterBytes: headerBytes.length, digest } : { digest }),
      size,
      mimeType,
      directoryGuards: isSkillBody ? skillGuards : file.guards
    });
    resources.push({ uri, size, digest });
  }

  const revisionMaterial = resources
    .map(resource => `${resource.uri}\0${resource.digest || resource.changeToken}\0${resource.size}`)
    .join('\n');
  const skillRevision = sha256(Buffer.from(revisionMaterial, 'utf8'));
  const uri = skillResourceUri(parsed.name, 'SKILL.md');

  return {
    name: parsed.name,
    description: parsed.description,
    uri,
    frontmatter: cloneJson(parsed.frontmatter),
    body: null,
    _skillFile: skillFile,
    _skillChangeToken: statChangeToken(skillStat),
    _directoryGuards: skillGuards,
    _bodyOffset: parsed.bodyOffset,
    resources,
    skillRevision,
    _resourceFiles: resourceFiles
  };
}

function publicSkill(skill, { includeBody = true } = {}) {
  const value = {
    name: skill.name,
    description: skill.description,
    uri: skill.uri,
    frontmatter: cloneJson(skill.frontmatter),
    resources: skill.resources.map(resource => ({ ...resource })),
    skillRevision: skill.skillRevision
  };
  if (includeBody) value.body = skill.body;
  return value;
}

function scanDirectory(directory, canonicalRoot, rootGuard, digestCache) {
  let rootStat;
  try {
    rootStat = fs.lstatSync(directory);
  } catch (error) {
    throw new SkillRegistryError('skill_root_unavailable', `Skill root is unavailable: ${error.message}`);
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new SkillRegistryError('skill_root_unavailable', 'Skill root must be a readable directory and not a symlink.');
  }

  verifyDirectoryGuards([rootGuard]);
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    throw new SkillRegistryError('skill_root_unavailable', `Skill root is unreadable: ${error.message}`);
  }

  const skills = [];
  const names = new Set();
  const uris = new Set();
  const allResourceUris = new Set();

  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.') || entry.name === '_upstream_licenses') continue;
    const skillDirectory = path.join(directory, entry.name);
    const stat = fs.lstatSync(skillDirectory, { bigint: true });
    if (stat.isSymbolicLink()) {
      throw new SkillRegistryError('skill_catalog_invalid', `${skillDirectory}: skill directories must not be symlinks.`);
    }
    if (!stat.isDirectory()) continue;
    const skillDirectoryGuard = captureDirectoryGuard(skillDirectory, canonicalRoot);
    verifyDirectoryGuards([rootGuard, skillDirectoryGuard]);
    if (!fs.existsSync(path.join(skillDirectory, 'SKILL.md'))) continue;

    const skill = buildSkillSnapshot(skillDirectory, entry.name, canonicalRoot, rootGuard, digestCache);
    if (names.has(skill.name)) throw new SkillRegistryError('skill_catalog_invalid', `Duplicate skill name: ${skill.name}`);
    if (uris.has(skill.uri)) throw new SkillRegistryError('skill_catalog_invalid', `Duplicate skill URI: ${skill.uri}`);
    names.add(skill.name);
    uris.add(skill.uri);
    for (const resource of skill.resources) {
      if (allResourceUris.has(resource.uri)) throw new SkillRegistryError('skill_catalog_invalid', `Duplicate skill resource URI: ${resource.uri}`);
      allResourceUris.add(resource.uri);
    }
    skills.push(skill);
  }

  verifyDirectoryGuards([rootGuard]);
  skills.sort((a, b) => a.name.localeCompare(b.name));
  const catalogMaterial = skills
    .map(skill => `${skill.name}\0${skill.description}\0${skill.uri}\0${skill.skillRevision}`)
    .join('\n');
  const catalogVersion = sha256(Buffer.from(catalogMaterial, 'utf8'));

  return { skills, catalogVersion };
}

export function createSkillRegistry({ directory = DEFAULT_SKILLS_DIRECTORY } = {}) {
  if (!directory) throw new Error('Skill registry directory is required.');
  const root = path.resolve(directory);
  const digestCache = new Map();
  let canonicalRoot = null;
  let lastHealth = { status: 'degraded', error: 'skill_not_scanned' };

  function refresh() {
    try {
      let rootStat;
      try { rootStat = fs.lstatSync(root, { bigint: true }); }
      catch (error) { throw new SkillRegistryError('skill_root_unavailable', `Skill root is unavailable: ${error.message}`); }
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new SkillRegistryError('skill_root_unavailable', 'Skill root must be a readable directory and not a symlink.');
      const rootGuard = captureDirectoryGuard(root, fs.realpathSync.native(root));
      canonicalRoot = rootGuard.canonical;
      const scanned = scanDirectory(root, canonicalRoot, rootGuard, digestCache);
      const byName = new Map(scanned.skills.map(skill => [skill.name, skill]));
      const byUri = new Map(scanned.skills.map(skill => [skill.uri, skill]));
      const byResourceUri = new Map();
      for (const skill of scanned.skills) {
        for (const [uri, resource] of skill._resourceFiles) byResourceUri.set(uri, { skill, resource });
      }
      const snapshot = {
        catalogVersion: scanned.catalogVersion,
        skills: scanned.skills,
        byName,
        byUri,
        byResourceUri
      };
      lastHealth = { status: 'healthy', count: scanned.skills.length, version: scanned.catalogVersion };
      return snapshot;
    } catch (error) {
      lastHealth = {
        status: 'degraded',
        error: error?.code === 'skill_root_unavailable' ? 'skill_root_unavailable' : 'skill_catalog_invalid'
      };
      throw error;
    }
  }

  function snapshot() {
    const current = refresh();
    return {
      catalogVersion: current.catalogVersion,
      skills: current.skills.map(skill => publicSkill(skill, { includeBody: false }))
    };
  }

  function loadSelectedSkill(skill) {
    if (!skill) return null;
    const loaded = readStableFile(skill._skillFile, skill._skillFile, skill._skillChangeToken, skill._directoryGuards);
    const bytes = loaded.bytes;
    if (bytes.length > MAX_SKILL_MD_BYTES) throw new SkillRegistryError('skill_catalog_invalid', `${skill._skillFile}: SKILL.md exceeds ${MAX_SKILL_MD_BYTES} bytes.`);
    const parsed = parseSkillDocument(bytes, skill._skillFile);
    if (parsed.name !== skill.name || parsed.description !== skill.description) throw new SkillRegistryError('skill_catalog_invalid', 'Skill metadata changed during load.');
    const resources = skill.resources.map(resource => ({ ...resource }));
    const bodyResource = resources.find(resource => resource.uri === skill.uri);
    if (!bodyResource) throw new SkillRegistryError('skill_catalog_invalid', 'Skill body resource is missing from manifest.');
    bodyResource.digest = sha256(bytes);
    bodyResource.size = bytes.length;
    return { ...skill, body: parsed.body, resources };
  }

  function list() {
    const current = refresh();
    return current.skills.map(skill => publicSkill(loadSelectedSkill(skill)));
  }

  function getByName(name) {
    const current = refresh();
    const skill = current.byName.get(String(name || ''));
    return skill ? publicSkill(loadSelectedSkill(skill)) : null;
  }

  function getByUri(uri) {
    const current = refresh();
    const skill = current.byUri.get(String(uri || ''));
    return skill ? publicSkill(skill, { includeBody: false }) : null;
  }

  function readResource(uri) {
    const current = refresh();
    const found = current.byResourceUri.get(String(uri || ''));
    if (!found) return null;

    if (found.resource.deferredBody) {
      const loaded = readStableFile(found.resource.absolutePath, found.resource.absolutePath, found.resource.changeToken, found.resource.directoryGuards);
      const bytes = loaded.bytes;
      return { uri: String(uri), mimeType: found.resource.mimeType, digest: sha256(bytes), size: bytes.length, text: bytes.toString('utf8') };
    }
    let loaded = readStableFile(found.resource.absolutePath, found.resource.absolutePath);
    let bytes = loaded.bytes;
    let digest = sha256(bytes);
    if (digest !== found.resource.digest || bytes.length !== found.resource.size) {
      const retried = refresh().byResourceUri.get(String(uri || ''));
      if (!retried) return null;
      loaded = readStableFile(retried.resource.absolutePath, retried.resource.absolutePath, null, retried.resource.directoryGuards);
      bytes = loaded.bytes;
      digest = sha256(bytes);
      if (digest !== retried.resource.digest || bytes.length !== retried.resource.size) {
        throw new SkillRegistryError('skill_catalog_invalid', 'Skill resource changed during refresh/read.');
      }
      return {
        uri: String(uri),
        mimeType: retried.resource.mimeType,
        digest,
        size: bytes.length,
        ...(isTextMimeType(retried.resource.mimeType)
          ? { text: bytes.toString('utf8') }
          : { blob: bytes.toString('base64') })
      };
    }

    return {
      uri: String(uri),
      mimeType: found.resource.mimeType,
      digest,
      size: bytes.length,
      ...(isTextMimeType(found.resource.mimeType)
        ? { text: bytes.toString('utf8') }
        : { blob: bytes.toString('base64') })
    };
  }

  function health() {
    try {
      refresh();
    } catch (error) {
      lastHealth = { status: 'degraded', error: error?.code === 'skill_root_unavailable' ? 'skill_root_unavailable' : 'skill_catalog_invalid' };
    }
    return { ...lastHealth };
  }

  return Object.freeze({
    refresh,
    snapshot,
    list,
    getByName,
    getByUri,
    readResource,
    health
  });
}
