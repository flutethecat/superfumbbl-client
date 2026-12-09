// Owner 09-30 (S51 round 2): the shell's app-patch rules (app_patch.rs validate_manifest / valid_path,
// art_pack.rs valid_group / safe_entry_name), shared by the builder and the publisher so nothing the shell would
// refuse gets built or signed. Keep in step with app_patch.rs.
import { createHash } from 'node:crypto';

const SEGMENT = /^[A-Za-z0-9._-]{1,120}$/;
const NAME = /^[A-Za-z0-9._-]{1,200}$/;
const GROUP_SEG = /^[a-z0-9_-]+$/;
const VERSION = /^\d{1,9}\.\d{1,9}\.\d{1,9}$/;
export const MAX_PATCH_FILES = 4000;
export const MAX_PART_BYTES = 512 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const isSize = (n) => Number.isSafeInteger(n) && n >= 0;

export function validPatchPath(path) {
  if (typeof path !== 'string' || !path.startsWith('/')) return false;
  const segs = path.slice(1).split('/');
  return segs.length >= 1 && segs.length <= 4 && segs.every((s) => SEGMENT.test(s) && !s.startsWith('.'));
}
export function validPatchName(name) {
  return typeof name === 'string' && NAME.test(name) && !name.startsWith('.') && name.includes('.');
}
export function validPatchGroup(group) {
  if (typeof group !== 'string') return false;
  const segs = group.split('/');
  return segs.length >= 1 && segs.length <= 2 && segs.every((s) => GROUP_SEG.test(s));
}
export function validBareVersion(v) {
  return typeof v === 'string' && VERSION.test(v);
}

/** Every reason the shell would refuse this manifest (empty = acceptable). */
export function manifestProblems(m) {
  const out = [];
  if (m?.edition !== 'public') out.push(`edition "${m?.edition}" is not public`);
  if (!validBareVersion(m?.version)) out.push(`version "${m?.version}" is not bare X.Y.Z`);
  if (!validBareVersion(m?.shell?.min)) out.push(`shell.min "${m?.shell?.min}" is not X.Y.Z`);
  if (m?.notes !== undefined && typeof m.notes !== 'string') out.push('notes must be a string or absent');
  // Owner 11-13: the signed `platforms` map (app_patch.rs PlatformReq / validate_manifest). Absent = desktop only.
  if (m?.platforms !== undefined) {
    const p = m.platforms;
    if (!p || typeof p !== 'object' || Array.isArray(p)) out.push('platforms must be an object map or absent');
    else {
      const keys = Object.keys(p);
      if (keys.length < 1 || keys.length > 8) out.push(`platforms lists ${keys.length} entries (1..8)`);
      for (const k of keys) {
        if (!/^[a-z0-9]{1,16}$/.test(k)) out.push(`platform name ${JSON.stringify(k)} invalid`);
        const req = p[k];
        if (!req || typeof req !== 'object' || Array.isArray(req)) out.push(`platform ${k}: entry must be an object`);
        else if (req.shellMin !== undefined && !validBareVersion(req.shellMin)) out.push(`platform ${k}: shellMin "${req.shellMin}" is not X.Y.Z`);
      }
      // Publishing policy (not a shell rule): one manifest URL serves every shell, and a desktop shell from before 11-13
      // ignores the field, so a manifest that leaves desktop out would still be applied by those shells.
      if (!keys.includes('desktop')) out.push('platforms must include desktop (older desktop shells ignore the field)');
    }
  }
  try {
    const bytes = Buffer.byteLength(JSON.stringify(m));
    if (bytes > MAX_MANIFEST_BYTES) out.push(`manifest is ${bytes} bytes (shell cap ${MAX_MANIFEST_BYTES})`);
  } catch { out.push('manifest is not serializable'); }
  if (!Array.isArray(m?.parts) || !m.parts.length) { out.push('no parts'); return out; }
  const namesAndroid = !!m?.platforms && typeof m.platforms === 'object' && !Array.isArray(m.platforms) && Object.prototype.hasOwnProperty.call(m.platforms, 'android');
  const groups = new Set(), paths = new Set();
  let files = 0;
  for (const p of m.parts) {
    const g = p?.group;
    if (!validPatchGroup(g) || groups.has(g)) out.push(`group ${JSON.stringify(g)} invalid or duplicate`);
    groups.add(g);
    // Round 3: serde parity - strings stay strings, no coercion.
    if (typeof p?.hash !== 'string' || !/^[0-9a-f]{8,64}$/.test(p.hash)) out.push(`${g}: hash is not 8-64 lowercase hex`);
    if (typeof p?.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(p.sha256)) out.push(`${g}: sha256 is not 64 lowercase hex`);
    if (!isSize(p?.size) || p.size < 1 || p.size > MAX_PART_BYTES) out.push(`${g}: size ${p?.size} out of 1..512 MB`);
    if (typeof p?.url !== 'string' || !p.url.startsWith('https://github.com/')) out.push(`${g}: url is not a GitHub release asset`);
    const names = new Set();
    if (!Array.isArray(p?.files)) { out.push(`${g}: files is not an array`); continue; }
    for (const f of p.files) {
      files++;
      if (!validPatchPath(f?.path) || paths.has(f.path)) out.push(`${g}: path ${JSON.stringify(f?.path)} invalid or duplicate`);
      paths.add(f?.path);
      if (!validPatchName(f?.name) || names.has(f.name) || f.path?.split('/').pop() !== f.name) out.push(`${g}: name ${JSON.stringify(f?.name)} invalid, duplicate or not the path's basename`);
      names.add(f?.name);
      if (!isSize(f?.size)) out.push(`${g}: ${f?.path} has no size`);
      // review r2 finding 1: optional per-file sha256 (64 lowercase hex), REQUIRED on every file when android is named
      if (f?.sha256 !== undefined && (typeof f.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(f.sha256))) out.push(`${g}: ${f?.path} sha256 is not 64 lowercase hex`);
      if (namesAndroid && f?.sha256 === undefined) out.push(`${g}: ${f?.path} has no sha256 (required when the manifest names android)`);
    }
  }
  if (files === 0 || files > MAX_PATCH_FILES) out.push(`${files} files (1..${MAX_PATCH_FILES})`);
  if (!paths.has('/index.html')) out.push('no /index.html');
  return out;
}

/** Review r3 finding 3: the exact boot-token placeholder tag the build puts in index.html (apps/tauri/index.html) and
 *  an Android shell replaces with a same-length token. Keep in step with app_patch.rs BOOT_TOKEN_PLACEHOLDER. */
export const BOOT_TOKEN_TAG = `<meta name="sf-boot-token" content="__SF_BOOT_TOKEN_PLACEHOLDER${'_'.repeat(37)}">`;

export function countBootPlaceholder(bytes) {
  const hay = Buffer.from(bytes).toString('latin1');
  let n = 0;
  for (let i = hay.indexOf(BOOT_TOKEN_TAG); i !== -1; i = hay.indexOf(BOOT_TOKEN_TAG, i + 1)) n++;
  return n;
}

/** Android eligibility of the page itself: for a manifest that names android, `indexBytes` must be exactly the
 *  /index.html the manifest signs (its sha256) and carry the placeholder exactly once. */
export function androidIndexProblems(m, indexBytes) {
  const namesAndroid = !!m?.platforms && typeof m.platforms === 'object' && !Array.isArray(m.platforms) && Object.prototype.hasOwnProperty.call(m.platforms, 'android');
  if (!namesAndroid) return [];
  const entry = (m.parts ?? []).flatMap((p) => p.files ?? []).find((f) => f.path === '/index.html');
  if (!indexBytes) return ['index.html bytes are not available to check the boot-token placeholder (required when the manifest names android)'];
  const sha = createHash('sha256').update(indexBytes).digest('hex');
  if (!entry || entry.sha256 !== sha) return ['the index.html checked is not the one the manifest signs (sha256 differs)'];
  const n = countBootPlaceholder(indexBytes);
  return n === 1 ? [] : [`index.html carries the boot-token placeholder ${n} times (exactly once is required when the manifest names android)`];
}

export function assertValidManifest(m) {
  const problems = manifestProblems(m);
  if (problems.length) throw new Error(`app patch manifest refused:\n  ${problems.join('\n  ')}`);
}
